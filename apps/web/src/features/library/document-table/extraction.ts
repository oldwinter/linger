export const fieldTypes = ["text", "number", "date"] as const;
export interface Field {
  name: string;
  type: (typeof fieldTypes)[number];
}
export const maxFields = 12;
export const maxFiles = 24;
export const maxCharacters = 250_000;

export interface SourceLine {
  page?: number;
  line: number;
  text: string;
}
export interface Evidence {
  value: string;
  source: SourceLine;
}
export interface Cell {
  matches: Evidence[];
  state: "found" | "missing" | "conflict" | "invalid";
  correction?: Evidence;
}
export interface Result {
  lines: SourceLine[];
  cells: Cell[];
}

export class ReadError extends Error {
  constructor(
    readonly code: "unsupported" | "tooLarge" | "noText" | "unreadable",
  ) {
    super(code);
  }
}

function labelKey(label: string) {
  return label.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export function fieldLabel(field: Field) {
  return field.name.split("|", 1)[0]!.trim();
}

export function validFields(fields: Field[]) {
  if (!fields.length || fields.length > maxFields) return false;
  const labels = new Set<string>();
  return fields.every(
    (field) =>
      field &&
      typeof field.name === "string" &&
      field.name.length <= 80 &&
      !/[\t\r\n]/u.test(field.name) &&
      fieldTypes.includes(field.type) &&
      field.name.split("|").every((alias) => {
        const key = labelKey(alias);
        if (!key || labels.has(key) || /[:=|]/u.test(key)) return false;
        labels.add(key);
        return true;
      }),
  );
}

export function accepts(type: Field["type"], value: string) {
  const raw = value.trim().normalize("NFKC");
  if (!raw) return false;
  if (type === "text") return true;
  if (type === "number") {
    // Keep currency, grouping and precision in the original string.
    return /^[+-]?\p{Sc}?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/u.test(raw);
  }
  const date = /^(\d{4})([-./])(\d{1,2})\2(\d{1,2})$/u.exec(
    raw.replace(/^(\d{4})\u5e74(\d{1,2})\u6708(\d{1,2})\u65e5$/u, "$1-$2-$3"),
  );
  if (!date) return false;
  const [, year, , month, day] = date;
  const parsed = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day)),
  );
  return (
    parsed.getUTCFullYear() === Number(year) &&
    parsed.getUTCMonth() + 1 === Number(month) &&
    parsed.getUTCDate() === Number(day)
  );
}

export function selectedValue(cell: Cell) {
  return (
    cell.correction ?? (cell.state === "found" ? cell.matches[0] : undefined)
  );
}

function pair(text: string) {
  // Match literal field labels only. Markdown bullets, bold and two-cell rows
  // are structural punctuation, never expressions supplied by a document.
  const body = text.trim().replace(/^(?:[-*+]\s+|#{1,6}\s+|\|\s*)/u, "");
  const separator = /[:\uff1a=\t|]/u.exec(body);
  if (!separator) return;
  const label = body.slice(0, separator.index).trim();
  let value = body.slice(separator.index + 1).trim();
  if (separator[0] === "|") value = value.replace(/\|$/u, "").trim();
  if (label.startsWith("**") && !label.endsWith("**"))
    value = value.replace(/^\*\*/u, "").trim();
  return { key: labelKey(label.replace(/^\*\*|\*\*$/gu, "")), value };
}

function markdownTableCells(text: string): string[] | undefined {
  const trimmed = text.trim();
  if (!trimmed.includes("|")) return undefined;
  const body = trimmed.replace(/^\|/u, "").replace(/\|$/u, "");
  return body.split("|").map((cell) => cell.trim());
}

function isMarkdownTableDelimiter(
  text: string | undefined,
  expectedCellCount?: number,
): boolean {
  const cells = text === undefined ? undefined : markdownTableCells(text);
  return Boolean(
    cells?.length &&
    (expectedCellCount === undefined || cells.length === expectedCellCount) &&
    cells.every((cell) => /^:?-{3,}:?$/u.test(cell)),
  );
}

function isMarkdownTableHeader(text: string, nextLine: string | undefined) {
  const cells = markdownTableCells(text);
  return (
    Boolean(cells?.length) && isMarkdownTableDelimiter(nextLine, cells?.length)
  );
}

export function extract(
  pages: string[],
  fields: Field[],
  paged = false,
): Result {
  const lines: SourceLine[] = [];
  const byLabel = new Map<string, Evidence[]>();
  const candidates = fields.map((field) => {
    const matches: Evidence[] = [];
    for (const alias of field.name.split("|"))
      byLabel.set(labelKey(alias), matches);
    return matches;
  });
  let characters = 0;
  for (const [index, page] of pages.entries()) {
    characters += page.length;
    if (characters > maxCharacters) throw new ReadError("tooLarge");
    const pageLines = page.split(/\r\n?|\n/u);
    for (const [offset, text] of pageLines.entries()) {
      if (!text.trim()) continue;
      if (lines.length >= 10_000 || text.length > 8192)
        throw new ReadError("tooLarge");
      const source = {
        page: paged ? index + 1 : undefined,
        line: offset + 1,
        text,
      };
      lines.push(source);
      const found = isMarkdownTableHeader(text, pageLines[offset + 1])
        ? undefined
        : pair(text);
      if (found) byLabel.get(found.key)?.push({ source, value: found.value });
    }
  }
  if (!lines.length) throw new ReadError("noText");
  const cells = candidates.map((matches, index): Cell => {
    // Blank form fields often contain only a dash, underline or question mark.
    // Preserve the line for review without exporting the placeholder as a fact.
    const nonempty = matches.filter(
      ({ value }) =>
        value && !/^[?\p{Dash_Punctuation}_]+$/u.test(value.normalize("NFKC")),
    );
    const distinct = new Set(nonempty.map((match) => match.value));
    if (distinct.size > 1) return { state: "conflict", matches };
    const first = nonempty[0];
    if (!first) return { state: "missing", matches };
    return {
      state: accepts(fields[index]!.type, first.value) ? "found" : "invalid",
      matches: nonempty,
    };
  });
  return { lines, cells };
}
