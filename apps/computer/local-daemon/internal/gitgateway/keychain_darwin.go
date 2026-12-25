//go:build darwin

package gitgateway

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
)

// KeychainPATSource reads the Phase-1 Fine-Grained PAT from the host macOS
// Keychain under KeychainServiceName (`com.lingerx.gitgateway`). Sandboxed
// child processes cannot read ~/Library/Keychains; only the host Daemon
// accesses this entry.
type KeychainPATSource struct {
	Service string
	Account string
}

// NewKeychainPATSource returns a host macOS Keychain TokenSource using the
// dedicated com.lingerx.gitgateway service entry.
func NewKeychainPATSource(account string) *KeychainPATSource {
	acct := strings.TrimSpace(account)
	if acct == "" {
		acct = KeychainDefaultAccount
	}
	return &KeychainPATSource{
		Service: KeychainServiceName,
		Account: acct,
	}
}

// Token reads the Fine-Grained PAT from macOS Keychain via /usr/bin/security.
func (k *KeychainPATSource) Token(ctx context.Context, _ string) (string, error) {
	if k == nil {
		return "", ErrTokenUnavailable
	}
	service := strings.TrimSpace(k.Service)
	if service == "" {
		service = KeychainServiceName
	}
	account := strings.TrimSpace(k.Account)
	if account == "" {
		account = KeychainDefaultAccount
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/security", "find-generic-password", "-s", service, "-a", account, "-w")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("%w: keychain lookup failed", ErrTokenUnavailable)
	}
	token := strings.TrimSpace(stdout.String())
	if token == "" {
		return "", ErrTokenUnavailable
	}
	return token, nil
}

// Store saves or updates the Fine-Grained PAT in the host macOS Keychain.
func (k *KeychainPATSource) Store(ctx context.Context, token string) error {
	trimmed := strings.TrimSpace(token)
	if trimmed == "" {
		return errors.New("token must not be empty")
	}
	service := strings.TrimSpace(k.Service)
	if service == "" {
		service = KeychainServiceName
	}
	account := strings.TrimSpace(k.Account)
	if account == "" {
		account = KeychainDefaultAccount
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/security", "add-generic-password", "-U", "-s", service, "-a", account, "-w", trimmed)
	if err := cmd.Run(); err != nil {
		return errors.New("failed to store token in macOS Keychain")
	}
	return nil
}

// Delete removes the Fine-Grained PAT from the host macOS Keychain.
func (k *KeychainPATSource) Delete(ctx context.Context) error {
	service := strings.TrimSpace(k.Service)
	if service == "" {
		service = KeychainServiceName
	}
	account := strings.TrimSpace(k.Account)
	if account == "" {
		account = KeychainDefaultAccount
	}
	cmd := exec.CommandContext(ctx, "/usr/bin/security", "delete-generic-password", "-s", service, "-a", account)
	if err := cmd.Run(); err != nil {
		return errors.New("failed to delete token from macOS Keychain")
	}
	return nil
}

// Kind reports "fine_grained_pat".
func (k *KeychainPATSource) Kind() string { return "fine_grained_pat" }
