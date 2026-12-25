import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC, type LocalImagePreview } from "../shared/api.js";
import { PreviewViews } from "./preview-views.js";

const mock = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const handlers = new Map<
    string,
    (...args: unknown[]) => Promise<LocalImagePreview>
  >();
  const views: View[] = [];
  const decode = vi.fn(async () => "data:image/png;base64,AQ==");
  const load = vi.fn(async (_url: string) => {});
  const partition = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
  };
  class Contents extends EventEmitter {
    destroyed = false;
    isDestroyed = () => this.destroyed;
    setWindowOpenHandler = vi.fn();
    loadURL = load;
    executeJavaScriptInIsolatedWorld = decode;
    close = vi.fn(() => {
      this.destroyed = true;
      this.emit("destroyed");
    });
  }
  class View {
    readonly webContents = new Contents();
    constructor(readonly options: { webPreferences: Electron.WebPreferences }) {
      views.push(this);
    }
  }
  const electron = {
    app: new EventEmitter(),
    ipcMain: {
      handle: handlers.set.bind(handlers),
      removeHandler: handlers.delete.bind(handlers),
    },
    nativeImage: {
      createFromDataURL: (url: string) => ({
        getSize: () => ({ width: 1, height: 1 }),
        isEmpty: () => false,
        toDataURL: () => url,
      }),
    },
    session: { fromPartition: vi.fn(() => partition) },
    WebContentsView: View,
  };
  return { electron, partition, handlers, views, decode, load };
});

vi.mock("electron", () => mock.electron);

let root: string;
let previews: PreviewViews;
let dispose: () => void;
let request: () => Promise<LocalImagePreview>;
beforeEach(async () => {
  mock.views.length = 0;
  root = await realpath(await mkdtemp(path.join(tmpdir(), "glance-decoder-")));
  const file = path.join(root, "frame.gif");
  await writeFile(file, "GIF89a");
  const getURL = () => "https://linger.example";
  const sender = {
    getURL,
    mainFrame: { origin: getURL() },
    isDestroyed: () => false,
  };
  previews = new PreviewViews({
    window: () => undefined,
    content: () => ({ webContents: sender }) as never,
    serverUrl: getURL,
    workspaceRoots: () => [root],
    warn: vi.fn(),
  });
  dispose = previews.register();
  request = () =>
    mock.handlers.get(IPC.previewLocalImage)!(
      { sender, senderFrame: sender.mainFrame },
      file,
    );
});

afterEach(async () => {
  dispose();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
  expect(mock.electron.app.listenerCount("before-quit")).toBe(0);
  for (const { webContents } of mock.views) {
    expect(webContents.close).toHaveBeenCalledOnce();
    expect(webContents.eventNames()).toEqual([]);
  }
});

function hold() {
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}

describe("Glance image decoder", () => {
  it("denies all permissions, network, files, popups and page navigation", async () => {
    const loaded = hold();
    const gate = hold();
    mock.load.mockImplementationOnce(() => {
      loaded.finish();
      return gate.promise;
    });
    const result = request();
    await loaded.promise;
    const { partition, electron } = mock;
    expect(electron.session.fromPartition).toHaveBeenCalledWith(
      "glance-decoder",
    );
    const { options, webContents } = mock.views[0]!;
    expect(options.webPreferences).toEqual({
      session: partition,
      javascript: false,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      contextIsolation: true,
    });
    expect(mock.load).toHaveBeenCalledWith(
      expect.stringMatching(/^data:text\/html,/),
    );
    const done = vi.fn();
    partition.setPermissionRequestHandler.mock.calls[0]![0](
      null,
      "camera",
      done,
    );
    expect(done).toHaveBeenCalledWith(false);
    expect(partition.setPermissionCheckHandler.mock.calls[0]![0]()).toBe(false);
    expect(partition.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(
      false,
    );
    partition.setDisplayMediaRequestHandler.mock.calls[0]![0]({}, done);
    expect(done).toHaveBeenLastCalledWith({});
    const check = partition.webRequest.onBeforeRequest.mock.calls[0]![0];
    for (const protocol of [
      "http",
      "https",
      "file",
      "ws",
      "wss",
      "blob",
      "ftp",
      "app",
      "javascript",
      "about",
    ]) {
      check({ url: protocol + "://example.test" }, done);
      expect(done).toHaveBeenLastCalledWith({ cancel: true });
    }
    check({ url: "data:text/html," }, done);
    expect(done).toHaveBeenLastCalledWith({ cancel: false });
    expect(webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({
      action: "deny",
    });
    const preventDefault = vi.fn();
    webContents.emit("will-navigate", { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    gate.finish();
    expect(await result).toMatchObject({ ok: true });
  });

  it("keeps only one pending path and waits for actual destruction before opening the next view", async () => {
    const closing = hold();
    mock.load.mockImplementationOnce(async () => {
      mock.views[0]!.webContents.close.mockImplementationOnce(closing.finish);
    });
    const first = request();
    const burst = Array.from({ length: 20 }, request);
    const last = burst.pop()!;
    expect(await Promise.all(burst)).toEqual(Array(19).fill({ ok: false }));
    await closing.promise;
    expect(mock.views).toHaveLength(1);
    const contents = mock.views[0]!.webContents;
    contents.destroyed = true;
    contents.emit("destroyed");
    expect(await first).toMatchObject({ ok: true });
    expect(await last).toMatchObject({ ok: true });
    expect(mock.views).toHaveLength(2);
  });

  it.each(["load", "decode"])(
    "ends a hung %s within five seconds and releases the slot",
    async (phase) => {
      vi.useFakeTimers();
      const started = hold();
      const hang = () => {
        started.finish();
        return new Promise<never>(() => {});
      };
      if (phase === "load") mock.load.mockImplementationOnce(hang);
      else mock.decode.mockImplementationOnce(hang);
      const result = request();
      await started.promise;
      await vi.advanceTimersByTimeAsync(5000);
      expect(await result).toEqual({ ok: false });
      expect(vi.getTimerCount()).toBe(0);
      expect(await request()).toMatchObject({ ok: true });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["quit", "navigate", "dispose"])(
    "cancels active and pending work on %s",
    async (reason) => {
      vi.useFakeTimers();
      const started = hold();
      mock.decode.mockImplementationOnce(() => {
        started.finish();
        return new Promise<never>(() => {});
      });
      const first = request();
      const next = request();
      await started.promise;
      if (reason === "quit") mock.electron.app.emit("before-quit");
      else if (reason === "navigate") previews.closeAll();
      else dispose();
      expect(await Promise.all([first, next])).toEqual([
        { ok: false },
        { ok: false },
      ]);
      expect(mock.views).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("closes on failed decode without returning error details", async () => {
    mock.decode.mockRejectedValueOnce(new Error(root));
    expect(await request()).toEqual({ ok: false });
  });
});
