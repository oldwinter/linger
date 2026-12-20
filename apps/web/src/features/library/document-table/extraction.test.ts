import Papa from "papaparse";
import { describe, expect, it } from "vitest";
import { translate } from "@/i18n/language";
import { tableCsv } from "./export";
import {
  accepts,
  extract,
  type Field,
  ReadError,
  selectedValue,
  validFields,
} from "./extraction";
import { fileProblem } from "./read-document";

const fields: Field[] = [
  { name: "Supplier | Vendor", type: "text" },
  { name: "Total", type: "number" },
  { name: "Date", type: "date" },
];

describe("local field extraction", () => {
  it("keeps page and physical line numbers, distinguishes repeated evidence from conflicting values", () => {
    const { cells } = extract(
      [
        "Vendor: North\r\n**Total:** 123.40",
        "\nSupplier: North\n| Total | 124.40 |\nDate=2025-02-29",
      ],
      fields,
      true,
    );
    expect(cells.map((cell) => cell.state)).toEqual([
      "found",
      "conflict",
      "invalid",
    ]);
    expect(cells[0]?.matches).toHaveLength(2);
    expect(selectedValue(cells[1]!)).toBeUndefined();
    expect(cells[1]?.matches[1]).toEqual({
      source: { page: 2, line: 3, text: "| Total | 124.40 |" },
      value: "124.40",
    });
    expect(selectedValue(cells[2]!)).toBeUndefined();
  });

  it("skips Markdown table headers while preserving headerless rows, real conflicts, and source line numbers", () => {
    const result = extract(
      [
        [
          "Report",
          "| Supplier | Total |",
          "| :--- | ---: |",
          "| Supplier | North |",
          "| Supplier | South |",
          "| Total | 10 |",
          "| Total | 20 |",
        ].join("\n"),
      ],
      [
        { name: "Supplier", type: "text" },
        { name: "Total", type: "number" },
      ],
    );

    expect(result.lines.map((line) => line.line)).toEqual([
      1, 2, 3, 4, 5, 6, 7,
    ]);
    expect(result.cells.map((cell) => cell.state)).toEqual([
      "conflict",
      "conflict",
    ]);
    expect(result.cells[0]?.matches).toEqual([
      {
        value: "North",
        source: { line: 4, text: "| Supplier | North |" },
      },
      {
        value: "South",
        source: { line: 5, text: "| Supplier | South |" },
      },
    ]);
    expect(result.cells[1]?.matches).toEqual([
      { value: "10", source: { line: 6, text: "| Total | 10 |" } },
      { value: "20", source: { line: 7, text: "| Total | 20 |" } },
    ]);
  });

  it("keeps the first row of a headerless Markdown table as real evidence", () => {
    const result = extract(
      [["| Supplier | North |", "| Supplier | South |"].join("\n")],
      [{ name: "Supplier", type: "text" }],
    );

    expect(result.cells[0]?.state).toBe("conflict");
    expect(
      result.cells[0]?.matches.map(({ value, source: { line, text } }) => ({
        value,
        line,
        text,
      })),
    ).toEqual([
      { value: "North", line: 1, text: "| Supplier | North |" },
      { value: "South", line: 2, text: "| Supplier | South |" },
    ]);
  });

  it("matches only literal labels and leaves absent and blank values unresolved", () => {
    const { cells } = extract(
      ["Subtotal: 9\n- **SUPPLIER**: \nQuoted: Date: 2025-11-01\nA.*\uff1a0"],
      [...fields, { name: "A.*", type: "number" }],
    );
    expect(cells.map((cell) => cell.state)).toEqual([
      "missing",
      "missing",
      "missing",
      "found",
    ]);
    expect(selectedValue(cells[3]!)?.value).toBe("0");
    expect(cells[0]?.matches[0]?.source.line).toBe(2);
    expect(validFields([...fields, { name: "vendor", type: "text" }])).toBe(
      false,
    );
    expect(validFields([{ name: " |x", type: "date" }])).toBe(false);
  });

  it("keeps typographic unknowns as evidence without choosing a value", () => {
    const { cells } = extract(
      ["Supplier: ?\nTotal: \u2014\nDate: ___"],
      fields,
    );
    for (const cell of cells) {
      expect(cell.state).toBe("missing");
      expect(cell.matches).toHaveLength(1);
      expect(selectedValue(cell)).toBeUndefined();
    }
  });

  it("validates calendar dates and grouped amounts without floating-point conversion", () => {
    expect(accepts("date", "2024/2/29")).toBe(true);
    expect(accepts("date", "2026\u5e7412\u670819\u65e5")).toBe(true);
    expect(accepts("date", "2026.4.31")).toBe(false);
    expect(accepts("number", "$1,250.00")).toBe(true);
    expect(accepts("number", "1,20.50")).toBe(false);
    expect(accepts("number", "=1+2")).toBe(false);
    const result = extract(["Total\t123456789123456789.99"], fields);
    expect(selectedValue(result.cells[1]!)?.value).toBe(
      "123456789123456789.99",
    );
  });

  it("rejects disguised extensions, empty scans and excessive input", () => {
    expect(fileProblem(new File(["not read"], "contract.txt.exe"))).toBe(
      "unsupported",
    );
    expect(() => extract(["  "], fields)).toThrow("noText");
    expect(() => extract(["x".repeat(8193)], fields)).toThrow(ReadError);
    expect(() => extract(["x\n".repeat(10001)], fields)).toThrow("tooLarge");
  });
});

describe("spreadsheet-safe CSV", () => {
  it.each([
    "=1+2",
    "+10",
    "-3",
    "@cmd",
    "\u200b \t=1",
    "\uff1d1",
    "\u0000=1",
    "\tcmd",
    "\r\nx",
  ])("neutralizes %j as data, including file names", (value) => {
    const result = extract(["Vendor: X"], fields);
    result.cells[0]!.correction = { value, source: result.lines[0]! };
    const parsed = Papa.parse<string[]>(
      tableCsv(translate, fields, [
        { file: new File(["x"], value + ".md"), result },
      ]),
    );
    expect(parsed.data[1]![1]).toBe("'" + value + ".md");
    expect(parsed.data[1]!.slice(3, 6)).toEqual([
      "'" + value,
      "Corrected",
      "Line 1",
    ]);
  });
  it("quotes labels, embedded delimiters and newlines and keeps failed rows and unresolved status", () => {
    const columns: Field[] = [{ name: "@cost", type: "text" }, fields[1]!];
    const result = extract(
      ['@cost: X, "Y"\nTotal: 20\nTotal: 30'],
      columns,
      true,
    );
    const file = new File(["x"], 'quote,\n".txt');
    const csv = tableCsv(translate, columns, [
      { file, result },
      { file, error: "unsupported" },
    ]);
    const { data } = Papa.parse<string[]>(csv, { skipEmptyLines: true });
    expect(data[0]![3]).toBe("'@cost");
    expect(data[1]).toEqual([
      "1",
      file.name,
      "Read",
      'X, "Y"',
      "Matched",
      "Page 1, line 1",
      "",
      "Conflict",
      "Page 1, line 2 / Page 1, line 3",
    ]);
    expect(data[2]).toHaveLength(data[0]!.length);
    expect(data[2]![2]).toBe("Unsupported format");
  });
});
