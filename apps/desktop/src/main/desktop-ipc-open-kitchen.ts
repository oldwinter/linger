import { z } from "zod";

import { IPC } from "../shared/api.js";
import type { OpenKitchenBridge } from "./open-kitchen.js";

const sessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine(
    (v) => !v.includes("\0") && !/[\r\n/\\]/.test(v),
    "Invalid session ID",
  );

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

const takeoverInputSchema = z
  .object({
    sessionId: sessionIdSchema,
    input: z
      .object({
        type: z.enum([
          "click",
          "double_click",
          "move",
          "scroll",
          "type",
          "key",
        ]),
        x: z.number().finite().min(0).max(4096).optional(),
        y: z.number().finite().min(0).max(4096).optional(),
        deltaX: z.number().finite().min(-4000).max(4000).optional(),
        deltaY: z.number().finite().min(-4000).max(4000).optional(),
        button: z.enum(["left", "right", "middle"]).optional(),
        text: z.string().min(1).max(512).optional(),
        key: z.string().trim().min(1).max(32).optional(),
      })
      .strict(),
  })
  .strict();

const domainSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .refine(
    (v) => !v.includes("\0") && !/[\s/\\?#@]/.test(v),
    "Invalid site domain",
  );

export function registerOpenKitchenIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  sendToWindow: (channel: string, payload: unknown) => boolean,
  rejectForbiddenKeys: (value: unknown) => unknown,
  bridge: OpenKitchenBridge | undefined,
): () => void {
  if (!bridge) return () => {};

  let subscriberCount = 0;

  handleMainFrame(IPC.openKitchenGetState, (options) =>
    bridge.getState(
      options === undefined
        ? undefined
        : getStateOptionsSchema.parse(rejectForbiddenKeys(options)),
    ),
  );
  handleMainFrame(IPC.openKitchenSubscribe, () => {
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
  handleMainFrame(IPC.openKitchenListProfileSites, () =>
    bridge.listProfileSites(),
  );
  handleMainFrame(IPC.openKitchenClearSiteSession, (domain) =>
    bridge.clearSiteSession(domainSchema.parse(domain)),
  );
  handleMainFrame(IPC.openKitchenClearAllSessions, () =>
    bridge.clearAllSessions(),
  );

  return () => {
    subscriberCount = 0;
    bridge.stopEventStream();
  };
}
