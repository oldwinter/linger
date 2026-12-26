import { z } from "zod";

import { IPC } from "../shared/api.js";
import {
  FORBIDDEN_BROWSER_ENV_KEYS,
  countUnicodeCodePoints,
  isReservedBrowserEnvName,
} from "./browser-environments-lingerx.js";
import type { OpenKitchenBridge } from "./open-kitchen.js";

const sessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/, "Invalid session ID")
  .refine((v) => !v.includes(".."), "Invalid session ID");

const getStateOptionsSchema = z
  .object({
    includeFrame: z.boolean().optional(),
    minSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .optional();

const watchSchema = z
  .object({
    sessionId: sessionIdSchema,
    watching: z.boolean(),
  })
  .strict();

const browserTakeoverInputFields = {
  x: z.number().finite().min(0).max(4096).optional(),
  y: z.number().finite().min(0).max(4096).optional(),
  deltaX: z.number().finite().min(-4000).max(4000).optional(),
  deltaY: z.number().finite().min(-4000).max(4000).optional(),
  button: z.enum(["left", "right", "middle"]).optional(),
  text: z.string().min(1).max(512).optional(),
  key: z.string().trim().min(1).max(32).optional(),
};

const humanTakeoverDelaySchema = z.union([
  z.literal(0),
  z.literal(2),
  z.literal(3),
  z.literal(5),
  z.literal(10),
]);

const takeoverInputSchema = z
  .object({
    sessionId: sessionIdSchema,
    input: z.discriminatedUnion("type", [
      z
        .object({
          type: z.literal("click"),
          ...browserTakeoverInputFields,
        })
        .strict(),
      z
        .object({
          type: z.literal("double_click"),
          ...browserTakeoverInputFields,
        })
        .strict(),
      z
        .object({
          type: z.literal("move"),
          ...browserTakeoverInputFields,
        })
        .strict(),
      z
        .object({
          type: z.literal("scroll"),
          ...browserTakeoverInputFields,
        })
        .strict(),
      z
        .object({
          type: z.literal("type"),
          ...browserTakeoverInputFields,
        })
        .strict(),
      z
        .object({
          type: z.literal("key"),
          ...browserTakeoverInputFields,
        })
        .strict(),
      z
        .object({
          type: z.literal("human_takeover_prefs"),
          enabled: z.boolean().optional(),
          resumeDelaySeconds: humanTakeoverDelaySchema.optional(),
        })
        .strict()
        .refine(
          (v) => v.enabled !== undefined || v.resumeDelaySeconds !== undefined,
          "At least one preference field is required",
        ),
      z
        .object({
          type: z.literal("human_takeover_control"),
          action: z.enum(["resume_now", "keep_control", "stop_control"]),
          pauseId: z.string().trim().min(1).max(160).optional(),
          roomId: z.string().trim().min(1).max(160).optional(),
          scope: z.enum(["room", "device"]),
          reason: z.literal("listener_unavailable").optional(),
          faultStopToken: z.string().trim().min(1).max(160).optional(),
          monitorGeneration: z
            .number()
            .int()
            .min(0)
            .max(Number.MAX_SAFE_INTEGER)
            .optional(),
        })
        .strict()
        .superRefine((v, ctx) => {
          if (v.scope === "room") {
            if (!v.roomId) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "roomId is required when scope is 'room'",
                path: ["roomId"],
              });
            }
          } else if (v.roomId !== undefined) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "roomId must not be set when scope is 'device'",
              path: ["roomId"],
            });
          }

          const isFaultStop =
            v.action === "stop_control" && v.reason === "listener_unavailable";
          if (v.action !== "stop_control") {
            if (v.reason !== undefined) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "reason is only supported for stop_control",
                path: ["reason"],
              });
            }
            if (v.faultStopToken !== undefined) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "faultStopToken is only supported for stop_control",
                path: ["faultStopToken"],
              });
            }
            if (v.monitorGeneration !== undefined) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "monitorGeneration is only supported for stop_control",
                path: ["monitorGeneration"],
              });
            }
          }
          if (isFaultStop) {
            if (v.pauseId !== undefined) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message:
                  "pauseId must not be combined with reason='listener_unavailable'",
                path: ["pauseId"],
              });
            }
            if (!v.faultStopToken) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message:
                  "faultStopToken is required when reason='listener_unavailable'",
                path: ["faultStopToken"],
              });
            }
          } else {
            if (v.faultStopToken !== undefined) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message:
                  "faultStopToken requires action='stop_control' and reason='listener_unavailable'",
                path: ["faultStopToken"],
              });
            }
            if (!v.pauseId) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message:
                  "pauseId is required unless stopping an unpaused listener_unavailable fault",
                path: ["pauseId"],
              });
            }
          }
        }),
      z
        .object({
          type: z.literal("human_takeover_hint_action"),
          action: z.enum([
            "remember",
            "dismiss",
            "list",
            "delete",
            "clear_all",
          ]),
          capsuleId: z.string().trim().min(1).max(160).optional(),
          hintId: z.string().trim().min(1).max(160).optional(),
          roomId: z.string().trim().min(1).max(160).optional(),
          agentId: z.string().trim().min(1).max(160).optional(),
        })
        .strict(),
    ]),
  })
  .strict();

const RFC1123_DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

const domainSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .transform((v) => v.replace(/^\./, "").toLowerCase())
  .refine((v) => RFC1123_DOMAIN_RE.test(v), "Invalid site domain");

const browserEnvColorSchema = z.enum([
  "blue",
  "green",
  "orange",
  "red",
  "purple",
  "pink",
  "teal",
  "yellow",
]);

const browserEnvIdSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Invalid browser environment ID")
  .refine(
    (v) => !FORBIDDEN_BROWSER_ENV_KEYS.has(v),
    "Invalid browser environment ID",
  );

const customBrowserEnvIdSchema = browserEnvIdSchema.refine(
  (v) => v !== "default",
  "The default browser environment cannot be modified or deleted",
);

const browserEnvNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine(
    (v) => countUnicodeCodePoints(v) <= 40,
    "Browser environment name must be 40 characters or fewer",
  )
  .refine((v) => {
    for (let i = 0; i < v.length; i += 1) {
      const code = v.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
  }, "Invalid browser environment name")
  .refine((v) => {
    const lower = v.toLowerCase();
    return (
      !FORBIDDEN_BROWSER_ENV_KEYS.has(lower) && !isReservedBrowserEnvName(lower)
    );
  }, "That browser environment name is reserved");

const createBrowserEnvSchema = z
  .object({
    name: browserEnvNameSchema,
    color: browserEnvColorSchema,
  })
  .strict();

const updateBrowserEnvSchema = z
  .object({
    id: customBrowserEnvIdSchema,
    name: browserEnvNameSchema,
    color: browserEnvColorSchema,
  })
  .strict();

const cookieImportSchema = z
  .object({
    envId: browserEnvIdSchema,
    domain: z.string().trim().min(1).max(253),
    rawText: z.string().max(64 * 1024),
  })
  .strict();

const clearSiteRequestSchema = z.union([
  domainSchema.transform((domain) => ({ domain, envId: undefined })),
  z
    .object({
      domain: domainSchema,
      envId: browserEnvIdSchema.optional(),
    })
    .strict(),
]);

interface ObservableWebContentsLike {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (
    event: string,
    listener: (...args: unknown[]) => void,
  ) => unknown;
}

export function registerOpenKitchenIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  sendToWindow: (channel: string, payload: unknown) => boolean,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: OpenKitchenBridge | undefined,
  getWebContents?: () => unknown,
): () => void {
  if (!bridge) return () => {};

  let subscriberCount = 0;
  let observedContents: ObservableWebContentsLike | undefined;
  let detachListeners: (() => void) | undefined;

  const resetSubscriptions = () => {
    subscriberCount = 0;
    bridge.stopEventStream();
  };

  const observeReset = () => {
    const contents = getWebContents?.() as
      | ObservableWebContentsLike
      | undefined;
    if (
      !contents ||
      typeof contents !== "object" ||
      typeof contents.on !== "function" ||
      observedContents === contents
    ) {
      return;
    }
    if (observedContents) {
      detachListeners?.();
      if (subscriberCount > 0) resetSubscriptions();
    }
    observedContents = contents;
    const resetIfCurrent = () => {
      if (observedContents === contents) resetSubscriptions();
    };
    const onNavigate = (
      _event: unknown,
      _url: unknown,
      isInPlace: unknown,
      isMainFrame: unknown,
    ) => {
      if (isMainFrame !== false && isInPlace !== true) {
        resetIfCurrent();
      }
    };
    contents.on("did-start-navigation", onNavigate);
    contents.on("destroyed", resetIfCurrent);
    contents.on("render-process-gone", resetIfCurrent);
    detachListeners = () => {
      contents.removeListener?.("did-start-navigation", onNavigate);
      contents.removeListener?.("destroyed", resetIfCurrent);
      contents.removeListener?.("render-process-gone", resetIfCurrent);
    };
  };
  observeReset();

  handleMainFrame(IPC.openKitchenGetState, (options) =>
    bridge.getState(
      options === undefined
        ? undefined
        : getStateOptionsSchema.parse(rejectForbiddenKeys(options)),
    ),
  );
  handleMainFrame(IPC.openKitchenSubscribe, () => {
    observeReset();
    subscriberCount += 1;
    bridge.startEventStream((snapshot) =>
      sendToWindow(IPC.openKitchenEvent, snapshot),
    );
    return true;
  });
  handleMainFrame(IPC.openKitchenUnsubscribe, () => {
    subscriberCount = Math.max(0, subscriberCount - 1);
    if (subscriberCount === 0) {
      bridge.stopEventStream();
    }
    return true;
  });
  handleMainFrame(IPC.openKitchenSetWatching, (request) => {
    const parsed = watchSchema.parse(rejectForbiddenKeys(request));
    return bridge.setWatching(parsed.sessionId, parsed.watching);
  });
  handleMainFrame(IPC.openKitchenStartTakeover, (sessionId) =>
    bridge.startTakeover(sessionIdSchema.parse(sessionId)),
  );
  handleMainFrame(IPC.openKitchenResumeTakeover, (sessionId) =>
    bridge.resumeTakeover(sessionIdSchema.parse(sessionId)),
  );
  handleMainFrame(IPC.openKitchenSendInput, (request) => {
    const parsed = takeoverInputSchema.parse(rejectForbiddenKeys(request));
    return bridge.sendTakeoverInput(parsed.sessionId, parsed.input);
  });
  handleMainFrame(IPC.openKitchenStopSession, (sessionId) =>
    bridge.stopSession(sessionIdSchema.parse(sessionId)),
  );
  handleMainFrame(IPC.openKitchenListProfileSites, (envId) =>
    bridge.listProfileSites(
      envId === undefined ? undefined : browserEnvIdSchema.parse(envId),
    ),
  );
  handleMainFrame(IPC.openKitchenClearSiteSession, (request, legacyEnvId) => {
    if (typeof request === "string") {
      return bridge.clearSiteSession(
        domainSchema.parse(request),
        legacyEnvId === undefined
          ? undefined
          : browserEnvIdSchema.parse(legacyEnvId),
      );
    }
    const parsed = clearSiteRequestSchema.parse(rejectForbiddenKeys(request));
    return bridge.clearSiteSession(parsed.domain, parsed.envId);
  });
  handleMainFrame(IPC.openKitchenClearAllSessions, (envId) =>
    bridge.clearAllSessions(
      envId === undefined ? undefined : browserEnvIdSchema.parse(envId),
    ),
  );
  handleMainFrame(IPC.openKitchenListEnvironments, () =>
    bridge.listEnvironments(),
  );
  handleMainFrame(IPC.openKitchenCreateEnvironment, (request) =>
    bridge.createEnvironment(
      createBrowserEnvSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
  handleMainFrame(IPC.openKitchenUpdateEnvironment, (request) =>
    bridge.updateEnvironment(
      updateBrowserEnvSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
  handleMainFrame(IPC.openKitchenDeleteEnvironment, (id) =>
    bridge.deleteEnvironment(customBrowserEnvIdSchema.parse(id)),
  );
  handleMainFrame(IPC.openKitchenPreviewCookieImport, (request) =>
    bridge.previewCookieImport(
      cookieImportSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
  handleMainFrame(IPC.openKitchenImportCookies, (request) =>
    bridge.importCookies(
      cookieImportSchema.parse(rejectForbiddenKeys(request)),
    ),
  );

  return () => {
    observedContents = undefined;
    detachListeners?.();
    detachListeners = undefined;
    resetSubscriptions();
  };
}
