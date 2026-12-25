/**
 * Strict, dependency-free TOML v1.0 parser/validator for read-only
 * `herdr-core` `config.toml` discovery. Rejects oversized (>64 KiB) or
 * malformed TOML (including invalid arrays like `x = [,]`, duplicate `[client]`
 * table headers, duplicate keys, malformed inline tables, and invalid escapes)
 * with `{}` so Desktop and Go (`pelletier/go-toml/v2`) select identical
 * fallback sessions.
 */

export const MAX_CONFIG_TOML_BYTES = 64 * 1024;

export interface HerdrCoreConfigToml {
  readonly session?: string;
  readonly socket?: string;
  readonly stateDir?: string;
  readonly runtimeDir?: string;
}

interface TomlTable {
  readonly entries: Map<string, TomlValue>;
  explicit: boolean;
  inline: boolean;
  arrayOfTables: boolean;
}

type TomlValue =
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "scalar" }
  | { readonly kind: "array" }
  | { readonly kind: "table"; readonly table: TomlTable }
  | { readonly kind: "array_of_tables"; readonly tables: TomlTable[] };

function makeTable(
  explicit: boolean,
  inline = false,
  arrayOfTables = false,
): TomlTable {
  return {
    entries: new Map<string, TomlValue>(),
    explicit,
    inline,
    arrayOfTables,
  };
}

class TomlSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TomlSyntaxError";
  }
}

const BARE_KEY_CHAR = /^[A-Za-z0-9_-]$/u;
const HEX_DIGIT = /^[0-9a-fA-F]$/u;
const INTEGER_PATTERN =
  /^(?:[+-]?(?:0|[1-9](?:_?\d)*)|0x[0-9a-fA-F](?:_?[0-9a-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*)$/u;
const FLOAT_PATTERN =
  /^[+-]?(?:(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*(?:[eE][+-]?\d(?:_?\d)*)?|[eE][+-]?\d(?:_?\d)*)|inf|nan)$/u;
const DATETIME_PATTERN =
  /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/u;

class StrictTomlParser {
  readonly #src: string;
  #pos = 0;

  constructor(src: string) {
    this.#src = src;
  }

  parse(): TomlTable {
    const root = makeTable(true);
    let currentTable = root;

    while (true) {
      this.#skipWsAndNewlines();
      if (this.#eof()) break;

      const ch = this.#peek();
      if (ch === "[") {
        currentTable = this.#parseTableHeader(root);
      } else {
        this.#parseKeyValue(currentTable);
      }
      this.#expectLineEnd();
    }

    return root;
  }

  #eof(): boolean {
    return this.#pos >= this.#src.length;
  }

  #peek(offset = 0): string {
    return this.#src[this.#pos + offset] ?? "";
  }

  #skipWs(): void {
    while (!this.#eof()) {
      const ch = this.#peek();
      if (ch === " " || ch === "\t") {
        this.#pos += 1;
      } else {
        break;
      }
    }
  }

  #skipComment(): void {
    if (this.#peek() !== "#") return;
    this.#pos += 1;
    while (!this.#eof()) {
      const ch = this.#peek();
      if (ch === "\n") break;
      const code = ch.charCodeAt(0);
      if (ch === "\r") {
        if (this.#peek(1) === "\n") break;
        throw new TomlSyntaxError("Bare CR in comment");
      }
      if (
        (code >= 0x00 && code <= 0x08) ||
        (code >= 0x0a && code <= 0x1f) ||
        code === 0x7f
      ) {
        throw new TomlSyntaxError("Control character in comment");
      }
      this.#pos += 1;
    }
  }

  #skipWsAndNewlines(): void {
    while (!this.#eof()) {
      const ch = this.#peek();
      if (ch === " " || ch === "\t" || ch === "\n") {
        this.#pos += 1;
      } else if (ch === "\r") {
        if (this.#peek(1) !== "\n") {
          throw new TomlSyntaxError("Bare CR");
        }
        this.#pos += 2;
      } else if (ch === "#") {
        this.#skipComment();
      } else {
        break;
      }
    }
  }

  #expectLineEnd(): void {
    this.#skipWs();
    if (this.#peek() === "#") {
      this.#skipComment();
    }
    if (this.#eof()) return;
    if (this.#peek() === "\n") {
      this.#pos += 1;
      return;
    }
    if (this.#peek() === "\r" && this.#peek(1) === "\n") {
      this.#pos += 2;
      return;
    }
    throw new TomlSyntaxError("Expected newline or EOF");
  }

  #parseTableHeader(root: TomlTable): TomlTable {
    this.#pos += 1; // consume '['
    const isArrayTable = this.#peek() === "[";
    if (isArrayTable) this.#pos += 1;

    this.#skipWs();
    const keys = this.#parseKeyPath();
    this.#skipWs();

    if (isArrayTable) {
      if (this.#peek() !== "]" || this.#peek(1) !== "]") {
        throw new TomlSyntaxError("Expected ']]'");
      }
      this.#pos += 2;
    } else {
      if (this.#peek() !== "]") {
        throw new TomlSyntaxError("Expected ']'");
      }
      this.#pos += 1;
    }

    let cursor = root;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const key = keys[i]!;
      const existing = cursor.entries.get(key);
      if (!existing) {
        const next = makeTable(false);
        cursor.entries.set(key, { kind: "table", table: next });
        cursor = next;
      } else if (existing.kind === "table") {
        if (existing.table.inline) {
          throw new TomlSyntaxError("Cannot extend inline table");
        }
        cursor = existing.table;
      } else if (existing.kind === "array_of_tables") {
        cursor = existing.tables[existing.tables.length - 1]!;
      } else {
        throw new TomlSyntaxError("Key conflict on table path");
      }
    }

    const leaf = keys[keys.length - 1]!;
    const existing = cursor.entries.get(leaf);
    if (isArrayTable) {
      if (!existing) {
        const next = makeTable(true, false, true);
        cursor.entries.set(leaf, { kind: "array_of_tables", tables: [next] });
        return next;
      }
      if (existing.kind === "array_of_tables") {
        const next = makeTable(true, false, true);
        existing.tables.push(next);
        return next;
      }
      throw new TomlSyntaxError(
        "Cannot redefine non-array table as array table",
      );
    }

    if (!existing) {
      const next = makeTable(true);
      cursor.entries.set(leaf, { kind: "table", table: next });
      return next;
    }
    if (existing.kind === "table") {
      if (existing.table.explicit || existing.table.inline) {
        throw new TomlSyntaxError("Duplicate table header");
      }
      existing.table.explicit = true;
      return existing.table;
    }
    throw new TomlSyntaxError("Table redefines existing key");
  }

  #parseKeyValue(table: TomlTable): void {
    const keys = this.#parseKeyPath();
    this.#skipWs();
    if (this.#peek() !== "=") {
      throw new TomlSyntaxError("Expected '='");
    }
    this.#pos += 1;
    this.#skipWs();
    const val = this.#parseValue();

    let cursor = table;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const key = keys[i]!;
      const existing = cursor.entries.get(key);
      if (!existing) {
        // Dotted-key intermediate tables cannot be reopened by [table] later
        // if already explicitly defined, and cannot modify inline tables.
        const next = makeTable(false);
        cursor.entries.set(key, { kind: "table", table: next });
        cursor = next;
      } else if (existing.kind === "table") {
        if (existing.table.inline) {
          throw new TomlSyntaxError("Cannot extend inline table");
        }
        cursor = existing.table;
      } else {
        throw new TomlSyntaxError("Cannot traverse non-table key");
      }
    }
    const leaf = keys[keys.length - 1]!;
    if (cursor.entries.has(leaf)) {
      throw new TomlSyntaxError("Duplicate key");
    }
    cursor.entries.set(leaf, val);
  }

  #parseKeyPath(): string[] {
    const keys: string[] = [];
    while (true) {
      this.#skipWs();
      keys.push(this.#parseSingleKey());
      this.#skipWs();
      if (this.#peek() === ".") {
        this.#pos += 1;
        continue;
      }
      break;
    }
    if (keys.length === 0) {
      throw new TomlSyntaxError("Empty key");
    }
    return keys;
  }

  #parseSingleKey(): string {
    const ch = this.#peek();
    if (ch === '"') return this.#parseBasicString();
    if (ch === "'") return this.#parseLiteralString();
    const start = this.#pos;
    while (!this.#eof() && BARE_KEY_CHAR.test(this.#peek())) {
      this.#pos += 1;
    }
    if (this.#pos === start) {
      throw new TomlSyntaxError("Invalid key");
    }
    return this.#src.slice(start, this.#pos);
  }

  #parseValue(): TomlValue {
    const ch = this.#peek();
    if (!ch) throw new TomlSyntaxError("Unexpected EOF in value");
    if (ch === '"') {
      if (this.#peek(1) === '"' && this.#peek(2) === '"') {
        return { kind: "string", value: this.#parseMultilineBasicString() };
      }
      return { kind: "string", value: this.#parseBasicString() };
    }
    if (ch === "'") {
      if (this.#peek(1) === "'" && this.#peek(2) === "'") {
        return { kind: "string", value: this.#parseMultilineLiteralString() };
      }
      return { kind: "string", value: this.#parseLiteralString() };
    }
    if (ch === "[") {
      this.#parseArray();
      return { kind: "array" };
    }
    if (ch === "{") {
      return { kind: "table", table: this.#parseInlineTable() };
    }
    return this.#parseScalar();
  }

  #parseBasicString(): string {
    if (this.#peek() !== '"') throw new TomlSyntaxError("Expected '\"'");
    this.#pos += 1;
    let out = "";
    while (!this.#eof()) {
      const ch = this.#peek();
      if (ch === '"') {
        this.#pos += 1;
        return out;
      }
      if (ch === "\n" || ch === "\r") {
        throw new TomlSyntaxError("Newline in basic string");
      }
      if (ch === "\\") {
        this.#pos += 1;
        out += this.#parseEscapeSequence();
        continue;
      }
      const code = ch.charCodeAt(0);
      if (
        (code >= 0x00 && code <= 0x08) ||
        (code >= 0x0a && code <= 0x1f) ||
        code === 0x7f
      ) {
        throw new TomlSyntaxError("Control char in basic string");
      }
      out += ch;
      this.#pos += 1;
    }
    throw new TomlSyntaxError("Unterminated basic string");
  }

  #parseMultilineBasicString(): string {
    this.#pos += 3; // consume '"""'
    if (this.#peek() === "\r" && this.#peek(1) === "\n") {
      this.#pos += 2;
    } else if (this.#peek() === "\n") {
      this.#pos += 1;
    }
    let out = "";
    while (!this.#eof()) {
      if (
        this.#peek() === '"' &&
        this.#peek(1) === '"' &&
        this.#peek(2) === '"'
      ) {
        let quotes = 0;
        while (this.#peek(quotes) === '"') quotes += 1;
        if (quotes > 5) throw new TomlSyntaxError("Too many closing quotes");
        out += '"'.repeat(quotes - 3);
        this.#pos += quotes;
        return out;
      }
      const ch = this.#peek();
      if (ch === "\\") {
        this.#pos += 1;
        // Line-ending backslash trims whitespace and newlines.
        let look = this.#pos;
        while (
          look < this.#src.length &&
          (this.#src[look] === " " || this.#src[look] === "\t")
        ) {
          look += 1;
        }
        if (
          this.#src[look] === "\n" ||
          (this.#src[look] === "\r" && this.#src[look + 1] === "\n")
        ) {
          this.#pos = look;
          while (!this.#eof()) {
            const ws = this.#peek();
            if (ws === " " || ws === "\t" || ws === "\n" || ws === "\r") {
              if (ws === "\r" && this.#peek(1) !== "\n") {
                throw new TomlSyntaxError("Bare CR");
              }
              this.#pos += 1;
            } else {
              break;
            }
          }
          continue;
        }
        out += this.#parseEscapeSequence();
        continue;
      }
      if (ch === "\r") {
        if (this.#peek(1) !== "\n") throw new TomlSyntaxError("Bare CR");
        out += "\r\n";
        this.#pos += 2;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (
        (code >= 0x00 && code <= 0x08) ||
        (code >= 0x0b && code <= 0x1f) ||
        code === 0x7f
      ) {
        throw new TomlSyntaxError("Control char in multiline basic string");
      }
      out += ch;
      this.#pos += 1;
    }
    throw new TomlSyntaxError("Unterminated multiline basic string");
  }

  #parseEscapeSequence(): string {
    const ch = this.#peek();
    this.#pos += 1;
    switch (ch) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u":
        return this.#parseUnicodeEscape(4);
      case "U":
        return this.#parseUnicodeEscape(8);
      default:
        throw new TomlSyntaxError(`Invalid escape \\${ch}`);
    }
  }

  #parseUnicodeEscape(digits: number): string {
    let hex = "";
    for (let i = 0; i < digits; i += 1) {
      const ch = this.#peek();
      if (!HEX_DIGIT.test(ch)) {
        throw new TomlSyntaxError("Invalid unicode escape");
      }
      hex += ch;
      this.#pos += 1;
    }
    const codePoint = Number.parseInt(hex, 16);
    if (
      !Number.isFinite(codePoint) ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      throw new TomlSyntaxError("Invalid unicode scalar value");
    }
    return String.fromCodePoint(codePoint);
  }

  #parseLiteralString(): string {
    if (this.#peek() !== "'") throw new TomlSyntaxError('Expected "\'"');
    this.#pos += 1;
    let out = "";
    while (!this.#eof()) {
      const ch = this.#peek();
      if (ch === "'") {
        this.#pos += 1;
        return out;
      }
      if (ch === "\n" || ch === "\r") {
        throw new TomlSyntaxError("Newline in literal string");
      }
      const code = ch.charCodeAt(0);
      if (
        (code >= 0x00 && code <= 0x08) ||
        (code >= 0x0a && code <= 0x1f) ||
        code === 0x7f
      ) {
        throw new TomlSyntaxError("Control char in literal string");
      }
      out += ch;
      this.#pos += 1;
    }
    throw new TomlSyntaxError("Unterminated literal string");
  }

  #parseMultilineLiteralString(): string {
    this.#pos += 3; // consume "'''"
    if (this.#peek() === "\r" && this.#peek(1) === "\n") {
      this.#pos += 2;
    } else if (this.#peek() === "\n") {
      this.#pos += 1;
    }
    let out = "";
    while (!this.#eof()) {
      if (
        this.#peek() === "'" &&
        this.#peek(1) === "'" &&
        this.#peek(2) === "'"
      ) {
        let quotes = 0;
        while (this.#peek(quotes) === "'") quotes += 1;
        if (quotes > 5) throw new TomlSyntaxError("Too many closing quotes");
        out += "'".repeat(quotes - 3);
        this.#pos += quotes;
        return out;
      }
      const ch = this.#peek();
      if (ch === "\r") {
        if (this.#peek(1) !== "\n") throw new TomlSyntaxError("Bare CR");
        out += "\r\n";
        this.#pos += 2;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (
        (code >= 0x00 && code <= 0x08) ||
        (code >= 0x0b && code <= 0x1f) ||
        code === 0x7f
      ) {
        throw new TomlSyntaxError("Control char in multiline literal string");
      }
      out += ch;
      this.#pos += 1;
    }
    throw new TomlSyntaxError("Unterminated multiline literal string");
  }

  #parseArray(): void {
    this.#pos += 1; // consume '['
    this.#skipWsAndNewlines();
    if (this.#peek() === "]") {
      this.#pos += 1;
      return;
    }
    while (true) {
      // Strictly reject leading or double commas such as `[,]` or `[1,,2]`.
      if (this.#peek() === ",") {
        throw new TomlSyntaxError("Unexpected comma in array");
      }
      this.#parseValue();
      this.#skipWsAndNewlines();
      if (this.#peek() === ",") {
        this.#pos += 1;
        this.#skipWsAndNewlines();
        if (this.#peek() === "]") {
          this.#pos += 1;
          return;
        }
        continue;
      }
      if (this.#peek() === "]") {
        this.#pos += 1;
        return;
      }
      throw new TomlSyntaxError("Expected ',' or ']' in array");
    }
  }

  #parseInlineTable(): TomlTable {
    this.#pos += 1; // consume '{'
    const table = makeTable(true, true);
    this.#skipWs();
    if (this.#peek() === "}") {
      this.#pos += 1;
      return table;
    }
    while (true) {
      this.#skipWs();
      if (
        this.#peek() === "}" ||
        this.#peek() === "," ||
        this.#peek() === "\n" ||
        this.#peek() === "\r"
      ) {
        throw new TomlSyntaxError("Invalid inline table syntax");
      }
      this.#parseKeyValue(table);
      this.#skipWs();
      if (this.#peek() === ",") {
        this.#pos += 1;
        this.#skipWs();
        if (this.#peek() === "}") {
          // TOML v1.0 disallows trailing commas in inline tables.
          throw new TomlSyntaxError("Trailing comma in inline table");
        }
        continue;
      }
      if (this.#peek() === "}") {
        this.#pos += 1;
        return table;
      }
      throw new TomlSyntaxError("Expected ',' or '}' in inline table");
    }
  }

  #parseScalar(): TomlValue {
    const start = this.#pos;
    // Allow a single space inside RFC3339 local/offset datetime ("2026-01-01 12:00:00Z").
    while (!this.#eof()) {
      const ch = this.#peek();
      if (
        ch === "," ||
        ch === "]" ||
        ch === "}" ||
        ch === "#" ||
        ch === "\n" ||
        ch === "\r"
      ) {
        break;
      }
      if (ch === " " || ch === "\t") {
        const prefix = this.#src.slice(start, this.#pos);
        if (
          ch === " " &&
          /^\d{4}-\d{2}-\d{2}$/u.test(prefix) &&
          /^\d{2}:\d{2}:\d{2}/u.test(this.#src.slice(this.#pos + 1))
        ) {
          this.#pos += 1;
          continue;
        }
        break;
      }
      this.#pos += 1;
    }
    const token = this.#src.slice(start, this.#pos);
    if (!token) {
      throw new TomlSyntaxError("Empty scalar value");
    }
    if (
      token === "true" ||
      token === "false" ||
      INTEGER_PATTERN.test(token) ||
      FLOAT_PATTERN.test(token) ||
      DATETIME_PATTERN.test(token)
    ) {
      return { kind: "scalar" };
    }
    throw new TomlSyntaxError(`Invalid TOML value: ${token}`);
  }
}

function pickString(
  table: TomlTable | undefined,
  ...keys: readonly string[]
): string | undefined {
  if (!table) return undefined;
  for (const key of keys) {
    const val = table.entries.get(key);
    if (val?.kind === "string") {
      const trimmed = val.value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function getSubTable(root: TomlTable, name: string): TomlTable | undefined {
  const entry = root.entries.get(name);
  if (entry?.kind === "table") return entry.table;
  return undefined;
}

/**
 * Strictly parses herdr-core's `config.toml` read-only for custom session,
 * socket, state_dir, and runtime_dir overrides across top-level, `[server]`,
 * and `[client]`. Rejects oversized (>64 KiB) or malformed TOML cleanly with `{}`.
 */
export function parseHerdrCoreConfigToml(raw: string): HerdrCoreConfigToml {
  if (Buffer.byteLength(raw, "utf8") > MAX_CONFIG_TOML_BYTES) {
    return {};
  }
  let root: TomlTable;
  try {
    root = new StrictTomlParser(raw).parse();
  } catch {
    return {};
  }
  const client = getSubTable(root, "client");
  const server = getSubTable(root, "server");
  const pick = (...keys: readonly string[]): string | undefined =>
    pickString(client, ...keys) ??
    pickString(server, ...keys) ??
    pickString(root, ...keys);

  const session = pick("session");
  const socket = pick("socket", "socket_path");
  const stateDir = pick("state_dir");
  const runtimeDir = pick("runtime_dir");
  return {
    ...(session ? { session } : {}),
    ...(socket ? { socket } : {}),
    ...(stateDir ? { stateDir } : {}),
    ...(runtimeDir ? { runtimeDir } : {}),
  };
}
