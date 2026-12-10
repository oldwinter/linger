//go:build darwin

package workspace

import (
	"context"
	"errors"
	"os/exec"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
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
