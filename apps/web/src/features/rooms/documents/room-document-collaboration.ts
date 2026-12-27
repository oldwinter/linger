import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from "@hocuspocus/provider";
import * as Y from "yjs";

import { RoomDocumentStore } from "./room-document-indexeddb";
import {
  DocumentCopyError,
  registerOpenDocumentSession,
  roomDocumentLocalCopyName,
} from "./room-document-local-copies";
import {
  documentCopyStamp,
  hasUnconfirmedContent,
  RoomDocumentSaveTracker,
  type RoomDocumentSaveSnapshot,
} from "./room-document-save-tracker";

export interface RoomDocumentCollaborationUser {
  actorId: string;
  color: string;
  name: string;
}

export interface RoomDocumentCollaborationSession {
  awareness: HocuspocusProvider["awareness"];
  destroy(): Promise<void>;
  document: Y.Doc;
  getSaveSnapshot(): RoomDocumentSaveSnapshot;
  readOnly?: boolean;
  subscribeSaveState(listener: () => void): () => void;
  user: RoomDocumentCollaborationUser;
}

let openRoomDocumentSessionForTest: typeof openRoomDocumentSession | null =
  null;

export function setOpenRoomDocumentSessionForTest(
  override: typeof openRoomDocumentSession | null,
) {
  openRoomDocumentSessionForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    openRoomDocumentSessionForTest = null;
  });
}

export async function openRoomDocumentSession(input: {
  actorId: string;
  collaborationCredential: string;
  documentId: string;
  /** The Document's local copies were deleted and the session closed. */
  onLocalCopiesDeleted?: () => void;
  onLocalCopyError?: (error: DocumentCopyError) => void;
  signal?: AbortSignal;
  readOnly: boolean;
  refreshCredential?: () => Promise<string>;
  runtimeUrl: string;
  schemaVersion: number;
  stateHashVersion: number;
  user: RoomDocumentCollaborationUser;
}): Promise<RoomDocumentCollaborationSession> {
  if (
    import.meta.env.MODE === "test" &&
    openRoomDocumentSessionForTest !== null
  ) {
    return openRoomDocumentSessionForTest(input);
  }
  input.signal?.throwIfAborted();
  const document = new Y.Doc({ gc: true });
  const tracker = new RoomDocumentSaveTracker({
    document,
    documentId: input.documentId,
    readOnly: input.readOnly,
    schemaVersion: input.schemaVersion,
    stateHashVersion: input.stateHashVersion,
  });
  const markOffline = () => tracker.setConnected(false);
  const markBrowserOffline = () => tracker.setBrowserOffline(true);
  const markBrowserOnline = () => tracker.setBrowserOffline(false);
  if (!navigator.onLine) tracker.setBrowserOffline(true);
  const copyName = roomDocumentLocalCopyName(input);
  const opening = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, opening.signal])
    : opening.signal;
  let registration: ReturnType<typeof registerOpenDocumentSession> | undefined;
  let unsubscribePersistence: (() => void) | undefined;
  let provider: HocuspocusProvider | undefined;
  let transport: HocuspocusProviderWebsocket | undefined;
  let closing: Promise<void> | undefined;
  const persistence = input.readOnly
    ? undefined
    : new RoomDocumentStore(
        copyName,
        document,
        onStorageError,
        () => void closeForDeletion(),
        () => tracker.markRestoredUnsavedLocalChanges(),
      );
  function reportSaveState() {
    const snap = tracker.getSnapshot();
    const saved = snap.status === "Saved" && snap.protocolError === undefined;
    if (saved) persistence?.checkpoint(documentCopyStamp(document));
    registration?.reportSaveState({
      durableSequence: snap.durableSequence,
      saved,
    });
  }

  function destroy(reason: "close" | "delete" | "failure" = "close") {
    if (closing) return closing;
    window.removeEventListener("offline", markBrowserOffline);
    window.removeEventListener("online", markBrowserOnline);
    unsubscribePersistence?.();
    if (reason === "close" && persistence) reportSaveState();
    // Keep edits until deletion succeeds or a different instance is observed.
    registration?.unregister();
    // One failed disposer must not mask the opening failure or skip a sibling.
    closing = Promise.allSettled(
      [
        async () => provider?.destroy(),
        async () => transport?.destroy(),
        async () => tracker.destroy(),
        async () => persistence?.destroy(),
      ].map((release) => release()),
    ).then(() => document.destroy());
    return closing;
  }
  async function closeForDeletion() {
    if (closing) return;
    opening.abort();
    await destroy("delete");
    input.onLocalCopiesDeleted?.();
  }
  function onStorageError(error: DocumentCopyError) {
    if (closing || signal.aborted) return;
    tracker.markLocalCopyFailed();
    opening.abort(error);
    void destroy("failure");
    input.onLocalCopyError?.(error);
  }
  const cancelOpening = () => void destroy("failure");
  signal.addEventListener("abort", cancelOpening, { once: true });
  try {
    window.addEventListener("offline", markBrowserOffline);
    window.addEventListener("online", markBrowserOnline);
    // Warm only the transport until all recovery writes have committed.
    const websocketProvider = new HocuspocusProviderWebsocket({
      maxDelay: 5_000,
      url: input.runtimeUrl,
    });
    transport = websocketProvider;
    let copyId: string | undefined;
    if (persistence) {
      const metadata = await persistence
        .hydrate(signal)
        .catch((error: unknown) => {
          signal.throwIfAborted();
          throw new DocumentCopyError(error);
        });
      copyId = metadata.copyId;
      if (hasUnconfirmedContent(document, metadata.confirmedStamp)) {
        tracker.markRestoredUnsavedLocalChanges();
      }
      if (document.getXmlFragment("prosemirror").length > 0) {
        const { recoverRoomDocumentPastedMedia } =
          await import("./room-document-markdown-paste");
        signal.throwIfAborted();
        recoverRoomDocumentPastedMedia(document);
      }
    }
    signal.throwIfAborted();
    registration = registerOpenDocumentSession({
      actorId: input.actorId,
      close: closeForDeletion,
      copyName,
      copyId,
      documentId: input.documentId,
      hasUnsavedChanges: () => tracker.hasUnsavedLocalChanges(),
      readOnly: input.readOnly,
      captureEdits(previous) {
        const update = Y.encodeStateAsUpdate(document);
        return previous ? Y.mergeUpdates([previous, update]) : update;
      },
      restoreEdits(update) {
        // Yjs ignores edits already restored from IndexedDB.
        Y.applyUpdate(document, update);
        tracker.markRestoredUnsavedLocalChanges();
      },
    });

    await persistence?.finishHydration();
    signal.throwIfAborted();
    tracker.markLocalHydrated();
    // The connection token is valid only while the Document's permissions stay
    // unchanged, so every reconnect asks TeamHub for a new one.
    let initialCredentialAvailable = true;
    const token = input.refreshCredential
      ? async () => {
          if (initialCredentialAvailable) {
            initialCredentialAvailable = false;
            return input.collaborationCredential;
          }
          const refreshed = await input.refreshCredential?.();
          if (refreshed === undefined) {
            throw new Error("Document credential refresh failed.");
          }
          return refreshed;
        }
      : input.collaborationCredential;
    provider = new HocuspocusProvider({
      document,
      name: input.documentId,
      onAuthenticationFailed: () => {
        tracker.markAuthenticationFailed();
        websocketProvider.disconnect();
      },
      onClose: markOffline,
      onDisconnect: () => {
        // A forced 4408 close skips provider.onClose, so reset the flag here
        // or the next SyncStep2 would not emit synced again.
        if (provider) provider.synced = false;
        markOffline();
      },
      onStateless: ({ payload }) => {
        try {
          const envelope: unknown = JSON.parse(payload);
          // Only an editor's own edits can fail to save.
          if (input.readOnly || !tracker.acceptDurabilityFailure(envelope)) {
            tracker.acceptDurableAck(envelope);
          }
        } catch {
          // Stateless messages without a JSON durable envelope belong to other
          // provider extensions and do not affect save evidence.
        }
      },
      onStatus: ({ status }) => tracker.setConnected(status === "connected"),
      onSynced: ({ state }) => {
        if (state) {
          tracker.markRemoteHydrated();
        }
      },
      // Hocuspocus's onUnsyncedChanges emits 1 on SyncStep1 startSync even with
      // zero edits; the tracker derives unsaved edits from Yjs transactions and
      // hydrated-vs-durable-head divergence instead.
      token,
      websocketProvider,
    });

    provider.attach();
    // A preconnected socket does not replay its status event on attachment.
    if (websocketProvider.status === "connected") tracker.setConnected(true);
    if (persistence)
      unsubscribePersistence = tracker.subscribe(reportSaveState);
    return {
      awareness: provider.awareness,
      destroy: () => destroy(),
      document,
      getSaveSnapshot: tracker.getSnapshot,
      readOnly: input.readOnly,
      subscribeSaveState: tracker.subscribe,
      user: input.user,
    };
  } catch (error) {
    await destroy("failure");
    throw error;
  } finally {
    signal.removeEventListener("abort", cancelOpening);
  }
}
