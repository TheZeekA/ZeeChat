//! Fetch a web page and reduce it to readable text for the `fetch_url` tool.

use crate::error::AppResult;
use serde::Serialize;

pub const MAX_PAGE_CHARS: usize = 30_000;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ReadablePage {
    pub title: String,
    pub url: String,
    pub text: String,
}

/// Reduces an HTML document to its readable text: drops scripts/styles/navigation chrome,
/// prefers `<main>`/`<article>`, turns block elements into line breaks, collapses whitespace.
pub fn readable_from_html(html: &str, url: &str) -> ReadablePage {
    use scraper::{ElementRef, Html, Node, Selector};

    let doc = Html::parse_document(html);
    let title = Selector::parse("title")
        .ok()
        .and_then(|s| doc.select(&s).next())
        .map(|t| collapse_ws(&t.text().collect::<String>()))
        .unwrap_or_default();

    let root = ["main", "article", "body"]
        .iter()
        .filter_map(|tag| Selector::parse(tag).ok())
        .find_map(|sel| doc.select(&sel).next())
        .or_else(|| ElementRef::wrap(doc.tree.root()));

    const SKIP: &[&str] = &["script", "style", "nav", "header", "footer", "aside", "noscript", "svg", "template", "iframe"];
    const BLOCK: &[&str] = &[
        "p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "br", "tr", "section", "article", "ul", "ol",
        "blockquote", "pre", "table", "hr", "dt", "dd", "figcaption",
    ];

    fn walk(node: ego_tree::NodeRef<Node>, out: &mut String) {
        match node.value() {
            Node::Text(t) => out.push_str(t),
            Node::Element(el) => {
                let name = el.name();
                if SKIP.contains(&name) {
                    return;
                }
                let block = BLOCK.contains(&name);
                if block {
                    out.push('\n');
                }
                for child in node.children() {
                    walk(child, out);
                }
                if block {
                    out.push('\n');
                }
            }
            _ => {
                for child in node.children() {
                    walk(child, out);
                }
            }
        }
    }

    let mut raw = String::new();
    if let Some(root) = root {
        walk(*root, &mut raw);
    }

    let mut text = raw
        .lines()
        .map(collapse_ws)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if text.chars().count() > MAX_PAGE_CHARS {
        text = text.chars().take(MAX_PAGE_CHARS).collect();
        text.push_str("\n[truncated]");
    }

    ReadablePage { title, url: url.to_string(), text }
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Fetches `url` and returns its readable text. Non-HTML responses are returned as-is (capped).
pub async fn fetch_page(url: &str) -> AppResult<ReadablePage> {
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) ZeeChat/0.1")
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .expect("reqwest client");
    let resp = client
        .get(url)
        .header("Accept", "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8")
        .send()
        .await?
        .error_for_status()
        .map_err(|e| crate::error::AppError::network(format!("Fetch failed: {e}")))?;
    let final_url = resp.url().to_string();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let body = resp.text().await?;
    if content_type.contains("html") || body.trim_start().starts_with('<') {
        Ok(readable_from_html(&body, &final_url))
    } else {
        let mut text = body;
        if text.chars().count() > MAX_PAGE_CHARS {
            text = text.chars().take(MAX_PAGE_CHARS).collect();
            text.push_str("\n[truncated]");
        }
        Ok(ReadablePage { title: String::new(), url: final_url, text })
    }
}

#[tauri::command]
pub async fn fetch_readable(url: String) -> AppResult<ReadablePage> {
    fetch_page(&url).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readable_strips_chrome_and_collapses_whitespace() {
        let p = readable_from_html(include_str!("../tests/fixtures/page.html"), "https://x.test");
        assert_eq!(p.title, "Hello Page");
        assert_eq!(p.text, "Heading\nBody text.");
        assert_eq!(p.url, "https://x.test");
        assert!(!p.text.contains("Menu"));
        assert!(!p.text.contains("var a"));
        assert!(!p.text.contains("foot"));
    }

    #[test]
    fn readable_falls_back_to_body_without_main() {
        let p = readable_from_html("<html><body><p>one</p><p>two</p></body></html>", "u");
        assert_eq!(p.text, "one\ntwo");
        assert_eq!(p.title, "");
    }

    #[test]
    fn readable_caps_length() {
        let html = format!("<html><body><p>{}</p></body></html>", "y".repeat(40_000));
        let p = readable_from_html(&html, "u");
        assert!(p.text.len() <= MAX_PAGE_CHARS + 12);
        assert!(p.text.ends_with("[truncated]"));
    }
}

#[cfg(test)]
mod live {
    #[tokio::test]
    #[ignore] // hits the network
    async fn fetch_live_page() {
        let p = super::fetch_page("https://example.com/").await.unwrap();
        assert_eq!(p.title, "Example Domain");
        assert!(p.text.contains("Example Domain"));
    }
}
