import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkRoutineSourceFailureAndPrecheckPolicyBoundary as checkGuard52 } from "./wave5-routine-source-precheck-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave5-routine-source-precheck-ratchet.mjs",
);

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-wave5-g52-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function mustReplace(source, from, to) {
  assert.ok(
    source.includes(from),
    `Expected fixture to include substring: ${from}`,
  );
  return source.replace(from, to);
}

const GUARD52_FILES = {
  actionPolicy: "apps/teamhub/internal/agentauth/action_policy.go",
  eventUpgrade: "apps/teamhub/internal/reminder/event_upgrade.go",
  handler:
    "apps/teamhub/internal/app/contract_server_agent_routines_event_upgrade.go",
  reminderService: "apps/teamhub/internal/reminder/service.go",
  reminderSql: "apps/teamhub/internal/store/queries/reminder.sql",
  cadence: "apps/teamhub/internal/reminder/cadence.go",
  eventRules: "apps/teamhub/internal/reminder/event_rules.go",
  routineDialog:
    "apps/web/src/features/rooms/task-sidebar/routine-dialog-content.tsx",
};

const GUARD52_ALL_GAPS = [
  "event-listener-edit:no-redacted-event-rules-overwrite",
  "fail-loud-missing-source:deleted-source-and-recurring-upgrade",
  "precheck-command:write-side-lexical-policy-validation",
  "report-source-failure:stage1-authz-guards-and-idempotency",
];

function makeHardenedGuard52Fixture(overrides = {}) {
  return {
    [GUARD52_FILES.actionPolicy]: `package agentauth
var ActionPolicyTable = map[string]ActionPolicy{
  "report_routine_source_failure": {
    Stage1SensitiveWrite: true,
  },
}
`,
    [GUARD52_FILES.eventUpgrade]: `package reminder
func (s *Service) ReportSourceFailure(ctx Context, idempotencyKey string) error {
  if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }
  if err := guardEventListenerAgentMutationTx(ctx); err != nil { return err }
  if err := authorizeEventListenerOwnerTx(ctx); err != nil { return err }
  _ = claimIdempotency(ctx, idempotencyKey)
  return nil
}
func checkBoundSourceHealthTx(ctx Context, source string) (*boundSourceIssue, error) {
  switch source {
  case "channel":
    for _, ch := range sources.IMChannels {
      if ch.Enabled { return nil, nil }
    }
    return &boundSourceIssue{reason: "deleted"}, nil
  case "webhook":
    for _, wh := range sources.Webhooks {
      if wh.Enabled { return nil, nil }
    }
    return &boundSourceIssue{reason: "deleted"}, nil
  case "github", "linear":
    for _, app := range sources.ExternalApps {
      if !app.IsBroken() { return nil, nil }
    }
    return &boundSourceIssue{reason: "deleted"}, nil
  }
  return nil, nil
}
`,
    [GUARD52_FILES.handler]: `package app
func (a *App) reportAgentRoutineSourceFailure(c *gin.Context) {
  idemKey := agentauth.IdempotencyKey("report_routine_source_failure", request.InvocationId)
  run, err := a.reminders.ReportSourceFailure(c.Request.Context(), room, idemKey, request.RoutineId, request.Source, request.Reason)
  _ = run
  _ = err
}
`,
    [GUARD52_FILES.reminderService]: `package reminder
func (s *Service) applyRunNowTx(ctx Context) error {
  issue, err := checkBoundSourceHealthTx(ctx, "webhook")
  if err != nil { return err }
  _ = issue
  return nil
}
`,
    [GUARD52_FILES.reminderSql]: `-- name: ApplyRoomReminderEventUpgrade :one
UPDATE room_reminders
SET cadence_kind = $2
WHERE id = $1;
`,
    [GUARD52_FILES.cadence]: `package reminder
func validatePrecheckPolicy(cmd string) error {
  if strings.ContainsAny(cmd, "\\"|") {
    return ErrPrecheckInvalid
  }
  return nil
}
func normalizePrecheckCommand(raw *string) (*string, error) {
  trimmed := strings.TrimSpace(*raw)
  if err := validatePrecheckPolicy(trimmed); err != nil {
    return nil, ErrPrecheckInvalid
  }
  return &trimmed, nil
}
`,
    [GUARD52_FILES.eventRules]: `package reminder
func NormalizeEventRules(rules []EventRule) ([]EventRule, error) {
  for _, r := range rules {
    if strings.Contains(r.WebhookID, "[redacted]") {
      return nil, ErrEventRuleInvalid
    }
  }
  return rules, nil
}
`,
    [GUARD52_FILES.routineDialog]: `export function RoutineDialogContent() {
  if (routine) {
    const nextCadence = !isEditingEventListener && cadenceChanged
      ? cadenceFromDraft(draft)
      : undefined;
    return client.api.PATCH("/v0/routines/{routineId}", {
      body: { ...(nextCadence ? { cadence: nextCadence } : {}) },
    });
  }
}
`,
    ...overrides,
  };
}

describe("evolution/guards Guard 52 live repository checks (#1550/#1551/#1539)", () => {
  test("passes live repo with current baseline and zero premature ratchet-downs", () => {
    const res = checkGuard52(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.observedGaps, GUARD52_ALL_GAPS);
    assert.deepEqual(res.ratchetDownCandidates, []);
  });

  test("standalone CLI exits 0 and emits structured JSON", () => {
    const out = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 1);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("Guard 52 synthetic remediation & adversarial spoof proofs (#1550/#1551/#1539)", () => {
  test("passes hardened fixture with empty baseline and emits 3 ratchet-down candidates against legacy baseline", () => {
    withTempRepo(makeHardenedGuard52Fixture(), (dir) => {
      const emptyRes = checkGuard52(dir, {
        routine_source_failure_and_precheck_legacy_gaps: [],
      });
      assert.equal(emptyRes.ok, true, emptyRes.violations.join("\n"));
      assert.deepEqual(emptyRes.measured.observedGaps, []);

      const legacyRes = checkGuard52(dir, {
        routine_source_failure_and_precheck_legacy_gaps: GUARD52_ALL_GAPS,
      });
      assert.equal(legacyRes.ok, true);
      assert.equal(legacyRes.ratchetDownCandidates.length, 4);
    });
  });

  test("accepts inline write-side lexical checks in normalizePrecheckCommand (#1539)", () => {
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.cadence]: `package reminder
func normalizePrecheckCommand(raw *string) (*string, error) {
  trimmed := strings.TrimSpace(*raw)
  if strings.ContainsAny(trimmed, "\\"|;$&") {
    return nil, ErrPrecheckInvalid
  }
  return &trimmed, nil
}
`,
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
    );
  });

  test("rejects #1550 spoofs: Stage1SensitiveWrite=false, discarded/reassigned authz err, and unused InvocationId", () => {
    // 1. Stage1SensitiveWrite: false
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.actionPolicy]: mustReplace(
          makeHardenedGuard52Fixture()[GUARD52_FILES.actionPolicy],
          "Stage1SensitiveWrite: true",
          "Stage1SensitiveWrite: false",
        ),
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "report-source-failure:stage1-authz-guards-and-idempotency",
        ]);
      },
    );

    // 2. Discarded err reassigned by a later DB query before `if err != nil`
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.eventUpgrade]: mustReplace(
          makeHardenedGuard52Fixture()[GUARD52_FILES.eventUpgrade],
          "if err := guardInternalQuotaResetMutationTx(ctx); err != nil { return err }",
          "err := guardInternalQuotaResetMutationTx(ctx)\n  _ = err\n  _, err = queries.Get(ctx)\n  if err != nil { return err }",
        ),
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "report-source-failure:stage1-authz-guards-and-idempotency",
        ]);
      },
    );

    // 3. Aliased & discarded `idem := request.InvocationId; _ = idem`
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.handler]: `package app
func (a *App) reportAgentRoutineSourceFailure(c *gin.Context) {
  idem := request.InvocationId
  _ = idem
  run, err := a.reminders.ReportSourceFailure(c.Request.Context(), room, request.RoutineId, request.Source, request.Reason)
  _ = run
  _ = err
}
`,
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "report-source-failure:stage1-authz-guards-and-idempotency",
        ]);
      },
    );
  });

  test("rejects #1551 spoofs: missing webhook 0-row issue, dead-branch issue, discarded applyRunNowTx check, and once_wait SQL", () => {
    // 1. Dead-false branch in webhook 0-row handling
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.eventUpgrade]: mustReplace(
          makeHardenedGuard52Fixture()[GUARD52_FILES.eventUpgrade],
          'case "webhook":\n    for _, wh := range sources.Webhooks {\n      if wh.Enabled { return nil, nil }\n    }\n    return &boundSourceIssue{reason: "deleted"}, nil',
          'case "webhook":\n    for _, wh := range sources.Webhooks {\n      if wh.Enabled { return nil, nil }\n    }\n    if 1 == 2 { return &boundSourceIssue{reason: "deleted"}, nil }',
        ),
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "fail-loud-missing-source:deleted-source-and-recurring-upgrade",
        ]);
      },
    );

    // 2. Discarded checkBoundSourceHealthTx in applyRunNowTx
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.reminderService]: `package reminder
func (s *Service) applyRunNowTx(ctx Context) error {
  _, _ = checkBoundSourceHealthTx(ctx, "webhook")
  return nil
}
`,
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "fail-loud-missing-source:deleted-source-and-recurring-upgrade",
        ]);
      },
    );

    // 3. Hardcoded cadence_kind = 'once_wait' in ApplyRoomReminderEventUpgrade
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.reminderSql]: `-- name: ApplyRoomReminderEventUpgrade :one
UPDATE room_reminders
SET cadence_kind = 'once_wait'
WHERE id = $1;
`,
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "fail-loud-missing-source:deleted-source-and-recurring-upgrade",
        ]);
      },
    );
  });

  test("rejects #1539 spoofs: newline-only check and discarded validatePrecheckPolicy call", () => {
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.cadence]: `package reminder
func normalizePrecheckCommand(raw *string) (*string, error) {
  trimmed := strings.TrimSpace(*raw)
  if strings.ContainsAny(trimmed, "\\r\\n\\x00") {
    return nil, ErrPrecheckInvalid
  }
  _ = validatePrecheckPolicy(trimmed)
  return &trimmed, nil
}
`,
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "precheck-command:write-side-lexical-policy-validation",
        ]);
      },
    );
  });

  test("rejects #1454 spoofs: unconditional event_listener PATCH cadence and uncalled or dead-branch redacted check", () => {
    // 1. Web sends cadenceFromDraft without guarding isEditingEventListener
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.routineDialog]: mustReplace(
          makeHardenedGuard52Fixture()[GUARD52_FILES.routineDialog],
          "!isEditingEventListener && cadenceChanged",
          "cadenceChanged",
        ),
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "event-listener-edit:no-redacted-event-rules-overwrite",
        ]);
      },
    );

    // 2. Dead-false redacted sentinel check in NormalizeEventRules
    withTempRepo(
      makeHardenedGuard52Fixture({
        [GUARD52_FILES.eventRules]: `package reminder
func NormalizeEventRules(rules []EventRule) ([]EventRule, error) {
  for _, r := range rules {
    if !(1 == 1) && strings.Contains(r.WebhookID, "[redacted]") {
      return nil, ErrEventRuleInvalid
    }
  }
  return rules, nil
}
`,
      }),
      (dir) => {
        const res = checkGuard52(dir, {
          routine_source_failure_and_precheck_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "event-listener-edit:no-redacted-event-rules-overwrite",
        ]);
      },
    );
  });
});

describe("Round 39 #1613 Guard 52 isolated mutations", () => {
  function mutation(id, gap, file, from, replacements) {
    test(id, () => {
      for (const replacement of replacements) {
        const files = makeHardenedGuard52Fixture();
        const key = GUARD52_FILES[file];
        files[key] = mustReplace(files[key], from, replacement);
        withTempRepo(files, (dir) => {
          const res = checkGuard52(dir, {
            routine_source_failure_and_precheck_legacy_gaps: [],
          });
          assert.equal(res.ok, false, replacement);
          assert.deepEqual(res.measured.observedGaps, [gap]);
        });
      }
    });
  }
  const reporting = "report-source-failure:stage1-authz-guards-and-idempotency";
  const missing =
    "fail-loud-missing-source:deleted-source-and-recurring-upgrade";
  const precheck = "precheck-command:write-side-lexical-policy-validation";
  mutation(
    "G52-S1 service must consume the key",
    reporting,
    "eventUpgrade",
    "_ = claimIdempotency(ctx, idempotencyKey)",
    [
      "",
      "_ = idempotencyKey",
      "unused := idempotencyKey; _ = unused",
      "_ = claimIdempotency(ctx, otherKey)",
    ],
  );
  mutation(
    "G52-S1 every handler branch must forward the key",
    reporting,
    "handler",
    "_ = run",
    [
      "$&\n  a.reminders.ReportSourceFailureForTargetAgent(ctx, room, request.Source)",
    ],
  );
  mutation(
    "G52-S2 dead source health check",
    missing,
    "reminderService",
    'issue, err := checkBoundSourceHealthTx(ctx, "webhook")\n  if err != nil { return err }\n  _ = issue',
    ["if 1 + 1 == 3 { $& }"],
  );
  mutation(
    "G52-S2 concatenated SQL cadence",
    missing,
    "reminderSql",
    "cadence_kind = $2",
    [
      "cadence_kind = 'once_' || 'wait'",
      "cadence_kind = ('once_' || 'wait')",
      "cadence_kind = concat('once', '_', 'wait')",
    ],
  );
  const lexicalCheck =
    'if strings.ContainsAny(cmd, "\\"|") {\n    return ErrPrecheckInvalid\n  }';
  mutation(
    "G52-S3a validator must reject invalid input",
    precheck,
    "cadence",
    lexicalCheck,
    [
      "",
      "_ = checkSyntax(cmd)\n  return nil\n}\nfunc checkSyntax(cmd string) error {\n  $&",
    ],
  );
  test("G52 accepts a validator that forwards the syntax error", () => {
    const files = makeHardenedGuard52Fixture();
    files[GUARD52_FILES.cadence] = mustReplace(
      files[GUARD52_FILES.cadence],
      lexicalCheck,
      "return checkSyntax(cmd)\n}\nfunc checkSyntax(cmd string) error {\n  $&",
    );
    withTempRepo(files, (dir) => {
      assert.deepEqual(checkGuard52(dir).measured.observedGaps, []);
    });
  });
  mutation(
    "G52-S3b dead lexical policy",
    precheck,
    "cadence",
    "return ErrPrecheckInvalid",
    ["if 1 + 1 == 3 { $& }"],
  );

  test("G52 #1454 (#1631) rejects unrelated !isEditingEventListener + rule.Source == '[redacted]' spoof and accepts singular NormalizeEventRule fix", () => {
    const spoofFiles = makeHardenedGuard52Fixture({
      [GUARD52_FILES.routineDialog]: `export function RoutineDialogContent() {
  const _noop = !isEditingEventListener;
  void _noop;
  const nextCadence = cadenceChanged ? cadenceFromDraft(draft) : undefined;
  const patchBody = { ...(nextCadence ? { cadence: nextCadence } : {}) };
  return client.api.PATCH("/v0/routines/{routineId}", { body: patchBody });
}
`,
      [GUARD52_FILES.eventRules]: `package reminder
func NormalizeEventRules(rules []EventRule) ([]EventRule, error) {
  for _, rule := range rules {
    if rule.Source == "[redacted]" {
      return nil, fmt.Errorf("%w: redacted", ErrEventRuleInvalid)
    }
  }
  return rules, nil
}
`,
    });
    withTempRepo(spoofFiles, (dir) => {
      assert.deepEqual(checkGuard52(dir).measured.observedGaps, [
        "event-listener-edit:no-redacted-event-rules-overwrite",
      ]);
    });

    const singularFixFiles = makeHardenedGuard52Fixture({
      [GUARD52_FILES.eventRules]: `package reminder
func NormalizeEventRules(rules []EventRule) ([]EventRule, error) {
  for _, r := range rules {
    if _, err := NormalizeEventRule(r); err != nil {
      return nil, err
    }
  }
  return rules, nil
}
func NormalizeEventRule(rule EventRule) (EventRule, error) {
  if strings.TrimSpace(rule.Subject) == "[redacted]" {
    return EventRule{}, fmt.Errorf("%w: redacted subject", ErrEventRuleInvalid)
  }
  return rule, nil
}
`,
    });
    withTempRepo(singularFixFiles, (dir) => {
      assert.deepEqual(checkGuard52(dir).measured.observedGaps, []);
    });
  });
});
