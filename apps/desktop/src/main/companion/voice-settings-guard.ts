import type { IncomingMessage } from "node:http";

export const MAX_VOICE_SETTINGS_PATCH_BYTES = 256 * 1024;
const MAX_VOICE_SETTINGS_ARRAY_ITEMS = 2000;

interface VoiceSettingsPatchGuardFailure {
  readonly ok: false;
  readonly status: 400 | 403;
  readonly code: "FORBIDDEN_FIELD" | "INVALID_REQUEST";
  readonly message: string;
  readonly closeConnection?: boolean;
}

export type VoiceSettingsPatchGuardResult =
  | { readonly ok: true; readonly canonicalBody: Buffer }
  | VoiceSettingsPatchGuardFailure;

export function isVoiceSettingsPatchRoute(
  method: string,
  pathname: string,
): boolean {
  if (method.toUpperCase() !== "PATCH") return false;
  const parts = pathname.replace(/^\/+/u, "").split("/");
  return (
    parts.length === 4 &&
    parts[0] === "v0" &&
    parts[1] === "tenants" &&
    parts[2]!.length > 0 &&
    parts[3] === "voice-settings"
  );
}

function fail(
  status: 400 | 403,
  code: "FORBIDDEN_FIELD" | "INVALID_REQUEST",
  message: string,
  closeConnection?: boolean,
): VoiceSettingsPatchGuardFailure {
  return closeConnection
    ? { ok: false, status, code, message, closeConnection: true }
    : { ok: false, status, code, message };
}

class StrictVoicePatchParser {
  readonly #text: string;
  #pos = 0;

  constructor(text: string) {
    this.#text = text;
  }

  get pos(): number {
    return this.#pos;
  }

  get length(): number {
    return this.#text.length;
  }

  peek(): string | undefined {
    return this.#pos < this.#text.length ? this.#text[this.#pos] : undefined;
  }

  advance(): void {
    this.#pos += 1;
  }

  skipWS(): void {
    while (this.#pos < this.#text.length) {
      const ch = this.#text.charCodeAt(this.#pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        this.#pos += 1;
      } else {
        break;
      }
    }
  }

  readString(): { readonly value: string; readonly hadEscape: boolean } | null {
    if (this.peek() !== '"') return null;
    this.#pos += 1;
    let out = "";
    let hadEscape = false;

    while (this.#pos < this.#text.length) {
      const ch = this.#text.charCodeAt(this.#pos);
      if (ch === 34) {
        this.#pos += 1;
        return { value: out, hadEscape };
      }
      if (ch < 0x20) return null;
      if (ch === 92) {
        hadEscape = true;
        this.#pos += 1;
        if (this.#pos >= this.#text.length) return null;
        const esc = this.#text[this.#pos]!;
        this.#pos += 1;
        switch (esc) {
          case '"':
          case "\\":
          case "/":
            out += esc;
            break;
          case "b":
            out += "\b";
            break;
          case "f":
            out += "\f";
            break;
          case "n":
            out += "\n";
            break;
          case "r":
            out += "\r";
            break;
          case "t":
            out += "\t";
            break;
          case "u": {
            const unit = this.#readHex4();
            if (unit === null || unit === 0) return null;
            if (unit >= 0xd800 && unit <= 0xdbff) {
              if (
                this.#pos + 6 > this.#text.length ||
                this.#text[this.#pos] !== "\\" ||
                this.#text[this.#pos + 1] !== "u"
              ) {
                return null;
              }
              this.#pos += 2;
              const low = this.#readHex4();
              if (low === null || low < 0xdc00 || low > 0xdfff) return null;
              out += String.fromCharCode(unit, low);
            } else if (unit >= 0xdc00 && unit <= 0xdfff) {
              return null;
            } else {
              out += String.fromCharCode(unit);
            }
            break;
          }
          default:
            return null;
        }
        continue;
      }
      if (ch >= 0xd800 && ch <= 0xdbff) {
        if (this.#pos + 1 >= this.#text.length) return null;
        const low = this.#text.charCodeAt(this.#pos + 1);
        if (low < 0xdc00 || low > 0xdfff) return null;
        out += this.#text.slice(this.#pos, this.#pos + 2);
        this.#pos += 2;
        continue;
      }
      if (ch >= 0xdc00 && ch <= 0xdfff) return null;
      out += this.#text[this.#pos]!;
      this.#pos += 1;
    }
    return null;
  }

  readStringArray(): string[] | null {
    if (this.peek() !== "[") return null;
    this.#pos += 1;
    this.skipWS();
    if (this.peek() === "]") {
      this.#pos += 1;
      return [];
    }
    const items: string[] = [];
    while (this.#pos < this.#text.length) {
      this.skipWS();
      const str = this.readString();
      if (!str) return null;
      if (items.length >= MAX_VOICE_SETTINGS_ARRAY_ITEMS) return null;
      items.push(str.value);
      this.skipWS();
      const next = this.peek();
      if (next === ",") {
        this.#pos += 1;
        continue;
      }
      if (next === "]") {
        this.#pos += 1;
        return items;
      }
      return null;
    }
    return null;
  }

  #readHex4(): number | null {
    if (this.#pos + 4 > this.#text.length) return null;
    let val = 0;
    for (let i = 0; i < 4; i += 1) {
      const code = this.#text.charCodeAt(this.#pos + i);
      val <<= 4;
      if (code >= 48 && code <= 57) val |= code - 48;
      else if (code >= 97 && code <= 102) val |= code - 87;
      else if (code >= 65 && code <= 70) val |= code - 55;
      else return null;
    }
    this.#pos += 4;
    return val;
  }
}

export function validateAndCanonicalizeVoiceSettingsPatchBuffer(
  raw: Buffer,
): VoiceSettingsPatchGuardResult {
  if (raw.length === 0) {
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update body must be valid UTF-8 JSON.",
    );
  }
  if (raw.length > MAX_VOICE_SETTINGS_PATCH_BYTES) {
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update body exceeds the maximum allowed size.",
    );
  }
  if (
    (raw.length >= 3 &&
      raw[0] === 0xef &&
      raw[1] === 0xbb &&
      raw[2] === 0xbf) ||
    raw.includes(0x00)
  ) {
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update body contains disallowed byte sequences.",
    );
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update body must be valid UTF-8 JSON.",
    );
  }

  const parser = new StrictVoicePatchParser(text);
  parser.skipWS();
  if (parser.peek() !== "{") {
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update body must be a JSON object.",
    );
  }
  parser.advance();
  parser.skipWS();
  if (parser.peek() === "}") {
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update must include at least one allowed field.",
    );
  }

  const seen = new Set<string>();
  const canonical: {
    custom_vocabulary?: string[];
    spoken_languages?: string[];
    summary_output_language?: string;
  } = {};

  while (true) {
    parser.skipWS();
    const keyToken = parser.readString();
    if (!keyToken) {
      return fail(
        400,
        "INVALID_REQUEST",
        "Voice settings update contains malformed JSON.",
      );
    }
    if (keyToken.hadEscape) {
      return fail(
        403,
        "FORBIDDEN_FIELD",
        "Escaped property names are not allowed in mobile voice settings updates.",
      );
    }
    const key = keyToken.value;
    if (
      key !== "custom_vocabulary" &&
      key !== "spoken_languages" &&
      key !== "summary_output_language"
    ) {
      return fail(
        403,
        "FORBIDDEN_FIELD",
        "This voice settings field cannot be modified from mobile.",
      );
    }
    if (seen.has(key)) {
      return fail(
        400,
        "INVALID_REQUEST",
        "Duplicate JSON keys are not allowed in voice settings updates.",
      );
    }
    seen.add(key);

    parser.skipWS();
    if (parser.peek() !== ":") {
      return fail(
        400,
        "INVALID_REQUEST",
        "Voice settings update contains malformed JSON.",
      );
    }
    parser.advance();
    parser.skipWS();

    if (key === "custom_vocabulary") {
      const arr = parser.readStringArray();
      if (!arr) {
        return fail(
          400,
          "INVALID_REQUEST",
          "custom_vocabulary must be an array of strings.",
        );
      }
      canonical.custom_vocabulary = arr;
    } else if (key === "spoken_languages") {
      const arr = parser.readStringArray();
      if (!arr) {
        return fail(
          400,
          "INVALID_REQUEST",
          "spoken_languages must be an array of strings.",
        );
      }
      canonical.spoken_languages = arr;
    } else {
      const val = parser.readString();
      if (
        !val ||
        val.value.trim().length === 0 ||
        val.value.trim().toLowerCase() === "auto"
      ) {
        return fail(
          400,
          "INVALID_REQUEST",
          "summary_output_language must be a valid non-empty language string.",
        );
      }
      canonical.summary_output_language = val.value;
    }

    parser.skipWS();
    const sep = parser.peek();
    if (sep === ",") {
      parser.advance();
      continue;
    }
    if (sep === "}") {
      parser.advance();
      break;
    }
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update contains malformed JSON.",
    );
  }

  parser.skipWS();
  if (parser.pos !== parser.length) {
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update must not contain trailing tokens.",
    );
  }

  return {
    ok: true,
    canonicalBody: Buffer.from(JSON.stringify(canonical), "utf8"),
  };
}

export async function readAndValidateVoiceSettingsPatchBody(
  req: IncomingMessage,
  timeoutMs: number,
): Promise<VoiceSettingsPatchGuardResult> {
  const rawEnc = req.headers["content-encoding"];
  const encList = Array.isArray(rawEnc)
    ? rawEnc
    : rawEnc !== undefined
      ? [rawEnc]
      : [];
  for (const item of encList) {
    for (const part of item.split(",")) {
      const normalized = part.trim().toLowerCase();
      if (normalized !== "" && normalized !== "identity") {
        return fail(
          400,
          "INVALID_REQUEST",
          "Content-Encoding is not supported for mobile voice settings updates.",
        );
      }
    }
  }

  const rawLength = req.headers["content-length"];
  const declaredLength =
    typeof rawLength === "string" ? Number.parseInt(rawLength.trim(), 10) : NaN;
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > MAX_VOICE_SETTINGS_PATCH_BYTES
  ) {
    req.pause();
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update body exceeds the maximum allowed size.",
      true,
    );
  }

  if (req.aborted || req.destroyed) {
    return fail(
      400,
      "INVALID_REQUEST",
      "Voice settings update request was aborted.",
      true,
    );
  }

  const readResult = await new Promise<
    { readonly ok: true; readonly buf: Buffer } | VoiceSettingsPatchGuardFailure
  >((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (
      result:
        | { readonly ok: true; readonly buf: Buffer }
        | VoiceSettingsPatchGuardFailure,
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      const buf =
        typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > MAX_VOICE_SETTINGS_PATCH_BYTES) {
        req.pause();
        finish(
          fail(
            400,
            "INVALID_REQUEST",
            "Voice settings update body exceeds the maximum allowed size.",
            true,
          ),
        );
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish({ ok: true, buf: Buffer.concat(chunks) });
    const onError = () =>
      finish(
        fail(
          400,
          "INVALID_REQUEST",
          "Failed to read voice settings update body.",
          true,
        ),
      );
    const onAborted = () =>
      finish(
        fail(
          400,
          "INVALID_REQUEST",
          "Voice settings update request was aborted.",
          true,
        ),
      );
    const onClose = () => {
      if (!settled) {
        finish(
          fail(
            400,
            "INVALID_REQUEST",
            "Voice settings update connection closed before body completed.",
            true,
          ),
        );
      }
    };

    const timer =
      timeoutMs > 0 && Number.isFinite(timeoutMs)
        ? setTimeout(() => {
            req.pause();
            finish(
              fail(
                400,
                "INVALID_REQUEST",
                "Timed out reading voice settings update body.",
                true,
              ),
            );
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });

  if (!readResult.ok) return readResult;
  return validateAndCanonicalizeVoiceSettingsPatchBuffer(readResult.buf);
}
