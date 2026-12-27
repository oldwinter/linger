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
	args := antigravityKeychainMetadataArgs()
	want := []string{"find-generic-password", "-s", "gemini", "-a", "antigravity"}
	if !slices.Equal(args, want) {
		t.Fatalf("args = %v, want %v", args, want)
	}
	for _, forbidden := range []string{"-w", "-g"} {
		if slices.Contains(args, forbidden) {
			t.Fatalf("zero-prompt metadata args must never contain %q: %v", forbidden, args)
		}
	}
}

func TestAntigravityKeychainLaunchSecretArgs(t *testing.T) {
	args := antigravityKeychainLaunchSecretArgs()
	want := []string{"find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"}
	if !slices.Equal(args, want) {
		t.Fatalf("launch secret args = %v, want %v", args, want)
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
	t.Run("success_exact_args_devnull_stdin_and_minimal_env", func(t *testing.T) {
		argsFile := filepath.Join(t.TempDir(), "args.txt")
		stdinFile := filepath.Join(t.TempDir(), "stdin.txt")
		envFile := filepath.Join(t.TempDir(), "env.txt")
		t.Setenv("LINGER_TEST_SECRET", "must-not-leak-linger")
		t.Setenv("ANTHROPIC_API_KEY", "must-not-leak-anthropic")
		t.Setenv("DYLD_INSERT_LIBRARIES", "/tmp/must-not-leak.dylib")
		t.Setenv("LC_ALL", "en_US.UTF-8")

		syntheticPayload := base64.StdEncoding.EncodeToString([]byte(`{"auth_method":"consumer","token":{"access_token":"test-access-token"}}`))
		script := "#!/bin/sh\n" +
			"printf '%s\\n' \"$*\" > " + argsFile + "\n" +
			"cat > " + stdinFile + "\n" +
			"/usr/bin/env > " + envFile + "\n" +
			"printf 'go-keyring-base64:" + syntheticPayload + "\\n'\n"
		withFakeKeychainSecurityBin(t, script, 2*time.Second)

		raw, err := readAntigravityKeychainSecretForLaunchPlatform(context.Background())
		if err != nil {
			t.Fatalf("readAntigravityKeychainSecretForLaunchPlatform: %v", err)
		}
		if !strings.HasPrefix(strings.TrimSpace(string(raw)), antigravityGoKeyringBase64Prefix) {
			t.Fatalf("unexpected raw secret output: %q", string(raw))
		}
		gotArgs, err := os.ReadFile(argsFile)
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(string(gotArgs)) != "find-generic-password -s gemini -a antigravity -w" {
			t.Fatalf("security args = %q", string(gotArgs))
		}
		gotStdin, err := os.ReadFile(stdinFile)
		if err != nil || len(gotStdin) != 0 {
			t.Fatalf("expected /dev/null empty stdin, got %q err=%v", string(gotStdin), err)
		}
		assertMinimalSecurityEnvFile(t, envFile)
	})

	t.Run("metadata_probe_uses_minimal_allowlisted_env", func(t *testing.T) {
		binDir := t.TempDir()
		envFile := filepath.Join(t.TempDir(), "meta-env.txt")
		t.Setenv("PATH", binDir)
		t.Setenv("LINGER_TEST_SECRET", "must-not-leak-linger")
		t.Setenv("ANTHROPIC_API_KEY", "must-not-leak-anthropic")
		t.Setenv("DYLD_INSERT_LIBRARIES", "/tmp/must-not-leak.dylib")
		t.Setenv("LC_ALL", "en_US.UTF-8")

		script := "#!/bin/sh\n" +
			"/usr/bin/env > " + envFile + "\n" +
			"printf 'class: \"genp\"\\n\"svce\"<blob>=\"gemini\"\\n\"acct\"<blob>=\"antigravity\"\\n'\n"
		if err := os.WriteFile(filepath.Join(binDir, "security"), []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		meta, status, err := probeAntigravityKeychainMetadataPlatform(context.Background())
		if err != nil || status != AntigravityKeychainFound || meta.Account != AntigravityKeychainAccount {
			t.Fatalf("probeAntigravityKeychainMetadataPlatform = (%+v, %v, %v)", meta, status, err)
		}
		assertMinimalSecurityEnvFile(t, envFile)
	})

	t.Run("exit_44_returns_item_not_found", func(t *testing.T) {
		withFakeKeychainSecurityBin(t, "#!/bin/sh\necho 'SecKeychainSearchCopyNext: item not found' >&2\nexit 44\n", 2*time.Second)
		_, err := readAntigravityKeychainSecretForLaunchPlatform(context.Background())
		if !errors.Is(err, ErrAntigravityKeychainItemNotFound) {
			t.Fatalf("err = %v, want ErrAntigravityKeychainItemNotFound", err)
		}
	})

	t.Run("non_44_error_sanitizes_stderr", func(t *testing.T) {
		withFakeKeychainSecurityBin(t, "#!/bin/sh\necho 'test-stderr-secret-must-not-leak' >&2\nexit 36\n", 2*time.Second)
		_, err := readAntigravityKeychainSecretForLaunchPlatform(context.Background())
		if !errors.Is(err, ErrAntigravityKeychainSecretUnavailable) {
			t.Fatalf("err = %v, want ErrAntigravityKeychainSecretUnavailable", err)
		}
		if strings.Contains(err.Error(), "stderr-secret-must-not-leak") {
			t.Fatalf("non-44 error leaked stderr: %v", err)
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
