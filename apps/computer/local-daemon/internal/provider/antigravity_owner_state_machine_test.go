package provider

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	testAgySlice2BHelperEnv    = "LINGER_TEST_AGY_SLICE2B_HELPER"
	testAgySlice2BStateFileEnv = "LINGER_TEST_AGY_SLICE2B_STATE_FILE"
)

type testSlice2BWrapperState struct {
	Token        string `json:"token"`
	EmptyCatalog bool   `json:"emptyCatalog"`
	ModelID      string `json:"modelId"`
	ModelName    string `json:"modelName"`
}

func init() {
	mode := os.Getenv(testAgySlice2BHelperEnv)
	if mode == "" {
		return
	}
	os.Exit(runSlice2BAgyHelper(mode, os.Args[1:]))
}

func runSlice2BAgyHelper(mode string, args []string) int {
	if len(args) == 1 && args[0] == "--version" {
		fmt.Println("agy 1.6.4")
		return 0
	}
	if len(args) == 0 || args[0] != "acp" {
		return 2
	}
	var geminiDir, logFile string
	for i := 1; i+1 < len(args); i += 2 {
		switch args[i] {
		case "--gemini-dir":
			geminiDir = args[i+1]
		case "--log-file":
			logFile = args[i+1]
		}
	}
	if logFile != "" {
		_ = os.WriteFile(logFile, []byte("init\n"), 0o600)
	}

	var state testSlice2BWrapperState
	if statePath := os.Getenv(testAgySlice2BStateFileEnv); statePath != "" {
		raw, err := os.ReadFile(statePath)
		if err != nil {
			return 6
		}
		if err := json.Unmarshal(raw, &state); err != nil {
			return 7
		}
	}
	if mode == "wrapper-state" && state.Token != "" && geminiDir != "" {
		appDataDir := filepath.Join(geminiDir, "antigravity-cli")
		_ = os.MkdirAll(appDataDir, 0o700)
		_ = os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(state.Token), 0o600)
	}

	decoder := json.NewDecoder(os.Stdin)
	apiKeyAuthed := false
	sessionSeq := 0
	for {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		err := decoder.Decode(&req)
		if errors.Is(err, io.EOF) {
			return 0
		}
		if err != nil {
			return 4
		}
		switch req.Method {
		case "initialize":
			resp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"protocolVersion": 1},
			})
			fmt.Println(string(resp))
		case "authenticate":
			methodID, _ := req.Params["methodId"].(string)
			if mode == "reject-oauth-apikey-empty" && methodID == "gemini-api-key" {
				apiKeyAuthed = true
				resp, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{},
				})
				fmt.Println(string(resp))
				continue
			}
			resp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error":   map[string]any{"code": -32000, "message": "Authentication required"},
			})
			fmt.Println(string(resp))
		case "session/new":
			if mode == "reject-oauth-apikey-empty" && !apiKeyAuthed {
				resp, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32000, "message": "Authentication required"},
				})
				fmt.Println(string(resp))
				continue
			}
			sessionSeq++
			sessionID := fmt.Sprintf("slice2b-session-%d", sessionSeq)
			if mode == "reject-oauth-apikey-empty" || state.EmptyCatalog {
				resp, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId":     sessionID,
						"configOptions": []any{},
					},
				})
				fmt.Println(string(resp))
				continue
			}
			modelID := state.ModelID
			if modelID == "" {
				modelID = "gemini-pro"
			}
			modelName := state.ModelName
			if modelName == "" {
				modelName = "Gemini Pro"
			}
			resp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"sessionId": sessionID,
					"configOptions": []any{
						map[string]any{
							"id":           "model",
							"category":     "model",
							"currentValue": modelID,
							"options": []any{
								map[string]any{"value": modelID, "name": modelName},
							},
						},
					},
				},
			})
			fmt.Println(string(resp))
		default:
			resp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error":   map[string]any{"code": -32601, "message": "method not found"},
			})
			fmt.Println(string(resp))
		}
	}
}

func makeSlice2BOAuthToken(t *testing.T, sub, email string) (string, localworkspace.AntigravityPublicIdentity) {
	t.Helper()
	header := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claims := fmt.Sprintf(`{"sub":%q,"email":%q}`, sub, email)
	payload := base64.RawURLEncoding.EncodeToString([]byte(claims))
	raw := fmt.Sprintf(`{"access_token":"ya29.%s","refresh_token":"1//%s","id_token":"%s.%s.sig","token_type":"Bearer"}`, sub, sub, header, payload)
	identity, ok := localworkspace.ParseAntigravityPublicIdentity([]byte(raw))
	if !ok || identity.AccountKeyHash == "" {
		t.Fatalf("failed to parse test oauth identity for %s", email)
	}
	return raw, identity
}

func writeSlice2BWrapperState(t *testing.T, path string, state testSlice2BWrapperState) {
	t.Helper()
	encoded, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestSlice2BCustomWrapperLoginSwitchToBWithEmptyCatalogFailsClosed proves R2 P1 #1:
// When a custom wrapper script and host credentials stay unchanged, its independent
// file login switches from Account A to Account B, and B returns an empty catalog,
// Account A's metadata is never reused as confirmation, Account A's LKG cache is
// purged from memory and disk, and Account B never receives Account A's cached models.
func TestSlice2BCustomWrapperLoginSwitchToBWithEmptyCatalogFailsClosed(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell wrapper script test")
	}
	selfBin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "operation-tmp")
	stateFile := filepath.Join(root, "wrapper-state.json")
	wrapperPath := filepath.Join(root, "custom-agy-wrapper")
	cachePath := filepath.Join(root, "runtime-catalog-lkg.json")

	tokenHost, _ := makeSlice2BOAuthToken(t, "sub-host", "host@example.com")
	tokenA, idA := makeSlice2BOAuthToken(t, "sub-wrapper-a", "acct-a@example.com")
	tokenB, idB := makeSlice2BOAuthToken(t, "sub-wrapper-b", "acct-b@example.com")

	env := map[string]string{
		"HOME":                     home,
		"XDG_CONFIG_HOME":          filepath.Join(home, ".config"),
		"APPDATA":                  filepath.Join(home, "AppData", "Roaming"),
		"PATH":                     "/usr/bin:/bin",
		testAgySlice2BHelperEnv:    "wrapper-state",
		testAgySlice2BStateFileEnv: stateFile,
	}
	hostDir := localworkspace.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(tokenHost), 0o600); err != nil {
		t.Fatal(err)
	}

	wrapperScript := fmt.Sprintf("#!/bin/sh\nexec %q \"$@\"\n", selfBin)
	if err := os.WriteFile(wrapperPath, []byte(wrapperScript), 0o700); err != nil {
		t.Fatal(err)
	}
	writeSlice2BWrapperState(t, stateFile, testSlice2BWrapperState{
		Token:     tokenA,
		ModelID:   "account-a-only-model",
		ModelName: "Account A Only Model",
	})

	discOpts := DiscoveryOptions{
		Runtimes:              []string{"antigravity"},
		ConfiguredPaths:       map[string]string{"antigravity": wrapperPath},
		ConfiguredPathSources: map[string]string{"antigravity": "env"},
		TempBase:              tempBase,
		Environment:           env,
		Timeout:               10 * time.Second,
	}

	initial, err := Discover(context.Background(), discOpts)
	if err != nil {
		t.Fatal(err)
	}
	if len(initial.Diagnostics) != 1 || initial.Diagnostics[0].Status != "ready" {
		t.Fatalf("initial Discover = %+v, want ready antigravity", initial.Diagnostics)
	}
	initDiag := initial.Diagnostics[0]
	if initDiag.AccountKeyHash != idA.AccountKeyHash || initDiag.AccountEmail != "acct-a@example.com" {
		t.Fatalf("initial identity = (%q, %q), want (%q, acct-a@example.com)", initDiag.AccountKeyHash, initDiag.AccountEmail, idA.AccountKeyHash)
	}
	if len(initDiag.Models) != 1 || initDiag.Models[0].ID != "account-a-only-model" {
		t.Fatalf("initial models = %+v, want account-a-only-model", initDiag.Models)
	}

	cache := NewAntigravityLKGCache(cachePath)
	if !cache.SaveFromDiagnostic(initDiag) {
		t.Fatal("SaveFromDiagnostic(Account A) = false, want true")
	}
	if _, ok := cache.Snapshot("antigravity"); !ok {
		t.Fatal("expected Account A LKG snapshot before switch")
	}

	// Switch ONLY the wrapper's independent file login to Account B with an empty
	// catalog. Wrapper script path/bytes and host credentials remain untouched.
	writeSlice2BWrapperState(t, stateFile, testSlice2BWrapperState{
		Token:        tokenB,
		EmptyCatalog: true,
	})

	owner := NewLocalAntigravityOwnerCoordinator(cache, initial.Diagnostics)
	refreshCh := make(chan string, 1)
	refreshCh <- "antigravity"

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	var (
		mu       sync.Mutex
		observed []DiscoveryResult
	)
	monErr := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               initial,
		Discovery:             discOpts,
		RefreshInterval:       time.Hour,
		FullRefreshEveryTicks: 1,
		ReadyRefreshInterval:  time.Hour,
		RefreshRuntime:        refreshCh,
		CatalogLKGCache:       cache,
		AntigravityOwner:      owner,
		OnChanged: func(next DiscoveryResult) error {
			mu.Lock()
			observed = append(observed, next)
			mu.Unlock()
			cancel()
			return nil
		},
	})
	if !errors.Is(monErr, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics err = %v, want context.Canceled", monErr)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(observed) == 0 {
		t.Fatal("expected monitor to emit fail-closed update on custom wrapper A -> B empty catalog switch")
	}
	last := observed[len(observed)-1]
	if len(last.Diagnostics) != 1 {
		t.Fatalf("last diagnostics = %+v, want 1 entry", last.Diagnostics)
	}
	diagB := last.Diagnostics[0]
	if diagB.Status != "error" {
		t.Fatalf("wrapper switch B empty catalog status = %q, want error (must fail closed without reusing A): %+v", diagB.Status, diagB)
	}
	if len(diagB.Models) != 0 {
		t.Fatalf("wrapper switch B leaked models = %+v, want 0", diagB.Models)
	}
	if diagB.AccountKeyHash != idB.AccountKeyHash || !diagB.AccountIdentityKnown || diagB.AccountEmail != "" {
		t.Fatalf("wrapper switch B identity = (hash=%q, known=%v, email=%q), want (hash=%q, known=true, cleared wire email)",
			diagB.AccountKeyHash, diagB.AccountIdentityKnown, diagB.AccountEmail, idB.AccountKeyHash)
	}
	if _, ok := cache.Snapshot("antigravity"); ok {
		t.Fatal("expected Account A LKG cache entry to be purged in memory after wrapper switch to B")
	}
	reloaded := NewAntigravityLKGCache(cachePath)
	if _, ok := reloaded.Snapshot("antigravity"); ok {
		t.Fatal("expected Account A LKG cache entry to be purged on disk after wrapper switch to B")
	}
}

// TestSlice2BColdStartupRejectedOAuthToAPIKeyEmptyCatalogFailsClosed proves R2 P1 #2:
// On cold startup with persisted Account A in LKG and a still-readable OAuth A file
// on disk, when ACP rejects OAuth and selects gemini-api-key with an empty catalog,
// discovery preserves API-key provenance and fails closed while purging persisted A.
func TestSlice2BColdStartupRejectedOAuthToAPIKeyEmptyCatalogFailsClosed(t *testing.T) {
	selfBin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	canonicalSelf, err := canonicalExecutable(selfBin)
	if err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	home := filepath.Join(root, "home")
	tempBase := filepath.Join(root, "operation-tmp")
	cachePath := filepath.Join(root, "runtime-catalog-lkg.json")

	tokenA, idA := makeSlice2BOAuthToken(t, "sub-cold-a", "cold-a@example.com")
	env := map[string]string{
		"HOME":                  home,
		"XDG_CONFIG_HOME":       filepath.Join(home, ".config"),
		"APPDATA":               filepath.Join(home, "AppData", "Roaming"),
		"PATH":                  filepath.Dir(selfBin),
		"GEMINI_API_KEY":        "test-slice2b-api-key",
		testAgySlice2BHelperEnv: "reject-oauth-apikey-empty",
	}
	hostDir := localworkspace.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(hostDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(tokenA), 0o600); err != nil {
		t.Fatal(err)
	}

	// Pre-populate persisted LKG on disk for Account A.
	seedCache := NewAntigravityLKGCache(cachePath)
	if !seedCache.SaveFromDiagnostic(RuntimeDiagnostic{
		Type:                   "antigravity",
		Status:                 "ready",
		Version:                "1.6.4",
		ExecutablePath:         canonicalSelf,
		EntryPath:              selfBin,
		AccountKeyHash:         idA.AccountKeyHash,
		AccountEmail:           "cold-a@example.com",
		AccountIdentityKnown:   true,
		AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
		Models:                 []RuntimeModel{{ID: "persisted-a-model", Label: "Persisted A Model"}},
	}) {
		t.Fatal("seed SaveFromDiagnostic(Account A) = false, want true")
	}

	// Simulate cold daemon startup reloading persisted Account A from disk.
	coldCache := NewAntigravityLKGCache(cachePath)
	if _, ok := coldCache.Snapshot("antigravity"); !ok {
		t.Fatal("cold startup cache failed to reload persisted Account A")
	}

	result, err := Discover(context.Background(), DiscoveryOptions{
		Runtimes:        []string{"antigravity"},
		ConfiguredPaths: map[string]string{"antigravity": selfBin},
		TempBase:        tempBase,
		Environment:     env,
		Timeout:         10 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Diagnostics) != 1 {
		t.Fatalf("Discover diagnostics = %+v, want 1 entry", result.Diagnostics)
	}
	diag := result.Diagnostics[0]
	if diag.Status != "error" {
		t.Fatalf("cold startup API-key empty catalog status = %q, want error: %+v", diag.Status, diag)
	}
	if diag.AntigravityLoginSource != localworkspace.AntigravityStorageAPIKey {
		t.Fatalf("AntigravityLoginSource = %q, want %q", diag.AntigravityLoginSource, localworkspace.AntigravityStorageAPIKey)
	}
	if !diag.AccountIdentityKnown || diag.AccountKeyHash != "" || diag.AccountEmail != "" {
		t.Fatalf("API-key empty catalog identity = (known=%v, hash=%q, email=%q), want (true, \"\", \"\")",
			diag.AccountIdentityKnown, diag.AccountKeyHash, diag.AccountEmail)
	}

	reconciled, applied := coldCache.ReconcileAntigravityDiagnostic(diag, env, "")
	if applied || reconciled.Status != "error" || len(reconciled.Models) != 0 {
		t.Fatalf("ReconcileAntigravityDiagnostic = (applied=%v, status=%q, models=%+v), want fail-closed error with 0 models",
			applied, reconciled.Status, reconciled.Models)
	}
	if _, ok := coldCache.Snapshot("antigravity"); ok {
		t.Fatal("expected persisted Account A to be purged in memory after rejected OAuth -> API-key empty catalog")
	}
	reloaded := NewAntigravityLKGCache(cachePath)
	if _, ok := reloaded.Snapshot("antigravity"); ok {
		t.Fatal("expected persisted Account A to be purged on disk after rejected OAuth -> API-key empty catalog")
	}
}

// TestSlice2BCachedObservationAndInconclusiveIdentityGuards proves R2 P2 #3:
//  1. Cached ready with 0 models and cached timeout with stale identity are rejected
//     by ApplyFallback and ReconcileAntigravityDiagnostic without serving fallback or
//     mutating live LKG entries.
//  2. PreserveInconclusiveIdentity never splices live Account B identity onto unbound
//     or inconclusive Account A models.
//  3. Blank-hash timeout across a host identity shift never serves cached A from LKG
//     or retains host-following A.
func TestSlice2BCachedObservationAndInconclusiveIdentityGuards(t *testing.T) {
	root := t.TempDir()
	agyBin := filepath.Join(root, "agy")
	if err := os.WriteFile(agyBin, []byte("\x7fELF-fake-agy-binary\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	canonicalBin, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		t.Fatal(err)
	}
	hashA := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	hashB := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	t.Run("cached_ready_zero_models_and_cached_timeout_stale_identity", func(t *testing.T) {
		cache := NewAntigravityLKGCache(filepath.Join(t.TempDir(), "lkg.json"))
		if !cache.SaveFromDiagnostic(RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "ready",
			Version:        "1.6.4",
			ExecutablePath: canonicalBin,
			EntryPath:      agyBin,
			AccountKeyHash: hashB,
			Models:         []RuntimeModel{{ID: "model-b"}},
		}) {
			t.Fatal("SaveFromDiagnostic(B) failed")
		}

		cachedReadyZero := RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "ready",
			Version:                  "1.6.4",
			ExecutablePath:           canonicalBin,
			EntryPath:                agyBin,
			AccountKeyHash:           hashB,
			AccountObservationCached: true,
			Models:                   nil,
		}
		if out, applied := cache.ApplyFallback(cachedReadyZero, hashB); applied || len(out.Models) != 0 {
			t.Fatalf("ApplyFallback(cached ready 0 models) = (applied=%v, models=%+v), want false/0", applied, out.Models)
		}
		if out, applied := cache.ReconcileAntigravityDiagnostic(cachedReadyZero, nil, hashB); applied || len(out.Models) != 0 {
			t.Fatalf("Reconcile(cached ready 0 models) = (applied=%v, models=%+v), want false/0", applied, out.Models)
		}

		cachedTimeoutStaleA := RuntimeDiagnostic{
			Type:                     "antigravity",
			Status:                   "error",
			Version:                  "1.6.4",
			ExecutablePath:           canonicalBin,
			EntryPath:                agyBin,
			AccountKeyHash:           hashA,
			AccountObservationCached: true,
			authProbeTimedOut:        true,
			Error:                    &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}
		if out, applied := cache.ApplyFallback(cachedTimeoutStaleA, hashA); applied || out.Status != "error" {
			t.Fatalf("ApplyFallback(cached timeout stale A) = (applied=%v, status=%q), want false/error", applied, out.Status)
		}
		if out, applied := cache.ReconcileAntigravityDiagnostic(cachedTimeoutStaleA, nil, hashB); applied || out.Status != "error" {
			t.Fatalf("Reconcile(cached timeout stale A) = (applied=%v, status=%q), want false/error", applied, out.Status)
		}
		// Live Account B in LKG must NOT have been wiped by cached stale A diagnostics.
		snap, ok := cache.Snapshot("antigravity")
		if !ok || snap.Key.AccountKeyHash != hashB {
			t.Fatalf("LKG snapshot after cached diagnostics = (%+v, %v), want preserved hashB", snap, ok)
		}
	})

	t.Run("inconclusive_unbound_A_models_never_merged_with_live_B_identity", func(t *testing.T) {
		prevUnboundA := RuntimeDiagnostic{
			Type:                        "antigravity",
			Status:                      "ready",
			Version:                     "1.6.4",
			ExecutablePath:              canonicalBin,
			AccountIdentityKnown:        false,
			AccountIdentityInconclusive: true,
			Models:                      []RuntimeModel{{ID: "unbound-a-model"}},
		}
		currErrorB := RuntimeDiagnostic{
			Type:                        "antigravity",
			Status:                      "error",
			Version:                     "1.6.4",
			ExecutablePath:              canonicalBin,
			AccountKeyHash:              hashB,
			AccountEmail:                "b@example.com",
			AccountIdentityInconclusive: true,
			Error:                       &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}
		currErrorB.PreserveInconclusiveIdentity(prevUnboundA)
		if currErrorB.Status != "error" || len(currErrorB.Models) != 0 {
			t.Fatalf("PreserveInconclusiveIdentity leaked unbound A models into live B error: %+v", currErrorB)
		}

		currReadyBNoModels := RuntimeDiagnostic{
			Type:                        "antigravity",
			Status:                      "ready",
			Version:                     "1.6.4",
			ExecutablePath:              canonicalBin,
			AccountKeyHash:              hashB,
			AccountEmail:                "b@example.com",
			AccountIdentityInconclusive: true,
		}
		currReadyBNoModels.PreserveInconclusiveIdentity(prevUnboundA)
		if len(currReadyBNoModels.Models) != 0 {
			t.Fatalf("PreserveInconclusiveIdentity spliced unbound A models onto live B: %+v", currReadyBNoModels)
		}
	})

	t.Run("blank_hash_timeout_across_host_identity_shift_fails_closed", func(t *testing.T) {
		cache := NewAntigravityLKGCache(filepath.Join(t.TempDir(), "lkg-shift.json"))
		initialDiag := RuntimeDiagnostic{
			Type:                           "antigravity",
			Status:                         "ready",
			Version:                        "1.6.4",
			ExecutablePath:                 canonicalBin,
			EntryPath:                      agyBin,
			AccountKeyHash:                 hashA,
			AccountEmail:                   "a@example.com",
			AccountIdentityKnown:           true,
			AntigravityLoginSource:         localworkspace.AntigravityStorageFileStore,
			AntigravityObservedFingerprint: "fp-host-a",
			Models:                         []RuntimeModel{{ID: "model-a"}},
		}
		if !cache.SaveFromDiagnostic(initialDiag) {
			t.Fatal("SaveFromDiagnostic(A) failed")
		}
		initial := DiscoveryResult{
			Diagnostics:   []RuntimeDiagnostic{initialDiag},
			Installations: map[string]RuntimeDiagnostic{"antigravity": initialDiag},
		}

		var currentFP atomic.Value
		currentFP.Store("fp-host-a")
		owner := NewLocalAntigravityOwnerCoordinator(cache, initial.Diagnostics)

		refreshCh := make(chan string, 1)
		refreshCh <- "antigravity"

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var got DiscoveryResult
		monErr := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       time.Hour,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  time.Hour,
			RefreshRuntime:        refreshCh,
			CatalogLKGCache:       cache,
			AntigravityOwner:      owner,
			AntigravityCredentialFingerprint: func(map[string]string) string {
				fp, _ := currentFP.Load().(string)
				return fp
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				// Host identity shifts mid-probe while the probe returns a blank-hash timeout.
				currentFP.Store("fp-host-b")
				timeoutDiag := RuntimeDiagnostic{
					Type:              "antigravity",
					Status:            "error",
					Version:           "1.6.4",
					ExecutablePath:    canonicalBin,
					EntryPath:         agyBin,
					authProbeTimedOut: true,
					Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "probe timed out"},
				}
				return DiscoveryResult{
					Diagnostics:   []RuntimeDiagnostic{timeoutDiag},
					Installations: map[string]RuntimeDiagnostic{},
				}, nil
			},
			OnChanged: func(next DiscoveryResult) error {
				got = next
				cancel()
				return nil
			},
		})
		if !errors.Is(monErr, context.Canceled) {
			t.Fatalf("MonitorRuntimeDiagnostics err = %v, want context.Canceled", monErr)
		}
		if len(got.Diagnostics) != 1 || got.Diagnostics[0].Status != "error" || len(got.Diagnostics[0].Models) != 0 {
			t.Fatalf("blank-hash timeout across host shift leaked cached A: %+v", got.Diagnostics)
		}
	})
}

// TestSlice2BPluginInventoryPreservedAcrossProviderPaths verifies PluginInventory
// and AntigravitySourceOwnerGen survive every copy, filter, retention, LKG, and
// monitor merge path without being dropped.
func TestSlice2BPluginInventoryPreservedAcrossProviderPaths(t *testing.T) {
	plugins := &wire.PluginInventory{
		AllowUnverified: true,
		Plugins:         []wire.PluginDiagnostic{{ID: "dsh", SignIn: "signed_in"}},
	}
	baseDiag := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		Version:        "1.6.4",
		ExecutablePath: "/bin/agy",
		AccountEmail:   "a@example.com",
		Models:         []RuntimeModel{{ID: "gemini-pro"}},
	}
	base := DiscoveryResult{
		Diagnostics:                  []RuntimeDiagnostic{baseDiag},
		Installations:                map[string]RuntimeDiagnostic{"antigravity": baseDiag},
		PluginInventory:              plugins,
		AntigravitySourceOwnerGen:    7,
		HasAntigravitySourceOwnerGen: true,
	}

	if got := base.WithDiagnostics(base.Diagnostics); !reflect.DeepEqual(got.PluginInventory, plugins) || got.AntigravitySourceOwnerGen != 7 || !got.HasAntigravitySourceOwnerGen {
		t.Fatalf("WithDiagnostics dropped metadata: %+v", got)
	}
	if got := withAntigravityObservationCached(base, true); !reflect.DeepEqual(got.PluginInventory, plugins) || got.AntigravitySourceOwnerGen != 7 {
		t.Fatalf("withAntigravityObservationCached dropped metadata: %+v", got)
	}
	if got := withRuntimeDiagnostics(base, base.Diagnostics, []string{"antigravity"}); !reflect.DeepEqual(got.PluginInventory, plugins) || got.AntigravitySourceOwnerGen != 7 {
		t.Fatalf("withRuntimeDiagnostics dropped metadata: %+v", got)
	}

	partial := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{{
			Type:           "codex",
			Status:         "ready",
			ExecutablePath: "/bin/codex",
		}},
		Installations: map[string]RuntimeDiagnostic{"codex": {Type: "codex", Status: "ready", ExecutablePath: "/bin/codex"}},
	}
	merged := MergeDiscoveryResult(base, partial.Diagnostics)
	if !reflect.DeepEqual(merged.PluginInventory, plugins) {
		t.Fatalf("MergeDiscoveryResult dropped PluginInventory: %+v", merged.PluginInventory)
	}

	timeoutNext := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{{
			Type:              "antigravity",
			Status:            "error",
			Version:           "1.6.4",
			ExecutablePath:    "/bin/agy",
			authProbeTimedOut: true,
			Error:             &DiagnosticError{Code: RuntimeErrorCodeCatalogTimeout, Message: "timeout"},
		}},
		PluginInventory: plugins,
	}
	if retained := retainReadyRuntimesDuringTransientFailures(base, base, timeoutNext, map[string]int{}, false); !reflect.DeepEqual(retained.PluginInventory, plugins) {
		t.Fatalf("retainReadyRuntimesDuringTransientFailures dropped PluginInventory: %+v", retained.PluginInventory)
	}

	incNext := DiscoveryResult{
		Diagnostics: []RuntimeDiagnostic{{
			Type:                        "antigravity",
			Status:                      "error",
			Version:                     "1.6.4",
			ExecutablePath:              "/bin/agy",
			AccountIdentityInconclusive: true,
		}},
		PluginInventory: plugins,
	}
	if retained := retainReadyRuntimesDuringInconclusiveProbes(base, base, incNext); !reflect.DeepEqual(retained.PluginInventory, plugins) {
		t.Fatalf("retainReadyRuntimesDuringInconclusiveProbes dropped PluginInventory: %+v", retained.PluginInventory)
	}

	// Verify monitor backfill preserves PluginInventory end-to-end.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var emitted DiscoveryResult
	monErr := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
		Initial:               base,
		Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity", "codex"}},
		RefreshInterval:       time.Hour,
		FullRefreshEveryTicks: 1,
		ReadyRefreshInterval:  time.Hour,
		BackfillRuntimes:      []string{"codex"},
		Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
			return partial, nil
		},
		OnChanged: func(next DiscoveryResult) error {
			emitted = next
			cancel()
			return nil
		},
	})
	if !errors.Is(monErr, context.Canceled) {
		t.Fatalf("MonitorRuntimeDiagnostics backfill err = %v, want context.Canceled", monErr)
	}
	if !reflect.DeepEqual(emitted.PluginInventory, plugins) {
		t.Fatalf("MonitorRuntimeDiagnostics backfill dropped PluginInventory: %+v", emitted.PluginInventory)
	}
}

// TestSlice2BLocalAntigravityOwnerCoordinatorConcurrentRace exercises the
// standalone single-owner state machine under -race with concurrent A -> B
// transitions, stale A reconciliations, and delayed withdrawals.
func TestSlice2BLocalAntigravityOwnerCoordinatorConcurrentRace(t *testing.T) {
	root := t.TempDir()
	agyBin := filepath.Join(root, "agy")
	if err := os.WriteFile(agyBin, []byte("\x7fELF-fake-agy-binary\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	canonicalBin, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		t.Fatal(err)
	}
	hashA := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	hashB := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	diagA := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		Version:        "1.6.4",
		ExecutablePath: canonicalBin,
		EntryPath:      agyBin,
		AccountKeyHash: hashA,
		AccountEmail:   "a@example.com",
		Models:         []RuntimeModel{{ID: "model-a"}},
	}
	diagB := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		Version:        "1.6.4",
		ExecutablePath: canonicalBin,
		EntryPath:      agyBin,
		AccountKeyHash: hashB,
		AccountEmail:   "b@example.com",
		Models:         []RuntimeModel{{ID: "model-b"}},
	}

	cache := NewAntigravityLKGCache(filepath.Join(t.TempDir(), "lkg-race.json"))
	if !cache.SaveFromDiagnostic(diagA) {
		t.Fatal("SaveFromDiagnostic(A) failed")
	}
	owner := NewLocalAntigravityOwnerCoordinator(cache, []RuntimeDiagnostic{diagA})

	genA := owner.CurrentAntigravityOwnerGen()
	// Transition to verified Account B.
	outcome := owner.ObserveAntigravityIdentityTransition(genA, diagB, true)
	if outcome.Stale || outcome.NextOwnerGen <= genA {
		t.Fatalf("ObserveAntigravityIdentityTransition(A->B) = %+v, want non-stale gen > %d", outcome, genA)
	}
	if _, applied := owner.ReconcileAntigravityLKG(outcome.NextOwnerGen, diagA, true, diagB, nil, false); applied {
		t.Fatal("fresh ready diagB unexpectedly applied fallback")
	}

	// Concurrent stale A withdrawals and stale A LKG reconciliations must NEVER
	// clobber verified Account B in cache or advance ownerGen past B.
	genB := owner.CurrentAntigravityOwnerGen()
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			gotGen := owner.WithdrawAntigravityForCredentialChange(genA, "fp-a", "fp-b", true)
			if gotGen < genB {
				t.Errorf("stale withdrawal regressed ownerGen: got %d < %d", gotGen, genB)
			}
		}()
		go func() {
			defer wg.Done()
			_, applied := owner.ReconcileAntigravityLKG(genA, diagA, true, diagA, nil, true)
			if applied {
				t.Errorf("stale A ReconcileAntigravityLKG unexpectedly applied fallback")
			}
		}()
	}
	wg.Wait()

	if gotGen := owner.CurrentAntigravityOwnerGen(); gotGen != genB {
		t.Fatalf("ownerGen drifted after stale A operations: got %d, want %d", gotGen, genB)
	}
	snap, ok := cache.Snapshot("antigravity")
	if !ok || snap.Key.AccountKeyHash != hashB {
		t.Fatalf("LKG snapshot after stale A race = (%+v, %v), want verified Account B", snap, ok)
	}
}

// TestSlice2BMultiTickConflictingWrapperAndAPIKeyEmptyCatalogNeverCarriesAccountAModels
// proves Grok 4.7 R1 P1 closure across multi-tick MonitorRuntimeDiagnostics
// (tick 1 ready Account A -> tick 2+ conflicting wrapper B or API-key B
// empty-catalog error, including after an interim blank-hash error tick):
// previous.Models and previous.AvailableCommands are NEVER carried onto the
// conflicting empty-catalog error, Account A's LKG is purged, and
// OnCredentialsChanged fires so the daemon evicts Account A residents.
func TestSlice2BMultiTickConflictingWrapperAndAPIKeyEmptyCatalogNeverCarriesAccountAModels(t *testing.T) {
	root := t.TempDir()
	agyBin := filepath.Join(root, "agy-wrapper")
	if err := os.WriteFile(agyBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	canonicalBin, err := filepath.EvalSymlinks(agyBin)
	if err != nil {
		t.Fatal(err)
	}
	hashA := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	hashB := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

	makeReadyA := func() RuntimeDiagnostic {
		return RuntimeDiagnostic{
			Type:                   "antigravity",
			Status:                 "ready",
			Protocol:               "acp",
			Version:                "1.6.4",
			ExecutablePath:         canonicalBin,
			EntryPath:              agyBin,
			ExecutableOverride:     agyBin,
			AccountKeyHash:         hashA,
			AccountEmail:           "a@example.com",
			AccountIdentityKnown:   true,
			AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
			Models:                 []RuntimeModel{{ID: "account-a-model", Label: "Account A Model"}},
			AvailableCommands:      []RuntimeCommand{{Name: "acct-a-cmd"}},
		}
	}

	t.Run("multi_tick_custom_wrapper_A_to_conflicting_wrapper_B_empty_catalog", func(t *testing.T) {
		// Direct multi-tick retention check (tick 1 ready A -> tick 2 wrapper B
		// empty catalog, AND tick 1 error with stale A models -> tick 2 wrapper B).
		readyA := makeReadyA()
		wrapperBEmpty := RuntimeDiagnostic{
			Type:                   "antigravity",
			Status:                 "error",
			Protocol:               "acp",
			Version:                "1.6.4",
			ExecutablePath:         canonicalBin,
			EntryPath:              agyBin,
			ExecutableOverride:     agyBin,
			AccountKeyHash:         hashB,
			AccountIdentityKnown:   true,
			AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
			authProbeFailed:        true,
			Error:                  &DiagnosticError{Code: RuntimeErrorCodeCatalogEmpty, Message: "empty catalog"},
		}
		failures := map[string]int{"antigravity": transientRuntimeFailureThreshold - 1}
		baseA := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{readyA}}
		resTick2 := retainReadyRuntimesDuringTransientFailuresWithPolicy(baseA, baseA, DiscoveryResult{Diagnostics: []RuntimeDiagnostic{wrapperBEmpty}}, failures, false, true)
		if got := resTick2.Diagnostics[0]; got.Status != "error" || len(got.Models) != 0 || len(got.AvailableCommands) != 0 {
			t.Fatalf("tick 2 conflicting wrapper B carried Account A models/commands: %+v", got)
		}

		// Even if an earlier tick left an unhashed error carrying stale models,
		// tick 2 conflicting wrapper B must still strip/refuse previous.Models.
		staleBlankErr := RuntimeDiagnostic{
			Type:           "antigravity",
			Status:         "error",
			Version:        "1.6.4",
			ExecutablePath: canonicalBin,
			EntryPath:      agyBin,
			Models:         []RuntimeModel{{ID: "account-a-model"}},
		}
		baseErr := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{staleBlankErr}}
		resFromErr := retainReadyRuntimesDuringTransientFailuresWithPolicy(baseErr, baseErr, DiscoveryResult{Diagnostics: []RuntimeDiagnostic{wrapperBEmpty}}, map[string]int{}, false, true)
		if got := resFromErr.Diagnostics[0]; got.Status != "error" || len(got.Models) != 0 {
			t.Fatalf("tick 2+ conflicting wrapper B after blank error copied Account A models: %+v", got)
		}

		// Full multi-tick MonitorRuntimeDiagnostics: tick 1 ready A -> tick 2 & 3
		// conflicting wrapper B empty-catalog error.
		cachePath := filepath.Join(t.TempDir(), "wrapper-multi-tick-lkg.json")
		cache := NewAntigravityLKGCache(cachePath)
		if !cache.SaveFromDiagnostic(readyA) {
			t.Fatal("SaveFromDiagnostic(A) failed")
		}
		initial := DiscoveryResult{
			Diagnostics:   []RuntimeDiagnostic{readyA},
			Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{readyA}),
		}

		var (
			tickNum    atomic.Int32
			credNotify atomic.Int32
			mu         sync.Mutex
			emitted    []DiscoveryResult
		)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		monErr := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       10 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  0,
			CatalogLKGCache:       cache,
			OnCredentialsChanged: func(rt string) {
				if rt == "antigravity" {
					credNotify.Add(1)
				}
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				n := tickNum.Add(1)
				if n == 1 {
					return initial, nil
				}
				if n >= 3 {
					cancel()
				}
				return DiscoveryResult{Diagnostics: []RuntimeDiagnostic{wrapperBEmpty}}, nil
			},
			OnChanged: func(next DiscoveryResult) error {
				mu.Lock()
				emitted = append(emitted, next)
				mu.Unlock()
				return nil
			},
		})
		if !errors.Is(monErr, context.Canceled) {
			t.Fatalf("MonitorRuntimeDiagnostics err = %v, want context.Canceled", monErr)
		}
		mu.Lock()
		defer mu.Unlock()
		if len(emitted) == 0 {
			t.Fatal("expected OnChanged for tick 2 conflicting wrapper B empty catalog")
		}
		for i, res := range emitted {
			d := res.Diagnostics[0]
			if d.Status != "error" || len(d.Models) != 0 || len(d.AvailableCommands) != 0 {
				t.Fatalf("emitted[%d] leaked Account A state onto wrapper B: %+v", i, d)
			}
		}
		if credNotify.Load() < 1 {
			t.Fatal("expected OnCredentialsChanged to fire on conflicting wrapper B empty catalog")
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("expected Account A LKG purged in memory on multi-tick wrapper B empty catalog")
		}
		if _, ok := NewAntigravityLKGCache(cachePath).Snapshot("antigravity"); ok {
			t.Fatal("expected Account A LKG purged on disk on multi-tick wrapper B empty catalog")
		}
	})

	t.Run("multi_tick_oauth_A_to_apikey_B_empty_catalog", func(t *testing.T) {
		readyA := makeReadyA()
		apiKeyEmpty := RuntimeDiagnostic{
			Type:                   "antigravity",
			Status:                 "error",
			Protocol:               "acp",
			Version:                "1.6.4",
			ExecutablePath:         canonicalBin,
			EntryPath:              agyBin,
			ExecutableOverride:     agyBin,
			AccountIdentityKnown:   true,
			AntigravityLoginSource: localworkspace.AntigravityStorageAPIKey,
			authProbeFailed:        true,
			Error:                  &DiagnosticError{Code: RuntimeErrorCodeCatalogEmpty, Message: "empty catalog"},
		}
		failures := map[string]int{"antigravity": transientRuntimeFailureThreshold - 1}
		baseA := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{readyA}}
		resTick2 := retainReadyRuntimesDuringTransientFailuresWithPolicy(baseA, baseA, DiscoveryResult{Diagnostics: []RuntimeDiagnostic{apiKeyEmpty}}, failures, false, true)
		if got := resTick2.Diagnostics[0]; got.Status != "error" || len(got.Models) != 0 || len(got.AvailableCommands) != 0 {
			t.Fatalf("tick 2 API-key B empty catalog carried Account A models/commands: %+v", got)
		}

		cachePath := filepath.Join(t.TempDir(), "apikey-multi-tick-lkg.json")
		cache := NewAntigravityLKGCache(cachePath)
		if !cache.SaveFromDiagnostic(readyA) {
			t.Fatal("SaveFromDiagnostic(A) failed")
		}
		initial := DiscoveryResult{
			Diagnostics:   []RuntimeDiagnostic{readyA},
			Installations: InstallationsFromDiagnostics([]RuntimeDiagnostic{readyA}),
		}

		var (
			tickNum    atomic.Int32
			credNotify atomic.Int32
			mu         sync.Mutex
			emitted    []DiscoveryResult
		)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		monErr := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               initial,
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       10 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			ReadyRefreshInterval:  0,
			CatalogLKGCache:       cache,
			OnCredentialsChanged: func(rt string) {
				if rt == "antigravity" {
					credNotify.Add(1)
				}
			},
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				switch tickNum.Add(1) {
				case 1:
					return initial, nil
				default:
					return DiscoveryResult{Diagnostics: []RuntimeDiagnostic{apiKeyEmpty}}, nil
				}
			},
			OnChanged: func(next DiscoveryResult) error {
				mu.Lock()
				emitted = append(emitted, next)
				mu.Unlock()
				cancel()
				return nil
			},
		})
		if !errors.Is(monErr, context.Canceled) {
			t.Fatalf("MonitorRuntimeDiagnostics err = %v, want context.Canceled", monErr)
		}
		mu.Lock()
		defer mu.Unlock()
		if len(emitted) == 0 {
			t.Fatal("expected OnChanged for tick 2 API-key B empty catalog")
		}
		d := emitted[len(emitted)-1].Diagnostics[0]
		if d.Status != "error" || len(d.Models) != 0 || len(d.AvailableCommands) != 0 || d.AntigravityLoginSource != localworkspace.AntigravityStorageAPIKey {
			t.Fatalf("tick 2 API-key B leaked Account A models/commands: %+v", d)
		}
		if credNotify.Load() < 1 {
			t.Fatal("expected OnCredentialsChanged to fire on OAuth A -> API-key B empty catalog")
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("expected Account A LKG purged in memory on multi-tick API-key B empty catalog")
		}
		if _, ok := NewAntigravityLKGCache(cachePath).Snapshot("antigravity"); ok {
			t.Fatal("expected Account A LKG purged on disk on multi-tick API-key B empty catalog")
		}
	})

	t.Run("auth_refresh_tick_oauth_A_to_apikey_B_empty_catalog_clears_previous_models", func(t *testing.T) {
		t.Cleanup(native.OverrideAntigravityProbeTimingsForTest(30*time.Millisecond, 60*time.Millisecond, 25*time.Millisecond, 10*time.Millisecond))
		selfBin, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		canonicalSelf, err := canonicalExecutable(selfBin)
		if err != nil {
			t.Fatal(err)
		}
		subRoot := t.TempDir()
		home := filepath.Join(subRoot, "home")
		tokenA, idA := makeSlice2BOAuthToken(t, "sub-auth-refresh-a", "auth-a@example.com")
		env := map[string]string{
			"HOME":                  home,
			"XDG_CONFIG_HOME":       filepath.Join(home, ".config"),
			"APPDATA":               filepath.Join(home, "AppData", "Roaming"),
			"PATH":                  filepath.Dir(selfBin),
			"GEMINI_API_KEY":        "test-slice2b-api-key",
			testAgySlice2BHelperEnv: "reject-oauth-apikey-empty",
		}
		hostDir := localworkspace.AntigravityUserAppDataDir(env)
		if err := os.MkdirAll(hostDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(hostDir, "antigravity-oauth-token"), []byte(tokenA), 0o600); err != nil {
			t.Fatal(err)
		}
		currentA := DiscoveryResult{
			Diagnostics: []RuntimeDiagnostic{{
				Type:                   "antigravity",
				Status:                 "ready",
				Protocol:               "acp",
				Version:                "1.6.4",
				ExecutablePath:         canonicalSelf,
				EntryPath:              selfBin,
				AccountKeyHash:         idA.AccountKeyHash,
				AccountEmail:           "auth-a@example.com",
				AccountIdentityKnown:   true,
				AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
				Models:                 []RuntimeModel{{ID: "account-a-model"}},
				AvailableCommands:      []RuntimeCommand{{Name: "acct-a-cmd"}},
			}},
		}
		refreshed, err := RefreshRuntimeAuthentication(context.Background(), currentA, DiscoveryOptions{
			TempBase:    filepath.Join(subRoot, "tmp"),
			Environment: env,
			Timeout:     5 * time.Second,
		})
		if err != nil {
			t.Fatalf("RefreshRuntimeAuthentication err = %v", err)
		}
		got := refreshed.Diagnostics[0]
		if got.Status != "error" || got.AntigravityLoginSource != localworkspace.AntigravityStorageAPIKey ||
			len(got.Models) != 0 || len(got.AvailableCommands) != 0 || got.AccountEmail != "" {
			t.Fatalf("RefreshRuntimeAuthentication leaked Account A carry-over onto API-key empty catalog: %+v", got)
		}
	})
}

// TestSlice2BNonKeychainSteadyAuthCadenceAndCrossAccountIsolation exercises
// the Linux/non-Keychain file-store fingerprint path deterministically on all
// OSes via AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1. It proves both:
//  1. Unidentified opaque token rotation without LKG/owner retains ready across
//     a tick-2 transient probe error and retries immediately on tick 3 (matching
//     TestRuntimeMonitorAntigravitySteadyAuthCadence on Linux).
//  2. Identified Account A -> Account B file switch blocks both LKG fallback
//     and transient ready retention immediately on tick 2.
func TestSlice2BNonKeychainSteadyAuthCadenceAndCrossAccountIsolation(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	canonical, err := canonicalExecutable(executable)
	if err != nil {
		t.Fatal(err)
	}

	setupFileStore := func(t *testing.T, initialToken, mode string) (tokenPath, traceFile, modeFile string, initial DiscoveryResult, discovery DiscoveryOptions) {
		t.Helper()
		root := t.TempDir()
		home := filepath.Join(root, "home")
		appData := filepath.Join(home, ".gemini", "antigravity-cli")
		if err := os.MkdirAll(appData, 0o700); err != nil {
			t.Fatal(err)
		}
		tokenPath = filepath.Join(appData, "antigravity-oauth-token")
		if err := os.WriteFile(tokenPath, []byte(initialToken), 0o600); err != nil {
			t.Fatal(err)
		}
		traceFile = filepath.Join(root, "trace.jsonl")
		modeFile = filepath.Join(root, "mode.txt")
		if err := os.WriteFile(modeFile, []byte(mode), 0o600); err != nil {
			t.Fatal(err)
		}
		versionFile := filepath.Join(root, "version.txt")
		if err := os.WriteFile(versionFile, []byte("1.5.16"), 0o600); err != nil {
			t.Fatal(err)
		}
		discovery = DiscoveryOptions{
			ConfiguredPaths: map[string]string{"antigravity": executable},
			Runtimes:        []string{"antigravity"},
			TempBase:        filepath.Join(root, "operation-tmp"),
			Timeout:         5 * time.Second,
			Environment: map[string]string{
				"HOME":                             home,
				"USERPROFILE":                      home,
				"PATH":                             filepath.Dir(executable),
				"SHELL":                            filepath.Join(root, "no-shell"),
				"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
				testAgyProtocolHelperEnv:           filepath.Join(root, "meta.json"),
				testAgyProtocolTraceEnv:            traceFile,
				testAgyProtocolModeFileEnv:         modeFile,
				testAgyProtocolVersionFileEnv:      versionFile,
			},
		}
		initial = DiscoveryResult{Diagnostics: []RuntimeDiagnostic{{
			Type:           "antigravity",
			Status:         "ready",
			Protocol:       "acp",
			Version:        "1.5.16",
			ExecutablePath: canonical,
			EntryPath:      executable,
			Models: []RuntimeModel{{
				ID:                     "gemini-pro",
				Label:                  "Gemini Pro",
				AllowedReasoningEffort: []string{},
				Link:                   linkSubscription,
			}},
		}}}
		return tokenPath, traceFile, modeFile, initial, discovery
	}

	t.Run("non_keychain_opaque_token_transient_error_retains_and_retries_next_tick", func(t *testing.T) {
		tokenPath, _, modeFile, initial, discovery := setupFileStore(t, "initial-token", "")
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observedStatus string
		var detectedOnTick int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       100,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				switch n {
				case 2:
					if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
						t.Error(err)
					}
					if err := os.WriteFile(tokenPath, []byte("changed-token"), 0o600); err != nil {
						t.Error(err)
					}
				case 3:
					if err := os.WriteFile(modeFile, []byte("auth-required"), 0o600); err != nil {
						t.Error(err)
					}
				default:
					if n >= 4 {
						cancel()
						return false
					}
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observedStatus = next.Diagnostics[0].Status
				detectedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if observedStatus != "authentication_required" || detectedOnTick != 3 {
			t.Fatalf("status=%q on tick %d, want authentication_required on tick 3", observedStatus, detectedOnTick)
		}
	})

	t.Run("non_keychain_opaque_token_rotation_keeps_zero_on_changed_on_identical_recovery", func(t *testing.T) {
		tokenPath, _, modeFile, _, discovery := setupFileStore(t, "initial-token", "")
		discovered, discErr := Discover(t.Context(), discovery)
		if discErr != nil || len(discovered.Diagnostics) != 1 || discovered.Diagnostics[0].Status != "ready" {
			t.Fatalf("initial Discover = %+v err=%v", discovered, discErr)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var onChangedCalls atomic.Int32
		var credChangeTicks []int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     discovered,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       4,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				switch n {
				case 2:
					if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
						t.Error(err)
					}
					if err := os.WriteFile(tokenPath, []byte("rotated-token"), 0o600); err != nil {
						t.Error(err)
					}
				case 3:
					if err := os.WriteFile(modeFile, []byte(""), 0o600); err != nil {
						t.Error(err)
					}
				default:
					if n > 6 {
						cancel()
						return false
					}
				}
				return true
			},
			OnAntigravityCredentialsChanged: func() {
				credChangeTicks = append(credChangeTicks, ticks.Load())
			},
			OnChanged: func(DiscoveryResult) error {
				onChangedCalls.Add(1)
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if got := onChangedCalls.Load(); got != 0 {
			t.Fatalf("OnChanged calls = %d, want 0 when ready diagnostic stays identical", got)
		}
		if !reflect.DeepEqual(credChangeTicks, []int32{2}) {
			t.Fatalf("OnAntigravityCredentialsChanged ticks = %v, want [2]", credChangeTicks)
		}
	})

	t.Run("non_keychain_identified_account_A_to_B_switch_fails_closed_on_transient_error", func(t *testing.T) {
		tokenA, idA := makeSlice2BOAuthToken(t, "sub-file-a", "file-a@example.com")
		tokenB, _ := makeSlice2BOAuthToken(t, "sub-file-b", "file-b@example.com")
		tokenPath, _, modeFile, initial, discovery := setupFileStore(t, tokenA, "")
		initial.Diagnostics[0].AccountEmail = "file-a@example.com"
		initial.Diagnostics[0].AccountKeyHash = idA.AccountKeyHash
		initial.Diagnostics[0].AccountIdentityKnown = true
		initial.Diagnostics[0].AntigravityLoginSource = localworkspace.AntigravityStorageFileStore

		cachePath := filepath.Join(t.TempDir(), "file-switch-lkg.json")
		cache := NewAntigravityLKGCache(cachePath)
		if !cache.SaveFromDiagnostic(initial.Diagnostics[0]) {
			t.Fatal("SaveFromDiagnostic(A) failed")
		}

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var ticks atomic.Int32
		var observed RuntimeDiagnostic
		var detectedOnTick int32
		err := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:                     initial,
			Discovery:                   discovery,
			RefreshInterval:             5 * time.Millisecond,
			FullRefreshEveryTicks:       100,
			SteadyAuthRefreshEveryTicks: map[string]int{"antigravity": 4},
			CatalogLKGCache:             cache,
			RefreshAllowed: func() bool {
				n := ticks.Add(1)
				if n == 2 {
					if err := os.WriteFile(modeFile, []byte("auth-error"), 0o600); err != nil {
						t.Error(err)
					}
					if err := os.WriteFile(tokenPath, []byte(tokenB), 0o600); err != nil {
						t.Error(err)
					}
				}
				if n >= 4 {
					cancel()
					return false
				}
				return true
			},
			OnChanged: func(next DiscoveryResult) error {
				observed = next.Diagnostics[0]
				detectedOnTick = ticks.Load()
				cancel()
				return nil
			},
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("monitor exited with %v", err)
		}
		if detectedOnTick != 2 || observed.Status != "error" || len(observed.Models) != 0 {
			t.Fatalf("identified A->B switch on file store = (tick=%d, status=%q, models=%+v), want immediate fail-closed error with 0 models on tick 2",
				detectedOnTick, observed.Status, observed.Models)
		}
		if _, ok := cache.Snapshot("antigravity"); ok {
			t.Fatal("expected Account A LKG cache to be purged on file-store A->B switch")
		}
	})
}

// TestSlice2BEmptyCatalogDedupAndImmediateCancel proves:
//  1. canCarryPreviousModelsOnError returns false on conflicting account or
//     API-key empty-catalog errors while allowing same-account sustained error
//     hysteresis to keep cached models.
//  2. sameRuntimeDiagnostics treats nil vs empty Models/AvailableCommands slices
//     as equal so repeated empty-catalog errors never emit spurious OnChanged.
//  3. MonitorRuntimeDiagnostics exits immediately when ctx is canceled inside
//     OnChanged even if ticker.C is already ready at the top of the loop.
func TestSlice2BEmptyCatalogDedupAndImmediateCancel(t *testing.T) {
	hashA := "6666666666666666666666666666666666666666666666666666666666666666"
	hashB := "7777777777777777777777777777777777777777777777777777777777777777"
	readyA := RuntimeDiagnostic{
		Type:                   "antigravity",
		Status:                 "ready",
		Version:                "1.6.4",
		ExecutablePath:         "/bin/agy",
		AccountKeyHash:         hashA,
		AccountIdentityKnown:   true,
		AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
		Models:                 []RuntimeModel{{ID: "m1"}},
	}
	prev := RuntimeDiagnostic{
		Type:                   "antigravity",
		Status:                 "error",
		Version:                "1.6.4",
		ExecutablePath:         "/bin/agy",
		AccountKeyHash:         hashB,
		AccountIdentityKnown:   true,
		AntigravityLoginSource: localworkspace.AntigravityStorageFileStore,
		Models:                 []RuntimeModel{},
		Error:                  &DiagnosticError{Code: RuntimeErrorCodeCatalogEmpty, Message: "empty catalog"},
	}
	next := prev
	next.Models = nil
	next.AvailableCommands = nil
	if canCarryPreviousModelsOnError(readyA, next, true) {
		t.Fatal("canCarryPreviousModelsOnError returned true for conflicting account empty catalog")
	}
	prev.AvailableCommands = []RuntimeCommand{}
	if !sameRuntimeDiagnostics([]RuntimeDiagnostic{prev}, []RuntimeDiagnostic{next}) {
		t.Fatal("sameRuntimeDiagnostics treated nil vs empty Models/AvailableCommands as changed")
	}

	ready := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "ready",
		Version:        "1.6.4",
		ExecutablePath: "/bin/agy",
		Models:         []RuntimeModel{{ID: "m1"}},
	}
	errDiag := RuntimeDiagnostic{
		Type:           "antigravity",
		Status:         "error",
		Version:        "1.6.4",
		ExecutablePath: "/bin/agy",
		Error:          &DiagnosticError{Code: RuntimeErrorCodeCatalogEmpty, Message: "empty"},
	}
	synctest.Test(t, func(t *testing.T) {
		var discoverCalls atomic.Int32
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		monErr := MonitorRuntimeDiagnostics(ctx, RuntimeMonitorOptions{
			Initial:               DiscoveryResult{Diagnostics: []RuntimeDiagnostic{ready}},
			Discovery:             DiscoveryOptions{Runtimes: []string{"antigravity"}},
			RefreshInterval:       2 * time.Millisecond,
			FullRefreshEveryTicks: 1,
			Discover: func(context.Context, DiscoveryOptions) (DiscoveryResult, error) {
				if discoverCalls.Add(1) == 1 {
					return DiscoveryResult{Diagnostics: []RuntimeDiagnostic{ready}}, nil
				}
				return DiscoveryResult{Diagnostics: []RuntimeDiagnostic{errDiag}}, nil
			},
			OnChanged: func(DiscoveryResult) error {
				// Advance virtual time well past RefreshInterval so ticker.C is
				// guaranteed ready alongside ctx.Done() when returning to the loop.
				timer := time.NewTimer(15 * time.Millisecond)
				defer timer.Stop()
				<-timer.C
				cancel()
				return nil
			},
		})
		if !errors.Is(monErr, context.Canceled) {
			t.Fatalf("MonitorRuntimeDiagnostics err = %v, want context.Canceled", monErr)
		}
		// Tick 1 returns ready, ticks 2-4 fail (transient threshold = 3) triggering
		// OnChanged once on tick 4, and cancel() must prevent tick 5+.
		if got := discoverCalls.Load(); got != 4 {
			t.Fatalf("Discover calls after cancel in OnChanged = %d, want exactly 4 (no extra ticks after cancel)", got)
		}
	})
}
