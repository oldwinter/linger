//go:build darwin

package workspace

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"os/exec"
	"strings"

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

func readAntigravityKeychainSecretPlatform(ctx context.Context) ([]byte, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	cmdCtx, cancel := context.WithTimeout(ctx, antigravityKeychainTimeout)
	defer cancel()
	cmd := exec.CommandContext(
		cmdCtx,
		"security",
		"find-generic-password",
		"-s", AntigravityKeychainService,
		"-a", AntigravityKeychainAccount,
		"-w",
	)
	process.Prepare(cmd)
	out, err := cmd.Output()
	if err != nil {
		if cmdCtx.Err() != nil {
			return nil, false, cmdCtx.Err()
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == antigravityKeychainNotFoundErr {
			return nil, false, nil
		}
		return nil, false, errors.New("antigravity macOS Keychain credential could not be read")
	}
	decoded := DecodeAntigravityKeychainSecret(out)
	if len(decoded) == 0 {
		return nil, false, nil
	}
	return decoded, true, nil
}

func writeAntigravityKeychainSecretPlatform(ctx context.Context, payload []byte) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(payload) == 0 || len(payload) > antigravitySeedFileLimit {
		return errors.New("antigravity macOS Keychain payload size is invalid")
	}
	cmdCtx, cancel := context.WithTimeout(ctx, antigravityKeychainTimeout)
	defer cancel()
	// Feed the hex-encoded secret via `security -i` stdin so the credential
	// never appears in process command-line arguments (`ps`).
	commandLine := fmt.Sprintf(
		"add-generic-password -U -s %s -a %s -X %s\n",
		AntigravityKeychainService,
		AntigravityKeychainAccount,
		hex.EncodeToString(payload),
	)
	var stderr bytes.Buffer
	cmd := exec.CommandContext(cmdCtx, "security", "-i")
	process.Prepare(cmd)
	cmd.Stdin = strings.NewReader(commandLine)
	cmd.Stderr = &stderr
	err := cmd.Run()
	if cmdCtx.Err() != nil {
		return cmdCtx.Err()
	}
	if err != nil || bytes.Contains(stderr.Bytes(), []byte("security:")) || bytes.Contains(stderr.Bytes(), []byte("returned ")) {
		return errors.New("antigravity macOS Keychain credential could not be written")
	}
	return nil
}

func deleteAntigravityKeychainSecretPlatform(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	cmdCtx, cancel := context.WithTimeout(ctx, antigravityKeychainTimeout)
	defer cancel()
	cmd := exec.CommandContext(
		cmdCtx,
		"security",
		"delete-generic-password",
		"-s", AntigravityKeychainService,
		"-a", AntigravityKeychainAccount,
	)
	process.Prepare(cmd)
	err := cmd.Run()
	if err != nil {
		if cmdCtx.Err() != nil {
			return cmdCtx.Err()
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == antigravityKeychainNotFoundErr {
			return nil
		}
		return errors.New("antigravity macOS Keychain credential could not be deleted")
	}
	return nil
}
