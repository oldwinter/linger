package workspace

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestPiSourceRetainsManagedProfileAndHostEnv(t *testing.T) {
	t.Parallel()
	user := t.TempDir()
	managedDir := filepath.Join(user, "pi-home", ".pi", "agent")
	source := map[string]string{
		"HOME":                user,
		"PI_CODING_AGENT_DIR": managedDir,
		"ANTHROPIC_API_KEY":   "fixture-only",
		"TEAMHUB_CONFIG":      "managed-config",
		"TEAMHUB_PROFILE":     "runtime",
		"TEAMHUB_TOKEN":       "ambient-override",
		"TEAMHUB_HOST_URL":    "ambient-url",
	}
	env, err := PiSourceEnvironment(source)
	if err != nil {
		t.Fatal(err)
	}
	if env["PI_CODING_AGENT_DIR"] != managedDir || env["ANTHROPIC_API_KEY"] != "fixture-only" || env["TEAMHUB_CONFIG"] != "managed-config" || env["TEAMHUB_PROFILE"] != "runtime" {
		t.Fatalf("Pi environment policy was not preserved: env=%v", env)
	}
	if env["TEAMHUB_TOKEN"] != "" || env["TEAMHUB_HOST_URL"] != "" || source["TEAMHUB_TOKEN"] != "ambient-override" {
		t.Fatal("credential overrides leaked or the source was mutated")
	}
	if _, err := os.Stat(filepath.Join(user, ".pi")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("preparation unexpectedly copied or created personal ~/.pi directory")
	}
}

func TestPiSourceRejectsMissingAgentDirInsteadOfUsingPersonalHome(t *testing.T) {
	t.Parallel()
	user := t.TempDir()
	if _, err := PiSourceEnvironment(map[string]string{"HOME": user}); err == nil {
		t.Fatal("PiSourceEnvironment unexpectedly fell back to ~/.pi/agent")
	}
}

func TestPiHomesIsolateContextsAndReleaseClaims(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	identity := RuntimeHomeIdentity{TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "room-a", ProviderType: "pi"}
	first, err := PreparePiRuntimeHome(t.Context(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if _, err := PreparePiRuntimeHome(t.Context(), root, identity); !errors.Is(err, ErrRuntimeHomeInUse) {
		t.Fatalf("second writer accepted: %v", err)
	}
	other := identity
	other.ScopeID = "room-b"
	second, err := PreparePiRuntimeHome(t.Context(), root, other)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if first.Path == second.Path {
		t.Fatal("Context session roots were shared")
	}
	_ = first.Close()
	resumed, err := PreparePiRuntimeHome(t.Context(), root, identity)
	if err != nil {
		t.Fatal(err)
	}
	defer resumed.Close()
	if resumed.Path != first.Path {
		t.Fatal("Context home moved after release")
	}
}

func TestPiConfigDigestFollowsSettingsAndModelsOnly(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	environment := map[string]string{"PI_CODING_AGENT_DIR": dir}
	digest := func() string {
		t.Helper()
		value, err := PiConfigDigest(environment)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	empty := digest()
	if err := os.WriteFile(filepath.Join(dir, "auth.json"), []byte(`{"token":"x"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if digest() != empty {
		t.Fatal("auth.json changed the config digest")
	}
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"a":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	settings := digest()
	if settings == empty {
		t.Fatal("settings.json did not change the config digest")
	}
	if err := os.WriteFile(filepath.Join(dir, "models.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if digest() == settings {
		t.Fatal("models.json did not change the config digest")
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 3 {
		t.Fatalf("the digest created files: %v", entries)
	}
}

func TestPreparePiExternalGatewayOverlayRejectsSymlinksAndOversizedFiles(t *testing.T) {
	t.Parallel()
	t.Run("rejects oversized models.json and settings.json", func(t *testing.T) {
		srcModels := t.TempDir()
		oversized := bytes.Repeat([]byte("a"), 512*1024+16)
		if err := os.WriteFile(filepath.Join(srcModels, "models.json"), oversized, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := PreparePiExternalGatewayOverlay(filepath.Join(t.TempDir(), "out1"), srcModels, "extgw-magpie", "http://127.0.0.1:54321/p/abc/v1", "k"); err == nil {
			t.Fatal("expected error for oversized models.json")
		}

		srcSettings := t.TempDir()
		if err := os.WriteFile(filepath.Join(srcSettings, "models.json"), []byte(`{"providers":{}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(srcSettings, "settings.json"), oversized, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := PreparePiExternalGatewayOverlay(filepath.Join(t.TempDir(), "out2"), srcSettings, "extgw-magpie", "http://127.0.0.1:54321/p/abc/v1", "k"); err == nil {
			t.Fatal("expected error for oversized settings.json")
		}
	})

	t.Run("rejects symlinked source files via O_NOFOLLOW", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("symlink creation requires elevated privilege on Windows")
		}
		secretFile := filepath.Join(t.TempDir(), "secret.json")
		if err := os.WriteFile(secretFile, []byte(`{"secret":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		srcDir := t.TempDir()
		if err := os.Symlink(secretFile, filepath.Join(srcDir, "models.json")); err != nil {
			t.Fatal(err)
		}
		if err := PreparePiExternalGatewayOverlay(filepath.Join(t.TempDir(), "out-sym1"), srcDir, "extgw-magpie", "http://127.0.0.1:54321/p/abc/v1", "k"); err == nil {
			t.Fatal("expected symlinked models.json to be rejected")
		}

		srcDir2 := t.TempDir()
		if err := os.WriteFile(filepath.Join(srcDir2, "models.json"), []byte(`{"providers":{}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(secretFile, filepath.Join(srcDir2, "settings.json")); err != nil {
			t.Fatal(err)
		}
		if err := PreparePiExternalGatewayOverlay(filepath.Join(t.TempDir(), "out-sym2"), srcDir2, "extgw-magpie", "http://127.0.0.1:54321/p/abc/v1", "k"); err == nil {
			t.Fatal("expected symlinked settings.json to be rejected")
		}
	})
}
