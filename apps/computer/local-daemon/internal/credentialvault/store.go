package credentialvault

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	vaultfs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	vaultSubdirName       = "credential-vault"
	encryptedVaultFile    = "credential-vault.enc"
	metadataIndexFile     = "credential-vault.meta.json"
	fallbackKeyFile       = "credential-vault.fallback.key"
	vaultEnvelopeAAD      = "lingerx/credential-vault/v1"
	vaultEnvelopeVersion  = 1
	masterKeyBytes        = 32
	maxVaultFileBytes     = 8 * 1024 * 1024
	maxMetaFileBytes      = 2 * 1024 * 1024
	maxFallbackKeyBytes   = 256
	maxVaultEntries       = 500
	maxFieldValueChars    = 4096
	maxNotesChars         = 2048
	maxContactCustomField = 20
)

// ServiceOptions configures a local encrypted Credential Vault Service.
type ServiceOptions struct {
	StateDirectory string
	// AllowPrivateFSFallback permits using an owner-only privatefs 32-byte key
	// when no Desktop safeStorage master key has been pushed (e.g. headless
	// daemon or automated tests). Never stores plaintext secrets on disk.
	AllowPrivateFSFallback bool
	Now                    func() time.Time
}

type encryptedVaultDisk struct {
	Version        int            `json:"version"`
	KeyFingerprint string         `json:"key_fingerprint"`
	Backend        StorageBackend `json:"backend"`
	NonceBase64    string         `json:"nonce_base64"`
	CipherBase64   string         `json:"ciphertext_base64"`
	UpdatedAt      string         `json:"updated_at"`
}

type vaultPlaintextBundle struct {
	Version int                    `json:"version"`
	Entries map[string]storedEntry `json:"entries"`
}

type storedEntry struct {
	Metadata EntryMetadata `json:"metadata"`
	Secrets  SecretPayload `json:"secrets"`
}

type metadataIndexDisk struct {
	Version int             `json:"version"`
	Entries []EntryMetadata `json:"entries"`
}

// SecureFormFiller injects verified form fields directly into an active local
// browser DOM inside local-daemon without ever exposing values to an Agent.
type SecureFormFiller func(req SecureFormFillRequest) (SecureFormFillResult, error)

// Service manages the Local Fill-Not-Reveal Credential Vault with AES-256-GCM
// encryption at rest and hard domain isolation at fill time.
type Service struct {
	mu                     sync.Mutex
	dir                    string
	allowPrivateFSFallback bool
	now                    func() time.Time

	masterKey      []byte
	keyFingerprint string
	backend        StorageBackend
	scrubber       *SecretScrubber
	filler         SecureFormFiller
}

// NewService constructs a Service storing encrypted records under
// <StateDirectory>/credential-vault.
func NewService(opts ServiceOptions) (*Service, error) {
	if strings.TrimSpace(opts.StateDirectory) == "" {
		return nil, errors.New("credential vault requires a state directory")
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	dir := filepath.Join(opts.StateDirectory, vaultSubdirName)
	return &Service{
		dir:                    dir,
		allowPrivateFSFallback: opts.AllowPrivateFSFallback,
		now:                    nowFn,
		backend:                BackendUnavailable,
		scrubber:               NewSecretScrubber(defaultScrubberTTL, defaultScrubberMaxEntries),
	}, nil
}

// Close scrubs the in-memory master key and active secret scrubber.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ZeroBytes(s.masterKey)
	s.masterKey = nil
	s.keyFingerprint = ""
	s.scrubber.Clear()
}

// Scrubber returns the shared SecretScrubber guarding browser outputs and logs.
func (s *Service) Scrubber() *SecretScrubber {
	if s == nil {
		return nil
	}
	return s.scrubber
}

// SetSecureFormFiller installs the localtools browser DOM injection callback.
func (s *Service) SetSecureFormFiller(filler SecureFormFiller) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.filler = filler
}

// UnlockWithMasterKey installs a 32-byte Vault Master Key (for example one
// unsealed by Electron safeStorage / OS Keychain) into volatile RAM.
func (s *Service) UnlockWithMasterKey(key []byte, backend StorageBackend) error {
	if len(key) != masterKeyBytes {
		return newVaultError(http.StatusBadRequest, "INVALID_MASTER_KEY", "Vault master key must be exactly 32 bytes")
	}
	if isAllZeroBytes(key) {
		return newVaultError(http.StatusBadRequest, "INVALID_MASTER_KEY", "Vault master key must not be all zeros")
	}
	if !isValidUnlockBackend(backend) {
		return newVaultError(http.StatusBadRequest, "INVALID_BACKEND", "Unsupported credential vault storage backend")
	}
	if backend == "" || backend == BackendUnavailable {
		backend = BackendSafeStorage
	}
	fp := fingerprintKey(key)

	s.mu.Lock()
	defer s.mu.Unlock()

	// Verify key compatibility cryptographically (AEAD decrypt) if an encrypted vault already exists on disk.
	if env, ok, err := s.readEncryptedEnvelopeLocked(); err != nil {
		return err
	} else if ok {
		if env.KeyFingerprint != "" && env.KeyFingerprint != fp {
			return newVaultError(http.StatusConflict, "VAULT_KEY_MISMATCH", "Provided master key does not match the encrypted local vault")
		}
		if _, decErr := s.loadBundleLocked(key); decErr != nil {
			var vErr *VaultError
			if errors.As(decErr, &vErr) && vErr.Code == "VAULT_DECRYPT_FAILED" {
				return newVaultError(http.StatusConflict, "VAULT_KEY_MISMATCH", "Provided master key does not match the encrypted local vault")
			}
			return decErr
		}
	}

	ZeroBytes(s.masterKey)
	s.masterKey = make([]byte, masterKeyBytes)
	copy(s.masterKey, key)
	s.keyFingerprint = fp
	s.backend = backend
	return nil
}

// Status reports passive non-secret vault status without probing OS keychains.
func (s *Service) Status() VaultStatus {
	s.mu.Lock()
	defer s.mu.Unlock()

	meta := s.readMetadataIndexBestEffortLocked()
	env, hasEnv, envErr := s.readEncryptedEnvelopeLocked()
	if envErr != nil {
		return VaultStatus{
			Available:      false,
			StorageBackend: s.backend,
			Locked:         len(s.masterKey) != masterKeyBytes,
			EntryCount:     len(meta),
			DegradedReason: degradedReasonFromEnvelopeErr(envErr),
		}
	}

	backend := s.backend
	locked := len(s.masterKey) != masterKeyBytes
	if locked && hasEnv && env.Backend != "" {
		backend = env.Backend
	}
	if locked && s.allowPrivateFSFallback && (!hasEnv || env.Backend == BackendPrivateFS) {
		backend = BackendPrivateFS
		if reason := s.verifyPrivateFSFallbackStatusLocked(env, hasEnv); reason != "" {
			return VaultStatus{
				Available:      false,
				StorageBackend: BackendPrivateFS,
				Locked:         true,
				EntryCount:     len(meta),
				DegradedReason: reason,
			}
		}
		locked = false
	}

	available := !locked || hasEnv || s.allowPrivateFSFallback
	return VaultStatus{
		Available:      available,
		StorageBackend: backend,
		Locked:         locked && hasEnv,
		EntryCount:     len(meta),
	}
}

// ListMetadata returns non-secret entry metadata matching filter. When
// filter.IncludeReadableContacts is true and the vault can be decrypted,
// contact entries with AllowAgentRead=true include their non-secret
// ContactFields; all login, totp, and fill-only contact entries NEVER include
// secret values.
func (s *Service) ListMetadata(filter ListFilter) ([]EntryMetadata, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var items []EntryMetadata
	bundle, unlocked, err := s.tryLoadBundleIfAvailableLocked()
	if err != nil {
		return nil, err
	}
	if unlocked {
		items = make([]EntryMetadata, 0, len(bundle.Entries))
		for _, entry := range bundle.Entries {
			meta := cloneMetadata(entry.Metadata)
			meta.ContactFields = nil
			if filter.IncludeReadableContacts && entry.Metadata.Kind == KindContact && entry.Metadata.AllowAgentRead {
				meta.ContactFields = cloneStringMap(entry.Secrets.ContactFields)
			}
			items = append(items, meta)
		}
	} else {
		items = s.readMetadataIndexBestEffortLocked()
		for i := range items {
			items[i].ContactFields = nil
		}
	}

	filtered := make([]EntryMetadata, 0, len(items))
	tagFilter := strings.ToLower(strings.TrimSpace(filter.Tag))
	for _, item := range items {
		if filter.Kind != "" && item.Kind != filter.Kind {
			continue
		}
		if filter.Domain != "" && !HostMatchesQuery(filter.Domain, item.Domains) {
			continue
		}
		if tagFilter != "" && !hasTagCaseInsensitive(item.Tags, tagFilter) {
			continue
		}
		filtered = append(filtered, item)
	}
	sort.Slice(filtered, func(i, j int) bool {
		if filtered[i].UpdatedAt != filtered[j].UpdatedAt {
			return filtered[i].UpdatedAt > filtered[j].UpdatedAt
		}
		return filtered[i].VaultRef < filtered[j].VaultRef
	})
	return filtered, nil
}

// SaveEntry creates or updates an encrypted credential vault entry and updates
// the non-secret metadata index atomically.
func (s *Service) SaveEntry(req SaveEntryRequest) (EntryMetadata, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	key, backend, err := s.ensureKeyLocked()
	if err != nil {
		return EntryMetadata{}, err
	}
	bundle, err := s.loadBundleLocked(key)
	if err != nil {
		return EntryMetadata{}, err
	}

	if err := validateSaveEntryMetadata(req); err != nil {
		return EntryMetadata{}, err
	}

	title := strings.TrimSpace(req.Title)
	if title == "" || len(title) > 120 || hasControlChars(title) {
		return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Entry title must be 1 to 120 printable characters")
	}

	domains, err := NormalizeDomainList(req.Domains)
	if err != nil {
		return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_DOMAIN", err.Error())
	}
	if len(domains) == 0 {
		return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_DOMAIN", "At least one bound site domain is required")
	}
	if len(domains) > 20 {
		return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_DOMAIN", "At most 20 bound domains are allowed per entry")
	}

	vaultRef := strings.TrimSpace(req.VaultRef)
	if vaultRef == "" {
		vaultRef = generateVaultRef(title, domains[0], bundle.Entries)
	} else {
		vaultRef = strings.ToLower(vaultRef)
		if !VaultRefPattern.MatchString(vaultRef) {
			return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_VAULT_REF", "vault_ref must match ^vault_[a-z0-9][a-z0-9_-]{1,63}$")
		}
	}

	existing, exists := bundle.Entries[vaultRef]
	if exists && existing.Metadata.Kind != req.Kind {
		return EntryMetadata{}, newVaultError(http.StatusConflict, "INVALID_ENTRY", "Cannot change entry kind for an existing vault_ref")
	}
	if !exists && len(bundle.Entries) >= maxVaultEntries {
		return EntryMetadata{}, newVaultError(http.StatusConflict, "VAULT_LIMIT_REACHED", "Local credential vault has reached its maximum entry limit")
	}

	nowStr := s.now().UTC().Format(time.RFC3339)
	createdAt := nowStr
	if exists && existing.Metadata.CreatedAt != "" {
		createdAt = existing.Metadata.CreatedAt
	}

	notes := strings.TrimSpace(req.Notes)
	if len(notes) > maxNotesChars {
		return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Notes exceed maximum length")
	}

	meta := EntryMetadata{
		VaultRef:  vaultRef,
		Kind:      req.Kind,
		Title:     title,
		Domains:   domains,
		Tags:      normalizeTags(req.Tags),
		CreatedAt: createdAt,
		UpdatedAt: nowStr,
	}
	secrets := SecretPayload{Notes: notes}

	switch req.Kind {
	case KindLogin:
		username := strings.TrimSpace(req.Username)
		password := req.Password
		if exists && password == "" {
			password = existing.Secrets.Password
		}
		if exists && username == "" {
			username = existing.Secrets.Username
		}
		if username == "" && password == "" {
			return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Login entry requires a username or password")
		}
		if len(username) > maxFieldValueChars || len(password) > maxFieldValueChars {
			return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Login field exceeds maximum length")
		}
		secrets.Username = username
		secrets.Password = password
		meta.AllowAgentRead = false
		if username != "" {
			meta.AvailableFields = append(meta.AvailableFields, "username")
		}
		if password != "" {
			meta.AvailableFields = append(meta.AvailableFields, "password")
		}

	case KindTOTP:
		rawTOTP := strings.TrimSpace(req.TOTPInput)
		totpDigits := req.TOTPDigits
		totpPeriod := req.TOTPPeriod
		totpAlgo := req.TOTPAlgorithm
		reusedExisting := false
		if rawTOTP == "" && exists {
			rawTOTP = existing.Secrets.TOTPSecret
			reusedExisting = true
			if totpDigits == 0 {
				totpDigits = existing.Metadata.TOTPDigits
			}
			if totpPeriod == 0 {
				totpPeriod = existing.Metadata.TOTPPeriod
			}
			if strings.TrimSpace(totpAlgo) == "" {
				totpAlgo = existing.Metadata.TOTPAlgorithm
			}
		}
		parsed, parseErr := ParseTOTPInput(rawTOTP, totpDigits, totpPeriod, totpAlgo)
		if parseErr != nil {
			return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_TOTP", parseErr.Error())
		}
		defer parsed.Clear()
		secrets.TOTPSecret = string(parsed.SecretBase32.Bytes())
		meta.AllowAgentRead = false
		meta.Issuer = strings.TrimSpace(req.Issuer)
		if meta.Issuer == "" {
			if reusedExisting {
				meta.Issuer = existing.Metadata.Issuer
			} else {
				meta.Issuer = parsed.Issuer
			}
		}
		meta.AccountLabel = strings.TrimSpace(req.AccountLabel)
		if meta.AccountLabel == "" {
			if reusedExisting {
				meta.AccountLabel = existing.Metadata.AccountLabel
			} else {
				meta.AccountLabel = parsed.AccountLabel
			}
		}
		if hasControlChars(meta.Issuer) || hasControlChars(meta.AccountLabel) {
			return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "TOTP metadata must not contain control characters")
		}
		meta.TOTPDigits = parsed.Digits
		meta.TOTPPeriod = parsed.Period
		meta.TOTPAlgorithm = parsed.Algorithm
		meta.AvailableFields = []string{"totp_code"}

	case KindContact:
		fields := sanitizeContactFields(req.ContactFields)
		if len(fields) == 0 && exists && len(req.ContactFields) == 0 {
			fields = cloneStringMap(existing.Secrets.ContactFields)
		}
		if len(fields) == 0 {
			return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Contact entry requires at least one populated field")
		}
		secrets.ContactFields = fields
		meta.AllowAgentRead = req.AllowAgentRead
		keys := make([]string, 0, len(fields))
		for k := range fields {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		meta.AvailableFields = keys

	default:
		return EntryMetadata{}, newVaultError(http.StatusBadRequest, "INVALID_ENTRY", "Unsupported vault entry kind")
	}

	bundle.Entries[vaultRef] = storedEntry{Metadata: meta, Secrets: secrets}
	if err := s.persistBundleLocked(key, backend, bundle); err != nil {
		return EntryMetadata{}, err
	}
	return cloneMetadata(meta), nil
}

// RevealEntry decrypts one entry for explicit user inspection inside Desktop
// Settings UI. For TOTP entries it also computes the live code and remaining
// window seconds. This method is NEVER wired to Agent MCP tools or TeamHub.
func (s *Service) RevealEntry(vaultRef string) (RevealedSecret, error) {
	ref := strings.ToLower(strings.TrimSpace(vaultRef))
	if !VaultRefPattern.MatchString(ref) {
		return RevealedSecret{}, newVaultError(http.StatusBadRequest, "INVALID_VAULT_REF", "Invalid vault_ref")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key, _, err := s.ensureKeyLocked()
	if err != nil {
		return RevealedSecret{}, err
	}
	bundle, err := s.loadBundleLocked(key)
	if err != nil {
		return RevealedSecret{}, err
	}
	entry, ok := bundle.Entries[ref]
	if !ok {
		return RevealedSecret{}, newVaultError(http.StatusNotFound, "VAULT_ENTRY_NOT_FOUND", "Credential vault entry not found")
	}

	out := RevealedSecret{
		VaultRef: entry.Metadata.VaultRef,
		Kind:     entry.Metadata.Kind,
		Notes:    entry.Secrets.Notes,
	}
	switch entry.Metadata.Kind {
	case KindLogin:
		out.Username = entry.Secrets.Username
		out.Password = entry.Secrets.Password
	case KindTOTP:
		out.TOTPSecret = entry.Secrets.TOTPSecret
		secretBytes := []byte(entry.Secrets.TOTPSecret)
		defer ZeroBytes(secretBytes)
		codeBuf, remaining, totpErr := GenerateTOTPFromBase32(
			secretBytes,
			s.now(),
			entry.Metadata.TOTPDigits,
			entry.Metadata.TOTPPeriod,
			entry.Metadata.TOTPAlgorithm,
		)
		if totpErr != nil {
			return RevealedSecret{}, newVaultError(http.StatusInternalServerError, "TOTP_COMPUTE_FAILED", "Failed to compute TOTP code")
		}
		defer codeBuf.Clear()
		out.TOTPCode = string(codeBuf.Bytes())
		out.TOTPRemainingSeconds = remaining
		out.TOTPPeriod = entry.Metadata.TOTPPeriod
		if out.TOTPPeriod == 0 {
			out.TOTPPeriod = DefaultTOTPPeriod
		}
	case KindContact:
		out.ContactFields = cloneStringMap(entry.Secrets.ContactFields)
	}
	return out, nil
}

// DeleteEntry removes one entry by vault_ref from both the encrypted vault and
// metadata index.
func (s *Service) DeleteEntry(vaultRef string) error {
	ref := strings.ToLower(strings.TrimSpace(vaultRef))
	if !VaultRefPattern.MatchString(ref) {
		return newVaultError(http.StatusBadRequest, "INVALID_VAULT_REF", "Invalid vault_ref")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key, backend, err := s.ensureKeyLocked()
	if err != nil {
		return err
	}
	bundle, err := s.loadBundleLocked(key)
	if err != nil {
		return err
	}
	if _, ok := bundle.Entries[ref]; !ok {
		return newVaultError(http.StatusNotFound, "VAULT_ENTRY_NOT_FOUND", "Credential vault entry not found")
	}
	delete(bundle.Entries, ref)
	return s.persistBundleLocked(key, backend, bundle)
}

// ClearAll removes all vault entries, deletes persisted encrypted vault files,
// and scrubs active secret caches in memory.
func (s *Service) ClearAll() (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	defer func() {
		ZeroBytes(s.masterKey)
		s.masterKey = nil
		s.keyFingerprint = ""
		s.backend = BackendUnavailable
		s.scrubber.Clear()
	}()

	if err := verifyVaultDirSafeForClear(s.dir); err != nil {
		return 0, err
	}

	meta := s.readMetadataIndexBestEffortLocked()
	removed := len(meta)
	if key, _, ok := s.tryExistingKeyLocked(); ok && len(key) == masterKeyBytes {
		if bundle, loadErr := s.loadBundleLocked(key); loadErr == nil && len(bundle.Entries) > removed {
			removed = len(bundle.Entries)
		}
	}

	for _, name := range []string{encryptedVaultFile, metadataIndexFile, fallbackKeyFile} {
		path := filepath.Join(s.dir, name)
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return 0, fmt.Errorf("remove vault file: %w", err)
		}
	}
	return removed, nil
}

// ResolveForFill verifies that pageURL strictly matches the entry's bound
// domain whitelist and resolves the requested fields into ephemeral SecureBytes
// buffers. TOTP codes are computed on demand at the exact moment of fill.
// Callers MUST invoke resolved.Clear() in defer.
func (s *Service) ResolveForFill(vaultRef, pageURL string, requestedFields []string) (*ResolvedFill, error) {
	ref := strings.ToLower(strings.TrimSpace(vaultRef))
	if !VaultRefPattern.MatchString(ref) {
		return nil, newVaultError(http.StatusBadRequest, "INVALID_VAULT_REF", "Invalid vault_ref")
	}
	if len(requestedFields) == 0 {
		return nil, newVaultError(http.StatusBadRequest, "INVALID_FIELD", "At least one field must be requested for fill")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	key, _, err := s.ensureKeyLocked()
	if err != nil {
		return nil, err
	}
	bundle, err := s.loadBundleLocked(key)
	if err != nil {
		return nil, err
	}
	entry, ok := bundle.Entries[ref]
	if !ok {
		return nil, newVaultError(http.StatusNotFound, "VAULT_ENTRY_NOT_FOUND", "Credential vault entry not found")
	}

	// Hard domain check BEFORE resolving any secret material.
	host, matched := MatchAnyDomain(pageURL, entry.Metadata.Domains)
	if !matched {
		if host == "" {
			return nil, newVaultError(http.StatusForbidden, "VAULT_DOMAIN_MISMATCH",
				fmt.Sprintf("Refused to inject %s: active browser page has no verified http(s) host", ref))
		}
		return nil, newVaultError(http.StatusForbidden, "VAULT_DOMAIN_MISMATCH",
			fmt.Sprintf("Refused to inject %s on %s: host is outside bound domain whitelist", ref, host))
	}

	resolved := &ResolvedFill{
		VaultRef:     ref,
		Kind:         entry.Metadata.Kind,
		VerifiedHost: host,
		Fields:       make(map[string]*SecureBytes, len(requestedFields)),
	}

	seenFields := make(map[string]struct{}, len(requestedFields))
	for _, rawField := range requestedFields {
		field := strings.ToLower(strings.TrimSpace(rawField))
		if field == "" {
			resolved.Clear()
			return nil, newVaultError(http.StatusBadRequest, "INVALID_FIELD", "Empty vault field name")
		}
		if _, dup := seenFields[field]; dup {
			continue
		}
		seenFields[field] = struct{}{}
		switch entry.Metadata.Kind {
		case KindLogin:
			switch field {
			case "username":
				if entry.Secrets.Username == "" {
					resolved.Clear()
					return nil, newVaultError(http.StatusBadRequest, "VAULT_FIELD_MISSING", "Vault entry has no username")
				}
				resolved.Fields[field] = NewSecureBytesFromString(entry.Secrets.Username)
			case "password":
				if entry.Secrets.Password == "" {
					resolved.Clear()
					return nil, newVaultError(http.StatusBadRequest, "VAULT_FIELD_MISSING", "Vault entry has no password")
				}
				resolved.Fields[field] = NewSecureBytesFromString(entry.Secrets.Password)
			default:
				resolved.Clear()
				return nil, newVaultError(http.StatusBadRequest, "INVALID_FIELD", fmt.Sprintf("Unsupported login field %q", field))
			}

		case KindTOTP:
			if field != "totp_code" && field != "code" && field != "otp" {
				resolved.Clear()
				return nil, newVaultError(http.StatusBadRequest, "INVALID_FIELD", fmt.Sprintf("Unsupported TOTP field %q (use totp_code)", field))
			}
			codeBuf, totpErr := func() (*SecureBytes, error) {
				secretBytes := []byte(entry.Secrets.TOTPSecret)
				defer ZeroBytes(secretBytes)
				buf, _, err := GenerateTOTPFromBase32(
					secretBytes,
					s.now(),
					entry.Metadata.TOTPDigits,
					entry.Metadata.TOTPPeriod,
					entry.Metadata.TOTPAlgorithm,
				)
				return buf, err
			}()
			if totpErr != nil {
				resolved.Clear()
				return nil, newVaultError(http.StatusInternalServerError, "TOTP_COMPUTE_FAILED", "Failed to compute TOTP code")
			}
			resolved.Fields[field] = codeBuf

		case KindContact:
			val, found := entry.Secrets.ContactFields[field]
			if !found || val == "" {
				resolved.Clear()
				return nil, newVaultError(http.StatusBadRequest, "VAULT_FIELD_MISSING", fmt.Sprintf("Vault contact entry has no %q field", field))
			}
			resolved.Fields[field] = NewSecureBytesFromString(val)

		default:
			resolved.Clear()
			return nil, newVaultError(http.StatusInternalServerError, "VAULT_CORRUPT", "Unsupported credential vault entry kind")
		}
	}
	return resolved, nil
}

// ExecuteSecureFormFill delegates to the registered localtools browser filler.
func (s *Service) ExecuteSecureFormFill(req SecureFormFillRequest) (SecureFormFillResult, error) {
	s.mu.Lock()
	filler := s.filler
	s.mu.Unlock()
	if filler == nil {
		return SecureFormFillResult{Status: "page_changed_retry", Reason: "browser_unavailable"}, nil
	}
	return filler(req)
}

func (s *Service) ensureKeyLocked() ([]byte, StorageBackend, error) {
	if len(s.masterKey) == masterKeyBytes {
		return s.masterKey, s.backend, nil
	}
	env, hasEnv, err := s.readEncryptedEnvelopeLocked()
	if err != nil {
		return nil, BackendUnavailable, err
	}
	if hasEnv && envelopeRequiresExternalKey(env) {
		return nil, env.Backend, newVaultError(http.StatusLocked, "VAULT_LOCKED",
			"Local credential vault is locked; unlock with OS Keychain / Desktop safeStorage first")
	}
	if !s.allowPrivateFSFallback {
		return nil, BackendUnavailable, newVaultError(http.StatusLocked, "VAULT_LOCKED",
			"Local credential vault requires an unlocked OS Keychain / safeStorage master key")
	}
	var key []byte
	if hasEnv {
		key, err = s.loadExistingFallbackKeyLocked()
	} else {
		key, err = s.loadOrCreateFallbackKeyLocked()
	}
	if err != nil {
		return nil, BackendUnavailable, err
	}
	s.masterKey = key
	s.keyFingerprint = fingerprintKey(key)
	s.backend = BackendPrivateFS
	return s.masterKey, s.backend, nil
}

func (s *Service) tryExistingKeyLocked() ([]byte, StorageBackend, bool) {
	if len(s.masterKey) == masterKeyBytes {
		return s.masterKey, s.backend, true
	}
	if !s.allowPrivateFSFallback {
		return nil, BackendUnavailable, false
	}
	env, hasEnv, envErr := s.readEncryptedEnvelopeLocked()
	if envErr != nil || (hasEnv && envelopeRequiresExternalKey(env)) {
		return nil, BackendUnavailable, false
	}
	path := filepath.Join(s.dir, fallbackKeyFile)
	raw, err := vaultfs.ReadFile(path, maxFallbackKeyBytes)
	if err != nil {
		return nil, BackendUnavailable, false
	}
	key, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
	ZeroBytes(raw)
	if decErr != nil || len(key) != masterKeyBytes || isAllZeroBytes(key) {
		ZeroBytes(key)
		return nil, BackendUnavailable, false
	}
	fp := fingerprintKey(key)
	if hasEnv && env.KeyFingerprint != "" && env.KeyFingerprint != fp {
		ZeroBytes(key)
		return nil, BackendUnavailable, false
	}
	s.masterKey = key
	s.keyFingerprint = fp
	s.backend = BackendPrivateFS
	return s.masterKey, s.backend, true
}

func (s *Service) loadOrCreateFallbackKeyLocked() ([]byte, error) {
	path := filepath.Join(s.dir, fallbackKeyFile)
	for attempt := 0; attempt < maxFallbackKeyCreateRetries; attempt++ {
		raw, err := vaultfs.ReadFile(path, maxFallbackKeyBytes)
		if err == nil {
			key, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
			ZeroBytes(raw)
			if decErr != nil || len(key) != masterKeyBytes || isAllZeroBytes(key) {
				ZeroBytes(key)
				return nil, errors.New("corrupt credential vault fallback key")
			}
			return key, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("read credential vault fallback key: %w", err)
		}
		if err := vaultfs.EnsureDir(s.dir); err != nil {
			return nil, fmt.Errorf("create credential vault directory: %w", err)
		}
		key := make([]byte, masterKeyBytes)
		if _, err := rand.Read(key); err != nil {
			return nil, fmt.Errorf("generate credential vault key: %w", err)
		}
		encoded := []byte(base64.StdEncoding.EncodeToString(key) + "\n")
		writeErr := vaultfs.WriteFile(path, encoded, true)
		ZeroBytes(encoded)
		if writeErr != nil {
			ZeroBytes(key)
			if errors.Is(writeErr, os.ErrExist) {
				continue
			}
			return nil, fmt.Errorf("persist credential vault key: %w", writeErr)
		}
		return key, nil
	}
	return nil, errors.New("failed to initialize credential vault fallback key")
}

func (s *Service) tryLoadBundleIfAvailableLocked() (*vaultPlaintextBundle, bool, error) {
	key, _, ok := s.tryExistingKeyLocked()
	if !ok || len(key) != masterKeyBytes {
		return nil, false, nil
	}
	bundle, err := s.loadBundleLocked(key)
	if err != nil {
		return nil, false, err
	}
	return bundle, true, nil
}

func (s *Service) readEncryptedEnvelopeLocked() (*encryptedVaultDisk, bool, error) {
	path := filepath.Join(s.dir, encryptedVaultFile)
	raw, err := vaultfs.ReadFile(path, maxVaultFileBytes)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, fmt.Errorf("read encrypted credential vault: %w", err)
	}
	var env encryptedVaultDisk
	if err := json.Unmarshal(raw, &env); err != nil || env.Version != vaultEnvelopeVersion {
		return nil, false, newVaultError(http.StatusInternalServerError, "VAULT_CORRUPT", "Encrypted credential vault file is corrupt")
	}
	return &env, true, nil
}

func (s *Service) loadBundleLocked(key []byte) (*vaultPlaintextBundle, error) {
	env, found, err := s.readEncryptedEnvelopeLocked()
	if err != nil {
		return nil, err
	}
	if !found {
		return &vaultPlaintextBundle{Version: vaultEnvelopeVersion, Entries: map[string]storedEntry{}}, nil
	}
	nonce, err := base64.StdEncoding.DecodeString(env.NonceBase64)
	if err != nil {
		return nil, newVaultError(http.StatusInternalServerError, "VAULT_CORRUPT", "Invalid credential vault nonce")
	}
	ciphertext, err := base64.StdEncoding.DecodeString(env.CipherBase64)
	if err != nil {
		return nil, newVaultError(http.StatusInternalServerError, "VAULT_CORRUPT", "Invalid credential vault ciphertext")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(nonce) != gcm.NonceSize() {
		return nil, newVaultError(http.StatusInternalServerError, "VAULT_CORRUPT", "Invalid credential vault nonce length")
	}
	plaintext, err := gcm.Open(nil, nonce, ciphertext, []byte(vaultEnvelopeAAD))
	if err != nil {
		return nil, newVaultError(http.StatusForbidden, "VAULT_DECRYPT_FAILED", "Failed to decrypt local credential vault")
	}
	defer ZeroBytes(plaintext)

	var bundle vaultPlaintextBundle
	if err := json.Unmarshal(plaintext, &bundle); err != nil || bundle.Version != vaultEnvelopeVersion {
		return nil, newVaultError(http.StatusInternalServerError, "VAULT_CORRUPT", "Failed to parse local credential vault payload")
	}
	if bundle.Entries == nil {
		bundle.Entries = map[string]storedEntry{}
	}
	return &bundle, nil
}

func (s *Service) persistBundleLocked(key []byte, backend StorageBackend, bundle *vaultPlaintextBundle) error {
	if err := vaultfs.EnsureDir(s.dir); err != nil {
		return fmt.Errorf("ensure credential vault dir: %w", err)
	}
	plaintext, err := json.Marshal(bundle)
	if err != nil {
		return err
	}
	defer ZeroBytes(plaintext)

	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return err
	}
	ciphertext := gcm.Seal(nil, nonce, plaintext, []byte(vaultEnvelopeAAD))
	env := encryptedVaultDisk{
		Version:        vaultEnvelopeVersion,
		KeyFingerprint: fingerprintKey(key),
		Backend:        backend,
		NonceBase64:    base64.StdEncoding.EncodeToString(nonce),
		CipherBase64:   base64.StdEncoding.EncodeToString(ciphertext),
		UpdatedAt:      s.now().UTC().Format(time.RFC3339),
	}
	envBytes, err := json.Marshal(env)
	if err != nil {
		return err
	}
	if err := vaultfs.WriteFile(filepath.Join(s.dir, encryptedVaultFile), envBytes, false); err != nil {
		return fmt.Errorf("write encrypted credential vault: %w", err)
	}

	// Persist strictly non-secret metadata index so passive status/listing never
	// needs to prompt OS Keychain or decrypt secret payloads.
	metaItems := make([]EntryMetadata, 0, len(bundle.Entries))
	for _, entry := range bundle.Entries {
		m := cloneMetadata(entry.Metadata)
		m.ContactFields = nil
		metaItems = append(metaItems, m)
	}
	sort.Slice(metaItems, func(i, j int) bool { return metaItems[i].VaultRef < metaItems[j].VaultRef })
	metaBytes, err := json.Marshal(metadataIndexDisk{Version: vaultEnvelopeVersion, Entries: metaItems})
	if err != nil {
		return err
	}
	if err := vaultfs.WriteFile(filepath.Join(s.dir, metadataIndexFile), metaBytes, false); err != nil {
		return fmt.Errorf("write credential vault metadata index: %w", err)
	}
	return nil
}

func (s *Service) readMetadataIndexBestEffortLocked() []EntryMetadata {
	raw, err := vaultfs.ReadFile(filepath.Join(s.dir, metadataIndexFile), maxMetaFileBytes)
	if err != nil {
		return nil
	}
	var idx metadataIndexDisk
	if json.Unmarshal(raw, &idx) != nil {
		return nil
	}
	out := make([]EntryMetadata, 0, len(idx.Entries))
	for _, item := range idx.Entries {
		m := cloneMetadata(item)
		m.ContactFields = nil
		out = append(out, m)
	}
	return out
}

func fingerprintKey(key []byte) string {
	sum := sha256.Sum256(key)
	return hex.EncodeToString(sum[:8])
}

func generateVaultRef(title, firstDomain string, existing map[string]storedEntry) string {
	base := slugify(title)
	if base == "" {
		base = slugify(firstDomain)
	}
	if base == "" {
		base = "entry"
	}
	if len(base) > 36 {
		base = strings.TrimRight(base[:36], "_-")
	}
	candidate := "vault_" + base
	if VaultRefPattern.MatchString(candidate) {
		if _, taken := existing[candidate]; !taken {
			return candidate
		}
	}
	for i := 0; i < 16; i++ {
		var suffix [4]byte
		_, _ = rand.Read(suffix[:])
		alt := "vault_" + base + "_" + hex.EncodeToString(suffix[:])
		if len(alt) > 64 {
			alt = alt[:64]
		}
		if VaultRefPattern.MatchString(alt) {
			if _, taken := existing[alt]; !taken {
				return alt
			}
		}
	}
	var fallback [8]byte
	_, _ = rand.Read(fallback[:])
	return "vault_" + hex.EncodeToString(fallback[:])
}

func slugify(s string) string {
	var b strings.Builder
	lastUnderscore := false
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastUnderscore = false
		} else if !lastUnderscore && b.Len() > 0 {
			b.WriteByte('_')
			lastUnderscore = true
		}
	}
	return strings.Trim(b.String(), "_")
}

var allowedContactFieldKey = func(key string) bool {
	if key == "" || len(key) > 48 {
		return false
	}
	for i := 0; i < len(key); i++ {
		c := key[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func sanitizeContactFields(raw map[string]string) map[string]string {
	if len(raw) == 0 {
		return nil
	}
	out := make(map[string]string, len(raw))
	for _, k := range sortedMapKeys(raw) {
		v := raw[k]
		normKey := strings.ToLower(strings.TrimSpace(k))
		normVal := strings.TrimSpace(v)
		if !allowedContactFieldKey(normKey) || normVal == "" || len(normVal) > maxFieldValueChars {
			continue
		}
		out[normKey] = normVal
		if len(out) >= maxContactCustomField {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func cloneMetadata(m EntryMetadata) EntryMetadata {
	out := m
	out.Domains = slices.Clone(m.Domains)
	out.Tags = slices.Clone(m.Tags)
	out.AvailableFields = slices.Clone(m.AvailableFields)
	out.ContactFields = cloneStringMap(m.ContactFields)
	return out
}

func cloneStringMap(src map[string]string) map[string]string {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]string, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

func hasTagCaseInsensitive(tags []string, wantLower string) bool {
	for _, t := range tags {
		if strings.ToLower(t) == wantLower {
			return true
		}
	}
	return false
}
