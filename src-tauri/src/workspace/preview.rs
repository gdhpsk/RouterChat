//! File preview for the Files pane: text (with a language guess), images as data URLs, and the text of
//! PDF / Word / PowerPoint / Excel documents. The extraction calls are a minimal duplicate of `docs.rs`
//! (this module can't reference `crate::docs`).

use std::fs;
use std::io::Read;
use std::path::Path;

use base64::Engine;
use serde::{Deserialize, Serialize};

use super::{blocking, resolve_in, root_path};

/// Default text budget (bytes of the file read for "text" previews).
pub const DEFAULT_MAX_BYTES: u64 = 512 * 1024;
/// Images up to this size are returned as data URLs.
pub const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
/// Documents larger than this are not parsed.
pub const MAX_DOCUMENT_BYTES: u64 = 64 * 1024 * 1024;
/// Hard ceiling for `max_bytes`.
const MAX_TEXT_BYTES: u64 = 16 * 1024 * 1024;
/// PDF pages extracted when no selection is given (the text budget may stop earlier).
const DEFAULT_PDF_PAGES: u32 = 30;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    /// "text" | "image" | "document" | "binary" | "too-large"
    pub kind: String,
    pub text: Option<String>,
    pub data_url: Option<String>,
    pub language: Option<String>,
    pub size: u64,
    pub truncated: bool,
    pub pages: Option<u32>,
}

fn ext_of(p: &Path) -> String {
    p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

pub fn image_mime(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        _ => return None,
    })
}

/// highlight.js language name for a file, from its name or extension.
pub fn language_for(p: &Path) -> Option<&'static str> {
    let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    let by_name = match name.as_str() {
        "dockerfile" | "containerfile" => Some("dockerfile"),
        "makefile" | "gnumakefile" => Some("makefile"),
        "cmakelists.txt" => Some("cmake"),
        ".gitignore" | ".gitattributes" | ".dockerignore" | ".npmignore" | ".editorconfig" => Some("ini"),
        ".bashrc" | ".bash_profile" | ".zshrc" | ".profile" => Some("bash"),
        "cargo.lock" | "pipfile" => Some("toml"),
        _ if name.starts_with(".env") => Some("ini"),
        _ => None,
    };
    if by_name.is_some() {
        return by_name;
    }
    Some(match ext_of(p).as_str() {
        "ts" | "mts" | "cts" | "tsx" => "typescript",
        "js" | "mjs" | "cjs" | "jsx" => "javascript",
        "json" | "jsonc" | "json5" | "ipynb" | "webmanifest" => "json",
        "py" | "pyw" | "pyi" => "python",
        "rs" => "rust",
        "go" => "go",
        "java" => "java",
        "kt" | "kts" => "kotlin",
        "scala" => "scala",
        "swift" => "swift",
        "c" | "h" => "c",
        "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" | "ino" => "cpp",
        "cs" | "csx" => "csharp",
        "fs" | "fsx" | "fsi" => "fsharp",
        "vb" => "vbnet",
        "php" => "php",
        "rb" | "gemspec" => "ruby",
        "pl" | "pm" => "perl",
        "lua" => "lua",
        "r" => "r",
        "dart" => "dart",
        "ex" | "exs" => "elixir",
        "erl" | "hrl" => "erlang",
        "hs" => "haskell",
        "clj" | "cljs" | "edn" => "clojure",
        "m" | "mm" => "objectivec",
        "sql" => "sql",
        "html" | "htm" | "xhtml" | "vue" | "svelte" => "xml",
        "xml" | "xaml" | "csproj" | "vbproj" | "fsproj" | "props" | "targets" | "resx" | "plist" | "svg" | "xsd" | "xsl" => "xml",
        "css" => "css",
        "scss" => "scss",
        "sass" => "scss",
        "less" => "less",
        "md" | "markdown" | "mdx" => "markdown",
        "yml" | "yaml" => "yaml",
        "toml" => "toml",
        "ini" | "cfg" | "conf" | "properties" | "editorconfig" => "ini",
        "sh" | "bash" | "zsh" | "fish" => "bash",
        "ps1" | "psm1" | "psd1" => "powershell",
        "bat" | "cmd" => "dos",
        "dockerfile" => "dockerfile",
        "mk" => "makefile",
        "cmake" => "cmake",
        "gradle" => "gradle",
        "groovy" => "groovy",
        "tex" | "sty" | "cls" => "latex",
        "diff" | "patch" => "diff",
        "graphql" | "gql" => "graphql",
        "proto" => "protobuf",
        "tf" | "hcl" => "ini",
        "nix" => "nix",
        "zig" => "zig",
        "jl" => "julia",
        "wat" | "wast" => "wasm",
        "csv" | "tsv" | "txt" | "log" => "plaintext",
        _ => return None,
    })
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|b| *b == 0)
}

/// Decode a text prefix: UTF-8 (BOM stripped, a multi-byte character cut at the end is dropped) or
/// UTF-16 with a BOM. Returns None for binary data.
pub fn decode_text(bytes: &[u8]) -> Option<String> {
    if bytes.len() >= 2 && (bytes[..2] == [0xFF, 0xFE] || bytes[..2] == [0xFE, 0xFF]) {
        let le = bytes[0] == 0xFF;
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) }).collect();
        let mut s = String::with_capacity(units.len());
        for r in char::decode_utf16(units.iter().copied()) {
            s.push(r.unwrap_or('\u{fffd}'));
        }
        // a lone high surrogate at the cut is an artefact of truncation
        if s.ends_with('\u{fffd}') && units.last().map(|u| (0xD800..0xDC00).contains(u)).unwrap_or(false) {
            s.pop();
        }
        return Some(s);
    }
    if is_binary(bytes) {
        return None;
    }
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    // drop an incomplete character at the end of a truncated read
    let mut end = bytes.len();
    if let Err(e) = std::str::from_utf8(bytes) {
        if e.error_len().is_none() {
            end = e.valid_up_to();
        }
    }
    Some(String::from_utf8_lossy(&bytes[..end]).into_owned())
}

/// Cut a string to at most `max` bytes at a character boundary.
fn clip(mut s: String, max: usize) -> (String, bool) {
    if s.len() <= max {
        return (s, false);
    }
    let mut c = max;
    while !s.is_char_boundary(c) {
        c -= 1;
    }
    s.truncate(c);
    (s, true)
}

// ───────────────────────── documents (minimal duplicate of docs.rs)

fn decode_entities(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&#39;", "'").replace("&amp;", "&")
}

fn ooxml_to_text(xml: &str, para_tag: &str) -> String {
    use regex::Regex;
    let s = Regex::new(&format!(r"</{}>", regex::escape(para_tag))).map(|r| r.replace_all(xml, "\n").into_owned()).unwrap_or_default();
    let s = Regex::new(r"<w:tab/>|<a:tab/>").map(|r| r.replace_all(&s, "\t").into_owned()).unwrap_or(s);
    let s = Regex::new(r"<w:br[^>]*/>|<a:br[^>]*/>").map(|r| r.replace_all(&s, "\n").into_owned()).unwrap_or(s);
    let s = Regex::new(r"<[^>]+>").map(|r| r.replace_all(&s, "").into_owned()).unwrap_or(s);
    let text = decode_entities(&s);
    let collapsed = Regex::new(r"\n{3,}").map(|r| r.replace_all(&text, "\n\n").into_owned()).unwrap_or(text);
    collapsed.trim().to_string()
}

fn zip_text(z: &mut zip::ZipArchive<fs::File>, name: &str) -> Option<String> {
    let mut e = z.by_name(name).ok()?;
    let mut s = String::new();
    e.read_to_string(&mut s).ok()?;
    Some(s)
}

fn docx_text(p: &Path) -> Result<String, String> {
    let f = fs::File::open(p).map_err(|e| e.to_string())?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| format!("Not a valid Word file: {e}"))?;
    let xml = zip_text(&mut z, "word/document.xml").ok_or("word/document.xml not found")?;
    Ok(ooxml_to_text(&xml, "w:p"))
}

fn pptx_text(p: &Path) -> Result<(String, u32), String> {
    let f = fs::File::open(p).map_err(|e| e.to_string())?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| format!("Not a valid PowerPoint file: {e}"))?;
    let re = regex::Regex::new(r"^ppt/slides/slide(\d+)\.xml$").map_err(|e| e.to_string())?;
    let mut slides: Vec<(u32, String)> = z.file_names().filter_map(|n| re.captures(n).map(|c| (c[1].parse::<u32>().unwrap_or(0), n.to_string()))).collect();
    slides.sort();
    let mut out = String::new();
    for (n, name) in &slides {
        let xml = zip_text(&mut z, name).unwrap_or_default();
        out.push_str(&format!("--- Slide {n} ---\n{}\n", ooxml_to_text(&xml, "a:p")));
        if let Some(nx) = zip_text(&mut z, &format!("ppt/notesSlides/notesSlide{n}.xml")) {
            let t = ooxml_to_text(&nx, "a:p");
            if !t.is_empty() {
                out.push_str(&format!("[Speaker notes]\n{t}\n"));
            }
        }
    }
    Ok((out, slides.len() as u32))
}

fn csv_cell(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

fn sheet_text(p: &Path, budget: usize) -> Result<(String, u32, bool), String> {
    use calamine::{open_workbook_auto, Reader};
    let mut wb = open_workbook_auto(p).map_err(|e| format!("Could not open spreadsheet: {e}"))?;
    let names = wb.sheet_names().to_owned();
    let mut out = String::new();
    let mut cut = false;
    'sheets: for name in &names {
        let range = match wb.worksheet_range(name) {
            Ok(r) => r,
            Err(e) => {
                out.push_str(&format!("--- Sheet \"{name}\" (error: {e}) ---\n"));
                continue;
            }
        };
        let (h, w) = range.get_size();
        out.push_str(&format!("--- Sheet \"{name}\" ({h} rows x {w} cols) ---\n"));
        for row in range.rows() {
            if out.len() > budget {
                cut = true;
                break 'sheets;
            }
            let line: Vec<String> = row.iter().map(|c| csv_cell(&c.to_string())).collect();
            out.push_str(&line.join(","));
            out.push('\n');
        }
    }
    Ok((out, names.len() as u32, cut))
}

fn parse_pages(spec: &str, total: u32) -> Result<Vec<u32>, String> {
    let mut out = Vec::new();
    for part in spec.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let bad = || format!("invalid page selection \"{part}\"");
        let (a, b) = match part.split_once('-') {
            Some((a, b)) => (
                if a.trim().is_empty() { 1 } else { a.trim().parse().map_err(|_| bad())? },
                if b.trim().is_empty() { total } else { b.trim().parse().map_err(|_| bad())? },
            ),
            None => {
                let n: u32 = part.parse().map_err(|_| bad())?;
                (n, n)
            }
        };
        if a == 0 || a > b {
            return Err(bad());
        }
        if a > total {
            return Err(format!("page {a} doesn't exist: the PDF has {total} pages"));
        }
        for n in a..=b.min(total) {
            if !out.contains(&n) {
                out.push(n);
            }
        }
    }
    if out.is_empty() {
        return Err("empty page selection".into());
    }
    Ok(out)
}

/// (text, page count, truncated)
fn pdf_text(p: &Path, pages: Option<&str>, budget: usize) -> Result<(String, u32, bool), String> {
    let bytes = fs::read(p).map_err(|e| e.to_string())?;
    let loaded = std::panic::catch_unwind(move || -> Result<pdf_extract::Document, String> {
        let mut d = pdf_extract::Document::load_mem(&bytes).map_err(|e| e.to_string())?;
        if d.is_encrypted() {
            d.decrypt("").map_err(|_| "this PDF is password-protected".to_string())?;
        }
        Ok(d)
    });
    let doc = match loaded {
        Ok(Ok(d)) => d,
        Ok(Err(e)) => return Err(format!("Could not open PDF: {e}")),
        Err(_) => return Err("Could not open PDF (the parser crashed on this file; it may be malformed).".into()),
    };
    let total = doc.get_pages().len() as u32;
    let selection: Vec<u32> = match pages.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => parse_pages(s, total)?,
        None => (1..=total.min(DEFAULT_PDF_PAGES)).collect(),
    };
    let mut out = String::new();
    let mut cut = pages.map(str::trim).filter(|s| !s.is_empty()).is_none() && total > DEFAULT_PDF_PAGES;
    for n in selection {
        if out.len() > budget {
            cut = true;
            break;
        }
        let page = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut s = String::new();
            {
                let mut o = pdf_extract::PlainTextOutput::new(&mut s);
                pdf_extract::output_doc_page(&doc, &mut o, n).map_err(|e| e.to_string())?;
            }
            Ok::<String, String>(s)
        }))
        .unwrap_or_else(|_| Err("the PDF parser crashed on this page".into()));
        match page {
            Ok(t) if t.trim().is_empty() => out.push_str(&format!("--- Page {n} of {total} ---\n[no extractable text on this page]\n")),
            Ok(t) => out.push_str(&format!("--- Page {n} of {total} ---\n{}\n", t.trim())),
            Err(e) => out.push_str(&format!("--- Page {n} of {total} ---\n[could not extract text: {e}]\n")),
        }
    }
    Ok((out, total, cut))
}

// ───────────────────────── preview

fn text_preview(p: &Path, size: u64, max_bytes: u64) -> Result<FilePreview, String> {
    let mut f = fs::File::open(p).map_err(|e| format!("Cannot read {}: {e}", p.display()))?;
    let mut buf = Vec::with_capacity(max_bytes.min(size) as usize);
    (&mut f).take(max_bytes).read_to_end(&mut buf).map_err(|e| format!("Cannot read {}: {e}", p.display()))?;
    match decode_text(&buf) {
        Some(text) => Ok(FilePreview {
            kind: "text".into(),
            text: Some(text),
            language: language_for(p).map(str::to_string),
            size,
            truncated: size > max_bytes,
            ..Default::default()
        }),
        None => Ok(FilePreview { kind: "binary".into(), size, ..Default::default() }),
    }
}

pub fn preview_sync(root: &str, path: &str, max_bytes: Option<u64>, pages: Option<&str>) -> Result<FilePreview, String> {
    let (p, _) = resolve_in(&root_path(root), path);
    let md = fs::metadata(&p).map_err(|_| format!("File not found: {}", p.display()))?;
    if md.is_dir() {
        return Err(format!("{} is a folder", p.display()));
    }
    let size = md.len();
    let max_bytes = max_bytes.unwrap_or(DEFAULT_MAX_BYTES).clamp(1024, MAX_TEXT_BYTES);
    let ext = ext_of(&p);

    if let Some(mime) = image_mime(&ext) {
        if size > MAX_IMAGE_BYTES {
            return Ok(FilePreview { kind: "too-large".into(), size, ..Default::default() });
        }
        let bytes = fs::read(&p).map_err(|e| format!("Cannot read {}: {e}", p.display()))?;
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Ok(FilePreview { kind: "image".into(), data_url: Some(format!("data:{mime};base64,{data}")), size, ..Default::default() });
    }

    let budget = max_bytes as usize;
    let document = |text: String, pages: Option<u32>, cut: bool| {
        let (text, clipped) = clip(text, budget);
        FilePreview { kind: "document".into(), text: Some(text), size, truncated: cut || clipped, pages, ..Default::default() }
    };
    match ext.as_str() {
        "pdf" | "docx" | "docm" | "dotx" | "pptx" | "pptm" | "xlsx" | "xlsm" | "xlsb" | "xls" | "ods" => {
            if size > MAX_DOCUMENT_BYTES {
                return Ok(FilePreview { kind: "too-large".into(), size, ..Default::default() });
            }
            match ext.as_str() {
                "pdf" => {
                    let (text, total, cut) = pdf_text(&p, pages, budget)?;
                    Ok(document(text, Some(total), cut))
                }
                "pptx" | "pptm" => {
                    let (text, slides) = pptx_text(&p)?;
                    Ok(document(text, Some(slides), false))
                }
                "docx" | "docm" | "dotx" => Ok(document(docx_text(&p)?, None, false)),
                _ => {
                    let (text, _sheets, cut) = sheet_text(&p, budget)?;
                    Ok(document(text, None, cut))
                }
            }
        }
        _ => text_preview(&p, size, max_bytes),
    }
}

#[tauri::command]
pub async fn file_preview(root: String, path: String, max_bytes: Option<u64>, pages: Option<String>) -> Result<FilePreview, String> {
    blocking(move || preview_sync(&root, &path, max_bytes, pages.as_deref())).await?
}
