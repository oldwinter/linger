package provider

import (
	"context"
	"encoding/json"
	"log/slog"
	"math"
	"runtime"
	"strings"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	// AntigravityAccountSourceOrca indicates Antigravity accounts are inspected
	// read-only from the locally running Orca runtime.
	AntigravityAccountSourceOrca = "orca"
	// AntigravityAccountSourceNativeSingle indicates Antigravity falls back to
	// the host's single native agy CLI login.
	AntigravityAccountSourceNativeSingle = "native_single"

	orcaAccountListTimeout = 5 * time.Second
)

// AntigravityQuotaBucketInfo holds read-only quota utilization for one
// Antigravity model bucket window reported by Orca.
type AntigravityQuotaBucketInfo struct {
	ID          string     `json:"id"`
	Bucket      string     `json:"bucket"`
	Window      string     `json:"window"`
	UsedPercent int        `json:"used_percent"`
	ResetsAt    *time.Time `json:"resets_at,omitempty"`
}

// AntigravityCurrentAccountInfo holds strictly non-secret metadata describing
// the currently active Antigravity login on the host Computer.
type AntigravityCurrentAccountInfo struct {
	Present     bool                                            `json:"present"`
	AccountID   string                                          `json:"account_id,omitempty"`
	Email       string                                          `json:"email,omitempty"`
	DisplayName string                                          `json:"display_name,omitempty"`
	Subject     string                                          `json:"subject,omitempty"`
	AuthMethod  string                                          `json:"auth_method,omitempty"`
	StorageMode localworkspace.AntigravityCredentialStorageMode `json:"storage_mode"`
}

// AntigravityAccountInfo holds strictly non-secret read-only metadata for one
// Orca-managed Antigravity account.
type AntigravityAccountInfo struct {
	ID           string                       `json:"id"`
	Email        string                       `json:"email,omitempty"`
	DisplayName  string                       `json:"display_name"`
	Subject      string                       `json:"subject,omitempty"`
	AuthMethod   string                       `json:"auth_method,omitempty"`
	IsActive     bool                         `json:"is_active"`
	IsSelected   bool                         `json:"is_selected"`
	QuotaBuckets []AntigravityQuotaBucketInfo `json:"quota_buckets,omitempty"`
	CreatedAt    *time.Time                   `json:"created_at,omitempty"`
	UpdatedAt    *time.Time                   `json:"updated_at,omitempty"`
}

// AntigravityStatusSnapshot is the complete read-only, secret-free Antigravity
// status view returned by AntigravityAccountInspector.
type AntigravityStatusSnapshot struct {
	// Only explicit, account-scoped Orca readings qualify for cooldown checks.
	// Never reconstruct evidence from the display buckets or current selection.
	quotaBySubject       map[string]*orcaRateLimitSnapshot
	IdentityInconclusive bool                                            `json:"-"`
	Source               string                                          `json:"source"`
	OrcaInstalled        bool                                            `json:"orca_installed"`
	StorageMode          localworkspace.AntigravityCredentialStorageMode `json:"storage_mode"`
	CurrentAccount       AntigravityCurrentAccountInfo                   `json:"current_account"`
	Accounts             []AntigravityAccountInfo                        `json:"accounts"`
}

// AntigravityAccountInspectorOptions configures read-only Antigravity status
// inspection across Orca (when installed and running) and native agy CLI
// single-account mode.
type AntigravityAccountInspectorOptions struct {
	Environment  func() map[string]string
	GOOS         func() string
	Now          func() time.Time
	ResolveOrca  func(goos string, env map[string]string) string
	RunOrcaList  func(ctx context.Context, executable string, env map[string]string) ([]byte, error)
	ResolveCLI   func(ctx context.Context, env map[string]string) string
	RunCLIUsage  func(ctx context.Context, executable string, env map[string]string) ([]byte, error)
	ProbeNative  func(env map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool)
	ReadIdentity func(env map[string]string) (localworkspace.AntigravityPublicIdentity, bool)
	Logger       *slog.Logger
}

// AntigravityAccountInspector inspects Antigravity account state read-only:
// when Orca is installed and responding on the host, it mirrors Orca's managed
// Antigravity accounts and quota buckets; otherwise it reports the host's
// native single-account agy CLI login state without prompting OS Keychain or
// storing credentials.
type AntigravityAccountInspector struct {
	envFn        func() map[string]string
	goosFn       func() string
	nowFn        func() time.Time
	resolveOrca  func(string, map[string]string) string
	runOrcaList  func(context.Context, string, map[string]string) ([]byte, error)
	resolveCLI   func(context.Context, map[string]string) string
	runCLIUsage  func(context.Context, string, map[string]string) ([]byte, error)
	probeNative  func(map[string]string) (localworkspace.AntigravityCredentialStorageMode, string, bool)
	readIdentity func(map[string]string) (localworkspace.AntigravityPublicIdentity, bool)
	logger       *slog.Logger
}

// NewAntigravityAccountInspector constructs a read-only Antigravity status
// inspector.
func NewAntigravityAccountInspector(opts AntigravityAccountInspectorOptions) *AntigravityAccountInspector {
	goosFn := opts.GOOS
	if goosFn == nil {
		goosFn = func() string { return runtime.GOOS }
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	resolveOrca := opts.ResolveOrca
	if resolveOrca == nil {
		resolveOrca = defaultResolveOrcaExecutable
	}
	runOrcaList := opts.RunOrcaList
	if runOrcaList == nil {
		runOrcaList = defaultRunOrcaAccountList
	}
	readIdentity := opts.ReadIdentity
	return &AntigravityAccountInspector{
		envFn:        opts.Environment,
		goosFn:       goosFn,
		nowFn:        nowFn,
		resolveOrca:  resolveOrca,
		runOrcaList:  runOrcaList,
		resolveCLI:   opts.ResolveCLI,
		runCLIUsage:  opts.RunCLIUsage,
		probeNative:  opts.ProbeNative,
		readIdentity: readIdentity,
		logger:       opts.Logger,
	}
}

func (i *AntigravityAccountInspector) currentTime() time.Time {
	if i != nil && i.nowFn != nil {
		return i.nowFn().UTC()
	}
	return time.Now().UTC()
}

func (i *AntigravityAccountInspector) runCLIQuota(ctx context.Context, executable string, env map[string]string) ([]byte, error) {
	run := localworkspace.RunBoundedAntigravityUsageCommand
	if i != nil && i.runCLIUsage != nil {
		run = i.runCLIUsage
	}
	probeCtx, cancel := context.WithTimeout(ctx, antigravityCLIQuotaTimeout)
	defer cancel()
	raw, err := run(probeCtx, executable, env)
	// Process teardown can finish after the deadline even on a clean exit.
	if probeCtx.Err() != nil {
		return nil, probeCtx.Err()
	}
	return raw, err
}

func (i *AntigravityAccountInspector) log() *slog.Logger {
	if i != nil && i.logger != nil {
		return i.logger
	}
	return slog.Default()
}

func (i *AntigravityAccountInspector) effectiveEnv(env map[string]string) map[string]string {
	if len(env) > 0 {
		return env
	}
	if i != nil && i.envFn != nil {
		if resolved := i.envFn(); len(resolved) > 0 {
			return resolved
		}
	}
	return nil
}

// Inspect returns a strictly secret-free read-only snapshot of Antigravity
// accounts on the host Computer.
func (i *AntigravityAccountInspector) Inspect(
	ctx context.Context,
	env map[string]string,
) (AntigravityStatusSnapshot, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return AntigravityStatusSnapshot{}, err
	}
	snapshot, err := i.inspect(ctx, env, false)
	if ctx.Err() != nil {
		return AntigravityStatusSnapshot{}, ctx.Err()
	}
	return snapshot, err
}

func (i *AntigravityAccountInspector) inspect(ctx context.Context, env map[string]string, quotaOnly bool) (AntigravityStatusSnapshot, error) {
	resolvedEnv := i.effectiveEnv(env)
	goos := i.goosFn()
	orcaExecutable := strings.TrimSpace(i.resolveOrca(goos, resolvedEnv))
	orcaInstalled := orcaExecutable != ""

	if orcaInstalled {
		callCtx, cancel := context.WithTimeout(ctx, orcaAccountListTimeout)
		raw, err := i.runOrcaList(callCtx, orcaExecutable, resolvedEnv)
		cancel()
		if ctx.Err() != nil {
			return AntigravityStatusSnapshot{}, ctx.Err()
		}
		if err == nil {
			if snap, ok := parseOrcaAccountListSnapshot(raw); ok {
				if !quotaOnly {
					i.enrichSnapshotWithLiveCLIQuota(ctx, resolvedEnv, &snap)
				}
				return snap, nil
			}
			i.log().Debug("antigravity.orca_inspect.unparseable_output")
			// A malformed account list is not evidence for the native seed.
			return AntigravityStatusSnapshot{
				IdentityInconclusive: true, Source: AntigravityAccountSourceOrca, OrcaInstalled: true,
				StorageMode:    localworkspace.AntigravityStorageOrca,
				CurrentAccount: AntigravityCurrentAccountInfo{StorageMode: localworkspace.AntigravityStorageOrca},
				Accounts:       []AntigravityAccountInfo{},
			}, nil
		}
		i.log().Debug("antigravity.orca_inspect.unavailable", "error", err)
	}

	if quotaOnly {
		// A native login probe cannot establish remaining quota.
		return AntigravityStatusSnapshot{}, nil
	}
	snap := i.inspectNativeSingle(ctx, resolvedEnv, orcaInstalled)
	if err := ctx.Err(); err != nil {
		return AntigravityStatusSnapshot{}, err
	}
	i.enrichSnapshotWithLiveCLIQuota(ctx, resolvedEnv, &snap)
	return snap, nil
}

// enrichSnapshotWithLiveCLIQuota proactively refreshes the active host
// account's quota via `agy usage --json` when Orca's cached reading is missing
// or stale (or in native_single mode), keeping Settings views and vault-driven
// cooldown reconciliation fresh without blocking normal failure fallback.
func (i *AntigravityAccountInspector) enrichSnapshotWithLiveCLIQuota(
	ctx context.Context,
	env map[string]string,
	snap *AntigravityStatusSnapshot,
) {
	if i == nil || i.resolveCLI == nil || snap == nil || airgap.Enabled() || ctx.Err() != nil {
		return
	}
	if snap.IdentityInconclusive || !snap.CurrentAccount.Present {
		return
	}
	subject := strings.TrimSpace(snap.CurrentAccount.Subject)
	if subject == "" {
		return
	}
	now := i.currentTime()
	if existing := snap.quotaBySubject[subject]; existing != nil && existing.UpdatedAt > 0 {
		at := time.UnixMilli(existing.UpdatedAt)
		if !at.After(now) && now.Sub(at) < antigravityQuotaFreshness && existing.hasCompleteQuotaWindows(now) {
			return
		}
	}
	if hasExplicitAntigravityAppDataOverride(env) {
		return
	}
	executable := strings.TrimSpace(i.resolveCLI(ctx, env))
	if executable == "" || localworkspace.IsCustomAntigravityWrapperPath(executable, "") {
		return
	}
	hostID, lookupState, keychainActive := localworkspace.ReadAntigravityHostActivePublicIdentityStateContext(ctx, env)
	if lookupState != localworkspace.AntigravityIdentityKnown || strings.TrimSpace(hostID.Subject) != subject {
		return
	}
	preFingerprint := strings.TrimSpace(localworkspace.AntigravityAccountIdentityFingerprint(env))
	loginSource := localworkspace.AntigravityStorageFileStore
	if keychainActive {
		loginSource = localworkspace.AntigravityStorageKeychain
	}
	probeEnv := buildAntigravityCLIUsageEnv(env, loginSource)
	raw, err := i.runCLIQuota(ctx, executable, probeEnv)
	if err != nil || ctx.Err() != nil {
		return
	}
	if strings.TrimSpace(localworkspace.AntigravityAccountIdentityFingerprint(env)) != preFingerprint {
		return
	}
	postID, postState, postKeychain := localworkspace.ReadAntigravityHostActivePublicIdentityStateContext(ctx, env)
	if postState != localworkspace.AntigravityIdentityKnown || postKeychain != keychainActive || strings.TrimSpace(postID.Subject) != subject {
		return
	}
	reading, ok := parseAntigravityCLIUsage(raw, i.currentTime())
	if !ok {
		return
	}
	if snap.quotaBySubject == nil {
		snap.quotaBySubject = make(map[string]*orcaRateLimitSnapshot, 1)
	}
	snap.quotaBySubject[subject] = reading
	if displayBuckets := parseOrcaQuotaBuckets(reading.Buckets); len(displayBuckets) > 0 {
		for idx := range snap.Accounts {
			if strings.TrimSpace(snap.Accounts[idx].Subject) == subject ||
				(snap.CurrentAccount.AccountID != "" && snap.Accounts[idx].ID == snap.CurrentAccount.AccountID) {
				snap.Accounts[idx].QuotaBuckets = displayBuckets
			}
		}
	}
}

func (i *AntigravityAccountInspector) inspectNativeSingle(
	ctx context.Context,
	env map[string]string,
	orcaInstalled bool,
) AntigravityStatusSnapshot {
	var mode localworkspace.AntigravityCredentialStorageMode
	var present bool
	if i.probeNative != nil {
		mode, _, present = i.probeNative(env)
	} else {
		mode, _, present = localworkspace.AntigravityCredentialProbeContext(ctx, env)
	}
	if ctx.Err() != nil {
		return AntigravityStatusSnapshot{}
	}
	mode = normalizeAntigravityInspectStorageMode(mode)

	current := AntigravityCurrentAccountInfo{
		Present:     present,
		StorageMode: mode,
	}
	var (
		identity localworkspace.AntigravityPublicIdentity
		ok       bool
	)
	if i.readIdentity != nil {
		identity, ok = i.readIdentity(env)
	} else if mode != localworkspace.AntigravityStorageKeychain && present {
		// Reuse the observed storage mode. Never probe Keychain or Orca again.
		identity, ok = localworkspace.ReadAntigravityLocalPublicIdentity(env)
	}
	if ok {
		current.Present = true
		current.Email = identity.Email
		current.DisplayName = identity.DisplayName
		current.Subject = identity.Subject
		current.AuthMethod = identity.AuthMethod
	}

	return AntigravityStatusSnapshot{
		IdentityInconclusive: orcaInstalled,
		Source:               AntigravityAccountSourceNativeSingle,
		OrcaInstalled:        orcaInstalled,
		StorageMode:          mode,
		CurrentAccount:       current,
		Accounts:             []AntigravityAccountInfo{},
	}
}

func normalizeAntigravityInspectStorageMode(mode localworkspace.AntigravityCredentialStorageMode) localworkspace.AntigravityCredentialStorageMode {
	switch mode {
	case localworkspace.AntigravityStorageOrca,
		localworkspace.AntigravityStorageKeychain,
		localworkspace.AntigravityStorageSecretService,
		localworkspace.AntigravityStorageFileStore,
		localworkspace.AntigravityStorageIsolatedHome:
		return mode
	default:
		return localworkspace.AntigravityStorageFileStore
	}
}

// defaultResolveOrcaExecutable locates the Orca CLI binary safely without ever
// running bare `orca` on Linux (where /usr/bin/orca is the GNOME screen reader).
func defaultResolveOrcaExecutable(goos string, env map[string]string) string {
	return localworkspace.ResolveAntigravityOrcaExecutable(goos, env, true)
}

func defaultRunOrcaAccountList(ctx context.Context, executable string, env map[string]string) ([]byte, error) {
	return localworkspace.RunBoundedOrcaCommand(ctx, executable, []string{"account", "list", "--json"}, env)
}

type orcaAccountListResponse struct {
	OK     bool `json:"ok"`
	Result *struct {
		Antigravity *orcaAntigravitySection `json:"antigravity"`
		RateLimits  *orcaRateLimitsSection  `json:"rateLimits"`
	} `json:"result"`
}

type orcaAntigravitySection struct {
	Accounts          []orcaAntigravityAccount       `json:"accounts"`
	ActiveAccountID   string                         `json:"activeAccountId"`
	SelectedAccountID string                         `json:"selectedAccountId"`
	CurrentAccount    *orcaAntigravityCurrentAccount `json:"currentAccount"`
}

type orcaAntigravityAccount struct {
	ID         string `json:"id"`
	Email      string `json:"email"`
	Subject    string `json:"subject"`
	AuthMethod string `json:"authMethod"`
	CreatedAt  int64  `json:"createdAt"`
	UpdatedAt  int64  `json:"updatedAt"`
}

type orcaAntigravityCurrentAccount struct {
	Email      string `json:"email"`
	Subject    string `json:"subject"`
	AuthMethod string `json:"authMethod"`
}

type orcaRateLimitsSection struct {
	Antigravity         *orcaRateLimitSnapshot     `json:"antigravity"`
	AntigravityAccounts []orcaAntigravityRateLimit `json:"antigravityAccounts"`
}

type orcaAntigravityRateLimit struct {
	AccountID  string                 `json:"accountId"`
	Email      string                 `json:"email"`
	Active     bool                   `json:"active"`
	Selected   bool                   `json:"selected"`
	RateLimits *orcaRateLimitSnapshot `json:"rateLimits"`
}

type orcaRateLimitSnapshot struct {
	Provider      string          `json:"provider"`
	Status        string          `json:"status"`
	UpdatedAt     int64           `json:"updatedAt"`
	Error         json.RawMessage `json:"error"`
	UsageMetadata struct {
		Account struct {
			ID string `json:"id"`
		} `json:"account"`
	} `json:"usageMetadata"`
	Buckets []orcaRateLimitBucket `json:"buckets"`
}

type orcaRateLimitBucket struct {
	ID            string   `json:"id"`
	UsedPercent   *float64 `json:"usedPercent"`
	WindowMinutes int      `json:"windowMinutes"`
	ResetsAt      *int64   `json:"resetsAt"`
}

func parseOrcaAccountListSnapshot(raw []byte) (AntigravityStatusSnapshot, bool) {
	parsed := localworkspace.ParseOrcaAntigravityIdentity(raw)
	if !parsed.HasAntigravitySection || (parsed.AccountsPresent && !parsed.AccountsValidArray) {
		return AntigravityStatusSnapshot{}, false
	}

	var envelope orcaAccountListResponse
	if err := json.Unmarshal(raw, &envelope); err != nil || !envelope.OK || envelope.Result == nil || envelope.Result.Antigravity == nil {
		return AntigravityStatusSnapshot{}, false
	}

	section := envelope.Result.Antigravity
	bucketsByAccountID := make(map[string][]AntigravityQuotaBucketInfo)
	if envelope.Result.RateLimits != nil {
		for _, entry := range envelope.Result.RateLimits.AntigravityAccounts {
			id := strings.TrimSpace(entry.AccountID)
			if id == "" || entry.RateLimits == nil {
				continue
			}
			if buckets := parseOrcaQuotaBuckets(entry.RateLimits.Buckets); len(buckets) > 0 {
				bucketsByAccountID[id] = buckets
			}
		}
		if targetID := activeIDOrSelected(section.ActiveAccountID, section.SelectedAccountID); targetID != "" {
			if _, exists := bucketsByAccountID[targetID]; !exists && envelope.Result.RateLimits.Antigravity != nil {
				if buckets := parseOrcaQuotaBuckets(envelope.Result.RateLimits.Antigravity.Buckets); len(buckets) > 0 {
					bucketsByAccountID[targetID] = buckets
				}
			}
		}
	}

	activeID := strings.TrimSpace(section.ActiveAccountID)
	selectedID := strings.TrimSpace(section.SelectedAccountID)
	accounts := make([]AntigravityAccountInfo, 0, len(section.Accounts))
	for _, acct := range section.Accounts {
		id := strings.TrimSpace(acct.ID)
		if id == "" {
			continue
		}
		email := strings.TrimSpace(acct.Email)
		displayName := email
		if displayName == "" {
			displayName = id
		}
		isSelected := selectedID != "" && id == selectedID
		// On macOS, Orca avoids reading Keychain secrets on read-only status
		// checks (leaving activeAccountId empty while selectedAccountId tracks
		// the active account). Treat selectedAccountId as active in that case.
		isActive := (activeID != "" && id == activeID) || (activeID == "" && isSelected)
		item := AntigravityAccountInfo{
			ID:           id,
			Email:        email,
			DisplayName:  displayName,
			Subject:      strings.TrimSpace(acct.Subject),
			AuthMethod:   strings.TrimSpace(acct.AuthMethod),
			IsActive:     isActive,
			IsSelected:   isSelected,
			QuotaBuckets: bucketsByAccountID[id],
			CreatedAt:    unixMillisPtr(acct.CreatedAt),
			UpdatedAt:    unixMillisPtr(acct.UpdatedAt),
		}
		accounts = append(accounts, item)
	}

	// Populate CurrentAccount strictly from the shared validated identity so
	// inconclusive / mid-switch payloads (e.g. activeAccountId=B while
	// currentAccount=A, or dangling IDs) never splice cross-account fields.
	current := AntigravityCurrentAccountInfo{
		StorageMode: localworkspace.AntigravityStorageOrca,
	}
	if parsed.State == localworkspace.AntigravityIdentityKnown {
		current.Present = true
		current.AccountID = parsed.AccountID
		current.Email = parsed.Identity.Email
		current.DisplayName = parsed.Identity.DisplayName
		current.Subject = parsed.Identity.Subject
		current.AuthMethod = parsed.Identity.AuthMethod
	}

	return AntigravityStatusSnapshot{
		quotaBySubject:       orcaQuotaReadings(section.Accounts, envelope.Result.RateLimits),
		IdentityInconclusive: parsed.State == localworkspace.AntigravityIdentityInconclusive,
		Source:               AntigravityAccountSourceOrca,
		OrcaInstalled:        true,
		StorageMode:          localworkspace.AntigravityStorageOrca,
		CurrentAccount:       current,
		Accounts:             accounts,
	}, true
}

func parseOrcaQuotaBuckets(src []orcaRateLimitBucket) []AntigravityQuotaBucketInfo {
	if len(src) == 0 {
		return nil
	}
	out := make([]AntigravityQuotaBucketInfo, 0, min(len(src), 8))
	for _, item := range src {
		id := strings.TrimSpace(item.ID)
		if id == "" || item.UsedPercent == nil || *item.UsedPercent < 0 || *item.UsedPercent > 100 {
			continue
		}
		bucket, window := classifyOrcaQuotaBucket(id, item.WindowMinutes)
		pct := floorQuotaUsedPercent(*item.UsedPercent)
		var resetsAt *time.Time
		if item.ResetsAt != nil && *item.ResetsAt > 0 {
			resetsAt = unixMillisPtr(*item.ResetsAt)
		}
		out = append(out, AntigravityQuotaBucketInfo{
			ID:          id,
			Bucket:      bucket,
			Window:      window,
			UsedPercent: pct,
			ResetsAt:    resetsAt,
		})
		if len(out) >= 8 {
			break
		}
	}
	return out
}

// floorQuotaUsedPercent converts a floating-point usage percentage [0, 100] to
// an integer without rounding fractional values like 89.5%-89.99% up into the
// 90% quota-guard threshold, while tolerating IEEE-754 representation epsilon
// (such as (1-0.9)*100 == 9.999999999999998 -> 10).
func floorQuotaUsedPercent(raw float64) int {
	if raw <= 0 {
		return 0
	}
	if raw >= 100 {
		return 100
	}
	pct := int(math.Floor(raw + 1e-9))
	if pct < 0 {
		return 0
	}
	if pct > 100 {
		return 100
	}
	return pct
}

func classifyOrcaQuotaBucket(id string, windowMinutes int) (bucket, window string) {
	lower := strings.ToLower(strings.TrimSpace(id))
	switch {
	case strings.HasPrefix(lower, "gemini"):
		bucket = AntigravityQuotaBucketGemini
	case strings.HasPrefix(lower, "3p"):
		bucket = AntigravityQuotaBucket3P
	default:
		bucket = AntigravityQuotaBucketAll
	}
	switch {
	case strings.Contains(lower, "5h") || windowMinutes == 300:
		window = "5h"
	case strings.Contains(lower, "weekly") || windowMinutes == 10080:
		window = "weekly"
	default:
		window = "other"
	}
	return bucket, window
}

func activeIDOrSelected(activeID, selectedID string) string {
	if trimmed := strings.TrimSpace(activeID); trimmed != "" {
		return trimmed
	}
	return strings.TrimSpace(selectedID)
}

func unixMillisPtr(ms int64) *time.Time {
	if ms <= 0 {
		return nil
	}
	ts := time.UnixMilli(ms).UTC()
	return &ts
}
