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
	antigravityKeychainLaunchTimeout   = antigravityKeychainTimeout
	antigravityKeychainLaunchWaitDelay = 500 * time.Millisecond
)

func antigravityKeychainMetadataArgs() []string {
	// Strictly omit -w and -g so macOS Keychain never triggers an interactive
	// access prompt when polling credential revision metadata.
	return []string{
		"find-generic-password",
		"-s", AntigravityKeychainService,
		"-a", AntigravityKeychainAccount,
	}
}

func antigravityKeychainLaunchSecretArgs() []string {
	return []string{
		"find-generic-password",
		"-s", AntigravityKeychainService,
		"-a", AntigravityKeychainAccount,
		"-w",
	}
}

func probeAntigravityKeychainMetadataPlatform(ctx context.Context) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, err
	}
	cmdCtx, cancel := context.WithTimeout(ctx, antigravityKeychainTimeout)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, "security", antigravityKeychainMetadataArgs()...)
	cmd.Env = buildAntigravityKeychainSecurityEnv(os.Environ())
	process.Prepare(cmd)
	out, err := cmd.Output()
	if err != nil {
		if cmdCtx.Err() != nil {
			return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, cmdCtx.Err()
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == antigravityKeychainNotFoundErr {
			return AntigravityKeychainMetadata{}, AntigravityKeychainNotFound, nil
		}
		return AntigravityKeychainMetadata{}, AntigravityKeychainUnavailable, errors.New("antigravity macOS Keychain metadata could not be queried")
	}
	return ParseAntigravityKeychainMetadata(string(out)), AntigravityKeychainFound, nil
}

// readAntigravityKeychainSecretForLaunchPlatform reads only the single
// `gemini/antigravity` macOS Keychain item via `/usr/bin/security` during
// active runtime launch. It never echoes raw stderr, stdout, or secret bytes.
func readAntigravityKeychainSecretForLaunchPlatform(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, ErrAntigravityKeychainSecretUnavailable
	}
	antigravityKeychainHooksMu.RLock()
	securityBin := antigravityKeychainSecurityBin
	timeout := antigravityKeychainLaunchTimeout
	antigravityKeychainHooksMu.RUnlock()
	if timeout <= 0 {
		timeout = antigravityKeychainTimeout
	}
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(cmdCtx, securityBin, antigravityKeychainLaunchSecretArgs()...)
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
