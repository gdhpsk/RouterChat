//! Text extraction for non-plain-text documents: PDF, Word, PowerPoint, spreadsheets, notebooks.

use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use calamine::{open_workbook_auto, Reader};
use regex::Regex;

pub enum DocKind {
    Pdf,
    Docx,
    Pptx,
    Sheet,
    Notebook,
    Image,
    Other,
}

pub fn kind_of(path: &Path) -> DocKind {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "pdf" => DocKind::Pdf,
        "docx" | "docm" | "dotx" => DocKind::Docx,
        "pptx" | "pptm" => DocKind::Pptx,
        "xlsx" | "xlsm" | "xlsb" | "xls" | "ods" => DocKind::Sheet,
        "ipynb" => DocKind::Notebook,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "tif" | "tiff" => DocKind::Image,
        _ => DocKind::Other,
    }
}

pub fn image_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "tif" | "tiff" => "image/tiff",
        _ => "application/octet-stream",
    }
}

// ───────────────────────── PDF
//
// A parsed PDF is cached (keyed by path + size + mtime) and page text is extracted lazily, one page at a
// time, so reading pages 300-320 of a huge PDF doesn't extract the other 600 pages, and paging through it
// doesn't re-parse the file on every call. pdf-extract can panic on unusual files, so calls are isolated.

pub struct PdfDoc {
    doc: pdf_extract::Document,
    pub pages: u32,
    /// (level, title, page)
    pub outline: Vec<(usize, String, usize)>,
    texts: Mutex<HashMap<u32, Result<String, String>>>,
}

type PdfCache = Mutex<Vec<(String, Arc<PdfDoc>)>>;
fn pdf_cache() -> &'static PdfCache {
    static C: OnceLock<PdfCache> = OnceLock::new();
    C.get_or_init(|| Mutex::new(Vec::new()))
}
const PDF_CACHE_SIZE: usize = 2;

pub fn open_pdf(path: &Path) -> Result<Arc<PdfDoc>, String> {
    let md = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let key = format!("{}|{}|{:?}", path.display(), md.len(), md.modified().ok());
    {
        let mut c = pdf_cache().lock().unwrap();
        if let Some(i) = c.iter().position(|(k, _)| *k == key) {
            let hit = c.remove(i);
            let doc = hit.1.clone();
            c.insert(0, hit);
            return Ok(doc);
        }
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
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
    let pages = doc.get_pages().len() as u32;
    let outline = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| doc.get_toc().map(|t| t.toc.into_iter().map(|e| (e.level, e.title, e.page)).collect::<Vec<_>>())))
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();
    let pdf = Arc::new(PdfDoc { doc, pages, outline, texts: Mutex::new(HashMap::new()) });
    let mut c = pdf_cache().lock().unwrap();
    c.insert(0, (key, pdf.clone()));
    c.truncate(PDF_CACHE_SIZE);
    Ok(pdf)
}

impl PdfDoc {
    /// Text of one page (1-based), cached.
    pub fn page_text(&self, n: u32) -> Result<String, String> {
        if let Some(t) = self.texts.lock().unwrap().get(&n) {
            return t.clone();
        }
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut s = String::new();
            {
                let mut out = pdf_extract::PlainTextOutput::new(&mut s);
                pdf_extract::output_doc_page(&self.doc, &mut out, n).map_err(|e| e.to_string())?;
            }
            Ok::<String, String>(s)
        }))
        .unwrap_or_else(|_| Err("the PDF parser crashed on this page".into()));
        self.texts.lock().unwrap().insert(n, r.clone());
        r
    }
}

/// Parse a page selection like "5", "10-20", "1-3, 7, 40-" (open end = to the last page).
pub fn parse_pages(spec: &str, total: u32) -> Result<Vec<u32>, String> {
    let mut out = Vec::new();
    for part in spec.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let bad = || format!("invalid page selection \"{part}\" (use e.g. \"5\", \"10-20\" or \"1-3, 7, 40-\")");
        let (a, b) = match part.split_once('-') {
            Some((a, b)) => {
                let a: u32 = if a.trim().is_empty() { 1 } else { a.trim().parse().map_err(|_| bad())? };
                let b: u32 = if b.trim().is_empty() { total } else { b.trim().parse().map_err(|_| bad())? };
                (a, b)
            }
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

/// "1-4, 7, 9-10"
pub fn page_ranges(pages: &[u32]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut i = 0;
    while i < pages.len() {
        let mut j = i;
        while j + 1 < pages.len() && pages[j + 1] == pages[j] + 1 {
            j += 1;
        }
        parts.push(if i == j { pages[i].to_string() } else { format!("{}-{}", pages[i], pages[j]) });
        i = j + 1;
    }
    parts.join(", ")
}

pub struct PdfRead {
    pub text: String,
    pub shown: Vec<u32>,
    pub remaining: Vec<u32>,
}

/// Page text for the selected pages until `budget` characters are used.
pub fn pdf_read(pdf: &PdfDoc, pages: &[u32], budget: usize) -> PdfRead {
    let mut text = String::new();
    let mut shown = Vec::new();
    let mut empty = 0;
    for (i, &n) in pages.iter().enumerate() {
        let mut block = match pdf.page_text(n) {
            Ok(t) if t.trim().is_empty() => {
                empty += 1;
                format!("--- Page {n} of {} ---\n[no extractable text on this page]\n", pdf.pages)
            }
            Ok(t) => format!("--- Page {n} of {} ---\n{}\n", pdf.pages, t.trim()),
            Err(e) => format!("--- Page {n} of {} ---\n[could not extract text: {e}]\n", pdf.pages),
        };
        if !shown.is_empty() && text.len() + block.len() > budget {
            return PdfRead { text, shown, remaining: pages[i..].to_vec() };
        }
        if block.len() > budget {
            let mut c = budget;
            while !block.is_char_boundary(c) {
                c -= 1;
            }
            block.truncate(c);
            block.push_str(&format!("\n[... page {n} is longer than the output budget; the rest of it was cut off. Use a larger max_chars to see more.]\n"));
        }
        text.push_str(&block);
        shown.push(n);
    }
    if !shown.is_empty() && empty == shown.len() {
        text.push_str("\n[No text layer on these pages: they are probably scanned images. Ask the user to attach the PDF (or the relevant pages) to the chat so the model's PDF/OCR support can read it.]\n");
    }
    PdfRead { text, shown, remaining: Vec::new() }
}

/// Text of a whole PDF up to `budget` characters (used for downloaded PDFs).
pub fn pdf_text(path: &Path, budget: usize) -> Result<String, String> {
    let pdf = open_pdf(path)?;
    let all: Vec<u32> = (1..=pdf.pages).collect();
    let r = pdf_read(&pdf, &all, budget);
    let mut out = r.text;
    if !r.remaining.is_empty() {
        out.push_str(&format!("\n[... showing pages {} of {}; the rest was cut to fit]\n", page_ranges(&r.shown), pdf.pages));
    }
    Ok(out)
}

fn zip_entry(path: &Path, name: &str) -> Result<Option<String>, String> {
    let f = File::open(path).map_err(|e| e.to_string())?;
    let mut z = zip::ZipArchive::new(f).map_err(|e| format!("Not a valid Office file: {e}"))?;
    let res = match z.by_name(name) {
        Ok(mut entry) => {
            let mut s = String::new();
            entry.read_to_string(&mut s).map_err(|e| e.to_string())?;
            Ok(Some(s))
        }
        Err(_) => Ok(None),
    };
    res
}

fn decode_entities(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

/// Very small OOXML -> text: paragraphs become lines, tabs/breaks preserved, tags stripped.
fn ooxml_to_text(xml: &str, para_tag: &str) -> String {
    let re_para = Regex::new(&format!(r"</{}>", regex::escape(para_tag))).unwrap();
    let s = re_para.replace_all(xml, "\n");
    let s = Regex::new(r"<w:tab/>|<a:tab/>").unwrap().replace_all(&s, "\t");
    let s = Regex::new(r"<w:br[^>]*/>|<a:br[^>]*/>").unwrap().replace_all(&s, "\n");
    let s = Regex::new(r"<[^>]+>").unwrap().replace_all(&s, "");
    let text = decode_entities(&s);
    let collapsed = Regex::new(r"\n{3,}").unwrap().replace_all(&text, "\n\n");
    collapsed.trim().to_string()
}

pub fn docx_text(path: &Path) -> Result<String, String> {
    let xml = zip_entry(path, "word/document.xml")?.ok_or("word/document.xml not found")?;
    Ok(ooxml_to_text(&xml, "w:p"))
}

pub fn pptx_text(path: &Path) -> Result<String, String> {
    let f = File::open(path).map_err(|e| e.to_string())?;
    let z = zip::ZipArchive::new(f).map_err(|e| format!("Not a valid PowerPoint file: {e}"))?;
    let re = Regex::new(r"^ppt/slides/slide(\d+)\.xml$").unwrap();
    let mut slides: Vec<(u32, String)> = z
        .file_names()
        .filter_map(|n| re.captures(n).map(|c| (c[1].parse::<u32>().unwrap_or(0), n.to_string())))
        .collect();
    slides.sort();
    let mut out = String::new();
    for (n, name) in slides {
        let xml = zip_entry(path, &name)?.unwrap_or_default();
        out.push_str(&format!("--- Slide {n} ---\n{}\n", ooxml_to_text(&xml, "a:p")));
        let notes = format!("ppt/notesSlides/notesSlide{n}.xml");
        if let Ok(Some(nx)) = zip_entry(path, &notes) {
            let t = ooxml_to_text(&nx, "a:p");
            if !t.is_empty() {
                out.push_str(&format!("[Speaker notes]\n{t}\n"));
            }
        }
    }
    Ok(out)
}

fn csv_cell(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

pub fn sheet_text(path: &Path, max_rows: usize) -> Result<String, String> {
    let mut wb = open_workbook_auto(path).map_err(|e| format!("Could not open spreadsheet: {e}"))?;
    let mut out = String::new();
    for name in wb.sheet_names().to_owned() {
        let range = match wb.worksheet_range(&name) {
            Ok(r) => r,
            Err(e) => {
                out.push_str(&format!("--- Sheet \"{name}\" (error: {e}) ---\n"));
                continue;
            }
        };
        let (h, w) = range.get_size();
        out.push_str(&format!("--- Sheet \"{name}\" ({h} rows x {w} cols) ---\n"));
        for (i, row) in range.rows().enumerate() {
            if i >= max_rows {
                out.push_str(&format!("[... {} more rows]\n", h - max_rows));
                break;
            }
            let line: Vec<String> = row.iter().map(|c| csv_cell(&c.to_string())).collect();
            out.push_str(&line.join(","));
            out.push('\n');
        }
    }
    Ok(out)
}

pub fn sheet_summary(path: &Path) -> Option<String> {
    let mut wb = open_workbook_auto(path).ok()?;
    let names = wb.sheet_names().to_owned();
    let parts: Vec<String> = names
        .iter()
        .map(|n| match wb.worksheet_range(n) {
            Ok(r) => {
                let (h, w) = r.get_size();
                format!("{n} ({h}x{w})")
            }
            Err(_) => n.clone(),
        })
        .collect();
    Some(parts.join(", "))
}

pub fn notebook_text(path: &Path) -> Result<String, String> {
    let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&raw).map_err(|e| format!("Invalid notebook JSON: {e}"))?;
    let join = |x: &serde_json::Value| -> String {
        match x {
            serde_json::Value::Array(a) => a.iter().filter_map(|s| s.as_str()).collect::<Vec<_>>().join(""),
            serde_json::Value::String(s) => s.clone(),
            _ => String::new(),
        }
    };
    let mut out = String::new();
    if let Some(cells) = v.get("cells").and_then(|c| c.as_array()) {
        for (i, c) in cells.iter().enumerate() {
            let kind = c.get("cell_type").and_then(|t| t.as_str()).unwrap_or("?");
            out.push_str(&format!("--- Cell {} [{}] ---\n{}\n", i + 1, kind, join(c.get("source").unwrap_or(&serde_json::Value::Null))));
            if let Some(outputs) = c.get("outputs").and_then(|o| o.as_array()) {
                for o in outputs {
                    let t = o
                        .get("text")
                        .map(join)
                        .or_else(|| o.get("data").and_then(|d| d.get("text/plain")).map(join))
                        .unwrap_or_default();
                    if !t.trim().is_empty() {
                        out.push_str(&format!("[output]\n{}\n", t.trim_end()));
                    }
                }
            }
        }
    }
    Ok(out)
}

/// Strip HTML to readable text (for fetch_url).
pub fn html_to_text(html: &str) -> (Option<String>, String) {
    let title = Regex::new(r"(?is)<title[^>]*>(.*?)</title>")
        .unwrap()
        .captures(html)
        .map(|c| decode_entities(c[1].trim()));
    let s = Regex::new(r"(?is)<(script|style|noscript|svg|head)[^>]*>.*?</(script|style|noscript|svg|head)>").unwrap().replace_all(html, " ");
    let s = Regex::new(r"(?i)<br\s*/?>|</(p|div|li|h[1-6]|tr|section|article|pre|blockquote)>").unwrap().replace_all(&s, "\n");
    let s = Regex::new(r"(?i)<li[^>]*>").unwrap().replace_all(&s, "\n- ");
    let s = Regex::new(r"<[^>]+>").unwrap().replace_all(&s, "");
    let s = decode_entities(&s).replace("&nbsp;", " ");
    let s = Regex::new(r"[ \t\r]+").unwrap().replace_all(&s, " ");
    let s = Regex::new(r"\n\s*\n\s*(\n\s*)+").unwrap().replace_all(&s, "\n\n");
    (title, s.trim().to_string())
}
