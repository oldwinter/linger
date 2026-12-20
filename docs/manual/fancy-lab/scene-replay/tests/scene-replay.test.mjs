/* eslint-disable linger/english-only */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const sceneDirectory = path.resolve(testDirectory, "..");
const require = createRequire(import.meta.url);
const state = require(path.join(sceneDirectory, "state.js"));

const forbiddenSnapshotKeys = [
  "body",
  "clipboard",
  "password",
  "credential",
  "token",
  "url",
  "networkAddress",
];

test("现场快照只包含界面状态白名单", () => {
  const workspace = state.getWorkspaceSeed();
  const snapshot = state.createSnapshot(workspace, "14:32");

  assert.equal(state.isSafeSnapshot(snapshot), true);
  assert.deepEqual(
    Object.keys(snapshot).sort(),
    state.snapshotFields.slice().sort(),
  );
  assert.equal(snapshot.activeDocument, "Q4 隐私体验方案");
  assert.equal(snapshot.scrollPosition, 68);
  assert.deepEqual(snapshot.expandedGroups, ["本周", "待确认"]);
  forbiddenSnapshotKeys.forEach((key) =>
    assert.equal(Object.hasOwn(snapshot, key), false, `快照不应包含 ${key}`),
  );
});

test("取消展开项只影响本次恢复，原始快照保持不变", () => {
  const workspace = state.getWorkspaceSeed();
  const snapshot = state.createSnapshot(workspace, "14:32");
  const selection = state.getRestoreDefaults();
  selection.expandedGroups = false;

  const restored = state.applyRestore(snapshot, selection, workspace);

  assert.deepEqual(restored.expandedGroups, []);
  assert.deepEqual(snapshot.expandedGroups, ["本周", "待确认"]);
  assert.deepEqual(workspace.expandedGroups, ["本周", "待确认"]);
  assert.equal(state.countSelected(selection), 4);
});

test("取消草稿提示会映射为本次不恢复，原始草稿标记保持不变", () => {
  const workspace = state.getWorkspaceSeed();
  const snapshot = state.createSnapshot(workspace, "14:32");
  const selection = state.getRestoreDefaults();
  selection.draftExists = false;

  const restored = state.applyRestore(snapshot, selection, workspace);

  assert.equal(snapshot.draftExists, true);
  assert.equal(restored.draftExists, false);
  assert.equal(state.countSelected(selection), 4);
});

test("只恢复文档位置时不会带回选中项、展开项和草稿提示", () => {
  const workspace = state.getWorkspaceSeed();
  const snapshot = state.createSnapshot(workspace, "14:32");
  const selection = {
    activeDocument: true,
    scrollPosition: true,
    selectedItem: false,
    expandedGroups: false,
    draftExists: false,
  };

  const restored = state.applyRestore(snapshot, selection, workspace);

  assert.equal(restored.activeDocument, snapshot.activeDocument);
  assert.equal(restored.scrollPosition, snapshot.scrollPosition);
  assert.equal(restored.selectedItem, workspace.selectedItem);
  assert.deepEqual(restored.expandedGroups, []);
  assert.equal(restored.draftExists, false);
  assert.equal(state.countSelected(selection), 2);
});

test("模拟切换先进入可见的空现场，恢复后回到原文档位置和选中项", () => {
  const workspace = state.getWorkspaceSeed();
  const snapshot = state.createSnapshot(workspace, "14:32");
  const remote = state.getRemoteWorkspace();

  assert.notEqual(remote.activeDocument, snapshot.activeDocument);
  assert.notEqual(remote.scrollPosition, snapshot.scrollPosition);
  assert.equal(remote.selectedItem, "");

  const restored = state.applyRestore(
    snapshot,
    state.getRestoreDefaults(),
    remote,
  );
  assert.equal(restored.activeDocument, snapshot.activeDocument);
  assert.equal(restored.scrollPosition, snapshot.scrollPosition);
  assert.equal(restored.selectedItem, snapshot.selectedItem);
  assert.deepEqual(restored.expandedGroups, snapshot.expandedGroups);
});

test("设备标签、流程步骤和取消选中项的呈现契约保持一致", () => {
  const initial = state.createInitialState();
  const snapshot = state.createSnapshot(initial.currentWorkspace, "14:32");
  const remoteWorkspace = state.getRemoteWorkspace();
  const restoredWorkspace = state.applyRestore(
    snapshot,
    state.getRestoreDefaults(),
    remoteWorkspace,
  );
  const closed = state.closeCrossDevice(
    Object.assign({}, initial, {
      saved: true,
      snapshot,
      mode: "restored",
      restored: true,
      currentWorkspace: restoredWorkspace,
    }),
  );
  const allCancelled = state.applyRestore(
    snapshot,
    {
      activeDocument: false,
      scrollPosition: false,
      selectedItem: false,
      expandedGroups: false,
      draftExists: false,
    },
    remoteWorkspace,
  );

  assert.equal(state.getFlowStep(initial), 1);
  assert.equal(
    state.getFlowStep(Object.assign({}, initial, { saved: true })),
    2,
  );
  assert.equal(
    state.getFlowStep(
      Object.assign({}, initial, { saved: true, mode: "remote" }),
    ),
    3,
  );
  assert.equal(
    state.getFlowStep(
      Object.assign({}, initial, { saved: true, mode: "restored" }),
    ),
    4,
  );
  assert.equal(state.getFlowStep(closed), 5);
  assert.deepEqual(state.getWorkspacePresentation("remote", remoteWorkspace), {
    label: "Web 端",
    state: "等待选择恢复项",
    isRemote: true,
    selectedItemVisible: false,
    draftVisible: false,
  });
  assert.equal(
    state.getWorkspacePresentation("restored", restoredWorkspace).label,
    "Web 端",
  );
  assert.equal(
    state.getWorkspacePresentation("desktop", restoredWorkspace).label,
    "桌面端",
  );
  assert.equal(allCancelled.selectedItem, "");
  assert.equal(
    state.getWorkspacePresentation("remote", allCancelled).selectedItemVisible,
    false,
  );
});

test("关闭跨端后可以回到保存的桌面现场，而不是保留 Web 空现场", () => {
  const workspace = state.getWorkspaceSeed();
  const snapshot = state.createSnapshot(workspace, "14:32");
  const desktop = state.getDesktopWorkspace(snapshot);

  assert.equal(desktop.activeDocument, snapshot.activeDocument);
  assert.equal(desktop.scrollPosition, snapshot.scrollPosition);
  assert.equal(desktop.selectedItem, snapshot.selectedItem);
  assert.deepEqual(desktop.expandedGroups, snapshot.expandedGroups);
  assert.equal(desktop.draftExists, snapshot.draftExists);
});

test("部分恢复后关闭再重新开启跨端仍保留当前桌面现场并可再次保存", () => {
  const initial = state.createInitialState();
  const snapshot = state.createSnapshot(initial.currentWorkspace, "14:32");
  const selection = {
    activeDocument: true,
    scrollPosition: true,
    selectedItem: false,
    expandedGroups: false,
    draftExists: false,
  };
  const restored = state.applyRestore(
    snapshot,
    selection,
    state.getRemoteWorkspace(),
  );
  const afterClose = state.closeCrossDevice(
    Object.assign({}, initial, {
      saved: true,
      snapshot,
      mode: "restored",
      restored: true,
      currentWorkspace: restored,
    }),
  );

  assert.equal(afterClose.crossDeviceEnabled, false);
  assert.equal(afterClose.mode, "desktop");
  assert.equal(
    afterClose.currentWorkspace.activeDocument,
    snapshot.activeDocument,
  );
  assert.equal(
    afterClose.currentWorkspace.scrollPosition,
    snapshot.scrollPosition,
  );
  assert.equal(afterClose.currentWorkspace.selectedItem, "");
  assert.deepEqual(afterClose.currentWorkspace.expandedGroups, []);
  assert.equal(afterClose.currentWorkspace.draftExists, false);

  afterClose.crossDeviceEnabled = true;
  const resaved = state.createSnapshot(afterClose.currentWorkspace, "14:33");
  assert.equal(state.isSafeSnapshot(resaved), true);
  assert.equal(resaved.activeDocument, snapshot.activeDocument);
  assert.equal(resaved.scrollPosition, snapshot.scrollPosition);
  assert.equal(resaved.selectedItem, "");
  assert.deepEqual(resaved.expandedGroups, []);
  assert.equal(resaved.draftExists, false);
});

test("31 种非空取消组合都能关闭、重新开启并保存当前现场", () => {
  const initial = state.createInitialState();
  const snapshot = state.createSnapshot(initial.currentWorkspace, "14:32");
  const keys = Object.keys(state.getRestoreDefaults());

  for (let mask = 1; mask < 2 ** keys.length; mask += 1) {
    const selection = keys.reduce((result, key, index) => {
      result[key] = Boolean(mask & (1 << index));
      return result;
    }, {});
    const restored = state.applyRestore(
      snapshot,
      selection,
      state.getRemoteWorkspace(),
    );
    const closed = state.closeCrossDevice(
      Object.assign({}, initial, {
        saved: true,
        snapshot,
        mode: "restored",
        restored: true,
        currentWorkspace: restored,
      }),
    );
    const reopened = Object.assign({}, closed, { crossDeviceEnabled: true });
    const resaved = state.createSnapshot(reopened.currentWorkspace, "14:33");

    assert.equal(closed.mode, "desktop");
    assert.equal(state.getDevicePresentation(reopened.mode).label, "桌面端");
    assert.equal(resaved.activeDocument, restored.activeDocument);
    assert.equal(resaved.scrollPosition, restored.scrollPosition);
    assert.equal(resaved.selectedItem, restored.selectedItem);
    assert.deepEqual(resaved.expandedGroups, restored.expandedGroups);
    assert.equal(resaved.draftExists, restored.draftExists);
  }
});

test("没有保留恢复项时可以被识别为不可恢复状态", () => {
  const emptySelection = {
    activeDocument: false,
    scrollPosition: false,
    selectedItem: false,
    expandedGroups: false,
    draftExists: false,
  };

  assert.equal(state.countSelected(emptySelection), 0);
});

test("拒绝 expandedGroups 为空值，恢复路径不会抛出内部 TypeError", () => {
  const workspace = state.getWorkspaceSeed();
  const snapshot = state.createSnapshot(workspace, "14:32");
  snapshot.expandedGroups = null;

  assert.equal(state.isSafeSnapshot(snapshot), false);
  assert.throws(
    () => state.applyRestore(snapshot, state.getRestoreDefaults(), workspace),
    /现场快照格式无效/,
  );
});

test("入口只引用本地资源并提供关键演示动作", () => {
  const html = fs.readFileSync(path.join(sceneDirectory, "index.html"), "utf8");
  const app = fs.readFileSync(path.join(sceneDirectory, "app.js"), "utf8");
  const stateSource = fs.readFileSync(
    path.join(sceneDirectory, "state.js"),
    "utf8",
  );

  assert.match(html, /<script src="state\.js" defer><\/script>/);
  assert.match(html, /<script src="app\.js" defer><\/script>/);
  [
    "saveSnapshot",
    "simulateSwitch",
    "recoveryCard",
    "privacyCard",
    "draftStatus",
  ].forEach((id) => {
    assert.match(html, new RegExp(`id="${id}"`));
  });
  assert.match(html, /aria-label="现场恢复卡"/);
  assert.match(html, /role="group"\s+aria-label="保存范围"/);
  assert.match(app, /getRemoteWorkspace\(\)/);
  assert.match(app, /focusRecoveryControl/);
  assert.match(app, /focusRestoreItem/);
  assert.match(app, /function focusVisible\(element\)/);
  assert.match(app, /function focusDocumentCanvas\(\)/);
  assert.match(app, /function focusPrivacyControl\(\)/);
  assert.match(app, /model\.closeCrossDevice\(state\)/);
  assert.match(
    app,
    /model\.getWorkspacePresentation\(state\.mode, workspace\)/,
  );
  assert.match(app, /model\.getFlowStep\(state\)/);
  assert.match(app, /选中项保持不变/);
  assert.match(app, /data-action="toggle-cross"/);
  assert.match(app, /data-action="restore"/);
  assert.match(
    stateSource,
    /currentState\.mode === ["']remote["'] \|\| currentState\.mode === ["']restored["']/,
  );
  assert.match(app, /role="alert"/);
  assert.match(app, /recoveryError/);
  assert.match(app, /preventScroll: true/);
  assert.doesNotMatch(html + app, /https?:\/\//i);
  assert.doesNotMatch(html + app, /\b(fetch|XMLHttpRequest|WebSocket)\b/);
});
