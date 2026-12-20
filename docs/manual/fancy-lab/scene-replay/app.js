/* eslint-disable linger/english-only */
/* global window, document */
(function () {
  "use strict";

  const model = window.SceneReplayState;
  if (!model) return;

  const state = model.createInitialState();
  const refs = {
    scopeBadge: document.getElementById("scopeBadge"),
    saveSnapshot: document.getElementById("saveSnapshot"),
    resetDemo: document.getElementById("resetDemo"),
    flowTrack: document.getElementById("flowTrack"),
    simulateSwitch: document.getElementById("simulateSwitch"),
    deviceLabel: document.getElementById("deviceLabel"),
    deviceState: document.getElementById("deviceState"),
    documentCanvas: document.getElementById("documentCanvas"),
    documentContent: document.getElementById("documentContent"),
    documentEmpty: document.getElementById("documentEmpty"),
    documentTitle: document.getElementById("documentTitle"),
    documentScrollMeta: document.getElementById("documentScrollMeta"),
    draftStatus: document.getElementById("draftStatus"),
    selectedItemLabel: document.getElementById("selectedItemLabel"),
    selectedOutlineItem: document.getElementById("selectedOutlineItem"),
    outlineGroup: document.getElementById("outlineGroup"),
    confirmGroup: document.getElementById("confirmGroup"),
    selectedFlag: document.querySelector("#selectedOutlineItem .selected-flag"),
    scrollThumb: document.getElementById("scrollThumb"),
    scrollValue: document.getElementById("scrollValue"),
    workspaceFeedback: document.getElementById("workspaceFeedback"),
    snapshotCard: document.getElementById("snapshotCard"),
    recoveryCard: document.getElementById("recoveryCard"),
    privacyCard: document.getElementById("privacyCard"),
    inspectorMode: document.getElementById("inspectorMode"),
    trustScope: document.getElementById("trustScope"),
    toast: document.getElementById("toast"),
  };
  let toastTimer;

  const restoreItems = [
    {
      key: "activeDocument",
      title: "正在查看",
      value: function () {
        return state.snapshot.activeDocument;
      },
    },
    {
      key: "scrollPosition",
      title: "文档位置",
      value: function () {
        return "滚动到 " + state.snapshot.scrollPosition + "%";
      },
    },
    {
      key: "selectedItem",
      title: "选中项",
      value: function () {
        return state.snapshot.selectedItem;
      },
    },
    {
      key: "expandedGroups",
      title: "展开项",
      value: function () {
        return state.snapshot.expandedGroups.join("、");
      },
    },
    {
      key: "draftExists",
      title: "草稿提示",
      value: function () {
        return state.snapshot.draftExists
          ? "有 1 条未发送提示"
          : "没有未发送提示";
      },
    },
  ];

  function escapeHtml(value) {
    return String(value).replace(/[&<>'"]/g, function (character) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "'": "&#39;",
        '"': "&quot;",
      }[character];
    });
  }

  function formatTime() {
    return new Intl.DateTimeFormat("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());
  }

  function setNotice(message, tone) {
    state.lastNotice = message;
    refs.workspaceFeedback.className =
      "workspace-feedback" + (tone ? " is-" + tone : "");
    refs.workspaceFeedback.textContent = message;
  }

  function showToast(message, tone) {
    window.clearTimeout(toastTimer);
    refs.toast.textContent = message;
    refs.toast.className =
      "toast is-visible" + (tone === "warning" ? " is-warning" : "");
    toastTimer = window.setTimeout(function () {
      refs.toast.className = "toast";
    }, 3200);
  }

  function renderFlow() {
    const steps = refs.flowTrack.querySelectorAll("li");
    const activeStep = model.getFlowStep(state);
    steps.forEach(function (step) {
      const number = Number(step.dataset.step);
      step.classList.toggle(
        "is-complete",
        number < activeStep || (number === 4 && state.restored),
      );
      step.classList.toggle("is-active", number === activeStep);
    });
  }

  function renderWorkspace() {
    const workspace = state.currentWorkspace;
    const presentation = model.getWorkspacePresentation(state.mode, workspace);
    const isRemote = presentation.isRemote;
    refs.deviceLabel.textContent = presentation.label;
    refs.deviceState.textContent = presentation.state;
    refs.documentContent.hidden = isRemote;
    refs.documentEmpty.hidden = !isRemote;
    refs.documentCanvas.classList.toggle("is-remote", isRemote);
    refs.documentTitle.textContent = workspace.activeDocument;
    refs.documentScrollMeta.textContent =
      "滚动到 " + workspace.scrollPosition + "%";
    refs.selectedItemLabel.textContent = workspace.selectedItem || "未选择";
    refs.draftStatus.hidden = !workspace.draftExists;
    refs.selectedOutlineItem.classList.toggle(
      "is-selected",
      presentation.selectedItemVisible,
    );
    refs.selectedOutlineItem.setAttribute(
      "aria-current",
      presentation.selectedItemVisible ? "true" : "false",
    );
    refs.selectedFlag.hidden = !presentation.selectedItemVisible;
    refs.scrollThumb.style.width = workspace.scrollPosition + "%";
    refs.scrollValue.textContent = workspace.scrollPosition + "%";
    refs.outlineGroup.classList.toggle(
      "is-collapsed",
      workspace.expandedGroups.indexOf("本周") === -1,
    );
    refs.confirmGroup.classList.toggle(
      "is-collapsed",
      workspace.expandedGroups.indexOf("待确认") === -1,
    );
    refs.outlineGroup
      .querySelector(".outline-group-head")
      .setAttribute(
        "aria-expanded",
        workspace.expandedGroups.indexOf("本周") !== -1 ? "true" : "false",
      );
    refs.confirmGroup
      .querySelector(".outline-group-head")
      .setAttribute(
        "aria-expanded",
        workspace.expandedGroups.indexOf("待确认") !== -1 ? "true" : "false",
      );
    refs.simulateSwitch.hidden =
      !state.crossDeviceEnabled || state.mode !== "desktop";
    refs.simulateSwitch.disabled = !state.saved || !state.crossDeviceEnabled;
    refs.simulateSwitch.textContent = state.saved
      ? "模拟切换到 Web 端"
      : "先保存再切换设备";
    refs.workspaceFeedback.textContent = state.lastNotice;
    refs.workspaceFeedback.className =
      "workspace-feedback" +
      (state.restored
        ? " is-success"
        : state.mode === "remote"
          ? " is-warning"
          : "");
  }

  function renderSnapshotCard() {
    if (!state.saved || !state.snapshot) {
      refs.snapshotCard.className = "snapshot-card empty";
      refs.snapshotCard.innerHTML =
        '<div><div class="card-kicker"><span class="card-symbol">＋</span>最近一次现场</div><h3>还没有保存现场</h3><p class="card-copy">保存后，这里只会出现恢复工作所需的界面状态。</p></div><button class="button button-outline" type="button" data-action="save">保存一张现场卡</button>';
      return;
    }

    const action =
      state.crossDeviceEnabled && state.mode === "desktop"
        ? '<button class="button button-outline" type="button" data-action="switch">模拟切换</button>'
        : '<span class="card-time">' +
          (state.restored ? "已回到保存位置" : "现场卡已在本机记下") +
          "</span>";
    refs.snapshotCard.className = "snapshot-card saved-card";
    refs.snapshotCard.innerHTML =
      '<div class="saved-heading"><span class="saved-check">✓</span><div><div class="card-kicker">现场卡已保存</div><h3>' +
      escapeHtml(state.snapshot.workspaceName) +
      "</h3></div></div>" +
      '<div class="snapshot-summary"><div class="summary-cell"><span>正在查看</span><strong>' +
      escapeHtml(state.snapshot.activeDocument) +
      '</strong></div><div class="summary-cell"><span>位置</span><strong>' +
      state.snapshot.scrollPosition +
      '%</strong></div><div class="summary-cell"><span>选中</span><strong>' +
      escapeHtml(state.snapshot.selectedItem) +
      "</strong></div></div>" +
      '<div class="local-only-note">只保存界面状态 · ' +
      escapeHtml(state.snapshot.updatedAt) +
      " 保存</div>" +
      '<div class="card-bottom">' +
      action +
      "</div>";
  }

  function renderRecoveryCard() {
    if (
      !state.snapshot ||
      state.mode !== "remote" ||
      !state.crossDeviceEnabled
    ) {
      refs.recoveryCard.hidden = true;
      refs.recoveryCard.className = "recovery-card";
      refs.recoveryCard.innerHTML = "";
      return;
    }

    if (state.recoveryError || !model.isSafeSnapshot(state.snapshot)) {
      state.recoveryError = state.recoveryError || "invalid-snapshot";
      refs.recoveryCard.hidden = false;
      refs.recoveryCard.className = "recovery-card is-error";
      refs.recoveryCard.innerHTML =
        '<div class="card-kicker"><span class="card-symbol">!</span>恢复未完成</div>' +
        '<h3>现场卡暂时无法读取</h3><p class="card-copy" role="alert">这张卡的数据不完整，当前 Web 端保持空白，原工作台没有被覆盖。请重新开始演示后再保存一张现场卡。</p>' +
        '<div class="recovery-actions"><button class="button button-primary" type="button" data-action="reset-demo">重新开始演示</button></div>';
      return;
    }

    const selectedCount = model.countSelected(state.restoreSelection);
    const rows = restoreItems
      .map(function (item) {
        const checked = Boolean(state.restoreSelection[item.key]);
        return (
          '<label class="restore-row' +
          (checked ? "" : " is-cancelled") +
          '"><input type="checkbox" data-restore-item="' +
          item.key +
          '"' +
          (checked ? " checked" : "") +
          '><span class="row-copy"><strong>' +
          item.title +
          "</strong><small>" +
          escapeHtml(item.value()) +
          '</small></span><span class="row-state">' +
          (checked ? "本次恢复" : "本次不恢复") +
          "</span></label>"
        );
      })
      .join("");
    const summary = [
      "正在查看 · " + state.snapshot.activeDocument,
      "滚动位置 · " + state.snapshot.scrollPosition + "%",
      "草稿提示 · " +
        (state.snapshot.draftExists ? "仅提示，不覆盖" : "无草稿提示"),
    ];
    refs.recoveryCard.hidden = false;
    refs.recoveryCard.className = "recovery-card";
    refs.recoveryCard.innerHTML =
      '<div class="card-kicker"><span class="card-symbol">↩</span>可恢复的工作现场</div>' +
      '<h3>回到刚刚的工作现场</h3><p class="card-copy">来自桌面端 · ' +
      escapeHtml(state.snapshot.updatedAt) +
      "。先看清楚，再决定带回哪些界面状态。</p>" +
      '<div class="recovery-summary">' +
      summary
        .map(function (line) {
          return (
            '<div class="recovery-summary-line"><span class="summary-check">✓</span><span>' +
            escapeHtml(line) +
            "</span></div>"
          );
        })
        .join("") +
      "</div>" +
      '<div class="recovery-actions"><button class="button button-primary" type="button" data-action="restore"' +
      (selectedCount === 0 ? " disabled" : "") +
      '>回到现场 <span aria-hidden="true">→</span></button><button class="link-button" type="button" data-action="toggle-details" aria-expanded="' +
      (state.detailsOpen ? "true" : "false") +
      '" aria-controls="recoveryDetails">' +
      (state.detailsOpen ? "收起详情" : "查看恢复项") +
      "</button></div>" +
      (state.detailsOpen
        ? '<div class="recovery-details" id="recoveryDetails"><div class="detail-heading"><span>恢复前逐项确认</span><span>' +
          selectedCount +
          ' / 5 项</span></div><div class="restore-list">' +
          rows +
          '</div><button class="link-button restore-shortcut" type="button" data-action="restore-position-only">只恢复文档位置</button><p class="restore-note">取消只影响这次恢复，原始现场卡保持不变。草稿只显示提示，不会覆盖当前输入。</p></div>'
        : "");
  }

  function scheduleFocus(callback) {
    if (typeof window.requestAnimationFrame === "function")
      window.requestAnimationFrame(callback);
    else window.setTimeout(callback, 0);
  }

  function focusVisible(element) {
    if (!element || element.hidden || typeof element.focus !== "function")
      return false;
    if (typeof element.scrollIntoView === "function")
      element.scrollIntoView({ block: "nearest", inline: "nearest" });
    element.focus({ preventScroll: true });
    return document.activeElement === element;
  }

  function focusRecoveryControl(selector) {
    scheduleFocus(function () {
      const target = selector
        ? refs.recoveryCard.querySelector(selector)
        : refs.recoveryCard;
      if (!focusVisible(target)) focusVisible(refs.recoveryCard);
    });
  }

  function focusRestoreItem(key) {
    scheduleFocus(function () {
      const inputs = refs.recoveryCard.querySelectorAll("[data-restore-item]");
      for (const input of inputs) {
        if (input.dataset.restoreItem === key && focusVisible(input)) return;
      }
      focusVisible(refs.recoveryCard);
    });
  }

  function focusDocumentCanvas() {
    scheduleFocus(function () {
      focusVisible(refs.documentCanvas);
    });
  }

  function focusPrivacyControl() {
    scheduleFocus(function () {
      const target = refs.privacyCard.querySelector(
        '[data-action="toggle-cross"]',
      );
      if (!focusVisible(target)) focusVisible(refs.privacyCard);
    });
  }

  function resetDemo() {
    const fresh = model.createInitialState();
    Object.keys(fresh).forEach(function (key) {
      state[key] = fresh[key];
    });
    setNotice(fresh.lastNotice);
    render();
    showToast("演示已重置");
    scheduleFocus(function () {
      focusVisible(refs.saveSnapshot);
    });
  }

  function restoreSnapshot() {
    if (!state.snapshot || state.mode !== "remote") return;
    const selectedCount = model.countSelected(state.restoreSelection);
    if (selectedCount === 0) {
      showToast("至少保留一项状态再恢复", "warning");
      focusRecoveryControl('[data-action="toggle-details"]');
      return;
    }
    try {
      state.currentWorkspace = model.applyRestore(
        state.snapshot,
        state.restoreSelection,
        state.currentWorkspace,
      );
    } catch (error) {
      state.recoveryError =
        error instanceof TypeError ? "invalid-snapshot" : "restore-failed";
      setNotice(
        "恢复未完成。当前 Web 端保持空白，原工作台没有被覆盖。",
        "warning",
      );
      render();
      focusRecoveryControl('[data-action="reset-demo"]');
      showToast("现场卡无法读取，请重新开始演示", "warning");
      return;
    }
    state.recoveryError = null;
    state.mode = "restored";
    state.restored = true;
    state.detailsOpen = false;
    const skipped = Object.keys(state.restoreSelection).filter(function (key) {
      return !state.restoreSelection[key];
    });
    const skippedText =
      (skipped.indexOf("expandedGroups") !== -1 ? "展开项保持关闭，" : "") +
      (skipped.indexOf("selectedItem") !== -1 ? "选中项保持不变，" : "") +
      (skipped.indexOf("draftExists") !== -1 ? "草稿提示未恢复，" : "");
    setNotice(
      "已恢复 " +
        selectedCount +
        " 项界面状态。" +
        skippedText +
        "原始现场卡未修改。",
      "success",
    );
    render();
    focusDocumentCanvas();
    showToast("现场已恢复，当前工作台已铺开");
  }

  function renderPrivacy() {
    const open = state.crossDeviceEnabled;
    refs.scopeBadge.textContent = open ? "跨端保存已开启" : "只在本机保存";
    refs.inspectorMode.textContent = open ? "可跨端" : "只在本机";
    refs.trustScope.textContent = open
      ? "跨端保存已开启 · 仅为离线演示"
      : "跨端保存已关闭 · 只在本机保留";
    refs.saveSnapshot.textContent = open
      ? state.saved
        ? "更新现场"
        : "保存现场"
      : "仅本机保存";
    refs.privacyCard.className = "privacy-card" + (open ? "" : " is-closed");
    refs.privacyCard.innerHTML =
      '<div class="privacy-card-header"><span class="privacy-label">保存范围</span><span class="privacy-state">' +
      (open ? "跨端保存已开启" : "只在本机保存") +
      "</span></div><p>" +
      (open
        ? "现场卡只含界面状态。关闭后，模拟跨端入口会从工作区隐藏。"
        : "跨端现场卡已关闭。当前快照仍可在本机查看，不会出现模拟跨端入口。") +
      '</p><button class="button" type="button" data-action="toggle-cross">' +
      (open ? "关闭跨端保存" : "重新开启跨端保存") +
      "</button>";
  }

  function render() {
    renderFlow();
    renderWorkspace();
    renderSnapshotCard();
    renderRecoveryCard();
    renderPrivacy();
  }

  function saveSnapshot() {
    state.snapshot = model.createSnapshot(state.currentWorkspace, formatTime());
    state.saved = true;
    state.restored = false;
    state.mode = "desktop";
    state.recoveryError = null;
    state.restoreSelection = model.getRestoreDefaults();
    setNotice(
      state.crossDeviceEnabled
        ? "现场已保存。下一步可以模拟切换设备。"
        : "现场已只保存在本机，跨端入口保持关闭。",
      "success",
    );
    render();
    showToast(
      state.crossDeviceEnabled
        ? "已保存 5 项界面状态"
        : "已保存到本机，不会生成跨端入口",
    );
  }

  function switchDevice() {
    if (!state.saved || !state.snapshot) {
      setNotice("还没有现场卡，先保存当前工作位置。", "warning");
      render();
      showToast("请先保存现场", "warning");
      return;
    }
    if (!state.crossDeviceEnabled) {
      setNotice("跨端现场卡已关闭，当前只在本机保存。", "warning");
      render();
      showToast("跨端入口已关闭", "warning");
      return;
    }
    state.mode = "remote";
    state.currentWorkspace = model.getRemoteWorkspace();
    state.restored = false;
    state.detailsOpen = false;
    state.recoveryError = null;
    state.restoreSelection = model.getRestoreDefaults();
    setNotice(
      "已切换到 Web 端。现场卡只列出界面状态，等你选择后再恢复。",
      "warning",
    );
    render();
    focusRecoveryControl();
    showToast("已切换到 Web 端，现场卡已出现");
  }

  function toggleCrossDevice() {
    state.crossDeviceEnabled = !state.crossDeviceEnabled;
    if (!state.crossDeviceEnabled) {
      const closed = model.closeCrossDevice(state);
      Object.keys(closed).forEach(function (key) {
        state[key] = closed[key];
      });
    }
    setNotice(
      state.crossDeviceEnabled
        ? "跨端现场卡已开启，保存后可模拟切换设备。"
        : "已关闭跨端现场卡。当前快照仍保留在本机，不再显示跨端恢复入口。",
      state.crossDeviceEnabled ? "" : "warning",
    );
    render();
    focusPrivacyControl();
    showToast(
      state.crossDeviceEnabled
        ? "已重新开启跨端保存"
        : "已关闭跨端保存，模拟入口已隐藏",
    );
  }

  function toggleGroup(groupName) {
    const groups = state.currentWorkspace.expandedGroups.slice();
    const index = groups.indexOf(groupName);
    if (index === -1) groups.push(groupName);
    else groups.splice(index, 1);
    state.currentWorkspace.expandedGroups = groups;
    state.restored = false;
    setNotice("已调整展开状态。保存现场后，这个界面位置会被记录。");
    render();
  }

  function restorePositionOnly() {
    state.restoreSelection = {
      activeDocument: true,
      scrollPosition: true,
      selectedItem: false,
      expandedGroups: false,
      draftExists: false,
    };
    state.detailsOpen = true;
    state.recoveryError = null;
    render();
    showToast("已选择只恢复文档位置");
  }

  function handleClick(event) {
    const actionTarget = event.target.closest("[data-action]");
    if (actionTarget) {
      const action = actionTarget.dataset.action;
      if (action === "reset-demo") {
        resetDemo();
        return;
      }
      if (action === "save") saveSnapshot();
      if (action === "switch") switchDevice();
      if (action === "restore") restoreSnapshot();
      if (action === "toggle-details") {
        state.detailsOpen = !state.detailsOpen;
        render();
        focusRecoveryControl('[data-action="toggle-details"]');
      }
      if (action === "restore-position-only") {
        restorePositionOnly();
        focusRecoveryControl('[data-action="restore-position-only"]');
      }
      if (action === "toggle-cross") toggleCrossDevice();
      if (action === "focus-recovery") focusRecoveryControl();
      return;
    }
    if (event.target.closest("#saveSnapshot")) saveSnapshot();
    if (event.target.closest("#resetDemo")) {
      resetDemo();
      return;
    }
    if (event.target.closest("#simulateSwitch")) switchDevice();
    if (event.target.closest("#outlineGroup .outline-group-head"))
      toggleGroup("本周");
    if (event.target.closest("#confirmGroup .outline-group-head"))
      toggleGroup("待确认");
  }

  document.addEventListener("click", handleClick);
  document.addEventListener("change", function (event) {
    const checkbox = event.target.closest("[data-restore-item]");
    if (!checkbox) return;
    const key = checkbox.dataset.restoreItem;
    state.restoreSelection[key] = checkbox.checked;
    renderRecoveryCard();
    focusRestoreItem(key);
  });

  render();
})();
