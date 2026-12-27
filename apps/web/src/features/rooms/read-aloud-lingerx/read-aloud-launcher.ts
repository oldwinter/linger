import { showToast } from "@/components/ui/toast-store";
import { translate } from "@/i18n/language";

import { readAloudMessages as m } from "./read-aloud.messages";
import {
  beginReadAloudSession,
  finishReadAloudSession,
  getReadAloudSnapshot,
  isReadAloudTokenCurrent,
  stopReadAloud,
  type StartReadAloudRequest,
} from "./read-aloud-store";

type ReadAloudControllerModule = typeof import("./read-aloud-controller");
type ReadAloudControllerLoader = () => Promise<ReadAloudControllerModule>;

let controllerLoaderForTest: ReadAloudControllerLoader | null = null;

/**
 * Toggles read-aloud for an Assistant reply from the Room Chat timeline while
 * keeping the heavy controller and speech-text cleaner off the static Room Chat
 * closure. Claims the monotonic session token synchronously before starting
 * the dynamic import so fast double-clicks, room switches, unmounts, or
 * competing audio claims during cold chunk load immediately invalidate the
 * pending session and never start zombie playback.
 */
export function toggleMessageReadAloudLazy(
  request: StartReadAloudRequest,
): void {
  const current = getReadAloudSnapshot();
  if (current.status !== "idle" && current.messageId === request.messageId) {
    stopReadAloud();
    return;
  }

  const token = beginReadAloudSession({
    messageId: request.messageId,
    previewText: request.rawText.trim().slice(0, 96),
    roomId: request.roomId,
    tenantId: request.tenantId,
  });

  const loadController =
    import.meta.env.MODE === "test" && controllerLoaderForTest
      ? controllerLoaderForTest
      : () => import("./read-aloud-controller");

  void loadController()
    .then(({ startReadAloudSessionWithToken }) => {
      if (!isReadAloudTokenCurrent(token)) return;
      startReadAloudSessionWithToken(token, request);
    })
    .catch(() => {
      if (isReadAloudTokenCurrent(token)) {
        finishReadAloudSession(token);
        showToast({
          message: translate(m.playbackFailedToast),
          tone: "neutral",
        });
      }
    });
}

/** Test hook to defer or reject the dynamic read-aloud controller import. */
export function setReadAloudControllerLoaderForTest(
  loader: ReadAloudControllerLoader | null,
): void {
  controllerLoaderForTest = loader;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    controllerLoaderForTest = null;
  });
}
