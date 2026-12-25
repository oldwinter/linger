import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRustXNGTunProxyServer,
  hasActiveTunFakeIpInterface,
  hasConfiguredHttpProxy,
  isAirgapActiveForRustXNG,
  isPublicUnicastIp,
  isTunFakeIpv4Address,
  isValidPublicHostname,
  resolveAirgapStatePath,
  resolveAllowedTargetIps,
  resolveRustXNGTunProxyWorkerPath,
  rustXNGTunProxyWorkerDigest,
  signalExitCode,
  type RustXNGTunProxyHandle,
} from "./rustxng-tun-proxy-lingerx.js";

const tempDirs: string[] = [];
const handles: RustXNGTunProxyHandle[] = [];
const servers: net.Server[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.close();
  }
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function buildBundledProxyWorker(dir: string): Promise<string> {
  const installerDir = fileURLToPath(
    new URL("../../../apps/linger-installer/", import.meta.url),
  );
  const { build } = createRequire(path.join(installerDir, "package.json"))(
    "esbuild",
  ) as {
    build: (options: Record<string, unknown>) => Promise<void>;
  };
  const outfile = path.join(dir, "rustxng-tun-proxy-worker-lingerx.mjs");
  await build({
    entryPoints: [resolveRustXNGTunProxyWorkerPath()],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node26",
  });
  return outfile;
}

function fakeTunInterfaces(
  active: boolean,
): NodeJS.Dict<os.NetworkInterfaceInfo[]> {
  return {
    lo0: [
      {
        address: "127.0.0.1",
        netmask: "255.0.0.0",
        family: "IPv4",
        mac: "00:00:00:00:00:00",
        internal: true,
        cidr: "127.0.0.1/8",
      },
    ],
    en0: [
      {
        address: "192.168.1.24",
        netmask: "255.255.255.0",
        family: "IPv4",
        mac: "aa:bb:cc:dd:ee:ff",
        internal: false,
        cidr: "192.168.1.24/24",
      },
    ],
    ...(active
      ? {
          utun5: [
            {
              address: "198.18.0.1",
              netmask: "255.255.255.252",
              family: "IPv4",
              mac: "00:00:00:00:00:00",
              internal: false,
              cidr: "198.18.0.1/30",
            },
          ],
        }
      : {}),
  };
}

function sendRawConnect(
  proxyPort: number,
  authority: string,
  authHeader?: string,
): Promise<{ statusCode: number; head: string; socket?: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => {
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        ...(authHeader ? [`Proxy-Authorization: ${authHeader}`] : []),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      socket.removeListener("data", onData);
      const statusLine = buffer.slice(0, buffer.indexOf("\r\n"));
      const match = /^HTTP\/1\.1 (\d{3})/.exec(statusLine);
      const statusCode = match ? Number(match[1]) : 0;
      const remainder = buffer.slice(headerEnd + 4);
      if (statusCode === 200) {
        resolve({ statusCode, head: remainder, socket });
      } else {
        socket.destroy();
        resolve({ statusCode, head: remainder });
      }
    };
    socket.on("data", onData);
    socket.on("error", reject);
  });
}

function sendProxyHttpGet(
  proxyPort: number,
  targetUrl: string,
  authHeader?: string,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
        agent: false,
        headers: authHeader ? { "Proxy-Authorization": authHeader } : {},
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("rustxng-tun-proxy-lingerx classification and validation", () => {
  it("classifies 198.18.0.0/15 strictly as TUN Fake-IP and never as public unicast", () => {
    for (const fakeIp of [
      "198.18.0.1",
      "198.18.12.34",
      "198.19.255.254",
      "::ffff:198.18.0.7",
    ]) {
      expect(isTunFakeIpv4Address(fakeIp), fakeIp).toBe(true);
      expect(isPublicUnicastIp(fakeIp), fakeIp).toBe(false);
    }

    for (const nonFake of [
      "198.17.255.255",
      "198.20.0.0",
      "127.0.0.1",
      "10.0.0.1",
      "8.8.8.8",
      "2001:4860:4860::8888",
      "198.18.0.1%en0",
    ]) {
      expect(isTunFakeIpv4Address(nonFake), nonFake).toBe(false);
    }
  });

  it("rejects all private, loopback, link-local, CGNAT, metadata, and reserved IPv4/IPv6 ranges", () => {
    const disallowed = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "100.100.100.200",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.0.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "::ffff:7f00:0001",
      "::ffff:198.18.0.1",
      "64:ff9b::8.8.8.8",
      "64:ff9b:1::1",
      "100::1",
      "2001::1",
      "2001:2::1",
      "2001:10::1",
      "2001:20::1",
      "2001:db8::1",
      "2002:0808:0808::1",
      "3fff::1",
      "5f00::1",
      "fc00::1",
      "fd00:ec2::254",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      "2001:4860:4860::8888%en0",
    ];
    for (const ip of disallowed) {
      expect(isPublicUnicastIp(ip), ip).toBe(false);
    }

    for (const pub of [
      "1.1.1.1",
      "8.8.8.8",
      "23.39.47.182",
      "208.80.154.224",
      "2001:4860:4860::8888",
      "2606:4700:4700::1111",
    ]) {
      expect(isPublicUnicastIp(pub), pub).toBe(true);
    }
  });

  it("validates public hostnames strictly and rejects IP literals, local names, and metadata hosts", () => {
    for (const good of [
      "www.bing.com",
      "en.wikipedia.org",
      "api.keenable.ai",
      "search.yahoo.com.",
    ]) {
      expect(isValidPublicHostname(good), good).toBe(true);
    }

    for (const bad of [
      "",
      "localhost",
      "localhost.",
      "sub.localhost",
      "sub.localhost.",
      "printer.local",
      "service.internal",
      "nas.home.arpa",
      "box.lan",
      "host.localdomain",
      "metadata.google.internal",
      "metadata.goog",
      "instance-data.ec2.internal",
      "metadata.azure.internal",
      "singlelabel",
      "127.0.0.1",
      "198.18.0.1",
      "8.8.8.8",
      "[::1]",
      "[::ffff:127.0.0.1]",
      "[::ffff:198.18.0.1]",
      "::1",
      "2130706433",
      "0x7f000001",
      "0177.0.0.1",
      "127.1",
      "198.18.1",
      "bad host.com",
      "evil.com\r\nX-Inject: 1",
    ]) {
      expect(isValidPublicHostname(bad), bad).toBe(false);
    }
  });

  it("detects active non-internal TUN Fake-IP interfaces and ignores loopback-only Fake-IP", () => {
    expect(hasActiveTunFakeIpInterface(() => fakeTunInterfaces(true))).toBe(
      true,
    );
    expect(hasActiveTunFakeIpInterface(() => fakeTunInterfaces(false))).toBe(
      false,
    );
    expect(
      hasActiveTunFakeIpInterface(() => ({
        lo0: [
          {
            address: "198.18.0.1",
            netmask: "255.255.0.0",
            family: "IPv4",
            mac: "00:00:00:00:00:00",
            internal: true,
            cidr: "198.18.0.1/16",
          },
        ],
      })),
    ).toBe(false);
  });

  it("enforces fail-closed Air-Gapped Mode from env and airgap-state.json", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-rx-airgap-"));
    tempDirs.push(dir);
    const statePath = path.join(dir, "airgap-state.json");

    expect(isAirgapActiveForRustXNG({ env: {}, statePath })).toBe(false);
    expect(
      isAirgapActiveForRustXNG({ env: { LINGER_AIRGAP_MODE: "1" }, statePath }),
    ).toBe(true);

    await writeFile(statePath, JSON.stringify({ version: 1, enabled: false }));
    expect(isAirgapActiveForRustXNG({ env: {}, statePath })).toBe(false);

    await writeFile(statePath, JSON.stringify({ version: 1, enabled: true }));
    expect(isAirgapActiveForRustXNG({ env: {}, statePath })).toBe(true);

    // Corrupt or truncated airgap state file fails closed.
    await writeFile(statePath, "{corrupt json");
    expect(isAirgapActiveForRustXNG({ env: {}, statePath })).toBe(true);

    await writeFile(statePath, JSON.stringify({ version: 2, enabled: false }));
    expect(isAirgapActiveForRustXNG({ env: {}, statePath })).toBe(true);
  });

  it("resolves airgap state path, detects configured HTTP proxies, and maps signal fallback exit codes", () => {
    expect(
      resolveAirgapStatePath("/tmp/linger-home/instances/desktop", {}),
    ).toBe(path.resolve("/tmp/linger-home/airgap-state.json"));
    expect(
      resolveAirgapStatePath("/tmp/other/instances/desktop", {
        LINGER_HOME: "/tmp/explicit-home",
      }),
    ).toBe(path.resolve("/tmp/explicit-home/airgap-state.json"));

    expect(hasConfiguredHttpProxy({})).toBe(false);
    expect(hasConfiguredHttpProxy({ NO_PROXY: "localhost" })).toBe(false);
    expect(
      hasConfiguredHttpProxy({ HTTPS_PROXY: "http://127.0.0.1:7890" }),
    ).toBe(true);
    expect(
      hasConfiguredHttpProxy({ http_proxy: "http://127.0.0.1:7890" }),
    ).toBe(true);

    expect(signalExitCode("SIGTERM")).toBeGreaterThan(0);
    expect(signalExitCode("SIGINT")).toBeGreaterThan(0);
    expect(signalExitCode("UNKNOWN_SIGNAL")).toBe(1);
    expect(rustXNGTunProxyWorkerDigest()).toMatch(/^[a-f0-9]{64}$/);
  });

  it("gates 198.18.0.0/15 DNS resolution behind active TUN, rejects IPv4-mapped IPv6, and fails closed on mixed multi-answer DNS", async () => {
    const fakeLookup = vi.fn(async () => [
      { address: "198.18.0.42", family: 4 },
    ]);

    // Blocked when TUN interface is absent.
    expect(
      await resolveAllowedTargetIps("www.bing.com", {
        env: {},
        lookup: fakeLookup,
        hasTunFakeIpInterface: () => false,
      }),
    ).toEqual({ ok: false, reason: "non_public_ip" });

    // Allowed when TUN interface is active for a validated public hostname.
    expect(
      await resolveAllowedTargetIps("www.bing.com", {
        env: {},
        lookup: fakeLookup,
        hasTunFakeIpInterface: () => true,
      }),
    ).toEqual({ ok: true, ips: ["198.18.0.42"] });

    // Multi-answer DNS with one public + one private IP MUST fail closed.
    expect(
      await resolveAllowedTargetIps("www.bing.com", {
        env: {},
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
        hasTunFakeIpInterface: () => true,
      }),
    ).toEqual({ ok: false, reason: "non_public_ip" });

    // Multi-answer DNS with Fake-IP + private IP MUST fail closed even with TUN active.
    expect(
      await resolveAllowedTargetIps("www.bing.com", {
        env: {},
        lookup: async () => [
          { address: "198.18.0.42", family: 4 },
          { address: "10.0.0.1", family: 4 },
        ],
        hasTunFakeIpInterface: () => true,
      }),
    ).toEqual({ ok: false, reason: "non_public_ip" });

    // IPv4-mapped IPv6 in DNS answers MUST fail closed even with TUN active.
    for (const mapped of ["::ffff:127.0.0.1", "::ffff:198.18.0.1"]) {
      expect(
        await resolveAllowedTargetIps("www.bing.com", {
          env: {},
          lookup: async () => [{ address: mapped, family: 6 }],
          hasTunFakeIpInterface: () => true,
        }),
        mapped,
      ).toEqual({ ok: false, reason: "non_public_ip" });
    }

    // Still blocked for literal IP even when TUN is active.
    expect(
      await resolveAllowedTargetIps("198.18.0.42", {
        env: {},
        lookup: fakeLookup,
        hasTunFakeIpInterface: () => true,
      }),
    ).toEqual({ ok: false, reason: "invalid_host" });

    // Still blocked for private/metadata DNS answers even when TUN is active.
    for (const badIp of [
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "192.168.1.1",
      "100.64.0.5",
      "fc00::1",
      "fe80::1",
      "fd00:ec2::254",
    ]) {
      expect(
        await resolveAllowedTargetIps("www.bing.com", {
          env: {},
          lookup: async () => [
            { address: badIp, family: badIp.includes(":") ? 6 : 4 },
          ],
          hasTunFakeIpInterface: () => true,
        }),
        badIp,
      ).toEqual({ ok: false, reason: "non_public_ip" });
    }

    // Blocked before DNS lookup under Air-Gapped Mode.
    const spyLookup = vi.fn(async () => [
      { address: "198.18.0.42", family: 4 },
    ]);
    expect(
      await resolveAllowedTargetIps("www.bing.com", {
        env: { LINGER_AIRGAP_MODE: "1" },
        lookup: spyLookup,
        hasTunFakeIpInterface: () => true,
      }),
    ).toEqual({ ok: false, reason: "airgap_blocked" });
    expect(spyLookup).not.toHaveBeenCalled();
  });
});

describe("createRustXNGTunProxyServer end-to-end", () => {
  it("tunnels Fake-IP DNS answers when TUN is active, reacts dynamically to TUN/Airgap toggles, and blocks SSRF", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-rx-proxy-"));
    tempDirs.push(dir);
    const airgapStatePath = path.join(dir, "airgap-state.json");
    await writeFile(
      airgapStatePath,
      JSON.stringify({ version: 1, enabled: false }),
    );

    const echoServer = net.createServer((sock) => {
      sock.once("data", (data) => {
        sock.end(`ECHO:${data.toString("utf8")}`);
      });
    });
    servers.push(echoServer);
    await new Promise<void>((resolve) =>
      echoServer.listen(0, "127.0.0.1", resolve),
    );
    const echoPort = (echoServer.address() as net.AddressInfo).port;

    let tunActive = false;
    const dialedTargets: string[] = [];
    const lookupMock = vi.fn(async (hostname: string) => {
      if (hostname === "www.bing.com") {
        return [{ address: "198.18.0.42", family: 4 }];
      }
      if (hostname === "mixed-private.example") {
        return [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ];
      }
      if (hostname === "evil-ssrf.example") {
        return [{ address: "169.254.169.254", family: 4 }];
      }
      if (hostname === "loopback-rebind.example") {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      return [{ address: "208.80.154.224", family: 4 }];
    });

    const proxy = await createRustXNGTunProxyServer({
      airgapStatePath,
      env: {},
      lookup: lookupMock,
      networkInterfaces: () => fakeTunInterfaces(tunActive),
      tunInterfaceCacheMs: 0,
      dial: ({ host, port }) => {
        dialedTargets.push(`${host}:${port}`);
        return net.connect(echoPort, "127.0.0.1");
      },
    });
    handles.push(proxy);
    const authHeader = `Basic ${Buffer.from(`linger:${proxy.authToken}`).toString("base64")}`;

    // 1. Unauthenticated CONNECT is rejected with 407.
    expect(
      (await sendRawConnect(proxy.port, "www.bing.com:443")).statusCode,
    ).toBe(407);

    // 2. Wrong password is rejected with 407.
    expect(
      (
        await sendRawConnect(
          proxy.port,
          "www.bing.com:443",
          `Basic ${Buffer.from("linger:wrong").toString("base64")}`,
        )
      ).statusCode,
    ).toBe(407);

    // 3. With TUN OFF, Fake-IP 198.18.0.42 is rejected with 403.
    expect(
      (await sendRawConnect(proxy.port, "www.bing.com:443", authHeader))
        .statusCode,
    ).toBe(403);
    expect(dialedTargets).toEqual([]);

    // 4. Toggle TUN ON dynamically: www.bing.com -> 198.18.0.42 succeeds.
    tunActive = true;
    const tunOnRes = await sendRawConnect(
      proxy.port,
      "www.bing.com:443",
      authHeader,
    );
    expect(tunOnRes.statusCode).toBe(200);
    expect(dialedTargets).toEqual(["198.18.0.42:443"]);
    const echoed = await new Promise<string>((resolve) => {
      let data = tunOnRes.head;
      tunOnRes.socket!.on("data", (chunk) => (data += chunk.toString("utf8")));
      tunOnRes.socket!.on("end", () => resolve(data));
      tunOnRes.socket!.write("hello-rustxng");
    });
    expect(echoed).toBe("ECHO:hello-rustxng");

    // 5. Real SSRF and mixed multi-answer targets stay 100% blocked even while TUN is active.
    for (const target of [
      "mixed-private.example:443",
      "evil-ssrf.example:443",
      "loopback-rebind.example:443",
      "198.18.0.42:443",
      "198.18.0.1:443",
      "127.0.0.1:443",
      "[::ffff:127.0.0.1]:443",
      "[::ffff:198.18.0.1]:443",
      "localhost.:443",
      "metadata.google.internal:443",
      "www.bing.com:8443",
      "www.bing.com:22",
    ]) {
      const res = await sendRawConnect(proxy.port, target, authHeader);
      expect(res.statusCode, target).toBe(403);
    }
    expect(dialedTargets).toEqual(["198.18.0.42:443"]);

    // 6. Toggle Air-Gapped Mode ON dynamically: immediately blocks before DNS lookup.
    await writeFile(
      airgapStatePath,
      JSON.stringify({ version: 1, enabled: true }),
    );
    lookupMock.mockClear();
    expect(
      (await sendRawConnect(proxy.port, "www.bing.com:443", authHeader))
        .statusCode,
    ).toBe(403);
    expect(lookupMock).not.toHaveBeenCalled();

    // 7. Toggle Airgap OFF and TUN OFF: Fake-IP is rejected again.
    await writeFile(
      airgapStatePath,
      JSON.stringify({ version: 1, enabled: false }),
    );
    tunActive = false;
    expect(
      (await sendRawConnect(proxy.port, "www.bing.com:443", authHeader))
        .statusCode,
    ).toBe(403);
  });

  it("forwards plain HTTP requests through pinned Fake-IP and strips proxy credentials", async () => {
    let seenHeaders: http.IncomingHttpHeaders = {};
    const upstreamHttp = http.createServer((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok-from-upstream");
    });
    servers.push(upstreamHttp);
    await new Promise<void>((resolve) =>
      upstreamHttp.listen(0, "127.0.0.1", resolve),
    );
    const upstreamPort = (upstreamHttp.address() as net.AddressInfo).port;

    const dialed: string[] = [];
    const proxy = await createRustXNGTunProxyServer({
      env: {},
      lookup: async () => [{ address: "198.18.0.88", family: 4 }],
      networkInterfaces: () => fakeTunInterfaces(true),
      tunInterfaceCacheMs: 0,
      dial: ({ host, port }) => {
        dialed.push(`${host}:${port}`);
        return net.connect(upstreamPort, "127.0.0.1");
      },
    });
    handles.push(proxy);
    const authHeader = `Basic ${Buffer.from(`linger:${proxy.authToken}`).toString("base64")}`;

    expect(
      (await sendProxyHttpGet(proxy.port, "http://www.bing.com/search?q=test"))
        .statusCode,
    ).toBe(407);

    const okRes = await sendProxyHttpGet(
      proxy.port,
      "http://www.bing.com/search?q=test",
      authHeader,
    );
    expect(okRes.statusCode).toBe(200);
    expect(okRes.body).toBe("ok-from-upstream");
    expect(dialed).toEqual(["198.18.0.88:80"]);
    expect(seenHeaders.host).toBe("www.bing.com");
    expect(seenHeaders["proxy-authorization"]).toBeUndefined();

    expect(
      (
        await sendProxyHttpGet(
          proxy.port,
          "http://198.18.0.88/search",
          authHeader,
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await sendProxyHttpGet(
          proxy.port,
          "http://www.bing.com:8080/search",
          authHeader,
        )
      ).statusCode,
    ).toBe(403);
  });
});

describe("shipped rustxng-tun-proxy-worker-lingerx.mjs artifact end-to-end", () => {
  it("transfers HTTP and CONNECT traffic through the exact esbuild-bundled artifact and enforces the full SSRF/Airgap matrix", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-rx-shipped-"));
    tempDirs.push(dir);
    const bundledWorkerPath = await buildBundledProxyWorker(dir);
    const airgapStatePath = path.join(dir, "airgap-state.json");
    const tunControlPath = path.join(dir, "tun-active.txt");
    const dialLogPath = path.join(dir, "dials.jsonl");
    const dnsLogPath = path.join(dir, "dns.jsonl");
    const preloadPath = path.join(dir, "network-preload.mjs");
    const fakeChildPath = path.join(dir, "fake-rustxng.mjs");

    // Local HTTP upstream verifying Host preservation and Proxy-Authorization stripping.
    const seenHttpRequests: Array<{
      url: string | undefined;
      host: string | undefined;
      proxyAuth: string | undefined;
      proxyConn: string | undefined;
      xCustom: string | undefined;
    }> = [];
    const upstreamHttp = http.createServer((req, res) => {
      seenHttpRequests.push({
        url: req.url,
        host: req.headers.host,
        proxyAuth: req.headers["proxy-authorization"],
        proxyConn: req.headers["proxy-connection"] as string | undefined,
        xCustom: req.headers["x-test-client"] as string | undefined,
      });
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok-shipped-http-body");
    });
    servers.push(upstreamHttp);
    await new Promise<void>((resolve) =>
      upstreamHttp.listen(0, "127.0.0.1", resolve),
    );
    const upstreamHttpPort = (upstreamHttp.address() as net.AddressInfo).port;

    // Local TCP echo server standing in for an HTTPS origin behind CONNECT.
    const upstreamTunnel = net.createServer((sock) => {
      sock.once("data", (data) => {
        sock.end(`TUNNEL_ECHO:${data.toString("utf8")}`);
      });
    });
    servers.push(upstreamTunnel);
    await new Promise<void>((resolve) =>
      upstreamTunnel.listen(0, "127.0.0.1", resolve),
    );
    const upstreamTunnelPort = (upstreamTunnel.address() as net.AddressInfo)
      .port;

    // Start with TUN OFF and NO airgap-state.json file on disk (missing state = Airgap OFF).
    await writeFile(tunControlPath, "0");

    // Test-only preload hooks Node's dns/os/net inside the spawned child process
    // without altering a single byte of the shipped bundled wrapper artifact.
    await writeFile(
      preloadPath,
      `
import dns from "node:dns";
import { appendFileSync, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";

const TUN_CONTROL = ${JSON.stringify(tunControlPath)};
const DIAL_LOG = ${JSON.stringify(dialLogPath)};
const DNS_LOG = ${JSON.stringify(dnsLogPath)};
const UPSTREAM_HTTP_PORT = ${JSON.stringify(upstreamHttpPort)};
const UPSTREAM_TUNNEL_PORT = ${JSON.stringify(upstreamTunnelPort)};

const DNS_TABLE = {
  "www.bing.com": [{ address: "198.18.0.42", family: 4 }],
  "public.example": [{ address: "93.184.216.34", family: 4 }],
  "mixed-private.example": [
    { address: "93.184.216.34", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ],
  "mixed-fakeip-private.example": [
    { address: "198.18.0.42", family: 4 },
    { address: "10.0.0.1", family: 4 },
  ],
  "mapped-loopback.example": [{ address: "::ffff:127.0.0.1", family: 6 }],
  "mapped-fakeip.example": [{ address: "::ffff:198.18.0.1", family: 6 }],
};

const origLookup = dns.lookup.bind(dns);
dns.lookup = function patchedLookup(hostname, options, callback) {
  const cb = typeof options === "function" ? options : callback;
  const opts = typeof options === "function" ? {} : (options || {});
  appendFileSync(DNS_LOG, JSON.stringify({ hostname }) + "\\n");
  if (Object.prototype.hasOwnProperty.call(DNS_TABLE, hostname)) {
    const records = DNS_TABLE[hostname];
    queueMicrotask(() => {
      if (opts.all) cb(null, records);
      else cb(null, records[0].address, records[0].family);
    });
    return;
  }
  return origLookup(hostname, options, callback);
};

os.networkInterfaces = function patchedInterfaces() {
  const active = readFileSync(TUN_CONTROL, "utf8").trim() === "1";
  return {
    lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    ...(active
      ? { utun5: [{ address: "198.18.0.1", family: "IPv4", internal: false }] }
      : {}),
  };
};

const origConnect = net.connect.bind(net);
net.connect = function patchedConnect(...args) {
  const first = args[0];
  if (first && typeof first === "object" && (first.host === "198.18.0.42" || first.host === "93.184.216.34")) {
    appendFileSync(
      DIAL_LOG,
      JSON.stringify({
        host: first.host,
        port: first.port,
        family: first.family,
        autoSelectFamily: first.autoSelectFamily,
      }) + "\\n",
    );
    const localPort = first.port === 80 ? UPSTREAM_HTTP_PORT : UPSTREAM_TUNNEL_PORT;
    return origConnect({ host: "127.0.0.1", port: localPort, family: 4 });
  }
  return origConnect(...args);
};
`,
    );

    await writeFile(
      fakeChildPath,
      `
import http from "node:http";
import net from "node:net";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

const countDnsLookups = () => {
  try {
    const raw = readFileSync(${JSON.stringify(dnsLogPath)}, "utf8").trim();
    return raw ? raw.split("\\n").length : 0;
  } catch {
    return 0;
  }
};

const proxyUrl = new URL(process.env.HTTPS_PROXY);
const auth = "Basic " + Buffer.from(proxyUrl.username + ":" + proxyUrl.password).toString("base64");
const wrongAuth = "Basic " + Buffer.from("linger:wrong-token").toString("base64");

const sendHttp = (targetUrl, authHeader) =>
  new Promise((resolve, reject) => {
    const headers = { "X-Test-Client": "rustxng-e2e", "Proxy-Connection": "keep-alive" };
    if (authHeader) headers["Proxy-Authorization"] = authHeader;
    const req = http.request(
      {
        host: proxyUrl.hostname,
        port: Number(proxyUrl.port),
        method: "GET",
        path: targetUrl,
        agent: false,
        headers,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ statusCode: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });

const sendConnect = (authority, authHeader, payload) =>
  new Promise((resolve, reject) => {
    const s = net.connect(Number(proxyUrl.port), proxyUrl.hostname, () => {
      s.write(
        "CONNECT " + authority + " HTTP/1.1\\r\\n" +
        "Host: " + authority + "\\r\\n" +
        (authHeader ? "Proxy-Authorization: " + authHeader + "\\r\\n" : "") +
        "\\r\\n"
      );
    });
    let buf = "";
    const onHead = (d) => {
      buf += d.toString("utf8");
      const end = buf.indexOf("\\r\\n\\r\\n");
      if (end === -1) return;
      s.removeListener("data", onHead);
      const m = /^HTTP\\/1\\.1 (\\d{3})/.exec(buf);
      const statusCode = m ? Number(m[1]) : 0;
      if (statusCode !== 200 || !payload) {
        s.destroy();
        resolve({ statusCode, echo: "" });
        return;
      }
      let echo = buf.slice(end + 4);
      s.on("data", (chunk) => (echo += chunk.toString("utf8")));
      s.on("end", () => resolve({ statusCode, echo }));
      s.write(payload);
    };
    s.on("data", onHead);
    s.on("error", reject);
  });

// 1. Missing airgap-state.json allows public IP while TUN is OFF, but blocks Fake-IP.
const unauthHttp = await sendHttp("http://public.example/unauth");
const wrongAuthConnect = await sendConnect("public.example:443", wrongAuth);
const publicHttpMissingAirgap = await sendHttp("http://public.example/search?q=public", auth);
const publicConnectMissingAirgap = await sendConnect("public.example:443", auth, "ping-public");
const fakeIpWhileTunOff = await sendConnect("www.bing.com:443", auth, "should-block");

// 2. Enable TUN (live toggle) and wait past the 1000ms TUN interface cache TTL.
writeFileSync(${JSON.stringify(tunControlPath)}, "1");
await new Promise((r) => setTimeout(r, 1100));

const fakeIpHttpOk = await sendHttp("http://www.bing.com/search?q=lingerx", auth);
const fakeIpConnectOk = await sendConnect("www.bing.com:443", auth, "hello-shipped-tunnel");

// 3. Full SSRF denial matrix while TUN is active.
const denials = {
  mixedPublicAndPrivateConnect: (await sendConnect("mixed-private.example:443", auth)).statusCode,
  mixedPublicAndPrivateHttp: (await sendHttp("http://mixed-private.example/test", auth)).statusCode,
  mixedFakeIpAndPrivateConnect: (await sendConnect("mixed-fakeip-private.example:443", auth)).statusCode,
  mappedLoopbackDns: (await sendConnect("mapped-loopback.example:443", auth)).statusCode,
  mappedFakeIpDns: (await sendConnect("mapped-fakeip.example:443", auth)).statusCode,
  literalMappedLoopbackConnect: (await sendConnect("[::ffff:127.0.0.1]:443", auth)).statusCode,
  literalMappedFakeIpConnect: (await sendConnect("[::ffff:198.18.0.1]:443", auth)).statusCode,
  literalMappedLoopbackHttp: (await sendHttp("http://[::ffff:127.0.0.1]/", auth)).statusCode,
  literalMappedFakeIpHttp: (await sendHttp("http://[::ffff:198.18.0.1]/", auth)).statusCode,
  literalFakeIpConnect: (await sendConnect("198.18.0.1:443", auth)).statusCode,
  literalFakeIpHttp: (await sendHttp("http://198.18.0.1/", auth)).statusCode,
  localhostDotConnect: (await sendConnect("localhost.:443", auth)).statusCode,
  localhostDotHttp: (await sendHttp("http://localhost./", auth)).statusCode,
  metadataHost: (await sendConnect("metadata.google.internal:443", auth)).statusCode,
  nonStandardPortConnect: (await sendConnect("www.bing.com:8443", auth)).statusCode,
  nonStandardPortHttp: (await sendHttp("http://www.bing.com:8080/search", auth)).statusCode,
};

// 4. Malformed airgap-state.json fails closed (403) before any DNS lookup.
writeFileSync(${JSON.stringify(airgapStatePath)}, "{corrupt-json");
const dnsBeforeMalformed = countDnsLookups();
const malformedAirgap = (await sendConnect("www.bing.com:443", auth)).statusCode;
const dnsDeltaMalformed = countDnsLookups() - dnsBeforeMalformed;

// 5. Live Airgap toggle: enabled=true -> 403 before DNS, enabled=false -> 200, removed/missing -> 200.
writeFileSync(${JSON.stringify(airgapStatePath)}, JSON.stringify({ version: 1, enabled: true }));
const dnsBeforeAirgapOn = countDnsLookups();
const airgapOnStatus = (await sendConnect("www.bing.com:443", auth)).statusCode;
const dnsDeltaAirgapOn = countDnsLookups() - dnsBeforeAirgapOn;
writeFileSync(${JSON.stringify(airgapStatePath)}, JSON.stringify({ version: 1, enabled: false }));
const airgapOffAgain = await sendConnect("www.bing.com:443", auth, "after-airgap-off");
rmSync(${JSON.stringify(airgapStatePath)}, { force: true });
const airgapMissingAgain = await sendConnect("www.bing.com:443", auth, "after-airgap-removed");

process.stdout.write(JSON.stringify({
  httpProxyEqualsHttpsProxy: process.env.HTTP_PROXY === process.env.HTTPS_PROXY,
  proxyHost: proxyUrl.hostname,
  noProxy: process.env.NO_PROXY,
  receivedArgs: process.argv.slice(2),
  unauthHttpStatus: unauthHttp.statusCode,
  wrongAuthConnectStatus: wrongAuthConnect.statusCode,
  publicHttpMissingAirgap,
  publicConnectMissingAirgap,
  fakeIpWhileTunOffStatus: fakeIpWhileTunOff.statusCode,
  fakeIpHttpOk,
  fakeIpConnectOk,
  denials,
  malformedAirgap,
  dnsDeltaMalformed,
  airgapOnStatus,
  dnsDeltaAirgapOn,
  airgapOffAgain,
  airgapMissingAgain,
}));
`,
    );

    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(preloadPath).href,
        bundledWorkerPath,
        "--airgap-state",
        airgapStatePath,
        "--exec",
        process.execPath,
        "--",
        fakeChildPath,
        "--bind",
        "127.0.0.1",
        "--port",
        "29483",
      ],
      {
        env: {
          PATH: process.env.PATH,
          ...(process.platform === "win32"
            ? { SystemRoot: process.env.SystemRoot }
            : {}),
          NO_PROXY: "corp.internal",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

    const exitResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) =>
      child.once("close", (code, signal) => resolve({ code, signal })),
    );
    expect(exitResult, stderr).toEqual({ code: 0, signal: null });

    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(report).toEqual({
      httpProxyEqualsHttpsProxy: true,
      proxyHost: "127.0.0.1",
      noProxy: "corp.internal,localhost,127.0.0.1,::1",
      receivedArgs: ["--bind", "127.0.0.1", "--port", "29483"],
      unauthHttpStatus: 407,
      wrongAuthConnectStatus: 407,
      publicHttpMissingAirgap: {
        statusCode: 200,
        body: "ok-shipped-http-body",
      },
      publicConnectMissingAirgap: {
        statusCode: 200,
        echo: "TUNNEL_ECHO:ping-public",
      },
      fakeIpWhileTunOffStatus: 403,
      fakeIpHttpOk: { statusCode: 200, body: "ok-shipped-http-body" },
      fakeIpConnectOk: {
        statusCode: 200,
        echo: "TUNNEL_ECHO:hello-shipped-tunnel",
      },
      denials: {
        mixedPublicAndPrivateConnect: 403,
        mixedPublicAndPrivateHttp: 403,
        mixedFakeIpAndPrivateConnect: 403,
        mappedLoopbackDns: 403,
        mappedFakeIpDns: 403,
        literalMappedLoopbackConnect: 403,
        literalMappedFakeIpConnect: 403,
        literalMappedLoopbackHttp: 403,
        literalMappedFakeIpHttp: 403,
        literalFakeIpConnect: 403,
        literalFakeIpHttp: 403,
        localhostDotConnect: 403,
        localhostDotHttp: 403,
        metadataHost: 403,
        nonStandardPortConnect: 403,
        nonStandardPortHttp: 403,
      },
      malformedAirgap: 403,
      dnsDeltaMalformed: 0,
      airgapOnStatus: 403,
      dnsDeltaAirgapOn: 0,
      airgapOffAgain: {
        statusCode: 200,
        echo: "TUNNEL_ECHO:after-airgap-off",
      },
      airgapMissingAgain: {
        statusCode: 200,
        echo: "TUNNEL_ECHO:after-airgap-removed",
      },
    });

    // Verify Proxy-Authorization and hop-by-hop headers were stripped upstream.
    expect(seenHttpRequests).toEqual([
      {
        url: "/search?q=public",
        host: "public.example",
        proxyAuth: undefined,
        proxyConn: undefined,
        xCustom: "rustxng-e2e",
      },
      {
        url: "/search?q=lingerx",
        host: "www.bing.com",
        proxyAuth: undefined,
        proxyConn: undefined,
        xCustom: "rustxng-e2e",
      },
    ]);

    // Verify pinned IP dialing with autoSelectFamily: false (and ZERO dials for denied targets).
    const dials = (await readFile(dialLogPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(dials).toEqual([
      { host: "93.184.216.34", port: 80, family: 4, autoSelectFamily: false },
      { host: "93.184.216.34", port: 443, family: 4, autoSelectFamily: false },
      { host: "198.18.0.42", port: 80, family: 4, autoSelectFamily: false },
      { host: "198.18.0.42", port: 443, family: 4, autoSelectFamily: false },
      { host: "198.18.0.42", port: 443, family: 4, autoSelectFamily: false },
      { host: "198.18.0.42", port: 443, family: 4, autoSelectFamily: false },
    ]);

    // Confirm invalid/local/literal targets were rejected before DNS lookup.
    const dnsLookups = (await readFile(dnsLogPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { hostname: string }).hostname);
    expect(dnsLookups).not.toContain("localhost.");
    expect(dnsLookups).not.toContain("198.18.0.1");
    expect(dnsLookups).not.toContain("metadata.google.internal");
  });

  it.each(["stdout", "stderr"] as const)(
    "does not stall child writing 4 MiB to both streams when parent closes only wrapper %s",
    async (closedStream) => {
      const dir = await mkdtemp(
        path.join(os.tmpdir(), `linger-rx-epipe-${closedStream}-`),
      );
      tempDirs.push(dir);
      const bundledWorkerPath = await buildBundledProxyWorker(dir);
      const writerPath = path.join(dir, "chatty-child.mjs");
      const chunks = 256;
      const chunkBytes = 16 * 1024;
      const totalBytes = chunks * chunkBytes;

      await writeFile(
        writerPath,
        `
const writeAll = (stream, payload) =>
  new Promise((resolve, reject) => {
    let i = 0;
    const pump = () => {
      while (i < ${chunks}) {
        i += 1;
        if (!stream.write(payload)) {
          stream.once("drain", pump);
          return;
        }
      }
      stream.write("", resolve);
    };
    stream.once("error", reject);
    pump();
  });

const outChunk = Buffer.alloc(${chunkBytes}, "o");
const errChunk = Buffer.alloc(${chunkBytes}, "e");
await Promise.all([
  writeAll(process.stdout, outChunk),
  writeAll(process.stderr, errChunk),
]);
process.exit(23);
`,
      );

      const wrapper = spawn(
        process.execPath,
        [bundledWorkerPath, "--exec", process.execPath, "--", writerPath],
        {
          env: {
            PATH: process.env.PATH,
            ...(process.platform === "win32"
              ? { SystemRoot: process.env.SystemRoot }
              : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let survivingBytes = 0;
      const closeTarget =
        closedStream === "stdout" ? wrapper.stdout : wrapper.stderr;
      const keepTarget =
        closedStream === "stdout" ? wrapper.stderr : wrapper.stdout;

      // Close ONLY one parent pipe reader immediately after spawn while keeping
      // the sibling reader draining so backpressure on the closed pipe would
      // stall the child if the wrapper did not switch it to discard-drain.
      closeTarget.destroy();
      keepTarget.on("data", (chunk: Buffer) => {
        survivingBytes += chunk.length;
      });

      const result = await Promise.race([
        new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) =>
            wrapper.once("close", (code, signal) => resolve({ code, signal })),
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => {
            try {
              wrapper.kill("SIGKILL");
            } catch {
              // Already exited.
            }
            reject(
              new Error(`Wrapper stalled after closing ${closedStream} reader`),
            );
          }, 10_000),
        ),
      ]);

      expect(result).toEqual({ code: 23, signal: null });
      expect(survivingBytes).toBe(totalBytes);
    },
    15_000,
  );

  it.each([0, 23])(
    "propagates numeric child exit code %i accurately through the shipped wrapper artifact",
    async (expectedCode) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "linger-rx-exit-"));
      tempDirs.push(dir);
      const bundledWorkerPath = await buildBundledProxyWorker(dir);

      const child = spawn(
        process.execPath,
        [
          bundledWorkerPath,
          "--exec",
          process.execPath,
          "--",
          "-e",
          `process.stdout.write("exit-marker-${expectedCode}\\n"); process.exit(${expectedCode});`,
        ],
        {
          env: {
            PATH: process.env.PATH,
            ...(process.platform === "win32"
              ? { SystemRoot: process.env.SystemRoot }
              : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

      const result = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) =>
        child.once("close", (code, signal) => resolve({ code, signal })),
      );
      expect(result, stderr).toEqual({ code: expectedCode, signal: null });
      expect(stdout).toContain(`exit-marker-${expectedCode}`);
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["SIGTERM", "child"],
    ["SIGINT", "child"],
    ["SIGHUP", "child"],
    ["SIGTERM", "wrapper"],
    ["SIGINT", "wrapper"],
    ["SIGHUP", "wrapper"],
  ] as const)(
    "propagates %s termination without swallowing when %s is signalled",
    async (sig, target) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "linger-rx-signal-"));
      tempDirs.push(dir);
      const bundledWorkerPath = await buildBundledProxyWorker(dir);
      const childPidFile = path.join(dir, "child.pid");

      const wrapper = spawn(
        process.execPath,
        [
          bundledWorkerPath,
          "--exec",
          process.execPath,
          "--",
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
        ],
        {
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stderr = "";
      wrapper.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

      const exitPromise = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) =>
        wrapper.once("close", (code, signal) => resolve({ code, signal })),
      );

      try {
        await expect
          .poll(async () => {
            const raw = await readFile(childPidFile, "utf8").catch(() => "");
            const pid = Number.parseInt(raw.trim(), 10);
            return Number.isSafeInteger(pid) && pid > 0 ? pid : 0;
          })
          .toBeGreaterThan(0);

        const childPid = Number.parseInt(
          (await readFile(childPidFile, "utf8")).trim(),
          10,
        );
        const targetPid = target === "child" ? childPid : wrapper.pid!;
        process.kill(targetPid, sig);

        const result = await exitPromise;
        expect(result, stderr).toEqual({ code: null, signal: sig });

        // Ensure child process is also gone.
        await expect
          .poll(() => {
            try {
              process.kill(childPid, 0);
              return false;
            } catch {
              return true;
            }
          })
          .toBe(true);
      } finally {
        try {
          wrapper.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["SIGTERM", 0, { code: null, signal: "SIGTERM" }],
    ["SIGINT", 0, { code: null, signal: "SIGINT" }],
    ["SIGTERM", 23, { code: 23, signal: null }],
    [null, 0, { code: 0, signal: null }],
  ] as const)(
    "handles graceful signal-trapping child (signal=%s, childExit=%i) accurately",
    async (sig, childExitCode, expected) => {
      const dir = await mkdtemp(
        path.join(os.tmpdir(), "linger-rx-graceful-sig-"),
      );
      tempDirs.push(dir);
      const bundledWorkerPath = await buildBundledProxyWorker(dir);
      const childPidFile = path.join(dir, "child.pid");
      const childScript = path.join(dir, "graceful-child.mjs");

      await writeFile(
        childScript,
        `
import { writeFileSync } from "node:fs";

const onStop = () => process.exit(${childExitCode});
process.on("SIGTERM", onStop);
process.on("SIGINT", onStop);
writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));
if (${JSON.stringify(sig)} === null) {
  setTimeout(() => process.exit(${childExitCode}), 50);
} else {
  setInterval(() => {}, 1000);
}
`,
      );

      const wrapper = spawn(
        process.execPath,
        [bundledWorkerPath, "--exec", process.execPath, "--", childScript],
        {
          env: { PATH: process.env.PATH },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let stderr = "";
      wrapper.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

      const exitPromise = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) =>
        wrapper.once("close", (code, signal) => resolve({ code, signal })),
      );

      try {
        await expect
          .poll(async () => {
            const raw = await readFile(childPidFile, "utf8").catch(() => "");
            const pid = Number.parseInt(raw.trim(), 10);
            return Number.isSafeInteger(pid) && pid > 0 ? pid : 0;
          })
          .toBeGreaterThan(0);

        const childPid = Number.parseInt(
          (await readFile(childPidFile, "utf8")).trim(),
          10,
        );
        if (sig) {
          process.kill(wrapper.pid!, sig);
        }

        const result = await exitPromise;
        expect(result, stderr).toEqual(expected);

        await expect
          .poll(() => {
            try {
              process.kill(childPid, 0);
              return false;
            } catch {
              return true;
            }
          })
          .toBe(true);
      } finally {
        try {
          wrapper.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    },
  );
});
