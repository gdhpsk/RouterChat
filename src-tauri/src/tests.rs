use std::fs;
use std::io::Write;
use std::path::PathBuf;

use crate::procs::*;
use crate::tools::*;

fn temp_ws(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("routerchat-test-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(d.join("src")).unwrap();
    d
}

fn s(p: &PathBuf) -> String {
    p.to_string_lossy().to_string()
}

#[test]
fn resolve_sandbox() {
    let ws = temp_ws("resolve");
    let (p, inside) = resolve(&s(&ws), "src/../src/main.rs");
    assert!(inside);
    assert!(p.ends_with("src/main.rs") || p.ends_with("src\\main.rs"));
    let (_, inside) = resolve(&s(&ws), "../../etc/passwd");
    assert!(!inside);
    assert!(checked(&s(&ws), "..", false).is_err());
    assert!(checked(&s(&ws), "..", true).is_ok());
}

#[tokio::test]
async fn write_read_edit_search_find_delete() {
    let ws = s(&temp_ws("files"));
    let w = write_file(ws.clone(), "src/app.py".into(), "def hello():\n    return 'hi'\n\nprint(hello())\n".into(), None).await.unwrap();
    assert!(w.text.starts_with("Created"));

    let r = read_file(ws.clone(), "src/app.py".into(), None, None, None, None, None).await.unwrap();
    assert!(r.text.contains("     1\tdef hello():"), "{}", r.text);

    let r = read_file(ws.clone(), "src/app.py".into(), Some(2), Some(1), None, None, None).await.unwrap();
    assert!(r.text.contains("     2\t    return 'hi'") && !r.text.contains("def hello"), "{}", r.text);

    let edits: Vec<Edit> = serde_json::from_value(serde_json::json!([{ "old_string": "return 'hi'", "new_string": "return 'hello'" }])).unwrap();
    let e = edit_file(ws.clone(), "src/app.py".into(), edits, None).await.unwrap();
    assert!(e.text.contains("Applied 1 edit"));
    assert!(fs::read_to_string(PathBuf::from(&ws).join("src/app.py")).unwrap().contains("'hello'"));

    let bad: Vec<Edit> = serde_json::from_value(serde_json::json!([{ "old_string": "nope", "new_string": "x" }])).unwrap();
    assert!(edit_file(ws.clone(), "src/app.py".into(), bad, None).await.is_err());

    let found = search_text(ws.clone(), "hel+o".into(), None, Some("*.py".into()), None, None, None, None).await.unwrap();
    assert!(found.text.contains("src/app.py:1:"), "{}", found.text);

    let f = find_files(ws.clone(), "*.py".into(), None, None).await.unwrap();
    assert!(f.text.contains("src/app.py"));

    let l = list_directory(ws.clone(), None, Some(3), None).await.unwrap();
    assert!(l.text.contains("app.py"), "{}", l.text);

    let d = delete_path(ws.clone(), "src/app.py".into(), None).await.unwrap();
    let meta = d.meta.unwrap();
    assert!(!PathBuf::from(&ws).join("src/app.py").exists());
    restore_backup_sync(meta["backup"].as_str().unwrap(), meta["path"].as_str().unwrap()).unwrap();
    assert!(PathBuf::from(&ws).join("src/app.py").exists());

    assert!(write_file(ws.clone(), "../escape.txt".into(), "x".into(), None).await.is_err());
}

#[tokio::test]
async fn docx_and_pdf_extraction() {
    let ws = temp_ws("docs");
    // minimal .docx
    let f = fs::File::create(ws.join("note.docx")).unwrap();
    let mut z = zip::ZipWriter::new(f);
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    z.start_file("word/document.xml", opts).unwrap();
    z.write_all(br#"<w:document><w:body><w:p><w:r><w:t>First &amp; paragraph</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t><w:tab/><w:t>line</w:t></w:r></w:p></w:body></w:document>"#).unwrap();
    z.finish().unwrap();
    let r = read_file(s(&ws), "note.docx".into(), None, None, None, None, None).await.unwrap();
    assert!(r.text.contains("First & paragraph") && r.text.contains("Second\tline"), "{}", r.text);

    // minimal one-page PDF with real offsets
    let content = "BT /F1 24 Tf 72 700 Td (Hello PDF World) Tj ET";
    let objs = vec![
        "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_string(),
        format!("<< /Length {} >>\nstream\n{}\nendstream", content.len(), content),
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
    ];
    let mut pdf = String::from("%PDF-1.4\n");
    let mut offsets = vec![];
    for (i, o) in objs.iter().enumerate() {
        offsets.push(pdf.len());
        pdf.push_str(&format!("{} 0 obj\n{}\nendobj\n", i + 1, o));
    }
    let xref = pdf.len();
    pdf.push_str(&format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1));
    for off in offsets {
        pdf.push_str(&format!("{off:010} 00000 n \n"));
    }
    pdf.push_str(&format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n", objs.len() + 1, xref));
    fs::write(ws.join("doc.pdf"), pdf).unwrap();
    let r = read_file(s(&ws), "doc.pdf".into(), None, None, None, None, None).await.unwrap();
    assert!(r.text.contains("Page 1 of 1") && r.text.contains("Hello PDF World"), "{}", r.text);
    let info = file_info(s(&ws), "doc.pdf".into(), None).await.unwrap();
    assert!(info.text.contains("1 pages"), "{}", info.text);
}

#[tokio::test(flavor = "multi_thread")]
async fn commands_foreground_background_timeout() {
    let ws = s(&temp_ws("cmd"));
    let echo = if cfg!(windows) { "Write-Output 'hello from shell'; exit 3" } else { "echo 'hello from shell'; exit 3" };
    let r = run_command(ws.clone(), echo.into(), None, Some(30), None, "t1".into(), None, None).await.unwrap();
    assert!(r.text.contains("hello from shell") && r.text.contains("exit code 3"), "{}", r.text);

    let slow = if cfg!(windows) { "Start-Sleep -Seconds 20" } else { "sleep 20" };
    let r = run_command(ws.clone(), slow.into(), None, Some(2), None, "t2".into(), None, None).await.unwrap();
    assert!(r.text.contains("TIMED OUT"), "{}", r.text);

    let bg = if cfg!(windows) { "1..200 | % { Write-Output \"tick $_\"; Start-Sleep -Milliseconds 100 }" } else { "for i in $(seq 1 200); do echo tick $i; sleep 0.1; done" };
    let r = run_command(ws.clone(), bg.into(), None, None, Some(true), "bg1".into(), None, None).await.unwrap();
    assert!(r.text.contains("Started background process id=bg1"), "{}", r.text);
    tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
    let o = command_output_sync("bg1", false).unwrap();
    assert!(o.text.contains("tick") && o.text.contains("running"), "{}", o.text);
    assert!(list_processes_sync().iter().any(|p| p.background));
    let k = kill_command_sync("bg1").unwrap();
    assert!(k.text.contains("Stopped"), "{}", k.text);
}

#[test]
fn html_text() {
    let (t, body) = crate::docs::html_to_text("<html><head><title>Hi &amp; bye</title><style>x{}</style></head><body><h1>Head</h1><p>Para one</p><script>evil()</script><ul><li>a</li><li>b</li></ul></body></html>");
    assert_eq!(t.as_deref(), Some("Hi & bye"));
    assert!(body.contains("Head") && body.contains("Para one") && body.contains("- a") && !body.contains("evil"), "{body}");
}


// ───────────────────────── MCP client

const FAKE_STDIO: &str = r#"
const rl = require('readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
console.error('fake stdio server starting');
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' }, instructions: 'Use echo to echo.' } });
  else if (m.method === 'tools/list') {
    if (!m.params || !m.params.cursor) send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }], nextCursor: 'p2' } });
    else send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'add', inputSchema: { type: 'object' } }] } });
  } else if (m.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: 'srv-ping', method: 'ping' });
    if (m.params.name === 'echo') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo: ' + m.params.arguments.text + ' / ' + process.env.FAKE_VAR }] } });
    else send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'unknown tool' } });
  }
});
"#;

const FAKE_HTTP: &str = r#"
const http = require('http');
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
    const m = JSON.parse(body);
    if (m.id === undefined) { res.writeHead(202); return res.end(); }
    if (req.headers['authorization'] !== 'Bearer test-token') { res.writeHead(401); return res.end('no auth'); }
    if (m.method !== 'initialize' && req.headers['mcp-session-id'] !== 'sess-1') { res.writeHead(400); return res.end('missing session'); }
    if (m.method === 'initialize') { res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fakehttp', version: '1' } } })); }
    if (m.method === 'tools/list') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'shout', inputSchema: { type: 'object' } }] } })); }
    if (m.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }) + '\n\n');
      setTimeout(() => { res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: String(m.params.arguments.text).toUpperCase() }] } }) + '\r\n\r\n'); res.end(); }, 100);
    }
  });
});
srv.listen(0, '127.0.0.1', () => console.log(srv.address().port));
"#;

#[tokio::test(flavor = "multi_thread")]
async fn mcp_stdio_roundtrip() {
    use crate::mcp::*;
    let ws = temp_ws("mcp-stdio");
    let script = ws.join("server.js");
    fs::write(&script, FAKE_STDIO).unwrap();
    let cfg: ServerConfig = serde_json::from_value(serde_json::json!({
        "transport": "stdio", "command": "node", "args": [s(&script)], "env": { "FAKE_VAR": "from-env" }
    })).unwrap();
    let info = mcp_connect("fake".into(), cfg).await.unwrap();
    assert_eq!(info["serverInfo"]["name"], "fake");
    assert_eq!(info["instructions"], "Use echo to echo.");
    let names: Vec<&str> = info["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["echo", "add"], "pagination");
    let r = mcp_call("fake".into(), "echo".into(), Some(serde_json::json!({ "text": "hi" })), None).await.unwrap();
    assert_eq!(r["content"][0]["text"], "echo: hi / from-env");
    let e = mcp_call("fake".into(), "nope".into(), None, None).await.unwrap_err();
    assert!(e.contains("unknown tool"), "{e}");
    assert!(mcp_logs("fake".into()).await.contains("fake stdio server starting"));
    mcp_disconnect("fake".into()).await.unwrap();
    assert!(mcp_call("fake".into(), "echo".into(), None, None).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn mcp_http_roundtrip() {
    use crate::mcp::*;
    use std::io::BufRead;
    let ws = temp_ws("mcp-http");
    let script = ws.join("server.js");
    fs::write(&script, FAKE_HTTP).unwrap();
    let mut child = std::process::Command::new("node").arg(&script).stdout(std::process::Stdio::piped()).spawn().unwrap();
    let mut port = String::new();
    std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut port).unwrap();
    let url = format!("http://127.0.0.1:{}/mcp", port.trim());

    let bad: ServerConfig = serde_json::from_value(serde_json::json!({ "transport": "http", "url": url })).unwrap();
    let err = mcp_connect("h".into(), bad).await.unwrap_err();
    assert!(err.contains("401"), "{err}");

    let cfg: ServerConfig = serde_json::from_value(serde_json::json!({ "transport": "http", "url": url, "headers": { "Authorization": "Bearer test-token" } })).unwrap();
    let info = mcp_connect("h".into(), cfg).await.unwrap();
    assert_eq!(info["tools"][0]["name"], "shout");
    let r = mcp_call("h".into(), "shout".into(), Some(serde_json::json!({ "text": "quiet" })), None).await.unwrap();
    assert_eq!(r["content"][0]["text"], "QUIET");
    mcp_disconnect("h".into()).await.unwrap();
    let _ = child.kill();
}

#[cfg(windows)]
#[test]
fn windows_shim_resolution() {
    let npx = crate::mcp::resolve_windows("npx");
    assert!(npx.to_lowercase().ends_with("npx.cmd"), "{npx}");
    let node = crate::mcp::resolve_windows("node");
    assert!(node.to_lowercase().ends_with("node.exe"), "{node}");
}
#[test]
fn computer_keys_frames_and_capture() {
    use crate::computer::*;
    assert_eq!(parse_combo("ctrl+shift+t").unwrap(), vec![0x11, 0x10, 0x54]);
    assert_eq!(parse_combo("Return").unwrap(), vec![0x0D]);
    assert_eq!(parse_combo("alt+F4").unwrap(), vec![0x12, 0x73]);
    assert_eq!(parse_combo("ctrl++").unwrap(), vec![0x11, 0xBB]);
    assert_eq!(parse_combo("page_down").unwrap(), vec![0x22]);
    assert!(parse_combo("hyperdrive").is_err());

    let d = Display { index: 0, x: 0, y: 0, width: 2560, height: 1600, primary: true };
    let f = frame_for(d, 1280, 800);
    assert_eq!((f.w, f.h), (1280, 800));
    assert_eq!(f.to_screen(640.0, 400.0), (1280, 800));
    assert_eq!(f.from_screen(1280, 800), Some((640, 400)));
    let small = frame_for(Display { width: 1024, height: 768, ..d }, 1280, 800);
    assert_eq!((small.w, small.h), (1024, 768));
    let second = frame_for(Display { x: -1920, width: 1920, height: 1080, ..d }, 1280, 800);
    assert_eq!(second.to_screen(0.0, 0.0), (-1920, 0));

    // 2x2 BGRA -> 1x1 RGB average
    let px = [0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 255, 255, 0, 0, 255];
    assert_eq!(downscale(&px, 2, 2, 1, 1), vec![127, 0, 127]);
    assert!(png_rgb(&[1, 2, 3], 1, 1).unwrap().starts_with(&[0x89, b'P', b'N', b'G']));

    // a real capture of the primary display (skipped when there's no interactive desktop)
    match screenshot_sync(None, 1280, 800, None) {
        Ok(v) => {
            assert!(v["image"].as_str().unwrap().starts_with("data:image/jpeg;base64,"), "full screenshots are JPEG");
            assert!(v["width"].as_u64().unwrap() <= 1280 && v["height"].as_u64().unwrap() <= 800);
            let z = screenshot_sync(None, 1280, 800, Some([0.0, 0.0, 200.0, 100.0])).unwrap();
            assert!(z["zoomed"].as_bool().unwrap());
            assert!(z["image"].as_str().unwrap().starts_with("data:image/png;base64,"), "zoom stays PNG");
            let pos = action_sync(ActionArgs { action: "cursor_position".into(), ..Default::default() }).unwrap();
            assert!(pos["message"].as_str().unwrap().contains("mouse"));
        }
        Err(e) => eprintln!("capture skipped: {e}"),
    }
    assert!(action_sync(ActionArgs { action: "teleport".into(), ..Default::default() }).is_err());
}
/// Hand-built multi-page PDF with an outline (bookmarks) pointing at pages 1 and `pages`.
fn build_pdf(pages: usize) -> Vec<u8> {
    let mut objs: Vec<String> = Vec::new();
    // 1 catalog, 2 pages, 3 font, 4 outlines, 5-6 outline items, then (page, content) pairs
    let first_page = 7;
    let kids: Vec<String> = (0..pages).map(|i| format!("{} 0 R", first_page + i * 2)).collect();
    objs.push("<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /PageMode /UseOutlines >>".into());
    objs.push(format!("<< /Type /Pages /Kids [{}] /Count {} >>", kids.join(" "), pages));
    objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".into());
    objs.push("<< /Type /Outlines /First 5 0 R /Last 6 0 R /Count 2 >>".into());
    objs.push(format!("<< /Title (Introduction) /Parent 4 0 R /Next 6 0 R /Dest [{first_page} 0 R /Fit] >>"));
    objs.push(format!("<< /Title (Appendix) /Parent 4 0 R /Prev 5 0 R /Dest [{} 0 R /Fit] >>", first_page + (pages - 1) * 2));
    for i in 0..pages {
        let content = format!("BT /F1 12 Tf 72 700 Td (Body of page {} with some filler words to take up space in the output) Tj ET", i + 1);
        objs.push(format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {} 0 R /Resources << /Font << /F1 3 0 R >> >> >>", first_page + i * 2 + 1));
        objs.push(format!("<< /Length {} >>\nstream\n{}\nendstream", content.len(), content));
    }
    let mut pdf = String::from("%PDF-1.4\n");
    let mut offsets = vec![];
    for (i, o) in objs.iter().enumerate() {
        offsets.push(pdf.len());
        pdf.push_str(&format!("{} 0 obj\n{}\nendobj\n", i + 1, o));
    }
    let xref = pdf.len();
    pdf.push_str(&format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1));
    for off in offsets {
        pdf.push_str(&format!("{off:010} 00000 n \n"));
    }
    pdf.push_str(&format!("trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n", objs.len() + 1, xref));
    pdf.into_bytes()
}

#[tokio::test(flavor = "multi_thread")]
async fn large_pdf_and_text_paging() {
    use crate::docs::{page_ranges, parse_pages};
    assert_eq!(parse_pages("1-3, 7, 9-", 10).unwrap(), vec![1, 2, 3, 7, 9, 10]);
    assert_eq!(parse_pages("5", 10).unwrap(), vec![5]);
    assert!(parse_pages("11", 10).is_err() && parse_pages("4-2", 10).is_err() && parse_pages("abc", 10).is_err());
    assert_eq!(page_ranges(&[1, 2, 3, 7, 9, 10]), "1-3, 7, 9-10");

    let ws = temp_ws("bigpdf");
    fs::write(ws.join("book.pdf"), build_pdf(300)).unwrap();

    // a specific range: only those pages
    let r = read_file(s(&ws), "book.pdf".into(), None, None, None, Some("150-152".into()), None).await.unwrap();
    assert!(r.text.contains("300 pages; showing pages 150-152"), "{}", &r.text[..300.min(r.text.len())]);
    assert!(r.text.contains("Body of page 151") && !r.text.contains("Body of page 149") && !r.text.contains("Body of page 153"));
    assert!(!r.text.contains("Outline"), "outline only on the first, unscoped read");

    // no selection + small budget: starts at page 1, shows the outline, says where to continue
    let r = read_file(s(&ws), "book.pdf".into(), None, None, None, None, Some(3000)).await.unwrap();
    assert!(r.text.contains("Outline") && r.text.contains("Introduction … 1") && r.text.contains("Appendix … 300"), "{}", r.text);
    assert!(r.text.contains("Body of page 1\n") || r.text.contains("Body of page 1 "));
    assert!(r.text.contains("call read_file again with pages=\""), "{}", r.text);
    assert!(r.text.len() < 4500, "budget respected: {}", r.text.len());

    // open-ended range to the end
    let r = read_file(s(&ws), "book.pdf".into(), None, None, None, Some("299-".into()), None).await.unwrap();
    assert!(r.text.contains("showing pages 299-300") && r.text.contains("Body of page 300"));

    let info = file_info(s(&ws), "book.pdf".into(), None).await.unwrap();
    assert!(info.text.contains("300 pages") && info.text.contains("outline with 2 entries"), "{}", info.text);

    // big text file: streamed, windowed by offset/limit and by characters
    let mut big = String::new();
    for i in 1..=200_000 {
        big.push_str(&format!("line number {i}\n"));
    }
    fs::write(ws.join("big.log"), &big).unwrap();
    let r = read_file(s(&ws), "big.log".into(), Some(150_000), Some(3), None, None, None).await.unwrap();
    assert!(r.text.contains("200000 lines") && r.text.contains("line number 150002") && !r.text.contains("line number 150003\n"), "{}", r.text);
    assert!(r.text.contains("offset=150003"), "{}", r.text);
    let r = read_file(s(&ws), "big.log".into(), None, Some(10_000), None, None, Some(2000)).await.unwrap();
    assert!(r.text.len() < 2600 && r.text.contains("call read_file again with offset="), "{}", r.text.len());
}
/// Manual speed check on a real file: RC_PDF=path cargo test --lib perf_pdf -- --ignored --nocapture
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn perf_pdf() {
    let path = std::env::var("RC_PDF").unwrap();
    let p = std::path::Path::new(&path);
    let (dir, name) = (p.parent().unwrap().to_string_lossy().to_string(), p.file_name().unwrap().to_string_lossy().to_string());
    let t = std::time::Instant::now();
    let r = read_file(dir.clone(), name.clone(), None, None, None, None, None).await;
    let first = t.elapsed();
    let summary = |r: &Result<ToolOutput, String>| match r {
        Ok(o) => format!("ok, {} chars, header: {}", o.text.len(), o.text.lines().next().unwrap_or("").chars().skip(name.len()).collect::<String>()),
        Err(e) => format!("error: {e}"),
    };
    println!("first read (open + parse + first pages): {:?} -> {}", first, summary(&r));
    let t = std::time::Instant::now();
    let r2 = read_file(dir.clone(), name.clone(), None, None, None, Some("100-110".into()), None).await;
    println!("pages 100-110 (cached doc): {:?} -> {}", t.elapsed(), summary(&r2));
    let t = std::time::Instant::now();
    let _ = read_file(dir, name, None, None, None, Some("100-110".into()), None).await;
    println!("same pages again (cached text): {:?}", t.elapsed());
}
// ───────────────────────── v1 hygiene: file index, jobs, paths_exist, JPEG, explorer, search

#[test]
fn file_index_scoring() {
    use crate::tools::file_index::{query, FileIndex};
    let ix = FileIndex::from_paths(vec![
        ("src", true),
        ("src/app.py", false),
        ("src/components/AppShell.tsx", false),
        ("docs/apple.md", false),
        ("tests\\test_app.py", false),
        ("README.md", false),
    ]);
    assert_eq!(ix.entries.len(), 6);
    // name prefix beats name substring beats path substring beats subsequence
    let r = query(&ix, "app", 10);
    assert_eq!(r[0], "src/app.py", "{r:?}");
    assert!(r.iter().position(|p| p == "docs/apple.md").unwrap() < r.iter().position(|p| p == "tests/test_app.py").unwrap(), "{r:?}");
    assert_eq!(query(&ix, "srcapp", 10)[0], "src/app.py");
    assert_eq!(query(&ix, "SRC\\APP", 10)[0], "src/app.py", "case and separators ignored");
    assert!(query(&ix, "zzz", 10).is_empty());
    // directories carry a trailing slash; empty query = shallow first
    let r = query(&ix, "", 3);
    assert_eq!(r.len(), 3);
    assert!(r.contains(&"src/".to_string()) && r.contains(&"README.md".to_string()), "{r:?}");
    assert_eq!(query(&ix, "a", 2).len(), 2, "limit respected");
}

#[test]
fn file_index_speed_50k() {
    use crate::tools::file_index::{query, FileIndex};
    let paths: Vec<(String, bool)> = (0..50_000).map(|i| (format!("packages/pkg{}/src/module{}/file_{i}.ts", i % 97, i % 13), false)).collect();
    let ix = FileIndex::from_paths(paths);
    let _ = query(&ix, "file_4999", 30); // warm up
    let t = std::time::Instant::now();
    let r = query(&ix, "mod3fil", 30);
    let el = t.elapsed();
    assert_eq!(r.len(), 30);
    eprintln!("50k-path query: {el:?}");
    // debug builds are ~10x slower than release; the 3 ms target applies to release
    assert!(el < std::time::Duration::from_millis(if cfg!(debug_assertions) { 250 } else { 3 }), "{el:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn file_index_cache_and_invalidation() {
    use crate::tools::file_index;
    let ws = s(&temp_ws("index"));
    fs::write(PathBuf::from(&ws).join("src").join("alpha.rs"), "").unwrap();
    fs::create_dir_all(PathBuf::from(&ws).join("node_modules").join("pkg")).unwrap();
    fs::write(PathBuf::from(&ws).join("node_modules").join("pkg").join("alphabet.js"), "").unwrap();
    let r = list_files_json(ws.clone(), "alpha".into(), None).await.unwrap();
    assert_eq!(r, vec!["src/alpha.rs".to_string()], "heavy folders are not indexed");
    assert!(file_index::is_cached(&ws));

    // a file created behind the tools' back is invisible until invalidation (or the TTL)
    fs::write(PathBuf::from(&ws).join("alpha2.rs"), "").unwrap();
    assert!(!list_files_json(ws.clone(), "alpha2".into(), None).await.unwrap().contains(&"alpha2.rs".to_string()));
    file_index_invalidate(ws.clone()).await.unwrap();
    assert!(!file_index::is_cached(&ws));
    assert!(list_files_json(ws.clone(), "alpha2".into(), None).await.unwrap().contains(&"alpha2.rs".to_string()));

    // write tools invalidate
    write_file(ws.clone(), "src/alpha3.rs".into(), "x".into(), None).await.unwrap();
    assert!(!file_index::is_cached(&ws));
    assert!(list_files_json(ws.clone(), "alpha3".into(), None).await.unwrap().contains(&"src/alpha3.rs".to_string()));
    delete_path(ws.clone(), "src/alpha3.rs".into(), None).await.unwrap();
    assert!(!list_files_json(ws.clone(), "alpha3".into(), None).await.unwrap().contains(&"src/alpha3.rs".to_string()));
}

#[tokio::test(flavor = "multi_thread")]
async fn paths_exist_checks() {
    let ws = temp_ws("exists");
    let r = paths_exist(vec![s(&ws), s(&ws.join("src")), s(&ws.join("missing.txt")), "relative/path".into(), String::new()]).await;
    assert_eq!(r, vec![true, true, false, false, false]);
    assert!(paths_exist(vec![]).await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn explorer_entries_and_ignores() {
    let ws = temp_ws("explorer");
    let p = |r: &str| ws.join(r);
    fs::write(p(".gitignore"), "*.log\nbuild/\n").unwrap();
    fs::write(p("src").join(".gitignore"), "secret.txt\n").unwrap();
    fs::write(p("app.log"), "").unwrap();
    fs::write(p("keep.txt"), "12345").unwrap();
    fs::create_dir_all(p("build").join("out")).unwrap();
    fs::write(p("src").join("secret.txt"), "").unwrap();
    fs::write(p("src").join("main.rs"), "").unwrap();
    let root = s(&ws);
    let e = list_dir_entries(root.clone(), ".".into()).await.unwrap();
    let get = |v: &Vec<DirEntryInfoView>, n: &str| v.iter().find(|x| x.name == n).cloned().unwrap_or_else(|| panic!("{n} missing"));
    let v: Vec<DirEntryInfoView> = serde_json::from_value(serde_json::to_value(&e).unwrap()).unwrap();
    assert!(get(&v, "app.log").ignored && !get(&v, "keep.txt").ignored);
    assert_eq!(get(&v, "keep.txt").size, 5);
    assert!(get(&v, "build").ignored && get(&v, "build").is_dir);
    assert!(v[0].is_dir, "folders first");
    let v: Vec<DirEntryInfoView> = serde_json::from_value(serde_json::to_value(list_dir_entries(root.clone(), "src".into()).await.unwrap()).unwrap()).unwrap();
    assert!(get(&v, "secret.txt").ignored && !get(&v, "main.rs").ignored);
    assert_eq!(get(&v, "main.rs").path, "src/main.rs");
    // inside an ignored folder everything is dimmed
    let v: Vec<DirEntryInfoView> = serde_json::from_value(serde_json::to_value(list_dir_entries(root.clone(), "build".into()).await.unwrap()).unwrap()).unwrap();
    assert!(get(&v, "out").ignored);
    assert!(list_dir_entries(root, "..".into()).await.is_err());
}

#[derive(serde::Deserialize, Clone)]
struct DirEntryInfoView {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
    ignored: bool,
}

#[tokio::test(flavor = "multi_thread")]
async fn search_text_parallel_and_limits() {
    let ws = temp_ws("search");
    for i in 0..40 {
        fs::write(ws.join("src").join(format!("f{i:02}.txt")), format!("alpha\nneedle {i}\nbeta\nneedle again {i}\n")).unwrap();
    }
    let root = s(&ws);
    let r = search_text(root.clone(), "needle".into(), None, None, None, Some(1000), None, None).await.unwrap();
    assert!(r.text.starts_with("80 match(es) in 40 file(s)"), "{}", &r.text[..80]);
    // sorted by path, then line
    let first = r.text.lines().nth(1).unwrap();
    assert!(first.starts_with("src/f00.txt:2:"), "{first}");
    let r = search_text(root.clone(), "needle".into(), None, None, None, Some(5), None, None).await.unwrap();
    assert!(r.text.starts_with("First 5 matches (more exist"), "{}", r.text);
    assert_eq!(r.text.lines().count(), 6);
    // context lines and a single-file path
    let r = search_text(root.clone(), "^needle 3$".into(), Some("src/f03.txt".into()), None, None, None, Some(1), None).await.unwrap();
    assert!(r.text.contains("src/f03.txt:2: needle 3") && r.text.contains("src/f03.txt-1- alpha") && r.text.contains("src/f03.txt-3- beta"), "{}", r.text);
    // case sensitivity and glob filter
    assert!(search_text(root.clone(), "NEEDLE".into(), None, None, Some(true), None, None, None).await.unwrap().text.starts_with("No matches"));
    assert!(search_text(root.clone(), "needle".into(), None, Some("*.md".into()), None, None, None, None).await.unwrap().text.starts_with("No matches"));
    assert!(search_text(root, "(".into(), None, None, None, None, None, None).await.is_err());
}

#[test]
fn jpeg_screenshot_encoding() {
    use crate::computer::*;
    // synthetic 64x48 gradient
    let (w, h) = (64u32, 48u32);
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    for y in 0..h {
        for x in 0..w {
            rgb.extend_from_slice(&[(x * 4) as u8, (y * 5) as u8, 128]);
        }
    }
    let jpg = jpeg_rgb(&rgb, w, h, 80).unwrap();
    assert_eq!(&jpg[..3], &[0xFF, 0xD8, 0xFF], "JPEG SOI marker");
    assert_eq!(&jpg[jpg.len() - 2..], &[0xFF, 0xD9], "JPEG EOI marker");
    let url = encode_screenshot(&rgb, w, h, false).unwrap();
    assert!(url.starts_with("data:image/jpeg;base64,/9j/"), "{}", &url[..40]);
    let url = encode_screenshot(&rgb, w, h, true).unwrap();
    assert!(url.starts_with("data:image/png;base64,iVBORw0KGgo"), "zoom stays PNG");
    assert!(jpeg_rgb(&rgb[..10], w, h, 80).is_err(), "short buffer rejected");
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    unsafe {
        let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if h.is_null() {
            return false;
        }
        let r = WaitForSingleObject(h, 0);
        CloseHandle(h);
        r == WAIT_TIMEOUT
    }
}

#[cfg(windows)]
fn kill_pid(pid: u32) {
    let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
}

#[cfg(windows)]
fn try_pid_in(text: &str) -> Option<u32> {
    // the command line itself (echoed in the output header) also contains "PID=": take the one with digits
    text.match_indices("PID=")
        .find_map(|(i, _)| text[i + 4..].chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().ok())
}

#[cfg(windows)]
fn pid_in(text: &str) -> u32 {
    try_pid_in(text).unwrap_or_else(|| panic!("no PID in {text}"))
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn detached_child_survives_normal_completion() {
    let ws = s(&temp_ws("detach"));
    let cmd = "$p = Start-Process -PassThru -WindowStyle Hidden ping -ArgumentList '-n','6','127.0.0.1'; Write-Output \"PID=$($p.Id)\"";
    let r = run_command(ws, cmd.into(), None, Some(60), None, "detach1".into(), None, None).await.unwrap();
    assert!(r.text.contains("exit code 0"), "{}", r.text);
    let pid = pid_in(&r.text);
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    let alive = process_alive(pid);
    kill_pid(pid);
    assert!(alive, "the detached ping must outlive the command that started it");
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn stop_kills_whole_tree_without_blocking() {
    let ws = s(&temp_ws("stoptree"));
    let cmd = "$p = Start-Process -PassThru -WindowStyle Hidden ping -ArgumentList '-n','60','127.0.0.1'; Write-Output \"PID=$($p.Id)\"; Start-Sleep -Seconds 60";
    let r = run_command(ws.clone(), cmd.into(), None, None, Some(true), "tree1".into(), None, None).await.unwrap();
    assert!(r.text.contains("Started background process id=tree1"), "{}", r.text);
    // wait for the child's pid to show up in the output (often already in the initial snapshot)
    let mut out = r.text.clone();
    for _ in 0..80 {
        out.push_str(&command_output_sync("tree1", false).unwrap().text);
        if try_pid_in(&out).is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let pid = pid_in(&out);
    assert!(process_alive(pid));

    let t = std::time::Instant::now();
    let k = kill_command_sync("tree1").unwrap();
    let took = t.elapsed();
    assert!(k.text.contains("Stopped"), "{}", k.text);
    assert!(took < std::time::Duration::from_millis(50), "kill_command blocked for {took:?}");

    let mut dead = false;
    for _ in 0..50 {
        if !process_alive(pid) {
            dead = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    if !dead {
        kill_pid(pid);
    }
    assert!(dead, "Stop must kill the grandchild too");
    assert!(kill_command_sync("tree1").unwrap().text.contains("already exited"));

    // the async command wrapper returns promptly as well, and shutdown() stops running background jobs
    let r = run_command(ws, "Start-Sleep -Seconds 60".into(), None, None, Some(true), "tree2".into(), None, None).await.unwrap();
    assert!(r.text.contains("running"), "{}", r.text);
    // (shutdown() itself would also stop other tests' background commands)
    stop_background_where(|id| id == "tree2");
    assert!(command_output_sync("tree2", false).unwrap().text.contains("exited"));
}

#[tokio::test(flavor = "multi_thread")]
async fn async_wrappers_keep_shapes() {
    let ws = s(&temp_ws("wrappers"));
    let r = resolve_path(ws.clone(), "src".into()).await.unwrap();
    let v = serde_json::to_value(&r).unwrap();
    assert_eq!(v["rel"], "src");
    assert_eq!(v["is_dir"], true);
    assert_eq!(v["inside"], true);
    let env = serde_json::to_value(env_info().await).unwrap();
    assert!(env["os"].is_string() && env["path_sep"].is_string());
    assert_eq!(project_instructions(ws.clone()).await.unwrap(), None);
    fs::write(PathBuf::from(&ws).join("AGENTS.md"), "Be nice.").unwrap();
    assert!(project_instructions(ws.clone()).await.unwrap().unwrap().contains("Be nice."));
    let w = write_file(ws.clone(), "u.txt".into(), "new".into(), None).await.unwrap();
    let path = w.meta.unwrap()["path"].as_str().unwrap().to_string();
    undo_write(path.clone(), Some("old".into())).await.unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "old");
    move_path(ws.clone(), "u.txt".into(), "v.txt".into(), None).await.unwrap();
    undo_move(path.clone(), PathBuf::from(&ws).join("v.txt").to_string_lossy().to_string()).await.unwrap();
    assert!(PathBuf::from(&path).exists());
    assert!(command_output("nope".into(), None).await.is_err());
    assert!(kill_command("nope".into()).await.is_err());
    let _ = list_processes().await;
    // a sibling folder whose name starts with the root's name is outside
    let (_, inside) = resolve(&ws, &format!("{ws}-sibling\\x"));
    assert!(!inside);
}

#[tokio::test(flavor = "multi_thread")]
async fn shells_detection_and_configured_shell() {
    let ws = s(&temp_ws("shells"));
    let shells = list_shells().await;
    assert!(!shells.is_empty());

    #[cfg(windows)]
    {
        let ids: Vec<&str> = shells.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, vec!["powershell", "pwsh", "git-bash", "cmd", "wsl"]);
        let ps = shells.iter().find(|s| s.id == "powershell").unwrap();
        assert!(ps.available, "powershell must always be available on Windows");
        assert_eq!(ps.label, "Windows PowerShell");

        let r = run_command(
            ws.clone(),
            "echo hello-from-cmd".into(),
            None,
            Some(30),
            None,
            "sh-cmd".into(),
            None,
            Some("cmd".into()),
        )
        .await
        .unwrap();
        assert!(r.text.contains("hello-from-cmd") && r.text.contains("exit code 0"), "{}", r.text);

        if shells.iter().any(|s| s.id == "git-bash" && s.available) {
            let r = run_command(
                ws.clone(),
                "echo hello-from-git-bash".into(),
                None,
                Some(30),
                None,
                "sh-bash".into(),
                None,
                Some("git-bash".into()),
            )
            .await
            .unwrap();
            assert!(r.text.contains("hello-from-git-bash") && r.text.contains("exit code 0"), "{}", r.text);
        }
    }

    assert!(run_command(
        ws,
        "echo nope".into(),
        None,
        Some(10),
        None,
        "sh-bad".into(),
        None,
        Some("nonexistent-shell".into()),
    )
    .await
    .is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn run_command_stream_captures_chunks() {
    use std::sync::{Arc, Mutex};

    let ev_json = serde_json::to_value(CommandStreamEvent::Chunk { text: "abc\n".into() }).unwrap();
    assert_eq!(ev_json, serde_json::json!({ "t": "chunk", "text": "abc\n" }));

    let ws = s(&temp_ws("stream"));
    let chunks: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let chunks_cb = chunks.clone();
    let ch = tauri::ipc::Channel::new(move |body| {
        if let tauri::ipc::InvokeResponseBody::Json(raw) = body {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                if v["t"] == "chunk" {
                    if let Some(t) = v["text"].as_str() {
                        chunks_cb.lock().unwrap().push(t.to_string());
                    }
                }
            }
        }
        Ok(())
    });

    let cmd = if cfg!(windows) {
        "Write-Output 'line-one'; Start-Sleep -Milliseconds 80; [Console]::Error.WriteLine('err-two'); Write-Output 'line-three'"
    } else {
        "echo line-one; sleep 0.08; echo err-two >&2; echo line-three"
    };
    let out = run_command_stream(
        ws,
        cmd.into(),
        None,
        Some(30),
        None,
        Some("stream-1".into()),
        None,
        None,
        ch,
    )
    .await
    .unwrap();

    assert!(out.text.contains("exit code 0"), "{}", out.text);
    assert!(out.text.contains("line-one") && out.text.contains("line-three") && out.text.contains("[stderr] err-two"), "{}", out.text);

    let captured = chunks.lock().unwrap().clone();
    let combined = captured.join("");
    assert!(!captured.is_empty(), "expected at least one streamed chunk");
    assert!(combined.contains("line-one"), "streamed: {combined}");
    assert!(combined.contains("line-three"), "streamed: {combined}");
    assert!(combined.contains("[stderr] err-two"), "streamed: {combined}");
}
