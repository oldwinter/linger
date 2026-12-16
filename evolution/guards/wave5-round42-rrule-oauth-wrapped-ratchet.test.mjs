import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { stripDeadFalseBranches } from "./wave4-static-analysis-helpers.mjs";
import { checkRound42RRuleOAuthWrappedRatchet as checkGuard58 } from "./wave5-round42-rrule-oauth-wrapped-ratchet.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(
    path.join(REPO_ROOT, "evolution/guards/ratchet-baselines.json"),
    "utf8",
  ),
);

const G58_FILES = {
  rruleAdvance: "apps/teamhub/internal/reminder/rrule_advance.go",
  agentRoutines: "apps/teamhub/internal/app/contract_server_agent_routines.go",
  eventUpgrade: "apps/teamhub/internal/reminder/event_upgrade.go",
  oauthProvision: "apps/teamhub/internal/webhook/oauth_provision.go",
  wrappedModel: "apps/web/src/features/wrapped-lingerx/wrapped-model.ts",
  wrappedQueries: "apps/web/src/features/wrapped-lingerx/wrapped-queries.ts",
  wrappedPage: "apps/web/src/features/wrapped-lingerx/wrapped-page.tsx",
};

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "g58-r42-test-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeCleanG58Fixture(overrides = {}) {
  return {
    [G58_FILES.rruleAdvance]: `package reminder
func (r RRuleSchedule) violatesMinIntervalExactCountHourly(
  dtstartUTC time.Time,
  loc *time.Location,
) bool {
  if len(r.ByHour) == 0 && len(r.ByDay) == 0 && len(r.ByMonthDay) == 0 {
    step := time.Duration(r.Interval) * time.Hour
    hourUTC := baseHour
    for i := 0; i < 100; i++ {
      next := hourUTC.Add(step)
      if next.Before(hourUTC) {
        return false
      }
      hourUTC = next
    }
  }
  return false
}
`,
    [G58_FILES.agentRoutines]: `package app
func (a *App) agentRoutineModelForAuth(
  authority agentauth.Authorization,
  value reminder.Reminder,
) teamhubagentapi.AgentRoutine {
  if authority.ExternalAttribution.ExternalNonOwner {
    value.Cadence.EventRules = nil
    value.EventUpgradeSuggestion = nil
    value.ResultsToTarget = nil
    value.PrecheckCommand = nil
    value.Cadence.WaitEventKey = ""
    return agentRoutineModelWithWebhookEncoder(value, nil)
  }
  return agentRoutineModelWithWebhookEncoder(value, nil)
}
`,
    [G58_FILES.eventUpgrade]: `package reminder
func (s *Service) ReportSourceFailure(ctx context.Context, authority agentauth.Authorization, routineID string) (RoutineRun, error) {
  if authority.ExternalNonOwner {
    return RoutineRun{}, ErrForbidden
  }
  if authErr := authorizeProtectedRoutineUpdateTx(ctx, queries, authority, record); authErr != nil {
    return RoutineRun{}, authErr
  }
  key, replay, err := claimIdempotency(
    ctx, tx, authority.ActorID, routineID, invocationID, requestHash,
  )
  _, _, _ = key, replay, err
  return RoutineRun{}, nil
}
`,
    [G58_FILES.oauthProvision]: `package webhook
func (s *Service) ProvisionOAuthWebhook(ctx context.Context, req ProvisionRequest) ProvisionSummary {
  if len(connections) == 0 {
    return makeSummary(ProvisionStatusManualRequired, "none")
  }
  if len(connections) > 1 {
    return makeSummary(ProvisionStatusManualRequired, "ambiguous")
  }
  conn := connections[0]
  _ = conn
  return ProvisionSummary{}
}

func validatePublicWebhookOrigin(
  raw string,
  allowLoopbackForTest bool,
) (string, error) {
  addr, err := netip.ParseAddr(host)
  if err == nil {
    addr = addr.Unmap()
    if cgnatPrefix.Contains(addr) || zeroNetPrefix.Contains(addr) {
      return "", errors.New("non-public IP")
    }
  }
  _ = "100.64.0.0/10"
  _ = "0.0.0.0/8"
  return raw, nil
}
`,
    [G58_FILES.wrappedModel]: `export function normalizeWrappedSummary(raw: any) {
  const isRec = (x: unknown): x is Record<string, unknown> =>
    Boolean(x) && typeof x === "object" && !Array.isArray(x);
  return {
    topActions: Array.isArray(raw?.rhythm?.topActions)
      ? raw.rhythm.topActions.filter(isRec).map((a: any) => String(a.id))
      : [],
    topAgents: Array.isArray(raw?.crew?.topAgents)
      ? raw.crew.topAgents.filter(isRec).map((a: any) => String(a.id))
      : [],
    topModels: Array.isArray(raw?.localAutonomy?.topModels)
      ? raw.localAutonomy.topModels.filter(isRec).map((m: any) => String(m.name))
      : [],
    topAutomations: Array.isArray(raw?.localAutonomy?.topAutomations)
      ? raw.localAutonomy.topAutomations.filter(isRec).map((a: any) => String(a.id))
      : [],
    channelsUsed: Array.isArray(raw?.localAutonomy?.channelsUsed)
      ? raw.localAutonomy.channelsUsed.filter(isRec).map((c: any) => String(c.id))
      : [],
  };
}
`,
    [G58_FILES.wrappedQueries]: `export function useWrappedLocalTelemetryQuery(tenantId: string, enabled = true) {
  return useQuery({
    queryKey: ["wrapped-lingerx", "local-telemetry", tenantId],
    refetchInterval: (query: any) => {
      if (!enabled) return false;
      const status = readErrorStatus(query.state.error);
      if (status === 429 || status === 401 || status === 403) return false;
      return LIVE_TELEMETRY_REFETCH_INTERVAL_MS;
    },
  });
}
`,
    [G58_FILES.wrappedPage]: `export function WrappedPage() {
  const wallpaperInFlightRef = useRef(false);
  const copyInFlightRef = useRef(false);
  const handleSetDesktopWallpaper = useCallback(async () => {
    if (!isReady || wallpaperInFlightRef.current) return;
    wallpaperInFlightRef.current = true;
    try {
      await desktopBridge.setWallpaper({ dataUrl: "" });
    } finally {
      wallpaperInFlightRef.current = false;
    }
  }, []);
  const handleCopySummaryImage = useCallback(async () => {
    if (!isReady || copyInFlightRef.current) return;
    copyInFlightRef.current = true;
    try {
      await exportSummarySnapshot({});
    } finally {
      copyInFlightRef.current = false;
    }
  }, []);
  return [handleSetDesktopWallpaper, handleCopySummaryImage];
}
`,
    ...overrides,
  };
}

describe("stripDeadFalseBranches comparison-operator safety regression", () => {
  test("preserves == 0 &&, === 0 &&, != 0 &&, <= 0 && while stripping = 0 &&", () => {
    const goCode =
      "if len(a) == 0 && len(b) == 0 {\n  keepMe()\n}\nconst x = 0 && dropMe();\nconst y = a === 0 && keepTs();";
    const stripped = stripDeadFalseBranches(goCode);
    assert.ok(stripped.includes("keepMe()"), "must preserve == 0 && body");
    assert.ok(stripped.includes("keepTs()"), "must preserve === 0 && body");
    assert.ok(!stripped.includes("dropMe()"), "must still strip = 0 && rhs");
  });
});

describe("Guard 58 live repository checks (Round 42 RRULE / OAuth / Wrapped)", () => {
  test("passes live repo with zero debt across all 7 guarded files", () => {
    const res = checkGuard58(REPO_ROOT, LIVE_BASELINE);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.violations.length, 0);
    assert.equal(res.measured.checkedFiles.length, 7);
    assert.deepEqual(res.measured.observedGaps, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("standalone CLI exits 0 and emits structured JSON", () => {
    const script = path.join(
      REPO_ROOT,
      "evolution/guards/wave5-round42-rrule-oauth-wrapped-ratchet.mjs",
    );
    const parsed = JSON.parse(
      execFileSync(process.execPath, [script, "--json"], { encoding: "utf8" }),
    );
    assert.equal(parsed.ok, true);
    assert.equal(parsed.id, "round42-rrule-oauth-wrapped-ratchet");
  });
});

describe("Guard 58 synthetic regression, spoof & ratchet-down proofs", () => {
  const zeroBaseline = { round42_rrule_oauth_wrapped_legacy_gaps: [] };

  test("passes clean fixed fixture with zero debt and emits ratchet-down candidates against legacy baseline", () => {
    const legacyBaseline = {
      round42_rrule_oauth_wrapped_legacy_gaps: [
        "rrule-advance:hourly-duration-overflow-guard",
        "wrapped:model-null-array-element-guard",
      ],
    };
    withTempRepo(makeCleanG58Fixture(), (dir) => {
      const clean = checkGuard58(dir, zeroBaseline);
      assert.equal(clean.ok, true, clean.violations.join("\n"));
      assert.deepEqual(clean.measured.observedGaps, []);

      const ratcheted = checkGuard58(dir, legacyBaseline);
      assert.equal(ratcheted.ok, true);
      assert.equal(ratcheted.ratchetDownCandidates.length, 2);
    });
  });

  test("accepts math.MaxInt64 overflow guard alongside time.Duration(k) * step (#1686)", () => {
    const files = makeCleanG58Fixture({
      [G58_FILES.rruleAdvance]: `package reminder
func (r RRuleSchedule) violatesMinIntervalExactCountHourly() bool {
  if len(r.ByHour) == 0 && len(r.ByDay) == 0 {
    if k > math.MaxInt64/int64(step) { return false }
    hourUTC := baseHour.Add(time.Duration(k) * step)
    _ = hourUTC
  }
  return false
}
`,
    });
    withTempRepo(files, (dir) => {
      const res = checkGuard58(dir, zeroBaseline);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  const base = makeCleanG58Fixture();
  const cases = [
    [
      "#1686 unbounded time.Duration(k) * step overflow loop",
      G58_FILES.rruleAdvance,
      `package reminder
func (r RRuleSchedule) violatesMinIntervalExactCountHourly() bool {
  if len(r.ByHour) == 0 && len(r.ByDay) == 0 {
    for k := int64(0); ; k++ {
      hourUTC := baseHour.Add(time.Duration(k) * step)
      _ = hourUTC
    }
  }
  return false
}
`,
      "rrule_advance.go",
    ],
    [
      "#1687 ExternalNonOwner omits WaitEventKey redaction",
      G58_FILES.agentRoutines,
      base[G58_FILES.agentRoutines].replace(
        'value.Cadence.WaitEventKey = ""',
        "",
      ),
      "#1687",
    ],
    [
      "#1688 ReportSourceFailure calls authorizeProtectedRoutineUpdateTx after claimIdempotency",
      G58_FILES.eventUpgrade,
      `package reminder
func (s *Service) ReportSourceFailure(ctx context.Context, authority agentauth.Authorization, routineID string) (RoutineRun, error) {
  key, replay, err := claimIdempotency(
    ctx, tx, authority.ActorID, routineID, invocationID, requestHash,
  )
  _, _, _ = key, replay, err
  if authErr := authorizeProtectedRoutineUpdateTx(ctx, queries, authority, record); authErr != nil {
    return RoutineRun{}, authErr
  }
  return RoutineRun{}, nil
}
`,
      "#1688",
    ],
    [
      "#1689 ProvisionOAuthWebhook picks connections[0] without len(connections) > 1 guard",
      G58_FILES.oauthProvision,
      base[G58_FILES.oauthProvision].replace(
        'if len(connections) > 1 {\n    return makeSummary(ProvisionStatusManualRequired, "ambiguous")\n  }',
        "",
      ),
      "connections[0]",
    ],
    [
      "#1689 validatePublicWebhookOrigin relies on bare net.ParseIP + IsPrivate",
      G58_FILES.oauthProvision,
      base[G58_FILES.oauthProvision].replace(
        /func validatePublicWebhookOrigin[\s\S]*$/,
        `func validatePublicWebhookOrigin(raw string, allow bool) (string, error) {
  if ip := net.ParseIP(host); ip != nil && ip.IsPrivate() { return "", errors.New("priv") }
  return raw, nil
}
`,
      ),
      "100.64.0.0/10",
    ],
    [
      "#1690 normalizeWrappedSummary leaves channelsUsed with bare .map()",
      G58_FILES.wrappedModel,
      base[G58_FILES.wrappedModel].replace(
        "raw.localAutonomy.channelsUsed.filter(isRec).map(",
        "raw.localAutonomy.channelsUsed.map(",
      ),
      "wrapped-model.ts",
    ],
    [
      "#1690 normalizeWrappedSummary spoofs vacuous .filter(() => true) on topActions",
      G58_FILES.wrappedModel,
      base[G58_FILES.wrappedModel].replace(
        "raw.rhythm.topActions.filter(isRec).map(",
        "raw.rhythm.topActions.filter(() => true).map(",
      ),
      "wrapped-model.ts",
    ],
    [
      "#1690 useWrappedLocalTelemetryQuery uses static refetchInterval without 429 guard",
      G58_FILES.wrappedQueries,
      `export function useWrappedLocalTelemetryQuery(tenantId: string, enabled = true) {
  return useQuery({
    queryKey: ["wrapped-lingerx", "local-telemetry", tenantId],
    refetchInterval: enabled ? LIVE_TELEMETRY_REFETCH_INTERVAL_MS : false,
  });
}
`,
      "429",
    ],
    [
      "#1690 handleCopySummaryImage drops synchronous Ref lock",
      G58_FILES.wrappedPage,
      base[G58_FILES.wrappedPage].replace(
        /if \(!isReady \|\| copyInFlightRef\.current\) return;/,
        "if (!isReady) return;",
      ),
      "useRef",
    ],
  ];

  for (const [label, rel, mutated, expectedSubstr] of cases) {
    test(`catches regression: ${label}`, () => {
      const files = { ...base, [rel]: mutated };
      withTempRepo(files, (dir) => {
        const res = checkGuard58(dir, zeroBaseline);
        assert.equal(res.ok, false, `expected failure for: ${label}`);
        assert.equal(
          res.violations.length,
          1,
          `expected 1 violation for ${label}, got: ${res.violations.join(" | ")}`,
        );
        assert.ok(
          res.violations[0].includes(expectedSubstr),
          `expected "${expectedSubstr}" in "${res.violations[0]}"`,
        );
      });
    });
  }
});

describe("Guard 58 live-source Round 42 zero-debt regression proofs (15 mutations)", () => {
  function mustReplace(src, needle, replacement) {
    const next = src.replace(needle, replacement);
    assert.notEqual(next, src, `expected needle to match: ${needle}`);
    return next;
  }

  function loadLive() {
    const out = {};
    for (const rel of Object.values(G58_FILES)) {
      out[rel] = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    }
    return out;
  }

  const liveCases = [
    [
      "#1686 live rrule_advance reintroduces baseHour.Add(time.Duration(k) * step)",
      G58_FILES.rruleAdvance,
      (s) =>
        mustReplace(
          s,
          /hourUTC := hourlyAt\(baseHour, k, r\.Interval\)/g,
          "step := time.Hour; hourUTC := baseHour.Add(time.Duration(k) * step)",
        ),
      "#1686",
    ],
    [
      "#1687 live contract_server_agent_routines drops WaitEventKey redaction",
      G58_FILES.agentRoutines,
      (s) => mustReplace(s, 'value.Cadence.WaitEventKey = ""', ""),
      "#1687",
    ],
    [
      "#1688 live event_upgrade ReportSourceFailure drops authorizeProtectedRoutineUpdateTx",
      G58_FILES.eventUpgrade,
      (s) =>
        mustReplace(
          s,
          /if err := authorizeProtectedRoutineUpdateTx\([\s\S]*?return RoutineRun\{\}, err\s*\}/,
          "",
        ),
      "#1688",
    ],
    [
      "#1689 live oauth_provision EnsureManagedOAuthWebhook drops len(connections) > 1 guard",
      G58_FILES.oauthProvision,
      (s) =>
        mustReplace(
          s,
          /if len\(connections\) > 1 \{\s*return makeSummary\(ProvisionStatusManualRequired, ambiguousOAuthHint\(provider\)\)\s*\}/,
          "",
        ),
      "connections[0]",
    ],
    [
      "#1689 live oauth_provision validatePublicWebhookOrigin reverts to net.ParseIP",
      G58_FILES.oauthProvision,
      (s) =>
        mustReplace(
          s,
          /if err := netaddr\.ValidatePublicHostSyntax\(host\); err != nil \{[\s\S]*?\}/,
          'if ip := net.ParseIP(host); ip != nil && ip.IsPrivate() { return "", errors.New("priv") }',
        ),
      "100.64.0.0/10",
    ],
    [
      "#1690 live wrapped-model reverts channelsUsed to bare .map()",
      G58_FILES.wrappedModel,
      (s) =>
        mustReplace(
          s,
          "raw.localAutonomy.channelsUsed.filter(isRecord).map(",
          "raw.localAutonomy.channelsUsed.map(",
        ),
      "wrapped-model.ts",
    ],
    [
      "#1690 live wrapped-queries removes 429 from stopsTelemetryPolling",
      G58_FILES.wrappedQueries,
      (s) => mustReplace(s, "[401, 403, 429]", "[401, 403]"),
      "429",
    ],
    [
      "#1690 live wrapped-page drops copyInFlight ref lock",
      G58_FILES.wrappedPage,
      (s) =>
        mustReplace(
          s,
          "if (!isReady || copyInFlight.current) return;",
          "if (!isReady) return;",
        ),
      "useRef",
    ],
    [
      "G58-1 (#1714) hourlyAt reverts to base.Add(time.Duration(index)*interval*Hour)",
      G58_FILES.rruleAdvance,
      (s) =>
        mustReplace(
          s,
          "return time.Unix(base.Unix()+index*int64(interval)*3600, 0).UTC()",
          "return base.Add(time.Duration(index) * time.Duration(interval) * time.Hour)",
        ),
      "#1686",
    ],
    [
      "G58-2 (#1714) violatesMinIntervalExactCountHourly uses non-step duration var",
      G58_FILES.rruleAdvance,
      (s) =>
        mustReplace(
          s,
          /hourUTC := hourlyAt\(baseHour, k, r\.Interval\)/g,
          "dur := time.Duration(r.Interval) * time.Hour; hourUTC := baseHour.Add(time.Duration(k) * dur)",
        ),
      "#1686",
    ],
    [
      "G58-3 (#1714) agentRoutineModelForAuth weakens ExternalNonOwner with && isOwner",
      G58_FILES.agentRoutines,
      (s) =>
        mustReplace(
          s,
          "if authority.ExternalAttribution.ExternalNonOwner || (!isOwner && !isCreator)",
          "if authority.ExternalAttribution.ExternalNonOwner && isOwner",
        ),
      "#1687",
    ],
    [
      "G58-4 (#1714) agentRoutineModelForAuth negates ExternalNonOwner",
      G58_FILES.agentRoutines,
      (s) =>
        mustReplace(
          s,
          "if authority.ExternalAttribution.ExternalNonOwner || (!isOwner && !isCreator)",
          "if !authority.ExternalAttribution.ExternalNonOwner || (!isOwner && !isCreator)",
        ),
      "#1687",
    ],
    [
      "G58-5 (#1714) ReportSourceFailure discards authorizeProtectedRoutineUpdateTx error",
      G58_FILES.eventUpgrade,
      (s) =>
        mustReplace(
          s,
          /if err := authorizeProtectedRoutineUpdateTx\(([^)]+)\); err != nil \{\s*return RoutineRun\{\}, err\s*\}/,
          "_ = authorizeProtectedRoutineUpdateTx($1)",
        ),
      "#1688",
    ],
    [
      "G58-6 (#1714) ReportSourceFailure drops ExternalNonOwner ErrForbidden check",
      G58_FILES.eventUpgrade,
      (s) =>
        mustReplace(
          s,
          /if authority\.ExternalNonOwner \{\s*return RoutineRun\{\}, ErrForbidden\s*\}/,
          "",
        ),
      "#1688",
    ],
    [
      "G58-7 (#1714) wrapped-model replaces .filter(isRecord).map( with ?.map(",
      G58_FILES.wrappedModel,
      (s) => mustReplace(s, /\.filter\(isRecord\)\.map\(/g, "?.map("),
      "wrapped-model.ts",
    ],
  ];

  test("resolves Go helper bodies when ExternalNonOwner redaction is extracted (#1714)", () => {
    const live = loadLive();
    live[G58_FILES.agentRoutines] =
      mustReplace(
        live[G58_FILES.agentRoutines],
        `		value.PrecheckCommand = nil
		value.ResultsToTarget = nil
		value.WatchPR = nil
		value.Cadence.WaitEventKey = ""`,
        `		redactExternalP2Fields(&value)`,
      ) +
      `
func redactExternalP2Fields(value *reminder.Reminder) {
	value.PrecheckCommand = nil
	value.ResultsToTarget = nil
	value.Cadence.WaitEventKey = ""
}
`;
    withTempRepo(live, (dir) => {
      const res = checkGuard58(dir, LIVE_BASELINE);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  for (const [label, rel, mutate, expectedSubstr] of liveCases) {
    test(`catches live regression: ${label}`, () => {
      const live = loadLive();
      live[rel] = mutate(live[rel]);
      withTempRepo(live, (dir) => {
        const res = checkGuard58(dir, LIVE_BASELINE);
        assert.equal(res.ok, false, `expected failure for: ${label}`);
        assert.equal(
          res.violations.length,
          1,
          `expected 1 violation for ${label}, got: ${res.violations.join(" | ")}`,
        );
        assert.ok(
          res.violations[0].includes(expectedSubstr),
          `expected "${expectedSubstr}" in "${res.violations[0]}"`,
        );
      });
    });
  }
});
