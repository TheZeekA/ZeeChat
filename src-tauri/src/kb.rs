//! Local knowledge bases (RAG): document chunking, chunk/embedding storage and hybrid search
//! (brute-force cosine over stored vectors + FTS5 BM25, fused with reciprocal rank fusion).
//! Embeddings are computed by the frontend through the user's provider and stored here as
//! little-endian f32 BLOBs, normalised once on write so cosine similarity is a dot product.

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::files::{self, Extracted};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tauri::State;

/// Target chunk size in characters (~512 tokens).
pub const CHUNK_TARGET: usize = 2000;
/// Characters repeated from the end of the previous chunk of the same section (~15%).
pub const CHUNK_OVERLAP: usize = 300;
/// Text limit when extracting a document for indexing (chat attachments stop at 200k).
pub const KB_MAX_CHARS: usize = 20_000_000;
/// Reciprocal rank fusion constant.
pub const RRF_K: f64 = 60.0;

// ---- chunking ------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Chunk {
    pub text: String,
    /// Markdown heading path ("Guide › Setup"), plus "p. N" for paged (PDF) text.
    pub heading: Option<String>,
}

#[derive(Debug, Clone)]
struct Unit {
    text: String,
    len: usize,
    section: usize,
    heading: Option<String>,
    /// Separator before this unit when it follows another one in a chunk.
    glue: &'static str,
}

fn char_len(s: &str) -> usize {
    s.chars().count()
}

/// `# Title` → (1, "Title"). Up to three leading spaces, 1–6 hashes, then a space (or nothing).
fn markdown_heading(line: &str) -> Option<(usize, String)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let t = &line[indent..];
    let level = t.chars().take_while(|c| *c == '#').count();
    if level == 0 || level > 6 {
        return None;
    }
    let rest = &t[level..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim().to_string();
    if title.is_empty() {
        return None;
    }
    Some((level, title))
}

fn label(stack: &[(usize, String)], page: Option<usize>) -> Option<String> {
    let path = stack.iter().map(|(_, t)| t.as_str()).collect::<Vec<_>>().join(" › ");
    match (path.is_empty(), page) {
        (true, None) => None,
        (true, Some(p)) => Some(format!("p. {p}")),
        (false, None) => Some(path),
        (false, Some(p)) => Some(format!("{path} · p. {p}")),
    }
}

/// Paragraphs (blank-line separated; a heading starts a new one) tagged with their heading path.
/// Form feeds split pages (the PDF extractor joins pages with them); fenced code is never a heading.
fn paragraphs(text: &str) -> Vec<Unit> {
    let pages: Vec<&str> = text.split('\x0c').collect();
    let paged = pages.len() > 1;
    let mut stack: Vec<(usize, String)> = vec![];
    let mut section = 0usize;
    let mut out: Vec<Unit> = vec![];
    let mut in_fence = false;
    for (pi, page) in pages.iter().enumerate() {
        let page_no = paged.then_some(pi + 1);
        if paged {
            section += 1;
        }
        let mut para = String::new();
        let mut flush = |para: &mut String, stack: &[(usize, String)], section: usize| {
            let t = para.trim_end();
            if !t.trim().is_empty() {
                out.push(Unit { text: t.to_string(), len: char_len(t), section, heading: label(stack, page_no), glue: "\n\n" });
            }
            para.clear();
        };
        for line in page.lines() {
            let t = line.trim_start();
            let fence = t.starts_with("```") || t.starts_with("~~~");
            if !in_fence && !fence {
                if let Some((level, title)) = markdown_heading(line) {
                    flush(&mut para, &stack, section);
                    while stack.last().is_some_and(|(l, _)| *l >= level) {
                        stack.pop();
                    }
                    stack.push((level, title));
                    section += 1;
                    para.push_str(line);
                    continue;
                }
                if line.trim().is_empty() {
                    flush(&mut para, &stack, section);
                    continue;
                }
            }
            if fence {
                in_fence = !in_fence;
            }
            if !para.is_empty() {
                para.push('\n');
            }
            para.push_str(line);
        }
        flush(&mut para, &stack, section);
    }
    out
}

/// Splits after sentence ends (`.`, `!`, `?` followed by whitespace) and newlines; the pieces
/// concatenate back to the input.
fn sentences(text: &str) -> Vec<&str> {
    let mut out = vec![];
    let mut start = 0;
    let mut chars = text.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        let end_mark = matches!(c, '.' | '!' | '?' | '。' | '！' | '？');
        let next_ws = chars.peek().is_some_and(|(_, n)| n.is_whitespace());
        if c == '\n' || (end_mark && (next_ws || chars.peek().is_none())) {
            let mut end = i + c.len_utf8();
            while let Some((j, n)) = chars.peek().copied() {
                if !n.is_whitespace() {
                    break;
                }
                end = j + n.len_utf8();
                chars.next();
            }
            out.push(&text[start..end]);
            start = end;
        }
    }
    if start < text.len() {
        out.push(&text[start..]);
    }
    out
}

/// Cuts text with no usable sentence boundary into pieces of at most `target` characters,
/// preferring the last whitespace in the second half of each piece.
fn hard_split(text: &str, target: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = vec![];
    let mut i = 0;
    while i < chars.len() {
        let mut end = (i + target).min(chars.len());
        if end < chars.len() {
            if let Some(ws) = (i + target / 2..end).rev().find(|&j| chars[j].is_whitespace()) {
                end = ws + 1;
            }
        }
        let piece: String = chars[i..end].iter().collect();
        if !piece.trim().is_empty() {
            out.push(piece.trim().to_string());
        }
        i = end;
    }
    out
}

/// A paragraph longer than `target` → sentence-packed pieces (hard-split when a sentence is too long).
fn split_long(text: &str, target: usize) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let mut cur = String::new();
    let mut cur_len = 0;
    for s in sentences(text) {
        let n = char_len(s);
        if n > target {
            if !cur.trim().is_empty() {
                out.push(cur.trim().to_string());
            }
            cur.clear();
            cur_len = 0;
            out.extend(hard_split(s, target));
            continue;
        }
        if cur_len + n > target && !cur.trim().is_empty() {
            out.push(cur.trim().to_string());
            cur.clear();
            cur_len = 0;
        }
        cur.push_str(s);
        cur_len += n;
    }
    if !cur.trim().is_empty() {
        out.push(cur.trim().to_string());
    }
    out
}

/// The last ~`n` characters of `text`, starting at a sentence boundary (or at least a word boundary).
fn overlap_tail(text: &str, n: usize) -> String {
    let total = char_len(text);
    if n == 0 || total == 0 {
        return String::new();
    }
    let tail: String = text.chars().skip(total.saturating_sub(n)).collect();
    if total <= n {
        return tail.trim().to_string();
    }
    // Drop a partial first sentence when the next one starts in the first half of the tail.
    let parts = sentences(&tail);
    if parts.len() > 1 && parts[0].len() <= tail.len() / 2 {
        return tail[parts[0].len()..].trim().to_string();
    }
    match tail.find(char::is_whitespace) {
        Some(i) => tail[i..].trim().to_string(),
        None => tail.trim().to_string(),
    }
}

/// Recursive split: Markdown sections → paragraphs → sentences → characters, packed greedily into
/// chunks of about `target` characters. A new chunk of the same section repeats the last `overlap`
/// characters of the previous one. Tiny sections merge with the next one.
pub fn chunk_text(text: &str, target: usize, overlap: usize) -> Vec<Chunk> {
    let mut units: Vec<Unit> = vec![];
    for u in paragraphs(text) {
        if u.len <= target {
            units.push(u);
            continue;
        }
        for (i, piece) in split_long(&u.text, target).into_iter().enumerate() {
            let len = char_len(&piece);
            units.push(Unit { text: piece, len, section: u.section, heading: u.heading.clone(), glue: if i == 0 { u.glue } else { " " } });
        }
    }

    let mut chunks: Vec<Chunk> = vec![];
    let mut buf = String::new();
    let mut buf_len = 0usize;
    let mut buf_heading: Option<String> = None;
    let mut buf_section = usize::MAX;
    for u in units {
        if buf_len == 0 {
            buf = u.text;
            buf_len = u.len;
            buf_heading = u.heading;
            buf_section = u.section;
            continue;
        }
        let glue_len = u.glue.chars().count();
        let fits = buf_len + glue_len + u.len <= target;
        if fits && (u.section == buf_section || buf_len < target / 4) {
            buf.push_str(u.glue);
            buf.push_str(&u.text);
            buf_len += glue_len + u.len;
            // A merged subsection is more specific than its parent heading.
            if let (Some(h), Some(prev)) = (&u.heading, &buf_heading) {
                if h.starts_with(prev.as_str()) {
                    buf_heading = Some(h.clone());
                }
            }
            buf_section = u.section;
            continue;
        }
        let tail = if u.section == buf_section { overlap_tail(&buf, overlap) } else { String::new() };
        chunks.push(Chunk { text: std::mem::take(&mut buf).trim().to_string(), heading: buf_heading.take() });
        if tail.is_empty() {
            buf = u.text;
        } else {
            buf = format!("{tail}{}{}", u.glue, u.text);
        }
        buf_len = char_len(&buf);
        buf_heading = u.heading;
        buf_section = u.section;
    }
    if buf_len > 0 {
        chunks.push(Chunk { text: buf.trim().to_string(), heading: buf_heading });
    }
    chunks.retain(|c| !c.text.is_empty());
    chunks
}

/// Reads a file for indexing: PDFs page by page (joined with form feeds, so chunks carry page numbers),
/// everything else through the attachment extractor with a much higher text limit.
pub fn text_for_index(name: &str, bytes: &[u8]) -> AppResult<String> {
    files::ensure_attachment_size(bytes.len() as u64)?;
    if infer::get(bytes).map(|t| t.mime_type()) == Some("application/pdf") {
        let pages = files::guard_extract(|| {
            pdf_extract::extract_text_from_mem_by_pages(bytes).map_err(|e| AppError::parse(format!("Could not read PDF: {e}")))
        })?;
        return Ok(pages.iter().map(|p| files::clean_text(p)).collect::<Vec<_>>().join("\n\x0c\n"));
    }
    match files::extract_from_bytes_limited(name, bytes, None, KB_MAX_CHARS)? {
        Extracted::File { text, .. } => Ok(text),
        Extracted::Image { .. } => Err(AppError::io(format!("{name} is an image; only documents can be indexed"))),
    }
}

// ---- vectors ---------------------------------------------------------------------------

fn normalized(v: &[f32]) -> Vec<f32> {
    let norm = v.iter().map(|x| (*x as f64) * (*x as f64)).sum::<f64>().sqrt();
    if norm == 0.0 {
        return v.to_vec();
    }
    v.iter().map(|x| (*x as f64 / norm) as f32).collect()
}

pub fn encode_vector(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

pub fn decode_vector(b: &[u8]) -> Vec<f32> {
    b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

/// RRF score, cosine similarity, vector rank, keyword rank of one chunk.
type Fused = (f64, Option<f32>, Option<usize>, Option<usize>);

fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// Free text → FTS5 query: every word quoted, ORed (ranking is BM25's job, not an AND filter).
fn fts_or_query(q: &str) -> Option<String> {
    let mut seen = std::collections::HashSet::new();
    let tokens: Vec<String> = q
        .split(|c: char| !c.is_alphanumeric())
        .map(|t| t.to_lowercase())
        .filter(|t| t.chars().count() >= 2 || !t.is_ascii())
        .filter(|t| seen.insert(t.clone()))
        .take(32)
        .map(|t| format!("\"{t}\""))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" OR "))
    }
}

// ---- types -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KnowledgeBase {
    pub id: String,
    pub name: String,
    pub embed_provider_id: String,
    pub embed_model: String,
    /// Embedding size, fixed by the first stored vector (NULL until then / after a reset).
    pub dims: Option<i64>,
    pub ephemeral: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub doc_count: i64,
    pub chunk_count: i64,
    /// Chunks that have an embedding.
    pub embedded_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KbDocument {
    pub id: String,
    pub kb_id: String,
    pub name: String,
    pub size: i64,
    pub chunk_count: i64,
    pub added_at: i64,
    /// "indexing" | "ready" | "error"
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChunkText {
    pub id: i64,
    pub doc_id: String,
    pub text: String,
    pub heading: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Prepared {
    pub document: KbDocument,
    pub chunks: Vec<ChunkText>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KbChunk {
    pub id: i64,
    pub kb_id: String,
    pub doc_id: String,
    pub doc_name: String,
    pub heading: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KbHit {
    pub chunk_id: i64,
    pub kb_id: String,
    pub doc_id: String,
    pub doc_name: String,
    pub heading: Option<String>,
    pub text: String,
    pub ord: i64,
    /// Fused RRF score.
    pub score: f64,
    /// Cosine similarity to the query (when vector search ran and found this chunk).
    pub vector_score: Option<f32>,
    /// 1-based rank in the vector list.
    pub vector_rank: Option<usize>,
    /// 1-based rank in the BM25 list.
    pub keyword_rank: Option<usize>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

const KB_COLS: &str = "k.id, k.name, k.embed_provider_id, k.embed_model, k.dims, k.ephemeral, k.created_at, k.updated_at, \
    (SELECT COUNT(*) FROM kb_documents d WHERE d.kb_id = k.id), \
    (SELECT COUNT(*) FROM kb_chunks c WHERE c.kb_id = k.id), \
    (SELECT COUNT(*) FROM kb_chunks c WHERE c.kb_id = k.id AND c.embedding IS NOT NULL)";

fn row_to_kb(r: &rusqlite::Row) -> rusqlite::Result<KnowledgeBase> {
    Ok(KnowledgeBase {
        id: r.get(0)?,
        name: r.get(1)?,
        embed_provider_id: r.get(2)?,
        embed_model: r.get(3)?,
        dims: r.get(4)?,
        ephemeral: r.get(5)?,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
        doc_count: r.get(8)?,
        chunk_count: r.get(9)?,
        embedded_count: r.get(10)?,
    })
}

const DOC_COLS: &str = "id, kb_id, name, size, chunk_count, added_at, status, error";

fn row_to_doc(r: &rusqlite::Row) -> rusqlite::Result<KbDocument> {
    Ok(KbDocument {
        id: r.get(0)?,
        kb_id: r.get(1)?,
        name: r.get(2)?,
        size: r.get(3)?,
        chunk_count: r.get(4)?,
        added_at: r.get(5)?,
        status: r.get(6)?,
        error: r.get(7)?,
    })
}

fn get_kb(c: &Connection, id: &str) -> AppResult<KnowledgeBase> {
    c.query_row(&format!("SELECT {KB_COLS} FROM knowledge_bases k WHERE k.id = ?1"), [id], row_to_kb)
        .optional()?
        .ok_or_else(|| AppError::Db { message: format!("knowledge base {id} not found") })
}

fn get_doc(c: &Connection, id: &str) -> AppResult<KbDocument> {
    c.query_row(&format!("SELECT {DOC_COLS} FROM kb_documents WHERE id = ?1"), [id], row_to_doc)
        .optional()?
        .ok_or_else(|| AppError::Db { message: format!("document {id} not found") })
}

fn placeholders(n: usize, from: usize) -> String {
    (0..n).map(|i| format!("?{}", i + from)).collect::<Vec<_>>().join(", ")
}

/// Deletes the temporary ("Index instead of pasting") KBs of one chat, or of every chat (`None`).
/// Runs before the chat rows go, while `conversation_kbs` still links them.
pub fn drop_chat_ephemeral(c: &Connection, conversation_id: Option<&str>) -> AppResult<()> {
    match conversation_id {
        Some(id) => c.execute(
            "DELETE FROM knowledge_bases WHERE ephemeral = 1 AND id IN (SELECT kb_id FROM conversation_kbs WHERE conversation_id = ?1)",
            [id],
        )?,
        None => c.execute(
            "DELETE FROM knowledge_bases WHERE ephemeral = 1 AND id IN (SELECT kb_id FROM conversation_kbs)",
            [],
        )?,
    };
    Ok(())
}

/// Marks documents whose chunks all have embeddings as ready (also clears a stale "cancelled" error).
fn finish_ready_documents(c: &Connection, kb_id: &str) -> AppResult<()> {
    c.execute(
        "UPDATE kb_documents SET status = 'ready', error = NULL WHERE kb_id = ?1 AND status != 'ready' AND chunk_count > 0 \
         AND NOT EXISTS (SELECT 1 FROM kb_chunks c WHERE c.doc_id = kb_documents.id AND c.embedding IS NULL)",
        [kb_id],
    )?;
    Ok(())
}

impl Db {
    pub fn kb_list(&self, include_ephemeral: bool) -> AppResult<Vec<KnowledgeBase>> {
        self.with(|c| {
            let sql = format!(
                "SELECT {KB_COLS} FROM knowledge_bases k {} ORDER BY k.ephemeral, k.created_at, k.rowid",
                if include_ephemeral { "" } else { "WHERE k.ephemeral = 0" }
            );
            let mut st = c.prepare(&sql)?;
            let rows = st.query_map([], row_to_kb)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn kb_create(&self, name: &str, embed_provider_id: &str, embed_model: &str, ephemeral: bool) -> AppResult<KnowledgeBase> {
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        self.with(|c| {
            c.execute(
                "INSERT INTO knowledge_bases (id, name, embed_provider_id, embed_model, ephemeral, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                params![id, name, embed_provider_id, embed_model, ephemeral, now],
            )?;
            get_kb(c, &id)
        })
    }

    /// Renames / changes the embedding model. A different provider or model invalidates every stored
    /// vector: embeddings are cleared and the documents go back to "indexing" (the caller re-embeds).
    pub fn kb_update(&self, id: &str, name: &str, embed_provider_id: &str, embed_model: &str) -> AppResult<KnowledgeBase> {
        self.tx(|c| {
            let old = get_kb(c, id)?;
            c.execute(
                "UPDATE knowledge_bases SET name = ?2, embed_provider_id = ?3, embed_model = ?4, updated_at = ?5 WHERE id = ?1",
                params![id, name, embed_provider_id, embed_model, now_ms()],
            )?;
            if old.embed_provider_id != embed_provider_id || old.embed_model != embed_model {
                reset_embeddings(c, id)?;
            }
            get_kb(c, id)
        })
    }

    /// "Re-index all": clears every vector (and the recorded size) so the caller re-embeds all chunks.
    pub fn kb_reset_embeddings(&self, id: &str) -> AppResult<KnowledgeBase> {
        self.tx(|c| {
            reset_embeddings(c, id)?;
            get_kb(c, id)
        })
    }

    pub fn kb_delete(&self, id: &str) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM knowledge_bases WHERE id = ?1", [id])?;
            Ok(())
        })
    }

    /// Removes temporary KBs no chat links to (left over from a new chat that was never sent).
    pub fn kb_cleanup_ephemeral(&self) -> AppResult<usize> {
        self.with(|c| {
            Ok(c.execute(
                "DELETE FROM knowledge_bases WHERE ephemeral = 1 AND id NOT IN (SELECT kb_id FROM conversation_kbs)",
                [],
            )?)
        })
    }

    pub fn kb_list_documents(&self, kb_id: &str) -> AppResult<Vec<KbDocument>> {
        self.with(|c| {
            let mut st = c.prepare(&format!("SELECT {DOC_COLS} FROM kb_documents WHERE kb_id = ?1 ORDER BY added_at, rowid"))?;
            let rows = st.query_map([kb_id], row_to_doc)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn kb_delete_document(&self, doc_id: &str) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM kb_documents WHERE id = ?1", [doc_id])?;
            Ok(())
        })
    }

    pub fn kb_set_document_status(&self, doc_id: &str, status: &str, error: Option<&str>) -> AppResult<()> {
        self.with(|c| {
            c.execute("UPDATE kb_documents SET status = ?2, error = ?3 WHERE id = ?1", params![doc_id, status, error])?;
            Ok(())
        })
    }

    /// Chunks `text` and stores the document and its chunks (without embeddings, status "indexing").
    pub fn kb_prepare(&self, kb_id: &str, name: &str, size: i64, text: &str) -> AppResult<Prepared> {
        let chunks = chunk_text(text, CHUNK_TARGET, CHUNK_OVERLAP);
        let doc_id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        self.with(|c| {
            get_kb(c, kb_id)?;
            let tx = c.unchecked_transaction()?;
            let (status, error) = if chunks.is_empty() { ("error", Some("No text found in this file.")) } else { ("indexing", None) };
            tx.execute(
                "INSERT INTO kb_documents (id, kb_id, name, size, chunk_count, added_at, status, error) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![doc_id, kb_id, name, size, chunks.len() as i64, now, status, error],
            )?;
            let mut out = Vec::with_capacity(chunks.len());
            {
                let mut ins = tx.prepare("INSERT INTO kb_chunks (kb_id, doc_id, ord, text, heading) VALUES (?1, ?2, ?3, ?4, ?5)")?;
                let mut fts = tx.prepare("INSERT INTO kb_chunks_fts (rowid, text, kb_id) VALUES (?1, ?2, ?3)")?;
                for (i, ch) in chunks.iter().enumerate() {
                    ins.execute(params![kb_id, doc_id, i as i64, ch.text, ch.heading])?;
                    let id = tx.last_insert_rowid();
                    let indexed = match &ch.heading {
                        Some(h) => format!("{h}\n{}", ch.text),
                        None => ch.text.clone(),
                    };
                    fts.execute(params![id, indexed, kb_id])?;
                    out.push(ChunkText { id, doc_id: doc_id.clone(), text: ch.text.clone(), heading: ch.heading.clone() });
                }
            }
            tx.execute("UPDATE knowledge_bases SET updated_at = ?2 WHERE id = ?1", params![kb_id, now])?;
            tx.commit()?;
            Ok(Prepared { document: get_doc(c, &doc_id)?, chunks: out })
        })
    }

    /// Chunks still waiting for an embedding (one document, or the whole KB), in document order.
    pub fn kb_pending_chunks(&self, kb_id: &str, doc_id: Option<&str>) -> AppResult<Vec<ChunkText>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT c.id, c.doc_id, c.text, c.heading FROM kb_chunks c JOIN kb_documents d ON d.id = c.doc_id \
                 WHERE c.kb_id = ?1 AND c.embedding IS NULL AND (?2 IS NULL OR c.doc_id = ?2) ORDER BY d.added_at, d.rowid, c.ord",
            )?;
            let rows = st.query_map(params![kb_id, doc_id], |r| {
                Ok(ChunkText { id: r.get(0)?, doc_id: r.get(1)?, text: r.get(2)?, heading: r.get(3)? })
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    /// Stores (normalised) embeddings. The first vector fixes the KB's size; a different size is an error
    /// (the embedding model changed: re-index). Documents with every chunk embedded become "ready".
    pub fn kb_store_embeddings(&self, kb_id: &str, ids: &[i64], vectors: &[Vec<f32>]) -> AppResult<()> {
        if ids.len() != vectors.len() {
            return Err(AppError::parse(format!("{} chunk ids but {} embeddings", ids.len(), vectors.len())));
        }
        self.with(|c| {
            let kb = get_kb(c, kb_id)?;
            let mut dims = kb.dims;
            let tx = c.unchecked_transaction()?;
            {
                let mut st = tx.prepare("UPDATE kb_chunks SET embedding = ?2 WHERE id = ?1 AND kb_id = ?3")?;
                for (id, v) in ids.iter().zip(vectors) {
                    if v.is_empty() {
                        return Err(AppError::parse("The embedding model returned an empty vector."));
                    }
                    match dims {
                        Some(d) if d != v.len() as i64 => {
                            return Err(AppError::parse(format!(
                                "Embedding size changed ({d} → {}): the embedding model is different. Re-index this knowledge base.",
                                v.len()
                            )))
                        }
                        Some(_) => {}
                        None => dims = Some(v.len() as i64),
                    }
                    st.execute(params![id, encode_vector(&normalized(v)), kb_id])?;
                }
            }
            tx.execute("UPDATE knowledge_bases SET dims = ?2, updated_at = ?3 WHERE id = ?1", params![kb_id, dims, now_ms()])?;
            finish_ready_documents(&tx, kb_id)?;
            tx.commit()?;
            Ok(())
        })
    }

    pub fn kb_get_chunks(&self, ids: &[i64]) -> AppResult<Vec<KbChunk>> {
        if ids.is_empty() {
            return Ok(vec![]);
        }
        self.with(|c| {
            let sql = format!(
                "SELECT c.id, c.kb_id, c.doc_id, d.name, c.heading, c.text FROM kb_chunks c JOIN kb_documents d ON d.id = c.doc_id \
                 WHERE c.id IN ({})",
                placeholders(ids.len(), 1)
            );
            let mut st = c.prepare(&sql)?;
            let rows = st.query_map(params_from_iter(ids.iter()), |r| {
                Ok(KbChunk { id: r.get(0)?, kb_id: r.get(1)?, doc_id: r.get(2)?, doc_name: r.get(3)?, heading: r.get(4)?, text: r.get(5)? })
            })?;
            let mut by_id: HashMap<i64, KbChunk> = rows.collect::<Result<Vec<_>, _>>()?.into_iter().map(|k| (k.id, k)).collect();
            Ok(ids.iter().filter_map(|id| by_id.remove(id)).collect())
        })
    }

    /// Hybrid search over the given KBs: cosine similarity (query vector vs every stored vector of the same
    /// size) and FTS5 BM25, each truncated to its top candidates and fused with reciprocal rank fusion
    /// (score = Σ 1/(60 + rank)). Either side may be absent (no query vector / no usable words).
    pub fn kb_search(&self, kb_ids: &[String], query_vec: Option<&[f32]>, query_text: &str, k: usize) -> AppResult<Vec<KbHit>> {
        if kb_ids.is_empty() || k == 0 {
            return Ok(vec![]);
        }
        let candidates = (k * 5).max(50);
        self.with(|c| {
            let ids = placeholders(kb_ids.len(), 1);

            // Vector side: brute force over normalised vectors.
            let mut vector: Vec<(i64, f32)> = vec![];
            if let Some(q) = query_vec.filter(|q| !q.is_empty()) {
                let q = normalized(q);
                let mut st = c.prepare(&format!("SELECT id, embedding FROM kb_chunks WHERE embedding IS NOT NULL AND kb_id IN ({ids})"))?;
                let mut rows = st.query(params_from_iter(kb_ids.iter()))?;
                while let Some(r) = rows.next()? {
                    let blob = r.get_ref(1)?.as_blob().map_err(|e| AppError::Db { message: e.to_string() })?;
                    if blob.len() != q.len() * 4 {
                        continue; // other model / stale size: only keyword search can find it
                    }
                    vector.push((r.get(0)?, dot(&q, &decode_vector(blob))));
                }
                vector.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
                vector.truncate(candidates);
            }

            // Keyword side: BM25 (FTS5 `rank`), any of the query's words.
            let mut keyword: Vec<i64> = vec![];
            if let Some(q) = fts_or_query(query_text) {
                let sql = format!(
                    "SELECT rowid FROM kb_chunks_fts WHERE kb_chunks_fts MATCH ?{} AND kb_id IN ({ids}) ORDER BY rank LIMIT {candidates}",
                    kb_ids.len() + 1
                );
                let mut st = c.prepare(&sql)?;
                let mut args: Vec<rusqlite::types::Value> = kb_ids.iter().map(|s| s.clone().into()).collect();
                args.push(q.into());
                let rows = st.query_map(params_from_iter(args.iter()), |r| r.get::<_, i64>(0))?;
                keyword = rows.collect::<Result<Vec<_>, _>>()?;
            }

            // Reciprocal rank fusion.
            let mut fused: HashMap<i64, Fused> = HashMap::new();
            for (i, (id, sim)) in vector.iter().enumerate() {
                let e = fused.entry(*id).or_insert((0.0, None, None, None));
                e.0 += 1.0 / (RRF_K + (i + 1) as f64);
                e.1 = Some(*sim);
                e.2 = Some(i + 1);
            }
            for (i, id) in keyword.iter().enumerate() {
                let e = fused.entry(*id).or_insert((0.0, None, None, None));
                e.0 += 1.0 / (RRF_K + (i + 1) as f64);
                e.3 = Some(i + 1);
            }
            let mut ranked: Vec<(i64, Fused)> = fused.into_iter().collect();
            ranked.sort_by(|a, b| {
                b.1 .0
                    .partial_cmp(&a.1 .0)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| b.1 .1.unwrap_or(-1.0).partial_cmp(&a.1 .1.unwrap_or(-1.0)).unwrap_or(std::cmp::Ordering::Equal))
                    .then_with(|| a.0.cmp(&b.0))
            });
            ranked.truncate(k);
            if ranked.is_empty() {
                return Ok(vec![]);
            }

            let chunk_ids: Vec<i64> = ranked.iter().map(|(id, _)| *id).collect();
            let sql = format!(
                "SELECT c.id, c.kb_id, c.doc_id, d.name, c.heading, c.text, c.ord FROM kb_chunks c JOIN kb_documents d ON d.id = c.doc_id \
                 WHERE c.id IN ({})",
                placeholders(chunk_ids.len(), 1)
            );
            let mut st = c.prepare(&sql)?;
            let rows = st.query_map(params_from_iter(chunk_ids.iter()), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    (r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, String>(5)?, r.get::<_, i64>(6)?),
                ))
            })?;
            let mut details: HashMap<i64, _> = rows.collect::<Result<Vec<_>, _>>()?.into_iter().collect();
            Ok(ranked
                .into_iter()
                .filter_map(|(id, (score, sim, vrank, krank))| {
                    let (kb_id, doc_id, doc_name, heading, text, ord) = details.remove(&id)?;
                    Some(KbHit { chunk_id: id, kb_id, doc_id, doc_name, heading, text, ord, score, vector_score: sim, vector_rank: vrank, keyword_rank: krank })
                })
                .collect())
        })
    }

    pub fn kb_conversation_list(&self, conversation_id: &str) -> AppResult<Vec<String>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT ck.kb_id FROM conversation_kbs ck JOIN knowledge_bases k ON k.id = ck.kb_id WHERE ck.conversation_id = ?1 ORDER BY k.created_at, k.rowid",
            )?;
            let rows = st.query_map([conversation_id], |r| r.get::<_, String>(0))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    /// Replaces the KBs attached to a chat. Temporary KBs that get detached are deleted.
    pub fn kb_conversation_set(&self, conversation_id: &str, kb_ids: &[String]) -> AppResult<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let before: Vec<String> = {
                let mut st = tx.prepare("SELECT kb_id FROM conversation_kbs WHERE conversation_id = ?1")?;
                let rows = st.query_map([conversation_id], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            tx.execute("DELETE FROM conversation_kbs WHERE conversation_id = ?1", [conversation_id])?;
            for id in kb_ids {
                tx.execute(
                    "INSERT OR IGNORE INTO conversation_kbs (conversation_id, kb_id) VALUES (?1, ?2)",
                    params![conversation_id, id],
                )?;
            }
            for id in before.iter().filter(|id| !kb_ids.contains(id)) {
                tx.execute(
                    "DELETE FROM knowledge_bases WHERE id = ?1 AND ephemeral = 1 AND id NOT IN (SELECT kb_id FROM conversation_kbs)",
                    [id],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
    }
}

fn reset_embeddings(c: &Connection, id: &str) -> AppResult<()> {
    c.execute("UPDATE kb_chunks SET embedding = NULL WHERE kb_id = ?1", [id])?;
    c.execute("UPDATE knowledge_bases SET dims = NULL, updated_at = ?2 WHERE id = ?1", params![id, now_ms()])?;
    c.execute(
        "UPDATE kb_documents SET status = 'indexing', error = NULL WHERE kb_id = ?1 AND chunk_count > 0",
        [id],
    )?;
    Ok(())
}

// ---- Tauri commands --------------------------------------------------------------------

#[tauri::command]
pub async fn kb_list(db: State<'_, Db>, include_ephemeral: bool) -> AppResult<Vec<KnowledgeBase>> {
    db.kb_list(include_ephemeral)
}
#[tauri::command]
pub async fn kb_create(
    db: State<'_, Db>,
    name: String,
    embed_provider_id: String,
    embed_model: String,
    ephemeral: bool,
) -> AppResult<KnowledgeBase> {
    db.kb_create(&name, &embed_provider_id, &embed_model, ephemeral)
}
#[tauri::command]
pub async fn kb_update(db: State<'_, Db>, id: String, name: String, embed_provider_id: String, embed_model: String) -> AppResult<KnowledgeBase> {
    db.kb_update(&id, &name, &embed_provider_id, &embed_model)
}
#[tauri::command]
pub async fn kb_reset_embeddings(db: State<'_, Db>, id: String) -> AppResult<KnowledgeBase> {
    db.kb_reset_embeddings(&id)
}
#[tauri::command]
pub async fn kb_delete(db: State<'_, Db>, id: String) -> AppResult<()> {
    db.kb_delete(&id)
}
#[tauri::command]
pub async fn kb_list_documents(db: State<'_, Db>, kb_id: String) -> AppResult<Vec<KbDocument>> {
    db.kb_list_documents(&kb_id)
}
#[tauri::command]
pub async fn kb_delete_document(db: State<'_, Db>, doc_id: String) -> AppResult<()> {
    db.kb_delete_document(&doc_id)
}
#[tauri::command]
pub async fn kb_set_document_status(db: State<'_, Db>, doc_id: String, status: String, error: Option<String>) -> AppResult<()> {
    db.kb_set_document_status(&doc_id, &status, error.as_deref())
}
/// Extracts a file from disk, chunks it and stores the chunks (no embeddings yet).
#[tauri::command]
pub async fn kb_prepare_document(db: State<'_, Db>, kb_id: String, path: String) -> AppResult<Prepared> {
    let (name, size, text) = tauri::async_runtime::spawn_blocking(move || -> AppResult<(String, i64, String)> {
        files::ensure_attachment_size(std::fs::metadata(&path)?.len())?;
        let bytes = std::fs::read(&path)?;
        let name = std::path::Path::new(&path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "file".into());
        let text = text_for_index(&name, &bytes)?;
        Ok((name, bytes.len() as i64, text))
    })
    .await
    .map_err(|e| AppError::io(e.to_string()))??;
    db.kb_prepare(&kb_id, &name, size, &text)
}
/// Same for text that is already extracted (pasted / dropped attachments without a path).
#[tauri::command]
pub async fn kb_prepare_text(db: State<'_, Db>, kb_id: String, name: String, text: String) -> AppResult<Prepared> {
    db.kb_prepare(&kb_id, &name, text.len() as i64, &text)
}
#[tauri::command]
pub async fn kb_pending_chunks(db: State<'_, Db>, kb_id: String, doc_id: Option<String>) -> AppResult<Vec<ChunkText>> {
    db.kb_pending_chunks(&kb_id, doc_id.as_deref())
}
#[tauri::command]
pub async fn kb_store_embeddings(db: State<'_, Db>, kb_id: String, ids: Vec<i64>, vectors: Vec<Vec<f32>>) -> AppResult<()> {
    db.kb_store_embeddings(&kb_id, &ids, &vectors)
}
#[tauri::command]
pub async fn kb_search(db: State<'_, Db>, kb_ids: Vec<String>, query_vec: Option<Vec<f32>>, query_text: String, k: usize) -> AppResult<Vec<KbHit>> {
    db.kb_search(&kb_ids, query_vec.as_deref(), &query_text, k)
}
#[tauri::command]
pub async fn kb_get_chunks(db: State<'_, Db>, ids: Vec<i64>) -> AppResult<Vec<KbChunk>> {
    db.kb_get_chunks(&ids)
}
#[tauri::command]
pub async fn kb_conversation_list(db: State<'_, Db>, conversation_id: String) -> AppResult<Vec<String>> {
    db.kb_conversation_list(&conversation_id)
}
#[tauri::command]
pub async fn kb_conversation_set(db: State<'_, Db>, conversation_id: String, kb_ids: Vec<String>) -> AppResult<()> {
    db.kb_conversation_set(&conversation_id, &kb_ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Conversation;

    fn prose(sentences: usize, seed: &str) -> String {
        (0..sentences).map(|i| format!("{seed} sentence number {i} talks about things. ")).collect::<String>().trim().to_string()
    }

    #[test]
    fn short_text_is_one_chunk_without_heading() {
        let c = chunk_text("Just a note.\n\nAnother line.", 2000, 300);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].text, "Just a note.\n\nAnother line.");
        assert_eq!(c[0].heading, None);
        assert!(chunk_text("   \n\n  ", 2000, 300).is_empty());
    }

    #[test]
    fn chunks_carry_the_markdown_heading_path() {
        let text = format!(
            "# Guide\n\nIntro text.\n\n## Setup\n\n{}\n\n## Usage\n\n{}\n\n# Appendix\n\n{}",
            prose(30, "setup"),
            prose(30, "usage"),
            prose(30, "appendix")
        );
        let c = chunk_text(&text, 2000, 300);
        let headings: Vec<Option<&str>> = c.iter().map(|c| c.heading.as_deref()).collect();
        assert!(headings.contains(&Some("Guide › Setup")), "{headings:?}");
        assert!(headings.contains(&Some("Guide › Usage")), "{headings:?}");
        assert!(headings.contains(&Some("Appendix")), "{headings:?}");
        // the tiny "# Guide / Intro" section merged into the next one
        assert!(c[0].text.starts_with("# Guide\n\nIntro text.\n\n## Setup"));
        // a section change never carries overlap from the previous section
        let usage = c.iter().find(|c| c.heading.as_deref() == Some("Guide › Usage")).unwrap();
        assert!(usage.text.starts_with("## Usage"));
        for ch in &c {
            assert!(ch.text.chars().count() <= 2000 + 300 + 2, "chunk too long: {}", ch.text.len());
        }
    }

    #[test]
    fn long_text_splits_with_overlap() {
        let text = prose(200, "alpha");
        let c = chunk_text(&text, 2000, 300);
        assert!(c.len() >= 4, "{}", c.len());
        for pair in c.windows(2) {
            let next_start: String = pair[1].text.chars().take(60).collect();
            assert!(pair[0].text.contains(&next_start), "no overlap between chunks: {next_start:?}");
            // overlap starts at a sentence boundary
            assert!(pair[1].text.starts_with("alpha sentence number"), "{}", &pair[1].text[..40]);
        }
        for ch in &c {
            let n = ch.text.chars().count();
            assert!(n <= 2000 + 300 + 2 && n > 300, "{n}");
        }
        // every sentence survives
        for i in [0, 57, 199] {
            assert!(c.iter().any(|ch| ch.text.contains(&format!("number {i} talks"))));
        }
    }

    #[test]
    fn form_feeds_become_page_markers_and_code_comments_are_not_headings() {
        let text = format!("# Report\n\n{}\x0c{}\n\n```sh\n# not a heading\necho hi\n```", prose(5, "one"), prose(5, "two"));
        let c = chunk_text(&text, 400, 50);
        let headings: Vec<String> = c.iter().filter_map(|c| c.heading.clone()).collect();
        assert!(headings.iter().any(|h| h == "Report · p. 1"), "{headings:?}");
        assert!(headings.iter().any(|h| h == "Report · p. 2"), "{headings:?}");
        assert!(!headings.iter().any(|h| h.contains("not a heading")), "{headings:?}");
    }

    #[test]
    fn unbroken_unicode_is_hard_split_safely() {
        let text = "é".repeat(5000);
        let c = chunk_text(&text, 2000, 300);
        assert!(c.len() >= 3);
        assert!(c.iter().all(|ch| ch.text.chars().all(|x| x == 'é' || x == ' ')));
        let total: usize = c.iter().map(|ch| ch.text.chars().count()).sum();
        assert!(total >= 5000);
    }

    #[test]
    fn vectors_roundtrip_as_little_endian_f32() {
        let v = vec![1.0f32, -2.5, 0.125];
        let b = encode_vector(&v);
        assert_eq!(b.len(), 12);
        assert_eq!(&b[0..4], &1.0f32.to_le_bytes());
        assert_eq!(decode_vector(&b), v);
        let n = normalized(&[3.0, 4.0]);
        assert!((n[0] - 0.6).abs() < 1e-6 && (n[1] - 0.8).abs() < 1e-6);
    }

    fn conv(db: &Db, id: &str) {
        db.create_conversation(Conversation {
            id: id.into(),
            title: "t".into(),
            created_at: 1,
            updated_at: 1,
            provider_id: "p".into(),
            model_id: "m".into(),
            system_prompt: None,
            pinned: false,
            archived: false,
            params: None,
            active_leaf_id: None,
            project_id: None,
        })
        .unwrap();
    }

    fn fts_rows(db: &Db) -> i64 {
        db.0.lock().unwrap().query_row("SELECT COUNT(*) FROM kb_chunks_fts", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn kb_crud_prepare_embed_and_status() {
        let db = Db::open_in_memory().unwrap();
        let kb = db.kb_create("Docs", "ollama", "nomic-embed-text", false).unwrap();
        assert_eq!(kb.dims, None);
        assert_eq!(db.kb_list(false).unwrap().len(), 1);

        let p = db.kb_prepare(&kb.id, "a.md", 10, &format!("# A\n\n{}", prose(80, "apple"))).unwrap();
        assert_eq!(p.document.status, "indexing");
        assert!(p.chunks.len() >= 2);
        assert_eq!(p.document.chunk_count, p.chunks.len() as i64);
        assert_eq!(fts_rows(&db), p.chunks.len() as i64);
        assert_eq!(db.kb_pending_chunks(&kb.id, None).unwrap().len(), p.chunks.len());

        // half the chunks embedded: still indexing
        let ids: Vec<i64> = p.chunks.iter().map(|c| c.id).collect();
        db.kb_store_embeddings(&kb.id, &ids[..1], &[vec![1.0, 0.0, 0.0]]).unwrap();
        assert_eq!(db.kb_list_documents(&kb.id).unwrap()[0].status, "indexing");
        assert_eq!(db.kb_pending_chunks(&kb.id, Some(&p.document.id)).unwrap().len(), ids.len() - 1);
        let rest: Vec<Vec<f32>> = ids[1..].iter().map(|_| vec![0.0, 2.0, 0.0]).collect();
        db.kb_store_embeddings(&kb.id, &ids[1..], &rest).unwrap();
        let kb2 = &db.kb_list(false).unwrap()[0];
        assert_eq!(kb2.dims, Some(3));
        assert_eq!(kb2.embedded_count, ids.len() as i64);
        assert_eq!(db.kb_list_documents(&kb.id).unwrap()[0].status, "ready");

        // a different size is rejected (embedding model changed)
        let err = db.kb_store_embeddings(&kb.id, &ids[..1], &[vec![1.0; 4]]).unwrap_err();
        assert!(err.to_string().contains("Re-index"), "{err}");

        // empty documents are an error straight away
        let empty = db.kb_prepare(&kb.id, "empty.txt", 0, "  ").unwrap();
        assert_eq!(empty.document.status, "error");

        // changing the model clears the vectors
        let kb3 = db.kb_update(&kb.id, "Docs 2", "ollama", "mxbai-embed-large").unwrap();
        assert_eq!(kb3.name, "Docs 2");
        assert_eq!(kb3.dims, None);
        assert_eq!(kb3.embedded_count, 0);
        assert_eq!(db.kb_list_documents(&kb.id).unwrap()[0].status, "indexing");
        // renaming alone keeps them
        db.kb_store_embeddings(&kb.id, &ids, &rest.iter().chain(std::iter::once(&vec![0.0, 2.0, 0.0])).cloned().collect::<Vec<_>>()).unwrap();
        let kb4 = db.kb_update(&kb.id, "Docs 3", "ollama", "mxbai-embed-large").unwrap();
        assert_eq!(kb4.embedded_count, ids.len() as i64);

        db.kb_set_document_status(&p.document.id, "error", Some("cancelled")).unwrap();
        assert_eq!(db.kb_list_documents(&kb.id).unwrap()[0].error.as_deref(), Some("cancelled"));

        // deleting a document removes its chunks and their index rows
        db.kb_delete_document(&p.document.id).unwrap();
        assert_eq!(fts_rows(&db), 0);
        assert_eq!(db.kb_list(false).unwrap()[0].chunk_count, 0);
        db.kb_delete(&kb.id).unwrap();
        assert!(db.kb_list(true).unwrap().is_empty());
    }

    #[test]
    fn hybrid_search_fuses_vector_and_keyword_ranks() {
        let db = Db::open_in_memory().unwrap();
        let kb = db.kb_create("K", "p", "m", false).unwrap();
        let other = db.kb_create("Other", "p", "m", false).unwrap();
        let a = db.kb_prepare(&kb.id, "cats.md", 1, "# Cats\n\nCats purr and sleep all day.").unwrap();
        let b = db.kb_prepare(&kb.id, "dogs.md", 1, "# Dogs\n\nDogs bark at the mailman.").unwrap();
        let c = db.kb_prepare(&kb.id, "fish.md", 1, "Fish swim in water quietly.").unwrap();
        let o = db.kb_prepare(&other.id, "cats2.md", 1, "Cats elsewhere purr too.").unwrap();
        db.kb_store_embeddings(&kb.id, &[a.chunks[0].id], &[vec![1.0, 0.0]]).unwrap();
        db.kb_store_embeddings(&kb.id, &[b.chunks[0].id], &[vec![0.0, 1.0]]).unwrap();
        db.kb_store_embeddings(&kb.id, &[c.chunks[0].id], &[vec![0.7, 0.7]]).unwrap();
        db.kb_store_embeddings(&other.id, &[o.chunks[0].id], &[vec![1.0, 0.0]]).unwrap();

        // vector only
        let hits = db.kb_search(&[kb.id.clone()], Some(&[0.9, 0.1]), "", 3).unwrap();
        assert_eq!(hits.iter().map(|h| h.doc_name.as_str()).collect::<Vec<_>>(), vec!["cats.md", "fish.md", "dogs.md"]);
        assert!(hits[0].vector_score.unwrap() > 0.99);
        assert_eq!(hits[0].heading.as_deref(), Some("Cats"));

        // keyword only (any word; headings are indexed too)
        let hits = db.kb_search(&[kb.id.clone()], None, "why do dogs bark?", 5).unwrap();
        assert_eq!(hits[0].doc_name, "dogs.md");
        assert_eq!(hits[0].keyword_rank, Some(1));
        assert_eq!(hits[0].vector_rank, None);

        // fused: a chunk found by both lists beats chunks found by one
        let hits = db.kb_search(&[kb.id.clone()], Some(&[0.0, 1.0]), "mailman", 3).unwrap();
        assert_eq!(hits[0].doc_name, "dogs.md");
        assert!((hits[0].score - 2.0 / 61.0).abs() < 1e-9);
        assert!(hits[1].score < hits[0].score);

        // scoped to the given KBs; vectors of another size are skipped
        let hits = db.kb_search(&[other.id.clone()], Some(&[1.0, 0.0]), "purr", 5).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].doc_name, "cats2.md");
        let hits = db.kb_search(&[kb.id.clone()], Some(&[1.0, 0.0, 0.0]), "", 5).unwrap();
        assert!(hits.is_empty());
        // punctuation-only or empty queries are fine
        assert!(db.kb_search(&[kb.id.clone()], None, "\"()*", 5).unwrap().is_empty());
        assert_eq!(db.kb_search(&[kb.id.clone(), other.id.clone()], None, "cats", 5).unwrap().len(), 2);

        let got = db.kb_get_chunks(&[b.chunks[0].id, a.chunks[0].id, 9999]).unwrap();
        assert_eq!(got.iter().map(|c| c.doc_name.as_str()).collect::<Vec<_>>(), vec!["dogs.md", "cats.md"]);
    }

    #[test]
    fn chat_links_and_ephemeral_kbs_follow_their_chat() {
        let db = Db::open_in_memory().unwrap();
        conv(&db, "c1");
        conv(&db, "c2");
        let shared = db.kb_create("Shared", "p", "m", false).unwrap();
        let temp = db.kb_create("big.pdf", "p", "m", true).unwrap();
        let draft = db.kb_create("draft.pdf", "p", "m", true).unwrap();
        db.kb_prepare(&temp.id, "big.pdf", 1, "temporary text").unwrap();
        assert_eq!(db.kb_list(false).unwrap().len(), 1);
        assert_eq!(db.kb_list(true).unwrap().len(), 3);

        db.kb_conversation_set("c1", &[shared.id.clone(), temp.id.clone()]).unwrap();
        db.kb_conversation_set("c2", &[shared.id.clone()]).unwrap();
        assert_eq!(db.kb_conversation_list("c1").unwrap(), vec![shared.id.clone(), temp.id.clone()]);

        // deleting a chat deletes its temporary KB (and its index rows), not shared ones or drafts
        db.delete_conversation("c1").unwrap();
        let left: Vec<String> = db.kb_list(true).unwrap().into_iter().map(|k| k.id).collect();
        assert_eq!(left, vec![shared.id.clone(), draft.id.clone()]);
        assert_eq!(fts_rows(&db), 0);
        assert_eq!(db.kb_conversation_list("c2").unwrap(), vec![shared.id.clone()]);

        // detaching a temporary KB deletes it
        db.kb_conversation_set("c2", &[shared.id.clone(), draft.id.clone()]).unwrap();
        db.kb_conversation_set("c2", &[shared.id.clone()]).unwrap();
        assert_eq!(db.kb_list(true).unwrap().len(), 1);

        // startup cleanup: unlinked temporary KBs go
        db.kb_create("orphan", "p", "m", true).unwrap();
        assert_eq!(db.kb_cleanup_ephemeral().unwrap(), 1);

        // deleting a KB unlinks it; delete-all keeps shared KBs
        let t2 = db.kb_create("t2", "p", "m", true).unwrap();
        db.kb_conversation_set("c2", &[shared.id.clone(), t2.id.clone()]).unwrap();
        db.delete_all_conversations().unwrap();
        assert_eq!(db.kb_list(true).unwrap().len(), 1);
        db.kb_delete(&shared.id).unwrap();
        assert!(db.kb_list(true).unwrap().is_empty());
    }

    #[test]
    fn text_for_index_rejects_images_and_reads_text() {
        assert_eq!(text_for_index("a.md", b"# Hi\n\nthere").unwrap(), "# Hi\n\nthere");
        let png: [u8; 16] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R'];
        assert!(text_for_index("a.png", &png).is_err());
        let pdf = std::fs::read(format!("{}/tests/fixtures/sample.pdf", env!("CARGO_MANIFEST_DIR"))).unwrap();
        assert!(text_for_index("sample.pdf", &pdf).unwrap().contains("PDF fixture text"));
    }
}
