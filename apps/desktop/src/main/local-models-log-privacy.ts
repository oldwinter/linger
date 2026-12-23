// The daemon can be older than Desktop. Keep this last pass local to the
// engine log panel, including both paths through Desktop's service log tail.
const homeRoot = String.raw`(?:file://(?:localhost)?/?)?(?:\\*/(?:(?:System/Volumes/Data/|mnt/[a-z]/)?Users|(?:var/)?home)\\*/|(?:\\+[?.]\\+)?[a-zA-Z](?::|%3[aA])[\\/]+[Uu][Ss][Ee][Rr][Ss][\\/]+)`;
const atom = String.raw`[^\s\\/"':;,=<>()[\]{}\x60]+`;
const word = String.raw`${atom}(?:'${atom})*`;
// Do not extend a bare home through adjacent prose to a later slash (tok/s).
const name = String.raw`${word}(?:(?:\\*,)?\\+ +${word}|,? +(?:\p{Lu}\p{Ll}[\p{L}\p{M}.-]*|\p{Lo}+|\([A-Z0-9_-]+\))){0,3}`;
const quotedHome = new RegExp(
  String.raw`(["'\x60])${homeRoot}${word}(?: +${word}){1,3}(["'\x60])`,
  "gu",
);
const home = new RegExp(
  String.raw`(^|[\s"'=:(\[{,;<>\x60])${homeRoot}(?:${word} +[\p{Ll}\p{Lo}][\p{L}\p{M}.-]*([\\/]+)|${name})`,
  "gu",
);

const key = String.raw`(\b(?:[a-z0-9_]+[_-]|account)?email\b(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)`;
const part = String.raw`(?:[\p{L}\p{M}\p{N}._+!#$&~-]|%(?!40)|\\{1,8}u0026)+`;
const local = String.raw`${part}(?:'${part})*`;
const at = String.raw`(?:@|%40|\\+(?:u0040|U00000040))`;
const domain = String.raw`(?:[\p{L}\p{M}\p{N}-]+\.)+(?:xn--[a-zA-Z0-9-]+|\p{L}{2,})|\[[0-9a-fA-F:.]+\]`;
const emailField = new RegExp(
  String.raw`${key}${local}${at}(?:\[[0-9a-f:.]+\]|[\p{L}\p{M}\p{N}.-]*)`,
  "giu",
);
const partialEmail = new RegExp(
  String.raw`${key}${local}(?:\\+u[0-9a-f]{0,3})?$`,
  "iu",
);
// Consume each candidate once, even when it is not an address. In particular
// do not retry a long local part from every character on the main thread.
const address = new RegExp(
  String.raw`\\(?:u[0-9a-fA-F]{4}|[bfnrt])|${local}(${at}(?:${domain}))?`,
  "gu",
);

export function redactLocalModelLogLine(raw: string): string {
  // A full Desktop byte window without a newline can start inside an
  // address or a username. There is no safe prefix to recognize in it.
  if (Buffer.byteLength(raw) >= 128 * 1024) return "[REDACTED]";
  let line = raw.replace(/(?<![\r\n])[\r\n]+$/, "");
  if (
    /[\\/]/.test(line) &&
    !/^[A-Z]+ \/(?:home|Users)\/\S+ HTTP\/[0-9.]+(?: [0-9]{3})?$/.test(line)
  ) {
    line = line.replace(quotedHome, "$1~$2").replace(home, "$1~$2");
  }
  if (/email/i.test(line)) {
    line = line
      .replace(emailField, "$1[REDACTED]")
      .replace(partialEmail, "$1[REDACTED]");
  }
  if (/@|%40|0040/.test(line)) {
    line = line.replace(address, (token, host: string | undefined) =>
      !host || /^@[vV]?[0-9]+\.[0-9]/.test(host) ? token : "[REDACTED]",
    );
  }
  return line;
}
