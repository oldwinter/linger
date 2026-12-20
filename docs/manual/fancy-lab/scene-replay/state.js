/* eslint-disable linger/english-only */
/* global module */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.SceneReplayState = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const snapshotFields = Object.freeze([
    "workspaceId",
    "workspaceName",
    "activeDocument",
    "scrollPosition",
    "selectedItem",
    "expandedGroups",
    "draftExists",
    "updatedAt",
  ]);

  const workspaceSeed = Object.freeze({
    workspaceId: "project-planning",
    workspaceName: "项目规划",
    activeDocument: "Q4 隐私体验方案",
    scrollPosition: 68,
    selectedItem: "权限边界",
    expandedGroups: ["本周", "待确认"],
    draftExists: true,
  });

  const restoreDefaults = Object.freeze({
    activeDocument: true,
    scrollPosition: true,
    selectedItem: true,
    expandedGroups: true,
    draftExists: true,
  });

  function copyWorkspace(workspace) {
    return {
      workspaceId: workspace.workspaceId,
      workspaceName: workspace.workspaceName,
      activeDocument: workspace.activeDocument,
      scrollPosition: workspace.scrollPosition,
      selectedItem: workspace.selectedItem,
      expandedGroups: Array.isArray(workspace.expandedGroups)
        ? workspace.expandedGroups.slice()
        : [],
      draftExists: Boolean(workspace.draftExists),
    };
  }

  function createInitialState() {
    return {
      mode: "desktop",
      crossDeviceEnabled: true,
      saved: false,
      restored: false,
      detailsOpen: false,
      recoveryError: null,
      snapshot: null,
      currentWorkspace: copyWorkspace(workspaceSeed),
      restoreSelection: Object.assign({}, restoreDefaults),
      lastNotice: "现场还在当前设备，准备好后再保存。",
    };
  }

  function createSnapshot(workspace, updatedAt) {
    return {
      workspaceId: workspace.workspaceId,
      workspaceName: workspace.workspaceName,
      activeDocument: workspace.activeDocument,
      scrollPosition: workspace.scrollPosition,
      selectedItem: workspace.selectedItem,
      expandedGroups: Array.isArray(workspace.expandedGroups)
        ? workspace.expandedGroups.slice()
        : [],
      draftExists: Boolean(workspace.draftExists),
      updatedAt: updatedAt || "刚刚",
    };
  }

  function applyRestore(snapshot, selection, fallback) {
    if (!isSafeSnapshot(snapshot)) {
      throw new TypeError("现场快照格式无效");
    }
    const base = fallback
      ? copyWorkspace(fallback)
      : copyWorkspace(workspaceSeed);
    const chosen = Object.assign({}, restoreDefaults, selection || {});

    if (chosen.activeDocument) base.activeDocument = snapshot.activeDocument;
    if (chosen.scrollPosition) base.scrollPosition = snapshot.scrollPosition;
    if (chosen.selectedItem) base.selectedItem = snapshot.selectedItem;
    if (chosen.expandedGroups)
      base.expandedGroups = snapshot.expandedGroups.slice();
    else base.expandedGroups = [];
    if (chosen.draftExists) base.draftExists = Boolean(snapshot.draftExists);
    else base.draftExists = false;

    return base;
  }

  function countSelected(selection) {
    return Object.keys(restoreDefaults).reduce(function (count, key) {
      return count + (selection && selection[key] ? 1 : 0);
    }, 0);
  }

  function isSafeSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return false;
    const keys = Object.keys(snapshot).sort();
    const hasExpectedKeys =
      keys.length === snapshotFields.length &&
      snapshotFields
        .slice()
        .sort()
        .every(function (key, index) {
          return keys[index] === key;
        });
    if (!hasExpectedKeys) return false;
    return (
      typeof snapshot.workspaceId === "string" &&
      typeof snapshot.workspaceName === "string" &&
      typeof snapshot.activeDocument === "string" &&
      Number.isFinite(snapshot.scrollPosition) &&
      typeof snapshot.selectedItem === "string" &&
      Array.isArray(snapshot.expandedGroups) &&
      snapshot.expandedGroups.every(function (group) {
        return typeof group === "string";
      }) &&
      typeof snapshot.draftExists === "boolean" &&
      typeof snapshot.updatedAt === "string"
    );
  }

  function getWorkspaceSeed() {
    return copyWorkspace(workspaceSeed);
  }

  function getRemoteWorkspace() {
    return {
      workspaceId: workspaceSeed.workspaceId,
      workspaceName: workspaceSeed.workspaceName,
      activeDocument: "Web 端空白现场",
      scrollPosition: 12,
      selectedItem: "",
      expandedGroups: [],
      draftExists: false,
    };
  }

  function getDesktopWorkspace(snapshot) {
    if (isSafeSnapshot(snapshot)) {
      return applyRestore(snapshot, restoreDefaults, workspaceSeed);
    }
    return getWorkspaceSeed();
  }

  function closeCrossDevice(currentState) {
    const next = Object.assign({}, currentState, { crossDeviceEnabled: false });
    if (currentState.mode === "remote" || currentState.mode === "restored") {
      next.mode = "desktop";
      next.restored = false;
      next.detailsOpen = false;
      next.recoveryError = null;
      next.currentWorkspace =
        currentState.mode === "remote"
          ? getDesktopWorkspace(currentState.snapshot)
          : copyWorkspace(currentState.currentWorkspace);
    }
    return next;
  }

  function getDevicePresentation(mode) {
    if (mode === "remote") {
      return { label: "Web 端", state: "等待选择恢复项", isRemote: true };
    }
    if (mode === "restored") {
      return { label: "Web 端", state: "已回到保存位置", isRemote: false };
    }
    return { label: "桌面端", state: "正在查看现场", isRemote: false };
  }

  function getWorkspacePresentation(mode, workspace) {
    return Object.assign({}, getDevicePresentation(mode), {
      selectedItemVisible: Boolean(workspace && workspace.selectedItem),
      draftVisible: Boolean(workspace && workspace.draftExists),
    });
  }

  function getFlowStep(currentState) {
    if (!currentState.saved) return 1;
    if (!currentState.crossDeviceEnabled) return 5;
    if (currentState.mode === "desktop") return 2;
    if (currentState.mode === "remote") return 3;
    return 4;
  }

  function getRestoreDefaults() {
    return Object.assign({}, restoreDefaults);
  }

  return {
    snapshotFields: snapshotFields,
    createInitialState: createInitialState,
    createSnapshot: createSnapshot,
    applyRestore: applyRestore,
    countSelected: countSelected,
    isSafeSnapshot: isSafeSnapshot,
    getWorkspaceSeed: getWorkspaceSeed,
    getRemoteWorkspace: getRemoteWorkspace,
    getDesktopWorkspace: getDesktopWorkspace,
    closeCrossDevice: closeCrossDevice,
    getDevicePresentation: getDevicePresentation,
    getWorkspacePresentation: getWorkspacePresentation,
    getFlowStep: getFlowStep,
    getRestoreDefaults: getRestoreDefaults,
  };
});
