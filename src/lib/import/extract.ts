import Papa from "papaparse";
import * as XLSX from "xlsx";
import type { ExtractedFile, FileKind } from "./types";

export function detectKind(fileName: string, bytes: Buffer): FileKind {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  if (ext === "pdf" || bytes.subarray(0, 5).toString() === "%PDF-") return "pdf";
  if (["xlsx", "xls", "xlsm", "ods"].includes(ext)) return "xlsx";
  if (["csv", "tsv", "txt"].includes(ext)) return "csv";
  return "other";
}

function numbered(rows: string[][]): string {
  return rows.map((r, i) => `L${i + 1}: ${r.map((c) => c.trim()).join(" | ")}`).join("\n");
}

/** Reads a statement file into a form both Claude and the validator can use. */
export function extractFile(fileName: string, bytes: Buffer): ExtractedFile {
  const kind = detectKind(fileName, bytes);
  if (kind === "pdf") {
    return { kind, rows: null, numberedText: null, pdfBase64: bytes.toString("base64") };
  }
  if (kind === "xlsx") {
    const wb = XLSX.read(bytes, { type: "buffer", cellDates: false });
    const rows: string[][] = [];
    for (const name of wb.SheetNames) {
      const sheetRows = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[name], {
        header: 1,
        raw: false,
        defval: "",
        blankrows: false,
      });
      if (sheetRows.length === 0) continue;
      if (wb.SheetNames.length > 1) rows.push([`# Sheet: ${name}`]);
      for (const r of sheetRows) rows.push(r.map((c) => String(c ?? "")));
    }
    return { kind, rows, numberedText: numbered(rows), pdfBase64: null };
  }
  if (kind === "csv") {
    const text = bytes.toString("utf8").replace(/^﻿/, "");
    const parsed = Papa.parse<string[]>(text, { skipEmptyLines: "greedy" });
    const rows = parsed.data.map((r) => r.map((c) => String(c ?? "")));
    return { kind, rows, numberedText: numbered(rows), pdfBase64: null };
  }
  throw new Error(`Unsupported file type for ${fileName}. Use CSV, Excel or PDF.`);
}
