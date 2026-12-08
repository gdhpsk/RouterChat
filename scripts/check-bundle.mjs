#!/usr/bin/env node
// Entry bundle budget check (SPEC §0.1 rule 12, §3.11, R8).
//
// Reads dist/.vite/manifest.json (written by `vite build` with `build.manifest: true`), takes the
// `index.html` entry chunk plus all of its *static* `imports` recursively (dynamic imports are lazy and
// excluded), sums raw and gzip sizes of those JavaScript chunks and prints a table.
// CSS files referenced by those chunks are listed for information only; they do not count toward the budget.
//
// Usage: node scripts/check-bundle.mjs [--report] [--dist <dir>] [--entry <manifest key>]
//   --report   print the table but always exit 0
// Exit codes: 0 within budget (or --report), 1 over budget, 2 manifest/entry missing or unreadable.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const BUDGET_RAW = 350 * 1024;
const BUDGET_GZIP = 110 * 1024;

const args = process.argv.slice(2);
const reportOnly = args.includes("--report");
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const distDir = resolve(argValue("--dist", "dist"));
const entryKey = argValue("--entry", "index.html");
const manifestPath = join(distDir, ".vite", "manifest.json");

function fail(msg) {
  console.error(`check-bundle: ${msg}`);
  process.exit(2);
}

if (!existsSync(manifestPath)) {
  fail(`${manifestPath} not found. Run \`npm run build\` (or \`npx vite build\`) first; vite.config.ts must set build.manifest = true.`);
}

/** @type {Record<string, { file: string; src?: string; isEntry?: boolean; imports?: string[]; dynamicImports?: string[]; css?: string[] }>} */
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (e) {
  fail(`cannot parse ${manifestPath}: ${e instanceof Error ? e.message : String(e)}`);
}

let entry = manifest[entryKey];
let resolvedEntryKey = entryKey;
if (!entry) {
  // tolerate a differently-keyed html entry (e.g. absolute input paths)
  const found = Object.entries(manifest).find(
    ([k, v]) => v.isEntry && (k === entryKey || k.endsWith(`/${entryKey}`) || v.src === entryKey),
  );
  if (!found) fail(`entry "${entryKey}" not found in ${manifestPath}. Keys: ${Object.keys(manifest).join(", ")}`);
  [resolvedEntryKey, entry] = found;
}

// Walk static imports depth-first, entry first, each chunk once.
const order = [];
const seen = new Set();
(function walk(key) {
  if (seen.has(key)) return;
  seen.add(key);
  const chunk = manifest[key];
  if (!chunk) {
    console.warn(`check-bundle: warning: import "${key}" missing from manifest`);
    return;
  }
  order.push(key);
  for (const imp of chunk.imports ?? []) walk(imp);
})(resolvedEntryKey);

function sizes(file) {
  const path = join(distDir, file);
  if (!existsSync(path)) {
    console.warn(`check-bundle: warning: ${file} listed in manifest but missing on disk`);
    return { raw: 0, gzip: 0 };
  }
  const buf = readFileSync(path);
  return { raw: buf.length, gzip: gzipSync(buf).length };
}

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const pad = (s, n) => (s.length >= n ? s : s + " ".repeat(n - s.length));
const lpad = (s, n) => (s.length >= n ? s : " ".repeat(n - s.length) + s);

const rows = [];
const cssFiles = new Set();
let totalRaw = 0;
let totalGzip = 0;
for (const key of order) {
  const chunk = manifest[key];
  const s = sizes(chunk.file);
  totalRaw += s.raw;
  totalGzip += s.gzip;
  rows.push({ name: chunk.file, source: key, ...s });
  for (const css of chunk.css ?? []) cssFiles.add(css);
}

const nameWidth = Math.max(20, ...rows.map((r) => r.name.length), ...[...cssFiles].map((c) => c.length)) + 2;
console.log(`Entry-reachable chunks for "${resolvedEntryKey}" (static imports only)\n`);
console.log(`${pad("chunk", nameWidth)}${lpad("raw", 12)}${lpad("gzip", 12)}`);
console.log("-".repeat(nameWidth + 24));
for (const r of rows) console.log(`${pad(r.name, nameWidth)}${lpad(kb(r.raw), 12)}${lpad(kb(r.gzip), 12)}`);
console.log("-".repeat(nameWidth + 24));
console.log(`${pad(`total JS (${rows.length} chunk${rows.length === 1 ? "" : "s"})`, nameWidth)}${lpad(kb(totalRaw), 12)}${lpad(kb(totalGzip), 12)}`);
console.log(`${pad("budget", nameWidth)}${lpad(kb(BUDGET_RAW), 12)}${lpad(kb(BUDGET_GZIP), 12)}`);

if (cssFiles.size > 0) {
  console.log(`\nEntry CSS (informational, not counted):`);
  for (const css of cssFiles) {
    const s = sizes(css);
    console.log(`${pad(css, nameWidth)}${lpad(kb(s.raw), 12)}${lpad(kb(s.gzip), 12)}`);
  }
}

const overRaw = totalRaw > BUDGET_RAW;
const overGzip = totalGzip > BUDGET_GZIP;
if (overRaw || overGzip) {
  const parts = [];
  if (overRaw) parts.push(`raw ${kb(totalRaw)} > ${kb(BUDGET_RAW)}`);
  if (overGzip) parts.push(`gzip ${kb(totalGzip)} > ${kb(BUDGET_GZIP)}`);
  console.log(`\nOVER BUDGET: ${parts.join(", ")}${reportOnly ? " (--report: not failing)" : ""}`);
  process.exit(reportOnly ? 0 : 1);
}
console.log(`\nWithin budget.`);
process.exit(0);
