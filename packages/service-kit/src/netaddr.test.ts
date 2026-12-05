import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  isDisallowedMetadataOrSpecialIp,
  isPrivateIpAddress,
  isPublicIpAddress,
  validateHostSyntax,
  validatePublicHostSyntax,
} from "./netaddr.js";

interface SharedVectorFile {
  readonly ip_vectors: readonly {
    readonly input: string;
    readonly public: boolean;
    readonly private: boolean;
    readonly disallowed: boolean;
  }[];
  readonly host_vectors: readonly {
    readonly input: string;
    readonly syntax_valid: boolean;
    readonly public_host_valid: boolean;
  }[];
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const vectorPath = path.resolve(
  currentDir,
  "../../secguard-go/netaddr/testdata/vectors.json",
);

describe("@linger/service-kit/netaddr cross-language contract", () => {
  const vectors = JSON.parse(
    readFileSync(vectorPath, "utf8"),
  ) as SharedVectorFile;

  it("matches every Go IP classification vector", () => {
    expect(vectors.ip_vectors.length).toBeGreaterThan(0);
    for (const tc of vectors.ip_vectors) {
      expect(
        isPublicIpAddress(tc.input),
        `isPublicIpAddress(${tc.input})`,
      ).toBe(tc.public);
      expect(
        isPrivateIpAddress(tc.input),
        `isPrivateIpAddress(${tc.input})`,
      ).toBe(tc.private);
      expect(
        isDisallowedMetadataOrSpecialIp(tc.input),
        `isDisallowedMetadataOrSpecialIp(${tc.input})`,
      ).toBe(tc.disallowed);
    }
  });

  it("matches every Go host syntax vector", () => {
    expect(vectors.host_vectors.length).toBeGreaterThan(0);
    for (const tc of vectors.host_vectors) {
      expect(
        validateHostSyntax(tc.input) === undefined,
        `validateHostSyntax(${tc.input})`,
      ).toBe(tc.syntax_valid);
      expect(
        validatePublicHostSyntax(tc.input) === undefined,
        `validatePublicHostSyntax(${tc.input})`,
      ).toBe(tc.public_host_valid);
    }
  });
});
