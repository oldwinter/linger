package provider

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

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
	binDir := t.TempDir()
	bareOrca := filepath.Join(binDir, "orca")
	if err := os.WriteFile(bareOrca, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"PATH": binDir}
	if got := defaultResolveOrcaExecutable("linux", env); got != "" {
		t.Fatalf("linux resolved bare orca %q; must only look up orca-ide", got)
	}

	orcaIDE := filepath.Join(binDir, "orca-ide")
	if err := os.WriteFile(orcaIDE, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := defaultResolveOrcaExecutable("linux", env); got != orcaIDE {
		t.Fatalf("linux resolved %q, want %q", got, orcaIDE)
	}
	if got := defaultResolveOrcaExecutable("darwin", env); got != bareOrca {
		t.Fatalf("darwin resolved %q, want %q", got, bareOrca)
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
