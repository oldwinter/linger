import { vi } from "vitest";
import type { HerdrCoreClient } from "./api";
import type {
  HerdrCoreTerminal,
  HerdrCoreStatusResponse,
  HerdrCoreMachine,
} from "./types";
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function sampleTerminal(
  overrides: Partial<HerdrCoreTerminal> & { readonly address: string },
): HerdrCoreTerminal {
  return {
    name: overrides.address,
    state: "live",
    cwd: "/workspace/linger",
    argv: ["claude"],
    labels: {},
    cols: 120,
    rows: 36,
    created_ms: 1_000,
    ...overrides,
  };
}

export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "blob";
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: (string | Uint8Array)[] = [];
  readonly #listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    const set = this.#listeners.get(type) ?? new Set();
    set.add(listener);
    this.#listeners.set(type, set);
  }

  send(data: string | Uint8Array) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", {});
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  emitMessage(data: unknown) {
    this.emit("message", { data });
  }

  emit(type: string, event: unknown) {
    for (const cb of this.#listeners.get(type) ?? []) {
      cb(event);
    }
  }
}

export function createMockClient(overrides: Partial<HerdrCoreClient> = {}) {
  const status: HerdrCoreStatusResponse = {
    available: true,
    version: "0.1.21",
    core_id: "core-1",
    core_name: "mac-studio",
    pid: 1234,
    uptime_ms: 42_000,
    live_count: 2,
    finished_count: 0,
    blocked_count: 1,
    working_count: 1,
    machines: [{ name: "vps", host: "vps.dev", connected: true }],
  };
  const machines: HerdrCoreMachine[] = [
    { name: "vps", host: "vps.dev", connected: true },
  ];
  const terminals: HerdrCoreTerminal[] = [
    sampleTerminal({
      address: "t1",
      name: "reviewer",
      template: "reviewer",
      turn: 4,
      labels: { "linger.room": "room-1", "herdr.space": "sp-main" },
      status: {
        status: "blocked",
        kind: "permission",
        msg: "Approve shell command?",
      },
    }),
    sampleTerminal({
      address: "vps/t2",
      name: "builder",
      parent: "t1",
      labels: { "linger.room": "room-1" },
      status: { status: "working", msg: "Running tests", progress: 55 },
    }),
  ];

  const client: HerdrCoreClient = {
    computerId: "comp-1",
    transportMode: "teamhub_relay",
    directBridge: null,
    getStatus: vi.fn(async () => status),
    listTerminals: vi.fn(async () => ({ terminals, machines })),
    getTerminal: vi.fn(async (address) => ({
      terminal: terminals.find((t) => t.address === address) ?? terminals[0]!,
    })),
    readTerminal: vi.fn(async (address) => ({
      text: `Output for ${address}\nAllow tool? [y/n]`,
      complete: false,
      how: "screen",
      why: "blocked",
    })),
    launchTerminal: vi.fn(async () => ({
      terminal: sampleTerminal({ address: "t9", name: "fresh" }),
    })),
    sendPrompt: vi.fn(async () => ({ started: true, turn: 2 })),
    sendKeys: vi.fn(async () => ({ turn: 2 })),
    interruptTerminal: vi.fn(async () => ({
      outcome: "stopped",
      key: "esc",
    })),
    killTerminal: vi.fn(async () => ({ killed: true })),
    removeTerminal: vi.fn(async () => undefined),
    labelTerminal: vi.fn(async () => ({ ok: true })),
    putFile: vi.fn(async (input) => ({
      path: `/tmp/herdr/${input.name}`,
      name: input.name,
    })),
    listTemplates: vi.fn(async () => ({
      templates: [
        { name: "reviewer", description: "Read-only code review agent" },
      ],
    })),
    listMachines: vi.fn(async () => ({ machines })),
    getDoc: vi.fn(async () => ({
      value: { spaces: [{ id: "sp-main", name: "Main Space", tabs: [] }] },
      version: 1,
    })),
    putDoc: vi.fn(async () => ({ version: 2 })),
    buildAttachWsUrl: vi.fn(
      ({ address, observe }) =>
        `ws://127.0.0.1:49999/herdr-core/attach?address=${encodeURIComponent(address)}&observe=${String(observe)}`,
    ),
    ...overrides,
  };
  return client;
}
