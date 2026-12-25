import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";

import {
  PairingManager,
  type MintedDeviceSession,
  type PairOutcome,
} from "./pairing.js";

type MintResult = "dedicated" | "delegated" | "empty" | "throw";

type Act =
  | { op: "open" }
  | { op: "close" }
  | { op: "advance"; ms: number }
  | { op: "rollbackWall"; ms: number }
  | { op: "pairValid"; via: "code" | "pin"; deviceLabel: string }
  | { op: "pairBad"; via: "code" | "pin" }
  | { op: "finishMint"; slot: number; result: MintResult }
  | { op: "touch"; idx: number }
  | { op: "rotate"; idx: number }
  | { op: "revoke"; idx: number }
  | { op: "revokeAll" }
  | { op: "flush" };

type Reply =
  | { op: "open"; windowSeq: number }
  | { op: "close" }
  | { op: "advance"; nowMs: number; monoMs: number }
  | { op: "rollbackWall"; nowMs: number }
  | {
      op: "pair";
      settled: boolean;
      code?: string;
      ok?: boolean;
      slot?: number;
      windowSeq?: number;
    }
  | { op: "finishMint"; ok: boolean; code?: string; windowSeq: number }
  | { op: "touch"; touched: boolean }
  | { op: "rotate"; rotated: boolean }
  | { op: "revoke"; revoked: boolean }
  | { op: "revokeAll"; count: number }
  | { op: "flush" };

interface Snap {
  readonly pairingOpen: boolean;
  readonly pairingCompleting: boolean;
  readonly lastOutcomeKind: string | null;
  readonly inFlightMints: number;
  readonly deviceCount: number;
  readonly activeTokensValid: boolean;
  readonly graceTokensBounded: boolean;
  readonly revokedTokensRejected: boolean;
  readonly everyDeviceHasSession: boolean;
  readonly noOrphanSessions: boolean;
  readonly diskMatchesMemoryAfterFlush: boolean;
  readonly windowSuccessMax: number;
}

interface PendingMint {
  readonly slot: number;
  readonly windowSeq: number;
  readonly resolve: (value: MintedDeviceSession | undefined) => void;
  readonly reject: (error: Error) => void;
  readonly done: Promise<PairOutcome>;
}

class PairingHarness {
  readonly dir: string;
  readonly manager: PairingManager;
  nowMs = 1_700_000_000_000;
  monoMs = 10_000;
  windowSeq = 0;
  nextMintSlot = 1;
  currentWindowSecrets: {
    readonly windowSeq: number;
    readonly code: string;
    readonly pin: string;
  } | null = null;
  readonly pendingMints: PendingMint[] = [];
  readonly liveTokens = new Map<string, string>();
  readonly graceTokens = new Map<
    string,
    {
      readonly token: string;
      readonly expiresAtWall: number;
      readonly expiresAtMono: number;
    }
  >();
  readonly deadTokens: string[] = [];
  readonly knownDeviceIds = new Set<string>();
  readonly successesByWindow = new Map<number, number>();
  private mintHook:
    | ((mint: {
        resolve: (value: MintedDeviceSession | undefined) => void;
        reject: (error: Error) => void;
      }) => void)
    | null = null;

  constructor(baseDir: string) {
    this.dir = mkdtempSync(path.join(baseDir, "pairing-"));
    this.manager = new PairingManager({
      directory: this.dir,
      hostId: "host-fixed",
      getHostName: () => "Desktop",
      getTlsFingerprint: () => "fp-fixed",
      getTenantId: () => "tenant-1",
      now: () => this.nowMs,
      monotonicNow: () => this.monoMs,
      pairingTtlMs: 1_000,
      maxAttempts: 2,
      touchFlushMs: 500,
      rotationGraceMs: 1_000,
      mintDeviceSession: () =>
        new Promise<MintedDeviceSession | undefined>((resolve, reject) => {
          const hook = this.mintHook;
          this.mintHook = null;
          if (hook) {
            hook({ resolve, reject });
          } else {
            resolve({
              sessionCookie: "cookie-fallback",
              sessionMode: "dedicated",
              tenantId: "tenant-1",
            });
          }
        }),
    });
  }

  private recordPairSuccess(windowSeq: number, outcome: PairOutcome): void {
    if (!outcome.ok) return;
    this.liveTokens.set(outcome.payload.device_id, outcome.payload.token);
    this.knownDeviceIds.add(outcome.payload.device_id);
    this.successesByWindow.set(
      windowSeq,
      (this.successesByWindow.get(windowSeq) ?? 0) + 1,
    );
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "open": {
        const w = this.manager.openPairingWindow();
        this.windowSeq += 1;
        this.currentWindowSecrets = {
          windowSeq: this.windowSeq,
          code: w.pair_secret,
          pin: w.pin,
        };
        return { op: "open", windowSeq: this.windowSeq };
      }
      case "close": {
        this.manager.closePairingWindow();
        return { op: "close" };
      }
      case "advance": {
        this.nowMs += a.ms;
        this.monoMs += a.ms;
        for (const [deviceId, entry] of this.graceTokens.entries()) {
          if (
            this.nowMs >= entry.expiresAtWall ||
            this.monoMs >= entry.expiresAtMono
          ) {
            this.graceTokens.delete(deviceId);
            this.deadTokens.push(entry.token);
          }
        }
        return { op: "advance", nowMs: this.nowMs, monoMs: this.monoMs };
      }
      case "rollbackWall": {
        this.nowMs -= a.ms;
        return { op: "rollbackWall", nowMs: this.nowMs };
      }
      case "pairBad": {
        const res = await this.manager.pair({
          device_name: "BadPhone",
          platform: "ios",
          ...(a.via === "code" ? { code: "wrong-code" } : { pin: "999999" }),
        });
        return {
          op: "pair",
          settled: true,
          ok: res.ok,
          code: res.ok ? undefined : res.code,
        };
      }
      case "pairValid": {
        const creds = this.currentWindowSecrets;
        const payload = {
          device_name: a.deviceLabel,
          platform: "ios",
          ...(a.via === "code"
            ? { code: creds?.code ?? "none" }
            : { pin: creds?.pin ?? "000000" }),
        };
        let captured:
          | {
              resolve: (value: MintedDeviceSession | undefined) => void;
              reject: (error: Error) => void;
            }
          | undefined;
        let onMintEntered!: () => void;
        const mintEntered = new Promise<void>((resolve) => {
          onMintEntered = resolve;
        });
        this.mintHook = (controls) => {
          captured = controls;
          onMintEntered();
        };
        const windowSeq = creds?.windowSeq ?? 0;
        const pairPromise = this.manager.pair(payload);
        const raced = await Promise.race([
          pairPromise.then((outcome) => ({ kind: "done" as const, outcome })),
          mintEntered.then(() => ({ kind: "minting" as const })),
        ]);
        this.mintHook = null;
        if (raced.kind === "done") {
          this.recordPairSuccess(windowSeq, raced.outcome);
          return {
            op: "pair",
            settled: true,
            ok: raced.outcome.ok,
            code: raced.outcome.ok ? undefined : raced.outcome.code,
            windowSeq,
          };
        }
        const slot = this.nextMintSlot++;
        this.pendingMints.push({
          slot,
          windowSeq,
          resolve: captured!.resolve,
          reject: captured!.reject,
          done: pairPromise,
        });
        return { op: "pair", settled: false, slot, windowSeq };
      }
      case "finishMint": {
        const idx = this.pendingMints.findIndex((m) => m.slot === a.slot);
        if (idx === -1) {
          return { op: "finishMint", ok: false, code: "NO_SLOT", windowSeq: 0 };
        }
        const [pending] = this.pendingMints.splice(idx, 1);
        if (a.result === "throw") {
          pending!.reject(new Error("mint boom"));
        } else if (a.result === "empty") {
          pending!.resolve(undefined);
        } else {
          pending!.resolve({
            sessionCookie: `cookie-${pending!.slot}`,
            sessionMode: a.result,
            tenantId: "tenant-1",
          });
        }
        const outcome = await pending!.done;
        this.recordPairSuccess(pending!.windowSeq, outcome);
        return {
          op: "finishMint",
          ok: outcome.ok,
          code: outcome.ok ? undefined : outcome.code,
          windowSeq: pending!.windowSeq,
        };
      }
      case "touch": {
        const devices = this.manager.listDevices();
        const target = devices[a.idx];
        if (!target) return { op: "touch", touched: false };
        this.manager.touchDevice(target.device_id);
        return { op: "touch", touched: true };
      }
      case "rotate": {
        const devices = this.manager.listDevices();
        const target = devices[a.idx];
        if (!target) return { op: "rotate", rotated: false };
        const prev = this.liveTokens.get(target.device_id);
        const priorGrace = this.graceTokens.get(target.device_id);
        const res = this.manager.rotateToken(target.device_id);
        if (!res) return { op: "rotate", rotated: false };
        if (priorGrace) this.deadTokens.push(priorGrace.token);
        if (prev) {
          this.graceTokens.set(target.device_id, {
            token: prev,
            expiresAtWall: this.nowMs + 1_000,
            expiresAtMono: this.monoMs + 1_000,
          });
        }
        this.liveTokens.set(target.device_id, res.token);
        return { op: "rotate", rotated: true };
      }
      case "revoke": {
        const devices = this.manager.listDevices();
        const target = devices[a.idx];
        if (!target) return { op: "revoke", revoked: false };
        const prev = this.liveTokens.get(target.device_id);
        const priorGrace = this.graceTokens.get(target.device_id);
        const ok = this.manager.revokeDevice(target.device_id);
        if (ok) {
          this.liveTokens.delete(target.device_id);
          this.graceTokens.delete(target.device_id);
          if (prev) this.deadTokens.push(prev);
          if (priorGrace) this.deadTokens.push(priorGrace.token);
        }
        return { op: "revoke", revoked: ok };
      }
      case "revokeAll": {
        const count = this.manager.revokeAllDevices();
        for (const token of this.liveTokens.values()) {
          this.deadTokens.push(token);
        }
        for (const entry of this.graceTokens.values()) {
          this.deadTokens.push(entry.token);
        }
        this.liveTokens.clear();
        this.graceTokens.clear();
        return { op: "revokeAll", count };
      }
      case "flush": {
        this.manager.flush();
        return { op: "flush" };
      }
    }
  }

  observe(): Snap {
    const devices = this.manager.listDevices();
    const liveIds = new Set(devices.map((d) => d.device_id));

    let activeTokensValid = true;
    for (const [deviceId, token] of this.liveTokens) {
      const strictAuthed = this.manager.authenticateToken(token);
      const graceAuthed = this.manager.authenticateToken(token, {
        allowGrace: true,
      });
      if (
        !strictAuthed ||
        strictAuthed.device_id !== deviceId ||
        !graceAuthed ||
        graceAuthed.device_id !== deviceId
      ) {
        activeTokensValid = false;
      }
    }

    let graceTokensBounded = true;
    for (const [deviceId, entry] of this.graceTokens) {
      const withinBounds =
        this.nowMs < entry.expiresAtWall && this.monoMs < entry.expiresAtMono;
      const strictAuthed = this.manager.authenticateToken(entry.token);
      const graceAuthed = this.manager.authenticateToken(entry.token, {
        allowGrace: true,
      });
      if (strictAuthed !== undefined) {
        graceTokensBounded = false;
      }
      if (withinBounds) {
        if (!graceAuthed || graceAuthed.device_id !== deviceId) {
          graceTokensBounded = false;
        }
      } else if (graceAuthed !== undefined) {
        graceTokensBounded = false;
      }
    }

    let revokedTokensRejected = true;
    for (const token of this.deadTokens) {
      if (
        this.manager.authenticateToken(token) !== undefined ||
        this.manager.authenticateToken(token, { allowGrace: true }) !==
          undefined
      ) {
        revokedTokensRejected = false;
      }
    }

    let everyDeviceHasSession = true;
    for (const d of devices) {
      if (!this.manager.getDeviceSession(d.device_id)) {
        everyDeviceHasSession = false;
      }
    }

    let noOrphanSessions = true;
    for (const id of this.knownDeviceIds) {
      if (!liveIds.has(id) && this.manager.getDeviceSession(id) !== undefined) {
        noOrphanSessions = false;
      }
    }

    // Check disk parity by flushing a fresh reader only when nothing is dirty
    // (we test explicit flush parity via a read-only reload of disk state)
    const reloaded = new PairingManager({
      directory: this.dir,
      hostId: "host-fixed",
      getHostName: () => "Desktop",
      getTlsFingerprint: () => "fp-fixed",
      getTenantId: () => "tenant-1",
      now: () => this.nowMs,
      monotonicNow: () => this.monoMs,
      mintDeviceSession: async () => undefined,
    });
    for (const entry of this.graceTokens.values()) {
      if (
        reloaded.authenticateToken(entry.token, { allowGrace: true }) !==
        undefined
      ) {
        graceTokensBounded = false;
      }
    }
    const diskMatchesMemoryAfterFlush =
      reloaded.deviceCount() === this.manager.deviceCount() &&
      devices.every((d) => {
        const onDisk = reloaded.getDevice(d.device_id);
        return (
          onDisk !== undefined &&
          onDisk.token_hash === d.token_hash &&
          reloaded.getDeviceSession(d.device_id)?.session_cookie ===
            this.manager.getDeviceSession(d.device_id)?.session_cookie
        );
      });
    reloaded.flush();

    let windowSuccessMax = 0;
    for (const count of this.successesByWindow.values()) {
      if (count > windowSuccessMax) windowSuccessMax = count;
    }

    return {
      pairingOpen: this.manager.isPairingOpen(),
      pairingCompleting: this.manager.isPairingCompleting(),
      lastOutcomeKind: this.manager.lastPairingOutcome()?.kind ?? null,
      inFlightMints: this.pendingMints.length,
      deviceCount: this.manager.deviceCount(),
      activeTokensValid,
      graceTokensBounded,
      revokedTokensRejected,
      everyDeviceHasSession,
      noOrphanSessions,
      diskMatchesMemoryAfterFlush,
      windowSuccessMax,
    };
  }

  close(): void {
    for (const pending of this.pendingMints.splice(0)) {
      pending.resolve(undefined);
    }
    this.manager.flush();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

const pairingHost = host<PairingHarness, Act, Reply, Snap>({
  open: (ctx) => new PairingHarness(ctx.dataDir ?? os.tmpdir()),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<
  Act,
  Record<string, never>,
  { pairing: typeof pairingHost }
>({
  id: "companion-pairing",
  maxSteps: 14,
  hosts: { pairing: pairingHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.pairing;
    const snap = w.snapshots.pairing;
    const out: Choice<Act>[] = [
      choice({ op: "open" }, 2),
      choice({ op: "close" }),
      choice({ op: "advance", ms: 500 }),
      choice({ op: "advance", ms: 1_000 }),
      choice({ op: "rollbackWall", ms: 2_000 }),
      choice({ op: "pairValid", via: "code", deviceLabel: `dev-${w.step}` }, 3),
      choice({ op: "pairValid", via: "pin", deviceLabel: `pin-${w.step}` }, 2),
      choice({ op: "pairBad", via: "pin" }),
      choice({ op: "flush" }),
    ];
    for (const pending of app.pendingMints) {
      out.push(
        choice(
          { op: "finishMint", slot: pending.slot, result: "dedicated" },
          2,
        ),
      );
      out.push(
        choice({ op: "finishMint", slot: pending.slot, result: "empty" }),
      );
      out.push(
        choice({ op: "finishMint", slot: pending.slot, result: "throw" }),
      );
    }
    for (let idx = 0; idx < snap.deviceCount; idx += 1) {
      out.push(choice({ op: "touch", idx }));
      out.push(choice({ op: "rotate", idx }));
      out.push(choice({ op: "revoke", idx }));
    }
    if (snap.deviceCount > 0) {
      out.push(choice({ op: "revokeAll" }));
    }
    return out;
  },
  act(w, a) {
    w.hosts.pairing.send(a);
  },
  check(w) {
    const s = w.snapshots.pairing;
    assert(s.activeTokensValid, "active-tokens-valid");
    assert(s.graceTokensBounded, "grace-tokens-bounded");
    assert(s.revokedTokensRejected, "dead-tokens-rejected");
    assert(s.everyDeviceHasSession, "every-device-has-session");
    assert(s.noOrphanSessions, "no-orphan-sessions");
    assert(s.windowSuccessMax <= 1, "single-use-window");
    expect(s.pairingCompleting, "completing-matches-inflight").toEqual(
      s.inFlightMints > 0,
    );
    assert(
      !(s.pairingOpen && s.lastOutcomeKind !== null),
      "open-window-has-no-stale-outcome",
      `open pairing window has stale lastOutcomeKind=${s.lastOutcomeKind}`,
    );
    assert(s.diskMatchesMemoryAfterFlush, "disk-matches-memory");
  },
});
