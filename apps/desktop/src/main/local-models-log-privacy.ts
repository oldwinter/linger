import { homedir } from "node:os";
import path from "node:path";

// The daemon can be older than Desktop. Keep this last pass local to the
// engine log panel, including both paths through Desktop's service log tail.
const homeRoot = String.raw`(?:file://(?:localhost)?/?)?(?:\\*/(?:(?:System/Volumes/Data/|mnt/[a-z]/)?[Uu][Ss][Ee][Rr][Ss]|(?:(?:var|export)/)?home)\\*/|(?:\\+[?.]\\+)?[a-zA-Z](?::|%3[aA])[\\/]+[Uu][Ss][Ee][Rr][Ss][\\/]+)`;
const atom = String.raw`[^\s\\/"':;,=<>()[\]{}\x60]+`;
const word = String.raw`${atom}(?:'${atom})*`;
// A path value may end at its matching quote. In unquoted prose, prefer an
// explicit delimiter and do not cross arbitrary words to a later slash (tok/s).
const escapedName = String.raw`${word}(?:(?:\\*,)?\\+ +${word}){0,3}`;
const delimitedName = String.raw`${word}(?:,? +(?:${word}|\([a-zA-Z0-9_.-]+\))){1,3}`;
const nameEnd = String.raw`(?: +(?:[\p{Lu}\p{Lo}][\p{L}\p{M}.'-]*|[0-9]{2,}|\([a-zA-Z0-9_.-]+\)))?`;
const slashName = String.raw`${word},? +\p{L}[\p{L}\p{M}.'-]*${nameEnd}`;
const quotedHome = new RegExp(
  String.raw`((?:^|[\s(]|\b(?:path|home|cwd|dir|profile|userprofile|homedir)["']?\s*[:=]\s*)["'\x60])${homeRoot}${delimitedName}(["'\x60])`,
  "giu",
);
const quotedPath = new RegExp(
  String.raw`(["'\x60])${homeRoot}${delimitedName}([\\/])`,
  "gu",
);
const assignedHome = new RegExp(
  String.raw`(^|=)${homeRoot}(?:${word} +(?:\p{Lu}\. +)?\p{Lu}\p{Ll}[\p{L}\p{M}.'-]*(?: +[0-9]{2,})?$|${delimitedName}( +[a-zA-Z_][\w.-]*=))`,
  "gu",
);
const home = new RegExp(
  String.raw`(^|[\s"'=:(\[{,;<>\x60])${homeRoot}(?:${delimitedName}([\\;)\]>]| +[a-zA-Z_][\w.-]*=)|${slashName}([/:])|${escapedName})`,
  "gu",
);

const key = String.raw`(\b[a-z0-9_-]{0,64}email(?:[_-]?address)?\b(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)`;
const part = String.raw`(?:[\p{L}\p{M}\p{N}._+!#$&~-]|%(?!40)|\\{1,8}u0026)+`;
const local = String.raw`${part}(?:'${part})*`;
const at = String.raw`(?:@|%40|\\+(?:u0040|U00000040))`;
const domain = String.raw`(?:[\p{L}\p{M}\p{N}-]+\.)+(?:xn--[a-zA-Z0-9-]+|\p{L}{2,})|\[[0-9a-fA-F:.]+\]`;
const emailField = new RegExp(
  String.raw`${key}${local}${at}(?:\[[0-9a-f:.]+\]|[\p{L}\p{M}\p{N}.-]*)`,
  "giu",
);
const partialEmail = new RegExp(
  String.raw`${key}${local}(?:\\+(?:u[0-9a-f]{0,7})?)?$`,
  "iu",
);
// Consume each candidate once, even when it is not an address. In particular
// do not retry a long local part from every character on the main thread.
const address = new RegExp(
  String.raw`\\(?:u[0-9a-fA-F]{4}|[bfnrt])|${local}(${at}(?:${domain}))?`,
  "gu",
);

// Match the actual host home first, including nonstandard roots and spaces.
// Match whole components so a short home cannot expose a longer sibling's suffix.
const hostHome = (() => {
  const dir = path.normalize(homedir()).replace(/[\\/]+$/, "");
  if (!path.isAbsolute(dir) || path.dirname(dir) === dir) return undefined;
  const forms = new Set([
    dir,
    dir.replaceAll("\\", "/"),
    dir.replaceAll("\\", "\\\\"),
  ]);
  const literal = [...forms]
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return new RegExp(
    "(?:" + literal + ")(?=$|[\\s\\\\/\"':;,)\\]}])",
    process.platform === "win32" ? "gi" : "g",
  );
})();

function redactPaths(value: string) {
  return (hostHome ? value.replace(hostHome, "~") : value)
    .replace(quotedHome, "$1~$2")
    .replace(quotedPath, "$1~$2")
    .replace(assignedHome, "$1~$2")
    .replace(home, "$1~$2$3");
}

export function redactLocalModelLogLine(raw: string): string {
  let line = raw.replace(/(?<![\r\n])[\r\n]+$/, "");
  if (/[\\/]/.test(line)) {
    const request =
      /\b[A-Z]+ \/(?:home|[Uu][Ss][Ee][Rr][Ss])\/\S+ HTTP\/[0-9.]+/.exec(line);
    line = request
      ? redactPaths(line.slice(0, request.index)) +
        request[0] +
        redactPaths(line.slice(request.index + request[0].length))
      : redactPaths(line);
  }
  if (/email/i.test(line)) {
    line = line
      .replace(emailField, "$1[REDACTED]")
      .replace(partialEmail, "$1[REDACTED]");
  }
  if (/@|%40|0040/.test(line)) {
    line = line.replace(address, (token, host: string | undefined) =>
      !host ||
      /^@[vV]?[0-9]+(?:\.[0-9]+)+(?:-[\w-]+)?\.(?:[a-zA-Z]+|tar\.gz)$/.test(
        host,
      )
        ? token
        : "[REDACTED]",
    );
  }
  return line;
}
