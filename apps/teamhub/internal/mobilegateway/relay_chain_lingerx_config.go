package mobilegateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

const (
	// RelayChainControlPath is the host-only Desktop control path for the
	// multi-relay hot-standby chain. Phones and remote callers are rejected.
	RelayChainControlPath = "/v0/local/relay-chain"
	// RelayChainProbePath triggers bounded per-host health and RTT probing
	// across enabled relay chain entries.
	RelayChainProbePath = "/v0/local/relay-chain/probe"

	// MaxStoredRelays is the server-enforced ceiling on saved self-hosted relay
	// chain entries per computer.
	MaxStoredRelays = 8
	// MaxEnabledRelays is the server-enforced ceiling on concurrently enabled
	// hot-standby relays per computer.
	MaxEnabledRelays = 5

	// DefaultPerHostTimeout caps every individual host or relay probe/dispatch
	// so an offline or hung host never blocks healthy online hosts.
	DefaultPerHostTimeout = 15 * time.Second
	// DefaultFailbackCooldown prevents thrashing back to a higher-priority relay
	// before it has remained healthy continuously.
	DefaultFailbackCooldown = 30 * time.Second

	// DefaultLatencySwitchMarginRatio requires a candidate in auto_best_latency
	// mode to be at least 25% faster than the healthy active relay.
	DefaultLatencySwitchMarginRatio = 0.25
	// DefaultLatencySwitchMarginMS requires a candidate in auto_best_latency
	// mode to be at least 20ms faster than the healthy active relay.
	DefaultLatencySwitchMarginMS = int64(20)

	relayChainConfigVersion  = 1
	maxRelayChainFileBytes   = 64 * 1024
	maxRelayChainLabelRunes  = 64
	minFailbackCooldownSec   = 5
	maxFailbackCooldownSec   = 300
	defaultFailbackCooldownS = 30
	defaultPerHostTimeoutSec = 15
	maxPerHostTimeoutSec     = 15
	minPerHostTimeoutSec     = 1
)

// RelaySelectionPolicy selects how the host chooses its active relay from the
// enabled hot-standby chain.
type RelaySelectionPolicy string

const (
	// RelaySelectionPriority uses priority-ordered hot-standby failover with
	// automatic failback after the anti-flap cooldown.
	RelaySelectionPriority RelaySelectionPolicy = "priority"
	// RelaySelectionAutoBestLatency picks the lowest smoothed RTT among enabled
	// healthy relays with hysteresis margins to avoid thrashing.
	RelaySelectionAutoBestLatency RelaySelectionPolicy = "auto_best_latency"
)

var (
	// ErrRelayChainInvalid identifies a malformed relay chain configuration or request.
	ErrRelayChainInvalid = errors.New("invalid relay chain configuration")
	// ErrRelayLimitExceeded reports that the host already stores MaxStoredRelays entries.
	ErrRelayLimitExceeded = errors.New("relay limit exceeded")
	// ErrEnabledRelayLimitExceeded reports that MaxEnabledRelays entries are already enabled.
	ErrEnabledRelayLimitExceeded = errors.New("enabled relay limit exceeded")
	// ErrRelayDuplicate reports an endpoint whose normalized host:port already exists.
	ErrRelayDuplicate = errors.New("relay endpoint already exists")
	// ErrRelayNotFound reports an unknown relay chain entry ID.
	ErrRelayNotFound = errors.New("relay entry not found")

	relayChainIDPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
)

// RelayChainEntry is one persisted self-hosted relay entry. Secrets such as
// auth tokens are never stored in this struct or written to JSON; only the
// HasAuthToken presence flag is persisted.
type RelayChainEntry struct {
	ID            string `json:"id"`
	Label         string `json:"label"`
	URL           string `json:"url"`
	Enabled       bool   `json:"enabled"`
	Priority      int    `json:"priority"`
	CertPinSHA256 string `json:"cert_pin_sha256,omitempty"`
	HasAuthToken  bool   `json:"has_auth_token"`
	UpdatedAt     string `json:"updated_at,omitempty"`
}

// RelayChainConfig is the complete host-local persisted multi-relay chain
// configuration stored in an atomic 0o600 JSON sidecar file.
type RelayChainConfig struct {
	Version             int                  `json:"version"`
	SelectionPolicy     RelaySelectionPolicy `json:"selection_policy"`
	FailbackCooldownSec int                  `json:"failback_cooldown_sec"`
	PerHostTimeoutSec   int                  `json:"per_host_timeout_sec"`
	Relays              []RelayChainEntry    `json:"relays"`
}

// DefaultRelayChainConfig returns an empty, safe default relay chain config.
func DefaultRelayChainConfig() RelayChainConfig {
	return RelayChainConfig{
		Version:             relayChainConfigVersion,
		SelectionPolicy:     RelaySelectionPriority,
		FailbackCooldownSec: defaultFailbackCooldownS,
		PerHostTimeoutSec:   defaultPerHostTimeoutSec,
		Relays:              []RelayChainEntry{},
	}
}

func cloneRelayChainConfig(cfg RelayChainConfig) RelayChainConfig {
	out := cfg
	out.Relays = make([]RelayChainEntry, len(cfg.Relays))
	copy(out.Relays, cfg.Relays)
	return out
}

// DecodeRelayChainConfig decodes one strict JSON RelayChainConfig object,
// rejecting unknown fields (including any attempt to store plaintext tokens)
// and trailing data.
func DecodeRelayChainConfig(r io.Reader) (RelayChainConfig, error) {
	var cfg RelayChainConfig
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return RelayChainConfig{}, ErrRelayChainInvalid
	}
	if dec.Decode(new(any)) != io.EOF {
		return RelayChainConfig{}, ErrRelayChainInvalid
	}
	if cfg.Relays == nil {
		cfg.Relays = []RelayChainEntry{}
	}
	return cfg, nil
}

func normalizeRelayLabel(raw, fallbackHost string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", ErrRelayChainInvalid
		}
	}
	if trimmed == "" {
		trimmed = fallbackHost
	}
	if utf8.RuneCountInString(trimmed) > maxRelayChainLabelRunes {
		return "", ErrRelayChainInvalid
	}
	return trimmed, nil
}

func normalizeSelectionPolicy(policy RelaySelectionPolicy) (RelaySelectionPolicy, error) {
	switch policy {
	case "", RelaySelectionPriority:
		return RelaySelectionPriority, nil
	case RelaySelectionAutoBestLatency:
		return RelaySelectionAutoBestLatency, nil
	default:
		return "", ErrRelayChainInvalid
	}
}

// ValidateRelayChainConfig enforces all server-side invariants:
//   - at most MaxStoredRelays (8) stored entries
//   - at most MaxEnabledRelays (5) enabled entries
//   - strict URL validation & canonical host:port deduplication
//   - strict SHA-256 certificate pin normalization
//   - per-host timeout hard-capped at 15 seconds
func ValidateRelayChainConfig(cfg RelayChainConfig, allowInsecureLocalhost bool, now time.Time) (RelayChainConfig, error) {
	policy, err := normalizeSelectionPolicy(cfg.SelectionPolicy)
	if err != nil {
		return RelayChainConfig{}, err
	}
	if len(cfg.Relays) > MaxStoredRelays {
		return RelayChainConfig{}, ErrRelayLimitExceeded
	}
	cooldown := cfg.FailbackCooldownSec
	if cooldown == 0 {
		cooldown = defaultFailbackCooldownS
	}
	if cooldown < minFailbackCooldownSec || cooldown > maxFailbackCooldownSec {
		return RelayChainConfig{}, ErrRelayChainInvalid
	}
	timeoutSec := cfg.PerHostTimeoutSec
	if timeoutSec == 0 {
		timeoutSec = defaultPerHostTimeoutSec
	}
	if timeoutSec < minPerHostTimeoutSec || timeoutSec > maxPerHostTimeoutSec {
		return RelayChainConfig{}, ErrRelayChainInvalid
	}

	if now.IsZero() {
		now = time.Now().UTC()
	}
	stamp := now.UTC().Format(time.RFC3339)

	out := RelayChainConfig{
		Version:             relayChainConfigVersion,
		SelectionPolicy:     policy,
		FailbackCooldownSec: cooldown,
		PerHostTimeoutSec:   timeoutSec,
		Relays:              make([]RelayChainEntry, 0, len(cfg.Relays)),
	}
	seenIDs := make(map[string]struct{}, len(cfg.Relays))
	seenDedupe := make(map[string]struct{}, len(cfg.Relays))
	enabledCount := 0

	for idx, raw := range cfg.Relays {
		parsed, parseErr := ParseRelayEndpointURL(raw.URL, allowInsecureLocalhost)
		if parseErr != nil {
			return RelayChainConfig{}, parseErr
		}
		if _, dup := seenDedupe[parsed.DedupeKey]; dup {
			return RelayChainConfig{}, ErrRelayDuplicate
		}
		seenDedupe[parsed.DedupeKey] = struct{}{}

		pin, pinErr := NormalizeCertPinSHA256(raw.CertPinSHA256)
		if pinErr != nil {
			return RelayChainConfig{}, pinErr
		}

		id := strings.TrimSpace(raw.ID)
		if id == "" {
			id = idgen.New("relay")
		} else if !relayChainIDPattern.MatchString(id) {
			return RelayChainConfig{}, ErrRelayChainInvalid
		}
		if _, dupID := seenIDs[id]; dupID {
			return RelayChainConfig{}, ErrRelayChainInvalid
		}
		seenIDs[id] = struct{}{}

		label, labelErr := normalizeRelayLabel(raw.Label, parsed.Host)
		if labelErr != nil {
			return RelayChainConfig{}, labelErr
		}

		if raw.Enabled {
			enabledCount++
			if enabledCount > MaxEnabledRelays {
				return RelayChainConfig{}, ErrEnabledRelayLimitExceeded
			}
		}

		updatedAt := strings.TrimSpace(raw.UpdatedAt)
		if updatedAt == "" {
			updatedAt = stamp
		}
		out.Relays = append(out.Relays, RelayChainEntry{
			ID:            id,
			Label:         label,
			URL:           parsed.CanonicalURL,
			Enabled:       raw.Enabled,
			Priority:      idx,
			CertPinSHA256: pin,
			HasAuthToken:  raw.HasAuthToken,
			UpdatedAt:     updatedAt,
		})
	}
	return out, nil
}

func splitRelayChainConfigPath(rawPath string) (dir, base string, ok bool) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", "", false
	}
	clean := filepath.Clean(trimmed)
	dir = filepath.Dir(clean)
	base = filepath.Base(clean)
	if base == "" || base == "." || base == ".." || strings.ContainsAny(base, `/\`) {
		return "", "", false
	}
	return dir, base, true
}

func verifyNonSymlinkRelayChainDir(dir string, create bool) (fs.FileInfo, error) {
	cleanDir := filepath.Clean(dir)
	info, err := os.Lstat(cleanDir)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return nil, ErrRelayChainInvalid
		}
		return info, nil
	}
	if !create || !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	// Walk missing directory components up to the nearest existing ancestor and
	// refuse to create directories beneath a symlinked parent.
	cur := filepath.Dir(cleanDir)
	for cur != "" && cur != filepath.Dir(cur) {
		ancInfo, ancErr := os.Lstat(cur)
		if ancErr == nil {
			if ancInfo.Mode()&os.ModeSymlink != 0 || !ancInfo.IsDir() {
				return nil, ErrRelayChainInvalid
			}
			break
		}
		if !errors.Is(ancErr, os.ErrNotExist) {
			return nil, ancErr
		}
		cur = filepath.Dir(cur)
	}
	if err := os.MkdirAll(cleanDir, 0o700); err != nil {
		return nil, err
	}
	info, err = os.Lstat(cleanDir)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, ErrRelayChainInvalid
	}
	return info, nil
}

func openConfinedRelayChainDir(dir string, create bool) (*os.Root, error) {
	dirInfo, err := verifyNonSymlinkRelayChainDir(dir, create)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	if err := verifyRootMatchesDir(root, dirInfo); err != nil {
		_ = root.Close()
		return nil, err
	}
	return root, nil
}

func readRelayChainConfigFile(path string, allowInsecureLocalhost bool) RelayChainConfig {
	dir, base, ok := splitRelayChainConfigPath(path)
	if !ok {
		return DefaultRelayChainConfig()
	}
	root, err := openConfinedRelayChainDir(dir, false)
	if err != nil {
		return DefaultRelayChainConfig()
	}
	defer root.Close()

	file, err := openRelayChainFileReadOnly(root, base)
	if err != nil {
		return DefaultRelayChainConfig()
	}
	defer file.Close()

	st, err := validateSingleLinkRegularRelayFile(file)
	if err != nil || st.Size() > maxRelayChainFileBytes {
		return DefaultRelayChainConfig()
	}
	linfo, err := root.Lstat(base)
	if err != nil || linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() || !os.SameFile(linfo, st) {
		return DefaultRelayChainConfig()
	}
	data, err := io.ReadAll(io.LimitReader(file, maxRelayChainFileBytes+1))
	if err != nil || len(data) > maxRelayChainFileBytes {
		return DefaultRelayChainConfig()
	}
	decoded, err := DecodeRelayChainConfig(bytes.NewReader(data))
	if err != nil {
		return DefaultRelayChainConfig()
	}
	validated, err := ValidateRelayChainConfig(decoded, allowInsecureLocalhost, time.Now().UTC())
	if err != nil {
		return DefaultRelayChainConfig()
	}
	return validated
}

func saveRelayChainConfigFile(path string, cfg RelayChainConfig) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	dir, base, ok := splitRelayChainConfigPath(path)
	if !ok {
		return ErrRelayChainInvalid
	}
	root, err := openConfinedRelayChainDir(dir, true)
	if err != nil {
		return err
	}
	defer root.Close()

	if err := verifyExistingRelayTarget(root, base); err != nil {
		return err
	}
	file, tmpName, err := createRelayChainTempFile(root)
	if err != nil {
		return err
	}
	renamed := false
	defer func() {
		if !renamed {
			_ = root.Remove(tmpName)
		}
	}()

	tmpInfo, err := validateSingleLinkRegularRelayFile(file)
	if err != nil {
		_ = file.Close()
		return err
	}
	if err = chmodRelayChainFile0600(file); err != nil {
		_ = file.Close()
		return err
	}
	enc := json.NewEncoder(file)
	enc.SetIndent("", "  ")
	if err = enc.Encode(cfg); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	postTmp, err := root.Lstat(tmpName)
	if err != nil || !postTmp.Mode().IsRegular() || !os.SameFile(tmpInfo, postTmp) {
		return ErrRelayChainInvalid
	}
	if err := verifyExistingRelayTarget(root, base); err != nil {
		return err
	}
	if err := root.Rename(tmpName, base); err != nil {
		return err
	}
	renamed = true
	return nil
}
