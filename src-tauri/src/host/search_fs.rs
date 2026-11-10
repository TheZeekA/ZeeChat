//! File search for the terminal agent's `glob` / `grep` tools (host-only commands `fs_glob`,
//! `fs_grep`). Walks respect `.gitignore` / `.ignore` (even outside a git repo), skip `.git`,
//! and report paths relative to the searched directory with `/` separators.

use crate::error::{AppError, AppResult};
use globset::{Glob, GlobBuilder, GlobMatcher};
use grep_regex::RegexMatcherBuilder;
use grep_searcher::sinks::Lossy;
use grep_searcher::{BinaryDetection, SearcherBuilder};
use ignore::{DirEntry, WalkBuilder};
use serde::Serialize;
use std::path::Path;
use std::time::SystemTime;

/// Longest `text` returned for a grep match, in characters.
const MAX_LINE_CHARS: usize = 500;

#[derive(Debug, Serialize)]
pub struct GlobResult {
    pub files: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct GrepMatch {
    pub file: String,
    pub line: u64,
    pub text: String,
}

#[derive(Debug, Serialize)]
pub struct GrepResult {
    pub matches: Vec<GrepMatch>,
    pub truncated: bool,
}

fn matcher(pattern: &str) -> AppResult<GlobMatcher> {
    let g: Glob = GlobBuilder::new(pattern)
        .literal_separator(true)
        .build()
        .map_err(|e| AppError::parse(format!("invalid glob '{pattern}': {e}")))?;
    Ok(g.compile_matcher())
}

/// Regular files under `dir` as (relative `/` path, absolute entry), in walk order.
fn walk(dir: &Path) -> impl Iterator<Item = (String, DirEntry)> + '_ {
    WalkBuilder::new(dir)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .filter_entry(|e| e.file_name() != ".git")
        .build()
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_some_and(|t| t.is_file()))
        .filter_map(move |e| {
            let rel = e.path().strip_prefix(dir).ok()?;
            let rel = rel.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
            Some((rel, e))
        })
}

/// A missing or non-directory `dir` is an error (an empty result would read as "no matches").
fn check_dir(dir: &Path) -> AppResult<()> {
    if dir.is_dir() {
        Ok(())
    } else {
        Err(AppError::io(format!("not a directory or does not exist: {}", dir.display())))
    }
}

/// Files matching `pattern` (a glob over the relative path), newest modification first.
pub fn glob(dir: &Path, pattern: &str, limit: usize) -> AppResult<GlobResult> {
    check_dir(dir)?;
    let m = matcher(pattern)?;
    let mut found: Vec<(SystemTime, String)> = walk(dir)
        .filter(|(rel, _)| m.is_match(rel))
        .map(|(rel, e)| (e.metadata().and_then(|md| md.modified().map_err(Into::into)).unwrap_or(SystemTime::UNIX_EPOCH), rel))
        .collect();
    found.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let truncated = found.len() > limit;
    found.truncate(limit);
    Ok(GlobResult { files: found.into_iter().map(|(_, f)| f).collect(), truncated })
}

/// Lines matching the regex `pattern`. `include` is a glob tried against both the relative path
/// and the bare file name, so `*.ts` matches at any depth and `src/*.ts` matches by path.
/// Binary files (a NUL byte) are skipped. Stops after `limit` matches.
pub fn grep(dir: &Path, pattern: &str, include: Option<&str>, case_insensitive: bool, limit: usize) -> AppResult<GrepResult> {
    check_dir(dir)?;
    let re = RegexMatcherBuilder::new()
        .case_insensitive(case_insensitive)
        .build(pattern)
        .map_err(|e| AppError::parse(format!("invalid regex: {e}")))?;
    let inc = include.map(matcher).transpose()?;
    let mut searcher = SearcherBuilder::new().line_number(true).binary_detection(BinaryDetection::quit(0)).build();
    let mut matches = Vec::new();
    let mut truncated = false;
    'files: for (rel, e) in walk(dir) {
        if let Some(inc) = &inc {
            let name = e.file_name().to_string_lossy();
            if !inc.is_match(&rel) && !inc.is_match(&*name) {
                continue;
            }
        }
        let mut full = false;
        let res = searcher.search_path(
            &re,
            e.path(),
            Lossy(|line, text| {
                if matches.len() >= limit {
                    full = true;
                    return Ok(false);
                }
                let text = text.trim_end_matches(['\r', '\n']);
                matches.push(GrepMatch { file: rel.clone(), line, text: text.chars().take(MAX_LINE_CHARS).collect() });
                Ok(true)
            }),
        );
        if full {
            truncated = true;
            break 'files;
        }
        // Unreadable files are skipped, not fatal (non-UTF-8 lines are searched lossily).
        let _ = res;
    }
    Ok(GrepResult { matches, truncated })
}
