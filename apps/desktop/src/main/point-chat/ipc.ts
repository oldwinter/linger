import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";

import {
  POINT_CHAT_AUTO_CLOSE_MODES,
  POINT_CHAT_IPC,
  POINT_CHAT_MAX_ACTION_LABEL_CHARS,
  POINT_CHAT_MAX_ACTION_PROMPT_CHARS,
  POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS,
  POINT_CHAT_MAX_OPACITY,
  POINT_CHAT_MAX_PRIVACY_EXCLUSIONS,
  POINT_CHAT_MAX_QUICK_ACTIONS,
  POINT_CHAT_MIN_OPACITY,
  POINT_CHAT_PRIVACY_EXCLUSION_POLICIES,
  POINT_CHAT_QUICK_ACTION_ICONS,
  POINT_CHAT_QUICK_ACTION_KINDS,
  POINT_CHAT_QUICK_ACTION_SUBMIT_MODES,
  POINT_CHAT_REASONING_EFFORTS,
  normalizeAndValidatePointChatExclusionPattern,
  type PointChatBounds,
  type PointChatCardInteractionState,
  type PointChatCardState,
  type PointChatHoverPayload,
  type PointChatLocalActionResult,
  type PointChatOverlayState,
  type PointChatReasoningEffort,
  type PointChatSettingsPatch,
  type PointChatSettingsState,
} from "../../shared/point-chat.js";
import { rejectForbiddenKeys } from "../desktop-ipc-sanitizers.js";
import type { Module, ModuleContext } from "../modules.js";

export const POINT_CHAT_BASE_URL = "app://point-chat";
export const POINT_CHAT_OVERLAY_URL = `${POINT_CHAT_BASE_URL}/overlay`;
export const POINT_CHAT_CARD_URL = `${POINT_CHAT_BASE_URL}/chat`;

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/u;
const SAFE_ACTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/u;

const boundsSchema: z.ZodType<PointChatBounds> = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().positive().max(32_768),
    height: z.number().finite().positive().max(32_768),
  })
  .strict();

const pointInputSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
  })
  .strict();

const scopeDeltaSchema = z
  .object({
    token: z.string().trim().min(1).max(256).optional(),
    delta: z.union([z.literal(-1), z.literal(1)]),
  })
  .strict();

const commitElementSchema = z
  .object({
    token: z.string().trim().min(1).max(256).optional(),
    x: z.number().finite(),
    y: z.number().finite(),
    bounds: boundsSchema,
    mode: z.enum(["element", "window"]),
  })
  .strict();

const commitRegionSchema = z
  .object({
    bounds: boundsSchema,
  })
  .strict();

const overlayPermissionSchema = z.enum(["accessibility", "screen_recording"]);
const cardPermissionSchema = z.enum([
  "accessibility",
  "screen_recording",
  "microphone",
]);

const cardSizeSchema = z
  .object({
    width: z.number().finite().int().min(320).max(1_600),
    height: z.number().finite().int().min(200).max(1_600),
  })
  .strict();

const quickActionSchema = z
  .object({
    id: z.string().trim().regex(SAFE_ACTION_ID_RE),
    kind: z.enum(POINT_CHAT_QUICK_ACTION_KINDS),
    label: z.string().trim().max(POINT_CHAT_MAX_ACTION_LABEL_CHARS),
    icon: z.enum(POINT_CHAT_QUICK_ACTION_ICONS),
    enabled: z.boolean(),
    builtIn: z.boolean().optional(),
    prompt: z
      .string()
      .trim()
      .max(POINT_CHAT_MAX_ACTION_PROMPT_CHARS)
      .optional(),
    submitMode: z.enum(POINT_CHAT_QUICK_ACTION_SUBMIT_MODES).optional(),
    targetAgentActorId: z.string().trim().regex(SAFE_ID_RE).optional(),
    reasoningEffort: z.enum(POINT_CHAT_REASONING_EFFORTS).optional(),
  })
  .strict()
  .superRefine((action, ctx) => {
    if (!action.builtIn && action.label.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["label"],
        message: "Custom quick action requires a non-empty label.",
      });
    }
    if (
      !action.builtIn &&
      action.kind === "prompt" &&
      (!action.prompt || action.prompt.length === 0)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["prompt"],
        message: "Custom prompt quick action requires a non-empty prompt.",
      });
    }
  });

const privacyExclusionSchema = z
  .object({
    id: z.string().trim().regex(SAFE_ACTION_ID_RE),
    pattern: z
      .string()
      .trim()
      .min(1)
      .max(POINT_CHAT_MAX_EXCLUSION_PATTERN_CHARS),
    policy: z.enum(POINT_CHAT_PRIVACY_EXCLUSION_POLICIES),
  })
  .strict()
  .superRefine((item, ctx) => {
    const validated = normalizeAndValidatePointChatExclusionPattern(
      item.pattern,
    );
    if (!validated.ok) {
      ctx.addIssue({
        code: "custom",
        path: ["pattern"],
        message: "Exclusion pattern must be at least 2 valid characters.",
      });
    }
  });

export const pointChatSettingsPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    shortcut: z.string().trim().min(1).max(64).optional(),
    includeScreenshot: z.boolean().optional(),
    includeSurroundingContext: z.boolean().optional(),
    defaultAgentActorId: z.string().trim().regex(SAFE_ID_RE).optional(),
    compactMode: z.boolean().optional(),
    rememberWindowSize: z.boolean().optional(),
    cardSize: cardSizeSchema.nullable().optional(),
    autoPin: z.boolean().optional(),
    autoCloseOnBlur: z.enum(POINT_CHAT_AUTO_CLOSE_MODES).optional(),
    opacity: z
      .number()
      .finite()
      .min(POINT_CHAT_MIN_OPACITY)
      .max(POINT_CHAT_MAX_OPACITY)
      .optional(),
    opaqueOnHover: z.boolean().optional(),
    reasoningEffort: z.enum(POINT_CHAT_REASONING_EFFORTS).optional(),
    quickActions: z
      .array(quickActionSchema)
      .max(POINT_CHAT_MAX_QUICK_ACTIONS)
      .optional(),
    smartActionOrdering: z.boolean().optional(),
    privacyExclusions: z
      .array(privacyExclusionSchema)
      .max(POINT_CHAT_MAX_PRIVACY_EXCLUSIONS)
      .optional(),
  })
  .strict();

const selectAgentSchema = z.string().trim().regex(SAFE_ID_RE);

const toggleOptionSchema = z
  .object({
    includeScreenshot: z.boolean().optional(),
    includeSurrounding: z.boolean().optional(),
  })
  .strict();

const setPinnedSchema = z.boolean();

const interactionStateSchema: z.ZodType<PointChatCardInteractionState> = z
  .object({
    hasDraft: z.boolean().optional(),
    popoverOpen: z.boolean().optional(),
    recording: z.boolean().optional(),
    hovered: z.boolean().optional(),
    focused: z.boolean().optional(),
  })
  .strict();

const submitSchema = z
  .object({
    prompt: z.string().trim().min(1).max(20_000),
    targetAgentActorId: z.string().trim().regex(SAFE_ID_RE).optional(),
    reasoningEffort: z.enum(POINT_CHAT_REASONING_EFFORTS).optional(),
  })
  .strict();

const localActionSchema = z
  .object({
    kind: z.enum(["local_copy", "local_note"]),
  })
  .strict();

const transcribeWavSchema = z
  .object({
    audioWavBase64: z
      .string()
      .trim()
      .min(44)
      .max(16 * 1024 * 1024),
    language: z.string().trim().min(1).max(32).optional(),
  })
  .strict();

const resizeSchema = z
  .object({
    width: z.number().finite().positive().max(1_600).optional(),
    height: z.number().finite().positive().max(1_600),
  })
  .strict();

const interactionStateReplySchema = z
  .object({
    requestId: z.string().trim().min(1).max(128),
    state: interactionStateSchema,
  })
  .strict();

const externalUrlSchema = z.string().trim().min(1).max(2_048);

export interface PointChatDesktopHost {
  getSettings(): PointChatSettingsState;
  updateSettings(patch: PointChatSettingsPatch): PointChatSettingsState;
  startSession(): Promise<{ readonly ok: boolean; readonly error?: string }>;
}

export interface PointChatWindowIpcHost {
  isOverlaySender(event: IpcMainEvent | IpcMainInvokeEvent): boolean;
  isCardSender(event: IpcMainEvent | IpcMainInvokeEvent): boolean;
  getOverlayStateForSender(
    event: IpcMainInvokeEvent,
  ): PointChatOverlayState | null;
  hoverAt(point: {
    readonly x: number;
    readonly y: number;
  }): Promise<PointChatHoverPayload | null>;
  adjustScope(input: {
    token?: string;
    delta: -1 | 1;
  }): Promise<PointChatHoverPayload | null>;
  commitElement(input: {
    token?: string;
    x: number;
    y: number;
    bounds: PointChatBounds;
    mode: "element" | "window";
  }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  commitRegion(input: {
    bounds: PointChatBounds;
  }): Promise<{ readonly ok: boolean; readonly error?: string }>;
  openPermission(
    kind: "accessibility" | "screen_recording" | "microphone",
  ): Promise<void>;
  cancel(): void;
  getCardState(): PointChatCardState;
  selectAgent(actorId: string): Promise<void>;
  toggleOption(patch: {
    includeScreenshot?: boolean;
    includeSurrounding?: boolean;
  }): Promise<void>;
  setPinned(pinned: boolean): Promise<void>;
  setInteractionState(state: PointChatCardInteractionState): void;
  resolveInteractionStateQuery?(
    requestId: string,
    state: PointChatCardInteractionState,
  ): void;
  submit(input: {
    prompt: string;
    targetAgentActorId?: string;
    reasoningEffort?: PointChatReasoningEffort;
  }): Promise<{
    readonly ok: boolean;
    readonly code?: string;
    readonly error?: string;
  }>;
  runLocalAction(input: {
    kind: "local_copy" | "local_note";
  }): Promise<PointChatLocalActionResult>;
  cancelRun(): Promise<void>;
  recaptureRegion(): Promise<void>;
  discardRecapture(): void;
  repoint(): Promise<void>;
  openInMain(): Promise<{ readonly ok: boolean; readonly error?: string }>;
  openSettings(): void;
  signIn(): void;
  armDictation(): boolean;
  openExternalUrl(url: string): Promise<boolean>;
  transcribeWav(input: {
    audioWavBase64: string;
    language?: string;
  }): Promise<
    | { readonly ok: true; readonly transcript: string }
    | { readonly ok: false; readonly error: string }
  >;
  resizeCard(size: { width?: number; height: number }): void;
  close(): void;
}

export interface RegisterPointChatDesktopIpcOptions {
  readonly handle: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  readonly sendToWindow?: (channel: string, ...args: unknown[]) => boolean;
  readonly ctx: ModuleContext;
  readonly host?: PointChatDesktopHost;
}

function optionalPointChatHost(
  ctx: ModuleContext,
): PointChatDesktopHost | undefined {
  try {
    return ctx.get<Module>("PointChat") as unknown as PointChatDesktopHost;
  } catch {
    return undefined;
  }
}

/**
 * Registers main-window `window.lingerDesktop.pointChat` IPC channels through
 * DesktopIpcModule's origin-checked main-frame handler wrapper.
 */
export function registerPointChatDesktopIpc(
  options: RegisterPointChatDesktopIpcOptions,
): () => void {
  const { handle, sendToWindow, ctx } = options;
  const resolveHost = (): PointChatDesktopHost | undefined =>
    options.host ?? optionalPointChatHost(ctx);

  handle(POINT_CHAT_IPC.getSettings, () => {
    const host = resolveHost();
    if (!host) throw new Error("Point & Chat is unavailable");
    return host.getSettings();
  });

  handle(POINT_CHAT_IPC.updateSettings, (rawPatch) => {
    const host = resolveHost();
    if (!host) throw new Error("Point & Chat is unavailable");
    const parsed = pointChatSettingsPatchSchema.parse(
      rejectForbiddenKeys(rawPatch),
    );
    return host.updateSettings(parsed);
  });

  handle(POINT_CHAT_IPC.startSession, () => {
    const host = resolveHost();
    if (!host) return { ok: false, error: "Point & Chat is unavailable." };
    return host.startSession();
  });

  if (!sendToWindow) {
    return () => undefined;
  }
  return ctx.bus.on("point-chat.state-changed", () => {
    const host = resolveHost();
    if (!host) return;
    sendToWindow(POINT_CHAT_IPC.settingsChanged, host.getSettings());
  });
}

/**
 * Registers isolated overlay and card `ipcMain` channels with strict
 * `webContents` and `app://point-chat/{overlay,chat}` origin enforcement.
 */
export function registerPointChatWindowIpc(
  host: PointChatWindowIpcHost,
): () => void {
  const requireOverlay = (event: IpcMainInvokeEvent): void => {
    if (!host.isOverlaySender(event)) throw new Error("Not allowed");
  };
  const requireCard = (event: IpcMainInvokeEvent): void => {
    if (!host.isCardSender(event)) throw new Error("Not allowed");
  };

  const safeParsePayload = <T>(
    schema: z.ZodType<T>,
    raw: unknown,
  ): z.ZodSafeParseResult<T> => {
    try {
      return schema.safeParse(rejectForbiddenKeys(raw));
    } catch {
      return schema.safeParse(Symbol("forbidden-key"));
    }
  };

  ipcMain.handle(POINT_CHAT_IPC.overlayGetState, (event) => {
    requireOverlay(event);
    const state = host.getOverlayStateForSender(event);
    if (!state) throw new Error("Overlay state unavailable");
    return state;
  });

  ipcMain.handle(POINT_CHAT_IPC.overlayHover, (event, rawInput: unknown) => {
    requireOverlay(event);
    const parsed = safeParsePayload(pointInputSchema, rawInput);
    if (!parsed.success) return null;
    return host.hoverAt(parsed.data);
  });

  ipcMain.handle(
    POINT_CHAT_IPC.overlayScopeDelta,
    (event, rawInput: unknown) => {
      requireOverlay(event);
      const parsed = safeParsePayload(scopeDeltaSchema, rawInput);
      if (!parsed.success) return null;
      return host.adjustScope(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.overlayCommitElement,
    (event, rawInput: unknown) => {
      requireOverlay(event);
      const parsed = safeParsePayload(commitElementSchema, rawInput);
      if (!parsed.success) {
        return { ok: false, error: "Invalid selection bounds." };
      }
      return host.commitElement(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.overlayCommitRegion,
    (event, rawInput: unknown) => {
      requireOverlay(event);
      const parsed = safeParsePayload(commitRegionSchema, rawInput);
      if (!parsed.success) {
        return { ok: false, error: "Invalid region bounds." };
      }
      return host.commitRegion(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.overlayOpenPermission,
    (event, rawKind: unknown) => {
      requireOverlay(event);
      const parsed = overlayPermissionSchema.safeParse(rawKind);
      if (!parsed.success) return;
      return host.openPermission(parsed.data);
    },
  );

  const onOverlayCancel = (event: IpcMainEvent): void => {
    if (!host.isOverlaySender(event)) return;
    host.cancel();
  };
  ipcMain.on(POINT_CHAT_IPC.overlayCancel, onOverlayCancel);

  ipcMain.handle(POINT_CHAT_IPC.cardGetState, (event) => {
    requireCard(event);
    return host.getCardState();
  });

  ipcMain.handle(
    POINT_CHAT_IPC.cardSelectAgent,
    (event, rawActorId: unknown) => {
      requireCard(event);
      const parsed = selectAgentSchema.safeParse(rawActorId);
      if (!parsed.success) return;
      return host.selectAgent(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.cardToggleOption,
    (event, rawPatch: unknown) => {
      requireCard(event);
      const parsed = safeParsePayload(toggleOptionSchema, rawPatch);
      if (!parsed.success) return;
      return host.toggleOption(parsed.data);
    },
  );

  ipcMain.handle(POINT_CHAT_IPC.cardSetPinned, (event, rawPinned: unknown) => {
    requireCard(event);
    const parsed = setPinnedSchema.safeParse(rawPinned);
    if (!parsed.success) return;
    return host.setPinned(parsed.data);
  });

  ipcMain.handle(POINT_CHAT_IPC.cardSubmit, (event, rawInput: unknown) => {
    requireCard(event);
    const parsed = safeParsePayload(submitSchema, rawInput);
    if (!parsed.success) {
      return { ok: false, error: "Enter a question first." };
    }
    return host.submit(parsed.data);
  });

  ipcMain.handle(
    POINT_CHAT_IPC.cardRunLocalAction,
    (event, rawInput: unknown) => {
      requireCard(event);
      const parsed = safeParsePayload(localActionSchema, rawInput);
      if (!parsed.success) {
        return { ok: false, error: "Invalid quick action." };
      }
      return host.runLocalAction(parsed.data);
    },
  );

  ipcMain.handle(POINT_CHAT_IPC.cardCancelRun, (event) => {
    requireCard(event);
    return host.cancelRun();
  });

  ipcMain.handle(POINT_CHAT_IPC.cardRecaptureRegion, (event) => {
    requireCard(event);
    return host.recaptureRegion();
  });
  ipcMain.handle(POINT_CHAT_IPC.cardDiscardRecapture, (event) => {
    requireCard(event);
    return host.discardRecapture();
  });
  ipcMain.handle(POINT_CHAT_IPC.cardRepoint, (event) => {
    requireCard(event);
    return host.repoint();
  });

  ipcMain.handle(POINT_CHAT_IPC.cardOpenInMain, (event) => {
    requireCard(event);
    return host.openInMain();
  });

  ipcMain.handle(
    POINT_CHAT_IPC.cardOpenPermission,
    (event, rawKind: unknown) => {
      requireCard(event);
      const parsed = cardPermissionSchema.safeParse(rawKind);
      if (!parsed.success) return;
      return host.openPermission(parsed.data);
    },
  );

  ipcMain.handle(POINT_CHAT_IPC.cardArmDictation, (event) => {
    requireCard(event);
    return host.armDictation();
  });

  ipcMain.handle(
    POINT_CHAT_IPC.cardOpenExternalUrl,
    (event, rawUrl: unknown) => {
      requireCard(event);
      const parsed = externalUrlSchema.safeParse(rawUrl);
      if (!parsed.success) return false;
      return host.openExternalUrl(parsed.data);
    },
  );

  ipcMain.handle(
    POINT_CHAT_IPC.cardTranscribeWav,
    (event, rawInput: unknown) => {
      requireCard(event);
      const parsed = safeParsePayload(transcribeWavSchema, rawInput);
      if (!parsed.success) {
        return { ok: false as const, error: "Invalid audio payload." };
      }
      return host.transcribeWav(parsed.data);
    },
  );

  const onCardSignIn = (event: IpcMainEvent): void => {
    if (!host.isCardSender(event)) return;
    host.signIn();
  };
  const onCardOpenSettings = (event: IpcMainEvent): void => {
    if (!host.isCardSender(event)) return;
    host.openSettings();
  };
  const onCardInteractionState = (
    event: IpcMainEvent,
    rawState: unknown,
  ): void => {
    if (!host.isCardSender(event)) return;
    const parsed = safeParsePayload(interactionStateSchema, rawState);
    if (!parsed.success) return;
    host.setInteractionState(parsed.data);
  };
  const onCardInteractionStateReply = (
    event: IpcMainEvent,
    rawReply: unknown,
  ): void => {
    if (!host.isCardSender(event)) return;
    const parsed = safeParsePayload(interactionStateReplySchema, rawReply);
    if (!parsed.success) return;
    host.resolveInteractionStateQuery?.(
      parsed.data.requestId,
      parsed.data.state,
    );
  };
  const onCardResize = (event: IpcMainEvent, rawSize: unknown): void => {
    if (!host.isCardSender(event)) return;
    const parsed = safeParsePayload(resizeSchema, rawSize);
    if (!parsed.success) return;
    host.resizeCard(parsed.data);
  };
  const onCardClose = (event: IpcMainEvent): void => {
    if (!host.isCardSender(event)) return;
    host.close();
  };

  ipcMain.on(POINT_CHAT_IPC.cardSignIn, onCardSignIn);
  ipcMain.on(POINT_CHAT_IPC.cardOpenSettings, onCardOpenSettings);
  ipcMain.on(POINT_CHAT_IPC.cardSetInteractionState, onCardInteractionState);
  ipcMain.on(
    POINT_CHAT_IPC.cardInteractionStateReply,
    onCardInteractionStateReply,
  );
  ipcMain.on(POINT_CHAT_IPC.cardResize, onCardResize);
  ipcMain.on(POINT_CHAT_IPC.cardClose, onCardClose);

  return () => {
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayGetState);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayHover);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayScopeDelta);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayCommitElement);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayCommitRegion);
    ipcMain.removeHandler(POINT_CHAT_IPC.overlayOpenPermission);
    ipcMain.removeListener(POINT_CHAT_IPC.overlayCancel, onOverlayCancel);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardGetState);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardSelectAgent);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardToggleOption);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardSetPinned);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardSubmit);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardRunLocalAction);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardCancelRun);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardRecaptureRegion);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardDiscardRecapture);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardRepoint);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardOpenInMain);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardOpenPermission);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardArmDictation);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardOpenExternalUrl);
    ipcMain.removeHandler(POINT_CHAT_IPC.cardTranscribeWav);
    ipcMain.removeListener(POINT_CHAT_IPC.cardSignIn, onCardSignIn);
    ipcMain.removeListener(POINT_CHAT_IPC.cardOpenSettings, onCardOpenSettings);
    ipcMain.removeListener(
      POINT_CHAT_IPC.cardSetInteractionState,
      onCardInteractionState,
    );
    ipcMain.removeListener(
      POINT_CHAT_IPC.cardInteractionStateReply,
      onCardInteractionStateReply,
    );
    ipcMain.removeListener(POINT_CHAT_IPC.cardResize, onCardResize);
    ipcMain.removeListener(POINT_CHAT_IPC.cardClose, onCardClose);
  };
}
