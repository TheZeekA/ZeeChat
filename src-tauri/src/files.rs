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

    if kind == "application/zip" || kind.starts_with("application/vnd.openxmlformats-officedocument.") {
        let found = match docx_text(bytes)? {
            Some(text) => Some((DOCX_MIME, text)),
            None => match xlsx_text(bytes)? {
                Some(text) => Some((XLSX_MIME, text)),
                None => pptx_text(bytes)?.map(|text| (PPTX_MIME, text)),
            },
        };
        if let Some((mime, text)) = found {
            return Ok(Extracted::File { name: name.to_string(), mime: mime.into(), text: truncate(text), size });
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

const DOCX_MIME: &str = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MIME: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX_MIME: &str = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

type Archive<'a> = zip::ZipArchive<std::io::Cursor<&'a [u8]>>;

/// Reads XML parts out of an Office zip under one shared size budget (the parts of a small file can
/// expand enormously).
struct OfficeParts<'a> {
    archive: Archive<'a>,
    budget: u64,
}

impl<'a> OfficeParts<'a> {
    fn open(bytes: &'a [u8]) -> Option<Self> {
        zip::ZipArchive::new(std::io::Cursor::new(bytes))
            .ok()
            .map(|archive| OfficeParts { archive, budget: MAX_DOCX_XML_BYTES })
    }

    fn has(&self, name: &str) -> bool {
        self.archive.index_for_name(name).is_some()
    }

    fn names(&self) -> Vec<String> {
        self.archive.file_names().map(str::to_string).collect()
    }

    fn read(&mut self, name: &str) -> AppResult<Option<String>> {
        use std::io::Read;
        let f = match self.archive.by_name(name) {
            Ok(f) => f,
            Err(_) => return Ok(None),
        };
        let mut xml = String::new();
        f.take(self.budget + 1).read_to_string(&mut xml).map_err(|e| AppError::parse(e.to_string()))?;
        if xml.len() as u64 > self.budget {
            return Err(AppError::parse("This document is too large to read."));
        }
        self.budget -= xml.len() as u64;
        Ok(Some(xml))
    }

    /// Numbered parts such as `ppt/slides/slide7.xml`, in numeric order.
    fn numbered(&self, prefix: &str, suffix: &str) -> Vec<String> {
        let mut found: Vec<(u32, String)> = self
            .names()
            .into_iter()
            .filter_map(|n| {
                let num = n.strip_prefix(prefix)?.strip_suffix(suffix)?.parse().ok()?;
                Some((num, n))
            })
            .collect();
        found.sort();
        found.into_iter().map(|(_, n)| n).collect()
    }
}

fn unescape_xml(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn docx_text(bytes: &[u8]) -> AppResult<Option<String>> {
    let Some(mut parts) = OfficeParts::open(bytes) else { return Ok(None) };
    let Some(xml) = parts.read("word/document.xml")? else { return Ok(None) };
    let with_breaks = xml
        .replace("</w:p>", "\n")
        .replace("<w:tab/>", "\t")
        .replace("<w:br/>", "\n");
    Ok(Some(clean_text(&unescape_xml(&strip_tags(&with_breaks)))))
}

/// Each element `<tag …>…</tag>` (or self-closing `<tag …/>`) in `xml`, as (start tag, inner XML).
/// Only an exact tag name matches (`<c` does not match `<cols>`).
fn elements<'x>(xml: &'x str, tag: &str) -> Vec<(&'x str, &'x str)> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(i) = rest.find(&open) {
        let after = &rest[i + open.len()..];
        if !after.starts_with([' ', '>', '/']) {
            rest = after;
            continue;
        }
        let Some(gt) = after.find('>') else { break };
        let start = &after[..gt];
        let body = &after[gt + 1..];
        if start.ends_with('/') {
            out.push((start, ""));
            rest = body;
            continue;
        }
        match body.find(&close) {
            Some(end) => {
                out.push((start, &body[..end]));
                rest = &body[end + close.len()..];
            }
            None => break,
        }
    }
    out
}

fn attr<'x>(start_tag: &'x str, name: &str) -> Option<&'x str> {
    let key = format!(" {name}=\"");
    let i = start_tag.find(&key)? + key.len();
    let len = start_tag[i..].find('"')?;
    Some(&start_tag[i..i + len])
}

/// Zero-based column of a cell reference such as `C12`.
fn column_index(cell_ref: &str) -> Option<usize> {
    let letters: Vec<u8> = cell_ref.bytes().take_while(u8::is_ascii_alphabetic).collect();
    if letters.is_empty() {
        return None;
    }
    let n = letters.iter().fold(0usize, |n, b| n * 26 + (b.to_ascii_uppercase() - b'A') as usize + 1);
    Some(n - 1)
}

/// Sheets as `## <name>` followed by tab-separated rows.
fn xlsx_text(bytes: &[u8]) -> AppResult<Option<String>> {
    let Some(mut parts) = OfficeParts::open(bytes) else { return Ok(None) };
    if !parts.has("xl/workbook.xml") {
        return Ok(None);
    }
    let workbook = parts.read("xl/workbook.xml")?.unwrap_or_default();
    let names: Vec<String> = elements(&workbook, "sheet")
        .into_iter()
        .map(|(start, _)| unescape_xml(attr(start, "name").unwrap_or("")))
        .collect();
    let shared: Vec<String> = parts
        .read("xl/sharedStrings.xml")?
        .map(|xml| elements(&xml, "si").into_iter().map(|(_, inner)| unescape_xml(&strip_tags(inner))).collect())
        .unwrap_or_default();
    let mut sheets = Vec::new();
    for (i, part) in parts.numbered("xl/worksheets/sheet", ".xml").into_iter().enumerate() {
        let xml = parts.read(&part)?.unwrap_or_default();
        let title = names.get(i).filter(|n| !n.is_empty()).cloned().unwrap_or_else(|| format!("Sheet {}", i + 1));
        let mut lines = vec![format!("## {title}")];
        for (_, row) in elements(&xml, "row") {
            let mut cells: Vec<String> = Vec::new();
            for (start, inner) in elements(row, "c") {
                let value = || elements(inner, "v").first().map(|(_, v)| unescape_xml(v)).unwrap_or_default();
                let text = match attr(start, "t") {
                    Some("s") => value().trim().parse::<usize>().ok().and_then(|i| shared.get(i).cloned()).unwrap_or_default(),
                    Some("inlineStr") => unescape_xml(&strip_tags(inner)),
                    _ => value(),
                };
                let col = attr(start, "r").and_then(column_index).unwrap_or(cells.len());
                if col >= cells.len() {
                    cells.resize(col, String::new());
                    cells.push(text);
                } else {
                    cells[col] = text;
                }
            }
            while cells.last().is_some_and(|c| c.is_empty()) {
                cells.pop();
            }
            if !cells.is_empty() {
                lines.push(cells.join("\t"));
            }
        }
        sheets.push(lines.join("\n"));
    }
    Ok(Some(sheets.join("\n\n")))
}

/// Slides as `## Slide N` followed by their text, one paragraph per line.
fn pptx_text(bytes: &[u8]) -> AppResult<Option<String>> {
    let Some(mut parts) = OfficeParts::open(bytes) else { return Ok(None) };
    if !parts.has("ppt/presentation.xml") {
        return Ok(None);
    }
    let mut slides = Vec::new();
    for (i, part) in parts.numbered("ppt/slides/slide", ".xml").into_iter().enumerate() {
        let xml = parts.read(&part)?.unwrap_or_default();
        let paragraphs: Vec<String> = elements(&xml, "a:p")
            .into_iter()
            .map(|(_, inner)| unescape_xml(&strip_tags(&inner.replace("<a:br/>", "\n"))))
            .filter(|p| !p.trim().is_empty())
            .collect();
        slides.push(format!("## Slide {}\n{}", i + 1, paragraphs.join("\n")));
    }
    Ok(Some(slides.join("\n\n")))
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

    fn zip_of(parts: &[(&str, &str)]) -> Vec<u8> {
        use std::io::Write;
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, body) in parts {
            w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(body.as_bytes()).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    #[test]
    fn xlsx_text_is_extracted() {
        let bytes = zip_of(&[
            ("[Content_Types].xml", "<Types/>"),
            ("xl/workbook.xml", r#"<workbook><sheets><sheet name="Sales &amp; Q1" sheetId="1" r:id="rId1"/><sheet name="Two" sheetId="2" r:id="rId2"/></sheets></workbook>"#),
            ("xl/sharedStrings.xml", r#"<sst><si><t>Region</t></si><si><r><t>Mā</t></r><r><t>ori</t></r></si></sst>"#),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet><cols><col min="1"/></cols><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>a &lt; b</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>42.5</v></c><c r="C2"/></row></sheetData></worksheet>"#,
            ),
            ("xl/worksheets/sheet2.xml", r#"<worksheet><sheetData><row r="1"><c r="A1" t="str"><f>1+1</f><v>2</v></c></row></sheetData></worksheet>"#),
        ]);
        match extract_from_bytes("book.xlsx", &bytes, None).unwrap() {
            Extracted::File { text, mime, .. } => {
                assert_eq!(text, "## Sales & Q1\nRegion\t\ta < b\nMāori\t42.5\n\n## Two\n2");
                assert_eq!(mime, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
            }
            _ => panic!("expected file"),
        }
    }

    #[test]
    fn pptx_text_is_extracted() {
        let slide = |t: &str| format!(r#"<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{t}</a:t></a:r></a:p><a:p><a:r><a:t>more</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#);
        let (s1, s2, s10) = (slide("First"), slide("Second"), slide("Tenth &amp; last"));
        let bytes = zip_of(&[
            ("[Content_Types].xml", "<Types/>"),
            ("ppt/presentation.xml", "<p:presentation/>"),
            ("ppt/slides/slide10.xml", &s10),
            ("ppt/slides/slide2.xml", &s2),
            ("ppt/slides/slide1.xml", &s1),
        ]);
        match extract_from_bytes("deck.pptx", &bytes, None).unwrap() {
            Extracted::File { text, mime, .. } => {
                assert_eq!(text, "## Slide 1\nFirst\nmore\n\n## Slide 2\nSecond\nmore\n\n## Slide 3\nTenth & last\nmore");
                assert_eq!(mime, "application/vnd.openxmlformats-officedocument.presentationml.presentation");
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
