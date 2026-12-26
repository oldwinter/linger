import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ModuleContext } from "../modules.js";
import {
  HerdrCoreLocalBridge,
  type HerdrCorePowerMonitor,
} from "./local-bridge.js";
import { FEATURE_HERDR_CORE_CONVERSATION_V2 } from "./conversation-v2.js";
import { HerdrCoreBridgeModule } from "./module.js";

const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const VALID_IMAGE_NAME = "0123456789abcdef0123456789abcdef.png";

describe("Desktop HerdrCoreLocalBridge Wave B2", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it.each(["daemon", "login", "inherited", "empty"])(
    "serves transcript images from the %s state directory on start and resume",
    async (source) => {
      const root = mkdtempSync(path.join(tmpdir(), "herdr-b2-state-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const daemonStateDirectory = path.join(root, "computer", "state");
      const login = path.join(root, "login");
      const inherited = path.join(root, "inherited");
      const env: NodeJS.ProcessEnv = {};
      if (source === "inherited") env.XDG_STATE_HOME = inherited;
      if (source === "empty") env.XDG_STATE_HOME = "";
      const state =
        source === "daemon" || source === "empty"
          ? daemonStateDirectory
          : path.join(source === "login" ? login : inherited, "linger");
      const images = path.join(state, "herdr-core", "images");
      mkdirSync(images, { recursive: true });
      writeFileSync(path.join(images, VALID_IMAGE_NAME), SAMPLE_PNG);

      const host = new HerdrCoreBridgeModule({
        daemonStateDirectory,
        detectorDeps: {
          env,
          resolvedLoginShellEnv:
            source === "daemon" ? {} : { XDG_STATE_HOME: login },
        },
      });
      cleanups.push(() => host.stop());
      await host.start({
        config: { get: () => ({}) },
      } as unknown as ModuleContext);
      const checkImage = async () => {
        const bridge = host.bridge();
        const response = await fetch(
          `http://127.0.0.1:${bridge.port()}/herdr-core/image/${VALID_IMAGE_NAME}`,
          { headers: { authorization: `Bearer ${bridge.token()}` } },
        );
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(SAMPLE_PNG);
      };
      await checkImage();
      await host.setModuleSuspended(true);
      await host.setModuleSuspended(false);
      await checkImage();
    },
  );

  it("advertises herdr_core_conversation_v2, serves conversation/subagent/stream, and enforces ImageStore authz and traversal guards", async () => {
    const imgDir = mkdtempSync(path.join(tmpdir(), "herdr-b2-img-"));
    cleanups.push(() => rmSync(imgDir, { recursive: true, force: true }));
    writeFileSync(path.join(imgDir, VALID_IMAGE_NAME), SAMPLE_PNG);
    const outsideFile = path.join(tmpdir(), `herdr-b2-out-${Date.now()}.png`);
    writeFileSync(outsideFile, SAMPLE_PNG);
    cleanups.push(() => rmSync(outsideFile, { force: true }));
    const symlinkName = "fedcba9876543210fedcba9876543210.png";
    symlinkSync(outsideFile, path.join(imgDir, symlinkName));

    let resumeListener: (() => void) | undefined;
    const powerMonitor: HerdrCorePowerMonitor = {
      on: (_event, listener) => {
        resumeListener = listener;
      },
      off: () => {
        resumeListener = undefined;
      },
    };

    let pollCount = 0;
    const bridge = new HerdrCoreLocalBridge({
      token: "bridge-secret-token",
      imageStoreDir: imgDir,
      conversationStreamIntervalMs: 30,
      powerMonitor,
      detectorDeps: {
        platform: "darwin",
        env: {},
        isExecutable: () => false,
        isSocket: () => false,
        readFile: () => null,
      },
      requestDaemon: async (_method, reqPath) => {
        if (reqPath.startsWith("/herdr-core/conversation/v2")) {
          pollCount += 1;
          if (pollCount === 1) {
            return {
              status: 200,
              body: {
                ok: true,
                data: {
                  supported: true,
                  agent: "claude",
                  session_id: "s-1",
                  start: 0,
                  end: 100,
                  has_more: false,
                  items: [{ id: "0.0", kind: "user", text: "Hello B2" }],
                  todos: [{ content: "Task A", status: "in_progress" }],
                  settings: { model: "claude-opus-4-6" },
                },
              },
            };
          }
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                supported: true,
                agent: "claude",
                session_id: "s-1",
                start: 100,
                end: 200,
                has_more: false,
                items: [{ id: "100.0", kind: "assistant", text: "Reply B2" }],
                todos: [{ content: "Task A", status: "done" }],
                settings: { model: "claude-opus-4-6" },
              },
            },
          };
        }
        if (reqPath.startsWith("/herdr-core/conversation/subagent")) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                supported: true,
                agent: "agy",
                session_id: "child-1",
                start: 0,
                end: 50,
                has_more: false,
                items: [{ id: "0.0", kind: "assistant", text: "Subagent OK" }],
              },
            },
          };
        }
        return { status: 404, body: { ok: false } };
      },
    });
    const port = await bridge.start();
    cleanups.push(() => bridge.stop());

    const authHeaders = { authorization: "Bearer bridge-secret-token" };

    // 1. /status advertises herdr_core_conversation_v2
    const statusRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      {
        headers: authHeaders,
      },
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { features: string[] };
    expect(statusJson.features).toContain(FEATURE_HERDR_CORE_CONVERSATION_V2);

    // 2. /terminal/conversation returns paginated v2 response
    const convRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/conversation?address=t1&limit=60`,
      { headers: authHeaders },
    );
    expect(convRes.status).toBe(200);
    const convJson = (await convRes.json()) as {
      supported: boolean;
      agent: string;
      items: { text: string }[];
    };
    expect(convJson.supported).toBe(true);
    expect(convJson.agent).toBe("claude");
    expect(convJson.items[0]?.text).toBe("Hello B2");

    // 3. /terminal/conversation/subagent validates tool_id and rejects traversal
    const badSub = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/conversation/subagent?address=t1&tool_id=..%2Fetc`,
      { headers: authHeaders },
    );
    expect(badSub.status).toBe(400);

    const okSub = await fetch(
      `http://127.0.0.1:${port}/herdr-core/terminal/conversation/subagent?address=t1&tool_id=toolu_9`,
      { headers: authHeaders },
    );
    expect(okSub.status).toBe(200);
    const subJson = (await okSub.json()) as { items: { text: string }[] };
    expect(subJson.items[0]?.text).toBe("Subagent OK");

    // 4. /image/:name enforces authz, strict regex, rejects symlinks, returns exact headers
    const unauthImg = await fetch(
      `http://127.0.0.1:${port}/herdr-core/image/${VALID_IMAGE_NAME}`,
    );
    expect(unauthImg.status).toBe(401);

    const badImg = await fetch(
      `http://127.0.0.1:${port}/herdr-core/image/..%2Fsecret.png`,
      { headers: authHeaders },
    );
    expect(badImg.status).toBe(400);

    const symlinkImg = await fetch(
      `http://127.0.0.1:${port}/herdr-core/image/${symlinkName}`,
      { headers: authHeaders },
    );
    expect(symlinkImg.status).toBe(404);

    const okImg = await fetch(
      `http://127.0.0.1:${port}/herdr-core/image/${VALID_IMAGE_NAME}`,
      { headers: authHeaders },
    );
    expect(okImg.status).toBe(200);
    expect(okImg.headers.get("content-type")).toBe("image/png");
    expect(okImg.headers.get("x-content-type-options")).toBe("nosniff");
    expect(okImg.headers.get("cache-control")).toBe("private, max-age=3600");
    expect(Buffer.from(await okImg.arrayBuffer()).equals(SAMPLE_PNG)).toBe(
      true,
    );

    // 5. /terminal/conversation/stream emits ordered catch-up then incremental, and closes cleanly on OS resume
    pollCount = 0;
    const received = await new Promise<string>((resolve, reject) => {
      const req = http.get(
        `http://127.0.0.1:${port}/herdr-core/terminal/conversation/stream?address=t1&from=0`,
        { headers: authHeaders },
        (res) => {
          let buf = "";
          res.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            if (buf.includes("Reply B2")) {
              // Trigger OS resume to verify immediate stream teardown.
              resumeListener?.();
            }
          });
          res.on("end", () => resolve(buf));
          res.on("error", reject);
        },
      );
      req.on("error", reject);
    });
    expect(received).toContain("event: items\n");
    expect(received).toContain("Hello B2");
    expect(received).toContain("Reply B2");
    expect(received).toContain("event: todos\n");
    expect(received).toContain("event: settings\n");
  });
});
