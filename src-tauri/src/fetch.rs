//! Fetch a web page and reduce it to readable text for the `fetch_url` tool.

use crate::error::AppResult;
use serde::Serialize;

pub const MAX_PAGE_CHARS: usize = 30_000;
/// Hard cap on downloaded bytes: pages bigger than this are cut off, never buffered whole.
pub const MAX_BODY_BYTES: usize = 5 * 1024 * 1024;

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

fn is_private_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified() || v4.is_broadcast() || v4.octets()[0] == 0
        }
        std::net::IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6.is_unspecified()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // unique local fc00::/7
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // link local fe80::/10
                || v6.to_ipv4_mapped().map(|m| is_private_ip(std::net::IpAddr::V4(m))).unwrap_or(false)
        }
    }
}

/// Only public http(s) hosts may be fetched by the model-driven `fetch_url` tool:
/// loopback, private, link-local and unspecified addresses are refused (SSRF guard).
/// Names that resolve to private addresses are not detected; this blocks the obvious cases.
pub fn is_allowed_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else { return false };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    match parsed.host() {
        None => false,
        Some(url::Host::Ipv4(ip)) => !is_private_ip(std::net::IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => !is_private_ip(std::net::IpAddr::V6(ip)),
        Some(url::Host::Domain(d)) => {
            let d = d.to_ascii_lowercase();
            !(d == "localhost" || d.ends_with(".localhost") || d.ends_with(".local") || d.ends_with(".internal") || d.ends_with(".home.arpa"))
        }
    }
}

/// Cuts the body at `MAX_BODY_BYTES` (on a char boundary) and reports whether it was cut.
pub fn cap_body(bytes: Vec<u8>) -> (String, bool) {
    let truncated = bytes.len() > MAX_BODY_BYTES;
    let slice = &bytes[..bytes.len().min(MAX_BODY_BYTES)];
    let text = String::from_utf8_lossy(slice).to_string();
    (text, truncated)
}

/// Fetches `url` and returns its readable text. Non-HTML responses are returned as-is (capped).
pub async fn fetch_page(url: &str) -> AppResult<ReadablePage> {
    use futures_util::StreamExt;
    if !is_allowed_url(url) {
        return Err(crate::error::AppError::auth(
            "Only public http(s) URLs can be fetched; local and private network addresses are blocked.",
        ));
    }
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) ZeeChat/0.1")
        .timeout(std::time::Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            // redirects must obey the same rule
            if attempt.previous().len() > 5 || !is_allowed_url(attempt.url().as_str()) {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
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
    let mut bytes: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        bytes.extend_from_slice(&chunk);
        if bytes.len() > MAX_BODY_BYTES {
            break; // stop downloading; cap_body trims the rest
        }
    }
    let (body, cut) = cap_body(bytes);
    let mark = "\n[truncated]";
    if content_type.contains("html") || body.trim_start().starts_with('<') {
        let mut page = readable_from_html(&body, &final_url);
        if cut && !page.text.ends_with("[truncated]") {
            page.text.push_str(mark);
        }
        Ok(page)
    } else {
        let mut text = body;
        if text.chars().count() > MAX_PAGE_CHARS {
            text = text.chars().take(MAX_PAGE_CHARS).collect();
            text.push_str(mark);
        } else if cut {
            text.push_str(mark);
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
    fn private_and_loopback_hosts_are_blocked() {
        for u in ["http://localhost/x", "http://127.0.0.1:11434/api/tags", "http://[::1]/", "http://10.0.0.5/", "http://192.168.1.1/admin", "http://172.16.0.9/", "http://169.254.169.254/latest", "http://0.0.0.0/", "file:///etc/passwd", "ftp://example.com/"] {
            assert!(!is_allowed_url(u), "{u} should be blocked");
        }
        for u in ["https://example.com/", "http://rust-lang.org/", "https://8.8.8.8/"] {
            assert!(is_allowed_url(u), "{u} should be allowed");
        }
    }

    #[tokio::test]
    async fn fetching_a_private_url_is_refused_before_connecting() {
        let r = fetch_page("http://127.0.0.1:1/").await;
        assert!(matches!(r, Err(crate::error::AppError::Auth { .. })), "{r:?}");
    }

    #[test]
    fn body_cap_truncates_and_marks() {
        let big = "z".repeat(MAX_BODY_BYTES + 100);
        let (text, truncated) = cap_body(big.into_bytes());
        assert_eq!(text.len(), MAX_BODY_BYTES);
        assert!(truncated);
        let (t2, tr2) = cap_body(b"small".to_vec());
        assert_eq!(t2, "small");
        assert!(!tr2);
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
