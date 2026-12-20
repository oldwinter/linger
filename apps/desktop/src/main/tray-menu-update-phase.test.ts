import { describe, expect, it } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { translator } from "../i18n/language.js";
import {
  trayMenu,
  type TrayMenuItem,
  type TrayMenuState,
} from "./tray-menu.js";

const en = translator("en");
const zh = translator("zh-CN");

const flatten = (items: readonly TrayMenuItem[]): TrayMenuItem[] =>
  items.flatMap((item) =>
    item.kind === "submenu" ? [item, ...flatten(item.items)] : [item],
  );

describe("trayMenu update failure phases", () => {
  it("distinguishes check failures from download/install update failures in EN and zh-CN", () => {
    const checkFailedState: TrayMenuState = {
      status: { tone: "online", label: "Online · Idle", running: 0 },
      preventSleep: false,
      enrolled: true,
      update: {
        kind: "failed",
        phase: "check",
        error:
          "Error: Refusing direct update connection to restricted IP address",
      },
    };
    const enCheckItems = flatten(
      trayMenu({ platform: "darwin", ...checkFailedState }, en),
    );
    expect(enCheckItems).toContainEqual({
      kind: "label",
      label:
        "Update Check Failed: Error: Refusing direct update connection to restricted IP address",
    });
    expect(enCheckItems).toContainEqual({
      kind: "action",
      action: "check-update",
      icon: "update",
      label: "Check for Updates Again",
    });

    const zhCheckItems = flatten(
      trayMenu({ platform: "darwin", ...checkFailedState }, zh),
    );
    expect(zhCheckItems).toContainEqual({
      kind: "label",
      label: zhCN.tray.updateCheckFailed.replace(
        "{reason}",
        "Error: Refusing direct update connection to restricted IP address",
      ),
    });
    expect(zhCheckItems).toContainEqual({
      kind: "action",
      action: "check-update",
      icon: "update",
      label: zhCN.tray.checkForUpdatesAgain,
    });

    const downloadFailedItems = flatten(
      trayMenu(
        {
          platform: "darwin",
          ...checkFailedState,
          update: {
            kind: "failed",
            phase: "download",
            version: "0.8.0",
            error: "HTTP 503",
          },
        },
        en,
      ),
    );
    expect(downloadFailedItems).toContainEqual({
      kind: "label",
      label: "Update Failed: HTTP 503",
    });
    expect(downloadFailedItems).toContainEqual({
      kind: "action",
      action: "check-update",
      icon: "update",
      label: "Try Updating Again",
    });
  });
});
