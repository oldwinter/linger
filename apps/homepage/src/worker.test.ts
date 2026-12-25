import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_PUBLIC_KEY_SPKI_BASE64,
  computePublicKeyFingerprint,
  encodeBase64,
  formatFlatLatestJson,
  isValidReleaseTag,
  parseReleaseTagFromLocation,
  sha256Hex,
  verifyAndBuildReleaseSnapshot,
} from "./manifest.js";
import {
  PAGE_CSP,
  createHomepageWorker,
  type AssetsFetcher,
} from "./worker.js";

const APP_ROOT = path.resolve(import.meta.dirname, "..");

interface SignedFixture {
  tag: string;
  version: string;
  publicKeySpkiBase64: string;
  manifestBytes: Uint8Array;
  manifestText: string;
  signatureText: string;
  sha256SumsText: string;
}

async function createSignedFixture(
  version: string,
  opts: {
    manifestVersionOverride?: string;
    extraManifestFields?: Record<string, unknown>;
    tamperManifest?: boolean;
    tamperSignature?: boolean;
    tamperSums?: boolean;
  } = {},
): Promise<SignedFixture> {
  const keyPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const spki = new Uint8Array(
    await crypto.subtle.exportKey("spki", keyPair.publicKey),
  );
  const publicKeySpkiBase64 = encodeBase64(spki);

  const manifestVersion = opts.manifestVersionOverride ?? version;
  const macSha = "a".repeat(64);
  const linuxSha = "b".repeat(64);
  const winSetupSha = "c".repeat(64);
  const winPortableSha = "d".repeat(64);
  const dmgSha = "e".repeat(64);
  const apkSha = "f".repeat(64);

  const manifestObj: Record<string, unknown> = {
    schema: 2,
    version: manifestVersion,
    packages: {
      "darwin-arm64": {
        file: `LingerX-${manifestVersion}-macos-arm64.app.tar.gz`,
        sha256: macSha,
        size: 367682534,
      },
      "linux-x64": {
        file: `LingerX-${manifestVersion}-linux-x64.tar.gz`,
        sha256: linuxSha,
        size: 320662633,
      },
      "win32-x64": {
        file: `LingerX-${manifestVersion}-windows-x64-setup.exe`,
        sha256: winSetupSha,
        size: 437971464,
      },
      "win32-x64-archive": {
        file: `LingerX-${manifestVersion}-windows-x64-portable.zip`,
        sha256: winPortableSha,
        size: 550683265,
      },
    },
    ...opts.extraManifestFields,
  };

  let manifestText = `${JSON.stringify(manifestObj, null, 2)}\n`;
  const signedBytes = new TextEncoder().encode(manifestText);
  const rawSig = new Uint8Array(
    await crypto.subtle.sign("Ed25519", keyPair.privateKey, signedBytes),
  );
  let signatureText = `${encodeBase64(rawSig)}\n`;

  if (opts.tamperManifest) {
    manifestText = manifestText.replace("367682534", "367682535");
  }
  if (opts.tamperSignature) {
    const mutated = new Uint8Array(rawSig);
    mutated[0] = mutated[0]! ^ 0xff;
    signatureText = `${encodeBase64(mutated)}\n`;
  }

  const manifestBytes = new TextEncoder().encode(manifestText);
  const manifestDigest = await sha256Hex(manifestBytes);
  const sumsLines = [
    `${apkSha}  LingerX-${manifestVersion}-android-arm64.apk`,
    `${linuxSha}  LingerX-${manifestVersion}-linux-x64.tar.gz`,
    `${opts.tamperSums ? "0".repeat(64) : macSha}  LingerX-${manifestVersion}-macos-arm64.app.tar.gz`,
    `${dmgSha}  LingerX-${manifestVersion}-macos-arm64.dmg`,
    `${winPortableSha}  LingerX-${manifestVersion}-windows-x64-portable.zip`,
    `${winSetupSha}  LingerX-${manifestVersion}-windows-x64-setup.exe`,
    `${manifestDigest}  manifest.json`,
  ];

  return {
    tag: `v${version}`,
    version,
    publicKeySpkiBase64,
    manifestBytes,
    manifestText,
    signatureText,
    sha256SumsText: `${sumsLines.join("\n")}\n`,
  };
}

function createMockFetch(
  fixturesByTag: Record<string, SignedFixture>,
  latestTag: string,
) {
  let calls = 0;
  const fetchImpl: typeof fetch = async (input) => {
    calls += 1;
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (url === "https://github.com/oldwinter/linger/releases/latest") {
      return new Response(null, {
        status: 302,
        headers: {
          Location: `https://github.com/oldwinter/linger/releases/tag/${latestTag}`,
        },
      });
    }

    for (const [tag, fixture] of Object.entries(fixturesByTag)) {
      const base = `https://github.com/oldwinter/linger/releases/download/${tag}/`;
      if (url === `${base}manifest.json`) {
        return new Response(fixture.manifestText, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === `${base}manifest.json.sig`) {
        return new Response(fixture.signatureText, {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        });
      }
      if (url === `${base}SHA256SUMS.txt`) {
        return new Response(fixture.sha256SumsText, {
          status: 200,
          headers: { "Content-Type": "text/plain" },
        });
      }
    }

    return new Response("Not Found", { status: 404 });
  };
  return { fetchImpl, getCalls: () => calls };
}

function createMockAssets(): AssetsFetcher {
  return {
    async fetch(input) {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(
          "<!doctype html><html><body>LingerX</body></html>",
          {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          },
        );
      }
      if (url.pathname === "/styles.css") {
        return new Response("body { margin: 0; }", {
          status: 200,
          headers: { "Content-Type": "text/css; charset=utf-8" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };
}

describe("manifest verification & flat latest.json", () => {
  it("verifies a real Ed25519-signed v0.13.0 production release fixture with built-in public key", async () => {
    const prodManifest = `{
  "schema": 2,
  "version": "0.13.0",
  "packages": {
    "darwin-arm64": {
      "file": "LingerX-0.13.0-macos-arm64.app.tar.gz",
      "sha256": "dfc17832726863dbb7a94f5c5a0a74a92243e5653b150bd805f849a83584b653",
      "size": 367682534
    },
    "linux-x64": {
      "file": "LingerX-0.13.0-linux-x64.tar.gz",
      "sha256": "f8643f8cc59e3e2b48a12eb9b8e4958366a2179fbeb8ca8f958dae6598f2e835",
      "size": 320662633
    },
    "win32-x64": {
      "file": "LingerX-0.13.0-windows-x64-setup.exe",
      "sha256": "9251589c69b755b44f7279b5957176c8b16dc886ef15a06d7142cf9cf0747f48",
      "size": 437971464
    },
    "win32-x64-archive": {
      "file": "LingerX-0.13.0-windows-x64-portable.zip",
      "sha256": "e90f3bb39a89f7376131d31bae802b0a9c575eecb262cdaf75cd7dc4c03c0e8e",
      "size": 550683265
    }
  }
}\n`;
    const prodSig =
      "g/tBCwk9lBn544zmvonv6SU0CGf50NpF34vyCnGylDOoj++L86ysqbJqy6a46/CvHwcfbL1/9GqRLYk6F1XbBw==\n";
    const prodSums = [
      "70ebdf94da4ba3622d03e41af97d7ef6868a08885f837f46b28825f4096ed1e4  LingerX-0.13.0-android-arm64.apk",
      "f8643f8cc59e3e2b48a12eb9b8e4958366a2179fbeb8ca8f958dae6598f2e835  LingerX-0.13.0-linux-x64.tar.gz",
      "dfc17832726863dbb7a94f5c5a0a74a92243e5653b150bd805f849a83584b653  LingerX-0.13.0-macos-arm64.app.tar.gz",
      "4f8b1918e347e77fc903f5f1801327ef335d9b0f624e0c17e6ff1ec6595762ce  LingerX-0.13.0-macos-arm64.dmg",
      "e90f3bb39a89f7376131d31bae802b0a9c575eecb262cdaf75cd7dc4c03c0e8e  LingerX-0.13.0-windows-x64-portable.zip",
      "9251589c69b755b44f7279b5957176c8b16dc886ef15a06d7142cf9cf0747f48  LingerX-0.13.0-windows-x64-setup.exe",
      "a407fcf31c5849be39575b3055fa6e41dd2a3e5e4f3e480dc70ca3bef9206c48  manifest.json",
    ].join("\n");

    const snapshot = await verifyAndBuildReleaseSnapshot({
      tag: "v0.13.0",
      manifestBytes: new TextEncoder().encode(prodManifest),
      signatureText: prodSig,
      sha256SumsText: prodSums,
      publicKeyInput: DEFAULT_PUBLIC_KEY_SPKI_BASE64,
    });

    expect(snapshot.version).toBe("0.13.0");
    expect(snapshot.publicKeySha256).toBe(await computePublicKeyFingerprint());
    expect(snapshot.latest.macos_aarch64_sha256).toBe(
      "dfc17832726863dbb7a94f5c5a0a74a92243e5653b150bd805f849a83584b653",
    );
    expect(snapshot.latest.direct_macos_dmg_sha256).toBe(
      "4f8b1918e347e77fc903f5f1801327ef335d9b0f624e0c17e6ff1ec6595762ce",
    );
    expect(snapshot.latest.direct_android_apk_sha256).toBe(
      "70ebdf94da4ba3622d03e41af97d7ef6868a08885f837f46b28825f4096ed1e4",
    );
    expect(snapshot.latest.direct_windows_setup_size).toBe(437971464);

    // Confirm single-byte tampering of the real v0.13.0 manifest fails closed.
    const tamperedBytes = new TextEncoder().encode(prodManifest);
    tamperedBytes[tamperedBytes.length - 4] =
      tamperedBytes[tamperedBytes.length - 4]! ^ 0x01;
    await expect(
      verifyAndBuildReleaseSnapshot({
        tag: "v0.13.0",
        manifestBytes: tamperedBytes,
        signatureText: prodSig,
        sha256SumsText: prodSums,
        publicKeyInput: DEFAULT_PUBLIC_KEY_SPKI_BASE64,
      }),
    ).rejects.toThrow(/signature/i);
  });

  it("formats /latest.json as a strictly single-level flat object parsed by pure POSIX sh sed/tr without jq", async () => {
    const fixture = await createSignedFixture("0.14.0");
    const snapshot = await verifyAndBuildReleaseSnapshot({
      tag: fixture.tag,
      manifestBytes: fixture.manifestBytes,
      signatureText: fixture.signatureText,
      sha256SumsText: fixture.sha256SumsText,
      publicKeyInput: fixture.publicKeySpkiBase64,
    });

    const jsonText = formatFlatLatestJson(snapshot.latest);
    const parsedPayload = JSON.parse(jsonText) as Record<string, unknown>;
    expect(
      parsedPayload !== null &&
        typeof parsedPayload === "object" &&
        !Array.isArray(parsedPayload),
    ).toBe(true);
    expect(
      Object.values(parsedPayload).every(
        (v) => v === null || typeof v !== "object",
      ),
    ).toBe(true);

    const compactJson = `${JSON.stringify(parsedPayload)}\n`;
    const posixScript = `
      json_get_string() {
        printf '%s\\n' "$1" | sed -n 's/.*[{,][[:space:]]*"'"$2"'"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p'
      }
      json_get_number() {
        printf '%s\\n' "$1" | sed -n 's/.*[{,][[:space:]]*"'"$2"'"[[:space:]]*:[[:space:]]*\\([0-9][0-9]*\\)[[:space:]]*[,}].*/\\1/p'
      }
      flat="$(tr -d '\\r\\n')"
      ver="$(json_get_string "$flat" "version")"
      for t in macos_aarch64 linux_x86_64 windows_x86_64; do
        u="$(json_get_string "$flat" "\${t}_url")"
        s="$(json_get_string "$flat" "\${t}_sha256")"
        sz="$(json_get_number "$flat" "\${t}_size")"
        printf '%s|%s|%s|%s|%s\\n' "$ver" "$t" "$u" "$s" "$sz"
      done
    `;

    // Verify both multi-line formatted and single-line compact flat JSON.
    for (const candidate of [jsonText, compactJson]) {
      const parsedOut = execFileSync("sh", ["-eu", "-c", posixScript], {
        input: candidate,
        encoding: "utf8",
      });
      const lines = parsedOut.trim().split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[0]).toBe(
        `0.14.0|macos_aarch64|https://github.com/oldwinter/linger/releases/download/v0.14.0/LingerX-0.14.0-macos-arm64.app.tar.gz|${"a".repeat(64)}|367682534`,
      );
      expect(lines[1]).toBe(
        `0.14.0|linux_x86_64|https://github.com/oldwinter/linger/releases/download/v0.14.0/LingerX-0.14.0-linux-x64.tar.gz|${"b".repeat(64)}|320662633`,
      );
      expect(lines[2]).toBe(
        `0.14.0|windows_x86_64|https://github.com/oldwinter/linger/releases/download/v0.14.0/LingerX-0.14.0-windows-x64-portable.zip|${"d".repeat(64)}|550683265`,
      );
    }
  });

  it("validates release tags and GitHub redirect Location headers strictly", () => {
    expect(isValidReleaseTag("v0.13.0")).toBe(true);
    expect(isValidReleaseTag("v1.2.3-rc.1")).toBe(true);
    expect(isValidReleaseTag("0.13.0")).toBe(false);
    expect(isValidReleaseTag("v0.13.0/../../etc")).toBe(false);
    expect(isValidReleaseTag("v0.13.0..1")).toBe(false);
    expect(isValidReleaseTag("../v0.13.0")).toBe(false);

    expect(
      parseReleaseTagFromLocation(
        "https://github.com/oldwinter/linger/releases/tag/v0.13.0",
      ),
    ).toBe("v0.13.0");
    expect(() =>
      parseReleaseTagFromLocation(
        "https://evil.example.com/oldwinter/linger/releases/tag/v0.13.0",
      ),
    ).toThrow(/did not match/);
    expect(() => parseReleaseTagFromLocation(null)).toThrow(/Location/);
  });
});

describe("Cloudflare Worker routes, Ed25519 fail-closed, caching & security", () => {
  it("serves static pages on / and /download with strict security headers and CSP", async () => {
    const worker = createHomepageWorker({ edgeCache: null });
    const assets = createMockAssets();

    for (const pathname of ["/", "/download"]) {
      const res = await worker.fetch(
        new Request(`https://lingerx.oldwinter.top${pathname}`),
        { ASSETS: assets },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Security-Policy")).toBe(PAGE_CSP);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(res.headers.get("X-Frame-Options")).toBe("DENY");
      expect(await res.text()).toContain("LingerX");
    }
  });

  it("serves install.sh and install.ps1 on primary and /app aliases with 300s cache", async () => {
    const worker = createHomepageWorker({ edgeCache: null });
    const diskSh = readFileSync(
      path.join(APP_ROOT, "scripts/install.sh"),
      "utf8",
    );
    const diskPs1 = readFileSync(
      path.join(APP_ROOT, "scripts/install.ps1"),
      "utf8",
    );

    for (const pathname of ["/install.sh", "/app/install.sh"]) {
      const res = await worker.fetch(
        new Request(`https://lingerx.oldwinter.top${pathname}`),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
      const body = await res.text();
      expect(body).toBe(diskSh);
      expect(body).toContain("https://lingerx.oldwinter.top");
    }

    for (const pathname of ["/install.ps1", "/app/install.ps1"]) {
      const res = await worker.fetch(
        new Request(`https://lingerx.oldwinter.top${pathname}`),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
      expect(await res.text()).toBe(diskPs1);
    }
  });

  it("serves verified /latest.json, /app/latest.json, /manifest.json, .sig, and SHA256SUMS.txt and caches for 5 minutes", async () => {
    const fixture = await createSignedFixture("0.14.2");
    const mock = createMockFetch({ [fixture.tag]: fixture }, fixture.tag);
    let clockMs = 1_700_000_000_000;

    const worker = createHomepageWorker({
      publicKeyInput: fixture.publicKeySpkiBase64,
      fetchImpl: mock.fetchImpl,
      now: () => clockMs,
      edgeCache: null,
    });

    const first = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("X-LingerX-Verified")).toBe("ed25519");
    expect(first.headers.get("X-LingerX-Cache")).toBe("miss");
    const firstCalls = mock.getCalls();
    expect(firstCalls).toBe(4); // 1 redirect + 3 metadata files

    const json = (await first.json()) as Record<string, unknown>;
    expect(
      json !== null && typeof json === "object" && !Array.isArray(json),
    ).toBe(true);
    expect(
      Object.values(json).every((v) => v === null || typeof v !== "object"),
    ).toBe(true);
    expect(json.version).toBe("0.14.2");
    expect(json.tag).toBe("v0.14.2");
    expect(json.windows_x86_64_url).toContain(
      "LingerX-0.14.2-windows-x64-portable.zip",
    );
    expect(json.direct_macos_dmg_url).toContain(
      "LingerX-0.14.2-macos-arm64.dmg",
    );
    expect(json.direct_windows_setup_size).toBe(437971464);

    // Subsequent calls within 5-minute TTL must serve from cache with zero upstream calls.
    clockMs += 120_000;
    const aliasRes = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/app/latest.json"),
    );
    expect(aliasRes.status).toBe(200);
    expect(aliasRes.headers.get("X-LingerX-Cache")).toBe("hit");
    const aliasJson = (await aliasRes.json()) as Record<string, unknown>;
    expect(
      Object.values(aliasJson).every(
        (v) => v === null || typeof v !== "object",
      ),
    ).toBe(true);

    const manifestRes = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/manifest.json"),
    );
    expect(manifestRes.status).toBe(200);
    expect(await manifestRes.text()).toBe(fixture.manifestText);

    const sigRes = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/manifest.json.sig"),
    );
    expect(sigRes.status).toBe(200);
    expect((await sigRes.text()).trim()).toBe(fixture.signatureText.trim());

    const sumsRes = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/SHA256SUMS.txt"),
    );
    expect(sumsRes.status).toBe(200);
    expect(await sumsRes.text()).toBe(fixture.sha256SumsText);

    expect(mock.getCalls()).toBe(firstCalls);
  });

  it("fails closed (503) when manifest bytes are tampered, signature is invalid, or SHA256SUMS disagrees", async () => {
    const cases = [
      { name: "tampered manifest", opts: { tamperManifest: true } },
      { name: "bad signature", opts: { tamperSignature: true } },
      { name: "SHA256SUMS mismatch", opts: { tamperSums: true } },
      {
        name: "tag/version mismatch",
        opts: { manifestVersionOverride: "0.13.9" },
      },
    ];

    for (const tc of cases) {
      const fixture = await createSignedFixture("0.14.0", tc.opts);
      const mock = createMockFetch({ [fixture.tag]: fixture }, fixture.tag);
      const worker = createHomepageWorker({
        publicKeyInput: fixture.publicKeySpkiBase64,
        fetchImpl: mock.fetchImpl,
        edgeCache: null,
      });

      const res = await worker.fetch(
        new Request("https://lingerx.oldwinter.top/latest.json"),
      );
      expect(res.status, tc.name).toBe(503);
      expect(res.headers.get("Cache-Control"), tc.name).toBe("no-store");
      const errJson = (await res.json()) as { error: string };
      expect(errJson.error, tc.name).toBeTruthy();

      // Must also block raw /manifest.json passthrough when verification fails.
      const manifestRes = await worker.fetch(
        new Request("https://lingerx.oldwinter.top/manifest.json"),
      );
      expect(manifestRes.status, `${tc.name} manifest`).toBe(503);
    }
  });

  it("falls back ONLY to last previously verified snapshot when a refresh is tampered", async () => {
    const goodFixture = await createSignedFixture("0.14.0");
    let currentManifest = goodFixture.manifestText;
    let clockMs = 1_700_000_000_000;

    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.endsWith("/releases/latest")) {
        return new Response(null, {
          status: 302,
          headers: {
            Location:
              "https://github.com/oldwinter/linger/releases/tag/v0.14.0",
          },
        });
      }
      if (url.endsWith("/manifest.json")) {
        return new Response(currentManifest, { status: 200 });
      }
      if (url.endsWith("/manifest.json.sig")) {
        return new Response(goodFixture.signatureText, { status: 200 });
      }
      if (url.endsWith("/SHA256SUMS.txt")) {
        return new Response(goodFixture.sha256SumsText, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const worker = createHomepageWorker({
      publicKeyInput: goodFixture.publicKeySpkiBase64,
      fetchImpl,
      now: () => clockMs,
      edgeCache: null,
    });

    // Warm cache with valid Ed25519-verified manifest.
    const warmRes = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(warmRes.status).toBe(200);
    expect(warmRes.headers.get("X-LingerX-Cache")).toBe("miss");

    // Expire TTL and tamper upstream manifest.json.
    clockMs += 305_000;
    currentManifest = goodFixture.manifestText.replace(
      "367682534",
      "999999999",
    );

    const fallbackRes = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("X-LingerX-Cache")).toBe("stale-verified");
    const fallbackBody = (await fallbackRes.json()) as {
      macos_aarch64_size: number;
    };
    // Must serve the previously verified size, NEVER the tampered 999999999.
    expect(fallbackBody.macos_aarch64_size).toBe(367682534);
  });

  it("redirects /download/<target> with 302 and blocks version path-injection with 400", async () => {
    const v14 = await createSignedFixture("0.14.0");
    const v13 = await createSignedFixture("0.13.0");
    // Use same keypair by re-signing v13 with v14's key or test separately.
    const mock = createMockFetch({ [v14.tag]: v14 }, v14.tag);
    const worker = createHomepageWorker({
      publicKeyInput: v14.publicKeySpkiBase64,
      fetchImpl: mock.fetchImpl,
      edgeCache: null,
    });

    const targets = [
      "macos-arm64.dmg",
      "macos-arm64.app.tar.gz",
      "linux-x64.tar.gz",
      "windows-x64-setup.exe",
      "windows-x64-portable.zip",
      "android-arm64.apk",
    ];
    for (const target of targets) {
      const res = await worker.fetch(
        new Request(`https://lingerx.oldwinter.top/download/${target}`),
      );
      expect(res.status, target).toBe(302);
      expect(res.headers.get("Location"), target).toBe(
        `https://github.com/oldwinter/linger/releases/download/v0.14.0/LingerX-0.14.0-${target}`,
      );
    }

    // Unknown target -> 404.
    const unknownRes = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/download/freebsd.tar.gz"),
    );
    expect(unknownRes.status).toBe(404);

    // Path injection / malformed version query params -> 400 before upstream fetch.
    const callsBeforeInjection = mock.getCalls();
    for (const badVersion of [
      "../etc/passwd",
      "v0.14.0/../../evil",
      "0.14.0",
      "v0.14",
      "v0.14.0?foo=bar",
      "v0.14.0%2F..%2Fevil",
      "v0.14.0..1",
    ]) {
      const res = await worker.fetch(
        new Request(
          `https://lingerx.oldwinter.top/download/macos-arm64.dmg?version=${encodeURIComponent(badVersion)}`,
        ),
      );
      expect(res.status, badVersion).toBe(400);
    }
    expect(mock.getCalls()).toBe(callsBeforeInjection);

    // Pinned valid version with bad signature must return 503 (never fall back to latest).
    const workerPinned = createHomepageWorker({
      publicKeyInput: v14.publicKeySpkiBase64,
      fetchImpl: createMockFetch({ [v14.tag]: v14, [v13.tag]: v13 }, v14.tag)
        .fetchImpl,
      edgeCache: null,
    });
    const pinnedMismatchKey = await workerPinned.fetch(
      new Request(
        "https://lingerx.oldwinter.top/download/macos-arm64.dmg?version=v0.13.0",
      ),
    );
    expect(pinnedMismatchKey.status).toBe(503);

    // Disallowed HTTP method -> 405.
    const postRes = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json", {
        method: "POST",
      }),
    );
    expect(postRes.status).toBe(405);

    // HEAD requests return headers with empty body.
    const headLatest = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json", {
        method: "HEAD",
      }),
    );
    expect(headLatest.status).toBe(200);
    expect(headLatest.headers.get("X-LingerX-Verified")).toBe("ed25519");
    expect(await headLatest.text()).toBe("");

    const headDownload = await worker.fetch(
      new Request("https://lingerx.oldwinter.top/download/macos-arm64.dmg", {
        method: "HEAD",
      }),
    );
    expect(headDownload.status).toBe(302);
    expect(headDownload.headers.get("Location")).toBe(
      "https://github.com/oldwinter/linger/releases/download/v0.14.0/LingerX-0.14.0-macos-arm64.dmg",
    );
    expect(await headDownload.text()).toBe("");
  });

  it("re-verifies Cloudflare Edge Cache entries via Ed25519 and rejects poisoned cache payloads", async () => {
    const fixture = await createSignedFixture("0.14.5");
    const store = new Map<string, Response>();
    const fakeEdgeCache = {
      async match(req: RequestInfo | URL) {
        const key =
          typeof req === "string"
            ? req
            : req instanceof URL
              ? req.toString()
              : req.url;
        const found = store.get(key);
        return found ? found.clone() : undefined;
      },
      async put(req: RequestInfo | URL, res: Response) {
        const key =
          typeof req === "string"
            ? req
            : req instanceof URL
              ? req.toString()
              : req.url;
        store.set(key, res.clone());
      },
    } as unknown as Cache;

    const mock = createMockFetch({ [fixture.tag]: fixture }, fixture.tag);
    const clockMs = 1_700_000_000_000;

    // Isolate A populates the Edge Cache.
    const workerA = createHomepageWorker({
      publicKeyInput: fixture.publicKeySpkiBase64,
      fetchImpl: mock.fetchImpl,
      now: () => clockMs,
      edgeCache: fakeEdgeCache,
    });
    const resA = await workerA.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(resA.status).toBe(200);
    expect(resA.headers.get("X-LingerX-Cache")).toBe("miss");
    const callsAfterA = mock.getCalls();

    // Cold Isolate B hits Edge Cache without calling upstream.
    const workerB = createHomepageWorker({
      publicKeyInput: fixture.publicKeySpkiBase64,
      fetchImpl: mock.fetchImpl,
      now: () => clockMs + 30_000,
      edgeCache: fakeEdgeCache,
    });
    const resB = await workerB.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(resB.status).toBe(200);
    expect(resB.headers.get("X-LingerX-Cache")).toBe("hit");
    expect(mock.getCalls()).toBe(callsAfterA);

    // Poison every Edge Cache entry; a cold isolate with broken upstream must fail closed (503).
    for (const [key, res] of store.entries()) {
      const text = await res.clone().text();
      store.set(
        key,
        new Response(text.replace("367682534", "777777777"), {
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    const failingFetch: typeof fetch = async () =>
      new Response("upstream down", { status: 502 });
    const workerC = createHomepageWorker({
      publicKeyInput: fixture.publicKeySpkiBase64,
      fetchImpl: failingFetch,
      now: () => clockMs + 60_000,
      edgeCache: fakeEdgeCache,
    });
    const resC = await workerC.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(resC.status).toBe(503);
  });

  it("enforces all PowerShell installer structural & safety invariants in install.ps1", () => {
    const ps1 = readFileSync(
      path.join(APP_ROOT, "scripts/install.ps1"),
      "utf8",
    );
    expect(ps1).toContain("& {");
    expect(ps1).toContain("$ErrorActionPreference = 'Stop'");
    expect(ps1).toContain("throw ");
    expect(ps1).toContain("PROCESSOR_ARCHITEW6432");
    expect(ps1).toContain("curl.exe");
    expect(ps1).toContain("System32\\tar.exe");
    expect(ps1).toContain("Expand-Archive");
    expect(ps1).toContain("System.Security.Cryptography.SHA256");
    expect(ps1).toContain("DoNotExpandEnvironmentNames");
    expect(ps1).toContain("SendMessageTimeoutW");
    expect(ps1).toContain("LINGERX_DRY_RUN");
    expect(ps1).toContain("LINGERX_MIRROR_URL");
    expect(ps1).toContain("LINGERX_VERSION");
    expect(ps1).toContain("LINGERX_INSTALL_DIR");
    expect(ps1).toContain("\\Ahttps://[A-Za-z0-9._:/-]+\\z");
    expect(ps1).toContain("windows_x86_64_url");
    expect(ps1).toContain("windows_x86_64_sha256");
    expect(ps1).toContain("windows_x86_64_size");
    expect(ps1).toContain("LingerX.lnk");
    expect(ps1).toContain(
      "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\LingerX",
    );
    expect(ps1).toContain("lingerx.cmd");
    expect(ps1).toContain("windows-x64-portable.zip");

    // Ensure no PowerShell-level `exit` statement exists (which would close the user's shell).
    const psLinesOutsideCmd = ps1
      .split("\n")
      .filter((line) => !line.includes("exit /b 0"));
    for (const line of psLinesOutsideCmd) {
      expect(line).not.toMatch(/^\s*exit(\s|$)/i);
    }
  });
});
