package googleoauth

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	recordVersion    = 1
	recordFileName   = "google_oauth.enc"
	keyFileName      = "google_oauth.key"
	sealAAD          = "lingerx/google-oauth/v1"
	masterKeySize    = 32
	maxKeyFileBytes  = 256
	keyBackendFS     = "privatefs"
	keyBackendKeychn = "keychain"
)

// Credentials holds the user's BYO Google Cloud OAuth client metadata and
// selected least-privilege scopes.
type Credentials struct {
	ClientID     string    `json:"client_id"`
	ClientSecret string    `json:"client_secret,omitempty"`
	Scopes       []string  `json:"scopes,omitempty"`
	AccountEmail string    `json:"account_email,omitempty"`
	UpdatedAt    time.Time `json:"updated_at,omitempty"`
}

// String redacts ClientSecret so credentials are never leaked in logs.
func (c Credentials) String() string {
	return fmt.Sprintf("Credentials{ClientID:%q, ClientSecret:[REDACTED], Scopes:%v, AccountEmail:%q}",
		MaskClientID(c.ClientID), c.Scopes, c.AccountEmail)
}

// GoString redacts ClientSecret for %#v formatting.
func (c Credentials) GoString() string { return c.String() }

// TokenSet holds an OAuth 2.0 access and refresh token pair.
type TokenSet struct {
	AccessToken  string    `json:"access_token,omitempty"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	TokenType    string    `json:"token_type,omitempty"`
	Scopes       []string  `json:"scopes,omitempty"`
	ExpiresAt    time.Time `json:"expires_at,omitempty"`
	UpdatedAt    time.Time `json:"updated_at,omitempty"`
}

// String redacts both AccessToken and RefreshToken so secrets are never logged.
func (t TokenSet) String() string {
	return fmt.Sprintf("TokenSet{TokenType:%q, HasAccessToken:%t, HasRefreshToken:%t, ExpiresAt:%s, Scopes:%v}",
		t.TokenType, t.AccessToken != "", t.RefreshToken != "", t.ExpiresAt.UTC().Format(time.RFC3339), t.Scopes)
}

// GoString redacts tokens for %#v formatting.
func (t TokenSet) GoString() string { return t.String() }

// Record is the persisted encrypted payload stored on disk.
type Record struct {
	Version     int         `json:"version"`
	Credentials Credentials `json:"credentials"`
	Token       TokenSet    `json:"token"`
}

// String redacts all secret fields in Record.
func (r Record) String() string {
	return fmt.Sprintf("Record{Version:%d, Credentials:%s, Token:%s}", r.Version, r.Credentials.String(), r.Token.String())
}

// GoString redacts all secret fields in Record for %#v formatting.
func (r Record) GoString() string { return r.String() }

// Store persists encrypted Google OAuth credentials and tokens on the host.
type Store interface {
	Load(ctx context.Context) (Record, bool, error)
	Save(ctx context.Context, record Record) error
	Delete(ctx context.Context) error
	Backend() string
}

// KeyProvider loads, generates, and removes the 32-byte AES-256-GCM master key
// used to seal local Google OAuth credentials.
type KeyProvider interface {
	LoadOrCreateKey(ctx context.Context) ([]byte, string, error)
	DeleteKey(ctx context.Context) error
}

// existingKeyLoader is implemented by KeyProviders that support reading an
// already-created master key without generating or overwriting one. FileStore
// uses it on Load so a transient read failure or cancelled context never
// creates a mismatched key or overwrites an existing Keychain entry.
type existingKeyLoader interface {
	LoadExistingKey(ctx context.Context) ([]byte, string, error)
}

// PrivateFSKeyProvider stores a random 32-byte AES-256 master key inside an
// owner-only file protected by privatefs (0600 on Unix, owner-only ACL on
// Windows).
type PrivateFSKeyProvider struct {
	dir string
}

// NewPrivateFSKeyProvider returns a KeyProvider storing its master key under dir.
func NewPrivateFSKeyProvider(dir string) *PrivateFSKeyProvider {
	return &PrivateFSKeyProvider{dir: dir}
}

// LoadExistingKey reads an already-persisted 32-byte master key without
// creating a new file when absent.
func (p *PrivateFSKeyProvider) LoadExistingKey(ctx context.Context) ([]byte, string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	path := filepath.Join(p.dir, keyFileName)
	raw, err := privatefs.ReadFile(path, maxKeyFileBytes)
	if err != nil {
		return nil, "", fmt.Errorf("read local Google OAuth master key: %w", err)
	}
	key, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
	if decErr != nil || len(key) != masterKeySize {
		return nil, "", errors.New("corrupt local Google OAuth master key file")
	}
	return key, keyBackendFS, nil
}

// LoadOrCreateKey reads an existing 32-byte master key or generates and writes
// one atomically with owner-only permissions.
func (p *PrivateFSKeyProvider) LoadOrCreateKey(ctx context.Context) ([]byte, string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	path := filepath.Join(p.dir, keyFileName)
	raw, err := privatefs.ReadFile(path, maxKeyFileBytes)
	if err == nil {
		key, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
		if decErr != nil || len(key) != masterKeySize {
			return nil, "", errors.New("corrupt local Google OAuth master key file")
		}
		return key, keyBackendFS, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, "", fmt.Errorf("read local Google OAuth master key: %w", err)
	}
	if err := privatefs.EnsureDir(p.dir); err != nil {
		return nil, "", fmt.Errorf("create private Google OAuth directory: %w", err)
	}
	key := make([]byte, masterKeySize)
	if _, err := rand.Read(key); err != nil {
		return nil, "", fmt.Errorf("generate local Google OAuth master key: %w", err)
	}
	encoded := base64.StdEncoding.EncodeToString(key) + "\n"
	if err := privatefs.WriteFileContext(ctx, path, []byte(encoded), true); err != nil {
		// Handle concurrent creation by re-reading if another caller created it first.
		if errors.Is(err, os.ErrExist) {
			raw, readErr := privatefs.ReadFile(path, maxKeyFileBytes)
			if readErr != nil {
				return nil, "", fmt.Errorf("read concurrently created master key: %w", readErr)
			}
			existing, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
			if decErr != nil || len(existing) != masterKeySize {
				return nil, "", errors.New("corrupt local Google OAuth master key file")
			}
			return existing, keyBackendFS, nil
		}
		return nil, "", fmt.Errorf("write local Google OAuth master key: %w", err)
	}
	return key, keyBackendFS, nil
}

// DeleteKey removes the owner-only master key file if present.
func (p *PrivateFSKeyProvider) DeleteKey(_ context.Context) error {
	err := os.Remove(filepath.Join(p.dir, keyFileName))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// StoreOption configures FileStore creation.
type StoreOption func(*FileStore)

// WithKeyProvider overrides the master key provider used by FileStore.
func WithKeyProvider(provider KeyProvider) StoreOption {
	return func(s *FileStore) {
		if provider != nil {
			s.keys = provider
		}
	}
}

// WithPrivateFSOnly forces FileStore to use owner-only privatefs key storage
// without touching the OS keychain (useful in headless servers and tests).
func WithPrivateFSOnly() StoreOption {
	return func(s *FileStore) {
		s.keys = NewPrivateFSKeyProvider(s.dir)
		s.backend = keyBackendFS
	}
}

// FileStore encrypts local Google OAuth credentials and tokens using
// AES-256-GCM and persists them in an owner-only file managed by privatefs.
type FileStore struct {
	mu      sync.Mutex
	dir     string
	keys    KeyProvider
	backend string
}

// NewFileStore constructs a FileStore rooted in dir. By default on macOS it
// bridges to the OS Keychain with automatic fallback to privatefs; on other
// platforms it uses privatefs directly.
func NewFileStore(dir string, opts ...StoreOption) *FileStore {
	store := &FileStore{
		dir:     dir,
		keys:    defaultKeyProvider(dir),
		backend: defaultKeyBackendName(),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(store)
		}
	}
	return store
}

// Backend reports the active master-key storage backend ("keychain" or "privatefs").
func (s *FileStore) Backend() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.backend == "" {
		return keyBackendFS
	}
	return s.backend
}

// Load decrypts and returns the saved Record. When no record exists on disk,
// Load returns (Record{}, false, nil).
func (s *FileStore) Load(ctx context.Context) (Record, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	path := filepath.Join(s.dir, recordFileName)
	sealed, err := privatefs.ReadFile(path, maxCredentialFileSize)
	if errors.Is(err, os.ErrNotExist) {
		return Record{}, false, nil
	}
	if err != nil {
		return Record{}, false, fmt.Errorf("read encrypted Google OAuth store: %w", err)
	}
	var (
		key     []byte
		backend string
	)
	if loader, ok := s.keys.(existingKeyLoader); ok {
		key, backend, err = loader.LoadExistingKey(ctx)
	} else {
		key, backend, err = s.keys.LoadOrCreateKey(ctx)
	}
	if err != nil {
		return Record{}, false, err
	}
	defer clear(key)
	s.backend = backend
	plaintext, err := openAESGCM(key, sealed)
	if err != nil {
		return Record{}, false, fmt.Errorf("decrypt Google OAuth store: %w", err)
	}
	defer clear(plaintext)
	var record Record
	if err := json.Unmarshal(plaintext, &record); err != nil {
		return Record{}, false, fmt.Errorf("decode Google OAuth store: %w", err)
	}
	return record, true, nil
}

// Save encrypts and atomically writes record to the owner-only file.
func (s *FileStore) Save(ctx context.Context, record Record) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := privatefs.EnsureDir(s.dir); err != nil {
		return fmt.Errorf("ensure private Google OAuth directory: %w", err)
	}
	key, backend, err := s.keys.LoadOrCreateKey(ctx)
	if err != nil {
		return err
	}
	defer clear(key)
	s.backend = backend
	record.Version = recordVersion
	plaintext, err := json.Marshal(record)
	if err != nil {
		return fmt.Errorf("encode Google OAuth record: %w", err)
	}
	defer clear(plaintext)
	sealed, err := sealAESGCM(key, plaintext)
	if err != nil {
		return fmt.Errorf("encrypt Google OAuth record: %w", err)
	}
	path := filepath.Join(s.dir, recordFileName)
	if err := privatefs.WriteFileContext(ctx, path, sealed, false); err != nil {
		return fmt.Errorf("write encrypted Google OAuth store: %w", err)
	}
	return nil
}

// Delete removes the encrypted credential file from disk. It is idempotent when
// no record exists.
func (s *FileStore) Delete(_ context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	err := os.Remove(filepath.Join(s.dir, recordFileName))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func sealAESGCM(key, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return aead.Seal(nonce, nonce, plaintext, []byte(sealAAD)), nil
}

func openAESGCM(key, sealed []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(sealed) < aead.NonceSize() {
		return nil, errors.New("ciphertext is too short")
	}
	nonce, ciphertext := sealed[:aead.NonceSize()], sealed[aead.NonceSize():]
	return aead.Open(nil, nonce, ciphertext, []byte(sealAAD))
}

// MaskClientID returns a display-safe masked form of a Google OAuth client ID.
func MaskClientID(clientID string) string {
	trimmed := strings.TrimSpace(clientID)
	if trimmed == "" {
		return ""
	}
	if len(trimmed) <= 12 {
		return trimmed[:min(4, len(trimmed))] + "..."
	}
	return trimmed[:6] + "..." + trimmed[len(trimmed)-6:]
}
