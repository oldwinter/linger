import Papa from "papaparse";

export const maxBytes = 256 * 1024;

export interface Table {
  headers: string[];
  rows: string[][];
}

export function parseTable(
  source: string,
): Table | "tooLarge" | "invalidTable" | "invalidHeader" | "invalidShape" {
  if (new TextEncoder().encode(source).length > maxBytes) return "tooLarge";
  if (source.includes("\0")) return "invalidTable";
  const text = source.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n");
  const header = text.split("\n", 1)[0] ?? "";
  const parsed = Papa.parse<string[]>(text, {
    delimiter: header.includes("\t") ? "\t" : ",",
    newline: "\n",
    skipEmptyLines: true,
    preview: 102,
  });
  if (parsed.errors.length || parsed.data.length < 2) return "invalidTable";
  const [first, ...rows] = parsed.data;
  const headers = first!.map((value) => value.trim());
  if (headers.length > 24 || rows.length > 100) return "tooLarge";
  if (
    headers.some(
      (value) => !value || value.length > 80 || /[{}\n]/u.test(value),
    ) ||
    new Set(headers).size !== headers.length
  )
    return "invalidHeader";
  if (rows.some((row) => row.length !== headers.length)) return "invalidShape";
  return { headers, rows };
}

export function columnToken(header: string) {
  return "{{" + header + "}}";
}

// Replace once so a cell containing another column token stays literal.
export function renderInputs(
  table: Table,
  template: string,
): string[] | "mapColumn" | "invalidInput" {
  if (template.length > 4000) return "invalidInput";
  const tokens = /\{\{([^{}]+)\}\}/gu;
  const fields = Array.from(template.matchAll(tokens));
  if (
    !fields.length ||
    fields.some((m) => !table.headers.includes(m[1]!)) ||
    /\{\{|\}\}/u.test(template.replace(tokens, ""))
  )
    return "mapColumn";
  const inputs: string[] = [];
  for (const row of table.rows) {
    // Cap expansion before constructing a string from repeated large cells.
    let length = 0;
    const text = template.replace(tokens, (_, name: string) => {
      const value = row[table.headers.indexOf(name)]!;
      length += value.length;
      return length <= 8000 ? value : "";
    });
    if (
      length > 8000 ||
      !text.trim() ||
      text.includes("\0") ||
      Array.from(text).length > 4000
    )
      return "invalidInput";
    inputs.push(text);
  }
  return inputs;
}

function safeCell(value: string) {
  return /^[\s\p{Cc}\p{Cf}]*[=+@\-\uFF1D\uFF0B\uFF20\uFF0D\t\r\n]/u.test(value)
    ? "'" + value
    : value;
}

export function exportTable(
  table: Table,
  results: string[][],
  columns: string[],
) {
  const data = [
    [...table.headers, ...columns],
    ...table.rows.map((row, index) => [...row, ...results[index]!]),
  ];
  return (
    "\uFEFF" +
    Papa.unparse(
      data.map((row) => row.map(safeCell)),
      { quotes: true, newline: "\r\n" },
    )
  );
}
