package provider

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityAccountInspectorOrcaActiveWithBuckets(t *testing.T) {
	sample := `{
		"id": "req-1",
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [
					{
						"id": "acct-1",
						"email": "alice@gmail.com",
						"subject": "sub-1",
						"authMethod": "consumer",
						"createdAt": 1796060186941,
						"updatedAt": 1796843766513
					},
					{
						"id": "acct-2",
						"email": "bob@gmail.com",
						"subject": "sub-2",
						"authMethod": "consumer",
						"createdAt": 1796141298005,
						"updatedAt": 1796843781683
					}
				],
				"activeAccountId": "acct-2",
				"selectedAccountId": "acct-2",
				"currentAccount": {
					"email": "bob@gmail.com",
					"subject": "sub-2",
					"authMethod": "consumer"
				}
			},
			"rateLimits": {
				"antigravityAccounts": [
					{
						"accountId": "acct-1",
						"email": "alice@gmail.com",
						"active": false,
						"rateLimits": {
							"buckets": [
								{"id": "gemini-5h", "usedPercent": 21, "windowMinutes": 300, "resetsAt": 1796726169000},
								{"id": "gemini-weekly", "usedPercent": 76, "windowMinutes": 10080, "resetsAt": 1797112296000},
								{"id": "3p-5h", "usedPercent": 100, "windowMinutes": 300, "resetsAt": 1796733303000},
								{"id": "3p-weekly", "usedPercent": 22, "windowMinutes": 10080, "resetsAt": 1796964854000}
							]
						}
					},
					{
						"accountId": "acct-2",
						"email": "bob@gmail.com",
						"active": true,
						"selected": true,
						"rateLimits": {
							"buckets": [
								{"id": "gemini-5h", "usedPercent": 13, "windowMinutes": 300, "resetsAt": 1796858501000},
								{"id": "3p-5h", "usedPercent": 0, "windowMinutes": 300, "resetsAt": null}
							]
						}
					}
				]
			}
		}
	}`

	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		GOOS:        func() string { return "darwin" },
		ResolveOrca: func(string, map[string]string) string { return "/Applications/Orca.app/Contents/Resources/bin/orca" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) {
			return []byte(sample), nil
		},
		ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
			t.Fatal("ProbeNative must not be called when Orca succeeds")
			return "", "", false
		},
	})

	snap, err := inspector.Inspect(context.Background(), nil)
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if snap.Source != AntigravityAccountSourceOrca || !snap.OrcaInstalled || snap.StorageMode != localworkspace.AntigravityStorageOrca {
		t.Fatalf("unexpected source metadata: %+v", snap)
	}
	if !snap.CurrentAccount.Present || snap.CurrentAccount.AccountID != "acct-2" || snap.CurrentAccount.Email != "bob@gmail.com" {
		t.Fatalf("unexpected current account: %+v", snap.CurrentAccount)
	}
	if len(snap.Accounts) != 2 {
		t.Fatalf("accounts len = %d, want 2", len(snap.Accounts))
	}
	if snap.Accounts[0].IsActive || !snap.Accounts[1].IsActive || !snap.Accounts[1].IsSelected {
		t.Fatalf("unexpected active/selected flags: %+v", snap.Accounts)
	}
	if len(snap.Accounts[0].QuotaBuckets) != 4 {
		t.Fatalf("alice quota buckets = %+v, want 4", snap.Accounts[0].QuotaBuckets)
	}
	if b := snap.Accounts[0].QuotaBuckets[2]; b.Bucket != AntigravityQuotaBucket3P || b.Window != "5h" || b.UsedPercent != 100 || b.ResetsAt == nil {
		t.Fatalf("unexpected 3p-5h bucket: %+v", b)
	}
	if len(snap.Accounts[1].QuotaBuckets) != 2 || snap.Accounts[1].QuotaBuckets[1].ResetsAt != nil {
		t.Fatalf("unexpected bob buckets: %+v", snap.Accounts[1].QuotaBuckets)
	}
}

func TestAntigravityAccountInspectorFallsBackToNativeSingleWhenOrcaUnavailable(t *testing.T) {
	t.Run("orca_installed_but_not_running", func(t *testing.T) {
		inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
			GOOS:        func() string { return "darwin" },
			ResolveOrca: func(string, map[string]string) string { return "/usr/local/bin/orca" },
			RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) {
				return nil, errors.New("runtime_unavailable")
			},
			ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
				return localworkspace.AntigravityStorageKeychain, "rev-1", true
			},
			ReadIdentity: func(map[string]string) (localworkspace.AntigravityPublicIdentity, bool) {
				return localworkspace.AntigravityPublicIdentity{
					Email:      "user@example.com",
					AuthMethod: "consumer",
				}, true
			},
		})

		snap, err := inspector.Inspect(context.Background(), nil)
		if err != nil {
			t.Fatalf("Inspect: %v", err)
		}
		if snap.Source != AntigravityAccountSourceNativeSingle || !snap.OrcaInstalled {
			t.Fatalf("expected native_single with orca_installed=true, got %+v", snap)
		}
		if snap.StorageMode != localworkspace.AntigravityStorageKeychain || !snap.CurrentAccount.Present || snap.CurrentAccount.Email != "user@example.com" {
			t.Fatalf("unexpected native fallback current account: %+v", snap.CurrentAccount)
		}
		if len(snap.Accounts) != 0 {
			t.Fatalf("expected empty accounts list in native_single mode, got %+v", snap.Accounts)
		}
	})

	t.Run("orca_not_installed_unsigned", func(t *testing.T) {
		inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
			GOOS:        func() string { return "linux" },
			ResolveOrca: func(string, map[string]string) string { return "" },
			ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
				return localworkspace.AntigravityStorageFileStore, "", false
			},
			ReadIdentity: func(map[string]string) (localworkspace.AntigravityPublicIdentity, bool) {
				return localworkspace.AntigravityPublicIdentity{}, false
			},
		})

		snap, err := inspector.Inspect(context.Background(), nil)
		if err != nil {
			t.Fatalf("Inspect: %v", err)
		}
		if snap.Source != AntigravityAccountSourceNativeSingle || snap.OrcaInstalled {
			t.Fatalf("expected native_single with orca_installed=false, got %+v", snap)
		}
		if snap.CurrentAccount.Present {
			t.Fatalf("expected Present=false when unsigned, got %+v", snap.CurrentAccount)
		}
	})
}

func TestDefaultResolveOrcaExecutableSkipsBareOrcaOnLinux(t *testing.T) {
	home, binDir, processDir := t.TempDir(), t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("PATH", processDir)
	t.Setenv("PATHEXT", ".exe")
	t.Setenv("NoDefaultCurrentDirectoryInExePath", "1")
	env := map[string]string{"PATH": binDir, "HOME": t.TempDir()}
	write := func(dir, name string) string {
		t.Helper()
		file := filepath.Join(dir, name)
		if err := os.WriteFile(file, nil, 0o755); err != nil {
			t.Fatal(err)
		}
		return file
	}
	check := func(goos, want string) {
		t.Helper()
		if got := defaultResolveOrcaExecutable(goos, env); got != want {
			t.Fatalf("%s resolved %q, want %q", goos, got, want)
		}
	}

	// Real directories must use the host path syntax. The workspace tests
	// exercise all target platforms independently of the host filesystem.
	if runtime.GOOS == "windows" {
		write(binDir, "orca-ide.exe")
		check("windows", "")
		check("windows", write(binDir, "orca.exe"))
	} else {
		bareOrca := write(binDir, "orca")
		check("linux", "")
		check("linux", write(binDir, "orca-ide"))
		check("darwin", bareOrca)
	}

	name := "orca"
	switch runtime.GOOS {
	case "linux":
		name = "orca-ide"
	case "windows":
		name = "orca.exe"
	}
	fallback := write(processDir, name)
	check(runtime.GOOS, filepath.Join(binDir, name))
	if got := localworkspace.ResolveAntigravityOrcaExecutable(runtime.GOOS, env, false); got != "" {
		t.Fatalf("isolated home resolved PATH executable %q", got)
	}
	env["PATH"] = t.TempDir()
	check(runtime.GOOS, fallback)
	if got := localworkspace.ResolveAntigravityOrcaExecutable(runtime.GOOS, env, false); got != "" {
		t.Fatalf("isolated home resolved process executable %q", got)
	}
}

func TestParseOrcaAccountListSnapshotFallsBackToSelectedAccountWhenActiveUnread(t *testing.T) {
	t.Parallel()

	raw := []byte(`{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [
					{"id": "acct-1", "email": "first@example.com"},
					{"id": "acct-2", "email": "selected@example.com"}
				],
				"activeAccountId": null,
				"selectedAccountId": "acct-2",
				"currentAccount": {"email": null, "identityKnown": false, "unread": true}
			},
			"rateLimits": {
				"antigravityAccounts": [
					{"accountId": "acct-2", "active": false, "selected": true, "rateLimits": {"buckets": [{"id": "gemini-5h", "usedPercent": 23, "windowMinutes": 300}]}}
				]
			}
		}
	}`)

	snap, ok := parseOrcaAccountListSnapshot(raw)
	if !ok {
		t.Fatal("parseOrcaAccountListSnapshot returned ok=false")
	}
	if !snap.CurrentAccount.Present || snap.CurrentAccount.AccountID != "acct-2" || snap.CurrentAccount.Email != "selected@example.com" {
		t.Fatalf("current account = %+v, want acct-2 selected@example.com", snap.CurrentAccount)
	}
	if len(snap.Accounts) != 2 || snap.Accounts[0].IsActive || !snap.Accounts[1].IsActive || !snap.Accounts[1].IsSelected {
		t.Fatalf("accounts = %+v", snap.Accounts)
	}
	if len(snap.Accounts[1].QuotaBuckets) != 1 || snap.Accounts[1].QuotaBuckets[0].UsedPercent != 23 {
		t.Fatalf("quota buckets = %+v", snap.Accounts[1].QuotaBuckets)
	}
}

func TestFloorQuotaUsedPercentPreventsPrematureThresholdRounding(t *testing.T) {
	t.Parallel()

	cases := []struct {
		used float64
		want int
	}{
		{used: 0, want: 0},
		{used: (1 - 0.9) * 100, want: 10},  // IEEE-754 9.999999999999998 -> 10
		{used: (1 - 0.74) * 100, want: 26}, // IEEE-754 26.000000000000004 -> 26
		{used: 89.5, want: 89},
		{used: 89.9, want: 89},
		{used: 89.99, want: 89},
		{used: (1 - 0.1) * 100, want: 90}, // exact 90.0 -> 90
		{used: 90.0, want: 90},
		{used: 99.9, want: 99},
		{used: 100.0, want: 100},
	}
	for _, tc := range cases {
		if got := floorQuotaUsedPercent(tc.used); got != tc.want {
			t.Fatalf("floorQuotaUsedPercent(%v) = %d, want %d", tc.used, got, tc.want)
		}
	}

	raw := []byte(`{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [{"id": "acct-1", "displayName": "Owner", "active": true}],
				"currentAccount": {"accountId": "acct-1", "identityKnown": true}
			},
			"rateLimits": {
				"antigravityAccounts": [{
					"accountId": "acct-1",
					"active": true,
					"rateLimits": {
						"buckets": [
							{"id": "gemini-5h", "usedPercent": 89.9, "windowMinutes": 300},
							{"id": "3p-5h", "usedPercent": 90.0, "windowMinutes": 300}
						]
					}
				}]
			}
		}
	}`)
	snap, ok := parseOrcaAccountListSnapshot(raw)
	if !ok || len(snap.Accounts) != 1 || len(snap.Accounts[0].QuotaBuckets) != 2 {
		t.Fatalf("unexpected snapshot: ok=%v snap=%+v", ok, snap)
	}
	if got := snap.Accounts[0].QuotaBuckets[0].UsedPercent; got != 89 {
		t.Fatalf("89.9%% rounded to %d, want 89 (must not prematurely block >=90%%)", got)
	}
	if got := snap.Accounts[0].QuotaBuckets[1].UsedPercent; got != 90 {
		t.Fatalf("90.0%% parsed as %d, want 90", got)
	}
}

func TestParseOrcaAccountListSnapshotRejectsNullAccountsAndNeverSplicesConflictingCurrentAccount(t *testing.T) {
	t.Parallel()

	// 1. `"accounts": null` must be rejected rather than treated as signed out.
	nullAccounts := []byte(`{"ok": true, "result": {"antigravity": {"accounts": null}}}`)
	if snap, ok := parseOrcaAccountListSnapshot(nullAccounts); ok {
		t.Fatalf("parseOrcaAccountListSnapshot accepted accounts:null: %+v", snap)
	}

	// 2. Mid-switch conflict (activeAccountId=acct-b while currentAccount=alice)
	// MUST NEVER splice active B's AccountID/DisplayName with current A's email.
	midSwitch := []byte(`{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [
					{"id": "acct-a", "email": "alice@gmail.com", "subject": "sub-a"},
					{"id": "acct-b", "email": "bob@gmail.com", "subject": "sub-b"}
				],
				"activeAccountId": "acct-b",
				"selectedAccountId": "acct-b",
				"currentAccount": {
					"email": "alice@gmail.com",
					"subject": "sub-a"
				}
			}
		}
	}`)
	snap, ok := parseOrcaAccountListSnapshot(midSwitch)
	if !ok {
		t.Fatal("parseOrcaAccountListSnapshot returned ok=false for valid Orca mid-switch accounts list")
	}
	if snap.CurrentAccount.Present || snap.CurrentAccount.Email != "" || snap.CurrentAccount.AccountID != "" || snap.CurrentAccount.Subject != "" {
		t.Fatalf("mid-switch CurrentAccount spliced accounts: %+v, want empty inconclusive CurrentAccount", snap.CurrentAccount)
	}
}

func TestDefaultRunOrcaAccountListEnforcesOutputLimitPipeCleanupAndEnvAllowlist(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell subprocess bounds test requires POSIX sh")
	}
	dir := t.TempDir()

	// 1. Output exceeding 1 MiB safety limit must abort promptly.
	floodScript := filepath.Join(dir, "orca-flood")
	if err := os.WriteFile(floodScript, []byte("#!/bin/sh\ndd if=/dev/zero bs=65536 count=40 2>/dev/null | tr '\\0' 'x'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	ctxFlood, cancelFlood := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelFlood()
	if _, err := defaultRunOrcaAccountList(ctxFlood, floodScript, map[string]string{"PATH": os.Getenv("PATH"), "HOME": dir}); err == nil {
		t.Fatal("defaultRunOrcaAccountList accepted >1 MiB stdout flood")
	}

	// 2. Background descendant holding stdout open must not hang beyond pipe cleanup bound.
	pipeScript := filepath.Join(dir, "orca-pipe")
	if err := os.WriteFile(pipeScript, []byte("#!/bin/sh\n(sleep 30) &\necho '{\"ok\":true}'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	ctxPipe, cancelPipe := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelPipe()
	started := time.Now()
	_, err := defaultRunOrcaAccountList(ctxPipe, pipeScript, map[string]string{"PATH": os.Getenv("PATH"), "HOME": dir})
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("defaultRunOrcaAccountList hung on background pipe holder: %v (err=%v)", elapsed, err)
	}
	if err != nil && !errors.Is(err, exec.ErrWaitDelay) {
		t.Fatalf("defaultRunOrcaAccountList(pipe): unexpected err=%v", err)
	}

	// 3. Sensitive API keys and tokens must NEVER reach the orca subprocess.
	envScript := filepath.Join(dir, "orca-env")
	if err := os.WriteFile(envScript, []byte("#!/bin/sh\n/usr/bin/env\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	envOut, err := defaultRunOrcaAccountList(context.Background(), envScript, map[string]string{
		"PATH":              os.Getenv("PATH"),
		"HOME":              dir,
		"GEMINI_API_KEY":    "secret-gemini",
		"GOOGLE_API_KEY":    "secret-google",
		"ANTHROPIC_API_KEY": "secret-anthropic",
		"OPENAI_API_KEY":    "secret-openai",
		"EXTRA_TOKEN":       "secret-token",
	})
	if err != nil {
		t.Fatalf("defaultRunOrcaAccountList(env): %v", err)
	}
	rendered := string(envOut)
	for _, secret := range []string{"GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "EXTRA_TOKEN", "secret-"} {
		if strings.Contains(rendered, secret) {
			t.Fatalf("defaultRunOrcaAccountList leaked %q:\n%s", secret, rendered)
		}
	}
}

func TestAntigravityInspectorNullAccountsDoesNotReadStaleNativeIdentity(t *testing.T) {
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		ResolveOrca: func(string, map[string]string) string { return "/bin/orca" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) {
			return []byte(`{"ok":true,"result":{"antigravity":{"accounts":null,"currentAccount":{"email":"a@example.com"}}}}`), nil
		},
		ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
			t.Fatal("inconclusive Orca reply fell back to the native seed")
			return "", "", false
		},
	})
	snap, err := inspector.Inspect(context.Background(), nil)
	if err != nil || !snap.IdentityInconclusive || snap.CurrentAccount.Present || snap.CurrentAccount.Email != "" || snap.Accounts == nil {
		t.Fatal("expected inconclusive snapshot without native identity")
	}
}

func TestAntigravityInspectorCancelDuringNativeProbeSkipsIdentityRead(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		ResolveOrca: func(string, map[string]string) string { return "" },
		ProbeNative: func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool) {
			cancel()
			return localworkspace.AntigravityStorageFileStore, "", true
		},
		ReadIdentity: func(map[string]string) (localworkspace.AntigravityPublicIdentity, bool) {
			t.Fatal("canceled fallback continued to identity read")
			return localworkspace.AntigravityPublicIdentity{}, false
		},
	})
	if _, err := inspector.Inspect(ctx, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("Inspect error = %v", err)
	}
}

func TestAntigravityInspectorRefreshesStaleOrcaQuotaViaCLIUsage(t *testing.T) {
	now := time.Date(2026, 12, 25, 21, 30, 0, 0, time.UTC)
	staleAt := now.Add(-2 * time.Hour)
	home := t.TempDir()
	env := map[string]string{"HOME": home, "GEMINI_API_KEY": "secret-must-not-leak"}
	appDir := localworkspace.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(appDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "antigravity-oauth-token"), []byte(`{"sub":"sub-a","email":"a@example.test","access_token":"tok"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	fakeAgy := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(fakeAgy, []byte{0x7f, 'E', 'L', 'F'}, 0o755); err != nil {
		t.Fatal(err)
	}

	staleOrca := `{
		"ok": true,
		"result": {
			"antigravity": {
				"accounts": [{"id":"acct-a","email":"a@example.test","subject":"sub-a"}],
				"activeAccountId": "acct-a",
				"selectedAccountId": "acct-a",
				"currentAccount": {"email":"a@example.test","subject":"sub-a","identityKnown":true}
			},
			"rateLimits": {
				"antigravityAccounts": [{
					"accountId": "acct-a",
					"active": true,
					"rateLimits": {
						"provider": "antigravity",
						"status": "ok",
						"updatedAt": ` + timeToMillisString(staleAt) + `,
						"buckets": [
							{"id":"gemini-5h","windowMinutes":300,"usedPercent":100,"resetsAt":` + timeToMillisString(now.Add(2*time.Hour)) + `},
							{"id":"gemini-weekly","windowMinutes":10080,"usedPercent":51}
						]
					}
				}]
			}
		}
	}`
	liveCLI := `{
		"status": "SUCCESS",
		"command": {
			"name": "usage",
			"data": {
				"groups": [
					{
						"name": "Gemini Models",
						"buckets": [
							{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.47,"reset_time":"2026-12-27T09:34:11Z"},
							{"id":"gemini-5h","window":"5h","remaining_fraction":0.74,"reset_time":"2026-12-25T22:00:07Z"}
						]
					},
					{
						"name": "Claude and GPT models",
						"buckets": [
							{"id":"3p-weekly","window":"weekly","remaining_fraction":0.31,"reset_time":"2026-12-29T09:44:51Z"},
							{"id":"3p-5h","window":"5h","remaining_fraction":1}
						]
					}
				]
			}
		}
	}`

	cliCalls := 0
	var gotEnv map[string]string
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		GOOS:        func() string { return "linux" },
		Now:         func() time.Time { return now },
		ResolveOrca: func(string, map[string]string) string { return "/usr/local/bin/orca-ide" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) { return []byte(staleOrca), nil },
		ResolveCLI:  func(context.Context, map[string]string) string { return fakeAgy },
		RunCLIUsage: func(_ context.Context, exe string, callEnv map[string]string) ([]byte, error) {
			cliCalls++
			if exe != fakeAgy {
				t.Fatalf("exe = %q, want %q", exe, fakeAgy)
			}
			gotEnv = callEnv
			return []byte(liveCLI), nil
		},
	})

	snap, err := inspector.Inspect(context.Background(), env)
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if cliCalls != 1 {
		t.Fatalf("cliCalls = %d, want 1", cliCalls)
	}
	if gotEnv["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] != "1" {
		t.Fatalf("expected file store pinning, got %q", gotEnv["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"])
	}
	if gotEnv["GEMINI_API_KEY"] != "" {
		t.Fatalf("API key leaked into CLI usage env")
	}
	if len(snap.Accounts) != 1 || len(snap.Accounts[0].QuotaBuckets) != 4 {
		t.Fatalf("expected 4 refreshed buckets, got %+v", snap.Accounts)
	}
	if snap.Accounts[0].QuotaBuckets[1].UsedPercent != 26 {
		t.Fatalf("gemini-5h used_percent = %d, want 26 (refreshed from 100)", snap.Accounts[0].QuotaBuckets[1].UsedPercent)
	}
	if r := snap.quotaBySubject["sub-a"]; r == nil || r.UpdatedAt != now.UnixMilli() {
		t.Fatalf("expected refreshed quotaBySubject at %d, got %+v", now.UnixMilli(), r)
	}
}

func timeToMillisString(ts time.Time) string {
	return strings.TrimSpace(ts.UTC().Format("2006"))[:0] + int64String(ts.UTC().UnixMilli())
}

func int64String(v int64) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
