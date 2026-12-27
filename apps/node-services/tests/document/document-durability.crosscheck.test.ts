import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readRoomDocumentBlocks } from "@linger/document-model";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";

import type {
  DocumentBodySave,
  DocumentBodySaveResult,
  DocumentBodyStore,
  DocumentReferenceCheck,
  LoadedDocumentBody,
} from "../../src/document/bodies.js";
import { ConnectionDisconnects } from "../../src/document/connection-disconnects.js";
import {
  DocumentChangeCoordinator,
  type DocumentChangeComputation,
} from "../../src/document/document-changes.js";
import { DocumentFailureEvidenceStore } from "../../src/document/failure-evidence.js";
import { RealtimeAdmissionController } from "../../src/document/realtime-admission.js";
import { DocumentDurabilityCoordinator } from "../../src/document/realtime-durability.js";
import { DocumentOrderingQueue } from "../../src/document/realtime-ordering.js";
import {
  DocumentSessionManager,
  type RoomDocumentConnectionContext,
} from "../../src/document/realtime-session.js";
import {
  appendToFirstText,
  createInitialState,
  documentId as defaultDocumentId,
  MemoryDocumentBodies,
  signConnectionToken,
  connectionTokenKey,
} from "./realtime-test-support.js";

const CLIENT_EDIT_MARKER = "[c1]";
const SERVER_EDIT_MARKER = "[s1]";
const SERVER_OPERATION_ID = "crosscheck_server_op_1";

interface TlaSet {
  readonly $set: string[];
}

type DrainPhase = "idle" | "saving" | "adopting";
type ChangePhase =
  | "idle"
  | "read_base"
  | "saving"
  | "reconciling_applied"
  | "reconciling_stale"
  | "retry_loop"
  | "retryable_error"
  | "applied"
  | "exhausted";

interface DocumentDurabilityTraceStep {
  readonly action: string;
  readonly dbSeq: number;
  readonly dbEdits: TlaSet;
  readonly opRecorded: boolean;
  readonly opSavedSeq: number;
  readonly resOpen: boolean;
  readonly resSeq: number;
  readonly resEdits: TlaSet;
  readonly hasOpenClient: boolean;
  readonly pendingOpen: boolean;
  readonly ackedSeq: number;
  readonly ackedEdits: TlaSet;
  readonly appliedSeq: number;
  readonly appliedEdits: TlaSet;
  readonly pending: TlaSet;
  readonly drainPhase: DrainPhase;
  readonly changePhase: ChangePhase;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function tlaSet(items: readonly string[]): TlaSet {
  return { $set: [...new Set(items)].sort() };
}

function extractEditsFromState(stateBytes: Uint8Array): string[] {
  const blocks = readRoomDocumentBlocks(stateBytes);
  const fullText = blocks
    .map((block) =>
      Array.isArray(block.content)
        ? block.content
            .map((part) =>
              typeof part === "object" &&
              part !== null &&
              "text" in part &&
              typeof part.text === "string"
                ? part.text
                : "",
            )
            .join("")
        : "",
    )
    .join("\n");
  const edits: string[] = [];
  if (fullText.includes(CLIENT_EDIT_MARKER)) edits.push("c1");
  if (fullText.includes(SERVER_EDIT_MARKER)) edits.push("s1");
  return edits;
}

function computeServerEdit(): DocumentChangeComputation {
  return async (stateBytes) => {
    const doc = new Y.Doc({ gc: true });
    Y.applyUpdate(doc, stateBytes);
    const vector = Y.encodeStateVector(doc);
    appendToFirstText(doc, ` ${SERVER_EDIT_MARKER}`);
    const result = {
      update: Y.encodeStateAsUpdate(doc, vector),
      stateBytes: Y.encodeStateAsUpdate(doc),
      stateVector: Y.encodeStateVector(doc),
      title: "",
      assetIds: [],
      threadIds: [],
    };
    doc.destroy();
    return result;
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface InitialFixture {
  readonly stateBytes: Uint8Array;
  readonly stateVector: Uint8Array;
}

/**
 * Drives the real Document Runtime durability stack (MemoryDocumentBodies,
 * DocumentDurabilityCoordinator, DocumentOrderingQueue, DocumentSessionManager,
 * DocumentChangeCoordinator, ConnectionDisconnects, RealtimeAdmissionController)
 * and records every observable state transition for TLC trace replay.
 */
class DocumentDurabilityTraceHarness {
  readonly #documentId = defaultDocumentId;
  readonly #innerBodies: MemoryDocumentBodies;
  readonly #bodies: DocumentBodyStore;
  readonly #disconnects = new ConnectionDisconnects();
  readonly #admission = new RealtimeAdmissionController();
  readonly #ordering = new DocumentOrderingQueue();
  readonly #durability: DocumentDurabilityCoordinator;
  readonly #sessions: DocumentSessionManager;
  readonly #changes: DocumentChangeCoordinator;
  readonly #steps: DocumentDurabilityTraceStep[] = [];

  #residentDoc: Y.Doc | undefined;
  #pendingContext: RoomDocumentConnectionContext | undefined;
  #openContexts: RoomDocumentConnectionContext[] = [];
  #hasOpenClient = false;
  #pendingOpen = false;
  #ackedSeq = 0;
  #ackedEdits: string[] = [];
  #appliedSeq = 0;
  #appliedEdits: string[] = [];
  #drainPhase: DrainPhase = "idle";
  #changePhase: ChangePhase = "idle";

  #activeOpenLoadCount = 0;
  #inOpenCall = false;
  #sessionTokenCounter = 0;
  #clientEditUsed = false;

  #pauseAfterOpenLoadGate: Deferred<void> | undefined;
  #openLoadObserved: Deferred<void> | undefined;
  #pauseBeforeDrainSaveGate: Deferred<void> | undefined;
  #drainSaveEntered: Deferred<void> | undefined;
  #injectDrainLostReplyOnce = false;
  #drainLostReplyObserved: Deferred<void> | undefined;
  #pauseBeforeChangeSaveGate: Deferred<void> | undefined;
  #changeComputeEntered: Deferred<void> | undefined;
  #injectChangeLostReplyOnce = false;
  #expectDrainCommitAck = false;
  #expectDrainAdoptAck = false;

  constructor(initial: InitialFixture, evidenceDir: string) {
    this.#innerBodies = new MemoryDocumentBodies();
    this.#innerBodies.put(initial, { documentId: this.#documentId });

    this.#bodies = {
      load: async (id: string): Promise<LoadedDocumentBody | undefined> => {
        const loaded = await this.#innerBodies.load(id);
        if (this.#inOpenCall) {
          this.#activeOpenLoadCount += 1;
          if (this.#activeOpenLoadCount === 1) {
            this.#record("SessionOpenLoad");
            this.#openLoadObserved?.resolve();
            if (this.#pauseAfterOpenLoadGate) {
              const gate = this.#pauseAfterOpenLoadGate;
              this.#pauseAfterOpenLoadGate = undefined;
              await gate.promise;
            }
          }
        }
        return loaded;
      },
      save: async (save: DocumentBodySave): Promise<DocumentBodySaveResult> => {
        if (save.operation === undefined) {
          // Client durability drain save.
          if (this.#drainPhase === "adopting") {
            // #adoptSavedBody finished without invoking onCommitted because
            // resident head was already >= loaded DB seq.
            this.#expectDrainAdoptAck = false;
            this.#drainPhase = "idle";
            this.#record("DrainAdopt");
          }
          if (this.#drainPhase === "idle") {
            this.#drainPhase = "saving";
            this.#record("DrainStart");
          }
          this.#drainSaveEntered?.resolve();
          if (this.#pauseBeforeDrainSaveGate) {
            const gate = this.#pauseBeforeDrainSaveGate;
            this.#pauseBeforeDrainSaveGate = undefined;
            await gate.promise;
          }
          if (this.#injectDrainLostReplyOnce) {
            this.#injectDrainLostReplyOnce = false;
            this.#innerBodies.apply(save);
            this.#record("DrainSaveLostReply");
            this.#drainLostReplyObserved?.resolve();
            throw new Error("Simulated transient lost drain save reply");
          }
          const result = await this.#innerBodies.save(save);
          if (result.kind === "saved") {
            this.#expectDrainCommitAck = true;
          } else if (result.kind === "stale") {
            this.#drainPhase = "adopting";
            this.#expectDrainAdoptAck = true;
            this.#record("DrainSaveStale");
          }
          return result;
        }

        // Server change save.
        if (this.#injectChangeLostReplyOnce) {
          this.#injectChangeLostReplyOnce = false;
          this.#innerBodies.apply(save);
          throw new Error("Simulated transient lost change save reply");
        }
        const result = await this.#innerBodies.save(save);
        if (result.kind === "stale") {
          if (this.#durability.hasDocument(save.documentId)) {
            this.#changePhase = "reconciling_stale";
          } else {
            this.#changePhase = "retry_loop";
          }
          this.#record("ChangeSaveStale");
        }
        return result;
      },
      findOperation: async (id: string, operationId: string) => {
        const earlier = await this.#innerBodies.findOperation(id, operationId);
        if (earlier !== undefined) {
          const isOpen = this.#durability.hasDocument(id);
          const currentResSeq = isOpen
            ? this.#durability.captureCommittedState(id).head.persisted_seq
            : 0;
          if (
            isOpen &&
            (this.#drainPhase === "saving" || currentResSeq < earlier.seq)
          ) {
            this.#changePhase = "reconciling_applied";
          } else {
            this.#changePhase = "applied";
            this.#appliedSeq = earlier.seq;
            this.#appliedEdits = ["s1"];
          }
        } else {
          this.#changePhase = "read_base";
        }
        this.#record("ChangeStartFindOp");
        return earlier;
      },
      checkReferences: (input): Promise<DocumentReferenceCheck> =>
        this.#innerBodies.checkReferences(input),
      close: () => this.#innerBodies.close(),
    };

    this.#durability = new DocumentDurabilityCoordinator({
      bodies: this.#bodies,
      maxUnsavedBacklogBytes: 4 << 20,
      failureEvidence: new DocumentFailureEvidenceStore({
        directory: evidenceDir,
        runtimeInstanceId: "crosscheck-doc-runtime",
      }),
      onNewerBody: (_id, update) => {
        if (this.#residentDoc) {
          Y.applyUpdate(this.#residentDoc, update);
        }
      },
      onCommitted: (id, head) => {
        if (this.#hasOpenClient) {
          const captured = this.#durability.captureCommittedState(id);
          this.#ackedSeq = head.persisted_seq;
          this.#ackedEdits = extractEditsFromState(captured.stateBytes);
        }
        if (this.#expectDrainCommitAck) {
          this.#expectDrainCommitAck = false;
          this.#drainPhase = "idle";
          this.#record("DrainSaveSuccess");
        } else if (this.#expectDrainAdoptAck) {
          this.#expectDrainAdoptAck = false;
          this.#drainPhase = "idle";
          this.#record("DrainAdopt");
        }
      },
    });

    this.#sessions = new DocumentSessionManager({
      disconnects: this.#disconnects,
      connectionTokenKey,
      durability: this.#durability,
      ordering: this.#ordering,
      bodies: this.#bodies,
    });

    const changeDurabilityProxy = {
      captureCommittedState: (id: string) =>
        this.#durability.captureCommittedState(id),
      commitExternalUpdate: (
        input: Parameters<
          DocumentDurabilityCoordinator["commitExternalUpdate"]
        >[0],
      ) => this.#durability.commitExternalUpdate(input),
      settleAppend: (id: string) => this.#durability.settleAppend(id),
      hasDocument: (id: string) => this.#durability.hasDocument(id),
      getPermanentFailure: (id: string) =>
        this.#durability.getPermanentFailure(id),
      reconcileSavedBody: (id: string, opts?: { minSeq?: number }) =>
        this.#durability.reconcileSavedBody(id, opts),
      noteBodyChange: (id: string) => {
        this.#durability.noteBodyChange(id);
        if (this.#changePhase === "reconciling_stale") {
          this.#changePhase = "retry_loop";
          this.#record("ChangeReconcileStaleDone");
        }
      },
    };

    this.#changes = new DocumentChangeCoordinator({
      durability: changeDurabilityProxy,
      ordering: this.#ordering,
      bodies: this.#bodies,
      getResidentDocument: (id) =>
        id === this.#documentId && this.#residentDoc !== undefined
          ? { waitForBroadcast: async () => undefined }
          : undefined,
    });
  }

  get steps(): readonly DocumentDurabilityTraceStep[] {
    return this.#steps;
  }

  get resOpen(): boolean {
    return this.#durability.hasDocument(this.#documentId);
  }

  get hasOpenClient(): boolean {
    return this.#hasOpenClient;
  }

  get pendingOpen(): boolean {
    return this.#pendingOpen;
  }

  get clientEditUsed(): boolean {
    return this.#clientEditUsed;
  }

  get hasPendingMutations(): boolean {
    return this.#durability.hasUnsavedMutations(this.#documentId);
  }

  get changePhase(): ChangePhase {
    return this.#changePhase;
  }

  get dbSeq(): number {
    return this.#innerBodies.rows.get(this.#documentId)!.seq;
  }

  #snapshot(action: string): DocumentDurabilityTraceStep {
    const row = this.#innerBodies.rows.get(this.#documentId)!;
    const op = row.operations.find((entry) => entry.id === SERVER_OPERATION_ID);
    const resOpen = this.#durability.hasDocument(this.#documentId);
    const resCaptured = resOpen
      ? this.#durability.captureCommittedState(this.#documentId)
      : undefined;
    const hasPending = this.#durability.hasUnsavedMutations(this.#documentId);

    return {
      action,
      dbSeq: row.seq,
      dbEdits: tlaSet(extractEditsFromState(row.state)),
      opRecorded: op !== undefined,
      opSavedSeq: op?.seq ?? 0,
      resOpen,
      resSeq: resCaptured ? resCaptured.head.persisted_seq : 0,
      resEdits: tlaSet(
        resCaptured ? extractEditsFromState(resCaptured.stateBytes) : [],
      ),
      hasOpenClient: this.#hasOpenClient,
      pendingOpen: this.#pendingOpen,
      ackedSeq: this.#ackedSeq,
      ackedEdits: tlaSet(this.#ackedEdits),
      appliedSeq: this.#appliedSeq,
      appliedEdits: tlaSet(this.#appliedEdits),
      pending: tlaSet(hasPending ? ["c1"] : []),
      drainPhase: this.#drainPhase,
      changePhase: this.#changePhase,
    };
  }

  #record(action: string): void {
    const step = this.#snapshot(action);
    this.#steps.push(step);
  }

  /**
   * Starts a real `DocumentSessionManager.open` call. When `pauseAfterLoad` is
   * true, returns handles so the caller can interleave concurrent actions
   * between `SessionOpenLoad` and registration/reload.
   */
  startSessionOpen(options: { pauseAfterLoad?: boolean } = {}): {
    readonly loaded: Promise<void>;
    readonly resume: () => void;
    readonly finished: Promise<void>;
  } {
    const gate = options.pauseAfterLoad ? createDeferred<void>() : undefined;
    const loadedSignal = createDeferred<void>();
    this.#pauseAfterOpenLoadGate = gate;
    this.#openLoadObserved = loadedSignal;

    const actorKey = `actor_${++this.#sessionTokenCounter}`;
    const token = signConnectionToken({
      actorKey,
      documentName: this.#documentId,
      sessionId: `session_${this.#sessionTokenCounter}`,
    });
    const admissionLease = this.#admission.reserveConnection();

    this.#inOpenCall = true;
    this.#activeOpenLoadCount = 0;

    const finished = (async () => {
      const context = await this.#sessions.open(
        this.#documentId,
        token,
        admissionLease,
      );
      const reloadCount = this.#activeOpenLoadCount;
      this.#inOpenCall = false;

      if (this.#hasOpenClient || this.#pendingOpen) {
        // Warm registration: durability already held this document.
        const captured = this.#durability.captureCommittedState(
          this.#documentId,
        );
        this.#openContexts.push(context);
        if (this.#pendingContext) {
          this.#openContexts.push(this.#pendingContext);
          this.#pendingContext = undefined;
        }
        this.#pendingOpen = false;
        this.#hasOpenClient = true;
        this.#ackedSeq = captured.head.persisted_seq;
        this.#ackedEdits = extractEditsFromState(captured.stateBytes);
        this.#residentDoc ??= this.#sessions.load(this.#documentId, context);
        this.#record("SessionOpenRegisterWarm");
      } else {
        this.#pendingContext = context;
        this.#pendingOpen = true;
        this.#record(
          reloadCount > 1
            ? "SessionOpenColdReloadRegister"
            : "SessionOpenColdRegister",
        );
      }
    })();

    return {
      loaded: loadedSignal.promise,
      resume: () => gate?.resolve(),
      finished,
    };
  }

  async openColdAndEstablish(): Promise<void> {
    const op = this.startSessionOpen();
    await op.finished;
    this.establishPendingOpen();
  }

  establishPendingOpen(): void {
    const context = this.#pendingContext;
    if (!context) {
      throw new Error("Expected a pendingOpen session to establish");
    }
    this.#pendingContext = undefined;
    this.#residentDoc = this.#sessions.load(this.#documentId, context);
    this.#openContexts.push(context);
    this.#pendingOpen = false;
    this.#hasOpenClient = true;
    const captured = this.#durability.captureCommittedState(this.#documentId);
    this.#ackedSeq = captured.head.persisted_seq;
    this.#ackedEdits = extractEditsFromState(captured.stateBytes);
    this.#record("SessionOpenEstablish");
  }

  abortPendingOpen(): void {
    const context = this.#pendingContext;
    if (!context) {
      throw new Error("Expected a pendingOpen session to abort");
    }
    this.#pendingContext = undefined;
    this.#pendingOpen = false;
    context.disconnectMark.release();
    context.admission.release();
    if (!this.#disconnects.hasHolders(this.#documentId)) {
      this.#durability.releaseDocument(this.#documentId);
    }
    this.#record("SessionOpenAbortRelease");
  }

  closeAndUnload(): void {
    if (!this.#hasOpenClient) {
      throw new Error("Expected an open client to unload");
    }
    this.#residentDoc?.destroy();
    this.#residentDoc = undefined;
    for (const ctx of this.#openContexts.splice(0)) {
      ctx.disconnectMark.release();
      ctx.admission.release();
    }
    if (this.#pendingContext) {
      this.#pendingContext.disconnectMark.release();
      this.#pendingContext.admission.release();
      this.#pendingContext = undefined;
    }
    this.#pendingOpen = false;
    this.#hasOpenClient = false;
    this.#durability.releaseDocument(this.#documentId);
    this.#record("SessionCloseUnload");
  }

  clientMutate(): void {
    if (!this.#hasOpenClient || !this.#residentDoc || this.#clientEditUsed) {
      throw new Error("Cannot apply client mutation in current state");
    }
    const vector = Y.encodeStateVector(this.#residentDoc);
    appendToFirstText(this.#residentDoc, ` ${CLIENT_EDIT_MARKER}`);
    const update = Y.encodeStateAsUpdate(this.#residentDoc, vector);
    const frameToken = {};
    this.#durability.reserveMutation({
      connection: frameToken,
      documentId: this.#documentId,
      actorId: "actor_client",
      update,
    });
    this.#durability.recordAppliedMutation({
      connection: frameToken,
      documentId: this.#documentId,
    });
    this.#clientEditUsed = true;
    this.#record("ClientMutate");
  }

  startDrain(
    options: { pauseBeforeSave?: boolean; injectLostReplyOnce?: boolean } = {},
  ): {
    readonly saveEntered: Promise<void>;
    readonly lostReplyObserved: Promise<void>;
    readonly resumeSave: () => void;
    readonly finished: Promise<void>;
  } {
    const gate = options.pauseBeforeSave ? createDeferred<void>() : undefined;
    const entered = createDeferred<void>();
    const lostObserved = createDeferred<void>();
    this.#pauseBeforeDrainSaveGate = gate;
    this.#drainSaveEntered = entered;
    this.#injectDrainLostReplyOnce = Boolean(options.injectLostReplyOnce);
    this.#drainLostReplyObserved = lostObserved;

    const finished = this.#durability.flush(this.#documentId).then(() => {
      if (this.#drainPhase === "adopting") {
        this.#drainPhase = "idle";
        this.#record("DrainAdopt");
      }
    });

    return {
      saveEntered: entered.promise,
      lostReplyObserved: lostObserved.promise,
      resumeSave: () => gate?.resolve(),
      finished,
    };
  }

  startServerChange(
    options: { pauseBeforeSave?: boolean; injectLostReplyOnce?: boolean } = {},
  ): {
    readonly computeEntered: Promise<void>;
    readonly resumeSave: () => void;
    readonly finished: Promise<"applied" | "retryable_error">;
  } {
    const gate = options.pauseBeforeSave ? createDeferred<void>() : undefined;
    const computeEntered = createDeferred<void>();
    this.#pauseBeforeChangeSaveGate = gate;
    this.#changeComputeEntered = computeEntered;
    this.#injectChangeLostReplyOnce = Boolean(options.injectLostReplyOnce);

    const baseCompute = computeServerEdit();
    const compute: DocumentChangeComputation = async (stateBytes) => {
      this.#changePhase = "saving";
      this.#record("ChangeReadBase");
      const computed = await baseCompute(stateBytes);
      this.#changeComputeEntered?.resolve();
      if (this.#pauseBeforeChangeSaveGate) {
        const g = this.#pauseBeforeChangeSaveGate;
        this.#pauseBeforeChangeSaveGate = undefined;
        await g.promise;
      }
      return computed;
    };

    const finished = this.#changes
      .apply({
        documentId: this.#documentId,
        operationId: SERVER_OPERATION_ID,
        actorId: "actor_server",
        compute,
      })
      .then(
        (res): "applied" => {
          if (res.status !== "applied") {
            throw new Error(`Unexpected change status: ${res.status}`);
          }
          if (this.#changePhase === "reconciling_applied") {
            this.#changePhase = "applied";
            this.#appliedSeq = res.seq;
            this.#appliedEdits = ["s1"];
            this.#record("ChangeReconcileAppliedDone");
          } else if (this.#changePhase !== "applied") {
            this.#changePhase = "applied";
            this.#appliedSeq = res.seq;
            this.#appliedEdits = ["s1"];
            this.#record("ChangeSaveCommit");
          }
          return "applied";
        },
        (): "retryable_error" => {
          this.#changePhase = "retryable_error";
          this.#record("ChangeSaveLostReply");
          return "retryable_error";
        },
      );

    return {
      computeEntered: computeEntered.promise,
      resumeSave: () => gate?.resolve(),
      finished,
    };
  }

  cleanup(): void {
    this.#residentDoc?.destroy();
    this.#residentDoc = undefined;
    for (const ctx of this.#openContexts.splice(0)) {
      ctx.disconnectMark.release();
      ctx.admission.release();
    }
    if (this.#pendingContext) {
      this.#pendingContext.disconnectMark.release();
      this.#pendingContext.admission.release();
      this.#pendingContext = undefined;
    }
    this.#durability.releaseDocument(this.#documentId);
  }
}

function assertLocalTraceInvariants(
  name: string,
  steps: readonly DocumentDurabilityTraceStep[],
): void {
  expect(steps.length, `${name}: trace must be non-empty`).toBeGreaterThan(0);
  for (const [idx, step] of steps.entries()) {
    const label = `${name}[${idx}:${step.action}]`;
    expect(step.ackedSeq, `${label}: ackedSeq <= dbSeq`).toBeLessThanOrEqual(
      step.dbSeq,
    );
    for (const edit of step.ackedEdits.$set) {
      expect(
        step.dbEdits.$set,
        `${label}: ackedEdits subset dbEdits`,
      ).toContain(edit);
    }
    for (const edit of step.appliedEdits.$set) {
      expect(
        step.dbEdits.$set,
        `${label}: appliedEdits subset dbEdits`,
      ).toContain(edit);
    }
    if (
      step.changePhase === "applied" &&
      step.hasOpenClient &&
      step.resOpen &&
      step.drainPhase === "idle"
    ) {
      expect(
        step.resSeq,
        `${label}: ResidentHasAppliedChange seq`,
      ).toBeGreaterThanOrEqual(step.appliedSeq);
      for (const edit of step.appliedEdits.$set) {
        expect(
          step.resEdits.$set,
          `${label}: ResidentHasAppliedChange edits`,
        ).toContain(edit);
      }
    }
  }
}

interface RecordedTrace {
  readonly name: string;
  readonly steps: readonly DocumentDurabilityTraceStep[];
}

describe("document-durability real-code crosscheck trace recorder", () => {
  let initial: InitialFixture;
  let evidenceDir: string;
  const recordedTraces: RecordedTrace[] = [];

  beforeAll(async () => {
    initial = await createInitialState();
    evidenceDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "linger-doc-crosscheck-evidence-"),
    );
  });

  afterAll(async () => {
    const outDir = process.env.LINGER_FORMAL_CROSSCHECK_DIR;
    if (outDir && recordedTraces.length > 0) {
      await fs.mkdir(outDir, { recursive: true });
      for (const trace of recordedTraces) {
        const jsonl = `${trace.steps.map((step) => JSON.stringify(step)).join("\n")}\n`;
        await fs.writeFile(
          path.join(outDir, `${trace.name}.jsonl`),
          jsonl,
          "utf8",
        );
      }
    }
    if (evidenceDir) {
      await fs.rm(evidenceDir, { recursive: true, force: true });
    }
  });

  async function recordScenario(
    name: string,
    run: (harness: DocumentDurabilityTraceHarness) => Promise<void>,
  ): Promise<void> {
    const harness = new DocumentDurabilityTraceHarness(initial, evidenceDir);
    try {
      await run(harness);
      assertLocalTraceInvariants(name, harness.steps);
      recordedTraces.push({ name, steps: [...harness.steps] });
    } finally {
      harness.cleanup();
    }
  }

  it("records deterministic edge-case traces covering all durability protocol paths", async () => {
    await recordScenario("01-cold-open-establish-close", async (h) => {
      await h.openColdAndEstablish();
      h.closeAndUnload();
    });

    await recordScenario("02-cold-open-client-edit-drain-close", async (h) => {
      await h.openColdAndEstablish();
      h.clientMutate();
      await h.startDrain().finished;
      h.closeAndUnload();
    });

    await recordScenario("03-cold-open-abort-release-reopen", async (h) => {
      const first = h.startSessionOpen();
      await first.finished;
      h.abortPendingOpen();
      await h.openColdAndEstablish();
      h.clientMutate();
      await h.startDrain().finished;
      h.closeAndUnload();
    });

    await recordScenario(
      "04-closed-server-change-then-cold-open",
      async (h) => {
        expect(await h.startServerChange().finished).toBe("applied");
        await h.openColdAndEstablish();
        expect(h.dbSeq).toBe(1);
        h.closeAndUnload();
      },
    );

    await recordScenario("05-open-server-change-publish", async (h) => {
      await h.openColdAndEstablish();
      expect(await h.startServerChange().finished).toBe("applied");
      h.closeAndUnload();
    });

    await recordScenario("06-client-edit-then-server-change", async (h) => {
      await h.openColdAndEstablish();
      h.clientMutate();
      await h.startDrain().finished;
      expect(await h.startServerChange().finished).toBe("applied");
      expect(h.dbSeq).toBe(2);
      h.closeAndUnload();
    });

    await recordScenario("07-server-change-then-client-edit", async (h) => {
      await h.openColdAndEstablish();
      expect(await h.startServerChange().finished).toBe("applied");
      h.clientMutate();
      await h.startDrain().finished;
      expect(h.dbSeq).toBe(2);
      h.closeAndUnload();
    });

    await recordScenario(
      "08-stale-cold-open-reload-after-server-change",
      async (h) => {
        const opener = h.startSessionOpen({ pauseAfterLoad: true });
        await opener.loaded;
        expect(await h.startServerChange().finished).toBe("applied");
        opener.resume();
        await opener.finished;
        h.establishPendingOpen();
        h.closeAndUnload();
      },
    );

    await recordScenario("09-stale-cold-open-reload-after-close", async (h) => {
      await h.openColdAndEstablish();
      h.clientMutate();
      await h.startDrain().finished;
      const second = h.startSessionOpen({ pauseAfterLoad: true });
      await second.loaded;
      h.closeAndUnload();
      second.resume();
      await second.finished;
      h.establishPendingOpen();
      h.closeAndUnload();
    });

    await recordScenario("10-warm-open-register-idle", async (h) => {
      await h.openColdAndEstablish();
      const warm = h.startSessionOpen();
      await warm.finished;
      h.clientMutate();
      await h.startDrain().finished;
      h.closeAndUnload();
    });

    await recordScenario("11-warm-open-while-pending-open", async (h) => {
      const first = h.startSessionOpen();
      await first.finished;
      const warm = h.startSessionOpen();
      await warm.finished;
      expect(await h.startServerChange().finished).toBe("applied");
      h.closeAndUnload();
    });

    await recordScenario("12-drain-lost-reply-retry-recovery", async (h) => {
      await h.openColdAndEstablish();
      h.clientMutate();
      await h.startDrain({ injectLostReplyOnce: true }).finished;
      expect(h.dbSeq).toBe(1);
      h.closeAndUnload();
    });

    await recordScenario("13-drain-lost-reply-warm-open-adopts", async (h) => {
      await h.openColdAndEstablish();
      h.clientMutate();
      const drain = h.startDrain({ injectLostReplyOnce: true });
      await drain.lostReplyObserved;
      const warm = h.startSessionOpen();
      await warm.finished;
      await drain.finished;
      h.closeAndUnload();
    });

    await recordScenario(
      "14-server-change-lost-reply-reconcile-closed",
      async (h) => {
        expect(
          await h.startServerChange({ injectLostReplyOnce: true }).finished,
        ).toBe("retryable_error");
        expect(await h.startServerChange().finished).toBe("applied");
        await h.openColdAndEstablish();
        h.closeAndUnload();
      },
    );

    await recordScenario(
      "15-server-change-lost-reply-reconcile-open",
      async (h) => {
        await h.openColdAndEstablish();
        expect(
          await h.startServerChange({ injectLostReplyOnce: true }).finished,
        ).toBe("retryable_error");
        expect(await h.startServerChange().finished).toBe("applied");
        h.closeAndUnload();
      },
    );

    await recordScenario(
      "16-concurrent-change-commit-forces-drain-stale-adopt",
      async (h) => {
        await h.openColdAndEstablish();
        h.clientMutate();
        const change = h.startServerChange({ pauseBeforeSave: true });
        await change.computeEntered;
        const drain = h.startDrain({ pauseBeforeSave: true });
        await drain.saveEntered;
        change.resumeSave();
        expect(await change.finished).toBe("applied");
        drain.resumeSave();
        await drain.finished;
        expect(h.dbSeq).toBe(2);
        h.closeAndUnload();
      },
    );

    await recordScenario(
      "17-concurrent-change-lost-reply-forces-drain-adopt-then-findop",
      async (h) => {
        await h.openColdAndEstablish();
        h.clientMutate();
        const change = h.startServerChange({
          pauseBeforeSave: true,
          injectLostReplyOnce: true,
        });
        await change.computeEntered;
        const drain = h.startDrain({ pauseBeforeSave: true });
        await drain.saveEntered;
        change.resumeSave();
        expect(await change.finished).toBe("retryable_error");
        drain.resumeSave();
        await drain.finished;
        expect(await h.startServerChange().finished).toBe("applied");
        expect(h.dbSeq).toBe(2);
        h.closeAndUnload();
      },
    );

    await recordScenario(
      "18-drain-commits-first-forces-change-stale-reconcile-retry",
      async (h) => {
        await h.openColdAndEstablish();
        h.clientMutate();
        const change = h.startServerChange({ pauseBeforeSave: true });
        await change.computeEntered;
        const drain = h.startDrain();
        await drain.finished;
        change.resumeSave();
        expect(await change.finished).toBe("applied");
        expect(h.dbSeq).toBe(2);
        h.closeAndUnload();
      },
    );

    await recordScenario(
      "19-stale-open-reloads-after-change-lost-reply-and-reconciles",
      async (h) => {
        const opener = h.startSessionOpen({ pauseAfterLoad: true });
        await opener.loaded;
        expect(
          await h.startServerChange({ injectLostReplyOnce: true }).finished,
        ).toBe("retryable_error");
        opener.resume();
        await opener.finished;
        h.establishPendingOpen();
        expect(await h.startServerChange().finished).toBe("applied");
        h.closeAndUnload();
      },
    );

    await recordScenario(
      "20-server-change-lost-reply-then-client-edit-then-reconcile",
      async (h) => {
        await h.openColdAndEstablish();
        expect(
          await h.startServerChange({ injectLostReplyOnce: true }).finished,
        ).toBe("retryable_error");
        h.clientMutate();
        await h.startDrain().finished;
        expect(await h.startServerChange().finished).toBe("applied");
        expect(h.dbSeq).toBe(2);
        h.closeAndUnload();
      },
    );

    expect(recordedTraces.length).toBeGreaterThanOrEqual(20);
  });

  it("records 16 deterministic seeded-random traces across valid durability interleavings", async () => {
    for (let idx = 1; idx <= 16; idx += 1) {
      const seed = 20261200 + idx;
      const rand = mulberry32(seed);
      const name = `${String(20 + idx).padStart(2, "0")}-seeded-random-${String(idx).padStart(2, "0")}`;

      await recordScenario(name, async (h) => {
        let serverLostReplyUsed = false;
        let drainLostReplyUsed = false;

        for (let stepIdx = 0; stepIdx < 12; stepIdx += 1) {
          const choices: Array<() => Promise<void>> = [];

          if (!h.resOpen) {
            choices.push(async () => {
              const opener = h.startSessionOpen();
              await opener.finished;
            });
            if (h.changePhase === "idle") {
              choices.push(async () => {
                const opener = h.startSessionOpen({ pauseAfterLoad: true });
                await opener.loaded;
                const injectLost = !serverLostReplyUsed && rand() < 0.35;
                if (injectLost) serverLostReplyUsed = true;
                await h.startServerChange({ injectLostReplyOnce: injectLost })
                  .finished;
                opener.resume();
                await opener.finished;
              });
            }
          }

          if (h.pendingOpen && !h.hasOpenClient) {
            choices.push(async () => {
              h.establishPendingOpen();
            });
            choices.push(async () => {
              h.abortPendingOpen();
            });
            choices.push(async () => {
              const warm = h.startSessionOpen();
              await warm.finished;
            });
          }

          if (h.hasOpenClient) {
            if (!h.clientEditUsed) {
              choices.push(async () => {
                h.clientMutate();
              });
            }
            if (h.hasPendingMutations) {
              choices.push(async () => {
                const injectLost = !drainLostReplyUsed && rand() < 0.25;
                if (injectLost) drainLostReplyUsed = true;
                await h.startDrain({ injectLostReplyOnce: injectLost })
                  .finished;
              });
              if (h.changePhase === "idle") {
                choices.push(async () => {
                  const change = h.startServerChange({ pauseBeforeSave: true });
                  await change.computeEntered;
                  if (rand() < 0.5) {
                    const drain = h.startDrain({ pauseBeforeSave: true });
                    await drain.saveEntered;
                    change.resumeSave();
                    await change.finished;
                    drain.resumeSave();
                    await drain.finished;
                  } else {
                    await h.startDrain().finished;
                    change.resumeSave();
                    await change.finished;
                  }
                });
              }
            } else {
              choices.push(async () => {
                h.closeAndUnload();
              });
              choices.push(async () => {
                const warm = h.startSessionOpen();
                await warm.finished;
              });
            }
          }

          if (h.changePhase === "idle" || h.changePhase === "retryable_error") {
            choices.push(async () => {
              const injectLost =
                h.changePhase === "idle" &&
                !serverLostReplyUsed &&
                rand() < 0.3;
              if (injectLost) serverLostReplyUsed = true;
              await h.startServerChange({ injectLostReplyOnce: injectLost })
                .finished;
            });
          }

          if (choices.length === 0) break;
          const pick = choices[Math.floor(rand() * choices.length)]!;
          await pick();
        }

        // Settle any pending mutations cleanly so ResidentHasAppliedChange is checked at rest.
        if (h.hasPendingMutations) {
          await h.startDrain().finished;
        }
        if (h.changePhase === "retryable_error") {
          await h.startServerChange().finished;
        }
        if (h.pendingOpen && !h.hasOpenClient) {
          h.establishPendingOpen();
        }
      });
    }

    expect(recordedTraces.length).toBeGreaterThanOrEqual(36);
  });
});
