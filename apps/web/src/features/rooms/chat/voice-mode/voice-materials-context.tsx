import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  isVoiceDocumentSelection,
  readRoomComposerDraft,
  writeRoomComposerDraft,
  type RoomDraftScope,
  type VoiceDocumentSelection,
} from "../../room-drafts";
import type { TeamHubRoom } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { voiceChatMessages as m } from "./voice-chat.messages";

export interface VoiceMaterials {
  /** Room whose next voice turn receives these materials. */
  roomId: string;
  /** False while collecting from another Room: only Message text crosses over. */
  acceptsDocuments: boolean;
  materials: VoiceDocumentSelection[];
  error?: string;
  addSelection: (input: Omit<VoiceDocumentSelection, "id">) => boolean;
  remove: (id: string) => void;
  /** Selections are offered only while Voice Mode is on. */
  voiceModeEntered: boolean;
  setVoiceModeEntered: (entered: boolean) => void;
}

export const VoiceMaterialsContext = createContext<VoiceMaterials | undefined>(
  undefined,
);

/**
 * Voice materials follow the Voice Mode entry: every Room's main composer,
 * group or direct, except Threads and view-only external Channel Rooms.
 */
export function roomOffersVoiceMaterials(
  room: Pick<TeamHubRoom, "kind" | "channel">,
) {
  return room.kind !== "thread" && !room.channel;
}

interface VoiceMaterialsProviderProps {
  children: ReactNode;
  enabled: boolean;
  scope: RoomDraftScope;
  /**
   * Collects from another Room for a Voice Mode session running in `scope`'s
   * Room: selection is always on and Documents are refused, so no cross-Room
   * Document grant is ever needed.
   */
  remote?: boolean;
}

/** Room-scoped, explicit user selections; never a screen/clipboard collector. */
export function VoiceMaterialsProvider(props: VoiceMaterialsProviderProps) {
  const { scope } = props;
  const memoryOnly = Boolean(scope.memoryOnly);
  return (
    <ScopedVoiceMaterialsProvider
      key={`${scope.accountId}/${scope.tenantId}/${scope.roomId}/${memoryOnly ? "memory" : "persisted"}/${props.remote ? "remote" : "local"}`}
      {...props}
    />
  );
}

function ScopedVoiceMaterialsProvider({
  children,
  enabled,
  remote = false,
  scope,
}: VoiceMaterialsProviderProps) {
  const { accountId, roomId, tenantId } = scope;
  const memoryOnly = Boolean(scope.memoryOnly);
  const stableScope = useMemo(
    () => ({ accountId, memoryOnly, roomId, tenantId }),
    [accountId, memoryOnly, roomId, tenantId],
  );
  const [materials, setMaterials] = useState(
    () => readRoomComposerDraft(stableScope).voiceMaterials ?? [],
  );
  const materialsRef = useRef(materials);
  const [error, setError] = useState<string>();
  const [voiceModeEntered, setEntered] = useState(false);
  // Away from its Room, the session's direct sender also edits this draft.
  const current = useCallback(
    () =>
      remote
        ? (readRoomComposerDraft(stableScope).voiceMaterials ?? [])
        : materialsRef.current,
    [remote, stableScope],
  );
  const store = useCallback(
    (next: VoiceDocumentSelection[]) => {
      materialsRef.current = next;
      setMaterials(next);
      setError(undefined);
      writeRoomComposerDraft(stableScope, {
        ...readRoomComposerDraft(stableScope),
        voiceMaterials: next,
      });
    },
    [stableScope],
  );
  const addSelection = useCallback(
    (input: Omit<VoiceDocumentSelection, "id">) => {
      if (!enabled) return false;
      if (remote && input.documentId) {
        setError(translate(m.onlyMessageText));
        return false;
      }
      const selection = {
        ...input,
        quote: input.quote.trim(),
        id:
          globalThis.crypto?.randomUUID?.() ??
          `voice-material-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      };
      if (!isVoiceDocumentSelection(selection)) {
        setError(translate(m.selectionTooLong, { characters: 10_000 }));
        return false;
      }
      const existing = current();
      if (
        existing.some(
          (item) =>
            item.documentId === selection.documentId &&
            item.messageId === selection.messageId &&
            item.versionId === selection.versionId &&
            item.quote === selection.quote,
        )
      )
        return true;
      if (
        existing.length >= 5 ||
        existing.reduce(
          (count, item) => count + item.quote.length,
          selection.quote.length,
        ) > 20_000
      ) {
        setError(
          translate(m.tooManySelections, { characters: 20_000, selections: 5 }),
        );
        return false;
      }
      store([...existing, selection]);
      return true;
    },
    [current, enabled, remote, store],
  );
  const remove = useCallback(
    (id: string) => {
      store(current().filter((item) => item.id !== id));
    },
    [current, store],
  );
  const setVoiceModeEntered = useCallback((entered: boolean) => {
    setEntered(entered);
  }, []);
  const value: VoiceMaterials | undefined = useMemo(
    () =>
      enabled
        ? {
            roomId,
            acceptsDocuments: !remote,
            materials,
            error,
            addSelection,
            remove,
            // Collecting for a session in another Room means Voice Mode is on.
            voiceModeEntered: remote || voiceModeEntered,
            setVoiceModeEntered,
          }
        : undefined,
    [
      addSelection,
      enabled,
      error,
      materials,
      remote,
      remove,
      roomId,
      setVoiceModeEntered,
      voiceModeEntered,
    ],
  );
  return (
    <VoiceMaterialsContext.Provider value={value}>
      {children}
    </VoiceMaterialsContext.Provider>
  );
}

let optionalVoiceMaterialsForTest: (() => VoiceMaterials | undefined) | null =
  null;

export function setOptionalVoiceMaterialsForTest(
  override: (() => VoiceMaterials | undefined) | null,
) {
  optionalVoiceMaterialsForTest = override;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    optionalVoiceMaterialsForTest = null;
  });
}

export function useOptionalVoiceMaterials() {
  const contextValue = useContext(VoiceMaterialsContext);
  if (
    import.meta.env.MODE === "test" &&
    optionalVoiceMaterialsForTest !== null
  ) {
    return optionalVoiceMaterialsForTest();
  }
  return contextValue;
}
