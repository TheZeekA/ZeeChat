//! Web search: Brave, Tavily, SearXNG (keys/URLs from settings) and key-free DuckDuckGo HTML.

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

fn get_str(v: &Value, keys: &[&str]) -> String {
    for k in keys {
        if let Some(s) = v[k].as_str() {
            return s.to_string();
        }
    }
    String::new()
}

fn results_from(list: Option<&Vec<Value>>, snippet_keys: &[&str]) -> Vec<SearchResult> {
    list.map(|arr| {
        arr.iter()
            .map(|r| SearchResult {
                title: get_str(r, &["title"]),
                url: get_str(r, &["url"]),
                snippet: get_str(r, snippet_keys),
            })
            .filter(|r| !r.url.is_empty())
            .collect()
    })
    .unwrap_or_default()
}

pub fn parse_brave(json: &str) -> AppResult<Vec<SearchResult>> {
    let v: Value = serde_json::from_str(json)?;
    Ok(results_from(v["web"]["results"].as_array(), &["description"]))
}

pub fn parse_tavily(json: &str) -> AppResult<Vec<SearchResult>> {
    let v: Value = serde_json::from_str(json)?;
    Ok(results_from(v["results"].as_array(), &["content"]))
}

pub fn parse_searxng(json: &str) -> AppResult<Vec<SearchResult>> {
    let v: Value = serde_json::from_str(json)?;
    Ok(results_from(v["results"].as_array(), &["content"]))
}

/// Parses the DuckDuckGo HTML endpoint (`html.duckduckgo.com/html/`).
pub fn parse_ddg(html: &str) -> AppResult<Vec<SearchResult>> {
    use scraper::{Html, Selector};
    let doc = Html::parse_document(html);
    let result_sel = Selector::parse(".result").unwrap();
    let link_sel = Selector::parse("a.result__a").unwrap();
    let snippet_sel = Selector::parse(".result__snippet").unwrap();
    let mut out = vec![];
    for r in doc.select(&result_sel) {
        let Some(link) = r.select(&link_sel).next() else { continue };
        let title = collapse_ws(&link.text().collect::<String>());
        let href = link.value().attr("href").unwrap_or("");
        let url = ddg_target(href);
        if url.is_empty() || url.contains("duckduckgo.com/y.js") {
            continue;
        }
        let snippet = r
            .select(&snippet_sel)
            .next()
            .map(|s| collapse_ws(&s.text().collect::<String>()))
            .unwrap_or_default();
        out.push(SearchResult { title, url, snippet });
    }
    Ok(out)
}

/// What a rate-limited DuckDuckGo search reports (to the model and the user).
pub const DDG_BLOCKED: &str = "search unavailable: DuckDuckGo is limiting searches from this computer right now (too many in a short time). Try again in a few minutes, or choose another search engine in Settings";

/// DuckDuckGo answers clients it rate-limits with HTTP 202 and a bot-challenge ("anomaly") page instead of
/// results. Without this check that page parses as "no results", which reads like a real answer.
pub fn ddg_blocked(status: u16, html: &str, no_results: bool) -> bool {
    status == 202 || (no_results && html.contains("anomaly"))
}

/// DDG links are redirects: `//duckduckgo.com/l/?uddg=<encoded target>&rut=...`.
fn ddg_target(href: &str) -> String {
    if let Some(idx) = href.find("uddg=") {
        let rest = &href[idx + 5..];
        let end = rest.find('&').unwrap_or(rest.len());
        return percent_decode(&rest[..end]);
    }
    if href.starts_with("//") {
        return format!("https:{href}");
    }
    href.to_string()
}

pub fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Some(hex) = s.get(i + 1..i + 3) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn collapse_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) ZeeChat/0.1")
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .expect("reqwest client")
}

/// Runs a web search with the chosen engine. Keys come from the credential manager
/// (`search:brave`, `search:tavily`); SearXNG needs `searxng_url`.
pub async fn search(engine: &str, query: &str, max_results: usize, searxng_url: Option<&str>) -> AppResult<Vec<SearchResult>> {
    let max = max_results.clamp(1, 20);
    let c = client();
    let results = match engine {
        "brave" => {
            let key = crate::secrets::get("search:brave")?
                .ok_or_else(|| AppError::auth("Brave Search API key not set"))?;
            let text = c
                .get("https://api.search.brave.com/res/v1/web/search")
                .query(&[("q", query), ("count", &max.to_string())])
                .header("Accept", "application/json")
                .header("X-Subscription-Token", key)
                .send()
                .await?
                .error_for_status()
                .map_err(|e| AppError::network(format!("Brave search failed: {e}")))?
                .text()
                .await?;
            parse_brave(&text)?
        }
        "tavily" => {
            let key = crate::secrets::get("search:tavily")?
                .ok_or_else(|| AppError::auth("Tavily API key not set"))?;
            let body = serde_json::json!({ "api_key": key, "query": query, "max_results": max });
            let text = c
                .post("https://api.tavily.com/search")
                .json(&body)
                .send()
                .await?
                .error_for_status()
                .map_err(|e| AppError::network(format!("Tavily search failed: {e}")))?
                .text()
                .await?;
            parse_tavily(&text)?
        }
        "searxng" => {
            let base = searxng_url
                .filter(|u| !u.trim().is_empty())
                .ok_or_else(|| AppError::auth("SearXNG URL not set"))?;
            let url = format!("{}/search", base.trim_end_matches('/'));
            let text = c
                .get(url)
                .query(&[("q", query), ("format", "json")])
                .send()
                .await?
                .error_for_status()
                .map_err(|e| AppError::network(format!("SearXNG search failed: {e}")))?
                .text()
                .await?;
            parse_searxng(&text)?
        }
        _ => {
            let res = c
                .post("https://html.duckduckgo.com/html/")
                .form(&[("q", query)])
                .send()
                .await?
                .error_for_status()
                .map_err(|e| AppError::network(format!("DuckDuckGo search failed: {e}")))?;
            let status = res.status().as_u16();
            let text = res.text().await?;
            let results = parse_ddg(&text)?;
            if ddg_blocked(status, &text, results.is_empty()) {
                return Err(AppError::network(DDG_BLOCKED));
            }
            results
        }
    };
    Ok(results.into_iter().take(max).collect())
}

#[tauri::command]
pub async fn web_search(engine: String, query: String, max_results: usize, searxng_url: Option<String>) -> AppResult<Vec<SearchResult>> {
    search(&engine, &query, max_results, searxng_url.as_deref()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn want() -> Vec<SearchResult> {
        vec![SearchResult {
            title: "Rust".into(),
            url: "https://rust-lang.org".into(),
            snippet: "A language".into(),
        }]
    }

    #[test]
    fn parses_brave() {
        assert_eq!(parse_brave(include_str!("../tests/fixtures/brave.json")).unwrap(), want());
    }

    #[test]
    fn parses_tavily() {
        assert_eq!(parse_tavily(include_str!("../tests/fixtures/tavily.json")).unwrap(), want());
    }

    #[test]
    fn parses_searxng() {
        assert_eq!(parse_searxng(include_str!("../tests/fixtures/searxng.json")).unwrap(), want());
    }

    #[test]
    fn parses_ddg_html_and_decodes_redirect_url() {
        assert_eq!(parse_ddg(include_str!("../tests/fixtures/ddg.html")).unwrap(), want());
    }

    #[test]
    fn ddg_rate_limit_page_is_not_mistaken_for_no_results() {
        let challenge = r#"<html><body><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></body></html>"#;
        assert!(parse_ddg(challenge).unwrap().is_empty());
        assert!(ddg_blocked(200, challenge, true));
        assert!(ddg_blocked(202, "", true));
        assert!(!ddg_blocked(200, include_str!("../tests/fixtures/ddg.html"), false));
        assert!(!ddg_blocked(200, "<html><div class=\"no-results\">No results.</div></html>", true));
    }

    #[test]
    fn malformed_json_is_a_parse_error() {
        assert!(matches!(parse_brave("not json"), Err(AppError::Parse { .. })));
        assert!(parse_brave("{}").unwrap().is_empty());
    }

    #[test]
    fn percent_decoding_never_panics_on_multibyte_or_trailing_percent() {
        assert_eq!(percent_decode("%a\u{e9}"), "%a\u{e9}");
        assert_eq!(percent_decode("abc%"), "abc%");
        assert_eq!(percent_decode("%4"), "%4");
        assert_eq!(percent_decode("\u{e9}%20x"), "\u{e9} x");
    }

    #[test]
    fn percent_decoding_handles_plus_and_escapes() {
        assert_eq!(percent_decode("a%20b+c%2Fd"), "a b+c/d");
    }
}

#[cfg(test)]
mod live {
    #[tokio::test]
    #[ignore] // hits the network
    async fn ddg_live_search_returns_results() {
        let r = super::search("ddg", "rust programming language", 5, None).await.unwrap();
        assert!(!r.is_empty(), "no results");
        assert!(r[0].url.starts_with("http"), "{:?}", r[0]);
    }
}
