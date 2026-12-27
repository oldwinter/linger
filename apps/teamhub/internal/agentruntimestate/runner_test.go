package agentruntimestate

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestLocalComputerReadSkipsRetiredRuntimeInventoryAndDiagnostics(t *testing.T) {
	row := store.RuntimeLocalComputer{
		ComputerID: "mixed", RuntimeInventory: []byte(`["retired_acp","codex","legacy_cli","pi","hermes","opencode"]`),
		RuntimeDiagnostics: []byte(`[{"type":"retired_acp","protocol":"acp"},{"type":"codex","status":"ready"},{"type":"legacy_cli"},{"type":"pi","status":"not_installed"},{"type":"hermes","status":"ready"}]`),
		WorkspaceGrants:    []byte(`[]`),
	}
	got, err := localComputerFromRow(row)
	if err != nil {
		t.Fatal(err)
	}
	if string(got.Runtimes) != `["codex","pi","hermes","opencode"]` || string(got.RuntimeDiagnostics) != `[{"status":"ready","type":"codex"},{"status":"not_installed","type":"pi"},{"status":"ready","type":"hermes"}]` {
		t.Fatalf("unfiltered Computer: runtimes=%s diagnostics=%s", got.Runtimes, got.RuntimeDiagnostics)
	}
	if !strings.Contains(string(row.RuntimeInventory), "retired_acp") || !strings.Contains(string(row.RuntimeDiagnostics), "retired_acp") {
		t.Fatal("read changed the stored row")
	}
	row.RuntimeInventory = []byte(`["retired_acp"]`)
	row.RuntimeDiagnostics = []byte(`[{"type":"retired_acp"}]`)
	got, err = localComputerFromRow(row)
	if err != nil || string(got.Runtimes) != `[]` || string(got.RuntimeDiagnostics) != `[]` {
		t.Fatalf("retired-only Computer: %+v %v", got, err)
	}
}

func TestLocalComputerReadPreservesSupportedObservationFormats(t *testing.T) {
	for _, test := range []struct {
		name        string
		inventory   string
		diagnostics string
		wantRuntime string
		wantDiag    string
	}{
		{
			name: "dev Windows observation", inventory: `[{"type":"codex"}]`, diagnostics: `[]`,
			wantRuntime: `[{"type":"codex"}]`, wantDiag: `[]`,
		},
		{
			name:        "object inventory with retired runtimes",
			inventory:   `[{"type":"retired_acp","protocol":"acp"},{"type":"codex","version":"1"},{"type":"legacy_cli"},{"type":"pi"}]`,
			diagnostics: `[{"type":"retired_acp","protocol":"acp","runtime":{"legacy":true}},{"type":"codex","status":"ready"}]`,
			wantRuntime: `[{"type":"codex","version":"1"},{"type":"pi"}]`,
			wantDiag:    `[{"type":"codex","status":"ready"}]`,
		},
		{
			name: "legacy diagnostic runtime field", inventory: `["codex","claude","pi","retired_acp"]`,
			diagnostics: `[{"runtime":"retired_acp","status":"ready"},{"runtime":"codex","status":"ready"},{"runtime":"legacy_cli"},{"runtime":"claude","status":"not_installed"}]`,
			wantRuntime: `["codex","claude","pi"]`,
			wantDiag:    `[{"runtime":"codex","status":"ready"},{"runtime":"claude","status":"not_installed"}]`,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			row := store.RuntimeLocalComputer{
				ComputerID: "computer_runtime_freshness", Status: "online",
				Platform:         pgtype.Text{String: "win32", Valid: true},
				RuntimeInventory: []byte(test.inventory), RuntimeDiagnostics: []byte(test.diagnostics),
				WorkspaceGrants: []byte(`[]`),
			}
			got, err := localComputerFromRow(row)
			if err != nil {
				t.Fatalf("project Local Computer observation: %v", err)
			}
			if got.Platform != "win32" || got.Status != "online" ||
				!sameJSON(got.Runtimes, []byte(test.wantRuntime)) || !sameJSON(got.RuntimeDiagnostics, []byte(test.wantDiag)) {
				t.Fatalf("Local Computer projection: %+v", got)
			}
			if string(row.RuntimeInventory) != test.inventory || string(row.RuntimeDiagnostics) != test.diagnostics {
				t.Fatal("read changed the stored observation")
			}
		})
	}
}

func TestLocalComputerHeartbeatPreservesAndDetectsSandboxPassportChanges(t *testing.T) {
	diagWithout := []byte(`[{"type":"codex","status":"ready","health":{"overall_state":"healthy","trigger":"startup"}}]`)
	diagEnforced := []byte(`[{"type":"codex","status":"ready","health":{"overall_state":"healthy","trigger":"startup","sandbox_passport":{"backend":"seatbelt","enforced":true,"read_only_sweep":false,"network_mode":"loopback_only","writable_scope_labels":["workspace"],"denied_categories":["ssh_keys"],"git_gateway_repos":["oldwinter/linger"]}}}]`)
	diagDegraded := []byte(`[{"type":"codex","status":"ready","health":{"overall_state":"healthy","trigger":"startup","sandbox_passport":{"backend":"none","enforced":false,"read_only_sweep":false,"network_mode":"outbound_allowed","writable_scope_labels":[],"denied_categories":[],"git_gateway_repos":[],"degraded_reason":"unsupported_os"}}}]`)

	baseRow := store.RuntimeLocalComputer{
		ComputerID: "computer_passport", Status: "online",
		RuntimeInventory: []byte(`["codex"]`), WorkspaceGrants: []byte(`[]`),
		RuntimeDiagnostics: diagWithout,
	}
	enforcedRow := baseRow
	enforcedRow.RuntimeDiagnostics = diagEnforced
	degradedRow := baseRow
	degradedRow.RuntimeDiagnostics = diagDegraded

	got, err := localComputerFromRow(enforcedRow)
	if err != nil {
		t.Fatalf("localComputerFromRow(enforcedRow) err = %v", err)
	}
	if !strings.Contains(string(got.RuntimeDiagnostics), `"sandbox_passport"`) ||
		!strings.Contains(string(got.RuntimeDiagnostics), `"oldwinter/linger"`) {
		t.Fatalf("sandbox_passport lost during ActiveLocalRuntimeDiagnostics projection: %s", got.RuntimeDiagnostics)
	}
	changed, err := localComputerChanged(baseRow, enforcedRow)
	if err != nil || !changed {
		t.Fatalf("expected adding sandbox_passport to trigger change notification, changed=%v err=%v", changed, err)
	}
	changed, err = localComputerChanged(enforcedRow, degradedRow)
	if err != nil || !changed {
		t.Fatalf("expected sandbox_passport degradation to trigger change notification, changed=%v err=%v", changed, err)
	}
	changed, err = localComputerChanged(enforcedRow, enforcedRow)
	if err != nil || changed {
		t.Fatalf("expected identical sandbox_passport to not report spurious change, changed=%v err=%v", changed, err)
	}
}

func TestDaemonIdentityInUseMatchesOnlyTheDaemonIDIndex(t *testing.T) {
	held := fmt.Errorf("bind: %w", &pgconn.PgError{Code: "23505", ConstraintName: "local_computers_daemon_id_idx"})
	if !isDaemonIdentityInUse(held) {
		t.Fatal("a unique violation on the Daemon ID index was not recognized")
	}
	for _, err := range []error{
		&pgconn.PgError{Code: "23505", ConstraintName: "local_computers_pkey"},
		&pgconn.PgError{Code: "23514", ConstraintName: "local_computers_daemon_id_idx"},
		errors.New("unique violation"),
	} {
		if isDaemonIdentityInUse(err) {
			t.Fatalf("unrelated error matched: %v", err)
		}
	}
	if !errors.Is(ErrDaemonIdentityInUse, ErrConflict) {
		t.Fatal("a held Daemon Identity must surface as a conflict")
	}
}

func TestEnrollmentExchangeMatchesPKCEAndAuthCodeDigest(t *testing.T) {
	row := store.LocalComputerEnrollment{
		RedirectUri:           "http://127.0.0.1:43210/callback",
		CodeChallenge:         "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
		AuthorizationCodeHash: []byte("0123456789abcdef0123456789abcdef"),
	}
	valid := ConsumeLocalComputerEnrollmentInput{
		RedirectURI:           row.RedirectUri,
		CodeChallenge:         row.CodeChallenge,
		AuthorizationCodeHash: append([]byte(nil), row.AuthorizationCodeHash...),
	}
	if !enrollmentExchangeMatches(row, valid) {
		t.Fatal("expected exact match to succeed")
	}
	badRedirect := valid
	badRedirect.RedirectURI = "http://127.0.0.1:43211/callback"
	if enrollmentExchangeMatches(row, badRedirect) {
		t.Fatal("mismatched redirect_uri must fail")
	}
	badPKCE := valid
	badPKCE.CodeChallenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cX"
	if enrollmentExchangeMatches(row, badPKCE) {
		t.Fatal("mismatched PKCE code_challenge must fail")
	}
	badCode := valid
	badCode.AuthorizationCodeHash = []byte("0123456789abcdef0123456789abcde0")
	if enrollmentExchangeMatches(row, badCode) {
		t.Fatal("mismatched authorization code hash must fail")
	}
}
