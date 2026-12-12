import { fingerprintRoomDocumentDeletes } from "@linger/document-model";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import * as Y from "yjs";

import { RoomDocumentSaveTracker } from "./room-document-save-tracker";

type Act =
  | { op: "localEdit"; text: string }
  | { op: "remoteEdit"; text: string }
  | { op: "localHydrated" }
  | { op: "remoteHydrated" }
  | { op: "setConnected"; connected: boolean }
  | { op: "setOffline"; offline: boolean }
  | { op: "setUnsynced"; count: number }
  | { op: "ackCurrentDoc" }
  | { op: "ackStaleSeq" };

interface Reply {
  op: string;
  status: string;
  unsaved: boolean;
}

interface Snap {
  readonly status: string;
  readonly canEdit: boolean;
  readonly hasUnsavedLocalChanges: boolean;
  readonly protocolError: string | null;
  readonly durableSeq: number;
  readonly hadLocalEditSinceLastSavedAck: boolean;
  readonly everSavedCurrentLocalEdits: boolean;
}

const DOC_ID = "doc-1";
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}

class SaveTrackerHarness {
  readonly doc = new Y.Doc();
  readonly remoteDoc = new Y.Doc();
  readonly tracker: RoomDocumentSaveTracker;
  serverSeq = 0;
  // Minimal non-shadow tracking: has a local edit happened since the last time
  // the tracker itself reported status === "Saved"?
  localEditSinceSaved = false;
  everSaved = false;
  lastAckedPayload?: unknown;

  constructor() {
    this.tracker = new RoomDocumentSaveTracker({
      document: this.doc,
      documentId: DOC_ID,
      schemaVersion: 1,
      stateHashVersion: 1,
    });
  }

  private async settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }

  private makeAck(seq: number, hash: string) {
    return {
      type: "durability_ack",
      delete_set_hash: fingerprintRoomDocumentDeletes(this.doc),
      head: {
        document_id: DOC_ID,
        persisted_seq: seq,
        schema_version: 1,
        state_hash: hash,
        state_hash_version: 1,
        state_vector: bytesToBase64(Y.encodeStateVector(this.doc)),
      },
    };
  }

  async perform(a: Act): Promise<Reply> {
    switch (a.op) {
      case "localEdit": {
        this.doc.transact(() => {
          this.doc.getText("body").insert(0, a.text);
        });
        this.localEditSinceSaved = true;
        break;
      }
      case "remoteEdit": {
        this.remoteDoc.transact(() => {
          this.remoteDoc.getText("body").insert(0, a.text);
        });
        const update = Y.encodeStateAsUpdate(this.remoteDoc);
        Y.applyUpdate(this.doc, update, "remote-sync");
        break;
      }
      case "localHydrated": {
        this.tracker.markLocalHydrated();
        break;
      }
      case "remoteHydrated": {
        this.tracker.markRemoteHydrated();
        break;
      }
      case "setConnected": {
        this.tracker.setConnected(a.connected);
        break;
      }
      case "setOffline": {
        this.tracker.setBrowserOffline(a.offline);
        break;
      }
      case "setUnsynced": {
        this.tracker.setUnsyncedChanges(a.count);
        break;
      }
      case "ackCurrentDoc": {
        this.serverSeq += 1;
        const payload = this.makeAck(
          this.serverSeq,
          this.serverSeq % 2 === 0 ? HASH_A : HASH_B,
        );
        this.lastAckedPayload = payload;
        this.tracker.setUnsyncedChanges(0);
        this.tracker.acceptDurableAck(payload);
        break;
      }
      case "ackStaleSeq": {
        if (this.lastAckedPayload) {
          this.tracker.acceptDurableAck(this.lastAckedPayload);
        }
        break;
      }
    }
    await this.settle();
    const snap = this.tracker.getSnapshot();
    if (snap.status === "Saved") {
      this.localEditSinceSaved = false;
      this.everSaved = true;
    }
    return {
      op: a.op,
      status: snap.status,
      unsaved: this.tracker.hasUnsavedLocalChanges(),
    };
  }

  observe(): Snap {
    const snap = this.tracker.getSnapshot();
    return {
      status: snap.status,
      canEdit: snap.canEdit,
      hasUnsavedLocalChanges: this.tracker.hasUnsavedLocalChanges(),
      protocolError: snap.protocolError ?? null,
      durableSeq: snap.durableSequence ?? 0,
      hadLocalEditSinceLastSavedAck: this.localEditSinceSaved,
      everSavedCurrentLocalEdits: this.everSaved,
    };
  }

  close(): void {
    this.tracker.destroy();
    this.doc.destroy();
    this.remoteDoc.destroy();
  }
}

const trackerHost = host<SaveTrackerHarness, Act, Reply, Snap>({
  open: () => new SaveTrackerHarness(),
  act: (app, a) => app.perform(a),
  observe: (app) => app.observe(),
  close: (app) => app.close(),
});

export default test<
  Act,
  Record<string, never>,
  { tracker: typeof trackerHost }
>({
  id: "room-document-save-tracker",
  maxSteps: 14,
  hosts: { tracker: trackerHost },
  choices(): Choice<Act>[] {
    return [
      choice({ op: "localHydrated" }, 2),
      choice({ op: "remoteHydrated" }, 2),
      choice({ op: "setConnected", connected: true }, 2),
      choice({ op: "setConnected", connected: false }, 2),
      choice({ op: "setOffline", offline: true }),
      choice({ op: "setOffline", offline: false }),
      choice({ op: "localEdit", text: "a" }, 3),
      choice({ op: "remoteEdit", text: "r" }, 2),
      choice({ op: "ackCurrentDoc" }, 3),
      choice({ op: "ackStaleSeq" }),
      choice({ op: "setUnsynced", count: 1 }),
      choice({ op: "setUnsynced", count: 0 }),
    ];
  },
  act(w, a) {
    w.hosts.tracker.send(a);
  },
  check(w) {
    const s = w.snapshots.tracker;
    expect(s.protocolError, "no-protocol-error-on-valid-acks").toEqual(null);
    // Once a document reached "Saved" and NO new local edit occurred since,
    // disconnecting or receiving a remote edit must not falsely report
    // unsaved local changes or "Offline pending" / "Local pending".
    if (s.everSavedCurrentLocalEdits && !s.hadLocalEditSinceLastSavedAck) {
      assert(
        !s.hasUnsavedLocalChanges,
        "no-false-unsaved-after-saved",
        `status=${s.status} reported hasUnsavedLocalChanges=true with no local edits since Saved`,
      );
      assert(
        s.status !== "Offline pending" && s.status !== "Local pending",
        "no-false-pending-status-after-saved",
        `status=${s.status} reported pending local changes with no local edits since Saved`,
      );
    }
    // Conversely, if a local edit occurred since Saved, status must never claim Saved.
    if (s.hadLocalEditSinceLastSavedAck) {
      assert(s.status !== "Saved", "no-false-saved-with-unacked-local-edit");
    }
  },
});
