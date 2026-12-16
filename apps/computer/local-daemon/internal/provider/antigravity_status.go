package provider

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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
	Source         string                                          `json:"source"`
	OrcaInstalled  bool                                            `json:"orca_installed"`
	StorageMode    localworkspace.AntigravityCredentialStorageMode `json:"storage_mode"`
	CurrentAccount AntigravityCurrentAccountInfo                   `json:"current_account"`
	Accounts       []AntigravityAccountInfo                        `json:"accounts"`
}

// AntigravityAccountInspectorOptions configures read-only Antigravity status
// inspection across Orca (when installed and running) and native agy CLI
// single-account mode.
type AntigravityAccountInspectorOptions struct {
	Environment  func() map[string]string
	GOOS         func() string
	ResolveOrca  func(goos string, env map[string]string) string
	RunOrcaList  func(ctx context.Context, executable string, env map[string]string) ([]byte, error)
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
	resolveOrca  func(string, map[string]string) string
	runOrcaList  func(context.Context, string, map[string]string) ([]byte, error)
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
	resolveOrca := opts.ResolveOrca
	if resolveOrca == nil {
		resolveOrca = defaultResolveOrcaExecutable
	}
	runOrcaList := opts.RunOrcaList
	if runOrcaList == nil {
		runOrcaList = defaultRunOrcaAccountList
	}
	probeNative := opts.ProbeNative
	if probeNative == nil {
		probeNative = localworkspace.AntigravityCredentialProbe
	}
	readIdentity := opts.ReadIdentity
	if readIdentity == nil {
		readIdentity = localworkspace.ReadAntigravityHostActivePublicIdentity
	}
	return &AntigravityAccountInspector{
		envFn:        opts.Environment,
		goosFn:       goosFn,
		resolveOrca:  resolveOrca,
		runOrcaList:  runOrcaList,
		probeNative:  probeNative,
		readIdentity: readIdentity,
		logger:       opts.Logger,
	}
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
	resolvedEnv := i.effectiveEnv(env)
	goos := i.goosFn()
	orcaExecutable := strings.TrimSpace(i.resolveOrca(goos, resolvedEnv))
	orcaInstalled := orcaExecutable != ""

	if orcaInstalled {
		callCtx, cancel := context.WithTimeout(ctx, orcaAccountListTimeout)
		raw, err := i.runOrcaList(callCtx, orcaExecutable, resolvedEnv)
		cancel()
		if err == nil {
			if snap, ok := parseOrcaAccountListSnapshot(raw); ok {
				return snap, nil
			}
			i.log().Debug("antigravity.orca_inspect.unparseable_output")
		} else {
			if ctx.Err() != nil {
				return AntigravityStatusSnapshot{}, ctx.Err()
			}
			i.log().Debug("antigravity.orca_inspect.unavailable", "error", err)
		}
	}

	return i.inspectNativeSingle(resolvedEnv, orcaInstalled), nil
}

func (i *AntigravityAccountInspector) inspectNativeSingle(
	env map[string]string,
	orcaInstalled bool,
) AntigravityStatusSnapshot {
	mode, _, present := i.probeNative(env)
	mode = normalizeAntigravityInspectStorageMode(mode)

	current := AntigravityCurrentAccountInfo{
		Present:     present,
		StorageMode: mode,
	}
	if identity, ok := i.readIdentity(env); ok {
		current.Present = true
		current.Email = identity.Email
		current.DisplayName = identity.DisplayName
		current.Subject = identity.Subject
		current.AuthMethod = identity.AuthMethod
	}

	return AntigravityStatusSnapshot{
		Source:         AntigravityAccountSourceNativeSingle,
		OrcaInstalled:  orcaInstalled,
		StorageMode:    mode,
		CurrentAccount: current,
		Accounts:       []AntigravityAccountInfo{},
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
	if explicit := strings.TrimSpace(localworkspace.EnvLookup(env, "ORCA_CLI_COMMAND")); explicit != "" {
		if isExecutableFile(explicit) {
			return explicit
		}
		if found, err := exec.LookPath(explicit); err == nil {
			return found
		}
	}

	pathVal := localworkspace.EnvLookup(env, "PATH")
	switch goos {
	case "linux":
		return lookPathInEnv("orca-ide", pathVal)
	case "darwin":
		if found := lookPathInEnv("orca", pathVal); found != "" {
			return found
		}
		candidates := []string{"/Applications/Orca.app/Contents/Resources/bin/orca"}
		if home := strings.TrimSpace(localworkspace.EnvLookup(env, "HOME")); home != "" {
			candidates = append(candidates, filepath.Join(home, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca"))
		}
		for _, candidate := range candidates {
			if isExecutableFile(candidate) {
				return candidate
			}
		}
		return ""
	default:
		return lookPathInEnv("orca", pathVal)
	}
}

func lookPathInEnv(name, pathEnv string) string {
	trimmedPath := strings.TrimSpace(pathEnv)
	if trimmedPath != "" {
		for _, dir := range filepath.SplitList(trimmedPath) {
			if dir == "" {
				continue
			}
			candidate := filepath.Join(dir, name)
			if isExecutableFile(candidate) {
				return candidate
			}
			if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(name), ".exe") {
				if isExecutableFile(candidate + ".exe") {
					return candidate + ".exe"
				}
			}
		}
	}
	if found, err := exec.LookPath(name); err == nil {
		return found
	}
	return ""
}

func isExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		return info.Mode().IsRegular()
	}
	return info.Mode().IsRegular() && info.Mode()&0o111 != 0
}

func defaultRunOrcaAccountList(ctx context.Context, executable string, env map[string]string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, executable, "account", "list", "--json")
	process.Prepare(cmd)
	if len(env) > 0 {
		cmdEnv := make([]string, 0, len(env))
		for k, v := range env {
			cmdEnv = append(cmdEnv, k+"="+v)
		}
		cmd.Env = cmdEnv
	}
	return cmd.Output()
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
	Buckets []orcaRateLimitBucket `json:"buckets"`
}

type orcaRateLimitBucket struct {
	ID            string  `json:"id"`
	UsedPercent   float64 `json:"usedPercent"`
	WindowMinutes int     `json:"windowMinutes"`
	ResetsAt      *int64  `json:"resetsAt"`
}

func parseOrcaAccountListSnapshot(raw []byte) (AntigravityStatusSnapshot, bool) {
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
	var activeAccount *AntigravityAccountInfo
	var selectedAccount *AntigravityAccountInfo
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
		if isActive {
			copied := item
			activeAccount = &copied
		}
		if isSelected {
			copied := item
			selectedAccount = &copied
		}
	}

	current := AntigravityCurrentAccountInfo{
		StorageMode: localworkspace.AntigravityStorageOrca,
	}
	if section.CurrentAccount != nil {
		current.Email = strings.TrimSpace(section.CurrentAccount.Email)
		current.Subject = strings.TrimSpace(section.CurrentAccount.Subject)
		current.AuthMethod = strings.TrimSpace(section.CurrentAccount.AuthMethod)
		current.Present = current.Email != "" || current.Subject != ""
	}
	effectiveActive := activeAccount
	if effectiveActive == nil {
		effectiveActive = selectedAccount
	}
	if effectiveActive != nil {
		current.Present = true
		current.AccountID = effectiveActive.ID
		if current.Email == "" {
			current.Email = effectiveActive.Email
		}
		current.DisplayName = effectiveActive.DisplayName
		if current.Subject == "" {
			current.Subject = effectiveActive.Subject
		}
		if current.AuthMethod == "" {
			current.AuthMethod = effectiveActive.AuthMethod
		}
	} else if current.Email != "" {
		current.DisplayName = current.Email
	}

	return AntigravityStatusSnapshot{
		Source:         AntigravityAccountSourceOrca,
		OrcaInstalled:  true,
		StorageMode:    localworkspace.AntigravityStorageOrca,
		CurrentAccount: current,
		Accounts:       accounts,
	}, true
}

func parseOrcaQuotaBuckets(src []orcaRateLimitBucket) []AntigravityQuotaBucketInfo {
	if len(src) == 0 {
		return nil
	}
	out := make([]AntigravityQuotaBucketInfo, 0, min(len(src), 8))
	for _, item := range src {
		id := strings.TrimSpace(item.ID)
		if id == "" {
			continue
		}
		bucket, window := classifyOrcaQuotaBucket(id, item.WindowMinutes)
		pct := int(item.UsedPercent + 0.5)
		if pct < 0 {
			pct = 0
		}
		if pct > 100 {
			pct = 100
		}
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
