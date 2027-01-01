package agentregistry

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func storedLocalComputer(status string, lastSeen time.Time) store.RuntimeLocalComputer {
	return store.RuntimeLocalComputer{
		ComputerID: "computer_1", DisplayName: "Mac", Status: status, ActiveOperations: 1,
		LastSeenAt:         pgtype.Timestamptz{Time: lastSeen, Valid: true},
		DaemonVersion:      pgtype.Text{String: "0.40.0", Valid: true},
		RecommendedVersion: pgtype.Text{String: "0.41.0", Valid: true},
		WorkspaceGrants: []byte(`[
			{"grant_id":"grant_b","tenant_id":"tenant_1","scope":"owner","label":"Files","mode":"workspace-write"},
			{"grant_id":"grant_a","tenant_id":"tenant_2","scope":"owner","mode":"workspace-write"},
			{"grant_id":"grant_c","tenant_id":"tenant_1","scope":"shared","mode":"read-only"}]`),
		RuntimeDiagnostics: []byte(`[
			{"type":"codex","status":"ready","protocol":"app-server","checked_at":"2026-11-03T00:00:00Z","version":"1.2","available_version":"1.3",
			 "models":[{"id":"gpt","label":"GPT","allowed_reasoning_effort":["medium","high"],"default_reasoning_effort":"high","is_default":true}]},
			{"type":"claude","status":"authentication_required","protocol":"stream-json","checked_at":"2026-11-03T00:00:00Z",
			 "error":{"code":"RUNTIME_AUTHENTICATION_REQUIRED","message":"Sign in"}},
			{"type":"pi","status":"ready","protocol":"rpc","checked_at":"2026-11-03T00:00:00Z","models":[],"model_catalog_error":{"code":"x"}}]`),
	}
}

func TestProjectStoredRuntimeHealthOmitsInvalidEnums(t *testing.T) {
	validObservation := storedRuntimeHealthObservation{
		State: "healthy", Evidence: "catalog_available", FailureReason: "none", Next: "none",
	}
	value := &storedRuntimeHealth{
		OverallState: "healthy", Trigger: "manual",
		Model: validObservation, Communication: validObservation, Execution: validObservation,
		Files: validObservation, Permissions: validObservation,
	}
	got := projectStoredRuntimeHealth(value)
	if got == nil {
		t.Fatal("valid runtime health was omitted")
	}
	if got.SandboxPassport != nil {
		t.Fatalf("expected absent sandbox_passport to remain nil, got %+v", got.SandboxPassport)
	}
	value.Execution.Evidence = "made_up_evidence"
	if projectStoredRuntimeHealth(value) != nil {
		t.Fatal("invalid observation enum was projected")
	}
}

func TestProjectStoredLocalComputerProjectsAndSanitizesSandboxPassport(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	validHealthPrefix := `"overall_state":"healthy","trigger":"startup",` +
		`"model":{"state":"healthy","evidence":"catalog_available","failure_reason":"none","next":"none"},` +
		`"communication":{"state":"healthy","evidence":"isolated_channel_only","failure_reason":"none","next":"none"},` +
		`"execution":{"state":"healthy","evidence":"terminal_evidence","failure_reason":"none","next":"none"},` +
		`"files":{"state":"healthy","evidence":"scratch_round_trip","failure_reason":"none","next":"none"},` +
		`"permissions":{"state":"healthy","evidence":"read_only_denial","failure_reason":"none","next":"none"}`

	row := storedLocalComputer("online", now)
	row.RuntimeDiagnostics = []byte(fmt.Sprintf(`[
		{
			"type":"codex","status":"ready","protocol":"app-server","checked_at":"2026-12-26T12:00:00Z",
			"health":{%s,"sandbox_passport":{
				"backend":"seatbelt","enforced":true,"read_only_sweep":true,"network_mode":"airgap_blocked",
				"writable_scope_labels":["workspace","/Users/alice/private","operation_temp","workspace","~/Desktop"],
				"denied_categories":["ssh_keys","C:\\Users\\alice\\.ssh","host_keychain","ssh_keys"],
				"git_gateway_repos":["oldwinter/linger","simplexai-labs/*","../evil/repo","https://github.com/oldwinter/linger","oldwinter/linger"]
			}}
		},
		{
			"type":"claude","status":"ready","protocol":"stream-json","checked_at":"2026-12-26T12:00:00Z",
			"health":{%s,"sandbox_passport":{
				"backend":"seatbelt","enforced":true,"read_only_sweep":false,"network_mode":"loopback_only",
				"degraded_reason":"helper_missing",
				"writable_scope_labels":["workspace"],"denied_categories":["ssh_keys"],"git_gateway_repos":[]
			}}
		},
		{
			"type":"pi","status":"ready","protocol":"rpc","checked_at":"2026-12-26T12:00:00Z",
			"health":{%s,"sandbox_passport":{
				"backend":"seatbelt","enforced":true,"read_only_sweep":false,"network_mode":"loopback_only",
				"degraded_reason":"unknown_future_failure"
			}}
		},
		{
			"type":"gemini","status":"ready","protocol":"acp","checked_at":"2026-12-26T12:00:00Z",
			"health":{%s,"sandbox_passport":{
				"backend":"imaginary_jail","enforced":true,"read_only_sweep":false,"network_mode":"outbound_allowed"
			}}
		},
		{
			"type":"hermes","status":"ready","protocol":"acp","checked_at":"2026-12-26T12:00:00Z",
			"health":{%s}
		}
	]`, validHealthPrefix, validHealthPrefix, validHealthPrefix, validHealthPrefix, validHealthPrefix))

	item, listed, err := projectStoredLocalComputer(row, "tenant_1", now)
	if err != nil || !listed {
		t.Fatalf("projectStoredLocalComputer listed=%v err=%v", listed, err)
	}
	byType := map[httpapi.LocalRuntimeType]httpapi.LocalComputerRuntime{}
	for _, rt := range item.Runtimes {
		byType[rt.Type] = rt
	}

	codexPassport := byType[httpapi.LocalRuntimeTypeCodex].Health.SandboxPassport
	if codexPassport == nil {
		t.Fatal("expected codex sandbox_passport to be projected")
	}
	if codexPassport.Backend != httpapi.LocalSandboxPassportBackendSeatbelt ||
		!codexPassport.Enforced ||
		!codexPassport.ReadOnlySweep ||
		codexPassport.NetworkMode != httpapi.AirgapBlocked ||
		codexPassport.DegradedReason != nil {
		t.Fatalf("unexpected codex sandbox_passport: %+v", codexPassport)
	}
	if strings.Join(codexPassport.WritableScopeLabels, ",") != "workspace,operation_temp" ||
		strings.Join(codexPassport.DeniedCategories, ",") != "ssh_keys,host_keychain" ||
		strings.Join(codexPassport.GitGatewayRepos, ",") != "oldwinter/linger" {
		t.Fatalf("sanitization failed on codex sandbox_passport: %+v", codexPassport)
	}

	// Contradictory enforced=true + recognized degraded_reason fails closed to enforced=false.
	claudePassport := byType[httpapi.LocalRuntimeTypeClaude].Health.SandboxPassport
	if claudePassport == nil || claudePassport.Enforced ||
		claudePassport.DegradedReason == nil || *claudePassport.DegradedReason != httpapi.HelperMissing {
		t.Fatalf("contradictory claude passport should fail closed with helper_missing: %+v", claudePassport)
	}

	// Contradictory enforced=true + unknown future degraded_reason fails closed to enforced=false with omitted reason and non-nil empty slices.
	piPassport := byType[httpapi.LocalRuntimeTypePi].Health.SandboxPassport
	if piPassport == nil || piPassport.Enforced || piPassport.DegradedReason != nil ||
		piPassport.WritableScopeLabels == nil || piPassport.DeniedCategories == nil || piPassport.GitGatewayRepos == nil {
		t.Fatalf("unknown degraded_reason passport should fail closed with empty slices: %+v", piPassport)
	}

	// Invalid sandbox_passport backend omits sandbox_passport while preserving the rest of LocalRuntimeHealth.
	geminiHealth := byType[httpapi.LocalRuntimeTypeGemini].Health
	if geminiHealth == nil || geminiHealth.OverallState != httpapi.LocalRuntimeHealthStateHealthy || geminiHealth.SandboxPassport != nil {
		t.Fatalf("invalid sandbox_passport should be omitted without dropping health: %+v", geminiHealth)
	}

	// Legacy heartbeat without sandbox_passport preserves backward compatibility.
	hermesHealth := byType[httpapi.LocalRuntimeTypeHermes].Health
	if hermesHealth == nil || hermesHealth.OverallState != httpapi.LocalRuntimeHealthStateHealthy || hermesHealth.SandboxPassport != nil {
		t.Fatalf("legacy heartbeat health should omit sandbox_passport cleanly: %+v", hermesHealth)
	}

	// backend=none with enforced=true MUST fail closed to enforced=false.
	nonePassport := projectStoredSandboxPassport(json.RawMessage(`{"backend":"none","enforced":true,"network_mode":"outbound_allowed","degraded_reason":"unsupported_os"}`))
	if nonePassport == nil || nonePassport.Enforced || nonePassport.DegradedReason == nil || *nonePassport.DegradedReason != httpapi.UnsupportedOs {
		t.Fatalf("backend=none must never project enforced=true: %+v", nonePassport)
	}
}

func TestProjectStoredLocalComputerToleratesMalformedSandboxPassport(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	validHealthPrefix := `"overall_state":"healthy","trigger":"startup",` +
		`"model":{"state":"healthy","evidence":"catalog_available","failure_reason":"none","next":"none"},` +
		`"communication":{"state":"healthy","evidence":"isolated_channel_only","failure_reason":"none","next":"none"},` +
		`"execution":{"state":"healthy","evidence":"terminal_evidence","failure_reason":"none","next":"none"},` +
		`"files":{"state":"healthy","evidence":"scratch_round_trip","failure_reason":"none","next":"none"},` +
		`"permissions":{"state":"healthy","evidence":"read_only_denial","failure_reason":"none","next":"none"}`

	cases := []struct {
		name            string
		sandboxPassport string
	}{
		{name: "scalar string", sandboxPassport: `"seatbelt"`},
		{name: "wrong enforced field type", sandboxPassport: `{"backend":"seatbelt","enforced":"true","network_mode":"loopback_only"}`},
		{name: "scalar writable_scope_labels", sandboxPassport: `{"backend":"seatbelt","enforced":true,"network_mode":"loopback_only","writable_scope_labels":"/workspace"}`},
		{name: "array value", sandboxPassport: `[1, 2, 3]`},
		{name: "explicit null", sandboxPassport: `null`},
		{name: "number value", sandboxPassport: `42`},
		{name: "boolean value", sandboxPassport: `true`},
		{name: "wrong degraded_reason type", sandboxPassport: `{"backend":"seatbelt","enforced":true,"network_mode":"loopback_only","degraded_reason":123}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			row := storedLocalComputer("online", now)
			row.RuntimeDiagnostics = []byte(fmt.Sprintf(`[
				{
					"type":"claude","status":"ready","protocol":"stream-json","checked_at":"2026-12-26T12:00:00Z",
					"health":{%s,"sandbox_passport":%s}
				},
				{
					"type":"codex","status":"ready","protocol":"app-server","checked_at":"2026-12-26T12:00:00Z",
					"health":{%s,"sandbox_passport":{"backend":"seatbelt","enforced":true,"read_only_sweep":false,"network_mode":"loopback_only","writable_scope_labels":["workspace"],"denied_categories":["ssh_keys"],"git_gateway_repos":["oldwinter/linger"]}}
				}
			]`, validHealthPrefix, tc.sandboxPassport, validHealthPrefix))

			item, listed, err := projectStoredLocalComputer(row, "tenant_1", now)
			if err != nil || !listed {
				t.Fatalf("malformed sandbox_passport %s failed projection: listed=%v err=%v", tc.name, listed, err)
			}
			byType := map[httpapi.LocalRuntimeType]httpapi.LocalComputerRuntime{}
			for _, rt := range item.Runtimes {
				byType[rt.Type] = rt
			}

			claudeHealth := byType[httpapi.LocalRuntimeTypeClaude].Health
			if claudeHealth == nil {
				t.Fatal("expected claude runtime health to remain projected")
			}
			if claudeHealth.OverallState != httpapi.LocalRuntimeHealthStateHealthy ||
				claudeHealth.Trigger != httpapi.LocalRuntimeHealthTriggerStartup ||
				claudeHealth.Model.State != httpapi.LocalRuntimeHealthStateHealthy ||
				claudeHealth.Permissions.Evidence != httpapi.LocalRuntimeHealthObservationEvidenceReadOnlyDenial {
				t.Fatalf("claude runtime health fields corrupted: %+v", claudeHealth)
			}
			if claudeHealth.SandboxPassport != nil {
				t.Fatalf("expected malformed sandbox_passport (%s) to yield nil, got %+v", tc.name, claudeHealth.SandboxPassport)
			}

			codexPassport := byType[httpapi.LocalRuntimeTypeCodex].Health.SandboxPassport
			if codexPassport == nil || codexPassport.Backend != httpapi.LocalSandboxPassportBackendSeatbelt || !codexPassport.Enforced {
				t.Fatalf("sibling valid sandbox_passport failed to project alongside malformed entry: %+v", codexPassport)
			}
		})
	}
}

func TestProjectStoredLocalComputerReadsTheRecordedInventory(t *testing.T) {
	now := time.Date(2026, 11, 3, 12, 0, 0, 0, time.UTC)
	item, listed, err := projectStoredLocalComputer(storedLocalComputer("online", now.Add(-20*time.Second)), "tenant_1", now)
	if err != nil || !listed {
		t.Fatalf("listed=%v err=%v", listed, err)
	}
	if item.Status != httpapi.LocalComputerStatusOnline || item.ActiveOperations != 1 ||
		*item.DaemonVersion != "0.40.0" || *item.RecommendedVersion != "0.41.0" {
		t.Fatalf("computer=%+v", item)
	}
	if len(item.WorkspaceGrants) != 1 || item.WorkspaceGrants[0].GrantId != "grant_b" || item.WorkspaceGrants[0].Label != "Files" {
		t.Fatalf("grants=%+v", item.WorkspaceGrants)
	}
	if len(item.Runtimes) != 3 || item.Runtimes[0].Type != "claude" || item.Runtimes[1].Type != "codex" || item.Runtimes[2].Type != "pi" {
		t.Fatalf("runtimes=%+v", item.Runtimes)
	}
	claude, codex, pi := item.Runtimes[0], item.Runtimes[1], item.Runtimes[2]
	if claude.Status != "authentication_required" || *claude.ErrorCode != "RUNTIME_AUTHENTICATION_REQUIRED" ||
		len(claude.Models) != 1 || claude.Models[0].Id != "claude-default" {
		t.Fatalf("claude=%+v", claude)
	}
	if len(codex.Models) != 1 || *codex.Models[0].DefaultReasoningEffort != "high" || len(*codex.Models[0].AllowedReasoningEffort) != 2 ||
		codex.Models[0].IsDefault == nil || !*codex.Models[0].IsDefault || claude.Models[0].IsDefault != nil ||
		codex.AvailableVersion == nil || *codex.AvailableVersion != "1.3" || claude.AvailableVersion != nil {
		t.Fatalf("codex=%+v", codex)
	}
	if len(pi.Models) != 0 {
		t.Fatalf("pi=%+v", pi)
	}
}

func TestProjectStoredLocalComputerKeepsRuntimesOfAnOfflineComputer(t *testing.T) {
	now := time.Date(2026, 11, 3, 12, 0, 0, 0, time.UTC)
	for name, row := range map[string]store.RuntimeLocalComputer{
		"disconnected":     storedLocalComputer("offline", now.Add(-time.Hour)),
		"stale heartbeat":  storedLocalComputer("online", now.Add(-2*time.Minute)),
		"upgrade required": storedLocalComputer("upgrade_required", now),
	} {
		t.Run(name, func(t *testing.T) {
			item, listed, err := projectStoredLocalComputer(row, "tenant_1", now)
			if err != nil || !listed || item.Status != httpapi.LocalComputerStatusOffline ||
				item.ActiveOperations != 0 {
				t.Fatalf("computer=%+v listed=%v err=%v", item, listed, err)
			}
			if item.UpgradeRequired != (row.Status == "upgrade_required") {
				t.Fatalf("upgrade_required=%v", item.UpgradeRequired)
			}
			if item.Runtimes[1].Status != "ready" || item.Runtimes[1].Models[0].Id != "gpt" {
				t.Fatalf("codex=%+v", item.Runtimes[1])
			}
		})
	}
}

func TestProjectStoredLocalComputerSkipsAComputerWithoutAnOwnerGrant(t *testing.T) {
	now := time.Now()
	_, listed, err := projectStoredLocalComputer(storedLocalComputer("online", now), "tenant_3", now)
	if err != nil || listed {
		t.Fatalf("listed=%v err=%v", listed, err)
	}
}

func TestProjectStoredLocalComputerProjectsSafeRuntimeIdentityAndOverride(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	row := storedLocalComputer("online", now)
	row.RuntimeDiagnostics = []byte(`[
		{"type":"antigravity","status":"ready","protocol":"acp","checked_at":"2026-12-15T11:59:00Z","version":"1.5.16",
		 "account_email":"oldwinter9@gmail.com","executable_override":"~/.lingerx/tools/agy-locked","executable_override_source":"env"},
		{"type":"codex","status":"ready","protocol":"app-server","checked_at":"2026-12-15T11:59:00Z",
		 "account_email":"not-an-email","executable_override":"bad\npath","executable_override_source":"invalid"}
	]`)
	item, listed, err := projectStoredLocalComputer(row, "tenant_1", now)
	if err != nil || !listed || len(item.Runtimes) != 2 {
		t.Fatalf("computer=%+v listed=%v err=%v", item, listed, err)
	}
	agy, codex := item.Runtimes[0], item.Runtimes[1]
	if agy.Type != "antigravity" ||
		agy.AccountEmail == nil || *agy.AccountEmail != "oldwinter9@gmail.com" ||
		agy.ExecutableOverride == nil || *agy.ExecutableOverride != "~/.lingerx/tools/agy-locked" ||
		agy.ExecutableOverrideSource == nil || string(*agy.ExecutableOverrideSource) != "env" {
		t.Fatalf("unexpected antigravity projection: %+v", agy)
	}
	if codex.Type != "codex" ||
		codex.AccountEmail != nil ||
		codex.ExecutableOverride != nil ||
		codex.ExecutableOverrideSource != nil {
		t.Fatalf("invalid runtime identity fields should be omitted, got: %+v", codex)
	}
}

func TestStoredRuntimeModelsResolvesFallbackDefaultReasoningEffort(t *testing.T) {
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	row := storedLocalComputer("online", now)
	row.RuntimeDiagnostics = []byte(`[
		{"type":"codex","status":"ready","protocol":"app-server","checked_at":"2026-11-19T00:00:00Z","models":[
			{"id":"gpt-6-astra","label":"GPT-6-Astra","allowed_reasoning_effort":["low","xhigh"]},
			{"id":"gpt-5.4-mini","label":"GPT-5.4 Mini","allowed_reasoning_effort":["minimal","low","high","bad effort"],"default_reasoning_effort":"minimal"}
		]},
		{"type":"pi","status":"ready","protocol":"rpc","checked_at":"2026-11-19T00:00:00Z","models":[
			{"id":"spark","label":"Spark-X2.6-4B","allowed_reasoning_effort":["none","low","high"]},
			{"id":"qwen4","label":"Qwen4-35B-A3B","allowed_reasoning_effort":["low","high","xhigh"]},
			{"id":"qwen4-legacy","label":"Qwen4-35B-A3B-Legacy","allowed_reasoning_effort":["none","low","high","xhigh"]},
			{"id":"qwen","label":"Qwen3.6-35B-A3B","allowed_reasoning_effort":["none","low","medium","high"]},
			{"id":"high-only","label":"HighOnly","allowed_reasoning_effort":["none","high"]},
			{"id":"xhigh-only","label":"XHighOnly","allowed_reasoning_effort":["none","xhigh"]},
			{"id":"none-only","label":"NoneOnly","allowed_reasoning_effort":["none"]},
			{"id":"explicit-none","label":"ExplicitNone","allowed_reasoning_effort":["none","low","high"],"default_reasoning_effort":"none"},
			{"id":"invalid-default","label":"InvalidDefault","allowed_reasoning_effort":["none","low","high"],"default_reasoning_effort":"medium"},
			{"id":"no-effort","label":"NoEffort","allowed_reasoning_effort":[]}
		]}
	]`)
	item, listed, err := projectStoredLocalComputer(row, "tenant_1", now)
	if err != nil || !listed || len(item.Runtimes) != 2 {
		t.Fatalf("computer=%+v listed=%v err=%v", item, listed, err)
	}
	mini := item.Runtimes[0].Models[1]
	if mini.Id != "gpt-5.4-mini" || mini.AllowedReasoningEffort == nil || len(*mini.AllowedReasoningEffort) != 3 ||
		(*mini.AllowedReasoningEffort)[0] != "minimal" || mini.DefaultReasoningEffort == nil || *mini.DefaultReasoningEffort != "minimal" {
		t.Fatalf("gpt-5.4-mini projected = %+v", mini)
	}
	want := map[string]string{
		"spark":           "low",
		"qwen4":           "low",
		"qwen4-legacy":    "low",
		"qwen":            "medium",
		"high-only":       "high",
		"xhigh-only":      "xhigh",
		"none-only":       "none",
		"explicit-none":   "none",
		"invalid-default": "low",
		"no-effort":       "",
	}
	for _, model := range item.Runtimes[1].Models {
		got := ""
		if model.DefaultReasoningEffort != nil {
			got = *model.DefaultReasoningEffort
		}
		if got != want[model.Id] {
			t.Fatalf("%s default_reasoning_effort=%q, want %q", model.Id, got, want[model.Id])
		}
	}

	medium := "medium"
	high := "high"
	ultra := "ultra"
	minimal := "minimal"
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "spark", nil); resolved == nil || *resolved != "low" {
		t.Fatalf("omitted effort on spark=%v, want low", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "spark", &medium); resolved == nil || *resolved != "low" {
		t.Fatalf("unsupported medium on spark=%v, want low", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "spark", &high); resolved == nil || *resolved != "high" {
		t.Fatalf("supported high on spark=%v, want high", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "spark", &ultra); resolved == nil || *resolved != "low" {
		t.Fatalf("unsupported ultra on pi spark=%v, want low", resolved)
	}
	noneEffort := "none"
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "qwen4", nil); resolved == nil || *resolved != "low" {
		t.Fatalf("omitted effort on qwen4=%v, want low", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "qwen4", &noneEffort); resolved == nil || *resolved != "low" {
		t.Fatalf("unsupported none on qwen4=%v, want low", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "qwen4", &medium); resolved == nil || *resolved != "low" {
		t.Fatalf("unsupported medium on qwen4=%v, want low", resolved)
	}
	for _, kept := range []string{"low", "high", "xhigh"} {
		effort := kept
		if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "qwen4", &effort); resolved == nil || *resolved != kept {
			t.Fatalf("supported %s on qwen4=%v, want %s", kept, resolved, kept)
		}
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "qwen4-legacy", &noneEffort); resolved == nil || *resolved != "none" {
		t.Fatalf("supported none on qwen4-legacy=%v, want none", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "qwen", nil); resolved == nil || *resolved != "medium" {
		t.Fatalf("omitted effort on qwen=%v, want medium", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "no-effort", &high); resolved != nil {
		t.Fatalf("stale effort on no-effort model=%v, want nil", *resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "codex", "gpt-6-astra", nil); resolved == nil || *resolved != "low" {
		t.Fatalf("omitted effort on codex=%v, want low", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "codex", "gpt-6-astra", &medium); resolved == nil || *resolved != "low" {
		t.Fatalf("unsupported medium on codex=%v, want low", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "codex", "gpt-6-astra", &ultra); resolved == nil || *resolved != "low" {
		t.Fatalf("unsupported ultra on codex=%v, want clamped to low", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "codex", "gpt-5.4-mini", &minimal); resolved == nil || *resolved != "minimal" {
		t.Fatalf("supported minimal on codex=%v, want minimal", resolved)
	}
	if resolved := resolveRegistrationReasoningEffort(row.RuntimeDiagnostics, "pi", "unlisted", nil); resolved != nil {
		t.Fatalf("unlisted model effort=%v, want nil", resolved)
	}
}

func TestStoredRuntimeModelsCapsEffortsAndResolvesDefaultAlias(t *testing.T) {
	efforts := make([]string, 0, 40)
	for i := range 40 {
		efforts = append(efforts, fmt.Sprintf(`"tier_%02d"`, i))
	}
	raw := []byte(fmt.Sprintf(`[
		{"type":"codex","status":"ready","protocol":"app-server","checked_at":"2026-11-25T00:00:00Z","models":[
			{"id":"gpt-first","label":"GPT First","allowed_reasoning_effort":["tier_00","-invalid",%s],"default_reasoning_effort":"tier_35"},
			{"id":"gpt-default","label":"GPT Default","allowed_reasoning_effort":["minimal","low"],"default_reasoning_effort":"minimal","is_default":true}
		]},
		{"type":"claude","status":"ready","protocol":"stream-json","checked_at":"2026-11-25T00:00:00Z","models":[
			{"id":"claude-first","label":"Claude First","allowed_reasoning_effort":["low","high"]},
			{"id":"claude-second","label":"Claude Second","allowed_reasoning_effort":["high"]}
		]}
	]`, strings.Join(efforts, ",")))

	firstModel, found := storedRuntimeModel(raw, "codex", "gpt-first")
	if !found || firstModel.AllowedReasoningEffort == nil {
		t.Fatalf("gpt-first lookup failed: found=%v model=%+v", found, firstModel)
	}
	if len(*firstModel.AllowedReasoningEffort) != maxRuntimeModelReasoningEfforts {
		t.Fatalf("allowed reasoning efforts len = %d, want %d", len(*firstModel.AllowedReasoningEffort), maxRuntimeModelReasoningEfforts)
	}
	if firstModel.DefaultReasoningEffort == nil || *firstModel.DefaultReasoningEffort != "tier_00" {
		t.Fatalf("default reasoning effort = %v, want tier_00 fallback", firstModel.DefaultReasoningEffort)
	}

	codexDefault, found := storedRuntimeModel(raw, "codex", "codex-default")
	if !found || codexDefault.Id != "gpt-default" {
		t.Fatalf("codex-default resolved to found=%v id=%q, want gpt-default", found, codexDefault.Id)
	}
	minimal := "minimal"
	if resolved := resolveRegistrationReasoningEffort(raw, "codex", "codex-default", &minimal); resolved == nil || *resolved != "minimal" {
		t.Fatalf("codex-default minimal effort = %v, want minimal", resolved)
	}

	claudeDefault, found := storedRuntimeModel(raw, "claude", "claude-default")
	if !found || claudeDefault.Id != "claude-first" {
		t.Fatalf("claude-default without is_default resolved to found=%v id=%q, want claude-first", found, claudeDefault.Id)
	}
}

func TestResolveSubscriptionModelTargetValidatesCatalogAndEffort(t *testing.T) {
	raw := []byte(`[
		{"type":"antigravity","status":"ready","protocol":"acp","checked_at":"2026-12-08T00:00:00Z","models":[
			{"id":"gemini-4-neon","label":"Gemini 4 Neon","allowed_reasoning_effort":["low","medium","high","xhigh"],"default_reasoning_effort":"medium","is_default":true},
			{"id":"gemini-flash-no-effort","label":"Gemini Flash","allowed_reasoning_effort":[]}
		]}
	]`)

	xhigh := "xhigh"
	model, effort, err := ResolveSubscriptionModelTarget(raw, "antigravity", "gemini-4-neon", "", &xhigh)
	if err != nil || model != "gemini-4-neon" || effort != "xhigh" {
		t.Fatalf("explicit model+effort = (%q,%q,%v), want (gemini-4-neon,xhigh,nil)", model, effort, err)
	}

	model, effort, err = ResolveSubscriptionModelTarget(raw, "antigravity", "gemini-4-neon", "", nil)
	if err != nil || model != "gemini-4-neon" || effort != "medium" {
		t.Fatalf("explicit model default effort = (%q,%q,%v), want (gemini-4-neon,medium,nil)", model, effort, err)
	}

	model, effort, err = ResolveSubscriptionModelTarget(raw, "antigravity", "", "", &xhigh)
	if err != nil || model != "gemini-4-neon" || effort != "xhigh" {
		t.Fatalf("default model with xhigh = (%q,%q,%v), want (gemini-4-neon,xhigh,nil)", model, effort, err)
	}

	if _, _, err := ResolveSubscriptionModelTarget(raw, "antigravity", "does-not-exist", "", nil); !errors.Is(err, ErrInvalidModelTarget) {
		t.Fatalf("unknown model err = %v, want ErrInvalidModelTarget", err)
	}

	ultra := "ultra"
	if _, _, err := ResolveSubscriptionModelTarget(raw, "antigravity", "gemini-4-neon", "", &ultra); !errors.Is(err, ErrInvalidReasoningEffort) {
		t.Fatalf("unsupported effort err = %v, want ErrInvalidReasoningEffort", err)
	}

	low := "low"
	if _, _, err := ResolveSubscriptionModelTarget(raw, "antigravity", "gemini-flash-no-effort", "", &low); !errors.Is(err, ErrInvalidReasoningEffort) {
		t.Fatalf("effort on no-effort model err = %v, want ErrInvalidReasoningEffort", err)
	}

	model, effort, err = ResolveSubscriptionModelTarget(raw, "antigravity", "gemini-flash-no-effort", "", nil)
	if err != nil || model != "gemini-flash-no-effort" || effort != "" {
		t.Fatalf("no-effort model = (%q,%q,%v), want (gemini-flash-no-effort,'',nil)", model, effort, err)
	}

	noCatalog := []byte(`[{"type":"antigravity","status":"ready","protocol":"acp","checked_at":"2026-12-08T00:00:00Z"}]`)
	model, effort, err = ResolveSubscriptionModelTarget(noCatalog, "antigravity", "gemini-4-neon", "", &xhigh)
	if err != nil || model != "gemini-4-neon" || effort != "xhigh" {
		t.Fatalf("uncataloged runtime = (%q,%q,%v), want (gemini-4-neon,xhigh,nil)", model, effort, err)
	}
}

func TestProjectStoredRuntimesProjectsContextWindowLinkAndFallbacks(t *testing.T) {
	rawDiag := []byte(`[
		{"type":"claude","status":"ready","protocol":"stream-json","checked_at":"2026-12-12T00:00:00Z","models":[
			{"id":"claude-sonnet-4-6","label":"Claude Sonnet 4.6","link":"subscription"},
			{"id":"claude-opus-4-6[1m]","label":"Claude Opus 4.6 1M","link":"subscription"},
			{"id":"claude-api-model","label":"Claude API","context_window":250000,"link":"api"}
		]},
		{"type":"codex","status":"ready","protocol":"app-server","checked_at":"2026-12-12T00:00:00Z","models":[
			{"id":"gpt-5.4","label":"GPT-5.4","context_window":400000,"link":"api"}
		],"health":{"overall_state":"unknown","trigger":"startup","model":{"state":"healthy","evidence":"catalog_available","failure_reason":"none","next":"none"},"communication":{"state":"unknown","evidence":"isolated_channel_only","failure_reason":"unknown","next":"verify_teamhub_channel_readiness"},"execution":{"state":"unknown","evidence":"insufficient_terminal_evidence","failure_reason":"unknown","next":"retry_isolated_default_execution_probe"},"files":{"state":"healthy","evidence":"scratch_round_trip","failure_reason":"none","next":"none"},"permissions":{"state":"healthy","evidence":"read_only_denial","failure_reason":"none","next":"none"}}},
		{"type":"pi","status":"ready","protocol":"rpc","checked_at":"2026-12-12T00:00:00Z","models":[
			{"id":"localmodels-lib-qwen3/Qwen3-32B","label":"Qwen3 32B","context_window":65536},
			{"id":"localmodels-lib-llama3/Llama3-8B","label":"Llama3 8B"}
		]}
	]`)
	localSnap := []byte(`{
		"available": true,
		"models": [
			{
				"pi_model": "localmodels-lib-qwen3/Qwen3-32B",
				"state": "loaded",
				"context_tokens": 65536,
				"effective_posture": {"context_tokens": 32768}
			},
			{
				"pi_model": "localmodels-lib-llama3/Llama3-8B",
				"state": "downloaded",
				"context_tokens": 16384
			}
		]
	}`)

	runtimes, err := projectStoredRuntimesWithLocalSnapshot(rawDiag, localSnap)
	if err != nil {
		t.Fatalf("projectStoredRuntimesWithLocalSnapshot err=%v", err)
	}
	if len(runtimes) != 3 {
		t.Fatalf("runtimes len = %d, want 3", len(runtimes))
	}

	byType := map[httpapi.LocalRuntimeType]httpapi.LocalComputerRuntime{}
	for _, rt := range runtimes {
		byType[rt.Type] = rt
	}

	codexHealth := byType[httpapi.LocalRuntimeTypeCodex].Health
	if codexHealth == nil || codexHealth.OverallState != httpapi.LocalRuntimeHealthStateUnknown || codexHealth.Execution.FailureReason != httpapi.LocalRuntimeHealthObservationFailureReasonUnknown {
		t.Fatalf("codex health projection = %+v", codexHealth)
	}

	claudeModels := byType[httpapi.LocalRuntimeTypeClaude].Models
	if len(claudeModels) != 3 {
		t.Fatalf("claude models = %+v", claudeModels)
	}
	if claudeModels[0].ContextWindow == nil || *claudeModels[0].ContextWindow != 200_000 ||
		claudeModels[0].Link == nil || *claudeModels[0].Link != "subscription" {
		t.Fatalf("claude sonnet fallback = %+v, want 200000 subscription", claudeModels[0])
	}
	if claudeModels[1].ContextWindow == nil || *claudeModels[1].ContextWindow != 1_000_000 ||
		claudeModels[1].Link == nil || *claudeModels[1].Link != "subscription" {
		t.Fatalf("claude 1m fallback = %+v, want 1000000 subscription", claudeModels[1])
	}
	if claudeModels[2].ContextWindow == nil || *claudeModels[2].ContextWindow != 250_000 ||
		claudeModels[2].Link == nil || *claudeModels[2].Link != "api" {
		t.Fatalf("claude api = %+v, want 250000 api", claudeModels[2])
	}

	codexModels := byType[httpapi.LocalRuntimeTypeCodex].Models
	if len(codexModels) != 1 || codexModels[0].ContextWindow == nil || *codexModels[0].ContextWindow != 400_000 ||
		codexModels[0].Link == nil || *codexModels[0].Link != "api" {
		t.Fatalf("codex model = %+v, want 400000 api", codexModels)
	}

	piModels := byType[httpapi.LocalRuntimeTypePi].Models
	if len(piModels) != 2 {
		t.Fatalf("pi models = %+v", piModels)
	}
	// Loaded Pi model prefers effective_posture.context_tokens (32768) over nominal 65536.
	if piModels[0].ContextWindow == nil || *piModels[0].ContextWindow != 32768 {
		t.Fatalf("pi loaded model = %+v, want effective posture 32768", piModels[0])
	}
	// Downloaded (non-loaded) Pi model falls back to nominal context_tokens (16384).
	if piModels[1].ContextWindow == nil || *piModels[1].ContextWindow != 16384 {
		t.Fatalf("pi downloaded model = %+v, want nominal 16384", piModels[1])
	}
}

func TestResolveSubscriptionModelTargetAcceptsDSHLegacyAliases(t *testing.T) {
	diagnostics := []byte(`[
		{
			"type": "dsh",
			"status": "ready",
			"models": [
				{
					"id": "deepseek-official/deepseek-flash",
					"is_default": true,
					"allowed_reasoning_effort": ["low", "high"],
					"default_reasoning_effort": "low"
				},
				{
					"id": "deepseek-official/deepseek-chat",
					"allowed_reasoning_effort": ["low", "high"],
					"default_reasoning_effort": "low"
				}
			]
		}
	]`)

	high := "high"
	for _, alias := range []string{
		"deepseek-official/deepseek-v4-flash",
		`["deepseek-official","deepseek-v4-flash"]`,
		"deepseek-v4-flash",
	} {
		model, effort, err := ResolveSubscriptionModelTarget(diagnostics, "dsh", alias, "", &high)
		if err != nil {
			t.Fatalf("ResolveSubscriptionModelTarget(%q) unexpected error: %v", alias, err)
		}
		if model != "deepseek-official/deepseek-flash" || effort != "high" {
			t.Fatalf("ResolveSubscriptionModelTarget(%q) = (%q, %q), want (deepseek-official/deepseek-flash, high)", alias, model, effort)
		}
	}

	if _, _, err := ResolveSubscriptionModelTarget(diagnostics, "dsh", "other-provider/deepseek-v4-flash", "", nil); err == nil {
		t.Fatal("expected ResolveSubscriptionModelTarget to reject mismatched provider alias")
	}

	resolvedEffort := resolveRegistrationReasoningEffort(diagnostics, "dsh", "deepseek-official/deepseek-v4-flash", nil)
	if resolvedEffort == nil || *resolvedEffort != "low" {
		t.Fatalf("resolveRegistrationReasoningEffort(legacy alias) = %v, want low", resolvedEffort)
	}

	// P2-2: After expanding a short legacy alias into its canonical catalog ID,
	// enforce the 120-character maximum model target cap.
	overlongProvider := strings.Repeat("p", 108)
	overlongDiagnostics := []byte(fmt.Sprintf(`[
		{
			"type": "dsh",
			"status": "ready",
			"models": [
				{
					"id": "%s/deepseek-flash",
					"is_default": true
				}
			]
		}
	]`, overlongProvider))
	if _, _, err := ResolveSubscriptionModelTarget(overlongDiagnostics, "dsh", "deepseek-v4-flash", "", nil); !errors.Is(err, ErrInvalidModelTarget) {
		t.Fatalf("expected ErrInvalidModelTarget when expanded DSH model ID exceeds 120 chars, got %v", err)
	}
}

func TestReloadPreservesConnectorDiagnostics(t *testing.T) {
	now := time.Now()
	row := storedLocalComputer("online", now)
	row.PluginInventory = []byte(`{"plugins":[
		{"id":"off","name":"Off","source":"local","enabled":false,"status":"disabled","channels":[
          {"id":"chat","name":"Chat","status":"disabled","capabilities":["text"]},
          {"id":"future","name":"Future","status":"new_state"},
          {"id":"other","name":"Other","capabilities":["future_capability"]}
        ]},
		{"id":"public","name":"Public","source":"local","enabled":true,"status":"discovered","connectors":[
			{"id":"read","name":"Read","transport":"http","status":"discovered","tool_count":1},
            {"id":"future","name":"Future","transport":"http","status":"ready","authorization":"new_state","tool_count":1},
            {"id":"other","name":"Other","transport":"stdio","status":"ready","authorization_attempt":"new_attempt","tool_count":1},
			{"id":"write","name":"Write","transport":"http","status":"authentication_required","authorization":"expired","authorization_attempt":"failed","has_saved_grant":true,"tool_count":0}
		]},
		{"id":"locked","name":"Locked","source":"local","enabled":false,"status":"error","error_code":"PLUGIN_CREDENTIALS_LOCKED"},
		{"id":"broken","name":"Broken","source":"local","enabled":false,"status":"error","error_code":"PLUGIN_PACKAGE_UNVERIFIED"}
	],"allow_unverified":false}`)
	item, listed, err := projectStoredLocalComputer(row, "tenant_1", now)
	if err != nil || !listed || item.LocalPlugins == nil || len(*item.LocalPlugins) != 4 {
		t.Fatalf("missing inventory after reload: %+v, %v", item.LocalPlugins, err)
	}
	plugins := *item.LocalPlugins
	if plugins[0].Status != "disabled" || plugins[0].Enabled || plugins[1].Status != "discovered" || plugins[1].Connectors == nil {
		t.Fatal("lost plugin diagnostics", plugins)
	}
	if plugins[2].ErrorCode == nil || *plugins[2].ErrorCode != "PLUGIN_CREDENTIALS_LOCKED" || plugins[3].ErrorCode == nil || *plugins[3].ErrorCode != "PLUGIN_PACKAGE_UNVERIFIED" {
		t.Fatal("lost plugin recovery diagnostics")
	}
	if channels := plugins[0].Channels; channels == nil || len(*channels) != 1 || (*channels)[0].Id != "chat" {
		t.Fatal("invalid channel projection", channels)
	}
	conns := *plugins[1].Connectors
	if len(conns) != 2 || conns[0].ToolCount != 1 || conns[1].ToolCount != 0 || conns[0].Status != "discovered" || conns[0].Authorization != nil || conns[1].Authorization == nil || *conns[1].Authorization != "expired" {
		t.Fatal("lost connector diagnostics", conns)
	}
	if c := conns[1]; c.AuthorizationAttempt == nil || *c.AuthorizationAttempt != "failed" || c.HasSavedGrant == nil || !*c.HasSavedGrant {
		t.Fatal("lost the authorization attempt or saved grant", c)
	}
}

func TestComputerPluginInventoryIsIndependentOfRuntimes(t *testing.T) {
	now := time.Now()
	row := storedLocalComputer("online", now)
	row.RuntimeDiagnostics = []byte(`[{"type":"acp","status":"not_installed","models":[]}]`)
	read := func() httpapi.LocalComputer {
		t.Helper()
		item, listed, err := projectStoredLocalComputer(row, "tenant_1", now)
		if err != nil || !listed {
			t.Fatalf("listed=%v err=%v", listed, err)
		}
		return item
	}
	if legacy := read(); legacy.LocalPlugins != nil || legacy.AllowUnverifiedPlugins != nil {
		t.Fatal("legacy Computer advertised a plugin inventory")
	}
	row.PluginInventory = []byte(`{"allow_unverified":false,"plugins":[{"id":"docs","name":"Docs","enabled":true,"source":"local","status":"ready","capabilities":["skill"],"skills":[{"name":"docs","description":"Read docs"}],"authorization_origins":["https://login.example.org"],"fingerprint":"abcdef","sign_in":"later","install":{"state":"later","packages":[]}}]}`)
	item := read()
	if len(item.Runtimes) != 0 || item.LocalPlugins == nil || len(*item.LocalPlugins) != 1 {
		t.Fatalf("unexpected Skill-only inventory: %+v", item)
	}
	skill := (*item.LocalPlugins)[0]
	if skill.AuthorizationOrigins == nil || len(*skill.AuthorizationOrigins) != 1 || (*skill.AuthorizationOrigins)[0] != "https://login.example.org" {
		t.Fatal("Computer reload lost the Skill authorization origin")
	}
	if skill.Id != "docs" || skill.Skills == nil || len(*skill.Skills) != 1 || skill.Fingerprint == nil || *skill.Fingerprint != "abcdef" {
		t.Fatalf("plugin=%+v", skill)
	}
	if skill.SignIn != nil || skill.Install != nil {
		t.Fatal("Computer reload passed on states this server does not know")
	}
	row.RuntimeDiagnostics = []byte(`[{"type":"pi","status":"ready","models":[]}]`)
	if pi := read(); len(pi.Runtimes) != 1 || pi.Runtimes[0].Type != "pi" || pi.LocalPlugins == nil || len(*pi.LocalPlugins) != 1 {
		t.Fatalf("inventory lost without ACP: %+v", pi)
	}
	row.PluginInventory = []byte(`{"plugins":[],"allow_unverified":false}`)
	empty := read()
	if empty.LocalPlugins == nil || *empty.LocalPlugins == nil || len(*empty.LocalPlugins) != 0 || empty.AllowUnverifiedPlugins == nil || *empty.AllowUnverifiedPlugins {
		t.Fatalf("missing explicit empty inventory: %+v", empty)
	}
}
