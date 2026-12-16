package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	antigravityOrcaCommandTimeout   = 2 * time.Second
	antigravityOrcaPositiveCacheTTL = 10 * time.Second
	antigravityOrcaNegativeCacheTTL = 30 * time.Second
	antigravityOrcaMaxOutputBytes   = 1 << 20 // 1 MiB safety bound
)

type antigravityOrcaIdentityStatus int

const (
	antigravityOrcaIdentityUnavailable antigravityOrcaIdentityStatus = iota
	antigravityOrcaIdentityFound
	antigravityOrcaIdentitySignedOut
	antigravityOrcaIdentityInconclusive
)

type antigravityOrcaIdentityCacheEntry struct {
	executable          string
	keychainFingerprint string
	identity            AntigravityPublicIdentity
	status              antigravityOrcaIdentityStatus
	expiresAt           time.Time
	everSucceeded       bool
}

var (
	antigravityOrcaCacheMu sync.Mutex
	antigravityOrcaCache   antigravityOrcaIdentityCacheEntry

	antigravityOrcaResolveExecFn = resolveAntigravityOrcaExecutable
	antigravityOrcaRunFn         = defaultRunAntigravityOrcaAccountList
	antigravityOrcaNowFn         = time.Now
)

// InvalidateAntigravityOrcaIdentityCache expires any cached Orca active
// Antigravity account observation so the next credential check queries Orca
// immediately (for example after a filesystem or Keychain-DB stat change).
func InvalidateAntigravityOrcaIdentityCache() {
	antigravityOrcaCacheMu.Lock()
	antigravityOrcaCache.expiresAt = time.Time{}
	antigravityOrcaCache.keychainFingerprint = ""
	antigravityOrcaCacheMu.Unlock()
}

func resetAntigravityOrcaIdentityCache() {
	antigravityOrcaCacheMu.Lock()
	antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{}
	antigravityOrcaCacheMu.Unlock()
}

func resolveAntigravityOrcaActiveIdentity(
	environment map[string]string,
	keychainFingerprint string,
) (AntigravityPublicIdentity, antigravityOrcaIdentityStatus) {
	goos := currentAntigravityGOOS()
	antigravityKeychainHooksMu.RLock()
	resolveExec := antigravityOrcaResolveExecFn
	runOrca := antigravityOrcaRunFn
	nowFn := antigravityOrcaNowFn
	antigravityKeychainHooksMu.RUnlock()

	if resolveExec == nil || runOrca == nil {
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable
	}
	if nowFn == nil {
		nowFn = time.Now
	}

	executable := strings.TrimSpace(resolveExec(goos, environment))
	if executable == "" {
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable
	}

	now := nowFn()
	antigravityOrcaCacheMu.Lock()
	cached := antigravityOrcaCache
	if cached.executable == executable &&
		cached.keychainFingerprint == keychainFingerprint &&
		!cached.expiresAt.IsZero() &&
		now.Before(cached.expiresAt) {
		antigravityOrcaCacheMu.Unlock()
		return cached.identity, cached.status
	}
	hadPriorOrca := cached.executable == executable && cached.everSucceeded
	sameKeychainFP := cached.executable == executable &&
		keychainFingerprint != "" &&
		cached.keychainFingerprint == keychainFingerprint &&
		(cached.status == antigravityOrcaIdentityFound || cached.status == antigravityOrcaIdentitySignedOut)
	antigravityOrcaCacheMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), antigravityOrcaCommandTimeout)
	raw, err := runOrca(ctx, executable, environment)
	cancel()
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			if sameKeychainFP {
				// Keychain item mdat did not change while Orca transiently timed out:
				// preserve the previously verified identity for this exact revision.
				return cached.identity, cached.status
			}
			if hadPriorOrca {
				return AntigravityPublicIdentity{}, antigravityOrcaIdentityInconclusive
			}
		}
		antigravityOrcaCacheMu.Lock()
		antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{
			executable:          executable,
			keychainFingerprint: keychainFingerprint,
			status:              antigravityOrcaIdentityUnavailable,
			expiresAt:           nowFn().Add(antigravityOrcaNegativeCacheTTL),
			everSucceeded:       hadPriorOrca,
		}
		antigravityOrcaCacheMu.Unlock()
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable
	}

	identity, status := parseOrcaAntigravityActiveIdentity(raw)
	if status == antigravityOrcaIdentityUnavailable {
		if sameKeychainFP {
			return cached.identity, cached.status
		}
		antigravityOrcaCacheMu.Lock()
		antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{
			executable:          executable,
			keychainFingerprint: keychainFingerprint,
			status:              antigravityOrcaIdentityUnavailable,
			expiresAt:           nowFn().Add(antigravityOrcaNegativeCacheTTL),
			everSucceeded:       hadPriorOrca,
		}
		antigravityOrcaCacheMu.Unlock()
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable
	}

	antigravityOrcaCacheMu.Lock()
	antigravityOrcaCache = antigravityOrcaIdentityCacheEntry{
		executable:          executable,
		keychainFingerprint: keychainFingerprint,
		identity:            identity,
		status:              status,
		expiresAt:           nowFn().Add(antigravityOrcaPositiveCacheTTL),
		everSucceeded:       true,
	}
	antigravityOrcaCacheMu.Unlock()
	return identity, status
}

func isAntigravityHostUserHome(environment map[string]string) bool {
	envHome := strings.TrimSpace(EnvLookup(environment, "HOME"))
	if envHome == "" {
		envHome = strings.TrimSpace(EnvLookup(environment, "USERPROFILE"))
	}
	if envHome == "" {
		return true
	}
	hostHome, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(hostHome) == "" {
		return false
	}
	cleanEnv := filepath.Clean(envHome)
	cleanHost := filepath.Clean(hostHome)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(cleanEnv, cleanHost)
	}
	return cleanEnv == cleanHost
}

func probeAntigravityKeychainAndOrca(
	environment map[string]string,
) (AntigravityKeychainMetadata, AntigravityKeychainProbeStatus, AntigravityPublicIdentity, antigravityOrcaIdentityStatus) {
	meta, status, _ := probeAntigravityKeychainWithTimeout()
	if status != AntigravityKeychainFound {
		return meta, status, AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable
	}
	orcaID, orcaStatus := resolveAntigravityOrcaActiveIdentity(environment, meta.Fingerprint())
	return meta, status, orcaID, orcaStatus
}

func resolveAntigravityOrcaExecutable(goos string, env map[string]string) string {
	return ResolveAntigravityOrcaExecutable(goos, env, false)
}

// ResolveAntigravityOrcaExecutable locates the Orca CLI binary safely without
// ever running bare `orca` on Linux (where /usr/bin/orca is the GNOME screen
// reader). When allowHostFallback is false, default PATH and macOS app bundle
// discovery runs only when env targets the current OS user's home directory,
// preventing isolated unit tests with temporary HOMEs from shelling out to a
// developer's installed Orca desktop app.
func ResolveAntigravityOrcaExecutable(goos string, env map[string]string, allowHostFallback bool) string {
	if explicit := strings.TrimSpace(EnvLookup(env, "ORCA_CLI_COMMAND")); explicit != "" {
		if isOrcaExecutableFile(explicit) {
			return explicit
		}
		if found, err := exec.LookPath(explicit); err == nil {
			return found
		}
		if !allowHostFallback {
			return ""
		}
	}
	if !allowHostFallback && !isAntigravityHostUserHome(env) {
		return ""
	}

	pathVal := EnvLookup(env, "PATH")
	switch goos {
	case "linux":
		return lookPathOrcaInEnv("orca-ide", pathVal)
	case "darwin":
		if found := lookPathOrcaInEnv("orca", pathVal); found != "" {
			return found
		}
		candidates := []string{"/Applications/Orca.app/Contents/Resources/bin/orca"}
		if home := strings.TrimSpace(EnvLookup(env, "HOME")); home != "" {
			candidates = append(candidates, filepath.Join(home, "Applications", "Orca.app", "Contents", "Resources", "bin", "orca"))
		}
		for _, candidate := range candidates {
			if isOrcaExecutableFile(candidate) {
				return candidate
			}
		}
		return ""
	default:
		return lookPathOrcaInEnv("orca", pathVal)
	}
}

func lookPathOrcaInEnv(name, pathEnv string) string {
	trimmedPath := strings.TrimSpace(pathEnv)
	if trimmedPath != "" {
		for _, dir := range filepath.SplitList(trimmedPath) {
			if dir == "" {
				continue
			}
			candidate := filepath.Join(dir, name)
			if isOrcaExecutableFile(candidate) {
				return candidate
			}
			if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(name), ".exe") {
				if isOrcaExecutableFile(candidate + ".exe") {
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

func isOrcaExecutableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if runtime.GOOS == "windows" {
		return info.Mode().IsRegular()
	}
	return info.Mode().IsRegular() && info.Mode()&0o111 != 0
}

func defaultRunAntigravityOrcaAccountList(ctx context.Context, executable string, env map[string]string) ([]byte, error) {
	// Strictly query the antigravity agent subset so Orca returns local IPC
	// account state (~100ms) without polling remote rate-limit APIs across
	// other agents or prompting OS Keychain.
	cmd := exec.CommandContext(ctx, executable, "account", "list", "--agent", "antigravity", "--json")
	process.Prepare(cmd)
	if len(env) > 0 {
		cmdEnv := make([]string, 0, len(env))
		for k, v := range env {
			cmdEnv = append(cmdEnv, k+"="+v)
		}
		cmd.Env = cmdEnv
	}
	out, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	if len(out) > antigravityOrcaMaxOutputBytes {
		return nil, errors.New("orca account list output exceeded safety limit")
	}
	return out, nil
}

type orcaAntigravityEnvelope struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result"`
}

type orcaAntigravityResultWrapper struct {
	Antigravity *orcaAntigravityPayload `json:"antigravity"`
}

type orcaAntigravityPayload struct {
	Accounts          []orcaAntigravityAccountEntry  `json:"accounts"`
	ActiveAccountID   string                         `json:"activeAccountId"`
	SelectedAccountID string                         `json:"selectedAccountId"`
	ChatAgySignedOut  bool                           `json:"chatAgySignedOut"`
	CurrentAccount    *orcaAntigravityCurrentSection `json:"currentAccount"`
}

type orcaAntigravityAccountEntry struct {
	ID         string `json:"id"`
	Email      string `json:"email"`
	Subject    string `json:"subject"`
	AuthMethod string `json:"authMethod"`
}

type orcaAntigravityCurrentSection struct {
	Email         string `json:"email"`
	Subject       string `json:"subject"`
	AuthMethod    string `json:"authMethod"`
	IdentityKnown bool   `json:"identityKnown"`
}

func parseOrcaAntigravityActiveIdentity(raw []byte) (AntigravityPublicIdentity, antigravityOrcaIdentityStatus) {
	var env orcaAntigravityEnvelope
	if err := json.Unmarshal(raw, &env); err != nil || !env.OK || len(env.Result) == 0 {
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable
	}

	var payload orcaAntigravityPayload
	var nested orcaAntigravityResultWrapper
	if err := json.Unmarshal(env.Result, &nested); err == nil && nested.Antigravity != nil {
		payload = *nested.Antigravity
	} else if err := json.Unmarshal(env.Result, &payload); err != nil {
		return AntigravityPublicIdentity{}, antigravityOrcaIdentityUnavailable
	}

	if payload.ChatAgySignedOut {
		return AntigravityPublicIdentity{}, antigravityOrcaIdentitySignedOut
	}

	activeID := strings.TrimSpace(payload.ActiveAccountID)
	selectedID := strings.TrimSpace(payload.SelectedAccountID)
	var activeAcct, selectedAcct *orcaAntigravityAccountEntry
	for idx := range payload.Accounts {
		acct := &payload.Accounts[idx]
		id := strings.TrimSpace(acct.ID)
		if id == "" {
			continue
		}
		if activeID != "" && id == activeID {
			activeAcct = acct
		}
		if selectedID != "" && id == selectedID {
			selectedAcct = acct
		}
	}

	var currentEmail, currentSubject, currentAuthMethod string
	if payload.CurrentAccount != nil {
		currentEmail = strings.TrimSpace(payload.CurrentAccount.Email)
		currentSubject = strings.TrimSpace(payload.CurrentAccount.Subject)
		currentAuthMethod = strings.TrimSpace(payload.CurrentAccount.AuthMethod)
	}

	var (
		accountID  string
		email      string
		subject    string
		authMethod string
	)
	switch {
	case activeAcct != nil:
		accountID = strings.TrimSpace(activeAcct.ID)
		email = firstNonEmptyString(activeAcct.Email, currentEmail)
		subject = firstNonEmptyString(activeAcct.Subject, currentSubject)
		authMethod = firstNonEmptyString(activeAcct.AuthMethod, currentAuthMethod, "oauth")
	case currentSubject != "" || currentEmail != "":
		email = currentEmail
		subject = currentSubject
		authMethod = firstNonEmptyString(currentAuthMethod, "oauth")
		if selectedAcct != nil && orcaCurrentMatchesAccount(currentSubject, currentEmail, selectedAcct) {
			accountID = strings.TrimSpace(selectedAcct.ID)
			email = firstNonEmptyString(email, selectedAcct.Email)
			subject = firstNonEmptyString(subject, selectedAcct.Subject)
			authMethod = firstNonEmptyString(currentAuthMethod, selectedAcct.AuthMethod, "oauth")
		}
	case selectedAcct != nil:
		accountID = strings.TrimSpace(selectedAcct.ID)
		email = strings.TrimSpace(selectedAcct.Email)
		subject = strings.TrimSpace(selectedAcct.Subject)
		authMethod = firstNonEmptyString(selectedAcct.AuthMethod, "oauth")
	case activeID != "":
		accountID = activeID
		authMethod = firstNonEmptyString(currentAuthMethod, "oauth")
	case selectedID != "":
		accountID = selectedID
		authMethod = firstNonEmptyString(currentAuthMethod, "oauth")
	default:
		return AntigravityPublicIdentity{}, antigravityOrcaIdentitySignedOut
	}

	if subject == "" && email == "" && accountID == "" {
		return AntigravityPublicIdentity{}, antigravityOrcaIdentitySignedOut
	}

	displayName := email
	if displayName == "" {
		displayName = accountID
	}

	return AntigravityPublicIdentity{
		Email:          email,
		DisplayName:    displayName,
		Subject:        subject,
		AuthMethod:     authMethod,
		AccountKeyHash: computeAntigravityIdentityHash(subject, email, "", []byte("orca-account\x00"+accountID)),
	}, antigravityOrcaIdentityFound
}

func orcaCurrentMatchesAccount(subject, email string, acct *orcaAntigravityAccountEntry) bool {
	if acct == nil {
		return false
	}
	acctSub := strings.TrimSpace(acct.Subject)
	if subject != "" && acctSub != "" {
		return subject == acctSub
	}
	acctEmail := strings.TrimSpace(acct.Email)
	if email != "" && acctEmail != "" {
		return strings.EqualFold(email, acctEmail)
	}
	return false
}
