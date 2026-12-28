import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";

import { ConnectionDisconnects } from "../../src/document/connection-disconnects.js";
import type { DocumentChangeComputation } from "../../src/document/document-changes.js";
import {
  addCommentMarkToFirstText,
  appendToFirstText,
  connectRealtimeClient,
  createInitialState,
  documentId,
  memoryBodies,
  MemoryDocumentBodies,
  signConnectionToken,
  startRealtimeServer,
  wsUrl,
} from "./realtime-test-support.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function awaitBounded<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Timed out waiting for ${label}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function appendServerChange(text: string): DocumentChangeComputation {
  return async (stateBytes) => {
    const document = new Y.Doc({ gc: true });
    Y.applyUpdate(document, stateBytes);
    const vector = Y.encodeStateVector(document);
    appendToFirstText(document, text);
    const result = {
      update: Y.encodeStateAsUpdate(document, vector),
      stateBytes: Y.encodeStateAsUpdate(document),
      stateVector: Y.encodeStateVector(document),
      title: "",
      assetIds: [],
      threadIds: [],
    };
    document.destroy();
    return result;
  };
}

async function connectClient(input: {
  url?: string;
  websocketProvider?: HocuspocusProviderWebsocket;
  documentName: string;
  token: string;
  sessionId?: string;
  expiresInMs?: number;
  clientId?: number;
  sessionAwareness?: boolean;
  onClose?: (event: { code: number; reason: string }) => void;
}): Promise<{ document: Y.Doc; provider: HocuspocusProvider }> {
  const document = new Y.Doc({ gc: true });
  if (input.clientId !== undefined) {
    document.clientID = input.clientId;
  }
  let provider: HocuspocusProvider | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  try {
    const token = signConnectionToken({
      actorKey: input.token,
      documentName: input.documentName,
      sessionId: input.sessionId,
      expiresInMs: input.expiresInMs,
    });
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (timeout !== undefined) {
          clearTimeout(timeout);
          timeout = undefined;
        }
        if (error !== undefined) {
          reject(error);
        } else {
          resolve();
        }
      };
      timeout = setTimeout(
        () =>
          finish(
            new Error(
              input.websocketProvider !== undefined
                ? "Timed out waiting for multiplexed Yjs sync"
                : "Timed out waiting for initial Yjs sync",
            ),
          ),
        5_000,
      );
      const sharedConfig = {
        document,
        name: input.documentName,
        token,
        onClose: ({ event }: { event: { code: number; reason: string } }) => {
          try {
            input.onClose?.(event);
          } catch (error) {
            if (!settled) {
              finish(error instanceof Error ? error : new Error(String(error)));
              return;
            }
            throw error;
          }
        },
        onAuthenticationFailed: ({ reason }: { reason: string }) => {
          finish(new Error(`Authentication failed: ${reason}`));
        },
        onSynced: () => {
          finish();
        },
      };
      if (input.websocketProvider !== undefined) {
        provider = new HocuspocusProvider({
          ...sharedConfig,
          websocketProvider: input.websocketProvider,
          sessionAwareness: input.sessionAwareness,
        });
        provider.attach();
      } else {
        provider = new HocuspocusProvider({
          ...sharedConfig,
          url: input.url!,
        });
      }
    });
    return { document, provider: provider! };
  } catch (error) {
    provider?.destroy();
    document.destroy();
    throw error;
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

async function connectMultiplexedClient(input: {
  websocketProvider: HocuspocusProviderWebsocket;
  documentName: string;
  token: string;
  sessionId?: string;
  expiresInMs?: number;
  clientId?: number;
  sessionAwareness?: boolean;
  onClose?: (event: { code: number; reason: string }) => void;
}): Promise<{ document: Y.Doc; provider: HocuspocusProvider }> {
  return connectClient(input);
}

async function connectOwnedRealtimeClient(input: {
  url: string;
  documentName: string;
  token: string;
  sessionId?: string;
  expiresInMs?: number;
  clientId?: number;
  onClose?: (event: { code: number; reason: string }) => void;
}): Promise<{ document: Y.Doc; provider: HocuspocusProvider }> {
  return connectClient(input);
}

describe("Document Runtime room lifecycle leaks", () => {
  it.concurrent(
    "unloads and reopens a Document when beforeUnloadDocument triggers a permanent DB rejection",
    async ({ expect }) => {
      const evidenceDirectory = await mkdtemp(
        join(tmpdir(), "runtime-before-unload-test-"),
      );
      const { bodies } = await memoryBodies();
      let rejectSaves = true;
      bodies.beforeSave = () => {
        if (rejectSaves) return { kind: "rejected" };
      };
      const disconnects = new ConnectionDisconnects();
      const realtime = await startRealtimeServer(bodies, {
        disconnects,
        failureEvidenceDirectory: evidenceDirectory,
      });
      let unloadCount = 0;
      const builtInExtension = realtime.hocuspocus.configuration.extensions[0]!;
      const originalOnStoreDocument = builtInExtension.onStoreDocument;
      builtInExtension.onStoreDocument = async () => {
        builtInExtension.onStoreDocument = originalOnStoreDocument;
      };
      realtime.hocuspocus.configuration.extensions.push({
        async afterUnloadDocument() {
          unloadCount += 1;
        },
      });

      const first = await connectRealtimeClient({
        token: "before_unload_first",
        url: wsUrl(realtime.address),
      });
      let reopened:
        | Awaited<ReturnType<typeof connectRealtimeClient>>
        | undefined;

      try {
        // Skip onStoreDocument on the closing edit so beforeUnloadDocument is the
        // first hook to call durability.flush() and encounter DB rejection.
        appendToFirstText(first.document, " unsaved before unload");
        await new Promise((resolve) => setTimeout(resolve, 50));
        first.provider.destroy();

        await expect.poll(() => bodies.saves.length).toBe(1);
        await expect.poll(() => unloadCount).toBe(1);
        expect(realtime.hocuspocus.documents.size).toBe(0);
        expect(disconnects.size).toBe(0);

        const evidenceFiles = await readdir(evidenceDirectory);
        expect(evidenceFiles).toHaveLength(1);
        const evidence = JSON.parse(
          await readFile(join(evidenceDirectory, evidenceFiles[0]!), "utf8"),
        ) as {
          document_id: string;
          failure_code: string;
          pending: unknown[];
        };
        expect(evidence).toMatchObject({
          document_id: documentId,
          failure_code: "append_rejected",
        });
        expect(evidence.pending).toHaveLength(1);

        rejectSaves = false;
        bodies.commitServerChange((doc) =>
          appendToFirstText(doc, " canonical advance"),
        );
        const reopenedAcks: Array<{
          type?: string;
          head?: { persisted_seq?: number };
        }> = [];
        reopened = await connectRealtimeClient({
          token: "before_unload_reopen",
          url: wsUrl(realtime.address),
          onStateless: (payload) =>
            reopenedAcks.push(
              JSON.parse(payload) as {
                type?: string;
                head?: { persisted_seq?: number };
              },
            ),
        });
        await expect
          .poll(() =>
            reopenedAcks.some(
              (ack) =>
                ack.type === "durability_ack" && ack.head?.persisted_seq === 1,
            ),
          )
          .toBe(true);

        appendToFirstText(reopened.document, " reopened write");
        await expect.poll(() => bodies.head().persisted_seq).toBe(2);
      } finally {
        first.provider.destroy();
        first.document.destroy();
        reopened?.provider.destroy();
        reopened?.document.destroy();
        await realtime.destroy();
        await rm(evidenceDirectory, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it("completes beforeUnloadDocument cleanly when a closing peer finishes an in-flight mutation and DB rejects it", async () => {
    const evidenceDirectory = await mkdtemp(
      join(tmpdir(), "runtime-before-unload-race-"),
    );
    const { bodies } = await memoryBodies();
    const checkStarted = deferred();
    const releaseCheck = deferred();
    let rejectSaves = true;
    bodies.beforeCheckReferences = async () => {
      checkStarted.resolve();
      await releaseCheck.promise;
      return "available" as const;
    };
    bodies.beforeSave = () => {
      if (rejectSaves) return { kind: "rejected" };
    };
    const disconnects = new ConnectionDisconnects();
    const realtime = await startRealtimeServer(bodies, {
      disconnects,
      failureEvidenceDirectory: evidenceDirectory,
    });
    const first = await connectRealtimeClient({
      token: "race_first",
      url: wsUrl(realtime.address),
    });
    const second = await connectRealtimeClient({
      token: "race_second",
      url: wsUrl(realtime.address),
    });
    let reopened: Awaited<ReturnType<typeof connectRealtimeClient>> | undefined;

    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      // First connection pauses inside preflight reference check while both
      // connections close, so second's close triggers unloadDocument before any
      // onStoreDocument debounce exists; beforeUnloadDocument waits for first's
      // pending message and then flushes the rejected save itself.
      addCommentMarkToFirstText(first.document, "document_thread_closing");
      await checkStarted.promise;
      first.provider.destroy();
      second.provider.destroy();
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseCheck.resolve();

      await expect.poll(() => bodies.saves.length).toBe(1);
      await expect.poll(() => realtime.hocuspocus.documents.size).toBe(0);
      await expect.poll(() => disconnects.size).toBe(0);
      await expect
        .poll(async () => (await readdir(evidenceDirectory)).length)
        .toBe(1);
      expect(
        consoleError.mock.calls.some((args) =>
          args.some((arg) => String(arg).includes("[beforeUnloadDocument]")),
        ),
      ).toBe(false);

      rejectSaves = false;
      reopened = await connectRealtimeClient({
        token: "race_reopen",
        url: wsUrl(realtime.address),
      });
      appendToFirstText(reopened.document, " recovered");
      await expect.poll(() => bodies.head().persisted_seq).toBe(1);
    } finally {
      consoleError.mockRestore();
      releaseCheck.resolve();
      first.provider.destroy();
      first.document.destroy();
      second.provider.destroy();
      second.document.destroy();
      reopened?.provider.destroy();
      reopened?.document.destroy();
      await realtime.destroy();
      await rm(evidenceDirectory, { recursive: true, force: true });
    }
  }, 15_000);

  it.concurrent(
    "unloads cleanly when beforeUnloadDocument flush aborts on drain deadline",
    async ({ expect }) => {
      const evidenceDirectory = await mkdtemp(
        join(tmpdir(), "runtime-before-unload-drain-"),
      );
      const { bodies } = await memoryBodies();
      const saveStarted = deferred();
      bodies.beforeSave = () => {
        saveStarted.resolve();
        throw new Error("transient database disconnect");
      };
      const disconnects = new ConnectionDisconnects();
      const realtime = await startRealtimeServer(bodies, {
        disconnects,
        failureEvidenceDirectory: evidenceDirectory,
      });
      const builtInExtension = realtime.hocuspocus.configuration.extensions[0]!;
      const originalOnStoreDocument = builtInExtension.onStoreDocument;
      builtInExtension.onStoreDocument = async () => {
        builtInExtension.onStoreDocument = originalOnStoreDocument;
      };
      const drainController = new AbortController();
      realtime.beginDrain(drainController.signal);

      const client = await connectRealtimeClient({
        token: "drain_before_unload",
        url: wsUrl(realtime.address),
      });

      try {
        appendToFirstText(client.document, " unsaved during drain");
        await new Promise((resolve) => setTimeout(resolve, 50));
        client.provider.destroy();
        await saveStarted.promise;
        drainController.abort(new Error("shutdown drain deadline expired"));

        await expect.poll(() => realtime.hocuspocus.documents.size).toBe(0);
        expect(disconnects.size).toBe(0);
        await expect
          .poll(async () => (await readdir(evidenceDirectory)).length)
          .toBe(1);
      } finally {
        drainController.abort();
        client.provider.destroy();
        client.document.destroy();
        await realtime.destroy();
        await rm(evidenceDirectory, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.concurrent(
    "isolates awareness ownership, expiry timers, and connection cleanup across multiplexed Documents on one WebSocket",
    async ({ expect }) => {
      const initial = await createInitialState();
      const bodies = new MemoryDocumentBodies();
      const docA = "document_mux_a";
      const docB = "document_mux_b";
      bodies.put(initial, { documentId: docA });
      bodies.put(initial, { documentId: docB });

      const disconnects = new ConnectionDisconnects();
      const closeEventsB: Array<{ code: number; reason: string }> = [];
      let firstCloseAtB: number | undefined;
      let realtime: Awaited<ReturnType<typeof startRealtimeServer>> | undefined;
      let sharedSocket: HocuspocusProviderWebsocket | undefined;
      let observerA:
        | Awaited<ReturnType<typeof connectOwnedRealtimeClient>>
        | undefined;
      let observerB:
        | Awaited<ReturnType<typeof connectOwnedRealtimeClient>>
        | undefined;
      let clientA:
        | Awaited<ReturnType<typeof connectMultiplexedClient>>
        | undefined;
      let clientB:
        | Awaited<ReturnType<typeof connectMultiplexedClient>>
        | undefined;
      let rejoinedA:
        | Awaited<ReturnType<typeof connectOwnedRealtimeClient>>
        | undefined;
      let hijackerB:
        | Awaited<ReturnType<typeof connectOwnedRealtimeClient>>
        | undefined;
      let onObserverBAwarenessChange: (() => void) | undefined;

      try {
        realtime = await startRealtimeServer(bodies, { disconnects });
        const clientBConnected = deferred<number>();
        const clientADisconnected = deferred();
        const clientBDisconnected = deferred<number>();
        let clientBDisconnectedCount = 0;
        const hijackPayloads = new WeakSet<
          Map<number, Record<string, unknown>>
        >();
        const hijackerFrameProcessed = deferred<number>();

        realtime.hocuspocus.configuration.extensions.unshift({
          async beforeHandleAwareness(payload) {
            if (
              payload.documentName === docB &&
              payload.context?.actorId === "actor_hijacker_b"
            ) {
              const incoming = payload.states.get(7373) as
                | { cursor?: { doc?: string } }
                | undefined;
              if (incoming?.cursor?.doc === "B-hijacked") {
                hijackPayloads.add(payload.states);
              }
            }
          },
        });
        realtime.hocuspocus.configuration.extensions.push({
          async connected(payload) {
            if (
              payload.documentName === docB &&
              payload.context.actorId === "actor_mux_b"
            ) {
              clientBConnected.resolve(payload.context.sessionExpiresAt);
            }
          },
          async beforeHandleAwareness(payload) {
            if (hijackPayloads.has(payload.states)) {
              hijackerFrameProcessed.resolve(payload.states.size);
            }
          },
          async onDisconnect(payload) {
            if (
              payload.documentName === docA &&
              payload.context.actorId === "actor_mux_a"
            ) {
              clientADisconnected.resolve();
            }
            if (
              payload.documentName === docB &&
              payload.context.actorId === "actor_mux_b"
            ) {
              clientBDisconnectedCount += 1;
              clientBDisconnected.resolve(Date.now());
            }
          },
        });

        // Pre-connect observers and clientA (including Doc A's initial
        // awareness) so all non-B handshakes complete before clientB's bounded
        // session token TTL begins ticking.
        observerA = await connectOwnedRealtimeClient({
          documentName: docA,
          token: "observer_a",
          url: wsUrl(realtime.address),
        });
        observerB = await connectOwnedRealtimeClient({
          documentName: docB,
          token: "observer_b",
          url: wsUrl(realtime.address),
        });

        sharedSocket = new HocuspocusProviderWebsocket({
          url: wsUrl(realtime.address),
        });
        clientA = await connectMultiplexedClient({
          websocketProvider: sharedSocket,
          documentName: docA,
          token: "mux_a",
          expiresInMs: 60_000,
          clientId: 4242,
        });
        clientA.provider.awareness!.setLocalState({
          cursor: { doc: "A" },
          user: { color: "#0f766e" },
        });
        await expect
          .poll(() => observerA!.provider.awareness!.getStates().get(4242), {
            interval: 5,
          })
          .toMatchObject({
            cursor: { doc: "A" },
            user: { actorId: "actor_mux_a" },
          });

        const clientBExpiresInMs = 1_200;
        const clientBSignNotBefore = Date.now();
        clientB = await connectMultiplexedClient({
          websocketProvider: sharedSocket,
          documentName: docB,
          token: "mux_b",
          expiresInMs: clientBExpiresInMs,
          clientId: 7373,
          onClose: (event) => {
            if (firstCloseAtB === undefined) {
              firstCloseAtB = Date.now();
            }
            closeEventsB.push(event);
          },
        });
        const clientBSignNotAfter = Date.now();
        const clientBExpiresAt = await awaitBounded(
          clientBConnected.promise,
          2_000,
          "Doc B server connected",
        );
        expect(clientBExpiresAt).toBeGreaterThanOrEqual(
          clientBSignNotBefore + clientBExpiresInMs,
        );
        expect(clientBExpiresAt).toBeLessThanOrEqual(
          clientBSignNotAfter + clientBExpiresInMs,
        );
        expect(
          realtime.hocuspocus.documents.get(docA)?.getConnectionsCount(),
        ).toBe(2);
        expect(
          realtime.hocuspocus.documents.get(docB)?.getConnectionsCount(),
        ).toBe(2);
        expect(disconnects.size).toBe(2);

        clientB.provider.awareness!.setLocalState({
          cursor: { doc: "B" },
          user: { color: "#1d4ed8" },
        });
        await expect
          .poll(() => observerB!.provider.awareness!.getStates().get(7373), {
            interval: 5,
          })
          .toMatchObject({
            cursor: { doc: "B" },
            user: { actorId: "actor_mux_b" },
          });
        expect(
          observerA.provider.awareness!.getStates().get(4242),
        ).toMatchObject({
          cursor: { doc: "A" },
          user: { actorId: "actor_mux_a" },
        });

        // Close Doc A on the shared socket and confirm the server actually
        // processed Doc A's disconnect while Doc B stays open and active.
        clientA.provider.destroy();
        await awaitBounded(
          clientADisconnected.promise,
          2_000,
          "Doc A server disconnect",
        );
        await expect
          .poll(() => observerA!.provider.awareness!.getStates().has(4242), {
            interval: 5,
          })
          .toBe(false);
        expect(
          realtime.hocuspocus.documents.get(docA)?.getConnectionsCount(),
        ).toBe(1);
        expect(disconnects.size).toBe(2);

        // Doc A's awareness ownership must have been released so a new client
        // using the same Yjs clientID (with a fresh clock past the disconnect
        // tombstone) can publish awareness on Doc A.
        rejoinedA = await connectOwnedRealtimeClient({
          documentName: docA,
          token: "rejoined_a",
          clientId: 4242,
          url: wsUrl(realtime.address),
        });
        const rejoinedMeta = rejoinedA.provider.awareness!.meta.get(4242);
        if (rejoinedMeta !== undefined) {
          rejoinedMeta.clock = 10;
        }
        rejoinedA.provider.awareness!.setLocalState({
          cursor: { doc: "A-rejoined" },
          user: { color: "#047857" },
        });
        await expect
          .poll(() => observerA!.provider.awareness!.getStates().get(4242), {
            interval: 5,
          })
          .toMatchObject({
            cursor: { doc: "A-rejoined" },
            user: { actorId: "actor_rejoined_a" },
          });

        // Confirm clientB is still active and has not closed prematurely.
        expect(closeEventsB).toEqual([]);
        expect(firstCloseAtB).toBeUndefined();
        expect(clientBDisconnectedCount).toBe(0);
        expect(
          realtime.hocuspocus.documents.get(docB)?.getConnectionsCount(),
        ).toBe(2);
        expect(disconnects.size).toBe(2);

        // Doc B's awareness ownership must remain bound to clientB, preventing
        // another connection (even with a higher awareness clock) from taking
        // over clientB's clientID.
        let allowPostExpiryTakeover = false;
        let sawHijackedOnObserverB = false;
        onObserverBAwarenessChange = () => {
          const state = observerB!.provider.awareness!.getStates().get(7373) as
            | { cursor?: { doc?: string }; user?: { actorId?: string } }
            | undefined;
          if (
            state?.cursor?.doc === "B-hijacked" ||
            (!allowPostExpiryTakeover &&
              state?.user?.actorId === "actor_hijacker_b")
          ) {
            sawHijackedOnObserverB = true;
          }
        };
        observerB.provider.awareness!.on("change", onObserverBAwarenessChange);

        hijackerB = await connectOwnedRealtimeClient({
          documentName: docB,
          token: "hijacker_b",
          clientId: 7373,
          url: wsUrl(realtime.address),
        });
        const hijackerMeta = hijackerB.provider.awareness!.meta.get(7373);
        if (hijackerMeta !== undefined) {
          hijackerMeta.clock = 20;
        }
        hijackerB.provider.awareness!.setLocalState({
          cursor: { doc: "B-hijacked" },
          user: { color: "#b91c1c" },
        });
        // Wait deterministically for the server to finish authorizing the
        // hijacker's frame, then confirm clientB is still active and observerB
        // never adopted the hijacker's state and still accepts clientB's update.
        expect(
          await awaitBounded(
            hijackerFrameProcessed.promise,
            2_000,
            "hijacker awareness authorization",
          ),
        ).toBe(0);
        expect(closeEventsB).toEqual([]);
        expect(firstCloseAtB).toBeUndefined();
        expect(clientBDisconnectedCount).toBe(0);
        expect(
          observerB.provider.awareness!.getStates().get(7373),
        ).toMatchObject({
          cursor: { doc: "B" },
          user: { actorId: "actor_mux_b" },
        });
        clientB.provider.awareness!.setLocalState({
          cursor: { doc: "B-active" },
          user: { color: "#1d4ed8" },
        });
        await expect
          .poll(() => observerB!.provider.awareness!.getStates().get(7373), {
            interval: 5,
          })
          .toMatchObject({
            cursor: { doc: "B-active" },
            user: { actorId: "actor_mux_b" },
          });
        expect(sawHijackedOnObserverB).toBe(false);
        expect(closeEventsB).toEqual([]);
        expect(firstCloseAtB).toBeUndefined();
        expect(clientBDisconnectedCount).toBe(0);
        expect(
          realtime.hocuspocus.documents.get(docB)?.getConnectionsCount(),
        ).toBe(3);
        expect(disconnects.size).toBe(2);

        // Doc B's expiry timer must not have been cancelled when Doc A closed:
        // original clientB itself must expire at or after its signed deadline
        // and within the 4,000 ms poll window without local teardown.
        await expect
          .poll(() => closeEventsB[0], { timeout: 4_000 })
          .toMatchObject({
            code: 1000,
            reason: "Document session expired",
          });
        const serverDisconnectAtB = await awaitBounded(
          clientBDisconnected.promise,
          2_000,
          "Doc B server disconnect",
        );
        expect(clientBDisconnectedCount).toBe(1);
        expect(firstCloseAtB).toBeDefined();
        expect(firstCloseAtB!).toBeGreaterThanOrEqual(clientBExpiresAt);
        expect(firstCloseAtB!).toBeLessThanOrEqual(clientBExpiresAt + 4_000);
        expect(serverDisconnectAtB).toBeGreaterThanOrEqual(clientBExpiresAt);
        await expect
          .poll(() => observerB!.provider.awareness!.getStates().has(7373), {
            interval: 5,
          })
          .toBe(false);

        // Server-side connection and disconnect-mark cleanup for expired
        // clientB must already have completed before any local destroy.
        expect(
          realtime.hocuspocus.documents.get(docB)?.getConnectionsCount(),
        ).toBe(2);
        expect(disconnects.size).toBe(2);

        // Once original clientB expires, its awareness ownership on Doc B must
        // be released so another connection can claim clientID 7373.
        allowPostExpiryTakeover = true;
        const postExpiryMeta = hijackerB.provider.awareness!.meta.get(7373);
        if (postExpiryMeta !== undefined) {
          postExpiryMeta.clock = Math.max(postExpiryMeta.clock, 30);
        }
        hijackerB.provider.awareness!.setLocalState({
          cursor: { doc: "B-after-expiry" },
          user: { color: "#b91c1c" },
        });
        await expect
          .poll(() => observerB!.provider.awareness!.getStates().get(7373), {
            interval: 5,
          })
          .toMatchObject({
            cursor: { doc: "B-after-expiry" },
            user: { actorId: "actor_hijacker_b" },
          });

        // Close only the non-multiplexed peers first: both Documents and
        // ConnectionDisconnects holders must already drop to zero without
        // relying on a local clientB.provider.destroy() or sharedSocket.destroy().
        rejoinedA.provider.destroy();
        hijackerB.provider.destroy();
        observerA.provider.destroy();
        observerB.provider.destroy();

        await expect
          .poll(() => realtime!.hocuspocus.documents.size, { interval: 5 })
          .toBe(0);
        expect(disconnects.size).toBe(0);
        expect(disconnects.hasHolders(docA)).toBe(false);
        expect(disconnects.hasHolders(docB)).toBe(false);

        clientB.provider.destroy();
        sharedSocket.destroy();
      } finally {
        if (onObserverBAwarenessChange !== undefined) {
          observerB?.provider.awareness?.off(
            "change",
            onObserverBAwarenessChange,
          );
        }
        rejoinedA?.provider.destroy();
        rejoinedA?.document.destroy();
        hijackerB?.provider.destroy();
        hijackerB?.document.destroy();
        observerA?.provider.destroy();
        observerA?.document.destroy();
        observerB?.provider.destroy();
        observerB?.document.destroy();
        clientA?.provider.destroy();
        clientA?.document.destroy();
        clientB?.provider.destroy();
        clientB?.document.destroy();
        sharedSocket?.destroy();
        await realtime?.destroy();
      }
    },
    15_000,
  );

  it.concurrent(
    "isolates same-document multiplexed sessions sharing one WebSocket and token session",
    async ({ expect }) => {
      const { bodies } = await memoryBodies();
      const disconnects = new ConnectionDisconnects();
      const realtime = await startRealtimeServer(bodies, { disconnects });
      const sharedSocket = new HocuspocusProviderWebsocket({
        url: wsUrl(realtime.address),
      });
      const secondCloseEvents: Array<{ code: number; reason: string }> = [];

      const first = await connectMultiplexedClient({
        websocketProvider: sharedSocket,
        documentName: documentId,
        token: "same_doc",
        sessionId: "document_session_shared_mux",
        expiresInMs: 60_000,
        sessionAwareness: true,
      });
      const second = await connectMultiplexedClient({
        websocketProvider: sharedSocket,
        documentName: documentId,
        token: "same_doc",
        sessionId: "document_session_shared_mux",
        expiresInMs: 300,
        sessionAwareness: true,
        onClose: (event) => secondCloseEvents.push(event),
      });

      try {
        first.provider.destroy();
        await expect
          .poll(() => secondCloseEvents[0], { timeout: 4_000 })
          .toMatchObject({
            code: 1000,
            reason: "Document session expired",
          });

        second.provider.destroy();
        sharedSocket.destroy();
        await expect.poll(() => realtime.hocuspocus.documents.size).toBe(0);
        expect(disconnects.size).toBe(0);
      } finally {
        first.provider.destroy();
        first.document.destroy();
        second.provider.destroy();
        second.document.destroy();
        sharedSocket.destroy();
        await realtime.destroy();
      }
    },
    15_000,
  );

  it.concurrent(
    "releases durability queue, ConnectionDisconnects holder, admission quota, and Y.Doc when cold onLoadDocument hits maxResidentDocuments",
    async ({ expect }) => {
      const initial = await createInitialState();
      const bodies = new MemoryDocumentBodies();
      const residentLimit = 20;
      for (let index = 0; index < residentLimit; index += 1) {
        bodies.put(initial, { documentId: `document_resident_${index}` });
      }
      const overflowDocId = "document_resident_overflow";
      bodies.put(initial, { documentId: overflowDocId });

      const disconnects = new ConnectionDisconnects();
      const realtime = await startRealtimeServer(bodies, {
        disconnects,
        realtimeAdmission: {
          maxConnectionsPerSession: 1,
          maxPendingDocumentsPerConnection: 10,
          maxResidentDocuments: residentLimit,
        },
      });
      let overflowLoadedDoc: { isDestroyed: boolean } | undefined;
      realtime.hocuspocus.configuration.extensions.unshift({
        async onLoadDocument(payload) {
          if (payload.documentName === overflowDocId) {
            overflowLoadedDoc = payload.document;
          }
        },
      });

      const sockets: HocuspocusProviderWebsocket[] = [];
      const residentClients: Array<{
        document: Y.Doc;
        provider: HocuspocusProvider;
      }> = [];
      let overflowProvider: HocuspocusProvider | undefined;
      let reusedSessionClient:
        | Awaited<ReturnType<typeof connectRealtimeClient>>
        | undefined;
      let reopenedOverflow:
        | Awaited<ReturnType<typeof connectRealtimeClient>>
        | undefined;

      try {
        // Fill all 20 resident slots across multiplexed sockets.
        for (let socketIndex = 0; socketIndex < 2; socketIndex += 1) {
          const socket = new HocuspocusProviderWebsocket({
            url: wsUrl(realtime.address),
          });
          sockets.push(socket);
          const batch = await Promise.all(
            Array.from({ length: 10 }, (_, offset) => {
              const docIndex = socketIndex * 10 + offset;
              return connectMultiplexedClient({
                websocketProvider: socket,
                documentName: `document_resident_${docIndex}`,
                token: `resident_${docIndex}`,
                sessionId: `document_session_resident_${docIndex}`,
              });
            }),
          );
          residentClients.push(...batch);
        }
        expect(realtime.hocuspocus.documents.size).toBe(residentLimit);
        expect(disconnects.size).toBe(residentLimit);

        // The 201st cold Document fails inside onLoadDocument.
        await expect(
          connectRealtimeClient({
            documentName: overflowDocId,
            token: "overflow_actor",
            sessionId: "document_session_overflow",
            url: wsUrl(realtime.address),
            onProviderCreated: (provider) => {
              overflowProvider = provider;
            },
          }),
        ).rejects.toThrow("Authentication failed");
        overflowProvider?.destroy();

        // Failed Hocuspocus Document, ConnectionDisconnects holder, admission
        // session quota, and cold durability queue must all be released immediately.
        expect(overflowLoadedDoc?.isDestroyed).toBe(true);
        expect(realtime.hocuspocus.documents.size).toBe(residentLimit);
        expect(disconnects.size).toBe(residentLimit);

        // Immediate reuse of the exact same sessionId (with maxConnectionsPerSession=1)
        // proves admission was released immediately instead of waiting 15s.
        reusedSessionClient = await connectRealtimeClient({
          documentName: "document_resident_0",
          token: "overflow_actor",
          sessionId: "document_session_overflow",
          url: wsUrl(realtime.address),
        });
        reusedSessionClient.provider.destroy();

        // Advance the overflow body in persistence and apply a server change
        // expecting seq=1. If the cold durability queue had leaked at seq=0,
        // changes.apply would read the leaked queue and conflict with stale_head.
        bodies.commitServerChange(
          (doc) => appendToFirstText(doc, " external advance"),
          overflowDocId,
        );
        await expect(
          realtime.changes.apply({
            documentId: overflowDocId,
            operationId: "op_after_overflow_fail",
            actorId: "actor_agent",
            expectedSeq: 1,
            compute: appendServerChange(" server apply"),
          }),
        ).resolves.toMatchObject({ status: "applied", seq: 2 });

        // Free one resident slot and verify the overflow Document opens cleanly.
        residentClients[0]!.provider.destroy();
        await expect
          .poll(() => realtime.hocuspocus.documents.has("document_resident_0"))
          .toBe(false);

        reopenedOverflow = await connectRealtimeClient({
          documentName: overflowDocId,
          token: "overflow_actor_reopen",
          sessionId: "document_session_overflow_reopen",
          url: wsUrl(realtime.address),
        });
        expect(
          reopenedOverflow.document.getXmlFragment("prosemirror").toJSON(),
        ).toContain("external advance server apply");
      } finally {
        overflowProvider?.destroy();
        reusedSessionClient?.provider.destroy();
        reusedSessionClient?.document.destroy();
        reopenedOverflow?.provider.destroy();
        reopenedOverflow?.document.destroy();
        for (const client of residentClients) {
          client.provider.destroy();
          client.document.destroy();
        }
        for (const socket of sockets) {
          socket.destroy();
        }
        await realtime.destroy();
      }
    },
    30_000,
  );

  it.concurrent(
    "cleans up concurrent cold openers and permission-change failures inside onLoadDocument",
    async ({ expect }) => {
      const initial = await createInitialState();
      const bodies = new MemoryDocumentBodies();
      const residentDocId = "document_single_resident";
      const concurrentOverflowId = "document_concurrent_overflow";
      const permissionRevokedId = "document_permission_revoked";
      bodies.put(initial, { documentId: residentDocId });
      bodies.put(initial, { documentId: concurrentOverflowId });
      bodies.put(initial, { documentId: permissionRevokedId });

      const disconnects = new ConnectionDisconnects();
      const realtime = await startRealtimeServer(bodies, {
        disconnects,
        realtimeAdmission: {
          maxConnectionsPerSession: 1,
          maxResidentDocuments: 1,
        },
      });

      const loadEntered = deferred();
      const releaseLoad = deferred();
      let holdConcurrentLoad = true;
      let revokeBeforeLoad = true;
      let revokedLoadedDoc: { isDestroyed: boolean } | undefined;
      realtime.hocuspocus.configuration.extensions.unshift({
        async onLoadDocument(payload) {
          if (
            payload.documentName === concurrentOverflowId &&
            holdConcurrentLoad
          ) {
            holdConcurrentLoad = false;
            loadEntered.resolve();
            await releaseLoad.promise;
          }
          if (
            payload.documentName === permissionRevokedId &&
            revokeBeforeLoad
          ) {
            revokeBeforeLoad = false;
            revokedLoadedDoc = payload.document;
            realtime.disconnect(permissionRevokedId);
          }
        },
      });

      const resident = await connectRealtimeClient({
        documentName: residentDocId,
        token: "resident_holder",
        sessionId: "document_session_resident_holder",
        url: wsUrl(realtime.address),
      });
      const failedProviders: HocuspocusProvider[] = [];
      const reusedClients: Array<
        Awaited<ReturnType<typeof connectRealtimeClient>>
      > = [];
      let reopenedPerm:
        | Awaited<ReturnType<typeof connectRealtimeClient>>
        | undefined;

      try {
        // Subcase A: two concurrent cold openers attach to the same failing load.
        const firstOpen = connectRealtimeClient({
          documentName: concurrentOverflowId,
          token: "concurrent_a",
          sessionId: "document_session_concurrent_a",
          url: wsUrl(realtime.address),
          onProviderCreated: (provider) => failedProviders.push(provider),
        });
        await loadEntered.promise;
        const secondOpen = connectRealtimeClient({
          documentName: concurrentOverflowId,
          token: "concurrent_b",
          sessionId: "document_session_concurrent_b",
          url: wsUrl(realtime.address),
          onProviderCreated: (provider) => failedProviders.push(provider),
        });
        // Wait until the second client has finished onAuthenticate and attached
        // to the in-flight loadingDocuments promise before releasing the failure.
        await expect
          .poll(
            () =>
              bodies.loads.filter((id) => id === concurrentOverflowId).length,
          )
          .toBe(2);
        await new Promise((resolve) => setTimeout(resolve, 25));
        releaseLoad.resolve();

        await expect(firstOpen).rejects.toThrow("Authentication failed");
        await expect(secondOpen).rejects.toThrow("Authentication failed");
        for (const provider of failedProviders.splice(0)) provider.destroy();

        await expect.poll(() => disconnects.size).toBe(1);
        for (const sessionId of [
          "document_session_concurrent_a",
          "document_session_concurrent_b",
        ]) {
          const reused = await connectRealtimeClient({
            documentName: residentDocId,
            token: "reuse_check",
            sessionId,
            url: wsUrl(realtime.address),
          });
          reusedClients.push(reused);
          reused.provider.destroy();
        }
        bodies.commitServerChange(
          (doc) => appendToFirstText(doc, " concurrent advance"),
          concurrentOverflowId,
        );
        await expect(
          realtime.changes.apply({
            documentId: concurrentOverflowId,
            operationId: "op_after_concurrent_fail",
            actorId: "actor_agent",
            expectedSeq: 1,
            compute: appendServerChange(" ok"),
          }),
        ).resolves.toMatchObject({ status: "applied", seq: 2 });

        // Subcase B: permission disconnect lands between onAuthenticate and onLoadDocument.
        resident.provider.destroy();
        await expect.poll(() => realtime.hocuspocus.documents.size).toBe(0);
        await expect.poll(() => disconnects.size).toBe(0);

        await expect(
          connectRealtimeClient({
            documentName: permissionRevokedId,
            token: "revoked_actor",
            sessionId: "document_session_revoked",
            url: wsUrl(realtime.address),
            onProviderCreated: (provider) => failedProviders.push(provider),
          }),
        ).rejects.toThrow("Document access changed");
        for (const provider of failedProviders.splice(0)) provider.destroy();

        expect(revokedLoadedDoc?.isDestroyed).toBe(true);
        expect(realtime.hocuspocus.documents.size).toBe(0);
        expect(disconnects.size).toBe(0);

        bodies.commitServerChange(
          (doc) => appendToFirstText(doc, " post-revoke"),
          permissionRevokedId,
        );
        await expect(
          realtime.changes.apply({
            documentId: permissionRevokedId,
            operationId: "op_after_perm_revoke",
            actorId: "actor_agent",
            expectedSeq: 1,
            compute: appendServerChange(" saved"),
          }),
        ).resolves.toMatchObject({ status: "applied", seq: 2 });

        // Same sessionId can immediately reopen cleanly.
        reopenedPerm = await connectRealtimeClient({
          documentName: permissionRevokedId,
          token: "revoked_actor",
          sessionId: "document_session_revoked",
          url: wsUrl(realtime.address),
        });
        expect(
          reopenedPerm.document.getXmlFragment("prosemirror").toJSON(),
        ).toContain("post-revoke saved");
      } finally {
        releaseLoad.resolve();
        for (const provider of failedProviders) provider.destroy();
        for (const client of reusedClients) {
          client.provider.destroy();
          client.document.destroy();
        }
        reopenedPerm?.provider.destroy();
        reopenedPerm?.document.destroy();
        resident.provider.destroy();
        resident.document.destroy();
        await realtime.destroy();
      }
    },
    15_000,
  );

  it("releases cold durability queue and resident lease when admission expires while onLoadDocument waits for ordering", async () => {
    const initial = await createInitialState();
    const bodies = new MemoryDocumentBodies();
    const busyDocId = "document_busy_ordering";
    const otherDocId = "document_after_busy";
    bodies.put(initial, { documentId: busyDocId });
    bodies.put(initial, { documentId: otherDocId });

    const disconnects = new ConnectionDisconnects();
    const realtime = await startRealtimeServer(bodies, {
      disconnects,
      realtimeAdmission: {
        authenticationTimeoutMs: 150,
        maxConnectionsPerSession: 1,
        maxResidentDocuments: 1,
      },
    });
    const loadEntered = deferred();
    const changeStarted = deferred();
    const releaseChange = deferred();
    let busyLoadedDoc: { isDestroyed: boolean } | undefined;
    let blockOrdering = true;
    realtime.hocuspocus.configuration.extensions.unshift({
      async onLoadDocument(payload) {
        if (payload.documentName === busyDocId && blockOrdering) {
          blockOrdering = false;
          busyLoadedDoc = payload.document;
          loadEntered.resolve();
          // Start a server change that holds the Document ordering lock until
          // after this connection's admission deadline expires.
          await changeStarted.promise;
        }
      },
    });

    let failedProvider: HocuspocusProvider | undefined;
    let otherClient:
      | Awaited<ReturnType<typeof connectRealtimeClient>>
      | undefined;
    let pendingChange: Promise<unknown> | undefined;

    try {
      const opening = connectRealtimeClient({
        documentName: busyDocId,
        token: "busy_actor",
        sessionId: "document_session_busy",
        url: wsUrl(realtime.address),
        onProviderCreated: (provider) => {
          failedProvider = provider;
        },
      });
      await loadEntered.promise;
      pendingChange = realtime.changes.apply({
        documentId: busyDocId,
        operationId: "op_hold_ordering",
        actorId: "actor_agent",
        compute: async (stateBytes) => {
          changeStarted.resolve();
          await releaseChange.promise;
          return appendServerChange(" while holding ordering")(stateBytes);
        },
      });

      await expect(opening).rejects.toThrow("Authentication failed");
      failedProvider?.destroy();
      releaseChange.resolve();
      await expect(pendingChange).resolves.toMatchObject({
        status: "applied",
        seq: 1,
      });

      expect(busyLoadedDoc?.isDestroyed).toBe(true);
      expect(realtime.hocuspocus.documents.size).toBe(0);
      expect(disconnects.size).toBe(0);

      // The single resident slot and session quota must both be free, and the
      // cold durability queue for busyDocId must have been released.
      bodies.commitServerChange(
        (doc) => appendToFirstText(doc, " external"),
        busyDocId,
      );
      await expect(
        realtime.changes.apply({
          documentId: busyDocId,
          operationId: "op_verify_no_cold_queue",
          actorId: "actor_agent",
          expectedSeq: 2,
          compute: appendServerChange(" ok"),
        }),
      ).resolves.toMatchObject({ status: "applied", seq: 3 });

      otherClient = await connectRealtimeClient({
        documentName: otherDocId,
        token: "busy_actor",
        sessionId: "document_session_busy",
        url: wsUrl(realtime.address),
      });
      expect(realtime.hocuspocus.documents.size).toBe(1);
    } finally {
      releaseChange.resolve();
      await pendingChange?.catch(() => undefined);
      failedProvider?.destroy();
      otherClient?.provider.destroy();
      otherClient?.document.destroy();
      await realtime.destroy();
    }
  }, 15_000);
});
