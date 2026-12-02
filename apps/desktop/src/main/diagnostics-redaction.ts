import { redact } from "@linger/local-installation/redaction";

// Values of keys that look secret, in JSON ("accessToken": "…") and in
// key=value text, on top of the installer's own redaction.
const SECRET_KEY =
  /("[\w.-]*(?:token|secret|password|passwd|cookie|credential|api[_-]?key|authorization|private[_-]?key)[\w.-]*"\s*:\s*)("(?:[^"\\\n]|\\.)*"|[^\s,}\]]+)/gi;

export function redactDiagnostics(text: string): string {
  return redact(text.replace(SECRET_KEY, '$1"[REDACTED]"'));
}
