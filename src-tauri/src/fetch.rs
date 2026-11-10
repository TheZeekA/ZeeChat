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

    // Iterative pre-order walk: a deeply nested page must not overflow the stack.
    fn walk(root: ego_tree::NodeRef<Node>, out: &mut String) {
        let mut stack: Vec<(ego_tree::NodeRef<Node>, bool)> = vec![(root, false)];
        while let Some((node, exiting)) = stack.pop() {
            if exiting {
                out.push('\n');
                continue;
            }
            match node.value() {
                Node::Text(t) => out.push_str(t),
                Node::Element(el) => {
                    let name = el.name();
                    if SKIP.contains(&name) {
                        continue;
                    }
                    let block = BLOCK.contains(&name);
                    if block {
                        out.push('\n');
                        stack.push((node, true));
                    }
                    for child in node.children().collect::<Vec<_>>().into_iter().rev() {
                        stack.push((child, false));
                    }
                }
                _ => {
                    for child in node.children().collect::<Vec<_>>().into_iter().rev() {
                        stack.push((child, false));
                    }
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
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || o[0] == 0
                || (o[0] == 100 && (o[1] & 0xc0) == 64) // CGNAT 100.64.0.0/10 (Tailscale)
                || (o[0] == 198 && (o[1] & 0xfe) == 18) // benchmarking 198.18.0.0/15
                || (o[0] == 192 && o[1] == 0 && o[2] == 0) // IETF 192.0.0.0/24
                || (o[0] == 192 && o[1] == 0 && o[2] == 2) // TEST-NET-1
                || (o[0] == 198 && o[1] == 51 && o[2] == 100) // TEST-NET-2
                || (o[0] == 203 && o[1] == 0 && o[2] == 113) // TEST-NET-3
                || o[0] >= 240 // reserved 240.0.0.0/4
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
/// This checks the URL text; names that resolve to private addresses are caught by
/// [`PublicOnlyResolver`] at connect time.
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
            let d = d.trim_end_matches('.').to_ascii_lowercase();
            !(d.is_empty()
                || d == "localhost" || d.ends_with(".localhost") || d.ends_with(".local") || d.ends_with(".internal") || d.ends_with(".home.arpa"))
        }
    }
}

const BLOCKED_MESSAGE: &str = "Only public http(s) URLs can be fetched; local and private network addresses are blocked.";

/// Resolves a host and drops private addresses; errors if nothing public is left.
async fn resolve_public(host: &str, port: u16) -> Result<Vec<std::net::SocketAddr>, String> {
    let addrs: Vec<_> = tokio::net::lookup_host((host, port)).await.map_err(|e| e.to_string())?.collect();
    let public: Vec<_> = addrs.iter().copied().filter(|a| !is_private_ip(a.ip())).collect();
    if public.is_empty() {
        return Err(if addrs.is_empty() { format!("{host} did not resolve") } else { BLOCKED_MESSAGE.to_string() });
    }
    Ok(public)
}

/// DNS resolver for the fetch client that never hands back a private address, so names that
/// point at the local network (localtest.me, nip.io, DNS rebinding, redirects) can't be reached.
struct PublicOnlyResolver;

impl reqwest::dns::Resolve for PublicOnlyResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let addrs = resolve_public(&host, 0).await?;
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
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
        return Err(crate::error::AppError::auth(BLOCKED_MESSAGE));
    }
    // Check the name up front for a clear error; the resolver below re-checks at connect time.
    if let Some(url::Host::Domain(host)) = reqwest::Url::parse(url).ok().as_ref().and_then(|u| u.host()) {
        if let Err(e) = resolve_public(host, 0).await {
            return Err(if e == BLOCKED_MESSAGE {
                crate::error::AppError::auth(BLOCKED_MESSAGE)
            } else {
                crate::error::AppError::network(format!("Fetch failed: {e}"))
            });
        }
    }
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) ZeeChat/0.1")
        .dns_resolver(std::sync::Arc::new(PublicOnlyResolver))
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
    if resp.status().is_redirection() {
        return Err(crate::error::AppError::network(
            "Fetch failed: the page redirected too many times or to a blocked address.",
        ));
    }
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
    fn deeply_nested_html_is_walked_without_recursion() {
        let html = format!("{}{}{}", "<div>".repeat(5_000), "deep text", "</div>".repeat(5_000));
        let page = readable_from_html(&html, "u");
        assert!(page.text.contains("deep text"), "got: {:?}", &page.text[..page.text.len().min(80)]);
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

    #[test]
    fn obfuscated_private_ip_forms_are_blocked() {
        // The URL parser normalises these to 127.0.0.1 / 10.0.0.1 / ::ffff:127.0.0.1.
        for u in ["http://2130706433/", "http://0x7f.0.0.1/", "http://017700000001/", "http://127.1/", "http://10.1/", "http://[::ffff:127.0.0.1]/", "http://foo.LocalHost/"] {
            assert!(!is_allowed_url(u), "{u} should be blocked");
        }
    }

    #[test]
    fn trailing_dot_hostnames_are_blocked() {
        for u in ["http://localhost./", "http://printer.local./", "http://router.home.arpa./"] {
            assert!(!is_allowed_url(u), "{u} should be blocked");
        }
    }

    #[test]
    fn reserved_and_documentation_ranges_are_blocked() {
        for u in ["http://192.0.0.1/", "http://192.0.2.1/", "http://198.51.100.1/", "http://203.0.113.1/", "http://240.0.0.1/"] {
            assert!(!is_allowed_url(u), "{u} should be blocked");
        }
    }

    #[test]
    fn cgnat_range_is_blocked() {
        assert!(!is_allowed_url("http://100.100.100.100/"));
        assert!(!is_allowed_url("http://100.64.0.1/"));
        assert!(is_allowed_url("http://100.128.0.1/"));
    }

    #[tokio::test]
    async fn resolver_drops_private_addresses() {
        assert!(resolve_public("localhost", 0).await.is_err());
    }

    #[tokio::test]
    #[ignore = "needs network: localtest.me resolves to 127.0.0.1 via public DNS"]
    async fn hostname_resolving_to_loopback_is_refused() {
        let r = fetch_page("http://localtest.me:1/").await;
        assert!(matches!(r, Err(crate::error::AppError::Auth { .. })), "{r:?}");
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
