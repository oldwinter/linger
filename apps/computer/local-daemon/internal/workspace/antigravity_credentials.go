package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// Sentinel errors returned by the Antigravity native credential parser and
// serialized compare-and-swap switcher. None of these errors ever include raw
// OAuth tokens or Keychain secrets.
var (
	ErrAntigravityCredentialInvalid          = errors.New("antigravity credential payload is invalid")
	ErrAntigravityCredentialCASConflict      = errors.New("antigravity credential changed concurrently")
	ErrAntigravityCredentialVerifyFailed     = errors.New("antigravity credential read-back verification failed")
	ErrAntigravityCredentialRollbackFailed   = errors.New("antigravity credential rollback failed")
	ErrAntigravityCredentialStoreUnavailable = errors.New("antigravity credential store is unavailable")
)

// AntigravityAccountSummary contains strictly non-secret metadata extracted
// from an Antigravity native OAuth credential payload. Raw access_token,
// refresh_token, and id_token values are never stored in this struct.
type AntigravityAccountSummary struct {
	Email           string     `json:"email,omitempty"`
	DisplayName     string     `json:"display_name,omitempty"`
	Subject         string     `json:"subject,omitempty"`
	AuthMethod      string     `json:"auth_method,omitempty"`
	AccountKeyHash  string     `json:"account_key_hash"`
	PayloadDigest   string     `json:"payload_digest"`
	HasAccessToken  bool       `json:"has_access_token"`
	HasRefreshToken bool       `json:"has_refresh_token"`
	HasIDToken      bool       `json:"has_id_token"`
	ExpiresAt       *time.Time `json:"expires_at,omitempty"`
}

// AntigravityNativeCredential pairs an opaque native credential payload with
// its parsed redacted summary. Its String, GoString, and LogValue methods
// always emit redacted metadata and never expose raw token bytes.
type AntigravityNativeCredential struct {
	raw         []byte
	Summary     AntigravityAccountSummary
	StorageMode AntigravityCredentialStorageMode
}

// RawBytes returns a defensive copy of the raw credential payload bytes.
func (c AntigravityNativeCredential) RawBytes() []byte {
	if len(c.raw) == 0 {
		return nil
	}
	return append([]byte(nil), c.raw...)
}

// String implements fmt.Stringer with redacted non-secret fields only.
func (c AntigravityNativeCredential) String() string {
	return fmt.Sprintf(
		"AntigravityNativeCredential{storage=%s, account_key_hash=%s, payload_digest=%s, has_access=%t, has_refresh=%t, has_id=%t}",
		c.StorageMode,
		shortDigest(c.Summary.AccountKeyHash),
		shortDigest(c.Summary.PayloadDigest),
		c.Summary.HasAccessToken,
		c.Summary.HasRefreshToken,
		c.Summary.HasIDToken,
	)
}

// GoString implements fmt.GoStringer with redacted non-secret fields only so
// `%#v` formatting cannot leak raw OAuth secrets.
func (c AntigravityNativeCredential) GoString() string {
	return c.String()
}

// LogValue implements slog.LogValuer so structured logs never serialize raw
// credential bytes.
func (c AntigravityNativeCredential) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("storage_mode", string(c.StorageMode)),
		slog.String("account_key_hash", shortDigest(c.Summary.AccountKeyHash)),
		slog.String("payload_digest", shortDigest(c.Summary.PayloadDigest)),
		slog.String("auth_method", c.Summary.AuthMethod),
		slog.Bool("has_access", c.Summary.HasAccessToken),
		slog.Bool("has_refresh", c.Summary.HasRefreshToken),
		slog.Bool("has_id", c.Summary.HasIDToken),
	)
}

func shortDigest(digest string) string {
	if len(digest) > 12 {
		return digest[:12]
	}
	return digest
}

func sha256HexBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// ParseAntigravityNativeCredential validates and parses a raw Antigravity
// native OAuth credential payload (plain JSON or macOS Keychain hex-encoded
// JSON) and returns a redacted account summary without retaining raw secrets.
func ParseAntigravityNativeCredential(raw []byte) (AntigravityAccountSummary, error) {
	normalized, summary, err := parseAntigravityNativeCredentialNormalized(raw)
	if err != nil {
		return AntigravityAccountSummary{}, err
	}
	_ = normalized
	return summary, nil
}

// AntigravityCredentialAccessToken extracts the transient OAuth access_token
// from raw for host-local userinfo enrichment when id_token claims lack email
// or subject. Callers must never persist, log, or transmit the returned token.
func AntigravityCredentialAccessToken(raw []byte) string {
	decoded := bytes.TrimSpace(DecodeAntigravityKeychainSecret(raw))
	if len(decoded) == 0 || len(decoded) > antigravitySeedFileLimit {
		return ""
	}
	var root map[string]any
	if err := json.Unmarshal(decoded, &root); err != nil || root == nil {
		return ""
	}
	tokenObj := unwrapAntigravityCredentialObject(root)
	return firstJSONString(tokenObj, "access_token", "accessToken")
}

// ComputeAntigravityAccountKeyHash recomputes the deterministic redacted
// account key hash after optional userinfo enrichment of subject or email.
func ComputeAntigravityAccountKeyHash(subject, email string, raw []byte) string {
	decoded := bytes.TrimSpace(DecodeAntigravityKeychainSecret(raw))
	refreshToken := ""
	if len(decoded) > 0 && len(decoded) <= antigravitySeedFileLimit {
		var root map[string]any
		if json.Unmarshal(decoded, &root) == nil && root != nil {
			tokenObj := unwrapAntigravityCredentialObject(root)
			refreshToken = firstJSONString(tokenObj, "refresh_token", "refreshToken")
		}
	}
	return computeAntigravityAccountKeyHash(strings.TrimSpace(subject), strings.TrimSpace(email), refreshToken, decoded)
}

func parseAntigravityNativeCredentialNormalized(raw []byte) ([]byte, AntigravityAccountSummary, error) {
	if len(raw) == 0 || len(raw) > antigravitySeedFileLimit {
		return nil, AntigravityAccountSummary{}, ErrAntigravityCredentialInvalid
	}
	decoded := DecodeAntigravityKeychainSecret(raw)
	normalized := bytes.TrimSpace(decoded)
	if len(normalized) == 0 || len(normalized) > antigravitySeedFileLimit {
		return nil, AntigravityAccountSummary{}, ErrAntigravityCredentialInvalid
	}
	var root map[string]any
	if err := json.Unmarshal(normalized, &root); err != nil || root == nil {
		return nil, AntigravityAccountSummary{}, ErrAntigravityCredentialInvalid
	}

	tokenObj := unwrapAntigravityCredentialObject(root)
	accessToken := firstJSONString(tokenObj, "access_token", "accessToken")
	refreshToken := firstJSONString(tokenObj, "refresh_token", "refreshToken")
	idToken := firstJSONString(tokenObj, "id_token", "idToken")
	if accessToken == "" && refreshToken == "" && idToken == "" {
		return nil, AntigravityAccountSummary{}, ErrAntigravityCredentialInvalid
	}

	jwtClaims := parseUnverifiedJWTClaims(idToken)
	email := firstNonEmptyString(
		jwtClaims.email,
		firstJSONString(tokenObj, "email", "id_token_email", "idTokenEmail", "account", "user_email", "userEmail"),
		firstJSONString(root, "email", "id_token_email", "idTokenEmail", "account", "user_email", "userEmail"),
	)
	displayName := firstNonEmptyString(
		jwtClaims.name,
		firstJSONString(tokenObj, "display_name", "displayName", "name"),
		firstJSONString(root, "display_name", "displayName", "name"),
	)
	subject := firstNonEmptyString(
		jwtClaims.sub,
		firstJSONString(tokenObj, "sub", "subject"),
		firstJSONString(root, "sub", "subject"),
	)
	authMethod := firstNonEmptyString(
		firstJSONString(tokenObj, "auth_method", "authMethod", "auth_type", "authType"),
		firstJSONString(root, "auth_method", "authMethod", "auth_type", "authType"),
		"oauth",
	)
	expiresAt := parseAntigravityExpiry(tokenObj)
	if expiresAt == nil {
		expiresAt = parseAntigravityExpiry(root)
	}
	if expiresAt == nil && jwtClaims.exp != nil {
		t := jwtClaims.exp.UTC()
		expiresAt = &t
	}

	accountKeyHash := computeAntigravityAccountKeyHash(subject, email, refreshToken, normalized)
	summary := AntigravityAccountSummary{
		Email:           email,
		DisplayName:     displayName,
		Subject:         subject,
		AuthMethod:      authMethod,
		AccountKeyHash:  accountKeyHash,
		PayloadDigest:   sha256HexBytes(normalized),
		HasAccessToken:  accessToken != "",
		HasRefreshToken: refreshToken != "",
		HasIDToken:      idToken != "",
		ExpiresAt:       expiresAt,
	}
	return normalized, summary, nil
}

func unwrapAntigravityCredentialObject(root map[string]any) map[string]any {
	if hasAnyAntigravityTokenField(root) {
		return root
	}
	for _, key := range []string{"token", "oauth", "credentials", "oauth_token", "oauthToken"} {
		if nested, ok := root[key].(map[string]any); ok && hasAnyAntigravityTokenField(nested) {
			return nested
		}
	}
	return root
}

func hasAnyAntigravityTokenField(obj map[string]any) bool {
	return firstJSONString(obj, "access_token", "accessToken", "refresh_token", "refreshToken", "id_token", "idToken") != ""
}

func firstJSONString(obj map[string]any, keys ...string) string {
	for _, key := range keys {
		raw, ok := obj[key]
		if !ok {
			continue
		}
		if s, ok := raw.(string); ok {
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				return trimmed
			}
		}
	}
	return ""
}

func firstNonEmptyString(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

type antigravityJWTClaims struct {
	sub   string
	email string
	name  string
	exp   *time.Time
}

func parseUnverifiedJWTClaims(jwt string) antigravityJWTClaims {
	if jwt == "" {
		return antigravityJWTClaims{}
	}
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 || parts[1] == "" {
		return antigravityJWTClaims{}
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		payload, err = base64.URLEncoding.DecodeString(parts[1])
		if err != nil {
			return antigravityJWTClaims{}
		}
	}
	var claims map[string]any
	if err := json.Unmarshal(payload, &claims); err != nil || claims == nil {
		return antigravityJWTClaims{}
	}
	out := antigravityJWTClaims{
		sub:   firstJSONString(claims, "sub"),
		email: firstJSONString(claims, "email"),
		name:  firstJSONString(claims, "name"),
	}
	if expVal, ok := claims["exp"]; ok {
		out.exp = parseAntigravityTimestampValue(expVal)
	}
	return out
}

func parseAntigravityExpiry(obj map[string]any) *time.Time {
	for _, key := range []string{"expiry_date", "expiryDate", "expires_at", "expiresAt", "expiry"} {
		raw, ok := obj[key]
		if !ok || raw == nil {
			continue
		}
		if ts := parseAntigravityTimestampValue(raw); ts != nil {
			return ts
		}
	}
	return nil
}

func parseAntigravityTimestampValue(raw any) *time.Time {
	switch v := raw.(type) {
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
			return nil
		}
		n := int64(v)
		var ts time.Time
		if n >= 1_000_000_000_000 {
			ts = time.UnixMilli(n).UTC()
		} else {
			ts = time.Unix(n, 0).UTC()
		}
		return &ts
	case string:
		trimmed := strings.TrimSpace(v)
		if trimmed == "" {
			return nil
		}
		for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
			if parsed, err := time.Parse(layout, trimmed); err == nil {
				utc := parsed.UTC()
				return &utc
			}
		}
	}
	return nil
}

func computeAntigravityAccountKeyHash(subject, email, refreshToken string, normalized []byte) string {
	sum := sha256.New()
	switch {
	case subject != "":
		_, _ = fmt.Fprintf(sum, "sub\x00%s", subject)
	case email != "":
		_, _ = fmt.Fprintf(sum, "email\x00%s", strings.ToLower(email))
	case refreshToken != "":
		_, _ = fmt.Fprintf(sum, "refresh\x00%s", refreshToken)
	default:
		_, _ = sum.Write([]byte("payload\x00"))
		_, _ = sum.Write(normalized)
	}
	return hex.EncodeToString(sum.Sum(nil))
}

// AntigravityCredentialStore abstracts reading, writing, and deleting the
// native Antigravity credential backing store (macOS Keychain or private file
// store).
type AntigravityCredentialStore interface {
	StorageMode() AntigravityCredentialStorageMode
	Read(ctx context.Context) (payload []byte, present bool, err error)
	Write(ctx context.Context, payload []byte) error
	Delete(ctx context.Context) error
}

type antigravityKeychainStore struct{}

func (antigravityKeychainStore) StorageMode() AntigravityCredentialStorageMode {
	return AntigravityStorageKeychain
}

func (antigravityKeychainStore) Read(ctx context.Context) ([]byte, bool, error) {
	return readAntigravityKeychainSecret(ctx)
}

func (antigravityKeychainStore) Write(ctx context.Context, payload []byte) error {
	return writeAntigravityKeychainSecret(ctx, payload)
}

func (antigravityKeychainStore) Delete(ctx context.Context) error {
	return deleteAntigravityKeychainSecret(ctx)
}

type antigravityFileCredentialStore struct {
	appDataDir string
	mode       AntigravityCredentialStorageMode
}

func (s antigravityFileCredentialStore) StorageMode() AntigravityCredentialStorageMode {
	if s.mode != "" {
		return s.mode
	}
	return AntigravityStorageFileStore
}

func (s antigravityFileCredentialStore) tokenPath() string {
	return filepath.Join(s.appDataDir, antigravityOAuthTokenFile)
}

func (s antigravityFileCredentialStore) Read(ctx context.Context) ([]byte, bool, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
	}
	data, err := readAntigravitySeedFile(s.appDataDir, antigravityOAuthTokenFile)
	if err != nil {
		return nil, false, errors.New("antigravity file credential could not be read")
	}
	if data == nil {
		return nil, false, nil
	}
	return data, true, nil
}

func (s antigravityFileCredentialStore) Write(ctx context.Context, payload []byte) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	if len(payload) == 0 || len(payload) > antigravitySeedFileLimit {
		return ErrAntigravityCredentialInvalid
	}
	if err := privatefs.EnsureDir(s.appDataDir); err != nil {
		return errors.New("antigravity credential directory could not be prepared")
	}
	if info, err := os.Lstat(s.tokenPath()); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return errors.New("antigravity credential file path is unsafe")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return errors.New("antigravity credential file could not be inspected")
	}
	if err := privatefs.WriteFile(s.tokenPath(), payload, false); err != nil {
		return errors.New("antigravity file credential could not be written")
	}
	return nil
}

func (s antigravityFileCredentialStore) Delete(ctx context.Context) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	if err := os.Remove(s.tokenPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.New("antigravity file credential could not be removed")
	}
	return nil
}

func resolveAntigravityCredentialStore(environment map[string]string) (AntigravityCredentialStore, error) {
	appDataDir := AntigravityUserAppDataDir(environment)
	eligible, baseline := AntigravityKeychainEligibility(currentAntigravityGOOS(), environment, appDataDir)
	if eligible {
		return antigravityKeychainStore{}, nil
	}
	if appDataDir == "" {
		return nil, ErrAntigravityCredentialStoreUnavailable
	}
	return antigravityFileCredentialStore{appDataDir: appDataDir, mode: baseline}, nil
}

// AntigravityCredentialSwitcherOptions configures a serialized Antigravity
// native credential compare-and-swap switcher.
type AntigravityCredentialSwitcherOptions struct {
	// ResolveStore overrides default OS Keychain / file store selection (tests).
	ResolveStore func(environment map[string]string) (AntigravityCredentialStore, error)
	// Revision overrides zero-prompt revision fingerprinting (tests).
	Revision func(environment map[string]string) string
	// OnSwitched runs immediately after a verified credential write while the
	// switcher mutex is held so parked `agy acp` residents are evicted and quota
	// cooldowns are invalidated atomically before subsequent switches proceed.
	OnSwitched func(result AntigravityCredentialSwitchResult) error
	// Logger receives strictly redacted operational events.
	Logger *slog.Logger
}

// AntigravityCredentialSwitchRequest specifies a compare-and-swap native
// credential write.
type AntigravityCredentialSwitchRequest struct {
	Environment map[string]string
	// TargetPayload is the raw JSON OAuth credential payload to write.
	TargetPayload []byte
	// ExpectedRevision, when non-empty, requires the zero-prompt credential
	// revision fingerprint to match before reading or writing.
	ExpectedRevision string
	// ExpectedPayloadDigest, when non-empty, requires the current stored
	// credential's SHA-256 hex digest to match before writing.
	ExpectedPayloadDigest string
	// RequireAbsent requires no credential to currently exist in the target
	// store before writing.
	RequireAbsent bool
}

// AntigravityCredentialSwitchResult reports the redacted outcome of one CAS
// credential switch.
type AntigravityCredentialSwitchResult struct {
	StorageMode   AntigravityCredentialStorageMode `json:"storage_mode"`
	Account       AntigravityAccountSummary        `json:"account"`
	PreviousHash  string                           `json:"previous_payload_digest,omitempty"`
	Revision      string                           `json:"revision"`
	Changed       bool                             `json:"changed"`
	RolledBack    bool                             `json:"rolled_back,omitempty"`
	InvalidatedOK bool                             `json:"invalidated_ok"`
}

// AntigravityCredentialSwitcher serializes native Antigravity Keychain and
// file-backed credential reads and compare-and-swap switches with read-back
// verification, automatic rollback on failure, and post-switch resident/cooldown
// invalidation.
type AntigravityCredentialSwitcher struct {
	mu           sync.Mutex
	resolveStore func(environment map[string]string) (AntigravityCredentialStore, error)
	revisionFunc func(environment map[string]string) string
	onSwitched   func(result AntigravityCredentialSwitchResult) error
	logger       *slog.Logger
}

// NewAntigravityCredentialSwitcher constructs a serialized native credential
// switcher with the provided options.
func NewAntigravityCredentialSwitcher(opts AntigravityCredentialSwitcherOptions) *AntigravityCredentialSwitcher {
	return &AntigravityCredentialSwitcher{
		resolveStore: opts.ResolveStore,
		revisionFunc: opts.Revision,
		onSwitched:   opts.OnSwitched,
		logger:       opts.Logger,
	}
}

func (s *AntigravityCredentialSwitcher) storeFor(environment map[string]string) (AntigravityCredentialStore, error) {
	if s != nil && s.resolveStore != nil {
		return s.resolveStore(environment)
	}
	return resolveAntigravityCredentialStore(environment)
}

func (s *AntigravityCredentialSwitcher) revisionFor(environment map[string]string) string {
	if s != nil && s.revisionFunc != nil {
		return s.revisionFunc(environment)
	}
	return AntigravityCredentialRevision(environment)
}

func (s *AntigravityCredentialSwitcher) log() *slog.Logger {
	if s != nil && s.logger != nil {
		return s.logger
	}
	return slog.Default()
}

// ReadCurrent reads and parses the currently active native Antigravity
// credential for environment. On macOS desktop, if Keychain has no item (exit
// 44), it falls back to reading the file-backed token store when present.
func (s *AntigravityCredentialSwitcher) ReadCurrent(
	ctx context.Context,
	environment map[string]string,
) (*AntigravityNativeCredential, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	store, err := s.storeFor(environment)
	if err != nil {
		return nil, false, err
	}
	raw, present, err := store.Read(ctx)
	if err != nil {
		return nil, false, err
	}
	mode := store.StorageMode()
	if !present && mode == AntigravityStorageKeychain && s.resolveStore == nil {
		if appDataDir := AntigravityUserAppDataDir(environment); appDataDir != "" {
			fileStore := antigravityFileCredentialStore{appDataDir: appDataDir, mode: AntigravityStorageFileStore}
			if fileRaw, filePresent, fileErr := fileStore.Read(ctx); fileErr == nil && filePresent {
				raw, present, mode = fileRaw, true, AntigravityStorageFileStore
			}
		}
	}
	if !present {
		return nil, false, nil
	}
	normalized, summary, err := parseAntigravityNativeCredentialNormalized(raw)
	if err != nil {
		return nil, false, err
	}
	return &AntigravityNativeCredential{
		raw:         normalized,
		Summary:     summary,
		StorageMode: mode,
	}, true, nil
}

// Switch performs a serialized compare-and-swap write of req.TargetPayload into
// the active native Antigravity store, verifies the value by reading it back,
// rolls back automatically on any write or read-back verification failure, and
// invokes the configured OnSwitched invalidation callback on success.
func (s *AntigravityCredentialSwitcher) Switch(
	ctx context.Context,
	req AntigravityCredentialSwitchRequest,
) (AntigravityCredentialSwitchResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityCredentialSwitchResult{}, err
	}
	targetNormalized, targetSummary, err := parseAntigravityNativeCredentialNormalized(req.TargetPayload)
	if err != nil {
		return AntigravityCredentialSwitchResult{}, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := ctx.Err(); err != nil {
		return AntigravityCredentialSwitchResult{}, err
	}
	store, err := s.storeFor(req.Environment)
	if err != nil {
		return AntigravityCredentialSwitchResult{}, err
	}
	mode := store.StorageMode()

	if expectedRev := strings.TrimSpace(req.ExpectedRevision); expectedRev != "" {
		currentRev := s.revisionFor(req.Environment)
		if currentRev != expectedRev {
			s.log().Warn("antigravity.credentials.switch_conflict",
				"storage_mode", string(mode),
				"reason", "revision_mismatch",
				"target_account_key_hash", shortDigest(targetSummary.AccountKeyHash),
			)
			return AntigravityCredentialSwitchResult{
				StorageMode: mode,
				Account:     targetSummary,
				Revision:    currentRev,
			}, ErrAntigravityCredentialCASConflict
		}
	}

	prevRaw, prevPresent, err := store.Read(ctx)
	if err != nil {
		return AntigravityCredentialSwitchResult{StorageMode: mode}, err
	}
	var prevNormalized []byte
	var prevDigest string
	if prevPresent {
		prevNormalized = bytes.TrimSpace(DecodeAntigravityKeychainSecret(prevRaw))
		prevDigest = sha256HexBytes(prevNormalized)
	}

	if req.RequireAbsent && prevPresent {
		return AntigravityCredentialSwitchResult{
			StorageMode:  mode,
			PreviousHash: prevDigest,
		}, ErrAntigravityCredentialCASConflict
	}
	if expectedDigest := strings.TrimSpace(req.ExpectedPayloadDigest); expectedDigest != "" && prevDigest != expectedDigest {
		s.log().Warn("antigravity.credentials.switch_conflict",
			"storage_mode", string(mode),
			"reason", "payload_digest_mismatch",
			"target_account_key_hash", shortDigest(targetSummary.AccountKeyHash),
		)
		return AntigravityCredentialSwitchResult{
			StorageMode:  mode,
			PreviousHash: prevDigest,
		}, ErrAntigravityCredentialCASConflict
	}

	if prevPresent && bytes.Equal(prevNormalized, targetNormalized) {
		return AntigravityCredentialSwitchResult{
			StorageMode:   mode,
			Account:       targetSummary,
			PreviousHash:  prevDigest,
			Revision:      s.revisionFor(req.Environment),
			Changed:       false,
			InvalidatedOK: true,
		}, nil
	}

	rollback := func() error {
		rollbackCtx, cancel := context.WithTimeout(context.Background(), antigravityKeychainTimeout)
		defer cancel()
		if prevPresent {
			return store.Write(rollbackCtx, prevRaw)
		}
		return store.Delete(rollbackCtx)
	}

	if writeErr := store.Write(ctx, targetNormalized); writeErr != nil {
		rbErr := rollback()
		result := AntigravityCredentialSwitchResult{
			StorageMode:  mode,
			Account:      targetSummary,
			PreviousHash: prevDigest,
			RolledBack:   rbErr == nil,
		}
		s.log().Warn("antigravity.credentials.switch_write_failed",
			"storage_mode", string(mode),
			"target_account_key_hash", shortDigest(targetSummary.AccountKeyHash),
			"rolled_back", result.RolledBack,
		)
		if rbErr != nil {
			return result, errors.Join(writeErr, ErrAntigravityCredentialRollbackFailed)
		}
		return result, writeErr
	}

	verifyCtx, verifyCancel := context.WithTimeout(context.Background(), antigravityKeychainTimeout)
	readBack, readBackPresent, readBackErr := store.Read(verifyCtx)
	verifyCancel()
	verified := false
	if readBackErr == nil && readBackPresent {
		readBackNormalized := bytes.TrimSpace(DecodeAntigravityKeychainSecret(readBack))
		verified = bytes.Equal(readBackNormalized, targetNormalized)
	}
	if !verified {
		rbErr := rollback()
		result := AntigravityCredentialSwitchResult{
			StorageMode:  mode,
			Account:      targetSummary,
			PreviousHash: prevDigest,
			RolledBack:   rbErr == nil,
		}
		s.log().Warn("antigravity.credentials.switch_verify_failed",
			"storage_mode", string(mode),
			"target_account_key_hash", shortDigest(targetSummary.AccountKeyHash),
			"rolled_back", result.RolledBack,
		)
		if rbErr != nil {
			return result, errors.Join(ErrAntigravityCredentialVerifyFailed, ErrAntigravityCredentialRollbackFailed)
		}
		return result, ErrAntigravityCredentialVerifyFailed
	}

	result := AntigravityCredentialSwitchResult{
		StorageMode:   mode,
		Account:       targetSummary,
		PreviousHash:  prevDigest,
		Revision:      s.revisionFor(req.Environment),
		Changed:       true,
		InvalidatedOK: true,
	}

	var invalidateErr error
	if s.onSwitched != nil {
		if err := s.onSwitched(result); err != nil {
			result.InvalidatedOK = false
			invalidateErr = err
			s.log().Warn("antigravity.credentials.switch_invalidation_failed",
				"storage_mode", string(mode),
				"account_key_hash", shortDigest(targetSummary.AccountKeyHash),
				"error", err,
			)
		}
	}
	s.log().Info("antigravity.credentials.switched",
		"storage_mode", string(mode),
		"account_key_hash", shortDigest(targetSummary.AccountKeyHash),
		"payload_digest", shortDigest(targetSummary.PayloadDigest),
		"revision", shortDigest(result.Revision),
		"invalidated_ok", result.InvalidatedOK,
	)
	return result, invalidateErr
}
