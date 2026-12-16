import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createConverter, type Converter } from "../packages/core/dist/index.js";
import { startFixtureServer, type FixtureServer } from "./helpers/fixture-server.js";
import { extractPdfText } from "./helpers/pdf-text.js";

// Round-trip guards: ground-truth JSON -> HTML fixture -> PDF -> extraction.
// Every asserted string is derived from the truth file, so fixture and test
// cannot drift apart. The same files are the ground truth handed to EvalMatch
// for their HTML -> PDF -> parse orderbook; claims are cross-checked here so
// the arithmetic they score against is verified before it ships.

interface InvoiceTruth {
  fixture: string;
  minPages: number;
  header: string[];
  rows: Array<{
    sku: string;
    description: string;
    qty: string;
    unitPrice: string;
    amount: string;
  }>;
  totalRows: Array<{ label: string; value: string }>;
  meta: string[];
  claims: {
    rowSumCents: number;
    discountCents: number;
    taxableCents: number;
    taxRatePercent: number;
    taxCents: number;
    totalDueCents: number;
  };
}

interface ColumnsTruth {
  fixture: string;
  minPages: number;
  title: string;
  markers: string[];
  claims: { markerCount: number };
}

interface FontsTruth {
  fixture: string;
  minPages: number;
  title: string;
  markers: Array<{ id: string; expect: string[] }>;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadTruth<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(root, "fixtures", name), "utf8")) as T;
}

const invoice = loadTruth<InvoiceTruth>("roundtrip-invoice-table.truth.json");
const columns = loadTruth<ColumnsTruth>("roundtrip-columns.truth.json");
const fonts = loadTruth<FontsTruth>("roundtrip-fonts.truth.json");

let server: FixtureServer;
let converter: Converter;
let invoicePages: number;
let invoiceText: string;
let columnsText: string;
let fontsText: string;

test.beforeAll(async () => {
  server = await startFixtureServer();
  converter = await createConverter();

  const invoiceResult = await converter.convert({
    input: { type: "url", url: `${server.origin}/roundtrip-invoice-table.html` },
    security: { allowLoopback: true },
  });
  expect(invoiceResult.report.status).toBe("succeeded");
  invoicePages = invoiceResult.report.pdf.pageCount;
  invoiceText = (await extractPdfText(invoiceResult.bytes)).join("\n");

  const columnsResult = await converter.convert({
    input: { type: "url", url: `${server.origin}/roundtrip-columns.html` },
    security: { allowLoopback: true },
  });
  expect(columnsResult.report.status).toBe("succeeded");
  columnsText = (await extractPdfText(columnsResult.bytes)).join("\n");

  const fontsResult = await converter.convert({
    input: { type: "url", url: `${server.origin}/roundtrip-fonts.html` },
    security: { allowLoopback: true },
  });
  expect(fontsResult.report.status).toBe("succeeded");
  const readiness = fontsResult.report.checks.find((check) => check.id === "readiness");
  expect(readiness?.detail).toContain("fonts settled");
  fontsText = (await extractPdfText(fontsResult.bytes)).join("\n");
});

test.afterAll(async () => {
  await converter?.close();
  await server?.close();
});

test.describe("round-trip fixture extraction", () => {
  test("invoice: every ground-truth string survives HTML -> PDF -> parse", () => {
    const expected = [
      ...invoice.header,
      ...invoice.rows.flatMap((row) => [
        row.sku,
        row.description,
        row.qty,
        row.unitPrice,
        row.amount,
      ]),
      ...invoice.totalRows.flatMap((total) => [total.label, total.value]),
      ...invoice.meta,
    ];
    const missing = expected.filter((value) => !invoiceText.includes(value));
    expect(missing).toEqual([]);
  });

  test("invoice: spans two pages and keeps row order across the break", () => {
    expect(invoicePages).toBeGreaterThanOrEqual(invoice.minPages);

    let previous = -1;
    for (const row of invoice.rows) {
      const index = invoiceText.indexOf(row.sku);
      expect(index, `missing ${row.sku}`).toBeGreaterThan(-1);
      expect(index, `${row.sku} extracted out of order`).toBeGreaterThan(previous);
      previous = index;
    }
  });

  test("invoice: the shipped claims reconcile exactly", () => {
    const cents = (value: string) => Math.round(Number(value.replace(/,/g, "")) * 100);
    const { rowSumCents, discountCents, taxableCents, taxRatePercent, taxCents, totalDueCents } =
      invoice.claims;

    // The truth file must be internally consistent before it ships anywhere:
    // rows add up, every row is qty x unitPrice, displayed totals match claims.
    const rowSum = invoice.rows.reduce((sum, row) => sum + cents(row.amount), 0);
    expect(rowSum).toBe(rowSumCents);
    for (const row of invoice.rows) {
      const expected = Math.round(Number(row.qty.replace(/,/g, "")) * Number(row.unitPrice) * 100);
      expect(expected, row.sku).toBe(cents(row.amount));
    }
    const displayed = Object.fromEntries(
      invoice.totalRows.map((total) => [total.label, cents(total.value)]),
    );
    expect(displayed["Subtotal"]).toBe(rowSumCents);
    expect(displayed["Trade discount"]).toBe(discountCents);
    expect(displayed["Taxable base"]).toBe(taxableCents);
    expect(displayed["Tax (8.5%)"]).toBe(taxCents);
    expect(displayed["Total due"]).toBe(totalDueCents);

    expect(rowSumCents - discountCents).toBe(taxableCents);
    expect(Math.round((taxableCents * taxRatePercent) / 100)).toBe(taxCents);
    expect(taxableCents + taxCents).toBe(totalDueCents);
  });

  test("columns: every marker and the title extract in document order", () => {
    expect(columns.markers).toHaveLength(columns.claims.markerCount);

    const missing = [columns.title, ...columns.markers].filter(
      (value) => !columnsText.includes(value),
    );
    expect(missing).toEqual([]);

    let previous = -1;
    for (const marker of columns.markers) {
      const index = columnsText.indexOf(marker);
      expect(index, `${marker} extracted out of order`).toBeGreaterThan(previous);
      previous = index;
    }
  });

  test("fonts: subsetted glyphs extract through ToUnicode in document order", () => {
    expect(fontsText).toContain(fonts.title);

    let previous = -1;
    for (const marker of fonts.markers) {
      const index = fontsText.indexOf(marker.id);
      expect(index, `missing ${marker.id}`).toBeGreaterThan(-1);
      expect(index, `${marker.id} extracted out of order`).toBeGreaterThan(previous);
      previous = index;
      for (const value of marker.expect) {
        expect(fontsText, `${marker.id} lost ${value}`).toContain(value);
      }
    }
  });
});
