//go:build darwin

package workspace

import (
	"context"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestAntigravityKeychainMetadataArgsNeverPromptForSecret(t *testing.T) {
	t.Parallel()
	for _, account := range []string{AntigravityUnifiedKeychainAccount, AntigravityKeychainAccount} {
		args := antigravityKeychainMetadataArgsForAccount(account)
		want := []string{"find-generic-password", "-s", "gemini", "-a", account}
		if !slices.Equal(args, want) {
			t.Fatalf("args(%q) = %v, want %v", account, args, want)
		}
		for _, forbidden := range []string{"-w", "-g"} {
			if slices.Contains(args, forbidden) {
				t.Fatalf("zero-prompt metadata args(%q) must never contain %q: %v", account, forbidden, args)
			}
		}
	}
}

func TestAntigravityKeychainLaunchSecretArgs(t *testing.T) {
	t.Parallel()
	for _, account := range []string{AntigravityUnifiedKeychainAccount, AntigravityKeychainAccount} {
		args := antigravityKeychainLaunchSecretArgsForAccount(account)
		want := []string{"find-generic-password", "-s", "gemini", "-a", account, "-w"}
		if !slices.Equal(args, want) {
			t.Fatalf("launch secret args(%q) = %v, want %v", account, args, want)
		}
	}
}

func withFakeKeychainSecurityBin(t *testing.T, script string, timeout time.Duration) string {
	t.Helper()
	dir := t.TempDir()
	binPath := filepath.Join(dir, "fake-security")
	if err := os.WriteFile(binPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	antigravityKeychainHooksMu.Lock()
	origBin := antigravityKeychainSecurityBin
	origTimeout := antigravityKeychainLaunchTimeout
	antigravityKeychainSecurityBin = binPath
	if timeout > 0 {
		antigravityKeychainLaunchTimeout = timeout
	}
	antigravityKeychainHooksMu.Unlock()
	t.Cleanup(func() {
		antigravityKeychainHooksMu.Lock()
		antigravityKeychainSecurityBin = origBin
		antigravityKeychainLaunchTimeout = origTimeout
		antigravityKeychainHooksMu.Unlock()
	})
	return dir
}

func TestReadAntigravityKeychainSecretForLaunchPlatform(t *testing.T) {
	unifiedPayload := base64.StdEncoding.EncodeToString([]byte(`{"auth_method":"consumer","unified":true,"token":{"access_token":"test-access-unified"}}`))
	legacyPayload := base64.StdEncoding.EncodeToString([]byte(`{"auth_method":"consumer","token":{"access_token":"test-access-legacy"}}`))

	t.Run("prefers_unified_exact_args_devnull_stdin_and_minimal_env", func(t *testing.T) {
		argsFile := filepath.Join(t.TempDir(), "args.txt")
		stdinFile := filepath.Join(t.TempDir(), "stdin.txt")
		envFile := filepath.Join(t.TempDir(), "env.txt")
		t.Setenv("LINGER_TEST_SECRET", "must-not-leak-linger")
		t.Setenv("ANTHROPIC_API_KEY", "must-not-leak-anthropic")
		t.Setenv("DYLD_INSERT_LIBRARIES", "/tmp/must-not-leak.dylib")
		t.Setenv("LC_ALL", "en_US.UTF-8")

		script := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"cat > " + stdinFile + "\n" +
			"/usr/bin/env > " + envFile + "\n" +
			"case \"$*\" in\n" +
			"  *\"-a antigravity-unified\"*) printf 'go-keyring-base64:" + unifiedPayload + "\\n' ;;\n" +
			"  *\"-a antigravity\"*) printf 'go-keyring-base64:" + legacyPayload + "\\n' ;;\n" +
			"  *) exit 44 ;;\n" +
			"esac\n"
		withFakeKeychainSecurityBin(t, script, 2*time.Second)

		secret, err := readAntigravityKeychainSecretForLaunchPlatform(context.Background())
		if err != nil {
			t.Fatalf("readAntigravityKeychainSecretForLaunchPlatform: %v", err)
		}
		if secret.Account != AntigravityUnifiedKeychainAccount {
			t.Fatalf("secret.Account = %q, want %q", secret.Account, AntigravityUnifiedKeychainAccount)
		}
		if !strings.Contains(string(secret.Raw), unifiedPayload) {
			t.Fatalf("unexpected raw secret output: %q", string(secret.Raw))
		}
		gotArgs, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(string(gotArgs)) != "find-generic-password -s gemini -a antigravity-unified -w" {
			t.Fatalf("security args = %q", string(gotArgs))
		}
		gotStdin, err := os.ReadFile(stdinFile)
		if err != nil || len(gotStdin) != 0 {
			t.Fatalf("expected /dev/null empty stdin, got %q err=%v", string(gotStdin), err)
		}
		assertMinimalSecurityEnvFile(t, envFile)
	})

	t.Run("falls_back_to_legacy_only_when_unified_exits_44", func(t *testing.T) {
		argsFile := filepath.Join(t.TempDir(), "args.txt")
		script := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"case \"$*\" in\n" +
			"  *\"-a antigravity-unified\"*) exit 44 ;;\n" +
			"  *\"-a antigravity\"*) printf 'go-keyring-base64:" + legacyPayload + "\\n' ;;\n" +
			"  *) exit 44 ;;\n" +
			"esac\n"
		withFakeKeychainSecurityBin(t, script, 2*time.Second)

		secret, err := readAntigravityKeychainSecretForLaunchPlatform(context.Background())
		if err != nil {
			t.Fatalf("readAntigravityKeychainSecretForLaunchPlatform: %v", err)
		}
		if secret.Account != AntigravityKeychainAccount {
			t.Fatalf("secret.Account = %q, want %q", secret.Account, AntigravityKeychainAccount)
		}
		if !strings.Contains(string(secret.Raw), legacyPayload) {
			t.Fatalf("expected legacy payload, got %q", string(secret.Raw))
		}
		gotArgs, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(gotArgs)), "\n")
		wantLines := []string{
			"find-generic-password -s gemini -a antigravity-unified -w",
			"find-generic-password -s gemini -a antigravity -w",
		}
		if !slices.Equal(lines, wantLines) {
			t.Fatalf("security calls = %v, want %v", lines, wantLines)
		}
	})

	t.Run("metadata_probe_prefers_unified_falls_back_on_44_and_uses_minimal_env", func(t *testing.T) {
		binDir := t.TempDir()
		envFile := filepath.Join(t.TempDir(), "meta-env.txt")
		argsFile := filepath.Join(t.TempDir(), "meta-args.txt")
		t.Setenv("PATH", binDir)
		t.Setenv("LINGER_TEST_SECRET", "must-not-leak-linger")
		t.Setenv("ANTHROPIC_API_KEY", "must-not-leak-anthropic")
		t.Setenv("DYLD_INSERT_LIBRARIES", "/tmp/must-not-leak.dylib")
		t.Setenv("LC_ALL", "en_US.UTF-8")

		// Both exist: prefers unified without querying legacy.
		bothScript := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"/usr/bin/env > " + envFile + "\n" +
			"case \"$*\" in\n" +
			"  *\"-a antigravity-unified\"*) printf 'class: \"genp\"\\n\"svce\"<blob>=\"gemini\"\\n\"acct\"<blob>=\"antigravity-unified\"\\n\"mdat\"<timedate>=\"20261231064323Z\\\\000\"\\n' ;;\n" +
			"  *\"-a antigravity\"*) printf 'class: \"genp\"\\n\"svce\"<blob>=\"gemini\"\\n\"acct\"<blob>=\"antigravity\"\\n\"mdat\"<timedate>=\"20261215174214Z\\\\000\"\\n' ;;\n" +
			"  *) exit 44 ;;\n" +
			"esac\n"
		if err := os.WriteFile(filepath.Join(binDir, "security"), []byte(bothScript), 0o700); err != nil {
			t.Fatal(err)
		}
		meta, status, err := probeAntigravityKeychainMetadataPlatform(context.Background())
		if err != nil || status != AntigravityKeychainFound || meta.Account != AntigravityUnifiedKeychainAccount {
			t.Fatalf("both-exist metadata probe = (%+v, %v, %v)", meta, status, err)
		}
		assertMinimalSecurityEnvFile(t, envFile)
		gotArgs, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(string(gotArgs)) != "find-generic-password -s gemini -a antigravity-unified" {
			t.Fatalf("both-exist metadata args = %q", string(gotArgs))
		}

		// Only unified exists (fresh agy >= 1.6.7 install, legacy exits 44).
		if err := os.WriteFile(argsFile, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		unifiedOnlyScript := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"case \"$*\" in\n" +
			"  *\"-a antigravity-unified\"*) printf 'class: \"genp\"\\n\"svce\"<blob>=\"gemini\"\\n\"acct\"<blob>=\"antigravity-unified\"\\n' ;;\n" +
			"  *) exit 44 ;;\n" +
			"esac\n"
		if err := os.WriteFile(filepath.Join(binDir, "security"), []byte(unifiedOnlyScript), 0o700); err != nil {
			t.Fatal(err)
		}
		meta, status, err = probeAntigravityKeychainMetadataPlatform(context.Background())
		if err != nil || status != AntigravityKeychainFound || meta.Account != AntigravityUnifiedKeychainAccount {
			t.Fatalf("unified-only metadata probe = (%+v, %v, %v)", meta, status, err)
		}
		gotArgs, err = os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(string(gotArgs)) != "find-generic-password -s gemini -a antigravity-unified" {
			t.Fatalf("unified-only metadata args = %q", string(gotArgs))
		}

		// Both exit 44 returns not_found after checking unified then legacy.
		if err := os.WriteFile(argsFile, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		bothNotFoundScript := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"exit 44\n"
		if err := os.WriteFile(filepath.Join(binDir, "security"), []byte(bothNotFoundScript), 0o700); err != nil {
			t.Fatal(err)
		}
		_, status, err = probeAntigravityKeychainMetadataPlatform(context.Background())
		if err != nil || status != AntigravityKeychainNotFound {
			t.Fatalf("both-44 metadata probe = (%v, %v), want not_found, nil", status, err)
		}
		gotArgs, err = os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		linesBoth44 := strings.Split(strings.TrimSpace(string(gotArgs)), "\n")
		wantBoth44 := []string{
			"find-generic-password -s gemini -a antigravity-unified",
			"find-generic-password -s gemini -a antigravity",
		}
		if !slices.Equal(linesBoth44, wantBoth44) {
			t.Fatalf("both-44 metadata args = %v, want %v", linesBoth44, wantBoth44)
		}

		// Legacy only: unified returns 44, falls back to legacy.
		if err := os.WriteFile(argsFile, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		legacyOnlyScript := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"case \"$*\" in\n" +
			"  *\"-a antigravity-unified\"*) exit 44 ;;\n" +
			"  *\"-a antigravity\"*) printf 'class: \"genp\"\\n\"svce\"<blob>=\"gemini\"\\n\"acct\"<blob>=\"antigravity\"\\n' ;;\n" +
			"  *) exit 44 ;;\n" +
			"esac\n"
		if err := os.WriteFile(filepath.Join(binDir, "security"), []byte(legacyOnlyScript), 0o700); err != nil {
			t.Fatal(err)
		}
		meta, status, err = probeAntigravityKeychainMetadataPlatform(context.Background())
		if err != nil || status != AntigravityKeychainFound || meta.Account != AntigravityKeychainAccount {
			t.Fatalf("legacy-only metadata probe = (%+v, %v, %v)", meta, status, err)
		}
		gotArgs, err = os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(gotArgs)), "\n")
		wantLines := []string{
			"find-generic-password -s gemini -a antigravity-unified",
			"find-generic-password -s gemini -a antigravity",
		}
		if !slices.Equal(lines, wantLines) {
			t.Fatalf("legacy-only metadata args = %v, want %v", lines, wantLines)
		}

		// Unified non-44 error fails closed without querying legacy.
		if err := os.WriteFile(argsFile, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		lockedScript := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"case \"$*\" in\n" +
			"  *\"-a antigravity-unified\"*) echo 'meta-stderr-secret-must-not-leak' >&2; exit 36 ;;\n" +
			"  *\"-a antigravity\"*) printf 'class: \"genp\"\\n\"acct\"<blob>=\"antigravity\"\\n' ;;\n" +
			"esac\n"
		if err := os.WriteFile(filepath.Join(binDir, "security"), []byte(lockedScript), 0o700); err != nil {
			t.Fatal(err)
		}
		_, status, err = probeAntigravityKeychainMetadataPlatform(context.Background())
		if status != AntigravityKeychainUnavailable || err == nil {
			t.Fatalf("locked metadata probe = (%v, %v), want unavailable error", status, err)
		}
		if strings.Contains(err.Error(), "meta-stderr-secret-must-not-leak") {
			t.Fatalf("metadata probe leaked stderr: %v", err)
		}
		gotArgs, err = os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(string(gotArgs)) != "find-generic-password -s gemini -a antigravity-unified" {
			t.Fatalf("locked metadata probe must not query legacy: %q", string(gotArgs))
		}
	})

	t.Run("exit_44_on_both_returns_item_not_found", func(t *testing.T) {
		argsFile := filepath.Join(t.TempDir(), "args.txt")
		script := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"echo 'SecKeychainSearchCopyNext: item not found' >&2\n" +
			"exit 44\n"
		withFakeKeychainSecurityBin(t, script, 2*time.Second)
		_, err := readAntigravityKeychainSecretForLaunchPlatform(context.Background())
		if !errors.Is(err, ErrAntigravityKeychainItemNotFound) {
			t.Fatalf("err = %v, want ErrAntigravityKeychainItemNotFound", err)
		}
		gotArgs, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(gotArgs)), "\n")
		wantLines := []string{
			"find-generic-password -s gemini -a antigravity-unified -w",
			"find-generic-password -s gemini -a antigravity -w",
		}
		if !slices.Equal(lines, wantLines) {
			t.Fatalf("both-44 security calls = %v, want %v", lines, wantLines)
		}
	})

	t.Run("non_44_error_fails_closed_without_legacy_fallback_and_sanitizes_stderr", func(t *testing.T) {
		argsFile := filepath.Join(t.TempDir(), "args.txt")
		script := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" >> " + argsFile + "\n" +
			"case \"$*\" in\n" +
			"  *\"-a antigravity-unified\"*) echo 'test-stderr-secret-must-not-leak' >&2; exit 36 ;;\n" +
			"  *\"-a antigravity\"*) printf 'go-keyring-base64:" + legacyPayload + "\\n' ;;\n" +
			"esac\n"
		withFakeKeychainSecurityBin(t, script, 2*time.Second)
		_, err := readAntigravityKeychainSecretForLaunchPlatform(context.Background())
		if !errors.Is(err, ErrAntigravityKeychainSecretUnavailable) {
			t.Fatalf("err = %v, want ErrAntigravityKeychainSecretUnavailable", err)
		}
		if strings.Contains(err.Error(), "stderr-secret-must-not-leak") {
			t.Fatalf("non-44 error leaked stderr: %v", err)
		}
		gotArgs, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(string(gotArgs)) != "find-generic-password -s gemini -a antigravity-unified -w" {
			t.Fatalf("non-44 error must not fall back to legacy: %q", string(gotArgs))
		}
	})

	t.Run("timeout_fails_closed_promptly", func(t *testing.T) {
		withFakeKeychainSecurityBin(t, "#!/bin/sh\nsleep 30\n", 150*time.Millisecond)
		started := time.Now()
		_, err := readAntigravityKeychainSecretForLaunchPlatform(context.Background())
		elapsed := time.Since(started)
		if !errors.Is(err, ErrAntigravityKeychainSecretUnavailable) {
			t.Fatalf("err = %v, want ErrAntigravityKeychainSecretUnavailable", err)
		}
		if elapsed > 3*time.Second {
			t.Fatalf("timeout took too long: %v", elapsed)
		}
	})
}

func assertMinimalSecurityEnvFile(t *testing.T, envFile string) {
	t.Helper()
	raw, err := os.ReadFile(envFile)
	if err != nil {
		t.Fatalf("read captured security env %s: %v", envFile, err)
	}
	envMap := make(map[string]string)
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if k, v, ok := strings.Cut(line, "="); ok {
			envMap[k] = v
		}
	}
	if envMap["PATH"] != antigravityKeychainSecurityFixedPath {
		t.Fatalf("security child PATH = %q, want fixed %q", envMap["PATH"], antigravityKeychainSecurityFixedPath)
	}
	if envMap["LC_ALL"] != "en_US.UTF-8" {
		t.Fatalf("security child LC_ALL = %q, want en_US.UTF-8", envMap["LC_ALL"])
	}
	for _, forbidden := range []string{"LINGER_TEST_SECRET", "ANTHROPIC_API_KEY", "DYLD_INSERT_LIBRARIES"} {
		if val, leaked := envMap[forbidden]; leaked {
			t.Fatalf("security child leaked forbidden env var %s=%q", forbidden, val)
		}
	}
}
