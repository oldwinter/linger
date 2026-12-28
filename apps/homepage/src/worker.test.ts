import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_PUBLIC_KEY_SPKI_BASE64,
  DEFAULT_UPSTREAM_RETRY_DELAY_MS,
  computePublicKeyFingerprint,
  encodeBase64,
  fetchUpstreamWithRetry,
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

    // Strip PowerShell <# ... #> multi-line block comments first, then single-line
    // # comments outside string literals & here-strings so neither comment form can
    // mask missing $cmdWrapper, WriteAllText, or $uninstallLines statements.
    const stripPs1Comments = (src: string): string => {
      let out = "";
      let inSingle = false;
      let inDouble = false;
      let inHereSingle = false;
      let inHereDouble = false;
      let inBlock = false;
      for (let i = 0; i < src.length; i += 1) {
        const ch = src[i] ?? "";
        const nxt = src[i + 1] ?? "";
        if (inBlock) {
          if (ch === "#" && nxt === ">") {
            inBlock = false;
            i += 1;
            continue;
          }
          if (ch === "\n") out += "\n";
          continue;
        }
        if (inHereSingle) {
          out += ch;
          if (ch === "\n" && src.slice(i + 1, i + 3) === "'@") {
            out += "'@";
            inHereSingle = false;
            i += 2;
          }
          continue;
        }
        if (inHereDouble) {
          out += ch;
          if (ch === "\n" && src.slice(i + 1, i + 3) === '"@') {
            out += '"@';
            inHereDouble = false;
            i += 2;
          }
          continue;
        }
        if (inSingle) {
          out += ch;
          if (ch === "'") {
            if (nxt === "'") {
              out += nxt;
              i += 1;
              continue;
            }
            inSingle = false;
          }
          continue;
        }
        if (inDouble) {
          out += ch;
          if (ch === "`" && i + 1 < src.length) {
            out += nxt;
            i += 1;
            continue;
          }
          if (ch === '"') {
            if (nxt === '"') {
              out += nxt;
              i += 1;
              continue;
            }
            inDouble = false;
          }
          continue;
        }
        if (ch === "<" && nxt === "#") {
          inBlock = true;
          i += 1;
          continue;
        }
        if (ch === "#") {
          while (i < src.length && src[i] !== "\n") i += 1;
          if (i < src.length) out += "\n";
          continue;
        }
        if (ch === "@" && nxt === "'" && src[i + 2] === "\n") {
          inHereSingle = true;
          out += "@'\n";
          i += 2;
          continue;
        }
        if (ch === "@" && nxt === '"' && src[i + 2] === "\n") {
          inHereDouble = true;
          out += '@"\n';
          i += 2;
          continue;
        }
        if (ch === "'") inSingle = true;
        else if (ch === '"') inDouble = true;
        out += ch;
      }
      expect(inBlock, "unterminated PowerShell <# ... #> comment").toBe(false);
      return out;
    };

    expect(
      stripPs1Comments("<#\n[System.IO.File]::WriteAllText('a','b')\n#>\n"),
    ).not.toContain("WriteAllText");
    expect(
      stripPs1Comments("# [System.IO.File]::WriteAllText('a','b')\n"),
    ).not.toContain("WriteAllText");

    const activePs1 = stripPs1Comments(ps1.replaceAll("\r\n", "\n"));
    const cmdWrapperMatches = [
      ...activePs1.matchAll(/^\s*\$cmdWrapper\s*=\s*"([^\n]+)"\s*$/gm),
    ];
    expect(cmdWrapperMatches).toHaveLength(1);
    const cmdWrapperLiteral = cmdWrapperMatches[0]?.[1] ?? "";
    expect(cmdWrapperLiteral).toBe(
      '@echo off`r`nsetlocal DisableDelayedExpansion`r`n`"%~dp0..\\resources\\computer\\linger-computer-daemon.exe`" cli %*`r`n',
    );
    expect(/^[\x20-\x7e]+$/.test(cmdWrapperLiteral)).toBe(true);
    for (const cmdName of ["lingerx.cmd", "linger.cmd"] as const) {
      const escapedName = cmdName.replace(".", "\\.");
      const writeMatches = [
        ...activePs1.matchAll(
          new RegExp(
            `^\\s*\\[System\\.IO\\.File\\]::WriteAllText\\(\\(Join-Path \\$binDir '${escapedName}'\\), \\$cmdWrapper, \\[System\\.Text\\.Encoding\\]::ASCII\\)\\s*$`,
            "gm",
          ),
        ),
      ];
      expect(writeMatches, `active WriteAllText for ${cmdName}`).toHaveLength(
        1,
      );
    }
    const uninstallBlockMatch =
      /^\s*\$uninstallLines\s*=\s*@\(([\s\S]*?)\n\s*\)/m.exec(activePs1);
    expect(uninstallBlockMatch?.[1]).toMatch(
      /^\s*'setlocal DisableDelayedExpansion',\s*$/m,
    );

    // Ensure no PowerShell-level `exit` statement exists (which would close the user's shell).
    const psLinesOutsideCmd = ps1
      .split("\n")
      .filter((line) => !line.includes("exit /b 0"));
    for (const line of psLinesOutsideCmd) {
      expect(line).not.toMatch(/^\s*exit(\s|$)/i);
    }

    // Enforce zero-disk dry-run ordering: metadata must be read into memory
    // without `curl.exe -o`, every directory creation must occur strictly after
    // the dry-run `return`, and `finally` must guard `$workDir`.
    const psLines = ps1.split("\n");
    const dryRunStart = psLines.findIndex((line) =>
      line.includes("if ($isDryRun)"),
    );
    expect(dryRunStart).toBeGreaterThan(-1);
    const dryRunReturn = psLines.findIndex(
      (line, idx) => idx > dryRunStart && /^\s*return\s*$/.test(line),
    );
    expect(dryRunReturn).toBeGreaterThan(dryRunStart);

    const linesBeforeDryRunReturn = psLines.slice(0, dryRunReturn);
    for (const line of linesBeforeDryRunReturn) {
      expect(line).not.toContain("New-Item -ItemType Directory");
      expect(line).not.toMatch(/\b-o\b/);
    }
    expect(ps1).not.toMatch(/-o\s+\$metadataFile|-o\s+.*latest\.json/i);
    expect(
      psLines.some(
        (line, idx) =>
          idx > dryRunReturn && line.includes("New-Item -ItemType Directory"),
      ),
    ).toBe(true);
    expect(ps1).toContain(
      "if ($workDir -and (Test-Path -LiteralPath $workDir))",
    );
  });

  it("retries transient upstream 502/503/429 and network errors once to return verified 200 and 302 responses", async () => {
    const fixture = await createSignedFixture("0.14.6");
    const urlCounts = new Map<string, number>();
    const bump = (url: string): number => {
      const next = (urlCounts.get(url) ?? 0) + 1;
      urlCounts.set(url, next);
      return next;
    };

    const flakyDownloadFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const attempt = bump(url);
      if (url === "https://github.com/oldwinter/linger/releases/latest") {
        if (attempt === 1) {
          return new Response("upstream temporarily unavailable", {
            status: 503,
          });
        }
        return new Response(null, {
          status: 302,
          headers: {
            Location: `https://github.com/oldwinter/linger/releases/tag/${fixture.tag}`,
          },
        });
      }
      const base = `https://github.com/oldwinter/linger/releases/download/${fixture.tag}/`;
      if (url === `${base}manifest.json`) {
        if (attempt === 1) {
          return new Response("bad gateway", { status: 502 });
        }
        return new Response(fixture.manifestText, { status: 200 });
      }
      if (url === `${base}manifest.json.sig`) {
        return new Response(fixture.signatureText, { status: 200 });
      }
      if (url === `${base}SHA256SUMS.txt`) {
        return new Response(fixture.sha256SumsText, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const downloadWorker = createHomepageWorker({
      publicKeyInput: fixture.publicKeySpkiBase64,
      fetchImpl: flakyDownloadFetch,
      edgeCache: null,
      upstreamRetryDelayMs: 1,
    });

    const downloadRes = await downloadWorker.fetch(
      new Request(
        "https://lingerx.oldwinter.top/download/windows-x64-portable.zip",
      ),
    );
    expect(downloadRes.status).toBe(302);
    expect(downloadRes.headers.get("Location")).toBe(
      `https://github.com/oldwinter/linger/releases/download/${fixture.tag}/LingerX-${fixture.version}-windows-x64-portable.zip`,
    );
    expect(downloadRes.headers.get("X-LingerX-Verified")).toBe("ed25519");
    expect(
      urlCounts.get("https://github.com/oldwinter/linger/releases/latest"),
    ).toBe(2);
    expect(
      urlCounts.get(
        `https://github.com/oldwinter/linger/releases/download/${fixture.tag}/manifest.json`,
      ),
    ).toBe(2);
    expect(
      urlCounts.get(
        `https://github.com/oldwinter/linger/releases/download/${fixture.tag}/manifest.json.sig`,
      ),
    ).toBe(1);

    // Also verify transient network exception + HTTP 429 recovery on /latest.json.
    const latestCounts = new Map<string, number>();
    const bumpLatest = (url: string): number => {
      const next = (latestCounts.get(url) ?? 0) + 1;
      latestCounts.set(url, next);
      return next;
    };

    const flakyLatestFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const attempt = bumpLatest(url);
      if (url === "https://github.com/oldwinter/linger/releases/latest") {
        return new Response(null, {
          status: 302,
          headers: {
            Location: `https://github.com/oldwinter/linger/releases/tag/${fixture.tag}`,
          },
        });
      }
      const base = `https://github.com/oldwinter/linger/releases/download/${fixture.tag}/`;
      if (url === `${base}manifest.json`) {
        return new Response(fixture.manifestText, { status: 200 });
      }
      if (url === `${base}manifest.json.sig`) {
        if (attempt === 1) {
          throw new TypeError("transient connection reset");
        }
        return new Response(fixture.signatureText, { status: 200 });
      }
      if (url === `${base}SHA256SUMS.txt`) {
        if (attempt === 1) {
          return new Response("rate limited", { status: 429 });
        }
        return new Response(fixture.sha256SumsText, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const latestWorker = createHomepageWorker({
      publicKeyInput: fixture.publicKeySpkiBase64,
      fetchImpl: flakyLatestFetch,
      edgeCache: null,
      upstreamRetryDelayMs: 1,
    });

    const latestRes = await latestWorker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(latestRes.status).toBe(200);
    expect(latestRes.headers.get("X-LingerX-Verified")).toBe("ed25519");
    const latestPayload = (await latestRes.json()) as { version: string };
    expect(latestPayload.version).toBe("0.14.6");
    expect(
      latestCounts.get(
        `https://github.com/oldwinter/linger/releases/download/${fixture.tag}/manifest.json.sig`,
      ),
    ).toBe(2);
    expect(
      latestCounts.get(
        `https://github.com/oldwinter/linger/releases/download/${fixture.tag}/SHA256SUMS.txt`,
      ),
    ).toBe(2);

    // Confirm default retry helper waits DEFAULT_UPSTREAM_RETRY_DELAY_MS (250ms) once.
    const sleepDurations: number[] = [];
    let helperCalls = 0;
    const helperRes = await fetchUpstreamWithRetry(
      async () => {
        helperCalls += 1;
        return helperCalls === 1
          ? new Response("unavailable", { status: 503 })
          : new Response("ok", { status: 200 });
      },
      "https://github.com/oldwinter/linger/releases/latest",
      undefined,
      {
        sleep: async (ms) => {
          sleepDurations.push(ms);
        },
      },
    );
    expect(helperRes.status).toBe(200);
    expect(helperCalls).toBe(2);
    expect(sleepDurations).toEqual([DEFAULT_UPSTREAM_RETRY_DELAY_MS]);
  });

  it("caps upstream retries at 1, never retries 4xx, and keeps tampered Ed25519 signatures strictly fail-closed (503)", async () => {
    // 1. Persistent 503 stops after 1 retry (2 total attempts).
    let persistentCalls = 0;
    const persistentWorker = createHomepageWorker({
      fetchImpl: async () => {
        persistentCalls += 1;
        return new Response("upstream down", { status: 503 });
      },
      edgeCache: null,
      upstreamRetryDelayMs: 1,
    });
    const persistentRes = await persistentWorker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(persistentRes.status).toBe(503);
    expect(persistentCalls).toBe(2);

    // 2. Non-retryable 404 on manifest.json is never retried.
    let manifest404Calls = 0;
    const notFoundWorker = createHomepageWorker({
      fetchImpl: async (input) => {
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
                "https://github.com/oldwinter/linger/releases/tag/v0.14.7",
            },
          });
        }
        if (url.endsWith("/manifest.json")) {
          manifest404Calls += 1;
          return new Response("Not Found", { status: 404 });
        }
        return new Response("Not Found", { status: 404 });
      },
      edgeCache: null,
      upstreamRetryDelayMs: 1,
    });
    const notFoundRes = await notFoundWorker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(notFoundRes.status).toBe(503);
    expect(manifest404Calls).toBe(1);

    // 3. Even when manifest.json recovers from a transient 502 on retry, a
    // tampered Ed25519 signature MUST fail closed (503 invalid_signature) with
    // zero signature bypass and zero retry on the 200 signature response.
    const tampered = await createSignedFixture("0.14.8", {
      tamperSignature: true,
    });
    let manifestCalls = 0;
    let sigCalls = 0;
    const tamperedWorker = createHomepageWorker({
      publicKeyInput: tampered.publicKeySpkiBase64,
      fetchImpl: async (input) => {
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
              Location: `https://github.com/oldwinter/linger/releases/tag/${tampered.tag}`,
            },
          });
        }
        if (url.endsWith("/manifest.json")) {
          manifestCalls += 1;
          if (manifestCalls === 1) {
            return new Response("bad gateway", { status: 502 });
          }
          return new Response(tampered.manifestText, { status: 200 });
        }
        if (url.endsWith("/manifest.json.sig")) {
          sigCalls += 1;
          return new Response(tampered.signatureText, { status: 200 });
        }
        if (url.endsWith("/SHA256SUMS.txt")) {
          return new Response(tampered.sha256SumsText, { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
      },
      edgeCache: null,
      upstreamRetryDelayMs: 1,
    });

    const badLatestRes = await tamperedWorker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(badLatestRes.status).toBe(503);
    expect(badLatestRes.headers.get("Cache-Control")).toBe("no-store");
    const badLatestErr = (await badLatestRes.json()) as { error: string };
    expect(badLatestErr.error).toBe("invalid_signature");
    expect(manifestCalls).toBe(2);
    expect(sigCalls).toBe(1);

    const badDownloadRes = await tamperedWorker.fetch(
      new Request(
        "https://lingerx.oldwinter.top/download/windows-x64-portable.zip",
      ),
    );
    expect(badDownloadRes.status).toBe(503);
    expect(badDownloadRes.headers.get("Location")).toBeNull();
    const badDownloadErr = (await badDownloadRes.json()) as { error: string };
    expect(badDownloadErr.error).toBe("invalid_signature");
  });

  it("cancels discarded and failing upstream response bodies to prevent Workers connection leaks", async () => {
    const createTrackedResponse = (bodyText: string, init: ResponseInit) => {
      let cancelled = false;
      let sent = false;
      const encoded = new TextEncoder().encode(bodyText);
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(encoded);
          }
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      return {
        response: new Response(stream, init),
        isCancelled: () => cancelled,
      };
    };

    // 1. Final failed manifest/sig/checksums responses (including retryable + final 503
    // and oversized Content-Length) and releases/latest 302 redirect all cancel body.
    const latestRedirect = createTrackedResponse("redirecting", {
      status: 302,
      headers: {
        Location: "https://github.com/oldwinter/linger/releases/tag/v0.14.9",
      },
    });
    const manifestAttempt1 = createTrackedResponse("transient 503", {
      status: 503,
    });
    const manifestAttempt2 = createTrackedResponse("final 503", {
      status: 503,
    });
    const sigNotFound = createTrackedResponse("not found", { status: 404 });
    const sumsTooLarge = createTrackedResponse("too large", {
      status: 200,
      headers: { "Content-Length": "999999999" },
    });

    let manifestCount = 0;
    const failingAssetsWorker = createHomepageWorker({
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/releases/latest")) {
          return latestRedirect.response;
        }
        if (url.endsWith("/manifest.json")) {
          manifestCount += 1;
          return manifestCount === 1
            ? manifestAttempt1.response
            : manifestAttempt2.response;
        }
        if (url.endsWith("/manifest.json.sig")) {
          return sigNotFound.response;
        }
        if (url.endsWith("/SHA256SUMS.txt")) {
          return sumsTooLarge.response;
        }
        return new Response("Not Found", { status: 404 });
      },
      edgeCache: null,
      upstreamRetryDelayMs: 1,
    });

    const assetFailRes = await failingAssetsWorker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(assetFailRes.status).toBe(503);
    expect(latestRedirect.isCancelled()).toBe(true);
    expect(manifestAttempt1.isCancelled()).toBe(true);
    expect(manifestAttempt2.isCancelled()).toBe(true);
    expect(sigNotFound.isCancelled()).toBe(true);
    expect(sumsTooLarge.isCancelled()).toBe(true);

    // 2. releases/latest non-redirect HEAD + GET fallback error both cancel body.
    const headRejected = createTrackedResponse("method not allowed", {
      status: 405,
    });
    const getNonRedirect = createTrackedResponse(
      "<html>unexpected 200</html>",
      {
        status: 200,
      },
    );
    const nonRedirectWorker = createHomepageWorker({
      fetchImpl: async (_input, init) =>
        init?.method === "HEAD"
          ? headRejected.response
          : getNonRedirect.response,
      edgeCache: null,
      upstreamRetryDelayMs: 1,
    });

    const nonRedirectRes = await nonRedirectWorker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(nonRedirectRes.status).toBe(503);
    expect(headRejected.isCancelled()).toBe(true);
    expect(getNonRedirect.isCancelled()).toBe(true);

    // 3. Parallel fetch network failure cancels fulfilled sibling responses.
    const siblingSig = createTrackedResponse("sig-body", { status: 200 });
    const siblingSums = createTrackedResponse("sums-body", { status: 200 });
    const siblingRedirect = createTrackedResponse("redirect-body", {
      status: 302,
      headers: {
        Location: "https://github.com/oldwinter/linger/releases/tag/v0.14.9",
      },
    });
    const networkDropWorker = createHomepageWorker({
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/releases/latest")) return siblingRedirect.response;
        if (url.endsWith("/manifest.json")) {
          throw new TypeError("socket hang up");
        }
        if (url.endsWith("/manifest.json.sig")) return siblingSig.response;
        if (url.endsWith("/SHA256SUMS.txt")) return siblingSums.response;
        return new Response("Not Found", { status: 404 });
      },
      edgeCache: null,
      upstreamRetryDelayMs: 1,
    });

    const dropRes = await networkDropWorker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    expect(dropRes.status).toBe(503);
    expect(siblingRedirect.isCancelled()).toBe(true);
    expect(siblingSig.isCancelled()).toBe(true);
    expect(siblingSums.isCancelled()).toBe(true);
  });

  it("fails fast when one asset fetch rejects while a sibling is still pending", async () => {
    let releaseSignature!: (response: Response) => void;
    const pendingSignature = new Promise<Response>((resolve) => {
      releaseSignature = resolve;
    });
    let lateSignatureCancelled = false;
    const lateSignature = new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          lateSignatureCancelled = true;
        },
      }),
      { status: 200 },
    );

    const worker = createHomepageWorker({
      fetchImpl: async (input) => {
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
                "https://github.com/oldwinter/linger/releases/tag/v0.14.9",
            },
          });
        }
        if (url.endsWith("/manifest.json")) {
          throw new TypeError("manifest connection reset");
        }
        if (url.endsWith("/manifest.json.sig")) return pendingSignature;
        return new Response("checksums", { status: 200 });
      },
      edgeCache: null,
      upstreamRetryDelayMs: 0,
    });

    const pendingResult = worker.fetch(
      new Request("https://lingerx.oldwinter.top/latest.json"),
    );
    const result = await Promise.race([
      pendingResult.then((response) => response.status),
      new Promise<number>((resolve) => setTimeout(() => resolve(599), 250)),
    ]);
    expect(result).toBe(503);

    releaseSignature(lateSignature);
    await pendingResult;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lateSignatureCancelled).toBe(true);
  });
});
