import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import type { LocalMcpRelayDescriptor } from "@linger/wire-contracts/runner-gateway/types";
import { LocalMcpRelay } from "./local-mcp-relay.js";
import type { LocalMcpRelayRunIdentity } from "./runner-gateway-context.js";

type Act =
  | { op: "register"; runId: "run-1" | "run-2" }
  | { op: "rebind"; from: "run-1" | "run-2"; to: "run-1" | "run-2" }
  | { op: "revoke"; runId: "run-1" | "run-2" }
  | { op: "revokeByMcpId" }
  | { op: "startReq"; opId: "op-1" | "op-2"; batchSize: 1 | 3 }
  | { op: "resolveAuth"; authId: number; allow: boolean }
  | { op: "resolveUpstream"; upId: number };

interface Reply {
  op: string;
  detail?: string;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface PendingAuth {
  readonly id: number;
  readonly deferred: Deferred<void>;
  settled: boolean;
}

interface PendingUpstream {
  readonly id: number;
  readonly units: number;
  readonly finish: (status: number, body?: string) => void;
  settled: boolean;
}

interface ActiveReq {
  readonly id: number;
  readonly promise: Promise<Response>;
  settled: boolean;
  status?: number;
}

interface Snap {
  readonly activeReqs: number;
  readonly activeUpstreamUnits: number;
  readonly maxUpstreamUnitsObserved: number;
  readonly capPerAuthority: number;
  readonly capGlobal: number;
}

const MAX_PER_OP = 4;
const MAX_GLOBAL = 12;

class RelayHarness {
  readonly relay: LocalMcpRelay;
  readonly server: Server;
  upstreamUrl = "";
  nextAuthId = 1;
  nextUpId = 1;
  nextReqId = 1;
  readonly auths: PendingAuth[] = [];
  readonly upstreams: PendingUpstream[] = [];
  readonly reqs: ActiveReq[] = [];
  latestDescriptor?: LocalMcpRelayDescriptor;
  activeUpstreamUnits = 0;
  maxUpstreamUnitsObserved = 0;

  constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let units = 1;
        try {
          const parsed = JSON.parse(text) as unknown;
          if (Array.isArray(parsed)) units = Math.max(1, parsed.length);
        } catch {
          units = 1;
        }
        const up: PendingUpstream = {
          id: this.nextUpId++,
          units,
          settled: false,
          finish: (status, body) => {
            if (up.settled) return;
            up.settled = true;
            this.activeUpstreamUnits -= units;
            if (!res.writableEnded) {
              res.writeHead(status, { "content-type": "application/json" });
              res.end(body ?? "");
            }
          },
        };
        this.upstreams.push(up);
        this.activeUpstreamUnits += units;
        if (this.activeUpstreamUnits > this.maxUpstreamUnitsObserved) {
          this.maxUpstreamUnitsObserved = this.activeUpstreamUnits;
        }
        res.on("close", () => {
          if (!up.settled && !res.writableEnded) {
            up.settled = true;
            this.activeUpstreamUnits -= units;
          }
        });
      });
    });

    this.relay = new LocalMcpRelay({
      publicOrigin: "http://127.0.0.1:4319/",
      maxActiveRequestsPerOperation: MAX_PER_OP,
      maxActiveRequests: MAX_GLOBAL,
      auditLog: { log: () => undefined } as never,
      authorizer: {
        authorizeLocalMcpRelay: () => {
          const deferred = createDeferred<void>();
          this.auths.push({
            id: this.nextAuthId++,
            deferred,
            settled: false,
          });
          return deferred.promise;
        },
      },
    });
  }

  async open(): Promise<void> {
    const ready = createDeferred<void>();
    this.server.listen(0, "127.0.0.1", () => ready.resolve());
    await ready.promise;
    const addr = this.server.address() as AddressInfo;
    this.upstreamUrl = `http://127.0.0.1:${addr.port}/mcp`;
  }

  private runIdentity(runId: "run-1" | "run-2"): LocalMcpRelayRunIdentity {
    return {
      computerId: "comp-1",
      tenantId: "t1",
      agentId: "a1",
      runnerRevision: 1,
      workspaceGrantId: "wg-1",
      executionRunRef: runId,
      executionContextKey: "ctx-1",
      runtimeInstanceId: "inst-1",
      viewDigest: "digest-1",
    };
  }

  private async settle(): Promise<void> {
    const d = createDeferred<void>();
    setTimeout(() => d.resolve(), 15);
    await d.promise;
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "register": {
        const [desc] = this.relay.register({
          run: this.runIdentity(a.runId),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          servers: [
            {
              mcpId: "mcp-1",
              name: "srv",
              url: this.upstreamUrl,
              toolNames: ["tool_a"],
              enforceSsrf: false,
            },
          ],
        });
        this.latestDescriptor = desc;
        return { op: "register", detail: a.runId };
      }
      case "rebind": {
        try {
          this.relay.rebind(this.runIdentity(a.from), this.runIdentity(a.to));
          return { op: "rebind", detail: `${a.from}->${a.to}` };
        } catch {
          return { op: "rebind", detail: "err" };
        }
      }
      case "revoke": {
        this.relay.revoke(this.runIdentity(a.runId));
        await this.settle();
        return { op: "revoke", detail: a.runId };
      }
      case "revokeByMcpId": {
        const n = this.relay.revokeByMcpId("mcp-1");
        await this.settle();
        return { op: "revokeByMcpId", detail: String(n) };
      }
      case "startReq": {
        if (!this.latestDescriptor)
          return { op: "startReq", detail: "no-desc" };
        const relayId = this.latestDescriptor.relay_url.split("/").at(-1)!;
        const payload =
          a.batchSize === 1
            ? {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "tool_a", arguments: {} },
              }
            : Array.from({ length: a.batchSize }, (_, idx) => ({
                jsonrpc: "2.0",
                id: idx + 1,
                method: "tools/call",
                params: { name: "tool_a", arguments: {} },
              }));
        const req = new Request(this.latestDescriptor.relay_url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.latestDescriptor.relay_token}`,
            "content-type": "application/json",
            "x-linger-operation-id": a.opId,
            "x-linger-execution-lease-id": "lease-1",
          },
          body: JSON.stringify(payload),
        });
        const id = this.nextReqId++;
        const item: ActiveReq = {
          id,
          promise: this.relay.handle(relayId, req),
          settled: false,
        };
        void item.promise.then(async (resp) => {
          await resp.text().catch(() => undefined);
          item.settled = true;
          item.status = resp.status;
        });
        this.reqs.push(item);
        await this.settle();
        return {
          op: "startReq",
          detail: item.settled ? `status:${item.status}` : `inflight:${id}`,
        };
      }
      case "resolveAuth": {
        const auth = this.auths.find((x) => x.id === a.authId && !x.settled);
        if (!auth) return { op: "resolveAuth", detail: "missing" };
        auth.settled = true;
        if (a.allow) auth.deferred.resolve();
        else auth.deferred.reject(new Error("denied"));
        await this.settle();
        return { op: "resolveAuth", detail: String(a.allow) };
      }
      case "resolveUpstream": {
        const up = this.upstreams.find((x) => x.id === a.upId && !x.settled);
        if (!up) return { op: "resolveUpstream", detail: "missing" };
        up.finish(200, JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        await this.settle();
        return { op: "resolveUpstream", detail: `u${up.id}` };
      }
    }
  }

  observe(): Snap {
    return {
      activeReqs: this.reqs.filter((r) => !r.settled).length,
      activeUpstreamUnits: this.activeUpstreamUnits,
      maxUpstreamUnitsObserved: this.maxUpstreamUnitsObserved,
      capPerAuthority: MAX_PER_OP,
      capGlobal: MAX_GLOBAL,
    };
  }

  async close(): Promise<void> {
    for (const a of this.auths) {
      if (!a.settled) {
        a.settled = true;
        a.deferred.reject(new Error("closed"));
      }
    }
    for (const u of this.upstreams) {
      if (!u.settled) u.finish(499);
    }
    try {
      await this.relay.close();
    } catch {
      // Bun's undici shim omits Agent.destroy()
    }
    this.server.close();
  }
}

const relayHost = host<RelayHarness, Act, Reply, Snap>({
  async open() {
    const h = new RelayHarness();
    await h.open();
    return h;
  },
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<Act, Record<string, never>, { relay: typeof relayHost }>({
  id: "local-mcp-relay",
  maxSteps: 10,
  hosts: { relay: relayHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.relay;
    const out: Choice<Act>[] = [
      choice({ op: "register", runId: "run-1" }, 2),
      choice({ op: "startReq", opId: "op-1", batchSize: 3 }, 4),
      choice({ op: "startReq", opId: "op-2", batchSize: 3 }, 4),
      choice({ op: "startReq", opId: "op-1", batchSize: 1 }, 2),
      choice({ op: "revoke", runId: "run-1" }),
      choice({ op: "rebind", from: "run-1", to: "run-2" }),
    ];
    for (const a of app.auths) {
      if (!a.settled) {
        out.push(choice({ op: "resolveAuth", authId: a.id, allow: true }, 4));
        out.push(choice({ op: "resolveAuth", authId: a.id, allow: false }));
      }
    }
    for (const u of app.upstreams) {
      if (!u.settled) {
        out.push(choice({ op: "resolveUpstream", upId: u.id }, 2));
      }
    }
    return out;
  },
  act(w, a) {
    w.hosts.relay.send(a);
  },
  check(w) {
    const s = w.snapshots.relay;
    assert(
      s.maxUpstreamUnitsObserved <= s.capPerAuthority,
      "authority-concurrency-cap-enforced",
      `concurrent tool-call units on single authority reached ${s.maxUpstreamUnitsObserved} > maxActiveRequestsPerOperation (${s.capPerAuthority})`,
    );
    expect(s.activeReqs >= 0, "active-reqs-non-negative").toEqual(true);
  },
});
