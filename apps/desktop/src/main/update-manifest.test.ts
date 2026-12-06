import { generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_FEED_URL,
  ManifestError,
  archivePackageFor,
  compareVersions,
  feedUrls,
  isAllowedUpdateFeedUrl,
  isRestrictedNetworkHost,
  packageFor,
  packageUrl,
  releasePageUrl,
  verifyManifest,
} from "./update-manifest.js";

const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
};

const manifest = {
  schema: 2,
  version: "0.16.1",
  packages: {
    "darwin-arm64": {
      file: "Linger-0.16.1-arm64.tar.gz",
      sha256: "a".repeat(64),
      size: 10,
    },
  },
};

const signed = (value: unknown, privateKey = keys().privateKey) => {
  const bytes = Buffer.from(JSON.stringify(value));
  return { bytes, signature: sign(null, bytes, privateKey).toString("base64") };
};

describe("update manifest", () => {
  it("accepts a manifest signed by the release key", () => {
    const { privateKey, publicPem } = keys();
    const { bytes, signature } = signed(manifest, privateKey);
    const parsed = verifyManifest(bytes, signature, publicPem);
    expect(packageFor(parsed, "darwin", "arm64")?.file).toBe(
      "Linger-0.16.1-arm64.tar.gz",
    );
    expect(packageFor(parsed, "darwin", "x64")).toBeUndefined();
    expect(archivePackageFor(parsed, "win32", "x64")).toBeUndefined();
  });

  it("resolves archivePackageFor independently from packageFor", () => {
    const { privateKey, publicPem } = keys();
    const withArchive = {
      schema: 2,
      version: "0.17.0",
      packages: {
        "win32-x64": {
          file: "Linger-0.17.0-windows-x64-setup.exe",
          sha256: "a".repeat(64),
          size: 100,
        },
        "win32-x64-archive": {
          file: "Linger-0.17.0-windows-x64-portable.zip",
          sha256: "b".repeat(64),
          size: 200,
        },
      },
    };
    const { bytes, signature } = signed(withArchive, privateKey);
    const parsed = verifyManifest(bytes, signature, publicPem);
    expect(packageFor(parsed, "win32", "x64")).toEqual({
      file: "Linger-0.17.0-windows-x64-setup.exe",
      sha256: "a".repeat(64),
      size: 100,
    });
    expect(archivePackageFor(parsed, "win32", "x64")).toEqual({
      file: "Linger-0.17.0-windows-x64-portable.zip",
      sha256: "b".repeat(64),
      size: 200,
    });
    expect(archivePackageFor(parsed, "darwin", "arm64")).toBeUndefined();
  });

  it("rejects tampered bytes and other keys", () => {
    const { privateKey, publicPem } = keys();
    const { bytes, signature } = signed(manifest, privateKey);
    const tampered = Buffer.from(bytes.toString().replace("0.16.1", "9.9.9"));
    expect(() => verifyManifest(tampered, signature, publicPem)).toThrow(
      ManifestError,
    );
    const other = signed(manifest);
    expect(() =>
      verifyManifest(other.bytes, other.signature, publicPem),
    ).toThrow(ManifestError);
  });

  it("rejects the manifest of another schema", () => {
    const { privateKey, publicPem } = keys();
    const { bytes, signature } = signed({ ...manifest, schema: 1 }, privateKey);
    expect(() => verifyManifest(bytes, signature, publicPem)).toThrow(
      "Update manifest is invalid",
    );
  });

  it("rejects package paths outside the release", () => {
    const { privateKey, publicPem } = keys();
    for (const file of [
      "../Linger.tar.gz",
      ".",
      "..",
      "-option.tar.gz",
      ".hidden.tar.gz",
    ]) {
      const bad = structuredClone(manifest);
      bad.packages["darwin-arm64"].file = file;
      const { bytes, signature } = signed(bad, privateKey);
      expect(() => verifyManifest(bytes, signature, publicPem)).toThrow(
        "Update manifest is invalid",
      );
    }
  });

  it("rejects non-canonical Ed25519 signatures and prototype-pollution manifest keys", () => {
    const { privateKey, publicPem } = keys();
    const { bytes, signature } = signed(manifest, privateKey);
    // Trailing non-base64 garbage or internal whitespace must be rejected.
    expect(() => verifyManifest(bytes, `${signature}!@#`, publicPem)).toThrow(
      ManifestError,
    );
    expect(() =>
      verifyManifest(
        bytes,
        `${signature.slice(0, 10)} ${signature.slice(10)}`,
        publicPem,
      ),
    ).toThrow(ManifestError);
    // Wrong decoded length or malformed public key throws ManifestError.
    expect(() =>
      verifyManifest(bytes, Buffer.alloc(32).toString("base64"), publicPem),
    ).toThrow(ManifestError);
    expect(() => verifyManifest(bytes, signature, "not-a-valid-pem")).toThrow(
      ManifestError,
    );

    // Prototype-pollution keys in packages are rejected.
    const protoRaw = Buffer.from(
      JSON.stringify({
        schema: 2,
        version: "0.16.1",
        packages: JSON.parse(
          `{"__proto__":{"file":"Linger.tar.gz","sha256":"${"a".repeat(64)}","size":10}}`,
        ),
      }),
    );
    const protoSig = sign(null, protoRaw, privateKey).toString("base64");
    expect(() => verifyManifest(protoRaw, protoSig, publicPem)).toThrow(
      ManifestError,
    );

    // packageFor / archivePackageFor ignore Object.prototype properties.
    const parsed = verifyManifest(bytes, signature, publicPem);
    expect(packageFor(parsed, "toString", "")).toBeUndefined();
    expect(archivePackageFor(parsed, "constructor", "")).toBeUndefined();
  });

  it("compares arbitrarily large numeric version segments accurately and classifies restricted network hosts", () => {
    expect(
      compareVersions("9007199254740993.0.0", "9007199254740992.0.0"),
    ).toBeGreaterThan(0);
    expect(isRestrictedNetworkHost("127.0.0.1")).toBe(true);
    expect(isRestrictedNetworkHost("localhost")).toBe(true);
    expect(isRestrictedNetworkHost("sub.localhost")).toBe(true);
    expect(isRestrictedNetworkHost("[::1]")).toBe(true);
    expect(isRestrictedNetworkHost("0.0.0.0")).toBe(true);
    expect(isRestrictedNetworkHost("169.254.169.254")).toBe(true);
    expect(isRestrictedNetworkHost("[fe80::1]")).toBe(true);
    expect(isRestrictedNetworkHost("[fd00:ec2::254]")).toBe(true);
    expect(isRestrictedNetworkHost("10.0.0.1")).toBe(true);
    expect(isRestrictedNetworkHost("172.16.0.1")).toBe(true);
    expect(isRestrictedNetworkHost("192.168.1.1")).toBe(true);
    expect(isRestrictedNetworkHost("100.64.0.1")).toBe(true);
    expect(isRestrictedNetworkHost("[::ffff:7f00:1]")).toBe(true);
    expect(isRestrictedNetworkHost("[::ffff:a9fe:a9fe]")).toBe(true);
    expect(isRestrictedNetworkHost("github.com")).toBe(false);
    expect(isRestrictedNetworkHost("1.1.1.1")).toBe(false);
  });

  it("rejects embedded credentials in update feed URLs", () => {
    expect(
      isAllowedUpdateFeedUrl(new URL("https://releases.example.com/linger")),
    ).toBe(true);
    expect(
      isAllowedUpdateFeedUrl(
        new URL("https://user:pass@releases.example.com/linger"),
      ),
    ).toBe(false);
    expect(
      isAllowedUpdateFeedUrl(new URL("http://user@127.0.0.1:8080/linger"), {
        allowLoopback: true,
      }),
    ).toBe(false);
  });

  it("compares versions numerically", () => {
    expect(compareVersions("0.16.10", "0.16.9")).toBeGreaterThan(0);
    expect(compareVersions("0.16.0", "0.16.0")).toBe(0);
    expect(compareVersions("0.15.9", "0.16.0")).toBeLessThan(0);
  });

  it("orders a prerelease before its release", () => {
    expect(compareVersions("0.17.0", "0.17.0-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("0.17.0-rc.1", "0.16.9")).toBeGreaterThan(0);
    expect(compareVersions("0.17.0-rc.10", "0.17.0-rc.9")).toBeGreaterThan(0);
    expect(compareVersions("0.17.0-rc.1", "0.17.0-rc.1.1")).toBeLessThan(0);
    expect(compareVersions("0.17.0-alpha", "0.17.0-beta")).toBeLessThan(0);
    expect(compareVersions("0.17.0-1", "0.17.0-alpha")).toBeLessThan(0);
    expect(compareVersions("0.17.0-rc.1", "0.17.0-rc.1")).toBe(0);
  });

  it("finds the manifest in the latest release and packages in its own", () => {
    expect(feedUrls(DEFAULT_FEED_URL)).toEqual({
      manifest: new URL(
        "https://github.com/oldwinter/linger/releases/latest/download/manifest.json",
      ),
      signature: new URL(
        "https://github.com/oldwinter/linger/releases/latest/download/manifest.json.sig",
      ),
    });
    expect(
      packageUrl(
        "https://releases.example.com/linger/",
        "0.17.0",
        "LingerX-0.17.0-windows-x64-setup.exe",
      ).toString(),
    ).toBe(
      "https://releases.example.com/linger/download/v0.17.0/LingerX-0.17.0-windows-x64-setup.exe",
    );
    expect(releasePageUrl(DEFAULT_FEED_URL, "0.17.0")).toBe(
      "https://github.com/oldwinter/linger/releases/tag/v0.17.0",
    );
  });
});
