import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { LOCAL_MODELS_UX_IPC } from "../shared/local-models-ux-api.js";
import { registerLocalModelsUxIpcHandlers } from "./desktop-ipc-local-models-ux.js";
import {
  LocalModelsUxBridge,
  RESET_DEFAULTS_CONTROL_TIMEOUT_MS,
} from "./local-models-ux-bridge.js";

describe("LocalModelsUxBridge & IPC registration", () => {
  it.each(["missing", "offline"] as const)(
    "protects the Desktop daemon log when the daemon is %s",
    async (mode) => {
      const userDataDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "engine-logs-"),
      );
      try {
        const log = path.join(userDataDir, "logs", "computer-daemon.log");
        await fs.mkdir(path.dirname(log));
        await fs.mkdir(path.join(userDataDir, "computer", "state"), {
          recursive: true,
        });
        const raw =
          [
            "account_email=demo@example.invalid executable=/Users/Fake Person/Applications/App.app",
            String.raw`open C:\Users\Fake Person\AppData\kit: ENOENT`,
            String.raw`{"account_email":"r\u0026d@example.invalid","error":"EIO"}`,
            "Authorization: Bearer synthetic-secret-000000",
          ].join("\r\n") + "\r\n";
        await fs.writeFile(log, raw);
        const bridge = new LocalModelsUxBridge({
          userDataDir,
          requestDaemon: async () => {
            if (mode === "offline") throw new Error("ECONNREFUSED");
            return {
              status: 200,
              body: {
                ok: true,
                data: {
                  source: "local-daemon",
                  available: false,
                  sources: [],
                  lines: [],
                },
              },
            };
          },
        });
        const read = () => bridge.getEngineLogs({ source: "local-daemon" });
        const first = await read();
        expect(first).toMatchObject({
          source: "local-daemon",
          available: true,
          redacted: true,
        });
        expect(first.lines.slice(0, 3)).toEqual([
          "account_email=[REDACTED] executable=~/Applications/App.app",
          String.raw`open ~\AppData\kit: ENOENT`,
          '{"account_email":"[REDACTED]","error":"EIO"}',
        ]);
        expect(first.lines[3]).not.toContain("synthetic-secret");
        const extra = "open /home/mock/models/a.bin: EIO user_email=partial";
        await fs.appendFile(log, extra);
        expect((await read()).lines).toEqual([
          ...first.lines,
          "open ~/models/a.bin: EIO user_email=[REDACTED]",
        ]);
        expect(await fs.readFile(log, "utf8")).toBe(raw + extra);
        await fs.writeFile(
          log,
          "x".repeat(128 * 1024) +
            "mock@example.invalid\r\npath=/Users/Fake/a.bin",
        );
        expect((await read()).lines).toEqual(["path=~/a.bin"]);
        await fs.writeFile(
          log,
          "/Users/Mock Person/" + "x".repeat(128 * 1024 - 10),
        );
        expect((await read()).lines).toEqual(["[REDACTED]"]);
        for (const suffix of [" ", "\r", " Bearer synthetic-private-value"]) {
          const rest = "x".repeat(128 * 1024 - 15 - suffix.length);
          await fs.writeFile(
            log,
            "/Users/Example Person/model/" + rest + suffix,
          );
          expect((await read()).lines).toEqual(["[REDACTED]"]);
        }
      } finally {
        await fs.rm(userDataDir, { recursive: true, force: true });
      }
    },
  );

  it("masks older daemon responses without damaging diagnostics or JSON on repeated reads", async () => {
    const examples = [
      [
        'config={"home":"C:\\\\Users\\\\Demo User 01","error":"invalid"}',
        'config={"home":"~","error":"invalid"}',
      ],
      ['{"msg":"/home/demo failed"}', '{"msg":"~ failed"}'],
      ['error="/Users/alice permission denied"', 'error="~ permission denied"'],
      ['{"error":"/home/alice not found"}', '{"error":"~ not found"}'],
      ['{"msg":"/Users/alice failed to start"}', '{"msg":"~ failed to start"}'],
      ["open /Users/alice (ENOENT)", "open ~ (ENOENT)"],
      ["HOME=/Users/alice Permission Denied", "HOME=~ Permission Denied"],
      [
        "2026-12-24 INFO daemon cwd=/Users/alice Model Ready",
        "2026-12-24 INFO daemon cwd=~ Model Ready",
      ],
      [
        "2026-12-24T08:00:01Z INFO GET /home/health HTTP/1.1 200",
        "2026-12-24T08:00:01Z INFO GET /home/health HTTP/1.1 200",
      ],
      [
        'executable="/Users/de la cruz/Library/Application Support/Linger/daemon"',
        'executable="~/Library/Application Support/Linger/daemon"',
      ],
      [
        "open C:\\Users\\Admin 2\\AppData\\Local\\Linger\\logs\\computer-daemon.log: ENOENT",
        "open ~\\AppData\\Local\\Linger\\logs\\computer-daemon.log: ENOENT",
      ],
      ["open /users/demo/library/app: EIO", "open ~/library/app: EIO"],
      ["path=/export/home/mock/.cache/model.gguf", "path=~/.cache/model.gguf"],
      [
        '{"userEmail":"alice@localhost","status":"ok"}',
        '{"userEmail":"[REDACTED]","status":"ok"}',
      ],
      ["email_address=alice@localhost", "email_address=[REDACTED]"],
      ["email_address=alice.partial", "email_address=[REDACTED]"],
      ['{"account_email":"alice\\', '{"account_email":"[REDACTED]'],
      ['{"account_email":"partial\\U0000', '{"account_email":"[REDACTED]'],
      [
        "owner=alice@1.2.example.invalid error=EIO",
        "owner=[REDACTED] error=EIO",
      ],
      ["idTokenEmail=alice@localhost", "idTokenEmail=[REDACTED]"],
      ["emailAddress=alice@localhost", "emailAddress=[REDACTED]"],
      [
        '{"userEmail":"demo\\u0040example.invalid"}',
        '{"userEmail":"[REDACTED]"}',
      ],
      ["src=/Users/Test Person dst=/home/mock/work", "src=~ dst=~/work"],
      [
        "open /Users/Demo User (.dev)/index.json: EIO",
        "open ~/index.json: EIO",
      ],
      ["open /home/mock File not found: EIO", "open ~ File not found: EIO"],
      ["profile=C:\\Users\\Demo Q. Sample", "profile=~"],
      [
        "GET /home/health HTTP/1.1 200 dest=/Users/mock/Documents/demo",
        "GET /home/health HTTP/1.1 200 dest=~/Documents/demo",
      ],
      ["dir=/Users/test EACCES", "dir=~ EACCES"],
      [
        "path=C:\\Users\\Demo Q. Sample\\AppData\\Local\\Mock",
        "path=~\\AppData\\Local\\Mock",
      ],
      [
        "path=C:\\Users\\Demo EXAMPLE\\AppData\\Local\\Mock",
        "path=~\\AppData\\Local\\Mock",
      ],
      [
        "path=C:\\Users\\Demo User 01\\AppData\\Local\\Mock",
        "path=~\\AppData\\Local\\Mock",
      ],
      ["open /Users/test Permission denied", "open ~ Permission denied"],
      ["open /Users/test Invalid argument", "open ~ Invalid argument"],
      [
        "open /Users/Demo User 01/Library/Cache: EIO",
        "open ~/Library/Cache: EIO",
      ],
      [
        '{"path":"/Users/Demo Q. Sample/Library/Logs/test.json"}',
        '{"path":"~/Library/Logs/test.json"}',
      ],
      ["open /home/mock ENOENT", "open ~ ENOENT"],
      ["dir=/home/mock Invalid argument", "dir=~ Invalid argument"],
      ["home=(/Users/demo user)", "home=(~)"],
      ["open /home/demo user/model: EACCES", "open ~/model: EACCES"],
      [
        "open C:\\Users\\O'Neil (QA)\\AppData\\kit: EACCES",
        "open ~\\AppData\\kit: EACCES",
      ],
      ["home=/home/mock status=ok", "home=~ status=ok"],
      ["home=/home/Demo User status=ok", "home=~ status=ok"],
      [
        '{"msg":"open /Users/mock Permission denied"}',
        '{"msg":"open ~ Permission denied"}',
      ],
      [
        '{"msg":"open /Users/mock Invalid argument"}',
        '{"msg":"open ~ Invalid argument"}',
      ],
      [
        '{"path":"D:\\\\Users\\\\Test Person\\\\AppData\\\\Local\\\\kit: EACCES"}',
        '{"path":"~\\\\AppData\\\\Local\\\\kit: EACCES"}',
      ],
      [
        "open /Users/test No such file or directory",
        "open ~ No such file or directory",
      ],
      [
        '{"path":"/Users/demo user","error":"EIO"}',
        '{"path":"~","error":"EIO"}',
      ],
      ["dir=/Users/mock-user (permission denied)", "dir=~ (permission denied)"],
      [
        '{"msg":"cannot access /Users/mock-user (permission denied)"}',
        '{"msg":"cannot access ~ (permission denied)"}',
      ],
      ['{"msg":"cwd /Users/mock-user failed"}', '{"msg":"cwd ~ failed"}'],
      ["HOME=/Users/mock-user 80.0 tok/s", "HOME=~ 80.0 tok/s"],
      [
        "open /Users/mock-user failed reading models/qwen.gguf",
        "open ~ failed reading models/qwen.gguf",
      ],
      ["dir=/Users/mock-user retry 3/5", "dir=~ retry 3/5"],
      [
        "profile=C:\\Users\\mock-user failed in init/boot",
        "profile=~ failed in init/boot",
      ],
      ["GET /home/health HTTP/1.1 200", "GET /home/health HTTP/1.1 200"],
      [
        "open \\\\?\\C:\\Users\\mock-user\\AppData\\kit: ENOENT",
        "open ~\\AppData\\kit: ENOENT",
      ],
      [
        '{"path":"\\\\\\\\?\\\\C:\\\\Users\\\\mock-user\\\\AppData\\\\kit"}',
        '{"path":"~\\\\AppData\\\\kit"}',
      ],
      [
        "open `/Users/mock-user/.cache/model.gguf`: ENOENT",
        "open `~/.cache/model.gguf`: ENOENT",
      ],
      [
        'msg="{\\"path\\":\\"\\\\/Users\\\\/mock-user\\\\/kit\\"}"',
        'msg="{\\"path\\":\\"~\\\\/kit\\"}"',
      ],
      ["file://localhost/Users/mock-user/models/a.gguf", "~/models/a.gguf"],
      ["file:///C%3A/Users/mock-user/models/a.gguf", "~/models/a.gguf"],
      ["[/Users/Test Person] starting daemon", "[~] starting daemon"],
      [
        "stat /Users/Test Person: permission denied",
        "stat ~: permission denied",
      ],
      [
        "PATH=C:\\Users\\Test Person;C:\\Windows\\System32",
        "PATH=~;C:\\Windows\\System32",
      ],
      ["cwd=/Users/Test\\ Person status=ok", "cwd=~ status=ok"],
      ["/home/mock EIO", "~ EIO"],
      [
        "GET https://api.example.invalid/v1/users/alice%40example.invalid/profile",
        "GET https://api.example.invalid/v1/users/[REDACTED]/profile",
      ],
      [
        '{"msg":"Sent to \\u003calice@example.invalid\\u003e"}',
        '{"msg":"Sent to \\u003c[REDACTED]\\u003e"}',
      ],
      [
        '{"msg":"Account:\\nalice@example.invalid"}',
        '{"msg":"Account:\\n[REDACTED]"}',
      ],
      [
        '{"msg":"user:\\talice@example.invalid"}',
        '{"msg":"user:\\t[REDACTED]"}',
      ],
      [
        '{"account_email":"r\\u0026d@example.invalid"}',
        '{"account_email":"[REDACTED]"}',
      ],
      [
        "2026/12/22 08:00:01 INFO runtime account_email=alice.smith",
        "2026/12/22 08:00:01 INFO runtime account_email=[REDACTED]",
      ],
      ['{"account_email":"partial\\u004', '{"account_email":"[REDACTED]'],
      [
        "user_email=alice@localhost error=EIO",
        "user_email=[REDACTED] error=EIO",
      ],
      ['{"owner_email":"alice@internal"}', '{"owner_email":"[REDACTED]"}'],
      ['{"user_email":"partial@', '{"user_email":"[REDACTED]'],
      ["owner=alice@example.xn--fiqs8s", "owner=[REDACTED]"],
      ["contact=alice@[192.0.2.1]", "contact=[REDACTED]"],
      ["contact=alice\\U00000040example.invalid", "contact=[REDACTED]"],
      [
        "/System/Volumes/Data/Users/Fake/test /var/home/mock/bin /mnt/c/Users/mock/file",
        "~/test ~/bin ~/file",
      ],
      [
        "model@v1.0.gguf python@3.12.tar.gz libssl@3.0.dylib @org/pkg@1.0.0-beta.rc",
        "model@v1.0.gguf python@3.12.tar.gz libssl@3.0.dylib @org/pkg@1.0.0-beta.rc",
      ],
      ["profile=C:\\Users\\Test Person", "profile=~"],
      [
        '{"account_email":null,"error":"not_found"}',
        '{"account_email":null,"error":"not_found"}',
      ],
      [
        '{"account_email":"first.last+kit@example.invalid","path":"/Users/Test Person/.cache/model.gguf","error":"ENOENT"}',
        '{"account_email":"[REDACTED]","path":"~/.cache/model.gguf","error":"ENOENT"}',
      ],
      [
        "sent to <dev+qa@sub.example.invalid>, O'Neil@example.invalid; retry=2",
        "sent to <[REDACTED]>, [REDACTED]; retry=2",
      ],
    ];
    let lines = examples.map(([input]) => input);
    const bridge = new LocalModelsUxBridge({
      userDataDir: os.tmpdir(),
      requestDaemon: async () => ({
        status: 200,
        body: {
          ok: true,
          data: {
            available: true,
            source: "omlx",
            sources: [{ id: "local-daemon", available: true }],
            lines,
          },
        },
      }),
    });
    for (let n = 0; n < 2; n++) {
      const result = await bridge.getEngineLogs({ source: "omlx" });
      expect(result.lines).toEqual(examples.map(([, want]) => want));
      lines = [...result.lines];
    }
  });

  it("fetches sanitized daemon logs, normalizes canonical labels, and clamps line counts", async () => {
    const requestDaemon = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        ok: true,
        data: {
          available: true,
          source: "omlx",
          sources: [
            {
              id: "omlx",
              label: "wrong-label",
              available: true,
              size_bytes: 2048,
            },
            { id: "llama-server", label: "wrong-llama", available: false },
          ],
          lines: ["2026-12-22 omlx ready"],
          truncated: true,
          updated_at: "2026-12-22T01:00:00Z",
        },
      },
    });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ux-logs-"));
    try {
      const bridge = new LocalModelsUxBridge({
        requestDaemon,
        userDataDir: tmpDir,
      });
      const res = await bridge.getEngineLogs({ source: "omlx", lines: 5000 });
      expect(requestDaemon).toHaveBeenCalledWith(
        "GET",
        "/v1/local-models/logs?source=omlx&lines=1000",
      );
      expect(res.available).toBe(true);
      expect(res.redacted).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.lines).toEqual(["2026-12-22 omlx ready"]);
      expect(res.sources.map((s) => [s.id, s.label])).toEqual([
        ["omlx", "oMLX"],
        ["llama-server", "llama-server"],
        ["polystrata", "PolyStrata"],
        ["local-daemon", "Local Daemon"],
      ]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("never mislabels computer-daemon.log as omlx when daemon socket is unavailable", async () => {
    const requestDaemon = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "ux-logs-fallback-"),
    );
    try {
      const logsDir = path.join(tmpDir, "logs");
      await fs.mkdir(logsDir, { recursive: true });
      await fs.writeFile(
        path.join(logsDir, "computer-daemon.log"),
        "daemon boot ok\nAuthorization: Bearer sk-secret-token-1234567890\n",
        "utf8",
      );
      const bridge = new LocalModelsUxBridge({
        requestDaemon,
        userDataDir: tmpDir,
      });

      // Explicitly asking for omlx must NOT return daemon log lines under omlx.
      const omlxRes = await bridge.getEngineLogs({ source: "omlx" });
      expect(omlxRes.source).toBe("omlx");
      expect(omlxRes.available).toBe(false);
      expect(omlxRes.lines).toEqual([]);
      expect(omlxRes.error).toBe("daemon_unavailable");
      expect(
        omlxRes.sources.find((s) => s.id === "local-daemon")?.available,
      ).toBe(true);

      // Explicitly asking for local-daemon returns redacted computer-daemon.log.
      const daemonRes = await bridge.getEngineLogs({ source: "local-daemon" });
      expect(daemonRes.available).toBe(true);
      expect(daemonRes.source).toBe("local-daemon");
      expect(daemonRes.redacted).toBe(true);
      const joined = daemonRes.lines.join("\n");
      expect(joined).toContain("daemon boot ok");
      expect(joined).not.toContain("sk-secret-token-1234567890");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("forwards reset-defaults with >=45s timeout, maps noop, and rejects invalid IPC payloads via Zod", async () => {
    const requestDaemon = vi
      .fn()
      .mockResolvedValueOnce({
        status: 200,
        body: {
          ok: true,
          data: {
            restored_keys: ["kv_quant"],
            restarted_omlx: true,
            reloaded_model_id: "qwen3-14b:Q4_K_M",
            noop: false,
            summary: "Restored 1 key",
          },
        },
      })
      .mockResolvedValueOnce({
        status: 200,
        body: {
          ok: true,
          data: {
            restored_keys: [],
            restarted_omlx: false,
            noop: true,
            summary: "Already at default parameters; no reset needed.",
          },
        },
      });
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ux-reset-"));
    try {
      const bridge = new LocalModelsUxBridge({
        requestDaemon,
        userDataDir: tmpDir,
      });
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      registerLocalModelsUxIpcHandlers(
        (channel, handler) => handlers.set(channel, handler),
        (value) => value,
        bridge,
      );

      const resetHandler = handlers.get(
        LOCAL_MODELS_UX_IPC.localModelsUxResetDefaults,
      );
      expect(resetHandler).toBeDefined();
      const result = await resetHandler!({ modelId: "qwen3-14b:Q4_K_M" });
      expect(RESET_DEFAULTS_CONTROL_TIMEOUT_MS).toBeGreaterThanOrEqual(45_000);
      expect(requestDaemon).toHaveBeenCalledWith(
        "POST",
        "/v1/local-models/reset-defaults",
        { model_id: "qwen3-14b:Q4_K_M" },
        { timeoutMs: RESET_DEFAULTS_CONTROL_TIMEOUT_MS },
      );
      expect(result).toEqual({
        ok: true,
        data: {
          restoredKeys: ["kv_quant"],
          restartedOmlx: true,
          reloadedModelId: "qwen3-14b:Q4_K_M",
          noop: false,
          summary: "Restored 1 key",
        },
      });

      const noopResult = await resetHandler!({});
      expect(noopResult).toEqual({
        ok: true,
        data: {
          restoredKeys: [],
          restartedOmlx: false,
          noop: true,
          summary: "Already at default parameters; no reset needed.",
        },
      });

      const logsHandler = handlers.get(
        LOCAL_MODELS_UX_IPC.localModelsUxGetEngineLogs,
      );
      expect(() => logsHandler!({ source: "../../etc/passwd" })).toThrow();
      expect(() => resetHandler!({ modelId: "bad\nmodel" })).toThrow();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
