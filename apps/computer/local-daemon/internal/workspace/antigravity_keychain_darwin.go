//go:build darwin

package workspace

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const antigravityKeychainSecurityFixedPath = "/usr/bin:/bin"

func buildAntigravityKeychainSecurityEnv(parentEnv []string) []string {
	out := make([]string, 0, 12)
	out = append(out, "PATH="+antigravityKeychainSecurityFixedPath)
	for _, entry := range parentEnv {
		key, _, ok := strings.Cut(entry, "=")
		if !ok || key == "" {
			continue
		}
		switch {
		case key == "HOME", key == "USER", key == "LOGNAME", key == "TMPDIR", key == "LANG":
			out = append(out, entry)
		case strings.HasPrefix(key, "LC_"):
			out = append(out, entry)
		}
	}
	return out
}

var (
	antigravityKeychainSecurityBin     = "/usr/bin/security"
	antigravityKeychainLaunchWaitDelay = 500 * time.Millisecond
)

func probeAntigravityKeychainMetadataForAccountPlatform(ctx context.Context, account string) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, err
	}
	cmd := exec.CommandContext(ctx, "security", antigravityKeychainMetadataArgsForAccount(account)...)
	cmd.Env = buildAntigravityKeychainSecurityEnv(os.Environ())
	process.Prepare(cmd)
	out, err := cmd.Output()
	if err != nil {
		if ctx.Err() != nil {
			return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, ctx.Err()
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == antigravityKeychainNotFoundErr {
			return AntigravityKeychainMetadata{}, AntigravityKeychainNotFound, nil
		}
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, errors.New("antigravity macOS Keychain metadata could not be queried")
	}
	meta := ParseAntigravityKeychainMetadata(string(out))
	if meta.Account == "" {
		meta.Account = account
	}
	return meta, AntigravityKeychainFound, nil
}

// readAntigravityKeychainSecretForAccountPlatform reads one Antigravity macOS
// Keychain item (`gemini/<account>`) via `/usr/bin/security` during active
// runtime launch. It never echoes raw stderr, stdout, or secret bytes.
func readAntigravityKeychainSecretForAccountPlatform(ctx context.Context, account string) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, ErrAntigravityKeychainSecretUnavailable
	}
	antigravityKeychainHooksMu.RLock()
	securityBin := antigravityKeychainSecurityBin
	antigravityKeychainHooksMu.RUnlock()
	cmdCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	cmd := exec.CommandContext(cmdCtx, securityBin, antigravityKeychainLaunchSecretArgsForAccount(account)...)
	cmd.Env = buildAntigravityKeychainSecurityEnv(os.Environ())
	process.Prepare(cmd)
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		if killErr := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); killErr != nil && !errors.Is(killErr, syscall.ESRCH) {
			return cmd.Process.Kill()
		}
		return nil
	}
	cmd.Stdin = nil
	cmd.Stderr = io.Discard
	cmd.WaitDelay = antigravityKeychainLaunchWaitDelay
	stdout := &boundedOutputWriter{
		limit:   antigravitySeedFileLimit,
		onLimit: cancel,
	}
	cmd.Stdout = stdout

	err := cmd.Run()
	if stdout.exceeded.Load() {
		return nil, ErrAntigravityKeychainSecretMalformed
	}
	if err != nil {
		if cmdCtx.Err() != nil {
			return nil, ErrAntigravityKeychainSecretUnavailable
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == antigravityKeychainNotFoundErr {
			return nil, ErrAntigravityKeychainItemNotFound
		}
		return nil, ErrAntigravityKeychainSecretUnavailable
	}
	return stdout.Bytes(), nil
}
