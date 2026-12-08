//! Workspace module tests. Run through `cargo test --test workspace_harness` (and through `--lib` once
//! P99 wires the module into lib.rs).

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::git::*;
use super::preview::*;
use super::pty::*;
use super::*;

fn s(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

fn sh_git(dir: &Path, args: &[&str]) {
    let o = Command::new("git").current_dir(dir).args(args).output().expect("git runs");
    assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
}

/// A fresh repository with one commit (a.txt, b.txt, old.txt) and a local identity.
fn temp_repo() -> Option<(tempfile::TempDir, PathBuf)> {
    if !git_available() {
        eprintln!("git not installed: skipping");
        return None;
    }
    let td = tempfile::tempdir().unwrap();
    let dir = dunce::canonicalize(td.path()).unwrap();
    sh_git(&dir, &["init", "-q", "-b", "main"]);
    sh_git(&dir, &["config", "user.name", "RouterChat Test"]);
    sh_git(&dir, &["config", "user.email", "test@example.invalid"]);
    sh_git(&dir, &["config", "commit.gpgsign", "false"]);
    sh_git(&dir, &["config", "core.autocrlf", "false"]);
    fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
    fs::write(dir.join("b.txt"), "bee\n").unwrap();
    fs::write(dir.join("old.txt"), "moving file\nwith two lines\n").unwrap();
    sh_git(&dir, &["add", "-A"]);
    sh_git(&dir, &["commit", "-q", "-m", "initial"]);
    Some((td, dir))
}

fn file<'a>(st: &'a GitStatus, path: &str) -> &'a GitFile {
    st.files.iter().find(|f| f.path == path).unwrap_or_else(|| panic!("{path} not in status: {:#?}", st.files))
}

// ───────────────────────── pure parsing

#[test]
fn status_v2_parsing() {
    let raw = b"# branch.oid 1234567890abcdef\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
1 .M N... 100644 100644 100644 aaaa bbbb a file.txt\0\
1 M. N... 100644 100644 100644 aaaa bbbb b.txt\0\
2 R. N... 100644 100644 100644 aaaa bbbb R100 new name.txt\0old name.txt\0\
u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflict.txt\0\
? untracked dir/c.txt\0";
    let (b, files) = parse_status_v2(raw);
    assert_eq!(b.head.as_deref(), Some("main"));
    assert_eq!(b.upstream.as_deref(), Some("origin/main"));
    assert_eq!((b.ahead, b.behind), (2, 1));
    assert_eq!(files.len(), 5);
    assert_eq!((files[0].path.as_str(), files[0].staged, files[0].unstaged), ("a file.txt", false, true));
    assert_eq!((files[1].index.as_str(), files[1].staged, files[1].unstaged), ("M", true, false));
    assert_eq!(files[2].path, "new name.txt");
    assert_eq!(files[2].orig_path.as_deref(), Some("old name.txt"));
    assert!(files[3].conflicted && !files[3].staged);
    assert!(files[4].untracked && files[4].path == "untracked dir/c.txt");

    let (b, _) = parse_status_v2(b"# branch.oid (initial)\0# branch.head (detached)\0");
    assert_eq!((b.oid, b.head), (None, None));
}

#[test]
fn numstat_and_log_parsing() {
    let m = parse_numstat_z(b"3\t1\ta.txt\0-\t-\timg.png\0" as &[u8]);
    assert_eq!(m["a.txt"], (Some(3), Some(1)));
    assert_eq!(m["img.png"], (None, None));
    let m = parse_numstat_z(b"0\t0\t\0old.txt\0new.txt\0" as &[u8]);
    assert_eq!(m["new.txt"], (Some(0), Some(0)));
    let log = parse_log("abc\u{1f}ab\u{1f}Subject: here\u{1f}Me\u{1f}1700000000\u{1e}\ndef\u{1f}de\u{1f}Second\u{1f}You\u{1f}1700000001\u{1e}\n");
    assert_eq!(log.len(), 2);
    assert_eq!((log[0].subject.as_str(), log[1].date), ("Subject: here", 1_700_000_001));
}

#[test]
fn stamps_and_pruning() {
    let t = UNIX_EPOCH + Duration::from_secs(1_733_490_000); // 2024-12-06 13:00:00 UTC
    assert_eq!(stamp(t), "20241206-130000");
    let st = stamp(t);
    assert_eq!(parse_stamp(&st), Some(t));
    assert_eq!(parse_stamp(&format!("{st}-2")), Some(t));
    assert_eq!(stamp(UNIX_EPOCH), "19700101-000000");
    assert_eq!(stamp(UNIX_EPOCH + Duration::from_secs(951_782_400)), "20000229-000000"); // leap day
    assert!(parse_stamp("notes").is_none() && parse_stamp("20241399-000000").is_none());

    let td = tempfile::tempdir().unwrap();
    let now = SystemTime::now();
    let old = td.path().join(stamp(now - Duration::from_secs(15 * 24 * 3600)));
    let recent = td.path().join(stamp(now - Duration::from_secs(24 * 3600)));
    let other = td.path().join("keep-me");
    for d in [&old, &recent, &other] {
        fs::create_dir_all(d.join("x")).unwrap();
        fs::write(d.join("x").join("f.txt"), "x").unwrap();
    }
    assert_eq!(prune_backups(td.path(), BACKUP_MAX_AGE, now), 1);
    assert!(!old.exists() && recent.exists() && other.exists());
}

#[test]
fn utf8_decoder_keeps_split_characters() {
    let text = "héllo → 世界 🎉 done";
    let bytes = text.as_bytes();
    for split in 1..bytes.len() {
        let mut d = Utf8Decoder::default();
        let mut out = d.push(&bytes[..split]);
        out.push_str(&d.push(&bytes[split..]));
        out.push_str(&d.finish());
        assert_eq!(out, text, "split at {split}");
    }
    // byte by byte
    let mut d = Utf8Decoder::default();
    let out: String = bytes.iter().map(|b| d.push(&[*b])).collect();
    assert_eq!(out, text);
    // invalid bytes become U+FFFD, decoding continues
    let mut d = Utf8Decoder::default();
    assert_eq!(d.push(b"a\xffb"), "a\u{fffd}b");
    assert_eq!(d.push(b"\xe4\xb8"), "");
    assert_eq!(d.finish(), "\u{fffd}");
}

#[test]
fn startup_cursor_request_is_answered() {
    assert_eq!(answer_startup_dsr("\x1b[6n"), Some(String::new()));
    assert_eq!(answer_startup_dsr("\x1b[?9001h\x1b[6nrest"), Some("\x1b[?9001hrest".into()));
    assert_eq!(answer_startup_dsr("hello"), None);
}

#[test]
fn command_line_splitting() {
    assert_eq!(split_command_line("cmd /c echo hi"), vec!["cmd", "/c", "echo", "hi"]);
    assert_eq!(split_command_line(r#""C:\Program Files\Git\bin\bash.exe" -l"#), vec![r"C:\Program Files\Git\bin\bash.exe", "-l"]);
    assert_eq!(split_command_line("  pwsh  "), vec!["pwsh"]);
    assert!(split_command_line("   ").is_empty());
}

#[test]
fn repo_relative_paths() {
    let top = if cfg!(windows) { PathBuf::from(r"C:\nonexistent-rc\repo") } else { PathBuf::from("/nonexistent-rc/repo") };
    assert_eq!(repo_rel(&top, "src\\a.rs").unwrap(), "src/a.rs");
    assert_eq!(repo_rel(&top, "./src/../b.rs").unwrap(), "b.rs");
    assert_eq!(repo_rel(&top, &s(&top.join("x").join("y.txt"))).unwrap(), "x/y.txt");
    assert!(repo_rel(&top, "../escape").is_err());
    assert!(repo_rel(&top, "").is_err());
}

#[test]
fn preflight_paths_batch() {
    let td = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(td.path()).unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src").join("main.rs"), "fn main() {}").unwrap();
    let r = preflight_paths_sync(&s(&root), &["src/main.rs".into(), "src".into(), "missing.txt".into(), "../outside.txt".into()]);
    assert_eq!(r.len(), 4);
    assert!(r[0].inside && r[0].exists && !r[0].is_dir && r[0].rel == "src/main.rs");
    assert!(r[1].is_dir && r[1].exists);
    assert!(r[2].inside && !r[2].exists);
    assert!(!r[3].inside);
}

// ───────────────────────── git against a real repository

#[test]
fn git_status_diff_stage_commit_show() {
    let Some((_td, dir)) = temp_repo() else { return };
    let root = s(&dir);

    fs::write(dir.join("a.txt"), "one\nTWO\nthree\nfour\n").unwrap(); // unstaged
    fs::write(dir.join("b.txt"), "bee\nsecond\n").unwrap();
    sh_git(&dir, &["add", "b.txt"]); // staged
    fs::create_dir_all(dir.join("new dir")).unwrap();
    fs::write(dir.join("new dir").join("c.txt"), "c1\nc2\nc3\n").unwrap(); // untracked
    sh_git(&dir, &["mv", "old.txt", "renamed.txt"]); // renamed

    let st = status_sync(&root).unwrap();
    assert!(st.git_available && st.is_repo);
    assert_eq!(st.branch.as_deref(), Some("main"));
    assert_eq!(st.root.as_deref().map(|r| r.to_lowercase()), Some(root.to_lowercase()));
    let a = file(&st, "a.txt");
    assert!(a.unstaged && !a.staged && a.worktree == "M");
    assert_eq!((a.added, a.removed), (Some(2), Some(1)));
    let b = file(&st, "b.txt");
    assert!(b.staged && !b.unstaged && b.index == "M");
    assert_eq!((b.added, b.removed), (Some(1), Some(0)));
    let c = file(&st, "new dir/c.txt");
    assert!(c.untracked && c.added == Some(3));
    let r = file(&st, "renamed.txt");
    assert_eq!((r.index.as_str(), r.orig_path.as_deref()), ("R", Some("old.txt")));

    // diffs
    let d = diff_sync(&root, Some("a.txt"), false, None).unwrap();
    assert!(d.text.contains("-two") && d.text.contains("+TWO") && !d.truncated, "{}", d.text);
    let d = diff_sync(&root, None, true, Some(0)).unwrap();
    assert!(d.text.contains("+second") && !d.text.contains("+TWO"), "{}", d.text);
    let d = diff_sync(&root, Some("new dir/c.txt"), false, None).unwrap();
    assert!(d.text.contains("+c1") && d.text.contains("+c3"), "untracked diff: {}", d.text);

    // stage / unstage
    stage_sync(&root, &["a.txt".into()]).unwrap();
    assert!(file(&status_sync(&root).unwrap(), "a.txt").staged);
    unstage_sync(&root, &["a.txt".into()]).unwrap();
    let a = status_sync(&root).unwrap();
    assert!(!file(&a, "a.txt").staged && file(&a, "a.txt").unstaged);

    // commit what is staged (b.txt + the rename)
    assert!(commit_sync(&root, "   ").is_err());
    let c = commit_sync(&root, "Second commit\n\nWith a body ✓").unwrap();
    assert_eq!(c.hash.len(), 40);
    assert!(c.summary.contains("Second commit"), "{}", c.summary);
    let log = log_sync(&root, Some(10)).unwrap();
    assert_eq!(log.len(), 2);
    assert_eq!(log[0].hash, c.hash);
    assert_eq!(log[0].subject, "Second commit");
    assert_eq!(log[1].subject, "initial");

    // show
    assert_eq!(show_sync(&root, "a.txt", "HEAD").unwrap().as_deref(), Some("one\ntwo\nthree\n"));
    assert_eq!(show_sync(&root, "b.txt", "HEAD~1").unwrap().as_deref(), Some("bee\n"));
    assert_eq!(show_sync(&root, "nope.txt", "HEAD").unwrap(), None);
    assert_eq!(show_sync(&root, "a.txt", "").unwrap().as_deref(), Some("one\ntwo\nthree\n"), "index version");
    assert!(show_sync(&root, "a.txt", "--output=x").is_err());
}

#[test]
fn git_discard_and_restore() {
    let Some((_td, dir)) = temp_repo() else { return };
    let root = s(&dir);
    let backups = tempfile::tempdir().unwrap();
    set_backup_root(dunce::canonicalize(backups.path()).unwrap());

    fs::write(dir.join("a.txt"), "changed\n").unwrap();
    fs::create_dir_all(dir.join("sub")).unwrap();
    fs::write(dir.join("sub").join("u.txt"), "untracked ✓\n").unwrap();
    fs::write(dir.join("added.txt"), "staged new file\n").unwrap();
    sh_git(&dir, &["add", "added.txt"]);

    let r = discard_sync(&root, &["a.txt".into(), "sub".into(), "added.txt".into()]).unwrap();
    assert_eq!(r.reverted, vec!["a.txt".to_string()]);
    let mut moved = r.moved.clone();
    moved.sort();
    assert_eq!(moved, vec!["added.txt".to_string(), "sub/u.txt".to_string()]);
    let bd = r.backup_dir.clone().expect("backup dir");
    assert!(Path::new(&bd).join("sub").join("u.txt").is_file());
    assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "one\ntwo\nthree\n");
    assert!(!dir.join("sub").join("u.txt").exists() && !dir.join("added.txt").exists());
    assert!(status_sync(&root).unwrap().files.is_empty(), "clean after discard");

    // restore refuses to overwrite a file that came back
    fs::write(dir.join("added.txt"), "someone recreated it\n").unwrap();
    let e = restore_discarded_sync(&root, &bd).unwrap_err();
    assert!(e.contains("added.txt"), "{e}");
    fs::remove_file(dir.join("added.txt")).unwrap();

    let mut restored = restore_discarded_sync(&root, &bd).unwrap();
    restored.sort();
    assert_eq!(restored, vec!["added.txt".to_string(), "sub/u.txt".to_string()]);
    assert_eq!(fs::read_to_string(dir.join("sub").join("u.txt")).unwrap(), "untracked ✓\n");
    assert!(!Path::new(&bd).exists(), "backup folder removed after restore");

    // folders outside the backup root are refused
    assert!(restore_discarded_sync(&root, &root).is_err());
}

#[test]
fn git_not_a_repo_and_unborn_branch() {
    if !git_available() {
        return;
    }
    let td = tempfile::tempdir().unwrap();
    let dir = dunce::canonicalize(td.path()).unwrap();
    let st = status_sync(&s(&dir)).unwrap();
    assert!(st.git_available && !st.is_repo && st.files.is_empty());
    assert!(diff_sync(&s(&dir), None, false, None).is_err());
    assert!(status_sync(&s(&dir.join("missing"))).is_err());

    sh_git(&dir, &["init", "-q"]);
    fs::write(dir.join("first.txt"), "1\n2\n").unwrap();
    let root = s(&dir);
    stage_sync(&root, &["first.txt".into()]).unwrap();
    let st = status_sync(&root).unwrap();
    let f = file(&st, "first.txt");
    assert!(st.is_repo && f.staged && f.index == "A");
    assert_eq!(f.added, Some(2));
    assert!(log_sync(&root, None).unwrap().is_empty());
    unstage_sync(&root, &["first.txt".into()]).unwrap();
    assert!(file(&status_sync(&root).unwrap(), "first.txt").untracked);
}

// ───────────────────────── terminals

fn collector() -> (Sink, Arc<Mutex<Vec<PtyEvent>>>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let e2 = events.clone();
    (Arc::new(move |ev| e2.lock().unwrap().push(ev)), events)
}

fn wait_exit(events: &Arc<Mutex<Vec<PtyEvent>>>, secs: u64) -> bool {
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(secs) {
        if events.lock().unwrap().iter().any(|e| matches!(e, PtyEvent::Exit { .. })) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

fn output_of(events: &Arc<Mutex<Vec<PtyEvent>>>) -> String {
    events
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            PtyEvent::Data { data } => Some(data.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn pty_echo_then_exit() {
    let td = tempfile::tempdir().unwrap();
    let (sink, events) = collector();
    let shell = if cfg!(windows) { "cmd /c echo hi" } else { "sh -c 'echo hi'" };
    let id = open(&s(td.path()), None, Some(shell), 80, 24, sink).unwrap();
    assert!(list().iter().any(|p| p.id == id));
    assert!(wait_exit(&events, 20), "no Exit event; got {:?}", events.lock().unwrap());
    let ev = events.lock().unwrap().clone();
    assert!(output_of(&events).contains("hi"), "{ev:?}");
    assert!(matches!(ev.last(), Some(PtyEvent::Exit { code: Some(0) })), "Exit must be last: {ev:?}");
    assert!(!list().iter().find(|p| p.id == id).unwrap().alive);
    kill(id).unwrap();
    assert!(!list().iter().any(|p| p.id == id));
}

#[cfg(windows)]
#[test]
fn pty_interactive_write_resize_kill() {
    let td = tempfile::tempdir().unwrap();
    let (sink, events) = collector();
    let id = open(&s(td.path()), None, Some("cmd /q /k"), 100, 30, sink).unwrap();
    resize(id, 120, 40).unwrap();
    write(id, "echo rc-ping\r\n").unwrap();
    let t = Instant::now();
    while !output_of(&events).contains("rc-ping") && t.elapsed() < Duration::from_secs(15) {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(output_of(&events).contains("rc-ping"), "{}", output_of(&events));
    let t = Instant::now();
    kill(id).unwrap();
    assert!(t.elapsed() < Duration::from_secs(2), "kill returns promptly");
    assert!(wait_exit(&events, 10), "Exit after kill");
    assert!(write(id, "x").is_err());
}

// ───────────────────────── preview

#[test]
fn file_previews() {
    let td = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(td.path()).unwrap();
    let r = s(&root);

    fs::write(root.join("main.rs"), "\u{feff}fn main() { println!(\"é\"); }\n").unwrap();
    let p = preview_sync(&r, "main.rs", None, None).unwrap();
    assert_eq!(p.kind, "text");
    assert_eq!(p.language.as_deref(), Some("rust"));
    assert!(p.text.as_deref().unwrap().starts_with("fn main"), "BOM stripped");
    assert!(!p.truncated);

    // truncated text: the cut never splits a character
    let big = "é".repeat(3000); // 6000 bytes
    fs::write(root.join("big.txt"), &big).unwrap();
    let p = preview_sync(&r, "big.txt", Some(1025), None).unwrap();
    assert!(p.truncated && p.size == 6000);
    let t = p.text.unwrap();
    assert!(t.len() <= 1025 && t.chars().all(|c| c == 'é'), "{}", t.len());

    // UTF-16 with BOM
    let mut u16le = vec![0xFF, 0xFE];
    for u in "hi ✓".encode_utf16() {
        u16le.extend_from_slice(&u.to_le_bytes());
    }
    fs::write(root.join("w.txt"), &u16le).unwrap();
    assert_eq!(preview_sync(&r, "w.txt", None, None).unwrap().text.as_deref(), Some("hi ✓"));

    // binary
    fs::write(root.join("blob.bin"), [0u8, 1, 2, 3, 0, 255]).unwrap();
    let p = preview_sync(&r, "blob.bin", None, None).unwrap();
    assert_eq!((p.kind.as_str(), p.text.is_none(), p.size), ("binary", true, 6));

    // image
    let png = [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    fs::write(root.join("pic.PNG"), png).unwrap();
    let p = preview_sync(&r, "pic.PNG", None, None).unwrap();
    assert_eq!(p.kind, "image");
    assert!(p.data_url.unwrap().starts_with("data:image/png;base64,iVBORw0KGgo"));

    // docx document
    {
        use std::io::Write;
        let f = fs::File::create(root.join("note.docx")).unwrap();
        let mut z = zip::ZipWriter::new(f);
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        z.start_file("word/document.xml", opts).unwrap();
        z.write_all(br#"<w:document><w:body><w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r></w:p></w:body></w:document>"#).unwrap();
        z.finish().unwrap();
    }
    let p = preview_sync(&r, "note.docx", None, None).unwrap();
    assert_eq!(p.kind, "document");
    assert_eq!(p.text.as_deref(), Some("Hello & welcome"));

    // folders and missing files are errors
    assert!(preview_sync(&r, ".", None, None).is_err());
    assert!(preview_sync(&r, "nope.txt", None, None).is_err());
    assert_eq!(language_for(Path::new("Dockerfile")), Some("dockerfile"));
    assert_eq!(language_for(Path::new("x.tsx")), Some("typescript"));
}

// ───────────────────────── worktrees & pty shell resolution

#[test]
fn worktree_porcelain_parsing() {
    let raw = "\
worktree /repo/main\r\n\
HEAD 1111111111111111111111111111111111111111\r\n\
branch refs/heads/main\r\n\
\r\n\
worktree /repo/main-wt-feat\n\
HEAD 2222222222222222222222222222222222222222\n\
branch refs/heads/feature/x\n\
locked reason here\n\
\n\
worktree /repo/detached\n\
HEAD 3333333333333333333333333333333333333333\n\
detached\n\
prunable gitdir file points to non-existent location\n\
\n\
worktree /repo/bare.git\n\
bare\n";
    let list = parse_worktree_list(raw);
    assert_eq!(list.len(), 4);
    assert!(list[0].is_main && list[0].branch.as_deref() == Some("main") && !list[0].locked && !list[0].prunable && !list[0].bare);
    assert!(!list[1].is_main && list[1].branch.as_deref() == Some("feature/x") && list[1].locked && !list[1].prunable);
    assert!(!list[2].is_main && list[2].branch.is_none() && list[2].prunable);
    assert!(!list[3].is_main && list[3].bare);
}

#[test]
fn git_worktree_add_list_remove() {
    if !git_available() {
        eprintln!("git not installed: skipping");
        return;
    }
    // Place the repo inside a parent tempdir so sibling worktrees stay inside the tempdir
    let parent_td = tempfile::tempdir().unwrap();
    let parent = dunce::canonicalize(parent_td.path()).unwrap();
    let dir = parent.join("myrepo");
    fs::create_dir_all(&dir).unwrap();
    sh_git(&dir, &["init", "-q", "-b", "main"]);
    sh_git(&dir, &["config", "user.name", "RouterChat Test"]);
    sh_git(&dir, &["config", "user.email", "test@example.invalid"]);
    sh_git(&dir, &["config", "commit.gpgsign", "false"]);
    fs::write(dir.join("a.txt"), "hello\n").unwrap();
    sh_git(&dir, &["add", "-A"]);
    sh_git(&dir, &["commit", "-q", "-m", "initial"]);

    let root = s(&dir);
    let initial = worktree_list_sync(&root).unwrap();
    assert_eq!(initial.len(), 1);
    assert!(initial[0].is_main);
    assert_eq!(initial[0].branch.as_deref(), Some("main"));

    // Add worktree with omitted path (creates sibling <parent>/myrepo-wt-feature-alpha) and auto-creates branch
    let wt = worktree_add_sync(&root, "feature/alpha", None, None).unwrap();
    assert!(!wt.is_main);
    assert_eq!(wt.branch.as_deref(), Some("feature/alpha"));
    let expected_sibling = parent.join("myrepo-wt-feature-alpha");
    assert!(expected_sibling.is_dir(), "expected sibling at {}", expected_sibling.display());
    assert_eq!(wt.path.to_lowercase(), s(&expected_sibling).to_lowercase());

    let listed = worktree_list_sync(&root).unwrap();
    assert_eq!(listed.len(), 2);

    // Unsafe path with '..' is rejected
    assert!(worktree_add_sync(&root, "bad-branch", Some("../escape"), Some(true)).is_err());

    // Refuses to remove the main worktree
    assert!(worktree_remove_sync(&root, &root, false).is_err());

    // Remove the linked worktree
    worktree_remove_sync(&root, &wt.path, false).unwrap();
    assert!(!expected_sibling.exists());
    assert_eq!(worktree_list_sync(&root).unwrap().len(), 1);

    // Re-add using existing branch (feature/alpha still exists) at an explicit path, dirty it, then force-remove
    let custom = parent.join("custom-wt");
    let wt2 = worktree_add_sync(&root, "feature/alpha", Some(&s(&custom)), Some(false)).unwrap();
    assert_eq!(wt2.branch.as_deref(), Some("feature/alpha"));
    fs::write(custom.join("dirty.txt"), "untracked\n").unwrap();
    assert!(worktree_remove_sync(&root, &wt2.path, false).is_err());
    worktree_remove_sync(&root, &wt2.path, true).unwrap();
    assert_eq!(worktree_list_sync(&root).unwrap().len(), 1);
}

#[test]
fn pty_shell_id_resolution() {
    let (argv, is_gb) = resolve_shell_argv(None).unwrap();
    assert!(!argv.is_empty() && !is_gb);

    #[cfg(windows)]
    {
        let (ps, is_gb) = resolve_shell_argv(Some("powershell")).unwrap();
        assert!(!is_gb && ps[0].to_ascii_lowercase().contains("powershell"));
        let (cmd, is_gb) = resolve_shell_argv(Some("cmd")).unwrap();
        assert!(!is_gb && cmd[0].to_ascii_lowercase().contains("cmd"));
        let (custom, _) = resolve_shell_argv(Some("cmd /c echo hi")).unwrap();
        assert_eq!(custom, vec!["cmd", "/c", "echo", "hi"]);
    }
}
