import { describe, expect, it, vi } from "vitest";

import {
  type ChromiumProxyConfig,
  type ProxyFetchSession,
  chromiumProxyConfigFromEnv,
  createProxiedFetch,
  detectSystemProxyConfig,
  openDaemonProxy,
  parseLinuxGnomeProxyMode,
  parseMacScutilProxyState,
  parseWindowsDefaultConnectionSettingsState,
  parseWindowsInternetSettingsProxyState,
  proxyUrlFromResolution,
  shouldOpenDaemonProxy,
  systemProxy,
} from "./system-proxy.js";

describe("system proxy", () => {
  it.each([
    ["PROXY 127.0.0.1:7890", "http://127.0.0.1:7890"],
    // A PAC answer: Chromium's first choice wins.
    [
      "PROXY proxy.corp:8080; PROXY backup:8080; DIRECT",
      "http://proxy.corp:8080",
    ],
    ["HTTPS secure.corp:443", "https://secure.corp:443"],
    ["PROXY [::1]:7890", "http://[::1]:7890"],
    ["DIRECT", undefined],
    ["DIRECT; PROXY 127.0.0.1:7890", undefined],
    ["SOCKS5 127.0.0.1:7891", undefined],
    ["SOCKS5 127.0.0.1:7891; DIRECT", undefined],
    ["PROXY", undefined],
    ["", undefined],
  ])("reads %j as %s", (resolution, expected) => {
    expect(proxyUrlFromResolution(resolution)).toBe(expected);
  });

  it("keeps SOCKS routes scoped to the daemon relay", () => {
    expect(proxyUrlFromResolution("SOCKS5 proxy:1080; DIRECT", true)).toBe(
      "socks5h://proxy:1080",
    );
    expect(proxyUrlFromResolution("SOCKS proxy:1080", true)).toBe(
      "socks4://proxy:1080",
    );
    expect(
      proxyUrlFromResolution("DIRECT; PROXY proxy:7890", true),
    ).toBeUndefined();
  });

  it("passes the system proxy under its own name", async () => {
    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890"),
    ).resolves.toEqual({
      env: { LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890" },
      source: "system",
    });
    await expect(systemProxy({}, async () => "DIRECT")).resolves.toEqual({
      env: {},
      source: "none",
    });
    await expect(systemProxy({}, undefined)).resolves.toEqual({
      env: {},
      source: "none",
    });
  });

  it("leaves a proxy set in the environment to win, without waiting on login shell or resolving", async () => {
    let asked = false;
    const resolve = async () => {
      asked = true;
      return "PROXY system:1";
    };
    const hangingShell = new Promise<Record<string, string> | undefined>(
      () => undefined,
    );
    for (const env of [
      { HTTPS_PROXY: "http://mine:2" },
      { https_proxy: "http://mine:2" },
    ])
      await expect(
        systemProxy(env, resolve, {
          loginShellEnv: hangingShell,
          loginShellTimeoutMs: 20,
        }),
      ).resolves.toEqual({
        env: {},
        source: "environment",
      });
    expect(asked).toBe(false);
  });

  it("inherits an HTTP/HTTPS proxy and NO_PROXY from loginShellEnv ahead of Chromium", async () => {
    let asked = false;
    const resolve = async () => {
      asked = true;
      return "PROXY system:1";
    };
    await expect(
      systemProxy({}, resolve, {
        loginShellEnv: Promise.resolve({
          HTTPS_PROXY: " http://127.0.0.1:7890 ",
          NO_PROXY: "corp.example, .internal, corp.example",
        }),
      }),
    ).resolves.toEqual({
      env: {
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
        LINGER_SYSTEM_NO_PROXY: "corp.example,.internal",
      },
      source: "login shell",
    });
    expect(asked).toBe(false);

    await expect(
      systemProxy({}, resolve, {
        loginShellEnv: Promise.resolve({
          https_proxy: "https://secure.corp:8443",
          no_proxy: "local.corp",
        }),
      }),
    ).resolves.toEqual({
      env: {
        LINGER_SYSTEM_HTTPS_PROXY: "https://secure.corp:8443",
        LINGER_SYSTEM_NO_PROXY: "local.corp",
      },
      source: "login shell",
    });
    expect(asked).toBe(false);
  });

  it("skips SOCKS5 and invalid login-shell proxies and falls through to Chromium", async () => {
    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890", {
        loginShellEnv: Promise.resolve({
          HTTPS_PROXY: "socks5://127.0.0.1:7891",
          NO_PROXY: "corp.example",
        }),
      }),
    ).resolves.toEqual({
      env: {
        LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890",
        LINGER_SYSTEM_NO_PROXY: "corp.example",
      },
      source: "system",
    });

    await expect(
      systemProxy({}, async () => "DIRECT", {
        loginShellEnv: Promise.resolve({
          https_proxy: "socks5h://127.0.0.1:7891",
        }),
      }),
    ).resolves.toEqual({
      env: {},
      source: "none",
    });

    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890", {
        loginShellEnv: Promise.resolve({
          HTTPS_PROXY: "not-a-valid-proxy",
        }),
      }),
    ).resolves.toEqual({
      env: { LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890" },
      source: "system",
    });
  });

  it("falls back to Chromium resolveProxy when loginShellEnv hangs or rejects", async () => {
    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890", {
        loginShellEnv: new Promise(() => undefined),
        loginShellTimeoutMs: 20,
      }),
    ).resolves.toEqual({
      env: { LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890" },
      source: "system",
    });

    await expect(
      systemProxy({}, async () => "PROXY 127.0.0.1:7890", {
        loginShellEnv: Promise.reject(new Error("shell failed")),
      }),
    ).resolves.toEqual({
      env: { LINGER_SYSTEM_HTTPS_PROXY: "http://127.0.0.1:7890" },
      source: "system",
    });
  });

  it("gives up on a resolver that fails or hangs", async () => {
    await expect(
      systemProxy({}, () => Promise.reject(new Error("no session"))),
    ).resolves.toEqual({ env: {}, source: "unavailable" });
    await expect(
      systemProxy({}, () => new Promise<string>(() => undefined), {
        timeoutMs: 20,
      }),
    ).resolves.toEqual({ env: {}, source: "unavailable" });
  });

  it("keeps explicit proxy settings ahead of system routing", async () => {
    const resolve = vi.fn(async () => "PROXY proxy.example:7890");
    for (const name of ["Https_Proxy", "https_proxy", "ALL_PROXY"]) {
      expect(
        await openDaemonProxy({ [name]: "http://explicit:1" }, resolve, []),
      ).toEqual({
        env: {},
        source: "environment",
      });
    }
    expect(resolve).not.toHaveBeenCalled();
  });

  it("preserves HTTP and NO_PROXY overrides and only bypasses direct service hosts", async () => {
    const resolve = vi.fn(async (url: string) =>
      url.includes("cloud.") ? "PROXY example:8888" : "DIRECT",
    );
    const proxy = await openDaemonProxy(
      {
        HTTP_PROXY: "http://explicit:1",
        no_proxy: "intranet.corp",
        LINGER_SYSTEM_HTTPS_PROXY: "http://stale:1",
        LINGER_SYSTEM_NO_PROXY: "stale.example",
      },
      resolve,
      [
        "ws://127.0.0.1:3000/v1/runner-gateway",
        "https://linger.corp.internal",
        "wss://cloud.linger.example/v1/runner-gateway",
      ],
    );
    try {
      expect(proxy.env.HTTP_PROXY).toBeUndefined();
      expect(proxy.env.HTTPS_PROXY).toBeUndefined();
      expect(proxy.env.LINGER_RUNTIME_HTTP_PROXY).toBeUndefined();
      expect(new URL(proxy.env.LINGER_RUNTIME_HTTPS_PROXY!).hostname).toBe(
        "127.0.0.1",
      );
      expect(proxy.env.no_proxy).toBe(
        "intranet.corp,localhost,127.0.0.1,::1,linger.corp.internal",
      );
      expect(resolve).toHaveBeenCalledTimes(3);
      expect(resolve).not.toHaveBeenCalledWith(
        expect.stringContaining("127.0.0.1"),
      );
    } finally {
      proxy.close?.();
    }
  });

  it("always bypasses Tailscale and private LAN hosts in directUrls", async () => {
    const seenUrls: string[] = [];
    const proxy = await openDaemonProxy(
      {},
      async (url) => {
        seenUrls.push(url);
        return "PROXY 127.0.0.1:7890";
      },
      [
        "ws://100.64.12.34:48220/v1/runner-gateway",
        "http://mac-mini.tail1234.ts.net:48220",
        "ws://192.168.1.20:48220/v1/runner-gateway",
        "http://mac-mini.local:48220",
      ],
    );
    try {
      expect(proxy.env.NO_PROXY).toBe(
        "localhost,127.0.0.1,::1,100.64.12.34,mac-mini.tail1234.ts.net,192.168.1.20,mac-mini.local",
      );
      expect(
        seenUrls.some(
          (url) =>
            url.includes("100.64.12.34") ||
            url.includes("ts.net") ||
            url.includes("192.168.1.20") ||
            url.includes("mac-mini.local"),
        ),
      ).toBe(false);
    } finally {
      proxy.close?.();
    }
  });

  it("skips binding a loopback relay when all probes and OS config are strictly DIRECT", async () => {
    const seenUrls: string[] = [];
    const resolve = vi.fn(async (url: string) => {
      seenUrls.push(url);
      return "DIRECT";
    });
    const proxy = await openDaemonProxy(
      {},
      resolve,
      ["wss://gateway.linger.example/v1/runner-gateway"],
      250,
      { detectOsProxyConfig: async () => "none" },
    );
    expect(proxy.source).toBe("system");
    expect(proxy.close).toBeUndefined();
    expect(proxy.env).toEqual({});
    expect(seenUrls).toContain("https://api.openai.com");
    expect(seenUrls).toContain("https://api.anthropic.com");
    expect(seenUrls).toContain("https://generativelanguage.googleapis.com");
    expect(seenUrls).toContain("http://example.com");
    await expect(
      shouldOpenDaemonProxy({}, async () => "DIRECT", [], 250, {
        detectOsProxyConfig: async () => "none",
      }),
    ).resolves.toBe("direct");
  });

  it("fails closed and opens loopback relay on destination-specific PAC, fallback proxy, SOCKS, probe failure, or OS proxy config", async () => {
    const cases: Array<{
      readonly name: string;
      readonly env?: Record<string, string>;
      readonly resolve: (url: string) => Promise<string>;
      readonly detectOsProxyConfig?: () => Promise<
        "none" | "configured" | "unknown"
      >;
    }> = [
      {
        name: "PAC proxies only api.anthropic.com while gateway and Soniox are DIRECT",
        resolve: async (url) =>
          url.includes("anthropic.com") ? "PROXY 127.0.0.1:7890" : "DIRECT",
      },
      {
        name: "PAC returns DIRECT with proxy fallback",
        resolve: async (url) =>
          url.includes("openai.com")
            ? "DIRECT; PROXY 127.0.0.1:7890"
            : "DIRECT",
      },
      {
        name: "SOCKS5 on external target",
        resolve: async (url) =>
          url.includes("example.com") ? "SOCKS5 127.0.0.1:7891" : "DIRECT",
      },
      {
        name: "external probe rejects",
        resolve: async (url) => {
          if (url.includes("googleapis.com")) throw new Error("pac failure");
          return "DIRECT";
        },
      },
      {
        name: "external probe times out",
        resolve: (url) =>
          url.includes("openai.com")
            ? new Promise<string>(() => undefined)
            : Promise.resolve("DIRECT"),
      },
      {
        name: "OS config reports configured (private-host PAC)",
        resolve: async () => "DIRECT",
        detectOsProxyConfig: async () => "configured",
      },
      {
        name: "OS config reports unknown",
        resolve: async () => "DIRECT",
        detectOsProxyConfig: async () => "unknown",
      },
      {
        name: "AUTO_PROXY env set",
        env: { AUTO_PROXY: "http://pac.corp/proxy.pac" },
        resolve: async () => "DIRECT",
      },
    ];

    for (const tc of cases) {
      const proxy = await openDaemonProxy(
        tc.env ?? {},
        tc.resolve,
        ["wss://gateway.linger.example/v1/runner-gateway"],
        30,
        tc.detectOsProxyConfig
          ? { detectOsProxyConfig: tc.detectOsProxyConfig }
          : undefined,
      );
      try {
        expect(proxy.close, tc.name).toBeTypeOf("function");
        expect(proxy.env.LINGER_RUNTIME_HTTPS_PROXY, tc.name).toMatch(
          /^http:\/\/linger:[^@]+@127\.0\.0\.1:\d+$/,
        );
      } finally {
        proxy.close?.();
      }
    }
  });

  it("parses macOS scutil, Windows WinINET registry, and Linux GNOME proxy states fail-closed", async () => {
    expect(
      parseMacScutilProxyState(
        "<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  ProxyAutoConfigEnable : 0\n  ProxyAutoDiscoveryEnable : 0\n  SOCKSEnable : 0\n}\n",
      ),
    ).toBe("none");
    expect(
      parseMacScutilProxyState(
        "<dictionary> {\n  HTTPEnable : 0\n  __SCOPED__ : {\n    en0 : {\n      ProxyAutoConfigEnable : 1\n    }\n  }\n}\n",
      ),
    ).toBe("configured");
    expect(parseMacScutilProxyState("unexpected")).toBe("unknown");

    expect(
      parseWindowsInternetSettingsProxyState(
        "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n    ProxyEnable    REG_DWORD    0x0\n",
      ),
    ).toBe("none");
    expect(
      parseWindowsInternetSettingsProxyState(
        "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n    ProxyEnable    REG_DWORD    0x1\n",
      ),
    ).toBe("configured");
    expect(
      parseWindowsInternetSettingsProxyState(
        "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n    ProxyEnable    REG_DWORD    0x0\n    AutoConfigURL    REG_SZ    http://pac.corp/proxy.pac\n",
      ),
    ).toBe("configured");
    expect(
      parseWindowsInternetSettingsProxyState(
        "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n    ProxyEnable    REG_DWORD    0x0\n    AutoDetect    REG_DWORD    0x1\n",
      ),
    ).toBe("configured");
    expect(parseWindowsInternetSettingsProxyState("invalid")).toBe("unknown");

    // WinINET DefaultConnectionSettings byte offset 8 flags (little-endian uint32).
    const connOutput = (flagHex: string) =>
      `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections\n    DefaultConnectionSettings    REG_BINARY    4600000002000000${flagHex}00000000000000\n`;
    expect(parseWindowsDefaultConnectionSettingsState(connOutput("01"))).toBe(
      "none",
    );
    for (const activeFlag of ["09", "08", "05", "03"]) {
      expect(
        parseWindowsDefaultConnectionSettingsState(connOutput(activeFlag)),
        `flag 0x${activeFlag}`,
      ).toBe("configured");
    }
    expect(parseWindowsDefaultConnectionSettingsState("missing value")).toBe(
      "unknown",
    );
    expect(
      parseWindowsDefaultConnectionSettingsState(
        "    DefaultConnectionSettings    REG_BINARY    4600000002000000\n",
      ),
    ).toBe("unknown");
    expect(
      parseWindowsDefaultConnectionSettingsState(
        "    DefaultConnectionSettings    REG_BINARY    460000000200000001Z\n",
      ),
    ).toBe("unknown");

    expect(parseLinuxGnomeProxyMode("'none'\n")).toBe("none");
    expect(parseLinuxGnomeProxyMode("'manual'\n")).toBe("configured");
    expect(parseLinuxGnomeProxyMode("'auto'\n")).toBe("configured");
    expect(parseLinuxGnomeProxyMode("weird")).toBe("unknown");

    // End-to-end Windows detectSystemProxyConfig + shouldOpenDaemonProxy fail-closed WPAD checks.
    const winDirectBase =
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n    ProxyEnable    REG_DWORD    0x0\n    AutoDetect    REG_DWORD    0x0\n";
    const winAutoDetectBase =
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n    ProxyEnable    REG_DWORD    0x0\n    AutoDetect    REG_DWORD    0x1\n";

    // AutoDetect=1 short-circuits without needing Connections query -> relay.
    let autoDetectCalls = 0;
    await expect(
      shouldOpenDaemonProxy({}, async () => "DIRECT", [], 250, {
        detectOsProxyConfig: () =>
          detectSystemProxyConfig({
            platform: "win32",
            env: {},
            runCommand: async () => {
              autoDetectCalls += 1;
              return { ok: true, stdout: winAutoDetectBase };
            },
          }),
      }),
    ).resolves.toBe("relay");
    expect(autoDetectCalls).toBe(1);

    // ProxyEnable=0, AutoDetect=0, DefaultConnectionSettings flag=0x09 (WPAD) -> relay.
    await expect(
      shouldOpenDaemonProxy({}, async () => "DIRECT", [], 250, {
        detectOsProxyConfig: () =>
          detectSystemProxyConfig({
            platform: "win32",
            env: {},
            runCommand: async (_file, args) =>
              args.includes("DefaultConnectionSettings")
                ? { ok: true, stdout: connOutput("09") }
                : { ok: true, stdout: winDirectBase },
          }),
      }),
    ).resolves.toBe("relay");

    // ProxyEnable=0, AutoDetect=0, DefaultConnectionSettings flag=0x01 (DIRECT only) -> direct.
    await expect(
      shouldOpenDaemonProxy({}, async () => "DIRECT", [], 250, {
        detectOsProxyConfig: () =>
          detectSystemProxyConfig({
            platform: "win32",
            env: {},
            runCommand: async (_file, args) =>
              args.includes("DefaultConnectionSettings")
                ? { ok: true, stdout: connOutput("01") }
                : { ok: true, stdout: winDirectBase },
          }),
      }),
    ).resolves.toBe("direct");

    // Missing DefaultConnectionSettings or reg.exe error/timeout -> unknown -> relay.
    await expect(
      shouldOpenDaemonProxy({}, async () => "DIRECT", [], 250, {
        detectOsProxyConfig: () =>
          detectSystemProxyConfig({
            platform: "win32",
            env: {},
            runCommand: async (_file, args) =>
              args.includes("DefaultConnectionSettings")
                ? { ok: false, stdout: "" }
                : { ok: true, stdout: winDirectBase },
          }),
      }),
    ).resolves.toBe("relay");

    await expect(
      detectSystemProxyConfig({
        platform: "win32",
        env: {},
        runCommand: async () => ({ ok: false, stdout: "", code: "ETIMEDOUT" }),
      }),
    ).resolves.toBe("unknown");

    await expect(
      detectSystemProxyConfig({
        platform: "linux",
        env: {},
        runCommand: async () => ({ ok: false, stdout: "", code: "ENOENT" }),
      }),
    ).resolves.toBe("none");
    await expect(
      detectSystemProxyConfig({
        platform: "linux",
        env: {},
        runCommand: async () => ({ ok: false, stdout: "", code: "ETIMEDOUT" }),
      }),
    ).resolves.toBe("unknown");
    await expect(
      detectSystemProxyConfig({
        platform: "darwin",
        env: {},
        runCommand: async () => ({ ok: false, stdout: "" }),
      }),
    ).resolves.toBe("unknown");
  });
});

describe("chromiumProxyConfigFromEnv", () => {
  it("maps HTTP, HTTPS, and SOCKS5 proxies and merges NO_PROXY with loopback", () => {
    expect(
      chromiumProxyConfigFromEnv(
        {
          HTTPS_PROXY: "http://127.0.0.1:7890",
          HTTP_PROXY: "http://127.0.0.1:7892",
          NO_PROXY: "corp.example, ::1, fd00::/8, host.local:8080",
        },
        { NO_PROXY: "env.local" },
      ),
    ).toEqual({
      mode: "fixed_servers",
      proxyRules: "https=http://127.0.0.1:7890;http=http://127.0.0.1:7892",
      proxyBypassRules:
        "env.local,corp.example,[::1],fd00::/8,host.local:8080,localhost,127.0.0.1,<local>",
    });

    expect(
      chromiumProxyConfigFromEnv({
        https_proxy: "socks5h://127.0.0.1:7891",
      }),
    ).toEqual({
      mode: "fixed_servers",
      proxyRules: "https=socks5://127.0.0.1:7891",
      proxyBypassRules: "localhost,127.0.0.1,[::1],<local>",
    });
  });

  it("returns undefined without HTTPS proxy or for invalid/credentialed proxy URLs", () => {
    expect(chromiumProxyConfigFromEnv({})).toBeUndefined();
    expect(
      chromiumProxyConfigFromEnv({ HTTP_PROXY: "http://127.0.0.1:7890" }),
    ).toBeUndefined();
    expect(
      chromiumProxyConfigFromEnv({
        HTTPS_PROXY: "http://alice:secret@proxy.corp:8080",
      }),
    ).toBeUndefined();
    expect(
      chromiumProxyConfigFromEnv({ HTTPS_PROXY: "not-a-proxy" }),
    ).toBeUndefined();
  });
});

describe("createProxiedFetch", () => {
  it("uses defaultFetch (OS system proxy) when no env or login-shell proxy is set", async () => {
    const defaultFetch = vi.fn(async () => new Response("ok"));
    const createProxySession = vi.fn();
    const onResolved = vi.fn();
    const fetcher = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({}),
      defaultFetch,
      createProxySession,
      onResolved,
    });

    const response = await fetcher(new URL("https://github.com/test"));
    expect(await response.text()).toBe("ok");
    expect(createProxySession).not.toHaveBeenCalled();
    expect(defaultFetch).toHaveBeenCalledWith("https://github.com/test", {
      credentials: "omit",
    });
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onResolved.mock.calls[0]?.[0]?.source).toBe("system");
  });

  it("configures one isolated proxy session from loginShellEnv even under concurrent calls", async () => {
    const appliedConfigs: ChromiumProxyConfig[] = [];
    const sessionFetch = vi.fn(
      async (input: string | Request) =>
        new Response(typeof input === "string" ? input : input.url),
    );
    const proxySession: ProxyFetchSession = {
      setProxy: vi.fn(async (config) => {
        appliedConfigs.push(config);
      }),
      fetch: sessionFetch,
    };
    const defaultFetch = vi.fn(async () => new Response("default"));
    const createProxySession = vi.fn(() => proxySession);
    const onResolved = vi.fn();

    const fetcher = createProxiedFetch({
      env: {},
      loginShellEnv: Promise.resolve({
        https_proxy: "http://127.0.0.1:7890",
        no_proxy: "corp.example",
      }),
      defaultFetch,
      createProxySession,
      onResolved,
    });

    const [a, b] = await Promise.all([
      fetcher(new URL("https://github.com/manifest.json")),
      fetcher(new URL("https://github.com/manifest.json.sig")),
    ]);
    expect(await a.text()).toBe("https://github.com/manifest.json");
    expect(await b.text()).toBe("https://github.com/manifest.json.sig");
    expect(defaultFetch).not.toHaveBeenCalled();
    expect(createProxySession).toHaveBeenCalledTimes(1);
    expect(proxySession.setProxy).toHaveBeenCalledTimes(1);
    expect(appliedConfigs).toEqual([
      {
        mode: "fixed_servers",
        proxyRules: "https=http://127.0.0.1:7890",
        proxyBypassRules: "corp.example,localhost,127.0.0.1,[::1],<local>",
      },
    ]);
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(onResolved.mock.calls[0]?.[0]?.source).toBe("login shell");
  });

  it("prefers process.env proxy over loginShellEnv without waiting on a hanging shell", async () => {
    const proxySession: ProxyFetchSession = {
      setProxy: vi.fn(async () => undefined),
      fetch: vi.fn(async () => new Response("env-proxied")),
    };
    const fetcher = createProxiedFetch({
      env: { HTTPS_PROXY: "http://env-proxy:8080" },
      loginShellEnv: new Promise(() => undefined),
      loginShellTimeoutMs: 20,
      defaultFetch: vi.fn(async () => new Response("default")),
      createProxySession: () => proxySession,
    });

    const response = await fetcher("https://github.com/release");
    expect(await response.text()).toBe("env-proxied");
    expect(proxySession.setProxy).toHaveBeenCalledWith({
      mode: "fixed_servers",
      proxyRules: "https=http://env-proxy:8080",
      proxyBypassRules: "localhost,127.0.0.1,[::1],<local>",
    });
  });

  it("falls back to defaultFetch rather than loginShellEnv when process.env has a credentialed HTTPS_PROXY", async () => {
    const defaultFetch = vi.fn(async () => new Response("default-auth"));
    const createProxySession = vi.fn();
    const fetcher = createProxiedFetch({
      env: { HTTPS_PROXY: "http://alice:secret@proxy.corp:8080" },
      loginShellEnv: Promise.resolve({
        HTTPS_PROXY: "http://127.0.0.1:7890",
      }),
      defaultFetch,
      createProxySession,
    });

    const response = await fetcher("https://github.com/release");
    expect(await response.text()).toBe("default-auth");
    expect(createProxySession).not.toHaveBeenCalled();
    expect(defaultFetch).toHaveBeenCalledTimes(1);
  });

  it("falls back to defaultFetch on loginShellEnv timeout without stalling subsequent calls, then adopts proxy once shell settles", async () => {
    let resolveShell!: (value: Record<string, string>) => void;
    const loginShellEnv = new Promise<Record<string, string>>((resolve) => {
      resolveShell = resolve;
    });
    const proxySession: ProxyFetchSession = {
      setProxy: vi.fn(async () => undefined),
      fetch: vi.fn(async () => new Response("shell-proxied")),
    };
    const defaultFetch = vi.fn(async () => new Response("default-fallback"));
    const fetcher = createProxiedFetch({
      env: {},
      loginShellEnv,
      loginShellTimeoutMs: 500,
      defaultFetch,
      createProxySession: () => proxySession,
    });

    const first = await fetcher("https://github.com/first");
    expect(await first.text()).toBe("default-fallback");
    expect(defaultFetch).toHaveBeenCalledTimes(1);
    expect(proxySession.setProxy).not.toHaveBeenCalled();

    // While loginShellEnv is still pending after the first timeout, subsequent
    // requests must bypass the timeout and fall back immediately.
    const secondStartedAt = Date.now();
    const second = await fetcher("https://github.com/second");
    expect(await second.text()).toBe("default-fallback");
    expect(Date.now() - secondStartedAt).toBeLessThan(350);
    expect(defaultFetch).toHaveBeenCalledTimes(2);
    expect(proxySession.setProxy).not.toHaveBeenCalled();

    resolveShell({ HTTPS_PROXY: "http://127.0.0.1:7890" });
    const third = await fetcher("https://github.com/third");
    expect(await third.text()).toBe("shell-proxied");
    expect(proxySession.setProxy).toHaveBeenCalledTimes(1);
  });

  it("falls back to defaultFetch if configuring the proxy session fails", async () => {
    const onError = vi.fn();
    const defaultFetch = vi.fn(async () => new Response("fallback-ok"));
    const fetcher = createProxiedFetch({
      env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
      defaultFetch,
      createProxySession: () => ({
        setProxy: vi.fn(async () => {
          throw new Error("setProxy boom");
        }),
        fetch: vi.fn(async () => new Response("unreachable")),
      }),
      onError,
    });

    const response = await fetcher("https://github.com/test");
    expect(await response.text()).toBe("fallback-ok");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("propagates Electron net.fetch manual-redirect rejections while default follow requests succeed", async () => {
    const electronStyleFetch = vi.fn(
      async (_input: string | Request, init?: RequestInit) => {
        if (init?.redirect === "manual")
          throw new Error("Redirect was cancelled");
        return new Response("followed");
      },
    );
    const fetcher = createProxiedFetch({
      env: {},
      defaultFetch: electronStyleFetch,
      createProxySession: vi.fn(),
    });

    await expect(
      fetcher("https://github.com/redirect", { redirect: "manual" }),
    ).rejects.toThrow("Redirect was cancelled");
    const ok = await fetcher("https://github.com/release");
    expect(await ok.text()).toBe("followed");
  });
});
