//! `fs_glob` / `fs_grep`: gitignore-aware file search used by the terminal agent's tools.

use std::fs::{self, File, FileTimes};
use std::path::Path;
use std::time::{Duration, SystemTime};
use zeechat_lib::error::AppError;
use zeechat_lib::host::search_fs::{glob, grep};

fn write(root: &Path, rel: &str, body: &[u8]) {
    let p = root.join(rel);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, body).unwrap();
}

fn tree() -> tempfile::TempDir {
    let d = tempfile::tempdir().unwrap();
    let r = d.path();
    write(r, ".gitignore", b"dist/\n");
    write(r, "dist/a.ts", b"const needle = 1;\n");
    write(r, "src/a.ts", b"line one\nconst Needle = 2;\nneedle again\n");
    write(r, "src/b.md", b"# needle doc\n");
    write(r, "bin.dat", b"needle\0\x01\x02 binary");
    write(r, ".git/config", b"needle in git\n");
    d
}

fn set_mtime(p: &Path, secs: u64) {
    let f = File::options().write(true).open(p).unwrap();
    f.set_times(FileTimes::new().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(secs))).unwrap();
}

#[test]
fn glob_respects_gitignore() {
    let d = tree();
    let r = glob(d.path(), "**/*.ts", 100).unwrap();
    assert_eq!(r.files, vec!["src/a.ts"]);
    assert!(!r.truncated);
}

#[test]
fn glob_skips_dot_git() {
    let d = tree();
    let r = glob(d.path(), "**/*", 100).unwrap();
    assert!(r.files.iter().all(|f| !f.starts_with(".git/")), "{:?}", r.files);
    assert!(r.files.contains(&".gitignore".to_string()));
}

#[test]
fn glob_orders_newest_first() {
    let d = tempfile::tempdir().unwrap();
    for (name, t) in [("old.txt", 1000), ("new.txt", 3000), ("mid.txt", 2000)] {
        write(d.path(), name, b"x");
        set_mtime(&d.path().join(name), t);
    }
    let r = glob(d.path(), "*.txt", 100).unwrap();
    assert_eq!(r.files, vec!["new.txt", "mid.txt", "old.txt"]);
}

#[test]
fn glob_truncates_at_limit() {
    let d = tempfile::tempdir().unwrap();
    for i in 0..5 {
        write(d.path(), &format!("f{i}.txt"), b"x");
        set_mtime(&d.path().join(format!("f{i}.txt")), 1000 + i);
    }
    let r = glob(d.path(), "*.txt", 3).unwrap();
    assert_eq!(r.files, vec!["f4.txt", "f3.txt", "f2.txt"]);
    assert!(r.truncated);
}

#[test]
fn glob_bad_pattern_is_parse_error() {
    let d = tree();
    assert!(matches!(glob(d.path(), "[", 10), Err(AppError::Parse { .. })));
}

#[test]
fn grep_finds_line_numbers() {
    let d = tree();
    let r = grep(d.path(), "needle", None, false, 100).unwrap();
    let mut got: Vec<_> = r.matches.iter().map(|m| (m.file.as_str(), m.line, m.text.as_str())).collect();
    got.sort();
    assert_eq!(got, vec![("src/a.ts", 3, "needle again"), ("src/b.md", 1, "# needle doc")]);
    assert!(!r.truncated);
}

#[test]
fn grep_include_filter() {
    let d = tree();
    let r = grep(d.path(), "needle", Some("*.ts"), false, 100).unwrap();
    assert_eq!(r.matches.len(), 1);
    assert_eq!(r.matches[0].file, "src/a.ts");
    let r = grep(d.path(), "needle", Some("src/*.md"), false, 100).unwrap();
    assert_eq!(r.matches.len(), 1);
    assert_eq!(r.matches[0].file, "src/b.md");
}

#[test]
fn grep_case_insensitive() {
    let d = tree();
    let r = grep(d.path(), "needle", Some("*.ts"), true, 100).unwrap();
    assert_eq!(r.matches.iter().map(|m| m.line).collect::<Vec<_>>(), vec![2, 3]);
}

#[test]
fn grep_skips_binary() {
    let d = tree();
    let r = grep(d.path(), "binary", None, false, 100).unwrap();
    assert!(r.matches.is_empty(), "{:?}", r.matches.len());
}

#[test]
fn grep_bad_regex_is_parse_error() {
    let d = tree();
    assert!(matches!(grep(d.path(), "(", None, false, 10), Err(AppError::Parse { .. })));
}

#[test]
fn grep_truncates_and_caps_text() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "a.txt", format!("{}\nx\nx\n", "y".repeat(900)).as_bytes());
    let r = grep(d.path(), "y|x", None, false, 2).unwrap();
    assert_eq!(r.matches.len(), 2);
    assert!(r.truncated);
    assert_eq!(r.matches[0].text.chars().count(), 500);
}

#[test]
fn missing_or_non_directory_dir_is_an_io_error() {
    let d = tree();
    let missing = d.path().join("nope");
    let file = d.path().join("src/a.ts");
    for dir in [missing.as_path(), file.as_path()] {
        match glob(dir, "*", 10) {
            Err(AppError::Io { message }) => assert!(message.contains(&dir.display().to_string()), "{message}"),
            other => panic!("glob: {other:?}"),
        }
        match grep(dir, "x", None, false, 10) {
            Err(AppError::Io { message }) => assert!(message.contains(&dir.display().to_string()), "{message}"),
            other => panic!("grep: {other:?}"),
        }
    }
}

#[test]
fn grep_continues_past_non_utf8_lines() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "latin.txt", b"caf\xe9 au lait\nsecond needle\n");
    let r = grep(d.path(), "needle", None, false, 10).unwrap();
    assert_eq!(r.matches.len(), 1);
    assert_eq!(r.matches[0].line, 2);
    let r = grep(d.path(), "au lait", None, false, 10).unwrap();
    assert_eq!(r.matches.len(), 1, "the non-UTF-8 line itself is searchable");
}

#[test]
fn grep_text_has_no_trailing_cr() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "crlf.txt", b"first\r\nneedle here\r\nlast\r\n");
    let r = grep(d.path(), "needle", None, false, 10).unwrap();
    assert_eq!(r.matches[0].text, "needle here");
}

#[test]
fn grep_truncates_multibyte_on_char_boundary() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "m.txt", "é".repeat(600).as_bytes());
    let r = grep(d.path(), "é", None, false, 10).unwrap();
    assert_eq!(r.matches[0].text, "é".repeat(500));
}

/// The terminal's grep tool searches one file by passing its name as `include`, with glob
/// characters put in classes (`[[]`, `[]]`, `[{]`, `[}]`, `[*]`, `[?]`): those must match literally.
#[test]
fn grep_include_with_class_escaped_name_matches_literally() {
    let d = tempfile::tempdir().unwrap();
    write(d.path(), "[id].tsx", b"needle\n");
    write(d.path(), "[...slug].tsx", b"needle\n");
    write(d.path(), "{a,b}.ts", b"needle\n");
    write(d.path(), "i.tsx", b"needle\n");
    write(d.path(), "a.ts", b"needle\n");
    for (inc, want) in [("[[]id[]].tsx", "[id].tsx"), ("[[]...slug[]].tsx", "[...slug].tsx"), ("[{]a,b[}].ts", "{a,b}.ts")] {
        let r = grep(d.path(), "needle", Some(inc), false, 100).unwrap();
        let files: Vec<_> = r.matches.iter().map(|m| m.file.as_str()).collect();
        assert_eq!(files, vec![want], "include {inc}");
    }
}
