package lingercontext

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"pgregory.net/rapid"
)

type propCLILookupOnly struct {
	bootstrapPath string
}

func (p propCLILookupOnly) Lookup(tenantID, agentID string) (clicredential.Installation, error) {
	return clicredential.Installation{
		CredentialPath: p.bootstrapPath,
		Profile: clicredential.Profile{
			URL:      "https://teamhub.example.test",
			TenantID: tenantID,
			AgentID:  agentID,
		},
	}, nil
}

type propCLIMockExchanger struct {
	bootstrapPath string
	nextToken     string
	nextExpiresAt time.Time
	failErr       error
	overrideKind  string
	overrideID    string
	requests      []clicredential.RunTokenRequest
}

func (m *propCLIMockExchanger) Lookup(tenantID, agentID string) (clicredential.Installation, error) {
	return clicredential.Installation{
		CredentialPath: m.bootstrapPath,
		Profile: clicredential.Profile{
			URL:      "https://teamhub.example.test",
			TenantID: tenantID,
			AgentID:  agentID,
		},
	}, nil
}

func (m *propCLIMockExchanger) ExchangeRunToken(_ context.Context, req clicredential.RunTokenRequest) (clicredential.IssuedRunToken, error) {
	m.requests = append(m.requests, req)
	if m.failErr != nil {
		return clicredential.IssuedRunToken{}, m.failErr
	}
	return clicredential.IssuedRunToken{
		AccessToken: m.nextToken,
		RunID:       req.RunID,
		ContextKind: m.overrideKind,
		ContextID:   m.overrideID,
		PolicyMode:  req.PolicyMode,
		ExpiresAt:   m.nextExpiresAt,
		Profile: clicredential.Profile{
			URL:      "https://teamhub.example.test",
			TenantID: req.TenantID,
			AgentID:  req.AgentID,
		},
	}, nil
}

func genPropCLIScopeID(t *rapid.T, label string) string {
	return rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9._:-]{0,20}`).Draw(t, label)
}

func genPropCLIRunToken(t *rapid.T, label string) string {
	a := rapid.StringMatching(`[A-Za-z0-9_-]{4,24}`).Draw(t, label+"_a")
	b := rapid.StringMatching(`[A-Za-z0-9_-]{4,24}`).Draw(t, label+"_b")
	return clicredential.RunTokenPrefix + a + "." + b
}

// Commit 1ca578d95: daemon-cli-run-context-isolated-token-materialization.
func TestPropertyParseRunContextMetadata1ca578d95(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		pad := func(s, label string) string {
			left := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(t, label+"_l")
			right := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(t, label+"_r")
			return left + s + right
		}

		var cliRunID, execRunRef, policyMode string
		if rapid.Bool().Draw(t, "has_cli_run_id") {
			cliRunID = pad(rapid.StringMatching(`[A-Za-z0-9_-]{1,24}`).Draw(t, "cli_id"), "cli_id")
		} else {
			cliRunID = rapid.SampledFrom([]string{"", "   ", "\t\n"}).Draw(t, "blank_cli_id")
		}
		if rapid.Bool().Draw(t, "has_exec_ref") {
			execRunRef = pad(rapid.StringMatching(`[A-Za-z0-9_-]{1,24}`).Draw(t, "exec_ref"), "exec_ref")
		} else {
			execRunRef = rapid.SampledFrom([]string{"", "  "}).Draw(t, "blank_exec_ref")
		}
		policyMode = pad(rapid.SampledFrom([]string{"", "default", "read_only_sweep", "custom"}).Draw(t, "pm"), "pm")

		payload, err := json.Marshal(map[string]any{
			"run_context": map[string]any{
				"execution_run_ref": execRunRef,
				"policy_mode":       policyMode,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		runContent, err := json.Marshal(map[string]any{
			"run_id": cliRunID,
		})
		if err != nil {
			t.Fatal(err)
		}

		got := parseRunContextMetadata(payload, runContent)
		wantRunID := strings.TrimSpace(cliRunID)
		if wantRunID == "" {
			wantRunID = strings.TrimSpace(execRunRef)
		}
		wantPolicy := strings.TrimSpace(policyMode)

		if got.runID != wantRunID || got.policyMode != wantPolicy {
			t.Fatalf("parseRunContextMetadata = %+v, want {runID:%q policyMode:%q}", got, wantRunID, wantPolicy)
		}
	})
}

// Commit 1ca578d95: daemon-cli-run-context-isolated-token-materialization.
func TestPropertyPrepareAndRenewRunCLIIsolation1ca578d95(t *testing.T) {
	t.Run("materialization_sweep_cleanup_and_renewal", func(t *testing.T) {
		baseRoot := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			workspaceDir, err := os.MkdirTemp(baseRoot, "ws-*")
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = os.RemoveAll(workspaceDir) }()

			tenantID := genPropCLIScopeID(t, "tenant")
			agentID := genPropCLIScopeID(t, "agent")
			bootstrapSentinel := "/private/daemon/bootstrap/th_agent_" + rapid.StringMatching(`[A-Za-z0-9]{16}`).Draw(t, "boot")
			issuedTok := genPropCLIRunToken(t, "tok1")
			renewedTok := genPropCLIRunToken(t, "tok2")
			exp1 := time.Now().UTC().Add(15 * time.Minute).Truncate(time.Second)
			exp2 := exp1.Add(15 * time.Minute)

			scenario := rapid.IntRange(0, 4).Draw(t, "scenario")
			switch scenario {
			case 0:
				// Scoped payload (room, task, or document).
				scopeKind := rapid.SampledFrom([]string{"room", "task", "document"}).Draw(t, "skind")
				scopeID := genPropCLIScopeID(t, "sid")
				cliRunID := ""
				if rapid.Bool().Draw(t, "set_cli_run_id") {
					cliRunID = genPropCLIScopeID(t, "cli_rid")
				}
				execRef := ""
				if rapid.Bool().Draw(t, "set_exec_ref") {
					execRef = genPropCLIScopeID(t, "exec_rid")
				}
				policyMode := rapid.SampledFrom([]string{"", "default", "read_only_sweep"}).Draw(t, "pm")

				cliCtx := map[string]any{
					"scope": map[string]string{"kind": scopeKind, "id": scopeID},
					"extra": "keep-me",
				}
				if cliRunID != "" {
					cliCtx["run_id"] = " " + cliRunID + " "
				}
				payload, err := json.Marshal(map[string]any{
					"cli_run_context": cliCtx,
					"run_context": map[string]any{
						"execution_run_ref": execRef,
						"policy_mode":       policyMode,
					},
				})
				if err != nil {
					t.Fatal(err)
				}

				mock := &propCLIMockExchanger{
					bootstrapPath: bootstrapSentinel,
					nextToken:     issuedTok,
					nextExpiresAt: exp1,
				}
				prepared, err := PrepareRunCLIWithContext(context.Background(), workspaceDir, tenantID, agentID, mock, payload)
				if err != nil {
					t.Fatalf("PrepareRunCLIWithContext scoped failed: %v", err)
				}
				if len(mock.requests) != 1 {
					t.Fatalf("exchange count = %d, want 1", len(mock.requests))
				}
				wantRunID := cliRunID
				if wantRunID == "" {
					wantRunID = execRef
				}
				if wantRunID == "" {
					wantRunID = "run_" + scopeKind + "_" + scopeID
				}
				wantPolicy := policyMode
				if wantPolicy == "" {
					wantPolicy = "default"
				}
				req := mock.requests[0]
				if req.TenantID != tenantID || req.AgentID != agentID || req.RunID != wantRunID ||
					req.ContextKind != scopeKind || req.ContextID != scopeID || req.PolicyMode != wantPolicy {
					t.Fatalf("exchange request = %+v, want runID=%q kind=%q id=%q policy=%q", req, wantRunID, scopeKind, scopeID, wantPolicy)
				}

				// Verify isolated token file contains ONLY issuedTok and never bootstrapSentinel.
				rawToken, err := os.ReadFile(filepath.Join(workspaceDir, cliTokenFile))
				if err != nil {
					t.Fatalf("read token file: %v", err)
				}
				if string(rawToken) != issuedTok+"\n" {
					t.Fatalf("token file = %q, want %q", string(rawToken), issuedTok+"\n")
				}
				if strings.Contains(string(rawToken), bootstrapSentinel) {
					t.Fatalf("token file leaked bootstrap sentinel")
				}

				// Verify config.json points strictly to relative token_file "token".
				rawCfg, err := os.ReadFile(filepath.Join(workspaceDir, cliConfigFile))
				if err != nil {
					t.Fatalf("read config.json: %v", err)
				}
				if strings.Contains(string(rawCfg), bootstrapSentinel) {
					t.Fatalf("config.json leaked bootstrap path: %s", string(rawCfg))
				}
				var cfg cliConfigDocument
				if err := json.Unmarshal(rawCfg, &cfg); err != nil {
					t.Fatalf("unmarshal config.json: %v", err)
				}
				prof := cfg.Profiles["runtime"]
				if prof.TokenFile != cliTokenFileLocal || prof.Scope.Kind != scopeKind || prof.Scope.ID != scopeID {
					t.Fatalf("config profile = %+v, want token_file=%q scope=(%q,%q)", prof, cliTokenFileLocal, scopeKind, scopeID)
				}

				// Verify run.json does NOT contain "scope".
				rawRun, err := os.ReadFile(filepath.Join(workspaceDir, cliRunFile))
				if err != nil {
					t.Fatalf("read run.json: %v", err)
				}
				var runDoc map[string]any
				if err := json.Unmarshal(rawRun, &runDoc); err != nil {
					t.Fatalf("unmarshal run.json: %v", err)
				}
				if _, hasScope := runDoc["scope"]; hasScope {
					t.Fatalf("run.json leaked scope field: %s", string(rawRun))
				}

				// Verify RenewRunCLIToken atomically replaces the isolated token.
				mock.nextToken = renewedTok
				mock.nextExpiresAt = exp2
				gotExp, err := RenewRunCLIToken(context.Background(), prepared, mock)
				if err != nil || !gotExp.Equal(exp2) {
					t.Fatalf("RenewRunCLIToken = (%v, %v), want %v", gotExp, err, exp2)
				}
				rawToken2, err := os.ReadFile(filepath.Join(workspaceDir, cliTokenFile))
				if err != nil || string(rawToken2) != renewedTok+"\n" {
					t.Fatalf("renewed token file = %q err=%v, want %q", string(rawToken2), err, renewedTok+"\n")
				}

				// Verify RenewRunCLIToken rejects an invalid token and keeps the previous valid token intact.
				mock.nextToken = "th_agent_" + strings.Repeat("Z", 43)
				if _, err := RenewRunCLIToken(context.Background(), prepared, mock); !errors.Is(err, clicredential.ErrRunTokenExchangeFailed) {
					t.Fatalf("RenewRunCLIToken with invalid token err=%v, want ErrRunTokenExchangeFailed", err)
				}
				rawToken3, err := os.ReadFile(filepath.Join(workspaceDir, cliTokenFile))
				if err != nil || string(rawToken3) != renewedTok+"\n" {
					t.Fatalf("invalid renewal corrupted token file: %q err=%v", string(rawToken3), err)
				}

			case 1:
				// Unscoped payload with run_context.policy_mode == "read_only_sweep" and non-empty run ID
				// must synthesize scope look_around and force PolicyMode == "read_only_sweep".
				runID := genPropCLIScopeID(t, "sweep_rid")
				payload, err := json.Marshal(map[string]any{
					"run_context": map[string]any{
						"execution_run_ref": " " + runID + " ",
						"policy_mode":       "read_only_sweep",
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				mock := &propCLIMockExchanger{
					bootstrapPath: bootstrapSentinel,
					nextToken:     issuedTok,
					nextExpiresAt: exp1,
				}
				prepared, err := PrepareRunCLIWithContext(context.Background(), workspaceDir, tenantID, agentID, mock, payload)
				if err != nil {
					t.Fatalf("PrepareRunCLIWithContext sweep failed: %v", err)
				}
				if len(mock.requests) != 1 {
					t.Fatalf("sweep exchange count = %d, want 1", len(mock.requests))
				}
				req := mock.requests[0]
				if req.ContextKind != "look_around" || req.ContextID != runID || req.PolicyMode != "read_only_sweep" || req.RunID != runID {
					t.Fatalf("sweep request = %+v", req)
				}
				if !prepared.CanRenew() {
					t.Fatalf("sweep PreparedRunCLI should be renewable: %+v", prepared)
				}
				rawCfg, err := os.ReadFile(filepath.Join(workspaceDir, cliConfigFile))
				if err != nil {
					t.Fatal(err)
				}
				var cfg cliConfigDocument
				if err := json.Unmarshal(rawCfg, &cfg); err != nil {
					t.Fatal(err)
				}
				if cfg.Profiles["runtime"].TokenFile != cliTokenFileLocal || cfg.Profiles["runtime"].Scope.Kind != "look_around" {
					t.Fatalf("sweep config profile = %+v", cfg.Profiles["runtime"])
				}

			case 2:
				// Unscoped non-sweep (or read_only_sweep with empty run ID) removes config.json, run.json, token
				// and makes zero exchanges.
				cliDir := filepath.Join(workspaceDir, cliDirectory)
				if err := os.MkdirAll(cliDir, 0o700); err != nil {
					t.Fatal(err)
				}
				for _, rel := range []string{cliConfigFile, cliRunFile, cliTokenFile} {
					if err := os.WriteFile(filepath.Join(workspaceDir, rel), []byte("stale\n"), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				pm := rapid.SampledFrom([]string{"", "default", "read_only_sweep"}).Draw(t, "unscoped_pm")
				execRef := ""
				if pm != "read_only_sweep" {
					execRef = genPropCLIScopeID(t, "unused_ref")
				}
				payload, err := json.Marshal(map[string]any{
					"run_context": map[string]any{
						"execution_run_ref": execRef,
						"policy_mode":       pm,
					},
				})
				if err != nil {
					t.Fatal(err)
				}
				mock := &propCLIMockExchanger{bootstrapPath: bootstrapSentinel, nextToken: issuedTok, nextExpiresAt: exp1}
				prepared, err := PrepareRunCLIWithContext(context.Background(), workspaceDir, tenantID, agentID, mock, payload)
				if err != nil {
					t.Fatalf("unscoped PrepareRunCLIWithContext failed: %v", err)
				}
				if len(mock.requests) != 0 || prepared.CanRenew() {
					t.Fatalf("unscoped run unexpectedly exchanged token: reqs=%d prepared=%+v", len(mock.requests), prepared)
				}
				for _, rel := range []string{cliConfigFile, cliRunFile, cliTokenFile} {
					if _, statErr := os.Lstat(filepath.Join(workspaceDir, rel)); !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("unscoped run left stale file %s (err=%v)", rel, statErr)
					}
				}

			case 3:
				// Exchanger returning an invalid token format fails closed without writing workspace CLI files.
				payload := json.RawMessage(`{"cli_run_context":{"scope":{"kind":"room","id":"room-1"}}}`)
				badTok := rapid.SampledFrom([]string{"", "th_agent_" + strings.Repeat("A", 43), "th_run_nodot", "not-a-token"}).Draw(t, "bad_tok")
				mock := &propCLIMockExchanger{bootstrapPath: bootstrapSentinel, nextToken: badTok, nextExpiresAt: exp1}
				if _, err := PrepareRunCLIWithContext(context.Background(), workspaceDir, tenantID, agentID, mock, payload); !errors.Is(err, clicredential.ErrRunTokenExchangeFailed) {
					t.Fatalf("bad token err=%v, want ErrRunTokenExchangeFailed", err)
				}
				for _, rel := range []string{cliConfigFile, cliRunFile, cliTokenFile} {
					if _, statErr := os.Lstat(filepath.Join(workspaceDir, rel)); !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("failed exchange wrote file %s", rel)
					}
				}

			default:
				// Credentials implementing only CLICredentialLookup (not CLIRunTokenExchanger) fail closed.
				payload := json.RawMessage(`{"cli_run_context":{"scope":{"kind":"task","id":"task-1"}}}`)
				if _, err := PrepareRunCLIWithContext(context.Background(), workspaceDir, tenantID, agentID, propCLILookupOnly{bootstrapPath: bootstrapSentinel}, payload); !errors.Is(err, clicredential.ErrRunTokenExchangeFailed) {
					t.Fatalf("lookup-only err=%v, want ErrRunTokenExchangeFailed", err)
				}
			}
		})
	})

	t.Run("symlink_escape_refused", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX symlink fixture")
		}
		baseRoot := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			workspaceDir, err := os.MkdirTemp(baseRoot, "symws-*")
			if err != nil {
				t.Fatal(err)
			}
			outsideDir, err := os.MkdirTemp(baseRoot, "outside-*")
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				_ = os.RemoveAll(workspaceDir)
				_ = os.RemoveAll(outsideDir)
			}()

			// Sentinel file inside outsideDir must never be touched or deleted.
			sentinel := filepath.Join(outsideDir, "token")
			if err := os.WriteFile(sentinel, []byte("outside-untouched\n"), 0o600); err != nil {
				t.Fatal(err)
			}

			if rapid.Bool().Draw(t, "symlink_top") {
				if err := os.Symlink(outsideDir, filepath.Join(workspaceDir, ".teamhub")); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.Mkdir(filepath.Join(workspaceDir, ".teamhub"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(outsideDir, filepath.Join(workspaceDir, cliDirectory)); err != nil {
					t.Fatal(err)
				}
			}

			var payload json.RawMessage
			if rapid.Bool().Draw(t, "scoped") {
				payload = json.RawMessage(`{"cli_run_context":{"scope":{"kind":"room","id":"room-1"}}}`)
			} else {
				payload = json.RawMessage(`{}`)
			}

			mock := &propCLIMockExchanger{
				nextToken:     genPropCLIRunToken(t, "symtok"),
				nextExpiresAt: time.Now().UTC().Add(time.Hour),
			}
			if _, err := PrepareRunCLIWithContext(context.Background(), workspaceDir, "tenant-1", "agent-1", mock, payload); err == nil {
				t.Fatalf("PrepareRunCLIWithContext followed symlink escape")
			}
			content, err := os.ReadFile(sentinel)
			if err != nil || string(content) != "outside-untouched\n" {
				t.Fatalf("outside sentinel modified through symlink: %q err=%v", string(content), err)
			}
		})
	})
}
