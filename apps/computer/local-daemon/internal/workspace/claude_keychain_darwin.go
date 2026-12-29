//go:build darwin

package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os/exec"
	"os/user"
	"path/filepath"
	"time"
)

// claudeKeychainTimeout bounds a single macOS Keychain lookup; tests lower it
// while no lookup runs.
var claudeKeychainTimeout = 5 * time.Second

type claudeKeychainBinaryKey struct{}

func captureClaudeKeychainBinary() string {
	if path, err := exec.LookPath("security"); err == nil {
		return path
	}
	return "security"
}

func withClaudeKeychainBinary(ctx context.Context, binary string) context.Context {
	if binary == "" {
		return ctx
	}
	return context.WithValue(ctx, claudeKeychainBinaryKey{}, binary)
}

func claudeKeychainDetachedCleanupBudget() time.Duration {
	if claudeKeychainTimeout > 0 {
		return claudeKeychainTimeout
	}
	return 5 * time.Second
}

func claudeKeychainService(configRoot string) string {
	service := "Claude Code-credentials"
	if configRoot != "" {
		absolute, _ := filepath.Abs(configRoot)
		digest := sha256.Sum256([]byte(absolute))
		service += "-" + hex.EncodeToString(digest[:4])
	}
	return service
}

func runClaudeKeychain(ctx context.Context, action, configRoot string) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	account, err := user.Current()
	if err != nil {
		return nil, errors.New("Claude Keychain account could not be resolved")
	}
	args := []string{action, "-a", account.Username, "-s", claudeKeychainService(configRoot)}
	if action == "find-generic-password" {
		args = append(args, "-w")
	}
	keychainCtx, cancel := context.WithTimeout(ctx, claudeKeychainTimeout)
	defer cancel()
	binary := "security"
	if captured, ok := ctx.Value(claudeKeychainBinaryKey{}).(string); ok && captured != "" {
		binary = captured
	}
	cmd := exec.CommandContext(keychainCtx, binary, args...)
	cmd.WaitDelay = 200 * time.Millisecond
	output, err := cmd.Output()
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 44 {
		return nil, nil
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if keychainCtx.Err() != nil {
			return nil, keychainCtx.Err()
		}
		return nil, errors.New("Claude Keychain credential could not be accessed")
	}
	return bytes.TrimSpace(output), nil
}

func readClaudeKeychain(ctx context.Context, configRoot string) ([]byte, error) {
	return runClaudeKeychain(ctx, "find-generic-password", configRoot)
}

func removeClaudeKeychain(ctx context.Context, configRoot string) error {
	if configRoot == "" {
		return errors.New("refusing to remove the Host Claude login")
	}
	_, err := runClaudeKeychain(ctx, "delete-generic-password", configRoot)
	return err
}
