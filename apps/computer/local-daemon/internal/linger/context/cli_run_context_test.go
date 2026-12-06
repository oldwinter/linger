package lingercontext

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
)

const cliTestTokenA = "th_agent_" + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const cliTestTokenB = "th_agent_" + "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

type recordedRunTokenExchange struct {
	bootstrapToken string
	request        clicredential.RunTokenRequest
	issuedToken    string
}

func makeFakeRunToken(tag string) string {
	payload := base64.RawURLEncoding.EncodeToString([]byte(tag))
	sig := base64.RawURLEncoding.EncodeToString([]byte("sig-" + tag))
	return clicredential.RunTokenPrefix + payload + "." + sig
}

func cliTestStore(t *testing.T) (*clicredential.Store, *[]recordedRunTokenExchange) {
	t.Helper()
	store, err := clicredential.Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var recorded []recordedRunTokenExchange
	counter := 0
	store.SetRunTokenExchanger(func(_ context.Context, profile clicredential.Profile, bootstrapToken string, req clicredential.RunTokenRequest) (clicredential.IssuedRunToken, error) {
		mu.Lock()
		defer mu.Unlock()
		counter++
		tag := fmt.Sprintf("%d:%s:%s:%s:%s", counter, req.RunID, req.ContextKind, req.ContextID, bootstrapToken[len(bootstrapToken)-4:])
		runToken := makeFakeRunToken(tag)
		recorded = append(recorded, recordedRunTokenExchange{
			bootstrapToken: bootstrapToken,
			request:        req,
			issuedToken:    runToken,
		})
		return clicredential.IssuedRunToken{
			AccessToken: runToken,
			RunID:       req.RunID,
			ContextKind: req.ContextKind,
			ContextID:   req.ContextID,
			PolicyMode:  req.PolicyMode,
			ExpiresAt:   time.Now().UTC().Add(15 * time.Minute),
			Profile:     profile,
		}, nil
	})
	return store, &recorded
}

func putCLICredential(t *testing.T, store *clicredential.Store, token string, assignmentRevision uint64) {
	t.Helper()
	profile := clicredential.Profile{URL: "https://teamhub.example", TenantID: "tenant-one", AgentID: "agent-one"}
	if _, err := store.Put("tenant-one", "agent-one", profile, token, assignmentRevision); err != nil {
		t.Fatal(err)
	}
}

func readConfigDocument(t *testing.T, workspace string) cliConfigDocument {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(workspace, cliConfigFile))
	if err != nil {
		t.Fatal(err)
	}
	var document cliConfigDocument
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	return document
}

func TestParseCLIRunContext(t *testing.T) {
	content, scope, err := ParseCLIRunContext(json.RawMessage(`{"kind":"run.start"}`))
	if err != nil || string(content) != `{}` || scope != nil {
		t.Fatalf("absent field = %s, %+v, %v", content, scope, err)
	}
	content, scope, err = ParseCLIRunContext(json.RawMessage(`{"cli_run_context":{"run_id":"run_one","scope":{"kind":"room","id":"room-1"}}}`))
	if err != nil || string(content) != `{"run_id":"run_one"}` || scope == nil || scope.Kind != "room" || scope.ID != "room-1" {
		t.Fatalf("scoped object = %s, %+v, %v", content, scope, err)
	}
	for name, payload := range map[string]string{
		"null":           `{"cli_run_context":null}`,
		"array":          `{"cli_run_context":[]}`,
		"string":         `{"cli_run_context":"x"}`,
		"oversized":      `{"cli_run_context":{"pad":"` + strings.Repeat("x", 16*1024) + `"}}`,
		"scope kind":     `{"cli_run_context":{"scope":{"kind":"thread","id":"x"}}}`,
		"agent scope":    `{"cli_run_context":{"scope":{"kind":"agent","id":"x"}}}`,
		"scope id":       `{"cli_run_context":{"scope":{"kind":"room","id":"../x"}}}`,
		"scope null":     `{"cli_run_context":{"scope":null}}`,
		"scope not json": `{"cli_run_context":{"scope":"room"}}`,
	} {
		if _, _, err := ParseCLIRunContext(json.RawMessage(payload)); err == nil {
			t.Fatalf("%s was accepted", name)
		}
	}
}

func TestPrepareRunCLIWritesIsolatedRunTokenNotBootstrapCredential(t *testing.T) {
	store, exchanges := cliTestStore(t)
	putCLICredential(t, store, cliTestTokenA, 1)
	installation, err := store.Lookup("tenant-one", "agent-one")
	if err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	payload := json.RawMessage(`{"cli_run_context":{"run_id":"run_one","scope":{"kind":"task","id":"task-1"}}}`)
	prepared, err := PrepareRunCLIWithContext(context.Background(), workspace, "tenant-one", "agent-one", store, payload)
	if err != nil {
		t.Fatal(err)
	}
	if !prepared.CanRenew() {
		t.Fatalf("expected prepared Run CLI to be renewable: %+v", prepared)
	}
	document := readConfigDocument(t, workspace)
	profile := document.Profiles["runtime"]
	if document.Version != 1 || document.DefaultProfile != "runtime" || profile.TokenFile != cliTokenFileLocal ||
		profile.URL != "https://teamhub.example" || profile.TenantID != "tenant-one" || profile.AgentID != "agent-one" ||
		profile.Scope != (CLIScope{Kind: "task", ID: "task-1"}) {
		t.Fatalf("config = %+v", document)
	}
	if strings.Contains(profile.TokenFile, installation.CredentialPath) || filepath.IsAbs(profile.TokenFile) {
		t.Fatalf("token_file leaked bootstrap credential path: %s", profile.TokenFile)
	}
	tokenBytes, err := os.ReadFile(filepath.Join(workspace, cliTokenFile))
	if err != nil {
		t.Fatal(err)
	}
	token := strings.TrimSpace(string(tokenBytes))
	if !clicredential.ValidRunToken(token) {
		t.Fatalf("workspace token = %q, want valid th_run_*", token)
	}
	if strings.Contains(token, cliTestTokenA) || strings.HasPrefix(token, "th_agent_") {
		t.Fatalf("workspace token exposed bootstrap th_agent_* credential")
	}
	if len(*exchanges) != 1 || (*exchanges)[0].bootstrapToken != cliTestTokenA || (*exchanges)[0].issuedToken != token {
		t.Fatalf("exchanges = %+v", *exchanges)
	}
	runData, err := os.ReadFile(filepath.Join(workspace, cliRunFile))
	if err != nil || strings.TrimSpace(string(runData)) != `{"run_id":"run_one"}` {
		t.Fatalf("run.json = %q, %v", runData, err)
	}
	if runtime.GOOS != "windows" {
		for _, rel := range []string{cliConfigFile, cliTokenFile, cliRunFile} {
			info, err := os.Stat(filepath.Join(workspace, rel))
			if err != nil || info.Mode().Perm() != 0o600 {
				t.Fatalf("%s mode = %v, %v", rel, info, err)
			}
		}
	}
}

func TestPrepareRunCLILookAroundReadOnlySweepMintsRunToken(t *testing.T) {
	store, exchanges := cliTestStore(t)
	putCLICredential(t, store, cliTestTokenA, 1)
	workspace := t.TempDir()
	payload := json.RawMessage(`{"kind":"run.start","run_context":{"execution_run_ref":"la_run_42","policy_mode":"read_only_sweep"}}`)
	if err := PrepareRunCLI(workspace, "tenant-one", "agent-one", store, payload); err != nil {
		t.Fatal(err)
	}
	if len(*exchanges) != 1 {
		t.Fatalf("expected 1 exchange, got %d", len(*exchanges))
	}
	req := (*exchanges)[0].request
	if req.RunID != "la_run_42" || req.ContextKind != "look_around" || req.ContextID != "la_run_42" || req.PolicyMode != "read_only_sweep" {
		t.Fatalf("look around exchange request = %+v", req)
	}
	document := readConfigDocument(t, workspace)
	profile := document.Profiles["runtime"]
	if profile.TokenFile != cliTokenFileLocal || profile.Scope != (CLIScope{Kind: "look_around", ID: "la_run_42"}) {
		t.Fatalf("look around config = %+v", document)
	}
	tokenBytes, err := os.ReadFile(filepath.Join(workspace, cliTokenFile))
	if err != nil || !clicredential.ValidRunToken(strings.TrimSpace(string(tokenBytes))) {
		t.Fatalf("look around token = %q, %v", tokenBytes, err)
	}
}

func TestPrepareRunCLIRemovesFilesWithoutScope(t *testing.T) {
	store, _ := cliTestStore(t)
	putCLICredential(t, store, cliTestTokenA, 1)
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".teamhub", "cli"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{cliConfigFile, cliRunFile, cliTokenFile} {
		if err := os.WriteFile(filepath.Join(workspace, name), []byte("old"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := PrepareRunCLI(workspace, "tenant-one", "agent-one", store, json.RawMessage(`{"cli_run_context":{"run_id":"run_two"}}`)); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{cliConfigFile, cliRunFile, cliTokenFile} {
		if _, err := os.Lstat(filepath.Join(workspace, name)); !os.IsNotExist(err) {
			t.Fatalf("%s survived a Run without scope: %v", name, err)
		}
	}
}

func TestPrepareRunCLIRequiresInstalledCredentialForScopedRun(t *testing.T) {
	payload := json.RawMessage(`{"cli_run_context":{"scope":{"kind":"room","id":"room-1"}}}`)
	workspace := t.TempDir()
	emptyStore, _ := cliTestStore(t)
	err := PrepareRunCLI(workspace, "tenant-one", "agent-one", emptyStore, payload)
	if !errors.Is(err, clicredential.ErrNotInstalled) {
		t.Fatalf("error = %v, want ErrNotInstalled", err)
	}
	for _, name := range []string{cliConfigFile, cliTokenFile} {
		if _, err := os.Stat(filepath.Join(workspace, name)); !os.IsNotExist(err) {
			t.Fatalf("%s written without a credential: %v", name, err)
		}
	}
	if err := PrepareRunCLI(workspace, "tenant-one", "agent-one", nil, payload); !errors.Is(err, clicredential.ErrNotInstalled) {
		t.Fatalf("nil lookup error = %v", err)
	}
}

func TestPrepareRunCLIFailsClosedWhenExchangeFails(t *testing.T) {
	store, _ := cliTestStore(t)
	putCLICredential(t, store, cliTestTokenA, 1)
	store.SetRunTokenExchanger(func(context.Context, clicredential.Profile, string, clicredential.RunTokenRequest) (clicredential.IssuedRunToken, error) {
		return clicredential.IssuedRunToken{}, clicredential.ErrRunTokenExchangeFailed
	})
	workspace := t.TempDir()
	payload := json.RawMessage(`{"cli_run_context":{"run_id":"run_fail","scope":{"kind":"room","id":"room-1"}}}`)
	err := PrepareRunCLI(workspace, "tenant-one", "agent-one", store, payload)
	if !errors.Is(err, clicredential.ErrRunTokenExchangeFailed) {
		t.Fatalf("error = %v, want ErrRunTokenExchangeFailed", err)
	}
	for _, name := range []string{cliConfigFile, cliTokenFile, cliRunFile} {
		if _, statErr := os.Stat(filepath.Join(workspace, name)); !os.IsNotExist(statErr) {
			t.Fatalf("%s written despite exchange failure: %v", name, statErr)
		}
	}
}

func TestPrepareRunCLIRotationUsesNewBootstrapAndKeepsIsolatedTokenPath(t *testing.T) {
	store, exchanges := cliTestStore(t)
	putCLICredential(t, store, cliTestTokenA, 1)
	workspace := t.TempDir()
	payload := json.RawMessage(`{"cli_run_context":{"run_id":"run_one","scope":{"kind":"room","id":"room-1"}}}`)
	if err := PrepareRunCLI(workspace, "tenant-one", "agent-one", store, payload); err != nil {
		t.Fatal(err)
	}
	beforePath := readConfigDocument(t, workspace).Profiles["runtime"].TokenFile
	beforeToken, err := os.ReadFile(filepath.Join(workspace, cliTokenFile))
	if err != nil {
		t.Fatal(err)
	}
	putCLICredential(t, store, cliTestTokenB, 2)
	if err := PrepareRunCLI(workspace, "tenant-one", "agent-one", store, payload); err != nil {
		t.Fatal(err)
	}
	afterPath := readConfigDocument(t, workspace).Profiles["runtime"].TokenFile
	afterToken, err := os.ReadFile(filepath.Join(workspace, cliTokenFile))
	if err != nil {
		t.Fatal(err)
	}
	if beforePath != cliTokenFileLocal || afterPath != cliTokenFileLocal {
		t.Fatalf("token_file = %s -> %s, want %s", beforePath, afterPath, cliTokenFileLocal)
	}
	if string(beforeToken) == string(afterToken) {
		t.Fatalf("expected rotated exchange to refresh isolated th_run_* token")
	}
	if len(*exchanges) != 2 || (*exchanges)[0].bootstrapToken != cliTestTokenA || (*exchanges)[1].bootstrapToken != cliTestTokenB {
		t.Fatalf("exchanges = %+v", *exchanges)
	}
	if strings.Contains(string(afterToken), "th_agent_") {
		t.Fatalf("isolated token file leaked bootstrap token: %q", afterToken)
	}
}

func TestRenewRunCLITokenReplacesIsolatedTokenAtomically(t *testing.T) {
	store, exchanges := cliTestStore(t)
	putCLICredential(t, store, cliTestTokenA, 1)
	workspace := t.TempDir()
	payload := json.RawMessage(`{"cli_run_context":{"run_id":"run_long","scope":{"kind":"task","id":"task-9"}}}`)
	prepared, err := PrepareRunCLIWithContext(context.Background(), workspace, "tenant-one", "agent-one", store, payload)
	if err != nil {
		t.Fatal(err)
	}
	firstToken, err := os.ReadFile(filepath.Join(workspace, cliTokenFile))
	if err != nil {
		t.Fatal(err)
	}
	nextExpiry, err := RenewRunCLIToken(context.Background(), prepared, store)
	if err != nil {
		t.Fatal(err)
	}
	if nextExpiry.IsZero() {
		t.Fatal("expected non-zero renewed expiry")
	}
	secondToken, err := os.ReadFile(filepath.Join(workspace, cliTokenFile))
	if err != nil {
		t.Fatal(err)
	}
	if string(firstToken) == string(secondToken) || !clicredential.ValidRunToken(strings.TrimSpace(string(secondToken))) {
		t.Fatalf("renewed token = %q (previous %q)", secondToken, firstToken)
	}
	if len(*exchanges) != 2 {
		t.Fatalf("expected 2 exchanges, got %d", len(*exchanges))
	}
}

func TestPrepareRunCLIDoesNotFollowSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symbolic links need privileges on Windows")
	}
	store, _ := cliTestStore(t)
	putCLICredential(t, store, cliTestTokenA, 1)
	payload := json.RawMessage(`{"cli_run_context":{"run_id":"run_one","scope":{"kind":"room","id":"room-1"}}}`)

	outsideRun := filepath.Join(t.TempDir(), "outside.json")
	if err := os.WriteFile(outsideRun, []byte("keep-run"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideToken := filepath.Join(t.TempDir(), "outside-token")
	if err := os.WriteFile(outsideToken, []byte("keep-token"), 0o600); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, ".teamhub", "cli"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideRun, filepath.Join(workspace, cliRunFile)); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideToken, filepath.Join(workspace, cliTokenFile)); err != nil {
		t.Fatal(err)
	}
	if err := PrepareRunCLI(workspace, "tenant-one", "agent-one", store, payload); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(outsideRun); string(data) != "keep-run" {
		t.Fatalf("run.json symlink target was written: %q", data)
	}
	if data, _ := os.ReadFile(outsideToken); string(data) != "keep-token" {
		t.Fatalf("token symlink target was written: %q", data)
	}
	for _, rel := range []string{cliRunFile, cliTokenFile} {
		if info, err := os.Lstat(filepath.Join(workspace, rel)); err != nil || !info.Mode().IsRegular() {
			t.Fatalf("%s was not replaced by a regular file: %v", rel, err)
		}
	}

	linked := t.TempDir()
	external := t.TempDir()
	if err := os.MkdirAll(filepath.Join(external, "cli"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, filepath.Join(linked, ".teamhub")); err != nil {
		t.Fatal(err)
	}
	if err := PrepareRunCLI(linked, "tenant-one", "agent-one", store, payload); err == nil {
		t.Fatal("symlinked .teamhub was followed")
	}
	for _, rel := range []string{"config.json", "token"} {
		if _, err := os.Stat(filepath.Join(external, "cli", rel)); !os.IsNotExist(err) {
			t.Fatalf("%s escaped the workspace: %v", rel, err)
		}
	}
}
