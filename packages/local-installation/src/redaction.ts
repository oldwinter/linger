import { stripVTControlCharacters } from "node:util";
export function redact(text: string): string {
  return (
    stripVTControlCharacters(text)
      .replace(
        // Negative lookbehind prevents quadratic re-entry after hyphens/dots in
        // long hyphen-separated runs while still matching CLI flags like --api-key=.
        /((?<![\w.-])-{0,2}(?:[A-Z_][\w.-]*[._-])?(?:api[_-]?key|password|passwd|token|secret(?:[_-]seed)?|credential|authorization|cookie|set-cookie)\b["']?\s*[:=]\s*)(?:(?:Bearer|Basic|Token|ApiKey)\s+(?:"[^"\n]*"|'[^'\n]*'|[^\s"'<>)\]},;]+)|"[^"\n]*"|'[^'\n]*'|[^\s,;})<>]+)/gi,
        "$1[REDACTED]",
      )
      .replace(
        /\bBearer\s+(?!\[REDACTED\])(?:"[^"\n]*"|'[^'\n]*'|[^\s"'<>)\]},;]+)/gi,
        "Bearer [REDACTED]",
      )
      // Redact standalone ApiKey <token> while leaving English prose and already-redacted placeholders alone.
      .replace(
        /(\bApiKey\s+)(?!\[REDACTED\])(?:"[^"\n]*"|'[^'\n]*'|(?!is\b|was\b|are\b|were\b|not\b|missing\b|invalid\b|required\b|empty\b|failed\b|rejected\b|must\b|should\b|cannot\b|for\b|from\b|with\b|to\b|in\b|or\b|and\b|the\b|a\b|an\b|header\b|headers\b|authentication\b|provided\b|length\b|value\b|values\b|format\b|check\b|checks\b|field\b|parameter\b|option\b|setting\b|config\b|configuration\b|validation\b|verification\b|expired\b|mismatch\b|status\b|error\b)[^\s"'<>)\]},;]{6,})/gi,
        "$1[REDACTED]",
      )
      // Redact standalone HTTP Basic base64 credentials (case-sensitive lookahead
      // so lowercase English words like "basic check" or "Basic authentication"
      // and short acronyms like "Basic HTTP" stay untouched).
      .replace(
        /(\b[Bb][Aa][Ss][Ii][Cc]\s+)(?=[A-Za-z0-9+/=]{8,}(?:[\s"'<>)\]},;.:]|$))(?=[A-Za-z0-9+/]{0,256}(?:[0-9+/=]|[a-z][A-Z]|[A-Z]{2}))[A-Za-z0-9+/]+={0,2}/g,
        "$1[REDACTED]",
      )
      // Start once per run of scheme characters and skip its leading non-letters:
      // starting at every letter yields the same result but is quadratic on long
      // runs such as hex digests or base64.
      .replace(
        /(?<![a-z0-9+.-])([0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi,
        "$1[REDACTED]@",
      )
  );
}
/** Caps one line of program output so it cannot fill a status message. */
export function excerptLine(line: string, limit = 240): string {
  return line.length > limit ? `${line.slice(0, limit - 1)}\u2026` : line;
}
export function lineRedactor(write: (value: string) => void) {
  let pending = "",
    discarded = false;
  const emit = (line: string) => write(redact(line) + "\n");
  return {
    write(chunk: string) {
      for (const part of chunk.split(/(?<=\n)/u)) {
        if (!discarded) pending += part;
        if (pending.length > 64 * 1024) {
          pending = "";
          discarded = true;
        }
        if (part.endsWith("\n")) {
          if (discarded) emit("[long log line hidden]");
          else emit(pending.slice(0, -1));
          pending = "";
          discarded = false;
        }
      }
    },
    flush() {
      if (discarded) emit("[long log line hidden]");
      else if (pending) emit(pending);
      pending = "";
      discarded = false;
    },
  };
}
