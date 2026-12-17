import { vi } from "vitest";
import {
  openPanelTab,
  setActivePanelTab,
} from "./task-sidebar/panel-tab-store";
import { panelTabKey } from "./task-sidebar/panel-tab-types";

export function mockRoomHeaderWidth(width: number) {
  const getBounds = HTMLElement.prototype.getBoundingClientRect;
  return vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return this.tagName === "HEADER"
        ? new DOMRect(0, 0, width, 57)
        : getBounds.call(this);
    });
}

export function seedPanelTabs({
  activeMessageId,
  openMessageIds,
  roomId = "room-all",
}: {
  activeMessageId: string;
  openMessageIds: string[];
  roomId?: string;
}) {
  const scope = {
    accountId: "account-jenny",
    roomId,
    tenantId: "tenant-northstar",
  };
  for (const id of openMessageIds) {
    openPanelTab(scope, {
      kind: "thread",
      anchorMessageId: id,
      title:
        id === "message-2" ? "Reviewed the checklist. The remaining..." : id,
    });
  }
  setActivePanelTab(
    scope,
    panelTabKey("thread", { anchorMessageId: activeMessageId }),
  );
}
