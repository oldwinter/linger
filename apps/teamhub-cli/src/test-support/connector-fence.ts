import { expect } from "vitest";

export function fenced(app: string, bodyPattern: string): unknown {
  return expect.stringMatching(
    new RegExp(
      `^<untrusted_data nonce="[0-9a-f]{16}" source="connector_${app}">\\n${bodyPattern}\\n<\\/untrusted_data>$`,
      "u",
    ),
  );
}
