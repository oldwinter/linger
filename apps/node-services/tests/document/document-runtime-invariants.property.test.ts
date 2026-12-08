import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Worker } from "node:worker_threads";

import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import {
  ROOM_DOCUMENT_SCHEMA_VERSION,
  ROOM_DOCUMENT_STATE_HASH_VERSION,
} from "@linger/document-model";
import { createJsonLogger, sha256Hex } from "@linger/service-kit/node";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";

import {
  ConnectionDisconnects,
  type DisconnectMark,
} from "../../src/document/connection-disconnects.js";
import {
  DocumentChangeCoordinator,
  type DocumentChangeComputation,
} from "../../src/document/document-changes.js";
import { DocumentFailureEvidenceStore } from "../../src/document/failure-evidence.js";
import { startDocumentService } from "../../src/document/main.js";
import { DocumentDurabilityCoordinator } from "../../src/document/realtime-durability.js";
import { DocumentOrderingQueue } from "../../src/document/realtime-ordering.js";
import {
  appendToFirstText,
  connectRealtimeClient,
  createInitialState,
  documentId as defaultDocId,
  memoryBodies,
  MemoryDocumentBodies,
  signConnectionToken,
  startRealtimeServer,
  wsUrl,
} from "./realtime-test-support.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function silentLogger() {
  return createJsonLogger({ service: "node-services-doc-pbt", level: "off" });
}

function makeHead(documentId: string, seq: number, stateBytes: Uint8Array) {
  const doc = new Y.Doc({ gc: true });
  Y.applyUpdate(doc, stateBytes);
  const stateVector = Buffer.from(Y.encodeStateVector(doc)).toString("base64");
  doc.destroy();
  return {
    document_id: documentId,
    schema_version: ROOM_DOCUMENT_SCHEMA_VERSION,
    persisted_seq: seq,
    state_vector: stateVector,
    state_hash: sha256Hex(stateBytes),
    state_hash_version: ROOM_DOCUMENT_STATE_HASH_VERSION,
  };
}

function appendServerChange(text: string): DocumentChangeComputation {
  return async (stateBytes) => {
    const doc = new Y.Doc({ gc: true });
    Y.applyUpdate(doc, stateBytes);
    const vector = Y.encodeStateVector(doc);
    appendToFirstText(doc, text);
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("ConnectionDisconnects stateful model invariants (c3688abd8)", () => {
  interface HeldMark {
    readonly docId: string;
    readonly actorId: string;
    readonly mark: DisconnectMark;
    readonly openedDocCount: number;
    readonly openedActorCount: number;
    released: boolean;
  }

  interface DisconnectModel {
    readonly docs: Map<
      string,
      { count: number; actors: Map<string, number>; holders: number }
    >;
    readonly marks: HeldMark[];
  }

  const docArb = fc.constantFrom("doc_a", "doc_b", "doc_c");
  const actorArb = fc.constantFrom("actor_1", "actor_2", "actor_3");

  it("satisfies exact holder presence, idempotent release, size, and disconnect monotonicity under arbitrary sequences", () => {
    class MarkCommand implements fc.Command<
      DisconnectModel,
      ConnectionDisconnects
    > {
      constructor(
        readonly docId: string,
        readonly actorId: string,
      ) {}
      check(): boolean {
        return true;
      }
      run(model: DisconnectModel, real: ConnectionDisconnects): void {
        let entry = model.docs.get(this.docId);
        if (!entry) {
          entry = { count: 0, actors: new Map(), holders: 0 };
          model.docs.set(this.docId, entry);
        }
        entry.holders += 1;
        const mark = real.mark(this.docId, this.actorId);
        model.marks.push({
          docId: this.docId,
          actorId: this.actorId,
          mark,
          openedDocCount: entry.count,
          openedActorCount: entry.actors.get(this.actorId) ?? 0,
          released: false,
        });
        expect(real.hasHolders(this.docId)).toBe(true);
        expect(real.size).toBe(model.docs.size);
        expect(real.isDisconnected(this.docId, this.actorId, mark)).toBe(false);
      }
      toString(): string {
        return `mark(${this.docId},${this.actorId})`;
      }
    }

    class RecordCommand implements fc.Command<
      DisconnectModel,
      ConnectionDisconnects
    > {
      constructor(
        readonly docId: string,
        readonly actorId: string | undefined,
      ) {}
      check(): boolean {
        return true;
      }
      run(model: DisconnectModel, real: ConnectionDisconnects): void {
        const entry = model.docs.get(this.docId);
        if (entry) {
          if (this.actorId === undefined) {
            entry.count += 1;
          } else {
            entry.actors.set(
              this.actorId,
              (entry.actors.get(this.actorId) ?? 0) + 1,
            );
          }
        }
        real.record(this.docId, this.actorId);
        for (const held of model.marks) {
          if (held.docId !== this.docId) continue;
          const live = model.docs.get(this.docId);
          const expectedDisconnected =
            held.released ||
            live === undefined ||
            live.count !== held.openedDocCount ||
            (live.actors.get(held.actorId) ?? 0) !== held.openedActorCount;
          if (!held.released) {
            expect(
              real.isDisconnected(held.docId, held.actorId, held.mark),
            ).toBe(expectedDisconnected);
          }
        }
      }
      toString(): string {
        return `record(${this.docId},${this.actorId ?? "*"})`;
      }
    }

    class ReleaseCommand implements fc.Command<
      DisconnectModel,
      ConnectionDisconnects
    > {
      constructor(
        readonly pickIndex: number,
        readonly repeatCount: number,
      ) {}
      check(model: Readonly<DisconnectModel>): boolean {
        return model.marks.length > 0;
      }
      run(model: DisconnectModel, real: ConnectionDisconnects): void {
        const held = model.marks[this.pickIndex % model.marks.length]!;
        if (!held.released) {
          held.released = true;
          const entry = model.docs.get(held.docId);
          if (entry) {
            entry.holders -= 1;
            if (entry.holders === 0) {
              model.docs.delete(held.docId);
            }
          }
        }
        // Release repeated times must be strictly idempotent.
        for (let i = 0; i < this.repeatCount; i += 1) {
          held.mark.release();
        }
        expect(real.hasHolders(held.docId)).toBe(model.docs.has(held.docId));
        expect(real.size).toBe(model.docs.size);
      }
      toString(): string {
        return `release(${String(this.pickIndex)},x${String(this.repeatCount)})`;
      }
    }

    const commandArb = fc.commands(
      [
        fc.tuple(docArb, actorArb).map(([d, a]) => new MarkCommand(d, a)),
        fc
          .tuple(docArb, fc.option(actorArb, { nil: undefined }))
          .map(([d, a]) => new RecordCommand(d, a)),
        fc
          .tuple(fc.nat(20), fc.integer({ min: 1, max: 3 }))
          .map(([idx, rep]) => new ReleaseCommand(idx, rep)),
      ],
      { maxCommands: 60 },
    );

    fc.assert(
      fc.property(commandArb, (cmds) => {
        const model: DisconnectModel = { docs: new Map(), marks: [] };
        const real = new ConnectionDisconnects();
        fc.modelRun(() => ({ model, real }), cmds);

        // Releasing all remaining marks drops size to 0 and hasHolders to false.
        for (const held of model.marks) {
          held.mark.release();
        }
        expect(real.size).toBe(0);
        expect(real.hasHolders("doc_a")).toBe(false);
        expect(real.hasHolders("doc_b")).toBe(false);
        expect(real.hasHolders("doc_c")).toBe(false);
      }),
      { numRuns: 100 },
    );
  });
});

describe("DocumentOrderingQueue mutex, abort, timeout & cleanup invariants (bd73686eb)", () => {
  it("enforces mutual exclusion per documentId, honors AbortSignal & timeouts, and leaves no stale state", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            docId: fc.constantFrom("doc_1", "doc_2"),
            kind: fc.constantFrom<"mutation" | "session_load">(
              "mutation",
              "session_load",
            ),
            abortMode: fc.constantFrom<"none" | "pre_abort" | "mid_abort">(
              "none",
              "pre_abort",
              "mid_abort",
            ),
            holdMs: fc.integer({ min: 1, max: 5 }),
          }),
          { minLength: 2, maxLength: 10 },
        ),
        async (ops) => {
          const queue = new DocumentOrderingQueue();
          const activeByDoc = new Map<string, number>();

          const tasks = ops.map(async (op) => {
            const controller = new AbortController();
            if (op.kind === "session_load" && op.abortMode === "pre_abort") {
              controller.abort();
            }

            const leasePromise =
              op.kind === "mutation"
                ? queue.acquireMutation(op.docId, 500)
                : queue.acquireSessionLoad(op.docId, 500, controller.signal);

            if (op.kind === "session_load" && op.abortMode === "mid_abort") {
              queueMicrotask(() => controller.abort());
            }

            try {
              const lease = await leasePromise;
              const current = (activeByDoc.get(op.docId) ?? 0) + 1;
              activeByDoc.set(op.docId, current);
              // Strict per-document mutual exclusion invariant.
              expect(current).toBe(1);
              expect(lease.remainingMilliseconds()).toBeGreaterThanOrEqual(0);
              await new Promise((resolve) => setTimeout(resolve, op.holdMs));
              activeByDoc.set(op.docId, current - 1);
              // Idempotent release.
              lease.release();
              lease.release();
            } catch (error) {
              expect(error).toBeInstanceOf(Error);
            }
          });

          await Promise.all(tasks);
          expect(activeByDoc.get("doc_1") ?? 0).toBe(0);
          expect(activeByDoc.get("doc_2") ?? 0).toBe(0);

          // After all active/waiting entries finish, a fresh acquire succeeds immediately.
          const fresh = await queue.acquireMutation("doc_1", 100);
          fresh.release();
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("DocumentDurabilityCoordinator watch, reconcile & broadcast-before-ACK invariants (bd73686eb, b989f5ec1)", () => {
  it("watchOpenBody flags stale on any noteBodyChange/releaseDocument and reconcileSavedBody advances persisted_seq monotonically", async () => {
    const initial = await createInitialState();
    const evidenceDir = await makeTempDir("pbt-durability-");

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<
            "watch" | "note" | "advance" | "reconcile" | "release"
          >("watch", "note", "advance", "reconcile", "release"),
          { minLength: 4, maxLength: 16 },
        ),
        async (steps) => {
          const bodies = new MemoryDocumentBodies();
          bodies.put(initial, { documentId: defaultDocId });
          const coordinator = new DocumentDurabilityCoordinator({
            bodies,
            maxUnsavedBacklogBytes: 4 << 20,
            failureEvidence: new DocumentFailureEvidenceStore({
              directory: evidenceDir,
              runtimeInstanceId: "pbt-instance",
            }),
          });
          const loaded0 = (await bodies.load(defaultDocId))!;
          coordinator.registerDocument({
            documentId: defaultDocId,
            head: makeHead(defaultDocId, loaded0.seq, loaded0.state),
            stateBytes: loaded0.state,
            references: { document_asset_ids: [], document_thread_ids: [] },
          });

          const watchers: Array<{
            watch: ReturnType<DocumentDurabilityCoordinator["watchOpenBody"]>;
            expectStale: boolean;
          }> = [];
          let lastResidentSeq = loaded0.seq;

          for (const step of steps) {
            if (step === "watch") {
              watchers.push({
                watch: coordinator.watchOpenBody(defaultDocId),
                expectStale: false,
              });
            } else if (step === "note") {
              coordinator.noteBodyChange(defaultDocId);
              for (const w of watchers) w.expectStale = true;
            } else if (step === "advance") {
              bodies.commitServerChange((doc) =>
                appendToFirstText(doc, " +srv"),
              );
            } else if (step === "reconcile") {
              const status = await coordinator.reconcileSavedBody(defaultDocId);
              if (coordinator.hasDocument(defaultDocId)) {
                const captured =
                  coordinator.captureCommittedState(defaultDocId);
                expect(captured.head.persisted_seq).toBeGreaterThanOrEqual(
                  lastResidentSeq,
                );
                lastResidentSeq = captured.head.persisted_seq;
                expect(["adopted", "current"]).toContain(status);
              } else {
                expect(status).toBe("unopened");
              }
            } else if (step === "release") {
              const wasOpen = coordinator.hasDocument(defaultDocId);
              coordinator.releaseDocument(defaultDocId);
              if (wasOpen) {
                for (const w of watchers) w.expectStale = true;
              }
            }

            for (const w of watchers) {
              expect(w.watch.isStale()).toBe(w.expectStale);
            }
          }

          // Watch release is idempotent.
          for (const w of watchers) {
            w.watch.release();
            w.watch.release();
          }
          coordinator.releaseDocument(defaultDocId);
        },
      ),
      { numRuns: 25 },
    );
  });

  it("commitExternalUpdate invokes onNewerBody strictly before onCommitted for non-empty updates and skips it for empty updates (b989f5ec1)", async () => {
    const initial = await createInitialState();
    const evidenceDir = await makeTempDir("pbt-external-ack-");

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            nonEmpty: fc.boolean(),
            token: fc.stringMatching(/^[a-z0-9]{1,8}$/),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        async (updates) => {
          const bodies = new MemoryDocumentBodies();
          bodies.put(initial, { documentId: defaultDocId });
          const events: Array<
            | { kind: "newer"; bytes: number; stepSeq: number }
            | { kind: "committed"; seq: number }
          > = [];
          let currentSeq = 0;

          const coordinator = new DocumentDurabilityCoordinator({
            bodies,
            maxUnsavedBacklogBytes: 4 << 20,
            failureEvidence: new DocumentFailureEvidenceStore({
              directory: evidenceDir,
              runtimeInstanceId: "pbt-ext",
            }),
            onNewerBody: (_docId, state) => {
              events.push({
                kind: "newer",
                bytes: state.byteLength,
                stepSeq: currentSeq + 1,
              });
            },
            onCommitted: (_docId, head) => {
              events.push({ kind: "committed", seq: head.persisted_seq });
            },
          });

          const loaded0 = (await bodies.load(defaultDocId))!;
          coordinator.registerDocument({
            documentId: defaultDocId,
            head: makeHead(defaultDocId, loaded0.seq, loaded0.state),
            stateBytes: loaded0.state,
            references: { document_asset_ids: [], document_thread_ids: [] },
          });

          const mirror = new Y.Doc({ gc: true });
          Y.applyUpdate(mirror, loaded0.state);

          for (const step of updates) {
            const eventStart = events.length;
            let updateBytes: Uint8Array;
            if (step.nonEmpty) {
              const sv = Y.encodeStateVector(mirror);
              appendToFirstText(mirror, ` ${step.token}`);
              updateBytes = Y.encodeStateAsUpdate(mirror, sv);
            } else {
              updateBytes = new Uint8Array(0);
            }
            const nextState = Y.encodeStateAsUpdate(mirror);
            const committedHead = makeHead(
              defaultDocId,
              currentSeq + 1,
              nextState,
            );
            coordinator.commitExternalUpdate({
              documentId: defaultDocId,
              basePersistedSeq: currentSeq,
              update: updateBytes,
              committedHead,
            });
            currentSeq += 1;

            const stepEvents = events.slice(eventStart);
            if (step.nonEmpty) {
              expect(stepEvents).toHaveLength(2);
              expect(stepEvents[0]).toMatchObject({
                kind: "newer",
                bytes: updateBytes.byteLength,
              });
              expect(stepEvents[1]).toEqual({
                kind: "committed",
                seq: currentSeq,
              });
            } else {
              expect(stepEvents).toEqual([
                { kind: "committed", seq: currentSeq },
              ]);
            }
          }

          mirror.destroy();
          coordinator.releaseDocument(defaultDocId);
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("DocumentChangeCoordinator resident coherence invariants (bd73686eb)", () => {
  it("keeps open resident persisted_seq >= applied seq across new edits, duplicate operationIds, and stale CAS conflicts", async () => {
    const initial = await createInitialState();
    const evidenceDir = await makeTempDir("pbt-doc-changes-");

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            kind: fc.constantFrom<"new_change" | "replay_prev" | "stale_cas">(
              "new_change",
              "replay_prev",
              "stale_cas",
            ),
            text: fc.stringMatching(/^[a-z0-9]{1,6}$/),
          }),
          { minLength: 2, maxLength: 8 },
        ),
        async (ops) => {
          const bodies = new MemoryDocumentBodies();
          bodies.put(initial, { documentId: defaultDocId });
          const ordering = new DocumentOrderingQueue();
          const residentDoc = new Y.Doc({ gc: true });
          const loaded0 = (await bodies.load(defaultDocId))!;
          Y.applyUpdate(residentDoc, loaded0.state);

          const durability = new DocumentDurabilityCoordinator({
            bodies,
            maxUnsavedBacklogBytes: 4 << 20,
            failureEvidence: new DocumentFailureEvidenceStore({
              directory: evidenceDir,
              runtimeInstanceId: "pbt-change",
            }),
            onNewerBody: (_id, update) => {
              Y.applyUpdate(residentDoc, update);
            },
          });
          durability.registerDocument({
            documentId: defaultDocId,
            head: makeHead(defaultDocId, loaded0.seq, loaded0.state),
            stateBytes: loaded0.state,
            references: { document_asset_ids: [], document_thread_ids: [] },
          });

          const coordinator = new DocumentChangeCoordinator({
            durability,
            ordering,
            bodies,
            getResidentDocument: (id) =>
              id === defaultDocId
                ? { waitForBroadcast: async () => undefined }
                : undefined,
          });

          const appliedOps: string[] = [];
          let opCounter = 0;

          for (const op of ops) {
            if (op.kind === "stale_cas") {
              // Advance canonical store directly behind the resident's back so next save hits stale CAS.
              bodies.commitServerChange((doc) =>
                appendToFirstText(doc, ` bg_${op.text}`),
              );
              const opId = `op_${String(++opCounter)}`;
              const res = await coordinator.apply({
                documentId: defaultDocId,
                operationId: opId,
                actorId: "actor_srv",
                compute: appendServerChange(` ${op.text}`),
              });
              expect(res.status).toBe("applied");
              if (res.status === "applied") {
                appliedOps.push(opId);
                expect(
                  durability.captureCommittedState(defaultDocId).head
                    .persisted_seq,
                ).toBeGreaterThanOrEqual(res.seq);
              }
            } else if (op.kind === "replay_prev" && appliedOps.length > 0) {
              const prevOpId = appliedOps[appliedOps.length - 1]!;
              const res = await coordinator.apply({
                documentId: defaultDocId,
                operationId: prevOpId,
                actorId: "actor_srv",
                compute: appendServerChange(" should_not_apply"),
              });
              expect(res.status).toBe("applied");
              if (res.status === "applied") {
                expect(
                  durability.captureCommittedState(defaultDocId).head
                    .persisted_seq,
                ).toBeGreaterThanOrEqual(res.seq);
              }
            } else {
              const opId = `op_${String(++opCounter)}`;
              const res = await coordinator.apply({
                documentId: defaultDocId,
                operationId: opId,
                actorId: "actor_srv",
                compute: appendServerChange(` ${op.text}`),
              });
              expect(res.status).toBe("applied");
              if (res.status === "applied") {
                appliedOps.push(opId);
                expect(
                  durability.captureCommittedState(defaultDocId).head
                    .persisted_seq,
                ).toBeGreaterThanOrEqual(res.seq);
              }
            }
          }

          residentDoc.destroy();
          durability.releaseDocument(defaultDocId);
        },
      ),
      { numRuns: 15 },
    );
  });
});

describe("Hocuspocus unload, socketId collision, and load-failure leak invariants (c3688abd8)", () => {
  it("unloads resident document on permanent durability failure during beforeUnloadDocument without leaking disconnects or issuing Saved ACK", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-z0-9]{2,10}$/),
        async (editText) => {
          const evidenceDir = await makeTempDir("pbt-unload-perm-");
          const { bodies } = await memoryBodies();
          bodies.beforeSave = () => ({ kind: "rejected" });
          const disconnects = new ConnectionDisconnects();
          const realtime = await startRealtimeServer(bodies, {
            disconnects,
            failureEvidenceDirectory: evidenceDir,
          });
          let unloaded = 0;
          const builtIn = realtime.hocuspocus.configuration.extensions[0]!;
          const origStore = builtIn.onStoreDocument;
          builtIn.onStoreDocument = async () => {
            builtIn.onStoreDocument = origStore;
          };
          realtime.hocuspocus.configuration.extensions.push({
            async afterUnloadDocument() {
              unloaded += 1;
            },
          });

          const acks: Array<{
            type?: string;
            head?: { persisted_seq?: number };
          }> = [];
          const client = await connectRealtimeClient({
            token: `u_${editText}`,
            url: wsUrl(realtime.address),
            onStateless: (payload) => {
              acks.push(
                JSON.parse(payload) as {
                  type?: string;
                  head?: { persisted_seq?: number };
                },
              );
            },
          });

          try {
            appendToFirstText(client.document, ` ${editText}`);
            await new Promise((resolve) => setTimeout(resolve, 40));
            client.provider.destroy();

            await expect.poll(() => unloaded).toBe(1);
            expect(realtime.hocuspocus.documents.size).toBe(0);
            expect(disconnects.size).toBe(0);
            // No Saved ACK with seq >= 1 was issued for the rejected edit.
            expect(
              acks.some(
                (a) =>
                  a.type === "durability_ack" &&
                  (a.head?.persisted_seq ?? 0) >= 1,
              ),
            ).toBe(false);
          } finally {
            client.provider.destroy();
            client.document.destroy();
            await realtime.destroy();
          }
        },
      ),
      { numRuns: 3 },
    );
  }, 15_000);

  it("isolates multiplexed sessions sharing one WebSocket (identical socketId) and cleans up leases on load failure", async () => {
    const initial = await createInitialState();
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1000, max: 5000 }),
        fc.integer({ min: 5001, max: 9000 }),
        async (clientIdA, clientIdB) => {
          const bodies = new MemoryDocumentBodies();
          const docA = "document_pbt_mux_a";
          const docB = "document_pbt_mux_b";
          bodies.put(initial, { documentId: docA });
          bodies.put(initial, { documentId: docB });

          const disconnects = new ConnectionDisconnects();
          const realtime = await startRealtimeServer(bodies, {
            disconnects,
            realtimeAdmission: {
              maxConnectionsPerSession: 2,
              maxPendingDocumentsPerConnection: 4,
              maxResidentDocuments: 2,
            },
          });

          const sharedSocket = new HocuspocusProviderWebsocket({
            url: wsUrl(realtime.address),
          });
          const connectMux = async (
            documentName: string,
            token: string,
            clientId: number,
          ) => {
            const doc = new Y.Doc({ gc: true });
            doc.clientID = clientId;
            let provider!: HocuspocusProvider;
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(
                () => reject(new Error("mux sync timeout")),
                4_000,
              );
              provider = new HocuspocusProvider({
                websocketProvider: sharedSocket,
                document: doc,
                name: documentName,
                token: signConnectionToken({ actorKey: token, documentName }),
                onAuthenticationFailed: ({ reason }) => {
                  clearTimeout(t);
                  reject(new Error(reason));
                },
                onSynced: () => {
                  clearTimeout(t);
                  resolve();
                },
              });
              provider.attach();
            });
            return { doc, provider };
          };

          const cA = await connectMux(docA, "mux_a", clientIdA);
          const cB = await connectMux(docB, "mux_b", clientIdB);
          const obsB = await connectRealtimeClient({
            documentName: docB,
            token: "obs_b",
            url: wsUrl(realtime.address),
          });

          try {
            cA.provider.awareness!.setLocalState({ cursor: { id: "A" } });
            cB.provider.awareness!.setLocalState({ cursor: { id: "B" } });
            await expect
              .poll(() => obsB.provider.awareness!.getStates().get(clientIdB))
              .toMatchObject({ cursor: { id: "B" } });

            // Closing cA on the shared WebSocket must NEVER disturb cB's awareness state.
            cA.provider.destroy();
            await new Promise((resolve) => setTimeout(resolve, 40));
            expect(
              obsB.provider.awareness!.getStates().get(clientIdB),
            ).toMatchObject({ cursor: { id: "B" } });

            // Trigger a cold load failure for a missing document while live connections run.
            let missingProvider: HocuspocusProvider | undefined;
            await expect(
              connectRealtimeClient({
                documentName: "document_nonexistent_pbt",
                token: "missing_actor",
                url: wsUrl(realtime.address),
                onProviderCreated: (p) => {
                  missingProvider = p;
                },
              }),
            ).rejects.toThrow();
            missingProvider?.destroy();

            cB.provider.destroy();
            obsB.provider.destroy();
            sharedSocket.destroy();

            await expect.poll(() => realtime.hocuspocus.documents.size).toBe(0);
            expect(disconnects.size).toBe(0);
          } finally {
            cA.provider.destroy();
            cA.doc.destroy();
            cB.provider.destroy();
            cB.doc.destroy();
            obsB.provider.destroy();
            obsB.document.destroy();
            sharedSocket.destroy();
            await realtime.destroy();
          }
        },
      ),
      { numRuns: 3 },
    );
  }, 15_000);
});

describe("startDocumentService bounded drain & forced termination invariants (92c3fcab6)", () => {
  it("always calls terminate(), cleans up listeners within drainTimeoutMs, and resolves iff drain status === 0", async () => {
    type DrainOutcome =
      | "reply_0"
      | "reply_nonzero"
      | "error_event"
      | "premature_exit"
      | "hang_timeout";

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<DrainOutcome>(
          "reply_0",
          "reply_nonzero",
          "error_event",
          "premature_exit",
          "hang_timeout",
        ),
        fc.integer({ min: 15, max: 50 }),
        async (outcome, drainTimeoutMs) => {
          let terminated = 0;
          const emitter = new EventEmitter();
          const fakeWorker = Object.assign(emitter, {
            postMessage: (msg: unknown) => {
              if (msg !== "drain") return;
              queueMicrotask(() => {
                if (outcome === "reply_0") {
                  emitter.emit("message", 0);
                } else if (outcome === "reply_nonzero") {
                  emitter.emit("message", 1);
                } else if (outcome === "error_event") {
                  emitter.emit("error", new Error("worker crashed"));
                } else if (outcome === "premature_exit") {
                  emitter.emit("exit", 2);
                }
              });
            },
            terminate: async () => {
              terminated += 1;
              return 0;
            },
          }) as unknown as Worker;

          // Emit startup reply right after listener attaches.
          const role = await startDocumentService({
            logger: silentLogger(),
            drainTimeoutMs,
            createThread: () => {
              queueMicrotask(() => emitter.emit("message", "ready"));
              return fakeWorker;
            },
          });

          const t0 = performance.now();
          if (outcome === "reply_0") {
            await expect(role.stop()).resolves.toBeUndefined();
          } else {
            await expect(role.stop()).rejects.toThrow();
          }
          expect(performance.now() - t0).toBeLessThan(drainTimeoutMs + 500);
          expect(terminated).toBe(1);
          expect(emitter.listenerCount("message")).toBe(0);
        },
      ),
      { numRuns: 20 },
    );
  });
});
