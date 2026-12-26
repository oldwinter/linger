//go:build darwin

package googleoauth

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	keychainCommandTimeout = 5 * time.Second
	// security(1) exits 44 (errSecItemNotFound) when the requested generic
	// password does not exist in the login Keychain.
	keychainExitItemNotFound = 44
)

type darwinKeychainProvider struct {
	dir      string
	fallback *PrivateFSKeyProvider
}

func defaultKeyProvider(dir string) KeyProvider {
	return &darwinKeychainProvider{
		dir:      dir,
		fallback: NewPrivateFSKeyProvider(dir),
	}
}

func defaultKeyBackendName() string {
	return keyBackendKeychn
}

func (p *darwinKeychainProvider) serviceName() string {
	abs, err := filepath.Abs(p.dir)
	if err != nil || abs == "" {
		abs = p.dir
	}
	digest := sha256.Sum256([]byte(abs))
	return "LingerX-GoogleOAuth-" + hex.EncodeToString(digest[:6])
}

func (p *darwinKeychainProvider) LoadExistingKey(ctx context.Context) ([]byte, string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	key, found, readErr := p.readKeychain(ctx)
	if found {
		return key, keyBackendKeychn, nil
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	if existing, backend, err := p.readFallbackOnly(); err == nil {
		return existing, backend, nil
	}
	if readErr != nil {
		return nil, "", readErr
	}
	return nil, "", errors.New("local Google OAuth master key not found in Keychain or privatefs")
}

func (p *darwinKeychainProvider) LoadOrCreateKey(ctx context.Context) ([]byte, string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	key, found, readErr := p.readKeychain(ctx)
	if found {
		return key, keyBackendKeychn, nil
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	// If a privatefs fallback key already exists (e.g., created while Keychain
	// was locked or in headless mode), keep using it so previously sealed
	// records stay readable.
	if existing, backend, err := p.readFallbackOnly(); err == nil {
		return existing, backend, nil
	}
	newKey := make([]byte, masterKeySize)
	if _, err := rand.Read(newKey); err != nil {
		return nil, "", err
	}
	// Only write a new Keychain entry when Keychain explicitly reported the
	// item was absent; never overwrite an existing Keychain key after a locked
	// or transient read failure.
	if readErr == nil && p.writeKeychain(ctx, newKey) == nil {
		return newKey, keyBackendKeychn, nil
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	if shouldRefuseFallbackKey(readErr, p.dir) {
		return nil, "", readErr
	}
	return p.fallback.LoadOrCreateKey(ctx)
}

func (p *darwinKeychainProvider) readFallbackOnly() ([]byte, string, error) {
	raw, err := p.fallback.LoadOrCreateKeyIfPresent()
	if err != nil {
		return nil, "", err
	}
	return raw, keyBackendFS, nil
}

// LoadOrCreateKeyIfPresent reads an existing privatefs key without creating a
// new one.
func (p *PrivateFSKeyProvider) LoadOrCreateKeyIfPresent() ([]byte, error) {
	path := filepath.Join(p.dir, keyFileName)
	raw, err := readExistingPrivateKey(path)
	if err != nil {
		return nil, err
	}
	return raw, nil
}

func readExistingPrivateKey(path string) ([]byte, error) {
	// Reuse privatefs validation so symlinks or unsafe permissions are rejected.
	data, err := privatefs.ReadFile(path, maxKeyFileBytes)
	if err != nil {
		return nil, err
	}
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(data)))
	if err != nil || len(key) != masterKeySize {
		return nil, errors.New("corrupt local Google OAuth master key file")
	}
	return key, nil
}

// readKeychain returns (key, true, nil) when found, (nil, false, nil) when
// Keychain explicitly reported errSecItemNotFound (exit 44), or
// (nil, false, err) for locked/unavailable/cancelled Keychain access.
func (p *darwinKeychainProvider) readKeychain(ctx context.Context) ([]byte, bool, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
	}
	account, err := user.Current()
	if err != nil || account.Username == "" {
		return nil, false, errors.New("resolve current user for macOS Keychain")
	}
	cmdCtx, cancel := context.WithTimeout(ctx, keychainCommandTimeout)
	defer cancel()
	out, err := exec.CommandContext(cmdCtx, "security", "find-generic-password",
		"-a", account.Username, "-s", p.serviceName(), "-w").Output()
	if err != nil {
		if cmdCtx.Err() != nil {
			return nil, false, cmdCtx.Err()
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() == keychainExitItemNotFound {
			return nil, false, nil
		}
		return nil, false, errors.New("read local Google OAuth master key from macOS Keychain")
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(bytes.TrimSpace(out))))
	if err != nil || len(decoded) != masterKeySize {
		return nil, false, errors.New("corrupt local Google OAuth master key in macOS Keychain")
	}
	return decoded, true, nil
}

func (p *darwinKeychainProvider) writeKeychain(ctx context.Context, key []byte) error {
	account, err := user.Current()
	if err != nil || account.Username == "" {
		return errors.New("resolve current user for macOS Keychain")
	}
	cmdCtx, cancel := context.WithTimeout(ctx, keychainCommandTimeout)
	defer cancel()
	encoded := base64.StdEncoding.EncodeToString(key)
	// Use -U to update if a stale entry exists for this directory digest.
	return exec.CommandContext(cmdCtx, "security", "add-generic-password",
		"-U", "-a", account.Username, "-s", p.serviceName(), "-w", encoded).Run()
}

func (p *darwinKeychainProvider) DeleteKey(ctx context.Context) error {
	if account, err := user.Current(); err == nil && account.Username != "" {
		cmdCtx, cancel := context.WithTimeout(ctx, keychainCommandTimeout)
		defer cancel()
		_ = exec.CommandContext(cmdCtx, "security", "delete-generic-password",
			"-a", account.Username, "-s", p.serviceName()).Run()
	}
	return p.fallback.DeleteKey(ctx)
}
