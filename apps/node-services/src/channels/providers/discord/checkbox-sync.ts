import { isRecord } from "@linger/service-kit";
import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import type {
  AdapterRunContext,
  AdapterStatusUpdate,
  AdapterStatusWriteOutcome,
} from "../../adapter.js";
import {
  parseChannelPersistedCardRef,
  parseStringMessageId,
} from "../../card-ref.js";
import {
  buildDiscordCardComponents,
  type DiscordPersistedCardRef,
  type ParsedDiscordCustomId,
} from "./cards.js";
import type {
  DiscordActionRowComponent,
  DiscordInteraction,
} from "./protocol.js";

export interface PersistedCheckboxUiSync {
  readonly tag: string;
  readonly decisionId: string;
  readonly version: number;
  readonly stepIndex: number;
  readonly messageId: string;
  readonly confirmedCheckboxes: readonly number[];
  readonly targetCheckboxes: readonly number[];
  /**
   * In-memory only (never persisted): true when a TeamHub status write
   * returned an uncertain outcome so reconciliation MUST read back TeamHub's
   * authoritative `adapter_state` before mutating Discord UI or clearing sync.
   */
  readonly dbStateUncertain?: boolean;
}

export interface TrackedDiscordCardState {
  readonly state: PendingCardState;
  readonly messageId: string | undefined;
  readonly selectedCheckboxes: Set<number>;
  uiSyncPending: boolean;
}

export type StrictComponentPatchResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly confirmedUnchanged: boolean;
      readonly rateLimited: boolean;
    };

export interface CheckboxSyncHost {
  readonly getPendingSync: () => PersistedCheckboxUiSync | undefined;
  readonly setPendingSync: (sync: PersistedCheckboxUiSync | undefined) => void;
  readonly setPersistedCardRef: (ref: DiscordPersistedCardRef) => void;
  readonly isCardStillCurrent: (
    tracked: TrackedDiscordCardState,
    tag: string,
    version: number,
    stepIndex: number,
    messageId: string,
  ) => boolean;
  readonly patchComponentsStrict: (
    channelId: string,
    messageId: string,
    components: readonly DiscordActionRowComponent[],
    signal?: AbortSignal,
  ) => Promise<StrictComponentPatchResult>;
  readonly sendEphemeralFollowup: (
    ix: DiscordInteraction,
    content: string,
    signal?: AbortSignal,
  ) => Promise<void>;
}

function parseIndexList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<number>();
  for (const item of raw) {
    if (typeof item === "number" && Number.isInteger(item) && item >= 0) {
      unique.add(item);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

export function parsePersistedCheckboxUiSync(
  raw: unknown,
): PersistedCheckboxUiSync | undefined {
  if (!isRecord(raw)) return undefined;
  const tag = typeof raw.tag === "string" ? raw.tag.trim() : "";
  const decisionId =
    typeof raw.decisionId === "string" ? raw.decisionId.trim() : "";
  const version =
    typeof raw.version === "number" &&
    Number.isInteger(raw.version) &&
    raw.version >= 1
      ? raw.version
      : undefined;
  const stepIndex =
    typeof raw.stepIndex === "number" &&
    Number.isInteger(raw.stepIndex) &&
    raw.stepIndex >= 0
      ? raw.stepIndex
      : undefined;
  const messageId = parseStringMessageId(raw.messageId);
  if (
    !tag ||
    !decisionId ||
    version === undefined ||
    stepIndex === undefined ||
    !messageId
  ) {
    return undefined;
  }
  return {
    tag,
    decisionId,
    version,
    stepIndex,
    messageId,
    confirmedCheckboxes: parseIndexList(raw.confirmedCheckboxes),
    targetCheckboxes: parseIndexList(raw.targetCheckboxes),
  };
}

export function serializeCheckboxUiSync(
  sync: PersistedCheckboxUiSync,
): Record<string, unknown> {
  return {
    tag: sync.tag,
    decisionId: sync.decisionId,
    version: sync.version,
    stepIndex: sync.stepIndex,
    messageId: sync.messageId,
    confirmedCheckboxes: [...sync.confirmedCheckboxes],
    targetCheckboxes: [...sync.targetCheckboxes],
  };
}

export function sameIndexList(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function clampIndexList(
  raw: readonly number[] | undefined,
  maxOptions: number,
): number[] {
  if (!raw || maxOptions <= 0) return [];
  const unique = new Set<number>();
  for (const idx of raw) {
    if (Number.isInteger(idx) && idx >= 0 && idx < maxOptions) {
      unique.add(idx);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

export async function writeAdapterStatusDetailed(
  ctx: AdapterRunContext,
  update: AdapterStatusUpdate,
): Promise<AdapterStatusWriteOutcome> {
  if (ctx.onStatusDetailed) {
    return ctx.onStatusDetailed(update);
  }
  const saved = await ctx.onStatus(update);
  return saved === false
    ? { ok: false, reason: "uncertain", status: 0 }
    : { ok: true };
}

type AuthoritativeCheckboxReadResult =
  | {
      readonly status: "ok";
      readonly selectedCheckboxes: number[];
      readonly hasPendingSync: boolean;
    }
  | { readonly status: "gone" }
  | { readonly status: "error" };

async function readAuthoritativeCheckboxState(
  ctx: AdapterRunContext,
  decisionId: string,
  version: number,
  stepIndex: number,
  messageId: string,
  maxOptions: number,
  signal: AbortSignal,
): Promise<AuthoritativeCheckboxReadResult> {
  if (!ctx.readAdapterState) {
    return { status: "error" };
  }
  const readRes = await ctx
    .readAdapterState(signal)
    .catch(() => ({ status: "error" as const }));
  if (readRes.status === "not_found") {
    return { status: "gone" };
  }
  if (readRes.status === "error") {
    return { status: "error" };
  }
  const dbRef = parseChannelPersistedCardRef(
    readRes.adapterState.active_card_ref,
    parseStringMessageId,
  );
  const dbSync = parsePersistedCheckboxUiSync(
    readRes.adapterState.checkbox_ui_sync,
  );
  const hasPendingSync = Boolean(
    dbSync &&
    dbSync.decisionId === decisionId &&
    dbSync.version === version &&
    dbSync.stepIndex === stepIndex &&
    dbSync.messageId === messageId,
  );
  if (dbRef) {
    if (
      dbRef.decisionId !== decisionId ||
      (dbRef.kind !== undefined && dbRef.kind !== "question") ||
      (dbRef.version !== undefined && dbRef.version !== version) ||
      (dbRef.stepIndex !== undefined && dbRef.stepIndex !== stepIndex) ||
      (dbRef.messageId !== undefined && dbRef.messageId !== messageId)
    ) {
      return { status: "gone" };
    }
    return {
      status: "ok",
      selectedCheckboxes: clampIndexList(dbRef.selectedCheckboxes, maxOptions),
      hasPendingSync,
    };
  }
  if (hasPendingSync && dbSync) {
    return {
      status: "ok",
      selectedCheckboxes: clampIndexList(
        dbSync.confirmedCheckboxes,
        maxOptions,
      ),
      hasPendingSync: true,
    };
  }
  return { status: "gone" };
}

/**
 * Shared pending-reconcile gate enforced before BOTH `checkbox_toggle` and
 * `checkbox_submit`. Never allows a subsequent 429/failed PATCH to clear an
 * unresolved sync marker, resolves uncertain DB commits via authoritative
 * read-back, and clears the gate ONLY after an HTTP 2xx Discord PATCH plus
 * confirmed TeamHub commit.
 */
export async function reconcilePendingCheckboxSync(
  host: CheckboxSyncHost,
  params: {
    readonly ix: DiscordInteraction;
    readonly parsed: Extract<
      ParsedDiscordCustomId,
      { readonly kind: "checkbox_toggle" | "checkbox_submit" }
    >;
    readonly tracked: TrackedDiscordCardState | undefined;
    readonly ref: DiscordPersistedCardRef | undefined;
    readonly decisionId: string;
    readonly channelId: string;
    readonly matchedMessageId: string;
    readonly ctx: AdapterRunContext;
    readonly signal: AbortSignal;
    readonly isAborted: () => boolean;
  },
): Promise<void> {
  const {
    ix,
    parsed,
    tracked,
    ref,
    decisionId,
    channelId,
    matchedMessageId,
    ctx,
    signal,
    isAborted,
  } = params;
  const isSubmit = parsed.kind === "checkbox_submit";
  const stillSyncingNotice = isSubmit
    ? "Selections are still syncing. Please wait a moment and tap Submit again."
    : "Selections are still syncing. Please wait a moment and try again.";

  if (isAborted()) return;
  if (ctx.verifyBindingActive) {
    const authorized = await ctx.verifyBindingActive(signal).catch(() => false);
    if (!authorized || isAborted()) return;
  }

  if (
    !tracked ||
    !channelId ||
    tracked.state.kind !== "question" ||
    tracked.state.version !== parsed.version ||
    tracked.state.currentIndex !== parsed.stepIndex
  ) {
    if (!isAborted()) {
      await host.sendEphemeralFollowup(ix, stillSyncingNotice, signal);
    }
    return;
  }
  const currentQuestion = tracked.state.questions[parsed.stepIndex];
  if (!currentQuestion) return;

  const isCurrent = () =>
    host.isCardStillCurrent(
      tracked,
      parsed.tag,
      parsed.version,
      parsed.stepIndex,
      matchedMessageId,
    );

  let confirmedSelections = clampIndexList(
    [...tracked.selectedCheckboxes],
    currentQuestion.options.length,
  );
  if (
    confirmedSelections.length === 0 &&
    ref?.selectedCheckboxes &&
    tracked.selectedCheckboxes.size === 0
  ) {
    confirmedSelections = clampIndexList(
      ref.selectedCheckboxes,
      currentQuestion.options.length,
    );
  }

  const currentPending = host.getPendingSync();
  if (currentPending?.dbStateUncertain === true) {
    const authoritative = await readAuthoritativeCheckboxState(
      ctx,
      decisionId,
      parsed.version,
      parsed.stepIndex,
      matchedMessageId,
      currentQuestion.options.length,
      signal,
    );
    if (isAborted() || !isCurrent()) return;
    if (authoritative.status === "gone") {
      host.setPendingSync(undefined);
      tracked.uiSyncPending = false;
      return;
    }
    if (authoritative.status === "error") {
      await host.sendEphemeralFollowup(ix, stillSyncingNotice, signal);
      return;
    }
    confirmedSelections = authoritative.selectedCheckboxes;
    tracked.selectedCheckboxes.clear();
    for (const idx of confirmedSelections) {
      tracked.selectedCheckboxes.add(idx);
    }
    host.setPendingSync({
      ...currentPending,
      confirmedCheckboxes: confirmedSelections,
      dbStateUncertain: false,
    });
  }

  const confirmedComponents = buildDiscordCardComponents(
    tracked.state,
    new Set(confirmedSelections),
  );
  if (!confirmedComponents) return;
  const reconcilePatch = await host.patchComponentsStrict(
    channelId,
    matchedMessageId,
    confirmedComponents,
    signal,
  );
  if (!reconcilePatch.ok) {
    // NEVER clear `checkbox_ui_sync` on any reconcile PATCH failure or 429!
    if (!isAborted()) {
      await host.sendEphemeralFollowup(
        ix,
        reconcilePatch.rateLimited
          ? isSubmit
            ? "Rate limited while syncing selections. Please wait a moment and tap Submit again."
            : "Rate limited while syncing selections. Please wait a moment and try again."
          : stillSyncingNotice,
        signal,
      );
    }
    return;
  }
  if (isAborted() || !isCurrent()) return;

  const confirmedRef: DiscordPersistedCardRef = {
    tag: parsed.tag,
    decisionId,
    kind: "question",
    version: parsed.version,
    stepIndex: parsed.stepIndex,
    messageId: matchedMessageId,
    selectedCheckboxes: confirmedSelections,
  };
  const clearRes = await writeAdapterStatusDetailed(ctx, {
    runtimeStatus: "connected",
    preserveRuntimeStatus: true,
    adapterStatePatch: {
      dm_channel_id: channelId,
      active_card_ref: confirmedRef,
      checkbox_ui_sync: null,
    },
  });
  if (!clearRes.ok || isAborted() || !isCurrent()) {
    const livePending = host.getPendingSync();
    if (isCurrent() && livePending) {
      host.setPendingSync({
        ...livePending,
        confirmedCheckboxes: confirmedSelections,
        ...(clearRes.ok
          ? {}
          : { dbStateUncertain: clearRes.reason === "uncertain" }),
      });
      tracked.uiSyncPending = true;
    }
    if (!isAborted()) {
      await host.sendEphemeralFollowup(ix, stillSyncingNotice, signal);
    }
    return;
  }

  tracked.selectedCheckboxes.clear();
  for (const idx of confirmedSelections) {
    tracked.selectedCheckboxes.add(idx);
  }
  tracked.uiSyncPending = false;
  host.setPendingSync(undefined);
  host.setPersistedCardRef(confirmedRef);
  await host.sendEphemeralFollowup(
    ix,
    isSubmit
      ? "Selections were refreshed to match saved state. Please review and tap Submit again."
      : "Selections were refreshed to match saved state. Please review and tap again.",
    signal,
  );
}

/**
 * Adjudicates a failed or uncertain Phase-3 checkbox commit AFTER Discord UI
 * was already confirmed PATCHed to `sortedSelections`. Never blindly rolls
 * back Discord UI on an uncertain transport failure; reads back TeamHub's
 * authoritative state first and rolls back ONLY when DB is proven still at
 * an earlier state.
 */
export async function resolveFailedCheckboxCommit(
  host: CheckboxSyncHost,
  params: {
    readonly ix: DiscordInteraction;
    readonly parsed: Extract<
      ParsedDiscordCustomId,
      { readonly kind: "checkbox_toggle" }
    >;
    readonly tracked: TrackedDiscordCardState;
    readonly decisionId: string;
    readonly channelId: string;
    readonly matchedMessageId: string;
    readonly maxOptions: number;
    readonly prevSelections: readonly number[];
    readonly sortedSelections: readonly number[];
    readonly pendingSync: PersistedCheckboxUiSync;
    readonly nextRef: DiscordPersistedCardRef;
    readonly saveRes: AdapterStatusWriteOutcome;
    readonly ctx: AdapterRunContext;
    readonly signal: AbortSignal;
    readonly isAborted: () => boolean;
    readonly isCardStillCurrent: () => boolean;
  },
): Promise<void> {
  const {
    ix,
    parsed,
    tracked,
    decisionId,
    channelId,
    matchedMessageId,
    maxOptions,
    prevSelections,
    sortedSelections,
    pendingSync,
    nextRef,
    saveRes,
    ctx,
    signal,
    isAborted,
    isCardStillCurrent,
  } = params;
  const isUncertain = !saveRes.ok && saveRes.reason === "uncertain";
  host.setPendingSync({
    ...pendingSync,
    ...(isUncertain ? { dbStateUncertain: true } : {}),
  });
  tracked.uiSyncPending = true;

  if (isAborted() || !isCardStillCurrent()) return;
  if (!saveRes.ok && saveRes.reason === "not_found") return;

  let authoritativeSelections: number[] | undefined;
  if (isUncertain) {
    const readBack = await readAuthoritativeCheckboxState(
      ctx,
      decisionId,
      parsed.version,
      parsed.stepIndex,
      matchedMessageId,
      maxOptions,
      signal,
    );
    if (isAborted() || !isCardStillCurrent()) return;
    if (readBack.status === "gone") {
      host.setPendingSync(undefined);
      tracked.uiSyncPending = false;
      return;
    }
    if (readBack.status === "error") {
      // DB commit state is unknown: DO NOT roll back UI and DO NOT clear
      // `checkbox_ui_sync`; keep the gate closed until read-back succeeds.
      await host.sendEphemeralFollowup(
        ix,
        "Could not confirm selection save. Please tap again.",
        signal,
      );
      return;
    }
    if (sameIndexList(readBack.selectedCheckboxes, sortedSelections)) {
      // TeamHub already committed `sortedSelections`, matching Discord UI!
      if (readBack.hasPendingSync) {
        const clearSyncRes = await writeAdapterStatusDetailed(ctx, {
          runtimeStatus: "connected",
          preserveRuntimeStatus: true,
          adapterStatePatch: {
            dm_channel_id: channelId,
            active_card_ref: nextRef,
            checkbox_ui_sync: null,
          },
        });
        if (!clearSyncRes.ok || isAborted() || !isCardStillCurrent()) {
          if (isCardStillCurrent()) {
            host.setPendingSync({
              ...pendingSync,
              confirmedCheckboxes: sortedSelections,
              dbStateUncertain:
                !clearSyncRes.ok && clearSyncRes.reason === "uncertain",
            });
            tracked.uiSyncPending = true;
          }
          return;
        }
      }
      tracked.selectedCheckboxes.clear();
      for (const idx of sortedSelections) {
        tracked.selectedCheckboxes.add(idx);
      }
      tracked.uiSyncPending = false;
      host.setPendingSync(undefined);
      host.setPersistedCardRef(nextRef);
      return;
    }
    authoritativeSelections = readBack.selectedCheckboxes;
  } else if (ctx.readAdapterState) {
    // Definitive 409/400 rejection: verify authoritative DB state when readable.
    const readBack = await readAuthoritativeCheckboxState(
      ctx,
      decisionId,
      parsed.version,
      parsed.stepIndex,
      matchedMessageId,
      maxOptions,
      signal,
    );
    if (isAborted() || !isCardStillCurrent()) return;
    if (readBack.status === "gone") {
      host.setPendingSync(undefined);
      tracked.uiSyncPending = false;
      return;
    }
    if (readBack.status === "error") {
      host.setPendingSync({ ...pendingSync, dbStateUncertain: true });
      tracked.uiSyncPending = true;
      await host.sendEphemeralFollowup(
        ix,
        "Could not save selection. Please tap again.",
        signal,
      );
      return;
    }
    authoritativeSelections = readBack.selectedCheckboxes;
  } else {
    authoritativeSelections = [...prevSelections];
  }

  await rollbackCheckboxUiToAuthoritative(host, {
    ix,
    parsed,
    tracked,
    decisionId,
    channelId,
    matchedMessageId,
    authoritativeSelections,
    targetSelections: sortedSelections,
    ctx,
    signal,
    isAborted,
    isCardStillCurrent,
  });
}

async function rollbackCheckboxUiToAuthoritative(
  host: CheckboxSyncHost,
  params: {
    readonly ix: DiscordInteraction;
    readonly parsed: Extract<
      ParsedDiscordCustomId,
      { readonly kind: "checkbox_toggle" }
    >;
    readonly tracked: TrackedDiscordCardState;
    readonly decisionId: string;
    readonly channelId: string;
    readonly matchedMessageId: string;
    readonly authoritativeSelections: readonly number[];
    readonly targetSelections: readonly number[];
    readonly ctx: AdapterRunContext;
    readonly signal: AbortSignal;
    readonly isAborted: () => boolean;
    readonly isCardStillCurrent: () => boolean;
  },
): Promise<void> {
  const {
    ix,
    parsed,
    tracked,
    decisionId,
    channelId,
    matchedMessageId,
    authoritativeSelections,
    targetSelections,
    ctx,
    signal,
    isAborted,
    isCardStillCurrent,
  } = params;
  const rollbackSync: PersistedCheckboxUiSync = {
    tag: parsed.tag,
    decisionId,
    version: parsed.version,
    stepIndex: parsed.stepIndex,
    messageId: matchedMessageId,
    confirmedCheckboxes: authoritativeSelections,
    targetCheckboxes: targetSelections,
  };
  // Step 1: Durably persist rollback pending-reconcile marker BEFORE PATCHing UI.
  const markRes = await writeAdapterStatusDetailed(ctx, {
    runtimeStatus: "connected",
    preserveRuntimeStatus: true,
    adapterStatePatch: {
      dm_channel_id: channelId,
      checkbox_ui_sync: serializeCheckboxUiSync(rollbackSync),
    },
  });
  if (!markRes.ok || isAborted() || !isCardStillCurrent()) {
    if (isCardStillCurrent()) {
      host.setPendingSync({
        ...rollbackSync,
        dbStateUncertain: !markRes.ok && markRes.reason === "uncertain",
      });
      tracked.uiSyncPending = true;
    }
    if (!isAborted()) {
      await host.sendEphemeralFollowup(
        ix,
        "Could not save selection. Please tap again.",
        signal,
      );
    }
    return;
  }
  host.setPendingSync(rollbackSync);
  tracked.uiSyncPending = true;

  // Step 2: PATCH Discord UI back to the authoritative DB selection state.
  const rollbackComponents = buildDiscordCardComponents(
    tracked.state,
    new Set(authoritativeSelections),
  );
  if (!rollbackComponents) return;
  const rolledBack = await host.patchComponentsStrict(
    channelId,
    matchedMessageId,
    rollbackComponents,
    signal,
  );
  if (!rolledBack.ok || isAborted() || !isCardStillCurrent()) {
    if (!isAborted()) {
      await host.sendEphemeralFollowup(
        ix,
        "Could not save selection. Please tap again.",
        signal,
      );
    }
    return;
  }

  // Step 3: Atomically restore `active_card_ref` to authoritative state AND
  // clear `checkbox_ui_sync`; only clear local pending gate on confirmed OK.
  const authoritativeRef: DiscordPersistedCardRef = {
    tag: parsed.tag,
    decisionId,
    kind: "question",
    version: parsed.version,
    stepIndex: parsed.stepIndex,
    messageId: matchedMessageId,
    selectedCheckboxes: [...authoritativeSelections],
  };
  const restoreRes = await writeAdapterStatusDetailed(ctx, {
    runtimeStatus: "connected",
    preserveRuntimeStatus: true,
    adapterStatePatch: {
      dm_channel_id: channelId,
      active_card_ref: authoritativeRef,
      checkbox_ui_sync: null,
    },
  });
  if (restoreRes.ok && isCardStillCurrent()) {
    tracked.selectedCheckboxes.clear();
    for (const idx of authoritativeSelections) {
      tracked.selectedCheckboxes.add(idx);
    }
    tracked.uiSyncPending = false;
    host.setPendingSync(undefined);
    host.setPersistedCardRef(authoritativeRef);
  } else if (isCardStillCurrent()) {
    host.setPendingSync({
      ...rollbackSync,
      dbStateUncertain: !restoreRes.ok && restoreRes.reason === "uncertain",
    });
    tracked.uiSyncPending = true;
  }
  if (!isAborted()) {
    await host.sendEphemeralFollowup(
      ix,
      "Could not save selection. Please tap again.",
      signal,
    );
  }
}
