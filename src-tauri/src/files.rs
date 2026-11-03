//! Attachment extraction: images become base64 parts, documents become text.

use crate::error::{AppError, AppResult};
use serde::Serialize;

pub const MAX_TEXT_CHARS: usize = 200_000;
/// Hard cap for one attachment / indexed file. Larger files are rejected before being read into memory.
pub const MAX_ATTACHMENT_BYTES: u64 = 64 * 1024 * 1024;
/// A DOCX's XML can expand far beyond its compressed size; never read more than this.
const MAX_DOCX_XML_BYTES: u64 = 64 * 1024 * 1024;

pub fn ensure_attachment_size(size: u64) -> AppResult<()> {
    if size > MAX_ATTACHMENT_BYTES {
        return Err(AppError::io(format!(
            "This file is too large ({} MB). The limit is {} MB.",
            (size as f64 / (1024.0 * 1024.0)).round() as u64,
            MAX_ATTACHMENT_BYTES / (1024 * 1024)
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Extracted {
    Image { mime: String, data: String, name: String, size: u64 },
    File { name: String, mime: String, text: String, size: u64 },
}

/// Extracts an attachment from a path on disk.
pub fn extract(path: &str) -> AppResult<Extracted> {
    ensure_attachment_size(std::fs::metadata(path)?.len())?;
    let bytes = std::fs::read(path)?;
    let name = std::path::Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());
    extract_from_bytes(&name, &bytes, None)
}

/// Extracts an attachment from in-memory bytes (pasted images, drag-drop payloads).
/// `mime_hint` is only used when sniffing fails.
pub fn extract_from_bytes(name: &str, bytes: &[u8], mime_hint: Option<&str>) -> AppResult<Extracted> {
    extract_from_bytes_limited(name, bytes, mime_hint, MAX_TEXT_CHARS)
}

/// Like `extract_from_bytes` with a custom text limit (knowledge bases index far more than a chat inlines).
pub fn extract_from_bytes_limited(name: &str, bytes: &[u8], mime_hint: Option<&str>, limit: usize) -> AppResult<Extracted> {
    ensure_attachment_size(bytes.len() as u64)?;
    use base64::Engine;
    let truncate = |text: String| truncate_to(text, limit);
    let size = bytes.len() as u64;
    let sniffed = infer::get(bytes).map(|t| t.mime_type().to_string());
    let kind = sniffed.or_else(|| mime_hint.map(|m| m.to_string())).unwrap_or_default();

    if matches!(kind.as_str(), "image/png" | "image/jpeg" | "image/gif" | "image/webp") {
        return Ok(Extracted::Image {
            mime: kind,
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
            name: name.to_string(),
            size,
        });
    }

    if kind == "application/pdf" {
        let text = guard_extract(|| {
            pdf_extract::extract_text_from_mem(bytes).map_err(|e| AppError::parse(format!("Could not read PDF: {e}")))
        })?;
        return Ok(Extracted::File { name: name.to_string(), mime: kind, text: truncate(clean_text(&text)), size });
    }

    if kind == "application/zip" || kind == "application/vnd.openxmlformats-officedocument.wordprocessingml.document" {
        if let Some(text) = docx_text(bytes)? {
            return Ok(Extracted::File {
                name: name.to_string(),
                mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document".into(),
                text: truncate(text),
                size,
            });
        }
    }

    match std::str::from_utf8(bytes) {
        Ok(text) if looks_like_text(text) => Ok(Extracted::File {
            name: name.to_string(),
            mime: mime_for_name(name),
            text: truncate(text.to_string()),
            size,
        }),
        _ => Err(AppError::io(format!("Unsupported binary file: {name}"))),
    }
}

/// Third-party parsers (pdf-extract in particular) can panic on malformed input.
/// Run them under `catch_unwind` so a bad attachment is an error, never a crash.
pub fn guard_extract<T>(f: impl FnOnce() -> AppResult<T> + std::panic::UnwindSafe) -> AppResult<T> {
    match std::panic::catch_unwind(f) {
        Ok(r) => r,
        Err(payload) => {
            let msg = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "parser panicked".into());
            Err(AppError::parse(format!("Could not read file: {msg}")))
        }
    }
}

fn looks_like_text(text: &str) -> bool {
    if text.is_empty() {
        return true;
    }
    let control = text
        .chars()
        .filter(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
        .count();
    control * 100 < text.chars().count().max(1)
}

fn truncate_to(text: String, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text;
    }
    let mut out: String = text.chars().take(limit).collect();
    out.push_str("\n[truncated]");
    out
}

pub(crate) fn clean_text(text: &str) -> String {
    let lines: Vec<&str> = text.lines().map(|l| l.trim_end()).collect();
    let mut out = lines.join("\n");
    while out.contains("\n\n\n") {
        out = out.replace("\n\n\n", "\n\n");
    }
    out.trim().to_string()
}

fn docx_text(bytes: &[u8]) -> AppResult<Option<String>> {
    use std::io::Read;
    let mut archive = match zip::ZipArchive::new(std::io::Cursor::new(bytes)) {
        Ok(a) => a,
        Err(_) => return Ok(None),
    };
    let mut xml = String::new();
    match archive.by_name("word/document.xml") {
        Ok(f) => {
            f.take(MAX_DOCX_XML_BYTES + 1)
                .read_to_string(&mut xml)
                .map_err(|e| AppError::parse(e.to_string()))?;
            if xml.len() as u64 > MAX_DOCX_XML_BYTES {
                return Err(AppError::parse("This Word document is too large to read."));
            }
        }
        Err(_) => return Ok(None),
    }
    let with_breaks = xml
        .replace("</w:p>", "\n")
        .replace("<w:tab/>", "\t")
        .replace("<w:br/>", "\n");
    let stripped = strip_tags(&with_breaks);
    let unescaped = stripped
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&");
    Ok(Some(clean_text(&unescaped)))
}

fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for c in s.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

fn mime_for_name(name: &str) -> String {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" => "text/markdown".into(),
        "json" => "application/json".into(),
        "csv" => "text/csv".into(),
        "html" | "htm" => "text/html".into(),
        "xml" => "application/xml".into(),
        "yaml" | "yml" => "application/yaml".into(),
        "txt" | "" | "log" => "text/plain".into(),
        other => format!("text/x-{other}"),
    }
}

#[tauri::command]
pub async fn extract_file(path: String) -> AppResult<Extracted> {
    // PDF/DOCX parsing is CPU-bound: keep it off the async runtime (and the UI).
    tauri::async_runtime::spawn_blocking(move || extract(&path))
        .await
        .map_err(|e| AppError::io(e.to_string()))?
}

#[tauri::command]
pub async fn extract_bytes(name: String, mime: String, data: String) -> AppResult<Extracted> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data.as_bytes())
            .map_err(|e| AppError::parse(format!("bad base64: {e}")))?;
        let hint = if mime.is_empty() { None } else { Some(mime.as_str()) };
        extract_from_bytes(&name, &bytes, hint)
    })
    .await
    .map_err(|e| AppError::io(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fx(n: &str) -> String {
        format!("{}/tests/fixtures/{n}", env!("CARGO_MANIFEST_DIR"))
    }

    #[test]
    fn txt_is_inlined() {
        match extract(&fx("sample.txt")).unwrap() {
            Extracted::File { text, mime, name, .. } => {
                assert_eq!(text.trim(), "hello fixture");
                assert_eq!(mime, "text/plain");
                assert_eq!(name, "sample.txt");
            }
            _ => panic!("expected file"),
        }
    }

    #[test]
    fn pdf_text_is_extracted() {
        match extract(&fx("sample.pdf")).unwrap() {
            Extracted::File { text, mime, .. } => {
                assert!(text.contains("PDF fixture text"), "got: {text}");
                assert_eq!(mime, "application/pdf");
            }
            _ => panic!("expected file"),
        }
    }

    #[test]
    fn docx_text_is_extracted() {
        match extract(&fx("sample.docx")).unwrap() {
            Extracted::File { text, .. } => {
                assert!(text.contains("DOCX fixture text"), "got: {text}");
                assert!(text.contains("Second & line"), "got: {text}");
            }
            _ => panic!("expected file"),
        }
    }

    #[test]
    fn png_becomes_image_part() {
        let png: [u8; 33] = [
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0, 0, 1, 0, 0, 0, 1, 8, 2,
            0, 0, 0, 0x90, 0x77, 0x53, 0xDE,
        ];
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.png");
        std::fs::write(&p, png).unwrap();
        match extract(p.to_str().unwrap()).unwrap() {
            Extracted::Image { mime, data, name, size } => {
                assert_eq!(mime, "image/png");
                assert!(data.starts_with("iVBOR"));
                assert_eq!(name, "a.png");
                assert_eq!(size, 33);
            }
            _ => panic!("expected image"),
        }
    }

    #[test]
    fn malformed_pdf_is_a_parse_error_not_a_panic() {
        let mut junk = b"%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\nxref\n0 1\ntrailer << /Root 1 0 R >>\nstartxref\n999999\n%%EOF".to_vec();
        junk.extend_from_slice(&[0xFF, 0xFE, 0x00, 0x01]);
        let r = extract_from_bytes("bad.pdf", &junk, Some("application/pdf"));
        assert!(matches!(r, Err(AppError::Parse { .. }) | Ok(Extracted::File { .. })), "{r:?}");
        // and a guaranteed-panicky path: the extractor guard must convert panics into errors
        let r2: AppResult<()> = guard_extract(|| panic!("simulated pdf-extract panic"));
        assert!(matches!(r2, Err(AppError::Parse { .. })));
    }

    #[test]
    fn binary_blob_is_rejected() {
        assert!(matches!(extract(&fx("blob.bin")), Err(AppError::Io { .. })));
    }

    #[test]
    fn oversized_attachments_are_rejected() {
        assert!(ensure_attachment_size(MAX_ATTACHMENT_BYTES).is_ok());
        let err = ensure_attachment_size(MAX_ATTACHMENT_BYTES + 1).unwrap_err();
        assert!(err.to_string().contains("too large"), "{err}");
    }

    #[test]
    fn long_text_is_truncated() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("big.md");
        std::fs::write(&p, "x".repeat(MAX_TEXT_CHARS + 10)).unwrap();
        match extract(p.to_str().unwrap()).unwrap() {
            Extracted::File { text, mime, .. } => {
                assert!(text.ends_with("[truncated]"));
                assert!(text.len() < MAX_TEXT_CHARS + 20);
                assert_eq!(mime, "text/markdown");
            }
            _ => panic!("expected file"),
        }
    }

    #[test]
    fn bytes_variant_sniffs_pasted_image() {
        use base64::Engine;
        let jpeg_head = [0xFFu8, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F', b'I', b'F', 0];
        let b64 = base64::engine::general_purpose::STANDARD.encode(jpeg_head);
        match extract_from_bytes("paste.jpg", &jpeg_head, Some("image/jpeg")).unwrap() {
            Extracted::Image { mime, data, .. } => {
                assert_eq!(mime, "image/jpeg");
                assert_eq!(data, b64);
            }
            _ => panic!("expected image"),
        }
    }
}
