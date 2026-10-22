import { expect, test } from "@playwright/test";
import { createConverter, type Converter } from "../packages/core/dist/index.js";
import { startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";
import { extractPdfText } from "./helpers/pdf-text.js";

// Structural PDF regressions: text survival across pagination, tables, and
// fonts. Assertions are text-extraction only — no pixel comparisons, so they
// stay stable across renderer versions while still catching lost content.

let server: FixtureServer;
let converter: Converter;

test.beforeAll(async () => {
  server = await startFixtureServer();
  converter = await createConverter();
});

test.afterAll(async () => {
  await converter?.close();
  await server?.close();
});

test.describe("pdf regression guards", () => {
  test("a long document keeps every section's text across page breaks", async () => {
    const result = await converter.convert({
      input: { type: "url", url: `${server.origin}/long-document.html` },
      security: { allowLoopback: true },
    });
    expect(result.report.pdf.pageCount).toBeGreaterThanOrEqual(5);

    const text = (await extractPdfText(result.bytes)).join("\n");
    for (let section = 1; section <= 12; section += 1) {
      expect(text).toContain(`Section ${section}`);
    }
    expect(text).toContain("end of the long document baseline");
    // Whitespace-stripped floor: dropping whole sections would fall well below.
    expect(text.replace(/\s+/g, "").length).toBeGreaterThan(5000);
  });

  test("a table crossing page breaks keeps every row", async () => {
    const rows = Array.from({ length: 120 }, (_, index) => {
      const id = `ROW-${String(index + 1).padStart(3, "0")}`;
      return `<tr><td>${id}</td><td>Value for ${id}</td></tr>`;
    }).join("");
    const html = `<!doctype html><html><body><table><tbody>${rows}</tbody></table></body></html>`;

    const result = await converter.convert({ input: { type: "html", html } });
    expect(result.report.pdf.pageCount).toBeGreaterThanOrEqual(2);

    const text = (await extractPdfText(result.bytes)).join("\n");
    const missing: string[] = [];
    for (let index = 1; index <= 120; index += 1) {
      const id = `ROW-${String(index).padStart(3, "0")}`;
      if (!text.includes(id)) missing.push(id);
    }
    expect(missing).toEqual([]);
  });

  test("declared fonts settle before rendering and their text stays selectable", async () => {
    const result = await converter.convert({
      input: { type: "url", url: `${server.origin}/font-loaded.html` },
      security: { allowLoopback: true },
    });
    expect(result.report.status).toBe("succeeded");

    const readiness = result.report.checks.find((check) => check.id === "readiness");
    expect(readiness?.detail).toContain("fonts settled");

    const [pageText = ""] = await extractPdfText(result.bytes);
    expect(pageText).toContain("FONT-LOADED-H1");
    expect(pageText).toContain("FONTCHECK-91X");
  });
});
