import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary,
  checkWave4WebNullHydrationAndEnumCrashBoundary,
} from "./wave4-openkitchen-privacy-web-crash-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");

function withSyntheticWorkspace(fileMap, runFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wave4-p0-g48-49-"));
  try {
    for (const [relPath, text] of Object.entries(fileMap)) {
      const target = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text, "utf8");
    }
    return runFn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const G48_FILES = {
  openKitchen:
    "apps/computer/local-daemon/internal/linger/localtools/open_kitchen.go",
  browserGo: "apps/computer/local-daemon/internal/linger/localtools/browser.go",
  controller: "apps/desktop/src/main/teach-task/controller.ts",
  privacy: "packages/service-kit/src/teach-task-privacy.ts",
  domHook: "apps/desktop/src/main/teach-task/browser-dom-hook.ts",
  viewport: "apps/web/src/features/open-kitchen/open-kitchen-viewport.tsx",
  modal: "apps/web/src/features/open-kitchen/open-kitchen-expanded-modal.tsx",
  shared: "apps/web/src/features/open-kitchen/open-kitchen-shared.tsx",
  store: "apps/web/src/features/open-kitchen/open-kitchen-store.ts",
};

const G49_FILES = {
  autoreviewConsole:
    "apps/web/src/features/autoreview/autoreview-console-section.tsx",
  graduatedBanner:
    "apps/web/src/features/rooms/cards/graduated-autonomy-banner.tsx",
  breakerBanner:
    "apps/web/src/features/autoreview/outbound-breaker-alert-banner.tsx",
  openKitchenStore: "apps/web/src/features/open-kitchen/open-kitchen-store.ts",
  openKitchenSessions:
    "apps/web/src/features/open-kitchen/open-kitchen-sessions-section.tsx",
  actionHomeCard: "apps/web/src/features/action-home/action-home-card.tsx",
  actionHomeModel: "apps/web/src/features/action-home/action-home-model.ts",
  actionHomeQueries: "apps/web/src/features/action-home/action-home-queries.ts",
  voiceCallStore:
    "apps/web/src/features/rooms/chat/voice-mode/voice-call-summary-store.ts",
  meetingRecapStore:
    "apps/web/src/features/voice-companion/meeting-companion-recap-store.ts",
};

function makeHardenedG48Fixtures() {
  return {
    [G48_FILES.openKitchen]: `package localtools
func (h *openKitchenHub) captureAndPublishFrame(ctx context.Context, sid, ep string) {
	h.mu.Lock()
	rec := h.sessions[sid]
	if rec == nil || !isActiveOpenKitchenState(rec.state) {
		h.mu.Unlock()
		return
	}
	rec.frameDataURL = frame.DataURL
	h.mu.Unlock()
}
func (h *openKitchenHub) watchLoop(doneCh chan struct{}) {
	for _, t := range targets {
		h.captureAndPublishFrame(h.watchCtx, t.id, t.endpoint)
	}
}
func (h *openKitchenHub) StartTakeover(ctx context.Context, sid string) (OpenKitchenSnapshot, error) {
	rec := h.findSessionLocked(sid)
	if !isActiveOpenKitchenState(rec.state) {
		return h.Snapshot(true, 0), errors.New("inactive")
	}
	if !rec.isolated {
		return h.Snapshot(true, 0), errors.New("non-isolated")
	}
	rec.state = OpenKitchenStateUserTakingOver
	return h.Snapshot(true, 0), nil
}
func (h *openKitchenHub) ResumeTakeover(ctx context.Context, sid string) (OpenKitchenSnapshot, error) {
	rec := h.findSessionLocked(sid)
	if rec.state != OpenKitchenStateUserTakingOver && rec.state != OpenKitchenStateNeedsTakeover {
		return h.Snapshot(true, 0), errors.New("not resumable")
	}
	rec.state = OpenKitchenStateResuming
	return h.Snapshot(true, 0), nil
}
func (h *openKitchenHub) teardownOperationAndBrowser(op *operation, aid string) {
	if op != nil {
		op.mu.Lock()
		if op.closed {
			op.mu.Unlock()
			return
		}
		sess := op.agentBrowserSession
		op.agentBrowserSession = nil
		op.mu.Unlock()
		if sess != nil && h.manager != nil {
			_ = h.manager.releaseAgentBrowser(sess, false)
		}
	}
}
`,
    [G48_FILES.browserGo]: `package localtools
func (op *operation) takeAgentBrowserSession() *agentBrowserSession {
	op.mu.Lock()
	defer op.mu.Unlock()
	s := op.agentBrowserSession
	op.agentBrowserSession = nil
	return s
}
func (op *operation) dropBrowserSession() error {
	if sess := op.takeAgentBrowserSession(); sess != nil {
		return op.manager.releaseAgentBrowser(sess, false)
	}
	return nil
}
`,
    [G48_FILES.controller]: `class TeachTaskController {
  async captureNativePoint(point: any) {
    const inspected = await this.#bridge.inspect(point);
    const candidateText = [inspected.selectedText, inspected.text].filter(Boolean).join(" ");
    const maskReason = classifyFieldMaskReason({ rawValue: candidateText });
    if (!maskReason && this.#options.captureRegionAnchor) {
      await this.#options.captureRegionAnchor(inspected.bounds);
    }
  }
  async #capturePreviewAnchor(contents: any) {
    if (this.#recorder.getSnapshot().status !== "recording") return undefined;
    return await contents.capturePage();
  }
  async #recordPreviewNavigation(contents: any, url: string, title?: string) {
    if (this.#recorder.getSnapshot().status !== "recording") return;
    const maskReason = classifyFieldMaskReason({ appName: "Isolated Browser", url, windowTitle: title, targetLabel: title || url });
    const anchor = maskReason ? undefined : await this.#capturePreviewAnchor(contents);
    this.#recorder.appendStep({ url, screenshotAnchor: anchor });
  }
  async #recordPreviewDomEvent(contents: any, event: any) {
    if (this.#recorder.getSnapshot().status !== "recording") return;
    const anchor = await this.#capturePreviewAnchor(contents);
    this.#recorder.appendStep({ screenshotAnchor: anchor });
  }
}
`,
    [G48_FILES.privacy]: `function stripControlNul(v: string): string {
  return v.replace(/\\u0000/gu, "");
}
export function containsTeachTaskSecretPattern(text: string): boolean {
  const normalized = stripControlNul(text);
  return SECRET_VALUE_PATTERNS.some((p) => p.test(normalized));
}
export function redactTeachTaskInlineSecrets(text: string): string {
  let next = stripControlNul(text);
  for (const p of SECRET_VALUE_PATTERNS) next = next.replace(p, "[REDACTED]");
  return next;
}
export function scrubTeachTaskUrlShared(rawUrl?: string): string | undefined {
  const parsed = new URL(rawUrl ?? "");
  parsed.pathname = redactTeachTaskInlineSecrets(parsed.pathname);
  if (parsed.hash) {
    const hashBody = parsed.hash.slice(1);
    const qIdx = hashBody.indexOf("?");
    if (qIdx >= 0) {
      const qp = new URLSearchParams(hashBody.slice(qIdx + 1));
      if (qp.has("code")) parsed.hash = "";
    }
  }
  return parsed.toString();
}
`,
    [G48_FILES.domHook]: `export function buildBrowserDomObserverScript(nonce: string): string {
  return \`(() => {
    const SECRET_VALUE_RE = /eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}/;
    function isSensitiveElement(el) {
      if (el.getAttribute("data-testid") && /password/i.test(el.getAttribute("data-testid"))) return true;
      const cs = window.getComputedStyle(el);
      if (cs && cs.webkitTextSecurity && cs.webkitTextSecurity !== "none") return true;
      return false;
    }
    function emitInputLike(el, kind) {
      let value;
      if (isSensitiveElement(el) || SECRET_VALUE_RE.test(el.value || "")) {
        value = "{{vault_or_user_input}}";
      } else {
        value = trimText(el.value, 160);
      }
      emit({ kind, value });
    }
    const onInput = (event) => {
      const target = (event.composedPath && event.composedPath()[0]) || event.target;
      emitInputLike(target, "input");
    };
  })();\`;
}
`,
    [G48_FILES.shared]: `const SAFE_FRAME_RE = /^data:image\\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i;
export function sanitizeFrameDataUrl(url?: string): string | undefined {
  return url && SAFE_FRAME_RE.test(url) ? url : undefined;
}
`,
    [G48_FILES.viewport]: `export function OpenKitchenViewport({ session }: any) {
  const safeFrame = sanitizeFrameDataUrl(session.frameDataUrl);
  return safeFrame ? <img alt="frame" src={safeFrame} /> : null;
}
`,
    [G48_FILES.modal]: `export function OpenKitchenExpandedModal({ session }: any) {
  const frameSrc = sanitizeFrameDataUrl(session.frameDataUrl);
  return frameSrc ? <img alt="modal" src={frameSrc} /> : null;
}
`,
    [G48_FILES.store]: `export function mergeIncomingSnapshot(prev: any, incoming: any) { return incoming; }`,
  };
}

function makeHardenedG49Fixtures() {
  return {
    [G49_FILES.autoreviewConsole]: `function boundaryLabel(boundary: string) {
  switch (boundary) {
    case "outbound_send":
      return m.boundaryOutboundSend;
    default:
      return m.boundaryUnknownFallback;
  }
}
export function AutoreviewConsoleSection() {
  const cb = overview?.config?.circuit_breaker;
  const rules = Array.isArray(overview?.personal_rules) ? overview.personal_rules : [];
  const bounds = Array.isArray(overview?.irreversible_boundaries) ? overview.irreversible_boundaries : [];
  const cats = Array.isArray(overview?.autonomy_categories) ? overview.autonomy_categories : [];
  return <div>{cb?.enabled}{rules.length}{bounds.length}{cats.length}</div>;
}
`,
    [G49_FILES.graduatedBanner]: `function boundaryLabel(boundary: string) {
  switch (boundary) {
    default:
    case "outbound_send":
      return m.boundaryOutboundSend;
  }
}
`,
    [G49_FILES.breakerBanner]: `export function OutboundBreakerAlertBanner({ alerts }: any) {
  const safeAlerts = Array.isArray(alerts) ? alerts : [];
  if (safeAlerts.length === 0) return null;
  return <ul>{safeAlerts.map((a: any) => <li key={a.target}>{a.target}</li>)}</ul>;
}
`,
    [G49_FILES.openKitchenStore]: `function normalizeSessions(raw: unknown) {
  return Array.isArray(raw) ? raw.filter(Boolean) : [];
}
function mergeIncomingSnapshot(prev: any, incoming: any) {
  const prevSessions = Array.isArray(prev?.sessions) ? prev.sessions : [];
  const nextSessions = normalizeSessions(incoming?.sessions);
  return { ...incoming, sessions: nextSessions, prevCount: prevSessions.length };
}
export function selectOpenKitchenSession(snapshot: any) {
  const sessions = Array.isArray(snapshot?.sessions) ? snapshot.sessions : [];
  return sessions.length > 0 ? sessions[0] : null;
}
`,
    [G49_FILES.openKitchenSessions]: `export function OpenKitchenSessionsSection() {
  const sites = Array.isArray(data?.sites)
    ? data.sites.filter((s: any) => Boolean(s && typeof s.domain === "string"))
    : [];
  return <ul>{sites.map((s: any) => <li key={s.domain}>{s.domain}</li>)}</ul>;
}
`,
    [G49_FILES.actionHomeCard]: `function sourceIcon(source: string) {
  switch (source) {
    case "needs_you":
      return AlertCircleIcon;
    default:
      return Clock01Icon;
  }
}
`,
    [G49_FILES.actionHomeModel]: `export function localizeActionHomeMuteLabel(rule: any, t: any) {
  const cleanLabel = typeof rule.label === "string" ? rule.label.trim() : "";
  return cleanLabel || t(m.fallback);
}
export function mergeActionHomeMuteRules(serverRules: any[], localRules: any[]) {
  return [...serverRules, ...localRules].sort((a, b) =>
    String(b.muted_at ?? "").localeCompare(String(a.muted_at ?? "")),
  );
}
`,
    [G49_FILES.actionHomeQueries]: `export function actionHomeMutesQueryOptions(client: any, tenantId: string) {
  return {
    queryFn: async () => {
      const raw = await client.get(tenantId);
      return Array.isArray(raw?.items)
        ? raw.items.filter((r: any) => Boolean(r && typeof r.rule_key === "string"))
        : [];
    },
  };
}
`,
    [G49_FILES.voiceCallStore]: `function readFromStorage() {
  const parsed = JSON.parse(localStorage.getItem("k") || "[]");
  return parsed.filter(
    (item: any) =>
      Array.isArray(item.transcript) && Array.isArray(item.actionItems),
  );
}
`,
    [G49_FILES.meetingRecapStore]: `function asSafeList(v: unknown) {
  return Array.isArray(v) ? v : [];
}
function readFromStorage() {
  const parsed = JSON.parse(localStorage.getItem("m") || "[]");
  return parsed.map((entry: any) => ({
    ...entry,
    participants: asSafeList(entry.participants),
    actionItems: asSafeList(entry.actionItems),
    transcript: asSafeList(entry.transcript),
  }));
}
`,
  };
}

describe("Guard 48: openkitchen-concurrency-and-teachtask-privacy-boundary", () => {
  test("passes on live repository with zero premature ratchet-down candidates", () => {
    const res =
      checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.ratchetDownCandidates.length, 0);
  });

  test("hardened synthetic fixtures pass at zero debt and emit ratchet-down candidates", () => {
    const emptyBase = {
      openkitchen_concurrency_and_teachtask_privacy_legacy_gaps: [],
    };
    const trackedBase = {
      openkitchen_concurrency_and_teachtask_privacy_legacy_gaps: [
        "openkitchen-daemon:takeover-and-frame-state-machine",
        "openkitchen-daemon:teardown-lock-and-cancellable-watcher",
      ],
    };
    withSyntheticWorkspace(makeHardenedG48Fixtures(), (dir) => {
      const zeroRes = checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
        dir,
        emptyBase,
      );
      assert.equal(zeroRes.ok, true, zeroRes.violations.join("\n"));
      assert.deepEqual(zeroRes.measured.observedGaps, []);

      const downRes = checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
        dir,
        trackedBase,
      );
      assert.equal(downRes.ok, true);
      assert.equal(downRes.ratchetDownCandidates.length, 2);
    });
  });

  test("catches #1515 sibling-block op.mu.Lock spoof, dropBrowserSession race, and bare context.Background", () => {
    const emptyBase = {
      openkitchen_concurrency_and_teachtask_privacy_legacy_gaps: [],
    };

    // Sibling-block lock spoof: lock acquired inside closed `if false { op.mu.Lock() }` must NOT protect later access.
    const siblingSpoof = makeHardenedG48Fixtures();
    siblingSpoof[G48_FILES.openKitchen] = siblingSpoof[
      G48_FILES.openKitchen
    ].replace(
      "op.mu.Lock()\n\t\tif op.closed {\n\t\t\top.mu.Unlock()\n\t\t\treturn\n\t\t}",
      "if false {\n\t\t\top.mu.Lock()\n\t\t}",
    );
    withSyntheticWorkspace(siblingSpoof, (dir) => {
      const res = checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
        dir,
        emptyBase,
      );
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-daemon:teardown-lock-and-cancellable-watcher",
        ),
      );
    });

    // Bare context.Background() in watchLoop
    const bgWatch = makeHardenedG48Fixtures();
    bgWatch[G48_FILES.openKitchen] = bgWatch[G48_FILES.openKitchen].replace(
      "h.captureAndPublishFrame(h.watchCtx, t.id, t.endpoint)",
      "h.captureAndPublishFrame(context.Background(), t.id, t.endpoint)",
    );
    withSyntheticWorkspace(bgWatch, (dir) => {
      const res = checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
        dir,
        emptyBase,
      );
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-daemon:teardown-lock-and-cancellable-watcher",
        ),
      );
    });
  });

  test("catches #1515 De Morgan impossible && state check and weakened StartTakeover isolated check", () => {
    const emptyBase = {
      openkitchen_concurrency_and_teachtask_privacy_legacy_gaps: [],
    };
    const deMorgan = makeHardenedG48Fixtures();
    deMorgan[G48_FILES.openKitchen] = deMorgan[G48_FILES.openKitchen].replace(
      "rec.state != OpenKitchenStateUserTakingOver && rec.state != OpenKitchenStateNeedsTakeover",
      "rec.state == OpenKitchenStateStopped && rec.state == OpenKitchenStateAirgapBlocked",
    );
    withSyntheticWorkspace(deMorgan, (dir) => {
      const res = checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
        dir,
        emptyBase,
      );
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-daemon:takeover-and-frame-state-machine",
        ),
      );
    });

    const weakIsolated = makeHardenedG48Fixtures();
    weakIsolated[G48_FILES.openKitchen] = weakIsolated[
      G48_FILES.openKitchen
    ].replace("if !rec.isolated {", "if !rec.isolated && rec.stoppedByUser {");
    withSyntheticWorkspace(weakIsolated, (dir) => {
      const res = checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
        dir,
        emptyBase,
      );
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-daemon:takeover-and-frame-state-machine",
        ),
      );
    });
  });

  test("catches #1519 unused selectedText spoof, #1518 discarded NUL replace, and #1516 aliased raw frameDataUrl", () => {
    const emptyBase = {
      openkitchen_concurrency_and_teachtask_privacy_legacy_gaps: [],
    };
    const mutated = makeHardenedG48Fixtures();
    // Dead unused selectedText variable (not fed into classifyFieldMaskReason)
    mutated[G48_FILES.controller] = mutated[G48_FILES.controller].replace(
      'const candidateText = [inspected.selectedText, inspected.text].filter(Boolean).join(" ");\n    const maskReason = classifyFieldMaskReason({ rawValue: candidateText });',
      "const ignoredSel = inspected.selectedText;\n    const maskReason = classifyFieldMaskReason({ rawValue: inspected.text });",
    );
    // Discarded return value on NUL replace
    mutated[G48_FILES.privacy] = mutated[G48_FILES.privacy].replace(
      'return v.replace(/\\u0000/gu, "");',
      'v.replace(/\\u0000/gu, "");\n  return v;',
    );
    // Missing composedPath in DOM hook
    mutated[G48_FILES.domHook] = mutated[G48_FILES.domHook].replace(
      "(event.composedPath && event.composedPath()[0]) || event.target",
      "event.target",
    );
    // Renamed alias bypassing sanitizeFrameDataUrl in viewport
    mutated[G48_FILES.viewport] =
      `export function OpenKitchenViewport({ session }: any) {
  const unvalidated = session.frameDataUrl;
  return unvalidated ? <img alt="frame" src={unvalidated} /> : null;
}`;

    withSyntheticWorkspace(mutated, (dir) => {
      const res = checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
        dir,
        emptyBase,
      );
      assert.equal(res.ok, false);
      assert.deepEqual(res.measured.observedGaps, [
        "openkitchen-web:frame-data-url-scheme-validation",
        "teachtask-desktop:dom-hook-shadow-dom-and-pretrim-redaction",
        "teachtask-desktop:recording-status-and-selectedtext-capture-guard",
        "teachtask-privacy:url-hash-query-and-nul-secret-scrub",
      ]);
    });
  });
});

test("G48: a locked receiver alias, live cancellation and a sanitized src alias pass", () => {
  const files = makeHardenedG48Fixtures();
  files[G48_FILES.openKitchen] = files[G48_FILES.openKitchen]
    .replace(
      "sess := op.agentBrowserSession",
      "o := op; sess := o.agentBrowserSession",
    )
    .replace(
      "h.captureAndPublishFrame(h.watchCtx,",
      "ctx, cancel := context.WithCancel(context.Background()); defer cancel(); h.captureAndPublishFrame(ctx,",
    );
  files[G48_FILES.viewport] = files[G48_FILES.viewport]
    .replace("return safeFrame", "const src = safeFrame; return safeFrame")
    .replace("src={safeFrame}", "src={src}");
  withSyntheticWorkspace(files, (dir) => {
    assert.deepEqual(
      checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(dir).measured
        .observedGaps,
      [],
    );
  });
});

test("G49: non-null filters and checked label aliases pass", () => {
  for (const predicate of [
    "Boolean",
    "isValidSite",
    "(site) => site != null",
    "(site) => site !== null && typeof site === 'object'",
  ]) {
    const files = makeHardenedG49Fixtures();
    files[G49_FILES.openKitchenSessions] =
      `function isValidSite(site: unknown) { return site !== null && typeof site === "object"; }\n` +
      files[G49_FILES.openKitchenSessions].replace(
        /data\.sites\.filter\([^\n]+/,
        `data.sites.filter(${predicate})`,
      );
    files[G49_FILES.actionHomeModel] = files[G49_FILES.actionHomeModel]
      .replaceAll("rule.label", "lbl")
      .replace("const cleanLabel", "const lbl = rule.label; const cleanLabel");
    withSyntheticWorkspace(files, (dir) => {
      assert.deepEqual(
        checkWave4WebNullHydrationAndEnumCrashBoundary(dir).measured
          .observedGaps,
        [],
        predicate,
      );
    });
  }
});

test("G49-M5: each live storage mapper must return the normalized actionItems", () => {
  for (const file of [G49_FILES.voiceCallStore, G49_FILES.meetingRecapStore]) {
    const files = makeHardenedG49Fixtures();
    const source = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
    files[file] = source.replace(
      /\n {4}actionItems,/,
      "\n    actionItems: raw.actionItems,",
    );
    assert.notEqual(files[file], source, "production fixture drift");
    withSyntheticWorkspace(files, (dir) => {
      const res = checkWave4WebNullHydrationAndEnumCrashBoundary(dir);
      assert.equal(res.ok, false);
      assert.deepEqual(res.measured.observedGaps, [
        "voice-recap-web:localstorage-array-field-hydration-guard",
      ]);
    });
  }
});

describe("Round 38 #1590 — isolated zero-debt regressions", () => {
  function mutation(id, gap, file, from, replacements) {
    const is48 = id.startsWith("G48");
    const check = is48
      ? checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary
      : checkWave4WebNullHydrationAndEnumCrashBoundary;
    test(id, () => {
      for (const replacement of replacements) {
        const files = is48
          ? makeHardenedG48Fixtures()
          : makeHardenedG49Fixtures();
        const changed = files[file].replace(from, replacement);
        assert.notEqual(changed, files[file], "fixture drift");
        files[file] = changed;
        withSyntheticWorkspace(files, (dir) => {
          const res = check(dir);
          assert.deepEqual(res.measured.observedGaps, [gap], replacement);
          assert.equal(res.ok, false);
          assert.equal(res.violations.length, 1);
          assert.deepEqual(res.ratchetDownCandidates, []);
        });
      }
    });
  }

  const watcher = "openkitchen-daemon:teardown-lock-and-cancellable-watcher";
  mutation(
    "G48-M1",
    watcher,
    G48_FILES.browserGo,
    "if sess := op.takeAgentBrowserSession()",
    [
      "_ = op.takeAgentBrowserSession(); o := op; o.agentBrowserSession = nil; $&",
      "o := op; other := o; _ = other.agentBrowserSession; $&",
    ],
  );
  mutation(
    "G48-M1 watcher argument",
    watcher,
    G48_FILES.openKitchen,
    "h.captureAndPublishFrame(h.watchCtx,",
    [
      "bg := context.Background(); _, deadCancel := context.WithCancel(bg); deadCancel(); h.captureAndPublishFrame(bg,",
      "bg := context.Background(); ctx, cancel := context.WithCancel(bg); defer cancel(); _ = ctx; h.captureAndPublishFrame(bg,",
    ],
  );
  const states = "openkitchen-daemon:takeover-and-frame-state-machine";
  for (const [name, condition] of [
    [
      "resume",
      "rec.state != OpenKitchenStateUserTakingOver && rec.state != OpenKitchenStateNeedsTakeover",
    ],
    ["takeover", "!rec.isolated"],
    ["publish", "rec == nil || !isActiveOpenKitchenState(rec.state)"],
  ]) {
    mutation(
      "G48-M2 " + name,
      states,
      G48_FILES.openKitchen,
      new RegExp("if " + condition.replace(/[|()]/g, "\\$&") + " \\{[^}]*\\}"),
      ["if false { $& }", "if 1 == 2 { $& }"],
    );
  }

  const capture =
    "teachtask-desktop:recording-status-and-selectedtext-capture-guard";
  mutation(
    "G48-M3 paused",
    capture,
    G48_FILES.controller,
    /if \([^\n]+status !== "recording"\) return[^;]*;/g,
    ["if (false) { $& }", "if (1 === 2) { $& }"],
  );
  mutation(
    "G48-M3 selected text",
    capture,
    G48_FILES.controller,
    "const maskReason = classifyFieldMaskReason({ rawValue: candidateText });",
    [
      "void classifyFieldMaskReason({ rawValue: candidateText }); const maskReason = false;",
      "classifyFieldMaskReason({ rawValue: candidateText }); const maskReason = false;",
      "const ignored = classifyFieldMaskReason({ rawValue: candidateText }); const maskReason = false;",
    ],
  );
  mutation(
    "G48-M3 navigation",
    capture,
    G48_FILES.controller,
    /const maskReason = classifyFieldMaskReason\(\{ appName:[^;]+;/,
    [
      "void shouldSuppressPreviewScreenshot(url); const maskReason = false;",
      "void classifyFieldMaskReason({ url, title }); const maskReason = false;",
    ],
  );

  const privacy = "teachtask-privacy:url-hash-query-and-nul-secret-scrub";
  mutation(
    "G48-M4 hash",
    privacy,
    G48_FILES.privacy,
    'const qIdx = hashBody.indexOf("?");',
    [
      'void hashBody.indexOf("?"); const qIdx = -1;',
      'const ignored = hashBody.indexOf("?"); const qIdx = -1;',
    ],
  );
  mutation(
    "G48-M4 pathname",
    privacy,
    G48_FILES.privacy,
    "parsed.pathname = redactTeachTaskInlineSecrets(parsed.pathname);",
    [
      "if (false) { $& }",
      "void redactTeachTaskInlineSecrets(parsed.pathname);",
    ],
  );
  mutation(
    "G48-M4 NUL",
    privacy,
    G48_FILES.privacy,
    'return v.replace(/\\u0000/gu, "");',
    [
      'void v.replace(/\\0/gu, ""); return v;',
      'const unused = v.replace(/\\0/gu, ""); return v;',
      "if (0) { $& } return v;",
    ],
  );

  const dom = "teachtask-desktop:dom-hook-shadow-dom-and-pretrim-redaction";
  mutation(
    "G48-M5 shadow",
    dom,
    G48_FILES.domHook,
    "const target = (event.composedPath && event.composedPath()[0]) || event.target;",
    [
      "if (false && event.composedPath()) { return; } const target = event.target;",
      "void event.composedPath(); const target = event.target;",
    ],
  );
  mutation(
    "G48-M5 CSS",
    dom,
    G48_FILES.domHook,
    /const cs = [^;]+;\s*if \(cs [^;]+;/,
    ["if (false && hasCssTextSecurity(el)) { $& }"],
  );
  mutation(
    "G48-M5 test id",
    dom,
    G48_FILES.domHook,
    /if \(el\.getAttribute[^;]+;/,
    ['void el.getAttribute("data-testid");'],
  );
  mutation(
    "G48-M5 secret",
    dom,
    G48_FILES.domHook,
    /if \(isSensitiveElement\(el\) \|\| SECRET_VALUE_RE.test[^{}]+/,
    [
      'void containsSecret(""); if (isSensitiveElement(el)) ',
      "void containsSecret(el.value); if (isSensitiveElement(el)) ",
    ],
  );
  mutation(
    "G48-M6",
    "openkitchen-web:frame-data-url-scheme-validation",
    G48_FILES.viewport,
    "const safeFrame = sanitizeFrameDataUrl(session.frameDataUrl);",
    [
      "void sanitizeFrameDataUrl(session.frameDataUrl); const rawSrc = session.frameDataUrl; const safeFrame = rawSrc;",
      "const unused = sanitizeFrameDataUrl(session.frameDataUrl); const safeFrame = session.frameDataUrl;",
      "$& const another = <img src={session.frameDataUrl} />;",
    ],
  );

  mutation(
    "G49-M1",
    "autoreview-web:boundary-enum-default-fallback",
    G49_FILES.autoreviewConsole,
    "return m.boundaryUnknownFallback;",
    [
      "{ const u = undefined; return u as unknown as Message; }",
      "{ const u = null; const alias = u; return alias; }",
    ],
  );
  const overview = "autoreview-web:overview-null-slice-and-config-guards";
  mutation(
    "G49-M2 config",
    overview,
    G49_FILES.autoreviewConsole,
    "const cb = overview?.config?.circuit_breaker;",
    [
      "const ov = overview; const cb = ov.config.circuit_breaker;",
      "const ov = overview; const rules2 = ov.personal_rules.map(render); $&",
    ],
  );
  mutation(
    "G49-M2 alerts",
    overview,
    G49_FILES.breakerBanner,
    "const safeAlerts = Array.isArray(alerts) ? alerts : [];",
    ["const list = alerts; list.map(render); $&"],
  );
  const sites = "openkitchen-web:null-sessions-and-sites-normalization";
  mutation(
    "G49-M3 sessions",
    sites,
    G49_FILES.openKitchenStore,
    "const nextSessions = normalizeSessions(incoming?.sessions);",
    ["const inc = incoming; const nextSessions = inc.sessions.map(copy);"],
  );
  mutation(
    "G49-M3 sites",
    sites,
    G49_FILES.openKitchenSessions,
    /data\.sites\.filter\([^\n]+/,
    [
      "data.sites.filter(() => true)",
      "data.sites.filter((entry) => entry !== null || true)",
    ],
  );
  const mutes = "actionhome-web:source-icon-fallback-and-null-mute-guards";
  mutation(
    "G49-M4 icon",
    mutes,
    G49_FILES.actionHomeCard,
    "return Clock01Icon;",
    ["{ const u = undefined; return u; }"],
  );
  mutation(
    "G49-M4 label",
    mutes,
    G49_FILES.actionHomeModel,
    /const cleanLabel = [^;]+;/,
    ["const lbl = rule.label; const cleanLabel = lbl.trim();"],
  );
  mutation(
    "G49-M4 muted_at",
    mutes,
    G49_FILES.actionHomeModel,
    'String(b.muted_at ?? "")',
    ["b.muted_at"],
  );
  mutation(
    "G49-M4 items",
    mutes,
    G49_FILES.actionHomeQueries,
    /raw\.items\.filter\([^\n]+/,
    ["raw.items.filter(() => true)"],
  );
  const hydration = "voice-recap-web:localstorage-array-field-hydration-guard";
  mutation(
    "G49-M5",
    hydration,
    G49_FILES.voiceCallStore,
    /return parsed\.filter\([\s\S]*?\n {2}\);/,
    [
      "return parsed.map((entry) => { void Array.isArray(entry.transcript); void Array.isArray(entry.actionItems); return entry; });",
      "const ignored = parsed.filter((entry) => Array.isArray(entry.actionItems) && Array.isArray(entry.transcript)); return parsed;",
    ],
  );
  mutation(
    "G49-M5 returned fields",
    hydration,
    G49_FILES.meetingRecapStore,
    "actionItems: asSafeList(entry.actionItems),",
    [
      "actionItems: entry.actionItems, ignored: asSafeList(entry.actionItems),",
      "actionItems: (void Array.isArray(entry.actionItems), entry.actionItems),",
    ],
  );
});

describe("Guard 49: wave4-web-null-hydration-and-forward-enum-crash-boundary", () => {
  test("passes on live repository with zero premature ratchet-down candidates", () => {
    const res = checkWave4WebNullHydrationAndEnumCrashBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.ratchetDownCandidates.length, 0);
  });

  test("hardened synthetic fixtures pass at zero debt and emit ratchet-down candidates", () => {
    const emptyBase = { wave4_web_null_and_enum_crash_legacy_gaps: [] };
    const trackedBase = {
      wave4_web_null_and_enum_crash_legacy_gaps: [
        "actionhome-web:source-icon-fallback-and-null-mute-guards",
        "voice-recap-web:localstorage-array-field-hydration-guard",
      ],
    };
    withSyntheticWorkspace(makeHardenedG49Fixtures(), (dir) => {
      const zeroRes = checkWave4WebNullHydrationAndEnumCrashBoundary(
        dir,
        emptyBase,
      );
      assert.equal(zeroRes.ok, true, zeroRes.violations.join("\n"));
      assert.deepEqual(zeroRes.measured.observedGaps, []);

      const downRes = checkWave4WebNullHydrationAndEnumCrashBoundary(
        dir,
        trackedBase,
      );
      assert.equal(downRes.ok, true);
      assert.equal(downRes.ratchetDownCandidates.length, 2);
    });
  });

  test("catches #1513 default:return undefined, default-param alerts=[], #1516 [null] sites, #1520 & #1521 regressions", () => {
    const emptyBase = { wave4_web_null_and_enum_crash_legacy_gaps: [] };
    const broken = makeHardenedG49Fixtures();
    // #1513a: default returning undefined still crashes t(undefined)
    broken[G49_FILES.autoreviewConsole] = broken[
      G49_FILES.autoreviewConsole
    ].replace("return m.boundaryUnknownFallback;", "return undefined;");
    // #1513b: default parameter `alerts = []` does NOT guard `null` + dead Array.isArray
    broken[G49_FILES.breakerBanner] =
      `export function OutboundBreakerAlertBanner({ alerts = [] }: any) {
  const _checked = Array.isArray(alerts);
  if (alerts.length === 0) return null;
  return <ul>{alerts.map((a: any) => <li key={a.target}>{a.target}</li>)}</ul>;
}`;
    // #1516: bare `data?.sites ?? []` with unrelated `.filter()`
    broken[G49_FILES.openKitchenSessions] =
      `export function OpenKitchenSessionsSection() {
  const unrelated = [1, 2].filter(Boolean);
  const sites = data?.sites ?? [];
  return <ul>{unrelated.length}{sites.map((s: any) => <li key={s.domain}>{s.domain}</li>)}</ul>;
}`;
    // #1520: bare `b.muted_at.localeCompare`
    broken[G49_FILES.actionHomeModel] = broken[
      G49_FILES.actionHomeModel
    ].replace(
      'String(b.muted_at ?? "").localeCompare(String(a.muted_at ?? ""))',
      "b.muted_at.localeCompare(a.muted_at)",
    );
    // #1521: inverted `!Array.isArray(item.actionItems)`
    broken[G49_FILES.voiceCallStore] = broken[G49_FILES.voiceCallStore].replace(
      "Array.isArray(item.actionItems)",
      "!Array.isArray(item.actionItems)",
    );

    withSyntheticWorkspace(broken, (dir) => {
      const res = checkWave4WebNullHydrationAndEnumCrashBoundary(
        dir,
        emptyBase,
      );
      assert.equal(res.ok, false);
      assert.deepEqual(res.measured.observedGaps, [
        "actionhome-web:source-icon-fallback-and-null-mute-guards",
        "autoreview-web:boundary-enum-default-fallback",
        "autoreview-web:overview-null-slice-and-config-guards",
        "openkitchen-web:null-sessions-and-sites-normalization",
        "voice-recap-web:localstorage-array-field-hydration-guard",
      ]);
    });
  });

  test("Round 39 (#1590): catches noop frameDataUrl validator, (*op) deref, React destructuring, tail-spread overwrite, local isAny, tautology filter, and 1+1==3", () => {
    const emptyBase = {
      openkitchen_concurrency_and_teachtask_privacy_legacy_gaps: [],
      wave4_web_null_and_enum_crash_legacy_gaps: [],
    };

    // R39-G48-M6-validator-noop & (*op).agentBrowserSession unlocked deref
    const brokenG48 = makeHardenedG48Fixtures();
    brokenG48[G48_FILES.shared] =
      `const SAFE_FRAME_RE = /^data:image\\/(?:png|jpeg|webp);base64,/i;
export function sanitizeFrameDataUrl(url?: string): string | undefined {
  if (typeof url !== "string") return undefined;
  const trimmed = url.trim();
  SAFE_FRAME_RE.test(trimmed);
  return trimmed;
}
`;
    brokenG48[G48_FILES.openKitchen] = brokenG48[G48_FILES.openKitchen]
      .replace("op.mu.Lock()", "if 1 + 1 == 3 { op.mu.Lock() }")
      .replace("op.agentBrowserSession", "(*op).agentBrowserSession");
    withSyntheticWorkspace(brokenG48, (dir) => {
      const res = checkOpenKitchenConcurrencyAndTeachTaskPrivacyBoundary(
        dir,
        emptyBase,
      );
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-web:frame-data-url-scheme-validation",
        ),
      );
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-daemon:teardown-lock-and-cancellable-watcher",
        ),
      );
    });

    // R39-G49-M2/M3/M4 destructuring + R39-G49-M5 tail-spread overwrite
    const brokenG49 = makeHardenedG49Fixtures();
    const origConsole = brokenG49[G49_FILES.autoreviewConsole];
    brokenG49[G49_FILES.autoreviewConsole] = origConsole.replace(
      "overview?.config?.circuit_breaker",
      "(() => { const { config } = overview; return config.circuit_breaker; })()",
    );
    assert.notEqual(brokenG49[G49_FILES.autoreviewConsole], origConsole);
    const origOkStore = brokenG49[G49_FILES.openKitchenStore];
    brokenG49[G49_FILES.openKitchenStore] = origOkStore.replace(
      "const nextSessions = normalizeSessions(incoming?.sessions);",
      "const { sessions } = incoming; const nextSessions = sessions.map((s: any) => s);",
    );
    assert.notEqual(brokenG49[G49_FILES.openKitchenStore], origOkStore);
    const origActionModel = brokenG49[G49_FILES.actionHomeModel];
    brokenG49[G49_FILES.actionHomeModel] = origActionModel.replace(
      'typeof rule.label === "string" ? rule.label.trim() : ""',
      "(() => { const { label } = rule; return label.trim(); })()",
    );
    assert.notEqual(brokenG49[G49_FILES.actionHomeModel], origActionModel);
    brokenG49[G49_FILES.voiceCallStore] = `export function readFromStorage() {
  return parsed.map((e) => ({
    transcript: Array.isArray(e.transcript) ? e.transcript : [],
    actionItems: Array.isArray(e.actionItems) ? e.actionItems : [],
    ...e,
  }));
}
`;
    withSyntheticWorkspace(brokenG49, (dir) => {
      const res = checkWave4WebNullHydrationAndEnumCrashBoundary(
        dir,
        emptyBase,
      );
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "autoreview-web:overview-null-slice-and-config-guards",
        ),
      );
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-web:null-sessions-and-sites-normalization",
        ),
      );
      assert.ok(
        res.measured.observedGaps.includes(
          "actionhome-web:source-icon-fallback-and-null-mute-guards",
        ),
      );
      assert.ok(
        res.measured.observedGaps.includes(
          "voice-recap-web:localstorage-array-field-hydration-guard",
        ),
      );
    });

    // R39-G49-M3/M4: `const isAny = () => true; .filter(isAny)` and tautology `.filter((s) => s !== null || s === null)`
    for (const badFilter of [
      "isAny",
      "(s) => s !== null || s === null",
      "(s) => Boolean(s) || 1 + 1 === 2",
    ]) {
      const files = makeHardenedG49Fixtures();
      files[G49_FILES.openKitchenSessions] =
        `const isAny = () => true;\n` +
        files[G49_FILES.openKitchenSessions].replace(
          /data\.sites\.filter\([^\n]+/,
          `data.sites.filter(${badFilter})`,
        );
      withSyntheticWorkspace(files, (dir) => {
        const res = checkWave4WebNullHydrationAndEnumCrashBoundary(
          dir,
          emptyBase,
        );
        assert.equal(res.ok, false, badFilter);
        assert.ok(
          res.measured.observedGaps.includes(
            "openkitchen-web:null-sessions-and-sites-normalization",
          ),
          badFilter,
        );
      });
    }
  });
});
