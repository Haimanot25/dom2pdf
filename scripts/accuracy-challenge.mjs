// Accuracy challenge harness: serves fixtures/accuracy-challenge.html (late
// fetch, reveal-on-scroll, fetch-on-scroll feed, lazy chart) and converts it
// with four approaches — naive Playwright (waitUntil load), naive Playwright
// (waitUntil networkidle), html2pdf.js (docs defaults), dom2pdf (defaults).
// Counts the CHAL-* markers extractable from each output PDF, so "the content
// is missing" is a measurement, not an opinion. Manual harness; not in CI.
// PDFs + summary.md land in artifacts/accuracy-challenge/.
// Set CHALLENGE_DEBUG=1 to log every request the fixture server serves.
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { createConverter } from "../packages/core/dist/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = path.join(root, "fixtures", "accuracy-challenge.html");
const OUT = path.join(root, "artifacts", "accuracy-challenge");

const MARKERS = {
  static: ["CHAL-STATIC-1", "CHAL-STATIC-2"],
  late: ["CHAL-LATE-1"],
  reveal: ["CHAL-REVEAL-1", "CHAL-REVEAL-2", "CHAL-REVEAL-3", "CHAL-REVEAL-4"],
  feed: ["CHAL-FEED-1", "CHAL-FEED-2", "CHAL-FEED-3", "CHAL-FEED-4"],
  lazy: ["CHAL-LAZY-1"],
};
const ALL_MARKERS = Object.values(MARKERS).flat();

// 1x1 transparent PNG, served by the /__delay/ route.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEBUG = process.env.CHALLENGE_DEBUG === "1";
function debugLog(...parts) {
  if (DEBUG) console.log(...parts);
}

async function startChallengeServer() {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    debugLog("REQ", req.method, pathname);
    res.on("close", () => debugLog("RES closed", pathname));
    // No `cache-control: no-store` on subresources: Chromium then never fires
    // Playwright's `requestfinished` for fetch() responses, so `waitUntil:
    // "networkidle"` hangs forever. Measured, not guessed.
    const delayMatch = /^\/__delay\/(\d+)(?:\/|$)/.exec(pathname);
    if (delayMatch !== null) {
      const ms = Math.min(Number.parseInt(delayMatch[1] ?? "0", 10) || 0, 30_000);
      await sleep(ms);
      res.writeHead(200, { "content-type": "image/png" });
      res.end(TINY_PNG);
      return;
    }
    const chunkMatch = /^\/__chunk\/(\d+)$/.exec(pathname);
    if (chunkMatch !== null) {
      await sleep(250);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<section>chunk ${chunkMatch[1]}</section>`);
      return;
    }
    if (pathname === "/" || pathname === "/accuracy-challenge.html") {
      const html = await readFile(FIXTURE);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" }).end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function extractPdfText(bytes) {
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
  try {
    const document = await task.promise;
    const pages = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      pages.push(content.items.map((item) => ("str" in item ? item.str : "")).join(""));
    }
    // Summed per page, so empty pages contribute 0 — joining with a separator
    // would inflate the count with its own separator characters.
    const chars = pages.reduce((total, pageText) => total + pageText.length, 0);
    return { text: pages.join("\n"), chars, pageCount: document.numPages };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

function grade(text) {
  const found = ALL_MARKERS.filter((marker) => text.includes(marker));
  const missing = ALL_MARKERS.filter((marker) => !text.includes(marker));
  return { found, missing };
}

function describeCategories(found) {
  return Object.entries(MARKERS)
    .map(([category, markers]) => {
      const hits = markers.filter((marker) => found.includes(marker)).length;
      return `${category} ${hits}/${markers.length}`;
    })
    .join(" · ");
}

async function runNaive(url, waitUntil) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const startedAt = performance.now();
    await page.goto(url, { waitUntil });
    // The canonical one-liner: print immediately, no waiting beyond `waitUntil`.
    const bytes = await page.pdf({ format: "A4", printBackground: true });
    return { ms: performance.now() - startedAt, bytes: Buffer.from(bytes) };
  } finally {
    await browser.close();
  }
}

async function runHtml2Pdf(url) {
  const requireFromBenchmark = createRequire(
    path.join(root, "packages", "benchmark", "package.json"),
  );
  const bundleSource = await readFile(
    requireFromBenchmark.resolve("html2pdf.js/dist/html2pdf.bundle.min.js"),
    "utf8",
  );
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    // Fair to html2pdf.js: wait for the network to settle before converting.
    await page.goto(url, { waitUntil: "networkidle" });
    await page.addScriptTag({ content: bundleSource });
    const startedAt = performance.now();
    const base64 = await page.evaluate(async () => {
      const factory = globalThis.html2pdf;
      const buffer = await factory()
        .set({
          margin: 10,
          image: { type: "jpeg", quality: 0.95 },
          html2canvas: { scale: 2, useCORS: true, logging: false, backgroundColor: "#ffffff" },
          jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
        })
        .from(document.body)
        .toPdf()
        .output("arraybuffer");
      const bytes = new Uint8Array(buffer);
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
      }
      return btoa(binary);
    });
    return { ms: performance.now() - startedAt, bytes: Buffer.from(base64, "base64") };
  } finally {
    await browser.close();
  }
}

async function runDom2Pdf(url) {
  const converter = await createConverter();
  try {
    const startedAt = performance.now();
    const result = await converter.convert({
      input: { type: "url", url },
      security: { allowLoopback: true },
    });
    return {
      ms: performance.now() - startedAt,
      bytes: Buffer.from(result.bytes),
      fidelity: result.report.fidelity,
      warnings: result.report.warnings.map((warning) => warning.code),
    };
  } finally {
    await converter.close();
  }
}

const server = await startChallengeServer();
const url = `${server.origin}/accuracy-challenge.html`;
await mkdir(OUT, { recursive: true });

const rows = [];
let failed = false;

async function record(name, note, run) {
  try {
    const outcome = await run();
    const extraction = await extractPdfText(outcome.bytes);
    const { found, missing } = grade(extraction.text);
    await writeFile(path.join(OUT, `${name}.pdf`), outcome.bytes);
    rows.push({
      name,
      note,
      ms: Math.round(outcome.ms),
      bytes: outcome.bytes.byteLength,
      pageCount: extraction.pageCount,
      textChars: extraction.chars,
      found,
      missing,
      fidelity: outcome.fidelity,
      warnings: outcome.warnings ?? [],
      error: undefined,
    });
    console.log(`done: ${name} (${Math.round(outcome.ms)}ms, ${found.length}/${ALL_MARKERS.length} markers)`);
  } catch (error) {
    failed = true;
    const message = error instanceof Error ? error.message : String(error);
    rows.push({ name, note, error: message });
    console.error(`FAILED: ${name}: ${message}`);
  }
}

await record("naive-playwright-load", "page.goto(waitUntil: load) + page.pdf() — the canonical one-liner", () =>
  runNaive(url, "load"),
);
await record(
  "naive-playwright-networkidle",
  "page.goto(waitUntil: networkidle) + page.pdf() — the 'just wait longer' fix",
  () => runNaive(url, "networkidle"),
);
await record("html2pdfjs", "html2pdf.js docs defaults (html2canvas + jsPDF), after networkidle", () =>
  runHtml2Pdf(url),
);
await record("dom2pdf", "dom2pdf defaults (readiness: idle wait, fonts, lazy sweep)", () => runDom2Pdf(url));

await server.close();

const lines = [];
lines.push("# Accuracy challenge results");
lines.push("");
lines.push(`Fixture: fixtures/accuracy-challenge.html · markers: ${ALL_MARKERS.length} · ${new Date().toISOString()}`);
lines.push("");
lines.push("| tool | time | PDF | pages | extractable text | markers | missing |");
lines.push("| --- | ---: | ---: | ---: | ---: | ---: | --- |");
for (const row of rows) {
  if (row.error !== undefined) {
    lines.push(`| ${row.name} | — | — | — | — | — | **failed**: ${row.error} |`);
    continue;
  }
  const imagePdf = row.textChars === 0 ? " (image PDF — no text layer)" : "";
  lines.push(
    `| ${row.name} | ${row.ms}ms | ${(row.bytes / 1024).toFixed(1)} KB | ${row.pageCount} | ${row.textChars} chars${imagePdf} | ${row.found.length}/${ALL_MARKERS.length} | ${row.missing.join(", ") || "—"} |`,
  );
}
lines.push("");
for (const row of rows) {
  if (row.error !== undefined) continue;
  lines.push(`- **${row.name}** — ${row.note}`);
  lines.push(`  - ${describeCategories(row.found)}`);
  if (row.fidelity !== undefined) {
    lines.push(
      `  - self-verification: fidelity ${row.fidelity.status}${row.fidelity.score !== undefined ? ` score ${row.fidelity.score}` : ""}${row.fidelity.reason !== undefined ? ` (${row.fidelity.reason})` : ""}`,
    );
  }
  if (row.warnings.length > 0) lines.push(`  - warnings: ${row.warnings.join(", ")}`);
}
lines.push("");
lines.push("Reproduce: `pnpm build && pnpm challenge`");

const report = lines.join("\n");
await writeFile(path.join(OUT, "summary.md"), report);
console.log(`\n${report}\nPDFs + summary.md written to ${OUT}`);
if (failed) process.exitCode = 1;
