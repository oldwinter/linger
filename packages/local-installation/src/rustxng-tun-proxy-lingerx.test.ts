import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildRustXNGTunProxyWrapperSource,
  createRustXNGTunProxyServer,
  hasActiveTunFakeIpInterface,
  hasConfiguredHttpProxy,
  isAirgapActiveForRustXNG,
  isPublicUnicastIp,
  isTunFakeIpv4Address,
  isValidPublicHostname,
  resolveAirgapStatePath,
  resolveAllowedTargetIps,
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
      "sub.localhost",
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

  it("resolves airgap state path and detects configured HTTP proxies", () => {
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
  });

  it("gates 198.18.0.0/15 DNS resolution behind active TUN, valid public hostname, and non-airgap", async () => {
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

    // Local echo server standing in for the upstream search engine behind TUN.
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
    const unauth = await sendRawConnect(proxy.port, "www.bing.com:443");
    expect(unauth.statusCode).toBe(407);

    // 2. Wrong password is rejected with 407.
    const wrongAuth = await sendRawConnect(
      proxy.port,
      "www.bing.com:443",
      `Basic ${Buffer.from("linger:wrong").toString("base64")}`,
    );
    expect(wrongAuth.statusCode).toBe(407);

    // 3. With TUN OFF, Fake-IP 198.18.0.42 is rejected with 403.
    const tunOffRes = await sendRawConnect(
      proxy.port,
      "www.bing.com:443",
      authHeader,
    );
    expect(tunOffRes.statusCode).toBe(403);
    expect(dialedTargets).toEqual([]);

    // 4. Toggle TUN ON dynamically: www.bing.com -> 198.18.0.42 succeeds!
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

    // 5. Real SSRF targets stay 100% blocked even while TUN is active.
    for (const target of [
      "evil-ssrf.example:443",
      "loopback-rebind.example:443",
      "198.18.0.42:443",
      "127.0.0.1:443",
      "metadata.google.internal:443",
      "www.bing.com:8443",
      "www.bing.com:22",
    ]) {
      const res = await sendRawConnect(proxy.port, target, authHeader);
      expect(res.statusCode, target).toBe(403);
    }
    expect(dialedTargets).toEqual(["198.18.0.42:443"]);

    // 6. Toggle Air-Gapped Mode ON dynamically: immediately blocks before DNS lookup!
    await writeFile(
      airgapStatePath,
      JSON.stringify({ version: 1, enabled: true }),
    );
    lookupMock.mockClear();
    const airgapRes = await sendRawConnect(
      proxy.port,
      "www.bing.com:443",
      authHeader,
    );
    expect(airgapRes.statusCode).toBe(403);
    expect(lookupMock).not.toHaveBeenCalled();

    // 7. Toggle Airgap OFF and TUN OFF: Fake-IP is rejected again.
    await writeFile(
      airgapStatePath,
      JSON.stringify({ version: 1, enabled: false }),
    );
    tunActive = false;
    const tunOffAgain = await sendRawConnect(
      proxy.port,
      "www.bing.com:443",
      authHeader,
    );
    expect(tunOffAgain.statusCode).toBe(403);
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

    const unauth = await sendProxyHttpGet(
      proxy.port,
      "http://www.bing.com/search?q=test",
    );
    expect(unauth.statusCode).toBe(407);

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

    // Literal IP and disallowed port stay blocked.
    const literalRes = await sendProxyHttpGet(
      proxy.port,
      "http://198.18.0.88/search",
      authHeader,
    );
    expect(literalRes.statusCode).toBe(403);

    const badPortRes = await sendProxyHttpGet(
      proxy.port,
      "http://www.bing.com:8080/search",
      authHeader,
    );
    expect(badPortRes.statusCode).toBe(403);
  });

  it("spawns the generated rustxng-tun-proxy.mjs wrapper, injects loopback proxy env, enforces auth/SSRF/Airgap, and exits cleanly", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "linger-rx-wrapper-"));
    tempDirs.push(dir);
    const wrapperPath = path.join(dir, "rustxng-tun-proxy.mjs");
    const fakeChildPath = path.join(dir, "fake-rustxng.mjs");
    const airgapStatePath = path.join(dir, "airgap-state.json");

    await writeFile(wrapperPath, buildRustXNGTunProxyWrapperSource(), {
      mode: 0o600,
    });
    await writeFile(
      airgapStatePath,
      JSON.stringify({ version: 1, enabled: false }),
    );
    await writeFile(
      fakeChildPath,
      `
import net from "node:net";
import { writeFileSync } from "node:fs";

const proxyUrl = new URL(process.env.HTTPS_PROXY);
const auth = "Basic " + Buffer.from(proxyUrl.username + ":" + proxyUrl.password).toString("base64");
const sendConnect = (authority, withAuth) =>
  new Promise((resolve, reject) => {
    const s = net.connect(Number(proxyUrl.port), proxyUrl.hostname, () => {
      s.write(
        "CONNECT " + authority + " HTTP/1.1\\r\\n" +
        "Host: " + authority + "\\r\\n" +
        (withAuth ? "Proxy-Authorization: " + auth + "\\r\\n" : "") +
        "\\r\\n"
      );
    });
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("utf8");
      if (!buf.includes("\\r\\n\\r\\n")) return;
      s.destroy();
      const m = /^HTTP\\/1\\.1 (\\d{3})/.exec(buf);
      resolve(m ? Number(m[1]) : 0);
    });
    s.on("error", reject);
  });

const unauthStatus = await sendConnect("www.bing.com:443", false);
const loopbackStatus = await sendConnect("127.0.0.1:443", true);
const metadataStatus = await sendConnect("metadata.google.internal:443", true);
const fakeIpLiteralStatus = await sendConnect("198.18.0.1:443", true);
writeFileSync(${JSON.stringify(airgapStatePath)}, JSON.stringify({ version: 1, enabled: true }));
const airgapStatus = await sendConnect("www.bing.com:443", true);

process.stdout.write(JSON.stringify({
  httpProxyEqualsHttpsProxy: process.env.HTTP_PROXY === process.env.HTTPS_PROXY,
  proxyHost: proxyUrl.hostname,
  noProxy: process.env.NO_PROXY,
  receivedArgs: process.argv.slice(2),
  unauthStatus,
  loopbackStatus,
  metadataStatus,
  fakeIpLiteralStatus,
  airgapStatus,
}));
`,
    );

    const child = spawn(
      process.execPath,
      [
        wrapperPath,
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
          NO_PROXY: "corp.internal",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));

    const exitCode = await new Promise<number | null>((resolve) =>
      child.once("exit", resolve),
    );
    expect(exitCode, stderr).toBe(0);
    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(report).toEqual({
      httpProxyEqualsHttpsProxy: true,
      proxyHost: "127.0.0.1",
      noProxy: "corp.internal,localhost,127.0.0.1,::1",
      receivedArgs: ["--bind", "127.0.0.1", "--port", "29483"],
      unauthStatus: 407,
      loopbackStatus: 403,
      metadataStatus: 403,
      fakeIpLiteralStatus: 403,
      airgapStatus: 403,
    });
  });
});
