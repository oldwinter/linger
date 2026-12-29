package localmodels

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	byokPiProviderID               = "localmodels-byok"
	byokCompatOverridesFileName    = "byok-compat-overrides.json"
	presetAppliedMaxTokensFileName = "preset-applied-max-tokens-lingerx.json"
	localPiProviderPrefix          = "localmodels-lib-"
	legacyLocalPiPrefix            = "localmodels-library/"
	defaultDirectAPIKey            = "localmodels-direct"
	defaultLocalContext            = uint64(65536)
	defaultPiMaxTokens             = uint64(8192)
	unknownCtxPiMaxTokens          = uint64(16384)
	maxAutoPiMaxTokens             = uint64(32768)
	legacyMinPiMaxTokens           = uint64(4096)
	maxPiModelsFileBytes           = 512 * 1024
	maxManagedPiModelsBytes        = maxPiModelsFileBytes
	maxPresetAppliedMaxTokensBytes = maxPiModelsFileBytes
	maxLocalAPIKeyBytes            = 64 << 10
	piFileLockRetries              = 40
	piFileLockRetryGap             = 25 * time.Millisecond
	piFileLockStaleAge             = 30 * time.Second
	windowsRenameRetryWait         = 25 * time.Millisecond
)

// NormalizeLocalPiModel strips the legacy Bifrost "localmodels-library/" prefix
// so Agents created before direct-Pi routing match localmodels-lib-<slug>/<served>.
func NormalizeLocalPiModel(piModel string) string {
	trimmed := strings.TrimSpace(piModel)
	if rest, ok := strings.CutPrefix(trimmed, legacyLocalPiPrefix); ok && strings.HasPrefix(rest, localPiProviderPrefix) {
		return rest
	}
	return trimmed
}

func sameLocalPiModel(a, b string) bool {
	na := NormalizeLocalPiModel(a)
	nb := NormalizeLocalPiModel(b)
	return na != "" && na == nb
}

var (
	// piProfileMu serializes read-modify-write updates to the unified managed
	// Pi models.json and settings.json shared by local models and BYOK.
	piProfileMu sync.Mutex
)

// DirectPiModelSpec carries the local inference server metadata localmodels
// emits so the Daemon can maintain pi-home/.pi/agent/models.json without
// Bifrost or localmodels mutating Pi profiles.
type DirectPiModelSpec struct {
	// Correlate a validated load with its Kit. Never serialize the client.
	libraryID           string
	kit                 *KitClient
	runtime             runtimeObservation
	Provider            string   `json:"provider"`
	Model               string   `json:"model"`
	ModelID             string   `json:"model_id,omitempty"`
	PiModel             string   `json:"pi_model"`
	Name                string   `json:"name"`
	API                 string   `json:"api"`
	BaseURL             string   `json:"base_url"`
	ContextTokens       uint64   `json:"context_tokens"`
	NativeContextTokens uint64   `json:"native_context_tokens,omitempty"`
	Vision              bool     `json:"vision"`
	Efforts             []string `json:"efforts"`
	DefaultEffort       string   `json:"default_effort"`
	APIKeyFile          string   `json:"api_key_file"`
	// APIKey carries an optional in-memory bearer key (for example from an
	// attached loopback oMLX server) and is never serialized to public JSON.
	APIKey          string             `json:"-"`
	Engine          string             `json:"engine,omitempty"`
	Managed         *bool              `json:"managed,omitempty"`
	Family          string             `json:"family,omitempty"`
	ThinkingControl string             `json:"thinking_control,omitempty"`
	Adapter         *kitpolicy.Adapter `json:"-"`
}

func resolveDirectPiSpecAPIKey(spec DirectPiModelSpec) string {
	if key := strings.TrimSpace(spec.APIKey); key != "" {
		return key
	}
	return readLocalAPIKey(spec.APIKeyFile)
}

// ManagedPiDir returns the unified isolated Pi agent configuration directory
// that holds both loaded local model providers and the saved BYOK provider.
func ManagedPiDir(stateDir string) string {
	if stateDir == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(stateDir), "pi-home", ".pi", "agent")
}

// escapePiConfigLiteral prevents Pi's config-value resolver from executing a
// leading "!" as a shell command or interpolating "$VAR" environment references.
func escapePiConfigLiteral(raw string) string {
	escaped := strings.ReplaceAll(raw, "$", "$$")
	if strings.HasPrefix(escaped, "!") {
		escaped = "$" + escaped
	}
	return escaped
}

type piModelsFile struct {
	Providers map[string]piProviderEntry `json:"providers"`
}

type piProviderEntry struct {
	BaseURL string            `json:"baseUrl,omitempty"`
	API     string            `json:"api,omitempty"`
	APIKey  string            `json:"apiKey,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
	Models  []piModelEntry    `json:"models,omitempty"`
}

type piModelEntry struct {
	ID               string             `json:"id"`
	Name             string             `json:"name,omitempty"`
	Reasoning        bool               `json:"reasoning"`
	ThinkingLevelMap map[string]*string `json:"thinkingLevelMap,omitempty"`
	Input            []string           `json:"input,omitempty"`
	ContextWindow    uint64             `json:"contextWindow,omitempty"`
	MaxTokens        uint64             `json:"maxTokens,omitempty"`
	Cost             piModelCost        `json:"cost"`
	Compat           *piModelCompat     `json:"compat,omitempty"`
}

type piModelCompat = kitpolicy.Compat

// preserveExplicitDisabledStreamingUsage keeps an operator's explicit
// supportsUsageInStreaming=false override on the same OpenAI-compatible
// upstream so remote providers that reject stream_options never regress to
// Pi's default streaming usage injection.
func preserveExplicitDisabledStreamingUsage(disabled bool, piAPI string, compat *piModelCompat) *piModelCompat {
	if !disabled || piAPI != "openai-completions" {
		return compat
	}
	var next piModelCompat
	if compat != nil {
		next = *compat
	}
	flag := false
	next.SupportsUsageInStreaming = &flag
	return &next
}

type byokCompatOverridesFile struct {
	LastUpstreamKey       string          `json:"lastUpstreamKey,omitempty"`
	LastPiBaseURLHash     string          `json:"lastPiBaseUrlHash,omitempty"`
	DisabledStreamingKeys map[string]bool `json:"disabledStreamingKeys,omitempty"`
}

func byokUpstreamCompatKey(creds ByokCredentials, piAPI string) string {
	upstream := normalizeProviderBaseURLForMatch(creds.RequestURL())
	if upstream == "" {
		upstream = normalizeProviderBaseURLForMatch(creds.BaseURL)
	}
	return piAPI + "\x00" + upstream + "\x00" + strings.TrimSpace(creds.ModelID)
}

func hashPiBaseURL(raw string) string {
	norm := normalizeProviderBaseURLForMatch(raw)
	if norm == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(norm))
	return hex.EncodeToString(sum[:])
}

func isLoopbackByokProxyBaseURL(raw string) bool {
	parsed, ok := parseLoopbackHTTPURL(raw, true)
	if !ok || parsed == nil {
		return false
	}
	rest, hasPrefix := strings.CutPrefix(parsed.Path, "/p/")
	if !hasPrefix || rest == "" {
		return false
	}
	token, _, _ := strings.Cut(rest, "/")
	if len(token) < 8 {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func hasExplicitDisabledStreamingUsage(model *piModelEntry) bool {
	return model != nil && model.Compat != nil &&
		model.Compat.SupportsUsageInStreaming != nil &&
		!*model.Compat.SupportsUsageInStreaming
}

func hasExplicitEnabledStreamingUsage(model *piModelEntry) bool {
	return model != nil && model.Compat != nil &&
		model.Compat.SupportsUsageInStreaming != nil &&
		*model.Compat.SupportsUsageInStreaming
}

func upstreamKeyModelID(upstreamKey string) string {
	parts := strings.Split(upstreamKey, "\x00")
	if len(parts) != 3 {
		return ""
	}
	return strings.TrimSpace(parts[2])
}

func readByokCompatOverrides(piDir string) byokCompatOverridesFile {
	out := byokCompatOverridesFile{
		DisabledStreamingKeys: make(map[string]bool),
	}
	if piDir == "" {
		return out
	}
	raw, err := readStrictBounded(filepath.Join(piDir, byokCompatOverridesFileName), maxLocalAPIKeyBytes)
	if err != nil {
		return out
	}
	var parsed byokCompatOverridesFile
	if json.Unmarshal(raw, &parsed) != nil {
		return out
	}
	out.LastUpstreamKey = parsed.LastUpstreamKey
	out.LastPiBaseURLHash = parsed.LastPiBaseURLHash
	if parsed.DisabledStreamingKeys != nil {
		out.DisabledStreamingKeys = parsed.DisabledStreamingKeys
	}
	return out
}

func writeByokCompatOverrides(piDir string, overrides byokCompatOverridesFile) {
	if piDir == "" {
		return
	}
	encoded, err := json.MarshalIndent(overrides, "", "  ")
	if err != nil {
		return
	}
	_ = writePrivateRawBytes(filepath.Join(piDir, byokCompatOverridesFileName), append(encoded, '\n'))
}

func resolveExistingByokUpstreamKey(
	overrides byokCompatOverridesFile,
	creds ByokCredentials,
	piAPI, piBaseURL string,
	existingByok piProviderEntry,
	existingModel *piModelEntry,
) string {
	upstreamKey := byokUpstreamCompatKey(creds, piAPI)
	existingHash := hashPiBaseURL(existingByok.BaseURL)
	if overrides.LastUpstreamKey != "" && overrides.LastPiBaseURLHash != "" && existingHash == overrides.LastPiBaseURLHash {
		return overrides.LastUpstreamKey
	}
	if existingByok.API == piAPI && normalizeProviderBaseURLForMatch(existingByok.BaseURL) == normalizeProviderBaseURLForMatch(piBaseURL) {
		return upstreamKey
	}
	if directBase, _, direct := DirectPiByokTarget(creds); direct &&
		existingByok.API == piAPI &&
		normalizeProviderBaseURLForMatch(existingByok.BaseURL) == normalizeProviderBaseURLForMatch(directBase) {
		return upstreamKey
	}
	if (overrides.LastUpstreamKey == "" || overrides.LastUpstreamKey == upstreamKey) &&
		existingByok.API == piAPI &&
		isLoopbackByokProxyBaseURL(existingByok.BaseURL) &&
		existingModel != nil {
		return upstreamKey
	}
	return ""
}

// reconcileByokStreamingUsageDisabled resolves whether explicit
// supportsUsageInStreaming=false applies to creds' real upstream, tracking the
// setting by stable upstream identity across Airlock/path-proxy ephemeral
// loopback address/port/token changes, subscription switches, and restarts.
// An existing disable override is cleared only when the same upstream entry
// explicitly sets supportsUsageInStreaming=true (omitting the field never
// clears an existing override).
func reconcileByokStreamingUsageDisabled(
	piDir string,
	creds ByokCredentials,
	piAPI, piBaseURL string,
	existingByok piProviderEntry,
	hasExistingByok bool,
	persist bool,
) bool {
	overrides := readByokCompatOverrides(piDir)
	upstreamKey := byokUpstreamCompatKey(creds, piAPI)
	if hasExistingByok {
		existingModel := findExistingPiModel(existingByok, creds.ModelID)
		if existingKey := resolveExistingByokUpstreamKey(overrides, creds, piAPI, piBaseURL, existingByok, existingModel); existingKey != "" {
			if existingModel == nil {
				if prevModelID := upstreamKeyModelID(existingKey); prevModelID != "" {
					existingModel = findExistingPiModel(existingByok, prevModelID)
				}
			}
			if existingByok.API == "openai-completions" && hasExplicitDisabledStreamingUsage(existingModel) {
				overrides.DisabledStreamingKeys[existingKey] = true
			} else if existingByok.API == "openai-completions" && hasExplicitEnabledStreamingUsage(existingModel) {
				delete(overrides.DisabledStreamingKeys, existingKey)
			}
		}
	}
	disabled := piAPI == "openai-completions" && overrides.DisabledStreamingKeys[upstreamKey]
	if persist {
		overrides.LastUpstreamKey = upstreamKey
		overrides.LastPiBaseURLHash = hashPiBaseURL(piBaseURL)
		writeByokCompatOverrides(piDir, overrides)
	}
	return disabled
}

func piBaseURLIsLoopback(rawBaseURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawBaseURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return false
	}
	host := strings.ToLower(strings.Trim(parsed.Hostname(), "[]"))
	if host == "localhost" || host == "::1" {
		return true
	}
	return strings.HasPrefix(host, "127.") && isValidIPv4LoopbackHost(host)
}

func isValidIPv4LoopbackHost(host string) bool {
	parts := strings.Split(host, ".")
	if len(parts) != 4 || parts[0] != "127" {
		return false
	}
	for _, part := range parts {
		if len(part) == 0 || len(part) > 3 {
			return false
		}
		val := 0
		for i := 0; i < len(part); i++ {
			c := part[i]
			if c < '0' || c > '9' {
				return false
			}
			val = val*10 + int(c-'0')
		}
		if val > 255 {
			return false
		}
	}
	return true
}

// Resyncs use only the current load. A missing plan cannot restore stale
// template options or budget fields from a previous model at the same URL.
func (spec DirectPiModelSpec) piAdapter() kitpolicy.Adapter {
	if spec.Adapter != nil {
		return *spec.Adapter
	}
	api := spec.API
	if api == "" {
		api = "openai-completions"
	}
	a := standardPiAdapter(api, spec.BaseURL, kitpolicy.Current().Levels, normalizedLocalEfforts(spec.Efforts))
	if isOMLXSpec(spec) {
		a.Levels = OMLXThinkingLevelMap(spec.Efforts)
		if a.Levels["off"] != nil {
			a.CanDisable = true
		}
	}
	a.Schema = "localmodels.pi-adapter/v1"
	return a
}

func sameOptionalBool(a, b *bool) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func samePiModelCompat(a, b *piModelCompat) bool {
	if a == nil || b == nil {
		return a == b
	}
	return sameOptionalBool(a.SupportsDeveloperRole, b.SupportsDeveloperRole) &&
		sameOptionalBool(a.SupportsReasoningEffort, b.SupportsReasoningEffort) &&
		sameOptionalBool(a.SupportsUsageInStreaming, b.SupportsUsageInStreaming) &&
		a.ThinkingFormat == b.ThinkingFormat
}

type piModelCost struct {
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
	CacheRead  float64 `json:"cacheRead"`
	CacheWrite float64 `json:"cacheWrite"`
}

type piSettingsFile struct {
	DefaultProvider      string            `json:"defaultProvider,omitempty"`
	DefaultModel         string            `json:"defaultModel,omitempty"`
	DefaultThinkingLevel string            `json:"defaultThinkingLevel,omitempty"`
	ModelThinkingLevels  map[string]string `json:"modelThinkingLevels,omitempty"`
}

var preferredDefaultReasoningEfforts = []string{"medium", "low", "high"}

func normalizedLocalEfforts(efforts []string) []string {
	normalized := make([]string, 0, len(efforts))
	for _, raw := range efforts {
		effort := strings.ToLower(strings.TrimSpace(raw))
		if effort == "off" {
			effort = "none"
		}
		if effort == "" || slices.Contains(normalized, effort) {
			continue
		}
		normalized = append(normalized, effort)
	}
	return normalized
}

// ResolveLocalDefaultEffort picks a supported default reasoning effort from
// allowed, preferring an allowed explicit preferred value, then medium -> low
// -> high -> first non-none level -> first allowed level.
func ResolveLocalDefaultEffort(allowed []string, preferred string) string {
	normalized := normalizedLocalEfforts(allowed)
	if len(normalized) == 0 {
		return ""
	}
	pref := strings.ToLower(strings.TrimSpace(preferred))
	if pref == "off" {
		pref = "none"
	}
	if pref != "" && slices.Contains(normalized, pref) {
		return pref
	}
	for _, candidate := range preferredDefaultReasoningEfforts {
		if slices.Contains(normalized, candidate) {
			return candidate
		}
	}
	for _, effort := range normalized {
		if effort != "none" {
			return effort
		}
	}
	return normalized[0]
}

// piDefaultThinkingLevel resolves Pi's settings.json thinking level token
// ("off", "minimal", "low", "medium", "high", "xhigh", "max") for a local
// model spec. Empty efforts mean a non-reasoning model and return "".
// "off" is returned only when efforts explicitly declares "none" (or "off").
func piDefaultThinkingLevel(efforts []string, preferred string) string {
	resolved := ResolveLocalDefaultEffort(efforts, preferred)
	if resolved == "none" {
		return "off"
	}
	return resolved
}

func resolveLocalThinkingLevel(efforts []string, preferred, requested string) string {
	allowed := normalizedLocalEfforts(efforts)
	if len(allowed) == 0 {
		return ""
	}
	trimmed := strings.ToLower(strings.TrimSpace(requested))
	if trimmed == "off" {
		trimmed = "none"
	}
	defaultEffort := ResolveLocalDefaultEffort(allowed, preferred)
	if trimmed == "" {
		return defaultEffort
	}
	if slices.Contains(allowed, trimmed) {
		return trimmed
	}
	return native.NormalizeReasoningEffort(trimmed, allowed, defaultEffort)
}

// Both sources bound generation by half the context. Managed profiles also
// upgrade historical auto-generated values while preserving manual overrides.
type piTokenPolicy uint8

const (
	managedTokens piTokenPolicy = iota
	byokTokens
)

// LocalModelSupportsEnableThinkingToggle reports whether a local model family
// supports disabling reasoning via chat_template_kwargs.enable_thinking=false
// even when an older catalog entry omitted "none" from its efforts list.
func LocalModelSupportsEnableThinkingToggle(modelID, family, name string) bool {
	combined := strings.ToLower(strings.TrimSpace(modelID + " " + family + " " + name))
	if combined == "" {
		return false
	}
	for _, token := range []string{
		"spark-x2",
		"spark_x2",
		"qwen3",
		"qwen-3",
		"qwen4",
		"qwen-4",
		"gemma-4",
		"gemma4",
		"gemma_4",
	} {
		if strings.Contains(combined, token) {
			return true
		}
	}
	return false
}

// LocalSpecUsesEnableThinkingDisable reports whether a local Pi model spec
// should disable thinking via chat_template_kwargs.enable_thinking=false (and
// drop conflicting reasoning_effort) when "none" effort is requested.
func LocalSpecUsesEnableThinkingDisable(spec DirectPiModelSpec) bool {
	if strings.TrimSpace(spec.ThinkingControl) == savedChatTemplate {
		return true
	}
	return LocalModelSupportsEnableThinkingToggle(spec.Model, spec.Family, spec.Name) ||
		LocalModelSupportsEnableThinkingToggle(spec.PiModel, "", "")
}

func piMaxTokens(contextWindow uint64) uint64 {
	return managedTokens.automatic(contextWindow)
}

func (policy piTokenPolicy) automatic(window uint64) uint64 {
	if window == 0 {
		return unknownCtxPiMaxTokens
	}
	floor := defaultPiMaxTokens
	if policy == byokTokens {
		floor = legacyMinPiMaxTokens
	}
	return clampManualPiMaxTokens(window, min(max(window/4, floor), maxAutoPiMaxTokens))
}

func (policy piTokenPolicy) resolve(window uint64, existing *piModelEntry) uint64 {
	if existing != nil && existing.MaxTokens > 0 && existing.MaxTokens != policy.automatic(existing.ContextWindow) {
		if policy == managedTokens && (existing.MaxTokens == legacyAutoPiMaxTokens(existing.ContextWindow) ||
			(existing.MaxTokens == legacyMinPiMaxTokens && existing.ContextWindow <= 32768)) {
			return policy.automatic(window)
		}
		return clampManualPiMaxTokens(window, existing.MaxTokens)
	}
	return policy.automatic(window)
}

func (policy piTokenPolicy) generated(window, maxTokens uint64) bool {
	if maxTokens == 0 || maxTokens == policy.automatic(window) {
		return true
	}
	return policy == managedTokens && (maxTokens == legacyAutoPiMaxTokens(window) ||
		(maxTokens == legacyMinPiMaxTokens && window <= 32768))
}

// The oldest auto values predate the half-window limit.
func legacyAutoPiMaxTokens(window uint64) uint64 {
	if window == 0 {
		return unknownCtxPiMaxTokens
	}
	return min(max(window/4, legacyMinPiMaxTokens), maxAutoPiMaxTokens)
}

func clampManualPiMaxTokens(window, manual uint64) uint64 {
	if window == 0 {
		return manual
	}
	return min(max(window/2, 1), manual)
}

func isManualPiMaxTokensForSpec(spec DirectPiModelSpec, existing *piModelEntry) bool {
	if existing == nil || existing.MaxTokens == 0 {
		return false
	}
	if isOMLXSpec(spec) {
		defaultMax := maxTokensForSpec(spec, existing.ContextWindow)
		return existing.MaxTokens != defaultMax && !managedTokens.generated(existing.ContextWindow, existing.MaxTokens)
	}
	return !managedTokens.generated(existing.ContextWindow, existing.MaxTokens)
}

func resolveManagedPiMaxTokensForSpec(spec DirectPiModelSpec, contextWindow uint64, existing *piModelEntry) uint64 {
	if isOMLXSpec(spec) {
		defaultMax := maxTokensForSpec(spec, contextWindow)
		if existing != nil && existing.MaxTokens > 0 && existing.MaxTokens != defaultMax && !managedTokens.generated(existing.ContextWindow, existing.MaxTokens) {
			return clampManualPiMaxTokens(contextWindow, existing.MaxTokens)
		}
		return defaultMax
	}
	return managedTokens.resolve(contextWindow, existing)
}

func findExistingPiModel(entry piProviderEntry, modelID string) *piModelEntry {
	for i := range entry.Models {
		if entry.Models[i].ID == modelID {
			return &entry.Models[i]
		}
	}
	return nil
}

func isManagedLocalPiProvider(id string) bool {
	return strings.HasPrefix(id, localPiProviderPrefix) || id == "localmodels" || id == "localmodels-library"
}

func thinkingLevelMapsEqual(a, b map[string]*string) bool {
	if len(a) != len(b) {
		return false
	}
	for key, av := range a {
		bv, ok := b[key]
		if !ok {
			return false
		}
		if (av == nil) != (bv == nil) {
			return false
		}
		if av != nil && *av != *bv {
			return false
		}
	}
	return true
}

// acquirePiFileLock coordinates cross-process writes to models.json and
// settings.json using the same directory lock convention (<path>.lock) used by
// Pi's SettingsManager (proper-lockfile) and pi_compaction_settings.go.
func acquirePiFileLock(targetPath string) (func(), error) {
	lockPath := targetPath + ".lock"
	staleCleanups := 0
	for attempt := 0; ; {
		err := os.Mkdir(lockPath, 0o700)
		if err == nil {
			return func() {
				_ = os.Remove(lockPath)
			}, nil
		}
		if !errors.Is(err, fs.ErrExist) && !os.IsExist(err) {
			return nil, err
		}
		if info, statErr := os.Lstat(lockPath); statErr == nil && info.IsDir() && time.Since(info.ModTime()) > piFileLockStaleAge {
			if removeErr := os.Remove(lockPath); (removeErr == nil || errors.Is(removeErr, fs.ErrNotExist)) && staleCleanups < piFileLockRetries {
				staleCleanups++
				continue
			}
		}
		if attempt >= piFileLockRetries {
			return nil, fmt.Errorf("acquire Pi file lock %s: %w", lockPath, err)
		}
		attempt++
		time.Sleep(piFileLockRetryGap)
	}
}

// writePrivateJSON atomically publishes owner-only JSON via privatefs (0600 on
// POSIX, protected owner-only DACL on Windows, with fsync). Existing files
// owned by the current user with looser permissions (such as settings.json
// written by Pi with 0644 or inherited Windows ACLs) are tightened before
// replacement, and transient Windows rename sharing violations are retried.
func writePrivateJSON(path string, value any) error {
	encoded, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return writePrivateRawBytes(path, encoded)
}

func readManagedPiModels(piDir string) map[string]piProviderEntry {
	providers, _ := readManagedPiModelsState(piDir)
	return providers
}

func readManagedPiModelsState(piDir string) (map[string]piProviderEntry, bool) {
	if piDir == "" {
		return nil, false
	}
	path := filepath.Join(piDir, "models.json")
	cacheGen := managedPiModelsCache.snapshotGen()
	info, statErr := os.Lstat(path)
	if statErr != nil {
		managedPiModelsCache.invalidate(path)
		return nil, false
	}
	if info.Mode().IsRegular() {
		if cached, ok := managedPiModelsCache.get(path, info); ok {
			return clonePiProviders(cached.providers), cached.needsRepair
		}
	} else {
		managedPiModelsCache.invalidate(path)
	}
	managedPiModelsCache.loads.Add(1)
	raw, err := readBounded(path, maxPiModelsFileBytes)
	if err != nil {
		managedPiModelsCache.invalidate(path)
		return nil, false
	}
	needsRepair := piModelsRawNeedsSchemaRepair(raw)
	var doc piModelsFile
	if json.Unmarshal(raw, &doc) != nil {
		managedPiModelsCache.invalidate(path)
		return nil, needsRepair
	}
	if info.Mode().IsRegular() {
		if postInfo, postErr := os.Lstat(path); postErr == nil && postInfo.Mode().IsRegular() && sameStatInfo(info, postInfo) {
			managedPiModelsCache.setIfGen(path, postInfo, cachedPiModels{
				providers:   clonePiProviders(doc.Providers),
				needsRepair: needsRepair,
			}, cacheGen)
		}
	}
	return doc.Providers, needsRepair
}

type strictPiModelsDoc struct {
	rawFields      map[string]json.RawMessage
	rawProviders   map[string]json.RawMessage
	typedProviders map[string]piProviderEntry
}

func decodeJSONUseNumber(data []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return errors.New("unexpected trailing JSON content")
	}
	return nil
}

func readStrictBounded(path string, maxBytes int64) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%s exceeds maximum size (%d bytes)", filepath.Base(path), maxBytes)
	}
	return data, nil
}

// readStrictPiModelsDoc loads and validates models.json while keeping untouched
// top-level fields and non-managed providers as exact json.RawMessage bytes so
// 64-bit integers and custom fields are never altered. Only os.ErrNotExist
// returns an empty document; size limit, I/O, or JSON errors fail closed.
func readStrictPiModelsDoc(modelsPath string) (*strictPiModelsDoc, error) {
	out := &strictPiModelsDoc{
		rawFields:      make(map[string]json.RawMessage),
		rawProviders:   make(map[string]json.RawMessage),
		typedProviders: make(map[string]piProviderEntry),
	}
	raw, err := readStrictBounded(modelsPath, maxPiModelsFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return out, nil
		}
		return nil, err
	}
	var fields map[string]json.RawMessage
	if err := decodeJSONUseNumber(raw, &fields); err != nil {
		return nil, err
	}
	if fields == nil {
		return nil, errors.New("models.json root must be a JSON object")
	}
	out.rawFields = fields
	if rawProvBytes, hasProv := fields["providers"]; hasProv && string(bytes.TrimSpace(rawProvBytes)) != "null" {
		var provMap map[string]json.RawMessage
		if err := decodeJSONUseNumber(rawProvBytes, &provMap); err != nil || provMap == nil {
			return nil, errors.New("models.json providers must be a JSON object")
		}
		for id, entryRaw := range provMap {
			// Validate every provider value is valid JSON syntax (catching truncated files).
			var syntaxCheck any
			if err := decodeJSONUseNumber(entryRaw, &syntaxCheck); err != nil {
				return nil, fmt.Errorf("invalid JSON in provider %q: %w", id, err)
			}
			out.rawProviders[id] = entryRaw
			if isManagedLocalPiProvider(id) || id == byokPiProviderID || isHostedPiProvider(id) {
				var typed piProviderEntry
				if err := json.Unmarshal(entryRaw, &typed); err != nil {
					return nil, fmt.Errorf("invalid managed Pi provider %q: %w", id, err)
				}
				out.typedProviders[id] = typed
			}
		}
	}
	return out, nil
}

func normalizeProviderBaseURLForMatch(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

// mergeProviderEntryIntoRaw updates managed provider/model fields inside an
// existing raw JSON provider object using UseNumber() so exact integers and
// unknown keys such as Pi's modelOverrides survive untouched, while clearing
// endpoint-scoped headers whenever baseUrl changes.
func mergeProviderEntryIntoRaw(existingRaw json.RawMessage, entry piProviderEntry) (json.RawMessage, error) {
	encodedEntry, err := json.Marshal(entry)
	if err != nil {
		return nil, err
	}
	var entryMap map[string]any
	if err := decodeJSONUseNumber(encodedEntry, &entryMap); err != nil {
		return nil, err
	}
	if len(existingRaw) == 0 {
		return encodedEntry, nil
	}
	var baseMap map[string]any
	if decodeJSONUseNumber(existingRaw, &baseMap) != nil || baseMap == nil {
		return encodedEntry, nil //nolint:nilerr // replace malformed existing provider JSON with fresh entry
	}
	prevBase, _ := baseMap["baseUrl"].(string)
	prevAPI, _ := baseMap["api"].(string)
	sameEndpoint := normalizeProviderBaseURLForMatch(prevBase) == normalizeProviderBaseURLForMatch(entry.BaseURL)
	sameOpenAICompatEndpoint := sameEndpoint && prevAPI == entry.API && entry.API == "openai-completions"
	out := maps.Clone(baseMap)
	for _, key := range []string{"baseUrl", "api", "apiKey"} {
		if val, ok := entryMap[key]; ok {
			out[key] = val
		}
	}
	if !sameEndpoint {
		delete(out, "headers")
		delete(out, "authHeader")
		if ovMap, ok := out["modelOverrides"].(map[string]any); ok {
			clonedOverrides := maps.Clone(ovMap)
			for modelID, rawOv := range clonedOverrides {
				if entryOv, ok := rawOv.(map[string]any); ok {
					if _, hasHdr := entryOv["headers"]; hasHdr {
						clonedOv := maps.Clone(entryOv)
						delete(clonedOv, "headers")
						clonedOverrides[modelID] = clonedOv
					}
				}
			}
			out["modelOverrides"] = clonedOverrides
		}
	}
	if entryHeaders, ok := entryMap["headers"].(map[string]any); ok {
		mergedHeaders := make(map[string]any, len(entryHeaders))
		if sameEndpoint {
			if prevHeaders, ok := baseMap["headers"].(map[string]any); ok {
				maps.Copy(mergedHeaders, prevHeaders)
			}
		}
		maps.Copy(mergedHeaders, entryHeaders)
		out["headers"] = mergedHeaders
	}
	existingModelsByID := make(map[string]map[string]any)
	if rawModels, ok := baseMap["models"].([]any); ok {
		for _, item := range rawModels {
			if m, ok := item.(map[string]any); ok {
				if id, ok := m["id"].(string); ok && id != "" {
					existingModelsByID[id] = m
				}
			}
		}
	}
	if nextModels, ok := entryMap["models"].([]any); ok {
		mergedModels := make([]any, 0, len(nextModels))
		for _, item := range nextModels {
			m, ok := item.(map[string]any)
			if !ok {
				mergedModels = append(mergedModels, item)
				continue
			}
			id, _ := m["id"].(string)
			modelOut := make(map[string]any, len(m))
			if prevModel, hasPrev := existingModelsByID[id]; hasPrev {
				maps.Copy(modelOut, prevModel)
				if !sameEndpoint {
					delete(modelOut, "headers")
					delete(modelOut, "baseUrl")
				}
			}
			for k, v := range m {
				if k == "compat" {
					if compatMap, ok := v.(map[string]any); ok {
						mergedCompat := make(map[string]any, len(compatMap))
						preservedDisableUsage := false
						if prevCompat, ok := modelOut["compat"].(map[string]any); ok {
							if sameOpenAICompatEndpoint {
								if prevUsage, ok := prevCompat["supportsUsageInStreaming"].(bool); ok && !prevUsage {
									preservedDisableUsage = true
								}
							}
							maps.Copy(mergedCompat, prevCompat)
							delete(mergedCompat, "supportsDeveloperRole")
							delete(mergedCompat, "supportsReasoningEffort")
							delete(mergedCompat, "supportsUsageInStreaming")
							delete(mergedCompat, "thinkingFormat")
						}
						maps.Copy(mergedCompat, compatMap)
						if preservedDisableUsage {
							mergedCompat["supportsUsageInStreaming"] = false
						}
						modelOut["compat"] = mergedCompat
						continue
					}
				}
				modelOut[k] = v
			}
			if _, hasCompat := m["compat"]; !hasCompat {
				if sameOpenAICompatEndpoint {
					if prevCompat, ok := modelOut["compat"].(map[string]any); ok {
						if prevUsage, ok := prevCompat["supportsUsageInStreaming"].(bool); ok && !prevUsage {
							modelOut["compat"] = map[string]any{"supportsUsageInStreaming": false}
						} else {
							delete(modelOut, "compat")
						}
					} else {
						delete(modelOut, "compat")
					}
				} else {
					delete(modelOut, "compat")
				}
			}
			if _, hasMap := m["thinkingLevelMap"]; !hasMap {
				delete(modelOut, "thinkingLevelMap")
			}
			mergedModels = append(mergedModels, modelOut)
		}
		out["models"] = mergedModels
	}
	return json.Marshal(out)
}

func upgradeManagedLocalProviderRaw(existingRaw json.RawMessage, typed piProviderEntry) (json.RawMessage, piProviderEntry, error) {
	if len(typed.Models) == 0 {
		return existingRaw, typed, nil
	}
	changed := false
	models := make([]piModelEntry, len(typed.Models))
	copy(models, typed.Models)
	for i := range models {
		nextMax := managedTokens.resolve(models[i].ContextWindow, &models[i])
		if nextMax != models[i].MaxTokens {
			models[i].MaxTokens = nextMax
			changed = true
		}
	}
	if !changed && len(existingRaw) > 0 {
		return existingRaw, typed, nil
	}
	typed.Models = models
	merged, err := mergeProviderEntryIntoRaw(existingRaw, typed)
	return merged, typed, err
}

func writePrivateRawBytes(path string, encoded []byte) error {
	if err := privatefs.EnsureDir(filepath.Dir(path)); err != nil {
		return err
	}
	if err := privatefs.ProtectFile(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	var writeErr error
	attempts := 1
	if runtime.GOOS == "windows" {
		attempts = 8
	}
	for i := 0; i < attempts; i++ {
		writeErr = privatefs.WriteFile(path, encoded, false)
		if writeErr == nil {
			return nil
		}
		if i+1 < attempts {
			time.Sleep(windowsRenameRetryWait * time.Duration(i+1))
		}
	}
	return writeErr
}

var (
	piProviderStringFields = []string{"name", "baseUrl", "apiKey", "api"}
	piProviderObjectFields = []string{"oauth", "headers", "compat", "authHeader"}
	piModelPositiveFields  = []string{"contextWindow", "maxTokens"}
	piModelStringFields    = []string{"name", "api", "baseUrl"}
	piModelNullableFields  = []string{
		"input",
		"reasoning",
		"thinkingLevelMap",
		"inputLimits",
		"cost",
		"promptCache",
		"samplingParams",
		"samplingParamsByThinkingLevel",
		"headers",
		"compat",
	}
)

// isInvalidPiPositiveNumber reports whether value violates Pi's models.json
// schema requirement for optional positive numbers (contextWindow, maxTokens),
// which must be strictly greater than 0 when present.
func isInvalidPiPositiveNumber(value any) bool {
	if value == nil {
		return true
	}
	switch v := value.(type) {
	case json.Number:
		if i, err := v.Int64(); err == nil {
			return i <= 0
		}
		f, err := v.Float64()
		return err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f <= 0
	case float64:
		return math.IsNaN(v) || math.IsInf(v, 0) || v <= 0
	default:
		return true
	}
}

// isInvalidPiNonEmptyString reports whether value violates Pi's models.json
// schema requirement for optional non-empty strings (minLength: 1).
func isInvalidPiNonEmptyString(value any) bool {
	if value == nil {
		return true
	}
	s, ok := value.(string)
	return !ok || s == ""
}

func sanitizePiModelObject(modelMap map[string]any, requireID bool) (keep bool, changed bool) {
	if requireID {
		id, hasID := modelMap["id"]
		if !hasID || isInvalidPiNonEmptyString(id) {
			return false, true
		}
	}
	for _, key := range piModelPositiveFields {
		if val, ok := modelMap[key]; ok && isInvalidPiPositiveNumber(val) {
			delete(modelMap, key)
			changed = true
		}
	}
	for _, key := range piModelStringFields {
		if val, ok := modelMap[key]; ok && isInvalidPiNonEmptyString(val) {
			delete(modelMap, key)
			changed = true
		}
	}
	for _, key := range piModelNullableFields {
		if val, ok := modelMap[key]; ok && val == nil {
			delete(modelMap, key)
			changed = true
		}
	}
	return true, changed
}

func sanitizePiProviderMap(provMap map[string]any) bool {
	changed := false
	for _, key := range piProviderStringFields {
		if val, ok := provMap[key]; ok && isInvalidPiNonEmptyString(val) {
			delete(provMap, key)
			changed = true
		}
	}
	for _, key := range piProviderObjectFields {
		if val, ok := provMap[key]; ok && val == nil {
			delete(provMap, key)
			changed = true
		}
	}
	if rawModelsVal, hasModels := provMap["models"]; hasModels {
		rawModels, ok := rawModelsVal.([]any)
		if !ok {
			delete(provMap, "models")
			changed = true
		} else {
			modelsChanged := false
			cleaned := make([]any, 0, len(rawModels))
			for _, item := range rawModels {
				modelMap, ok := item.(map[string]any)
				if !ok {
					modelsChanged = true
					continue
				}
				keep, mChanged := sanitizePiModelObject(modelMap, true)
				if !keep {
					modelsChanged = true
					continue
				}
				if mChanged {
					modelsChanged = true
				}
				cleaned = append(cleaned, modelMap)
			}
			if modelsChanged {
				provMap["models"] = cleaned
				changed = true
			}
		}
	}
	if rawOverridesVal, hasOverrides := provMap["modelOverrides"]; hasOverrides {
		rawOverrides, ok := rawOverridesVal.(map[string]any)
		if !ok {
			delete(provMap, "modelOverrides")
			changed = true
		} else {
			for modelID, rawOv := range rawOverrides {
				ovMap, ok := rawOv.(map[string]any)
				if !ok {
					delete(rawOverrides, modelID)
					changed = true
					continue
				}
				if _, ovChanged := sanitizePiModelObject(ovMap, false); ovChanged {
					changed = true
				}
			}
		}
	}
	return changed
}

// sanitizePiRawProvider repairs Pi models.json schema violations (such as
// maxTokens: 0 or contextWindow: 0 serialized by older struct round-trips)
// while leaving valid providers byte-for-byte untouched so exact 64-bit
// integers and custom fields are preserved.
func sanitizePiRawProvider(raw json.RawMessage) (repaired json.RawMessage, valid bool, changed bool) {
	var provMap map[string]any
	if decodeJSONUseNumber(raw, &provMap) != nil || provMap == nil {
		return nil, false, true
	}
	if !sanitizePiProviderMap(provMap) {
		return raw, true, false
	}
	encoded, err := json.Marshal(provMap)
	if err != nil {
		return raw, true, false
	}
	return encoded, true, true
}

func sanitizePiModelsDoc(doc *strictPiModelsDoc) []string {
	if doc == nil || len(doc.rawProviders) == 0 {
		return nil
	}
	var repaired []string
	for id, rawEntry := range doc.rawProviders {
		cleaned, valid, changed := sanitizePiRawProvider(rawEntry)
		if !changed {
			continue
		}
		if valid {
			doc.rawProviders[id] = cleaned
		} else {
			delete(doc.rawProviders, id)
		}
		repaired = append(repaired, id)
	}
	slices.Sort(repaired)
	return repaired
}

func piModelsRawNeedsSchemaRepair(raw []byte) bool {
	var fields map[string]json.RawMessage
	if decodeJSONUseNumber(raw, &fields) != nil || fields == nil {
		return false
	}
	rawProvBytes, hasProv := fields["providers"]
	if !hasProv || string(bytes.TrimSpace(rawProvBytes)) == "null" {
		return false
	}
	var provMap map[string]json.RawMessage
	if decodeJSONUseNumber(rawProvBytes, &provMap) != nil || provMap == nil {
		return false
	}
	for _, rawEntry := range provMap {
		if _, _, changed := sanitizePiRawProvider(rawEntry); changed {
			return true
		}
	}
	return false
}

// RepairManagedPiModels repairs Pi models.json schema violations (such as
// legacy maxTokens: 0 entries that cause Pi to reject the entire models.json
// file) in <stateDir>/pi-home/.pi/agent/models.json. Clean or missing files
// return (false, nil) without writing.
func RepairManagedPiModels(stateDir string) (bool, error) {
	piDir := ManagedPiDir(stateDir)
	if piDir == "" {
		return false, nil
	}
	if _, needsRepair := readManagedPiModelsState(piDir); !needsRepair {
		return false, nil
	}
	piProfileMu.Lock()
	defer piProfileMu.Unlock()

	modelsPath := filepath.Join(piDir, "models.json")
	if _, err := os.Stat(modelsPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	unlockModels, err := acquirePiFileLock(modelsPath)
	if err != nil {
		return false, err
	}
	defer unlockModels()

	doc, err := readStrictPiModelsDoc(modelsPath)
	if err != nil {
		return false, err
	}
	repaired := sanitizePiModelsDoc(doc)
	if len(repaired) == 0 {
		return false, nil
	}
	if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
		return false, err
	}
	slog.Info("local_models.pi_models_repaired", "providers", repaired)
	return true, nil
}

func isOversizedManagedByokModel(providerID, modelID string) bool {
	if !isManagedByokPiProvider(providerID) || modelID == "" {
		return false
	}
	return len(providerID)+1+len(modelID) > maxRuntimeModelSelectorBytes
}

func filterOversizedManagedByokProvider(providerID string, entry piProviderEntry) (piProviderEntry, bool) {
	if !isManagedByokPiProvider(providerID) || len(entry.Models) == 0 {
		return entry, false
	}
	kept := make([]piModelEntry, 0, len(entry.Models))
	changed := false
	for _, m := range entry.Models {
		if isOversizedManagedByokModel(providerID, m.ID) {
			changed = true
			continue
		}
		kept = append(kept, m)
	}
	if !changed {
		return entry, false
	}
	entry.Models = kept
	return entry, true
}

func pruneOversizedManagedByokFromDoc(doc *strictPiModelsDoc) {
	if doc == nil || len(doc.rawProviders) == 0 {
		return
	}
	for id, rawEntry := range doc.rawProviders {
		if !isManagedByokPiProvider(id) {
			continue
		}
		var provMap map[string]any
		if decodeJSONUseNumber(rawEntry, &provMap) != nil || provMap == nil {
			continue
		}
		changed := false
		if rawOverrides, ok := provMap["modelOverrides"]; ok {
			if ovMap, ok := rawOverrides.(map[string]any); ok {
				for key := range ovMap {
					if isOversizedManagedByokModel(id, key) {
						delete(ovMap, key)
						changed = true
					}
				}
				if len(ovMap) == 0 {
					delete(provMap, "modelOverrides")
				}
			}
		}
		emptyAfterFilter := false
		if rawModels, ok := provMap["models"]; ok {
			if list, ok := rawModels.([]any); ok && len(list) > 0 {
				kept := make([]any, 0, len(list))
				for _, item := range list {
					modelMap, ok := item.(map[string]any)
					if ok {
						if modelID, ok := modelMap["id"].(string); ok && isOversizedManagedByokModel(id, modelID) {
							changed = true
							continue
						}
					}
					kept = append(kept, item)
				}
				if changed {
					if len(kept) == 0 {
						emptyAfterFilter = true
					} else {
						provMap["models"] = kept
					}
				}
			}
		}
		if !changed {
			continue
		}
		if emptyAfterFilter {
			delete(doc.rawProviders, id)
			delete(doc.typedProviders, id)
			continue
		}
		if encoded, err := json.Marshal(provMap); err == nil {
			doc.rawProviders[id] = encoded
		}
		if typed, ok := doc.typedProviders[id]; ok {
			filtered, _ := filterOversizedManagedByokProvider(id, typed)
			doc.typedProviders[id] = filtered
		}
	}
}

func marshalStrictPiModelsDoc(doc *strictPiModelsDoc) ([]byte, error) {
	provBytes, err := json.Marshal(doc.rawProviders)
	if err != nil {
		return nil, err
	}
	nextFields := maps.Clone(doc.rawFields)
	if nextFields == nil {
		nextFields = make(map[string]json.RawMessage, 1)
	}
	nextFields["providers"] = provBytes
	return json.MarshalIndent(nextFields, "", "  ")
}

// writeStrictPiModelsDoc serializes models.json while guaranteeing the written
// file never exceeds maxPiModelsFileBytes (falling back from indented to compact
// JSON when indentation alone crosses maxPiModelsFileBytes, and failing closed
// before touching disk if compact JSON also exceeds maxPiModelsFileBytes).
func writeStrictPiModelsDoc(modelsPath string, doc *strictPiModelsDoc) error {
	sanitizePiModelsDoc(doc)
	pruneOversizedManagedByokFromDoc(doc)
	encoded, err := marshalStrictPiModelsDoc(doc)
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if int64(len(encoded)) > maxPiModelsFileBytes {
		provBytes, err := json.Marshal(doc.rawProviders)
		if err != nil {
			return err
		}
		nextFields := maps.Clone(doc.rawFields)
		if nextFields == nil {
			nextFields = make(map[string]json.RawMessage, 1)
		}
		nextFields["providers"] = provBytes
		compact, err := json.Marshal(nextFields)
		if err != nil {
			return err
		}
		compact = append(compact, '\n')
		if int64(len(compact)) > maxPiModelsFileBytes {
			return fmt.Errorf("models.json exceeds maximum size (%d bytes)", maxPiModelsFileBytes)
		}
		encoded = compact
	}
	err = writePrivateRawBytes(modelsPath, encoded)
	managedPiModelsCache.invalidate(modelsPath)
	return err
}

func isLegacyLocalPiProvider(id string) bool {
	switch strings.ToLower(strings.TrimSpace(id)) {
	case "localmodels", "localmodels-library", "localmodels-llm":
		return true
	default:
		return false
	}
}

func isManagedByokPiProvider(id string) bool {
	return id == byokPiProviderID || isHostedPiProvider(id)
}

func isPreservableUserPiProvider(id string) bool {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" || isManagedByokPiProvider(trimmed) || trimmed == ExternalGatewayProviderMagpie {
		return false
	}
	if strings.HasPrefix(trimmed, localPiProviderPrefix) || isLegacyLocalPiProvider(trimmed) {
		return false
	}
	return true
}

// ReadUserPiModelsReadOnly reads third-party provider entries from
// <userHomeDir>/.pi/agent/models.json using O_NOFOLLOW and owner /
// non-group-or-world-writable verification. It never writes or chmods the
// user's personal Pi config file. Missing files return (nil, nil).
func ReadUserPiModelsReadOnly(userHomeDir string) (map[string]piProviderEntry, error) {
	cleanHome, err := ValidateConfigBaseDir(userHomeDir)
	if err != nil {
		return nil, nil
	}
	agentDir := filepath.Join(cleanHome, ".pi", "agent")
	if err := privatefs.CheckPath(agentDir, "directory", false); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	modelsPath := filepath.Join(agentDir, "models.json")
	file, err := privatefs.OpenRead(modelsPath, false)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	defer func() { _ = file.Close() }()
	raw, err := io.ReadAll(io.LimitReader(file, maxManagedPiModelsBytes+1))
	if err != nil || len(raw) > maxManagedPiModelsBytes {
		return nil, errors.New("user Pi models.json exceeds read limit or could not be read")
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	if len(doc.Providers) == 0 {
		return nil, nil
	}
	out := make(map[string]piProviderEntry, len(doc.Providers))
	for id, entry := range doc.Providers {
		if !isPreservableUserPiProvider(id) || len(entry.Models) == 0 {
			continue
		}
		out[id] = entry
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// logPiCatalogWritten records provider-level add/remove/keep diffs whenever
// managed pi-home/.pi/agent/models.json is written (Issue #497 observability).
// Strictly logs provider IDs and integer counts — never API keys or URLs.
func logPiCatalogWritten(source string, before, after map[string]piProviderEntry) {
	var added, removed, kept []string
	for id := range after {
		if _, existed := before[id]; existed {
			kept = append(kept, id)
		} else {
			added = append(added, id)
		}
	}
	for id := range before {
		if _, exists := after[id]; !exists {
			removed = append(removed, id)
		}
	}
	slices.Sort(added)
	slices.Sort(removed)
	slices.Sort(kept)
	totalModels := 0
	for _, entry := range after {
		totalModels += len(entry.Models)
	}
	slog.Info(
		"local_models.catalog_written",
		"source", source,
		"provider_count", len(after),
		"model_count", totalModels,
		"added_providers", added,
		"removed_providers", removed,
		"kept_providers", kept,
	)
}

func readManagedPiSettings(piDir string) piSettingsFile {
	if piDir == "" {
		return piSettingsFile{}
	}
	raw, err := readBounded(filepath.Join(piDir, "settings.json"), 256*1024)
	if err != nil {
		return piSettingsFile{}
	}
	var doc piSettingsFile
	if json.Unmarshal(raw, &doc) != nil {
		return piSettingsFile{}
	}
	return doc
}

// writeManagedPiSettings updates only default model selection fields in
// settings.json so unrelated settings (such as dynamic compaction
// modelOverrides) are preserved across profile syncs.
func writeManagedPiSettings(piDir string, next piSettingsFile) error {
	settingsPath := filepath.Join(piDir, "settings.json")
	unlock, err := acquirePiFileLock(settingsPath)
	if err != nil {
		return err
	}
	defer unlock()
	doc := make(map[string]any)
	if raw, err := readBounded(settingsPath, 256*1024); err == nil {
		var existing map[string]any
		if decodeJSONUseNumber(raw, &existing) == nil && existing != nil {
			doc = existing
		}
	}
	if next.DefaultProvider != "" {
		doc["defaultProvider"] = next.DefaultProvider
	} else {
		delete(doc, "defaultProvider")
	}
	if next.DefaultModel != "" {
		doc["defaultModel"] = next.DefaultModel
	} else {
		delete(doc, "defaultModel")
	}
	if next.DefaultThinkingLevel != "" {
		doc["defaultThinkingLevel"] = next.DefaultThinkingLevel
	} else {
		delete(doc, "defaultThinkingLevel")
	}
	if next.ModelThinkingLevels != nil {
		merged := make(map[string]string, len(next.ModelThinkingLevels))
		if rawLevels, ok := doc["modelThinkingLevels"].(map[string]any); ok {
			for key, rawVal := range rawLevels {
				if strings.HasPrefix(key, localPiProviderPrefix) {
					continue
				}
				if strVal, ok := rawVal.(string); ok && strings.TrimSpace(strVal) != "" {
					merged[key] = strVal
				}
			}
		}
		for key, level := range next.ModelThinkingLevels {
			if strings.TrimSpace(level) != "" {
				merged[key] = level
			}
		}
		if len(merged) > 0 {
			doc["modelThinkingLevels"] = merged
		} else {
			delete(doc, "modelThinkingLevels")
		}
	}
	return writePrivateJSON(settingsPath, doc)
}

// clearManagedPiDefaultIfProvider acquires the settings.json file lock once,
// rereads the latest settings document, and removes ONLY defaultProvider and
// defaultModel when defaultProvider still matches provider — preserving
// defaultThinkingLevel, unrelated defaults, and all custom fields against
// concurrent writers.
func clearManagedPiDefaultIfProvider(piDir, provider string) error {
	if strings.TrimSpace(piDir) == "" || strings.TrimSpace(provider) == "" {
		return nil
	}
	settingsPath := filepath.Join(piDir, "settings.json")
	unlock, err := acquirePiFileLock(settingsPath)
	if err != nil {
		return err
	}
	defer unlock()
	raw, err := readBounded(settingsPath, 256*1024)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	var doc map[string]any
	if decodeJSONUseNumber(raw, &doc) != nil || doc == nil {
		return nil
	}
	curProvider, _ := doc["defaultProvider"].(string)
	if strings.TrimSpace(curProvider) != provider {
		return nil
	}
	delete(doc, "defaultProvider")
	delete(doc, "defaultModel")
	return writePrivateJSON(settingsPath, doc)
}

func providerHasModel(providers map[string]piProviderEntry, providerID, modelID string) bool {
	if providerID == "" || modelID == "" {
		return false
	}
	entry, ok := providers[providerID]
	if !ok {
		return false
	}
	return slices.ContainsFunc(entry.Models, func(model piModelEntry) bool { return model.ID == modelID })
}

// byokDefaultThinkingLevel picks the lowest level enabled by the Pi profile.
func byokDefaultThinkingLevel(model piModelEntry) string {
	if off, present := model.ThinkingLevelMap["off"]; !present || off != nil {
		return "off"
	}
	for _, level := range byokLevels {
		if model.ThinkingLevelMap[level] != nil {
			return level
		}
	}
	return "off"
}

func (caps PiCapabilities) profileEntry(id, name string, existing *piModelEntry) piModelEntry {
	input := []string{"text"}
	if caps.Vision {
		input = append(input, "image")
	}
	return piModelEntry{
		ID: id, Name: name, Input: input, Reasoning: caps.Reasoning, ContextWindow: caps.ContextWindow,
		MaxTokens: caps.tokens.resolve(caps.ContextWindow, existing), ThinkingLevelMap: caps.Adapter.Levels, Compat: caps.Adapter.Compat,
	}
}

func buildByokProviderEntry(creds ByokCredentials, piBaseURL, piAPI string, existing *piModelEntry) piProviderEntry {
	key := creds.APIKey
	if key == "" {
		key = defaultDirectAPIKey
	}
	caps := creds.piCapabilities(piBaseURL, piAPI)
	return piProviderEntry{
		BaseURL: piBaseURL,
		API:     piAPI,
		APIKey:  escapePiConfigLiteral(key),
		Models:  []piModelEntry{caps.profileEntry(creds.ModelID, creds.ModelID, existing)},
	}
}

// WriteByokPiProfile updates the BYOK provider inside the unified managed Pi
// profile (<stateDir>/pi-home/.pi/agent/models.json) while preserving all
// currently loaded local model providers, and sets the BYOK model as Pi's
// default in settings.json.
func WriteByokPiProfile(stateDir string, creds ByokCredentials, piBaseURL, piAPI string) (piDir, runtimeModel string, err error) {
	return writeByokPiProfile(stateDir, creds, piBaseURL, piAPI, true)
}

// SyncByokProviderOnly updates the BYOK provider inside the unified managed Pi
// profile while preserving loaded local model providers and any valid existing
// default in settings.json.
func SyncByokProviderOnly(stateDir string, creds ByokCredentials, piBaseURL, piAPI string) (piDir, runtimeModel string, err error) {
	return writeByokPiProfile(stateDir, creds, piBaseURL, piAPI, false)
}

func writeByokPiProfile(stateDir string, creds ByokCredentials, piBaseURL, piAPI string, setDefault bool) (piDir, runtimeModel string, err error) {
	if creds.ModelID == "" || len(creds.selector()) > maxRuntimeModelSelectorBytes {
		return "", "", &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Model ID exceeds the supported length."}
	}
	piDir = ManagedPiDir(stateDir)
	if piDir == "" {
		return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Model source state directory is not configured."}
	}
	piProfileMu.Lock()
	defer piProfileMu.Unlock()

	if err := privatefs.EnsureDir(piDir); err != nil {
		return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not prepare the managed Pi profile directory."}
	}
	modelsPath := filepath.Join(piDir, "models.json")
	unlockModels, err := acquirePiFileLock(modelsPath)
	if err != nil {
		return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not lock the managed Pi models configuration."}
	}
	defer unlockModels()
	doc, err := readStrictPiModelsDoc(modelsPath)
	if err != nil {
		return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not read the managed Pi models configuration."}
	}
	existingProviders := maps.Clone(doc.typedProviders)
	for id, rawEntry := range doc.rawProviders {
		if _, already := existingProviders[id]; already {
			continue
		}
		if id == ExternalGatewayProviderMagpie {
			var entry piProviderEntry
			if json.Unmarshal(rawEntry, &entry) == nil && len(entry.Models) > 0 {
				existingProviders[id] = entry
			}
		}
	}
	providers := make(map[string]piProviderEntry, len(existingProviders)+1)
	for id, entry := range existingProviders {
		if strings.HasPrefix(id, localPiProviderPrefix) {
			mergedRaw, upgradedEntry, upErr := upgradeManagedLocalProviderRaw(doc.rawProviders[id], entry)
			if upErr != nil {
				return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not update the managed Pi models configuration."}
			}
			doc.rawProviders[id] = mergedRaw
			providers[id] = upgradedEntry
		} else if isManagedLocalPiProvider(id) || isLegacyLocalPiProvider(id) {
			delete(doc.rawProviders, id)
		} else if id == ExternalGatewayProviderMagpie {
			providers[id] = entry
		}
	}
	providerID := creds.providerID()
	if creds.selfHosted {
		for id := range doc.rawProviders {
			if hostedProviderID.MatchString(id) && id != providerID {
				delete(doc.rawProviders, id)
			}
		}
	}
	existingByok, hasExistingByok := doc.typedProviders[providerID]
	existingModel := findExistingPiModel(existingByok, creds.ModelID)
	byokEntry := buildByokProviderEntry(creds, piBaseURL, piAPI, existingModel)
	if len(byokEntry.Models) == 1 {
		disabledStreaming := reconcileByokStreamingUsageDisabled(
			piDir, creds, byokEntry.API, byokEntry.BaseURL, existingByok, hasExistingByok, true,
		)
		byokEntry.Models[0].Compat = preserveExplicitDisabledStreamingUsage(disabledStreaming, byokEntry.API, byokEntry.Models[0].Compat)
	}
	mergedByokRaw, err := mergeProviderEntryIntoRaw(doc.rawProviders[providerID], byokEntry)
	if err != nil {
		return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not encode the managed Pi models configuration."}
	}
	doc.rawProviders[providerID] = mergedByokRaw
	providers[providerID] = byokEntry

	if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
		return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not write the managed Pi models configuration."}
	}
	logPiCatalogWritten("byok", existingProviders, providers)
	if setDefault {
		settingsDoc := piSettingsFile{
			DefaultProvider:      providerID,
			DefaultModel:         creds.ModelID,
			DefaultThinkingLevel: byokDefaultThinkingLevel(byokEntry.Models[0]),
		}
		if err := writeManagedPiSettings(piDir, settingsDoc); err != nil {
			return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not write the managed Pi settings."}
		}
	}
	return piDir, creds.selector(), nil
}

func readLocalAPIKey(path string) string {
	trimmedPath := strings.TrimSpace(path)
	if trimmedPath == "" || !filepath.IsAbs(trimmedPath) {
		return defaultDirectAPIKey
	}
	info, err := os.Lstat(trimmedPath)
	if err != nil || !info.Mode().IsRegular() {
		return defaultDirectAPIKey
	}
	raw, err := readBounded(trimmedPath, maxLocalAPIKeyBytes)
	if err != nil {
		return defaultDirectAPIKey
	}
	if key := strings.TrimSpace(string(raw)); key != "" {
		return key
	}
	return defaultDirectAPIKey
}

// SyncLocalPiProfile atomically synchronizes the local model providers inside
// <stateDir>/pi-home/.pi/agent/models.json while preserving any configured BYOK
// provider so local models and BYOK coexist inside Pi. Each local model gets
// its own provider entry so variants sharing a served model name never collide
// and can use independent loopback ports, keys, and protocols.
func SyncLocalPiProfile(stateDir string, specs []DirectPiModelSpec, preferredPiModel string) (piDir, defaultPiModel string, err error) {
	return SyncLocalPiProfileWithUserHome(stateDir, "", specs, preferredPiModel)
}

// SyncLocalPiProfileWithUserHome behaves like SyncLocalPiProfile and additionally
// merges third-party providers read-only from <userHomeDir>/.pi/agent/models.json
// by provider key so loading a local model never collapses a user's existing Pi
// provider catalog (Issue #497).
func SyncLocalPiProfileWithUserHome(stateDir, userHomeDir string, specs []DirectPiModelSpec, preferredPiModel string) (piDir, defaultPiModel string, err error) {
	overlay := ReadOverlay(stateDir)
	if preferredPiModel == "" && overlay.UsesLocalKit() && slices.ContainsFunc(specs, func(s DirectPiModelSpec) bool {
		return s.kit != nil && sameLocalPiModel(s.PiModel, overlay.RuntimeModel)
	}) {
		preferredPiModel = NormalizeLocalPiModel(overlay.RuntimeModel)
	}
	allowByokDefault := overlay != nil && overlay.Mode == "byok"
	return syncLocalPiProfileWithOptions(stateDir, userHomeDir, specs, preferredPiModel, allowByokDefault)
}

type presetAppliedMaxTokensEntry struct {
	Applied        uint64 `json:"applied"`
	PreviousManual uint64 `json:"previous_manual,omitempty"`
}

func isSpecManagedForPresets(spec DirectPiModelSpec) bool {
	norm := NormalizePresetEngine(spec.Engine)
	if spec.Managed != nil {
		return *spec.Managed && !isExternalReadOnlyEngine(norm, *spec.Managed)
	}
	switch norm {
	case "ollama", "lmstudio", "vllm", "omlx_attached", EngineOMLX:
		// External engines are never managed, and oMLX specs must explicitly
		// prove managed ownership (attached external oMLX sets Managed=false).
		return false
	case "llama.cpp", "polystrata", "strata", EngineMLX, "":
		return true
	default:
		return false
	}
}

func readPresetAppliedMaxTokens(piDir string) (map[string]presetAppliedMaxTokensEntry, []byte, bool, error) {
	out := make(map[string]presetAppliedMaxTokensEntry)
	if piDir == "" {
		return out, nil, false, nil
	}
	path := filepath.Join(piDir, presetAppliedMaxTokensFileName)
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return out, nil, false, nil
		}
		return nil, nil, false, fmt.Errorf("stat preset max_tokens tracker %s: %w", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, nil, false, fmt.Errorf("refusing symlink preset max_tokens tracker %s", path)
	}
	if !info.Mode().IsRegular() {
		return nil, nil, false, fmt.Errorf("preset max_tokens tracker %s is not a regular file", path)
	}
	raw, err := readStrictBounded(path, maxPresetAppliedMaxTokensBytes)
	if err != nil {
		return nil, nil, false, fmt.Errorf("read preset max_tokens tracker %s: %w", path, err)
	}
	trimmed := strings.TrimSpace(string(raw))
	if len(trimmed) == 0 {
		return nil, nil, false, fmt.Errorf("preset max_tokens tracker %s is empty or truncated", path)
	}
	if trimmed[0] != '{' {
		return nil, nil, false, fmt.Errorf("preset max_tokens tracker %s must contain a JSON object", path)
	}
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil {
		return nil, nil, false, fmt.Errorf("parse preset max_tokens tracker %s: %w", path, err)
	}
	for k, v := range rawMap {
		if strings.TrimSpace(k) == "" {
			continue
		}
		var legacy uint64
		if json.Unmarshal(v, &legacy) == nil {
			if legacy == 0 {
				return nil, nil, false, fmt.Errorf("invalid zero max_tokens entry for %q in %s", k, path)
			}
			out[k] = presetAppliedMaxTokensEntry{Applied: legacy}
			continue
		}
		var entry presetAppliedMaxTokensEntry
		if err := json.Unmarshal(v, &entry); err != nil || entry.Applied == 0 {
			return nil, nil, false, fmt.Errorf("invalid preset max_tokens tracker entry for %q in %s", k, path)
		}
		out[k] = entry
	}
	return out, raw, true, nil
}

func writePresetAppliedMaxTokens(piDir string, applied map[string]presetAppliedMaxTokensEntry) error {
	if piDir == "" {
		return nil
	}
	path := filepath.Join(piDir, presetAppliedMaxTokensFileName)
	if len(applied) == 0 {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove preset max_tokens tracker %s: %w", path, err)
		}
		return nil
	}
	encoded, err := json.MarshalIndent(applied, "", "  ")
	if err != nil {
		return fmt.Errorf("encode preset max_tokens tracker: %w", err)
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxPresetAppliedMaxTokensBytes {
		return fmt.Errorf("preset max_tokens tracker %s exceeds maximum size (%d bytes)", path, maxPresetAppliedMaxTokensBytes)
	}
	if err := writePrivateRawBytes(path, encoded); err != nil {
		return fmt.Errorf("write preset max_tokens tracker %s: %w", path, err)
	}
	return nil
}

func syncLocalPiProfileWithActivePresets(stateDir, userHomeDir string, specs []DirectPiModelSpec, preferredPiModel string, activePresets map[string]*ModelPreset) (piDir, defaultPiModel string, err error) {
	overlay := ReadOverlay(stateDir)
	if preferredPiModel == "" && overlay.UsesLocalKit() && slices.ContainsFunc(specs, func(s DirectPiModelSpec) bool {
		return s.kit != nil && sameLocalPiModel(s.PiModel, overlay.RuntimeModel)
	}) {
		preferredPiModel = NormalizeLocalPiModel(overlay.RuntimeModel)
	}
	allowByokDefault := overlay != nil && overlay.Mode == "byok"
	return syncLocalPiProfileInternalWithPresets(stateDir, userHomeDir, specs, preferredPiModel, allowByokDefault, true, activePresets)
}

func syncLocalPiProfileWithMode(stateDir string, specs []DirectPiModelSpec, preferredPiModel string, allowByokDefault bool) (piDir, defaultPiModel string, err error) {
	return syncLocalPiProfileWithOptions(stateDir, "", specs, preferredPiModel, allowByokDefault)
}

func syncLocalPiProfileWithOptions(stateDir, userHomeDir string, specs []DirectPiModelSpec, preferredPiModel string, allowByokDefault bool) (piDir, defaultPiModel string, err error) {
	return syncLocalPiProfileInternalWithPresets(stateDir, userHomeDir, specs, preferredPiModel, allowByokDefault, true, nil)
}

func upsertLocalPiModelSpecs(stateDir string, specs []DirectPiModelSpec, preferredPiModel string) (piDir, defaultPiModel string, err error) {
	return upsertLocalPiModelSpecsWithActivePresets(stateDir, "", specs, preferredPiModel, nil)
}

func upsertLocalPiModelSpecsWithActivePresets(stateDir, userHomeDir string, specs []DirectPiModelSpec, preferredPiModel string, activePresets map[string]*ModelPreset) (piDir, defaultPiModel string, err error) {
	overlay := ReadOverlay(stateDir)
	allowByokDefault := overlay != nil && overlay.Mode == "byok"
	return syncLocalPiProfileInternalWithPresets(stateDir, userHomeDir, specs, preferredPiModel, allowByokDefault, false, activePresets)
}

func syncLocalPiProfileInternalWithPresets(stateDir, userHomeDir string, specs []DirectPiModelSpec, preferredPiModel string, allowByokDefault bool, replaceAllLocalProviders bool, activePresets map[string]*ModelPreset) (piDir, defaultPiModel string, err error) {
	piDir = ManagedPiDir(stateDir)
	if piDir == "" {
		return "", "", nil
	}
	piProfileMu.Lock()
	defer piProfileMu.Unlock()

	if err := privatefs.EnsureDir(piDir); err != nil {
		return "", "", err
	}
	modelsPath := filepath.Join(piDir, "models.json")
	unlockModels, err := acquirePiFileLock(modelsPath)
	if err != nil {
		return "", "", err
	}
	defer unlockModels()

	sortedSpecs := make([]DirectPiModelSpec, 0, len(specs))
	for _, spec := range specs {
		if spec.Provider == "" || spec.Model == "" {
			continue
		}
		if _, ok := parseLoopbackHTTPURL(spec.BaseURL, true); !ok && spec.kit == nil {
			continue
		}
		if spec.PiModel == "" {
			spec.PiModel = spec.Provider + "/" + spec.Model
		}
		sortedSpecs = append(sortedSpecs, spec)
	}
	sort.Slice(sortedSpecs, func(i, j int) bool { return sortedSpecs[i].PiModel < sortedSpecs[j].PiModel })

	doc, err := readStrictPiModelsDoc(modelsPath)
	if err != nil {
		return "", "", err
	}
	pruneOversizedManagedByokFromDoc(doc)
	existingProviders := maps.Clone(doc.typedProviders)
	for id, rawEntry := range doc.rawProviders {
		if _, already := existingProviders[id]; already {
			continue
		}
		if id == ExternalGatewayProviderMagpie {
			var entry piProviderEntry
			if json.Unmarshal(rawEntry, &entry) == nil && len(entry.Models) > 0 {
				existingProviders[id] = entry
			}
		}
	}
	providers := make(map[string]piProviderEntry, len(sortedSpecs)+len(existingProviders)+1)
	// Preserve existing Linger-managed external gateway and self-hosted providers by key.
	for id, entry := range existingProviders {
		if (id == ExternalGatewayProviderMagpie && len(entry.Models) > 0) || (isHostedPiProvider(id) && len(entry.Models) > 0) {
			providers[id] = entry
		}
	}
	_ = userHomeDir
	if existingByok, ok := existingProviders[byokPiProviderID]; ok && len(existingByok.Models) > 0 {
		// Preserve existing valid BYOK provider raw JSON during local model sync.
		providers[byokPiProviderID] = existingByok
	} else if creds, credErr := LoadByokCredentials(stateDir); credErr == nil && creds != nil &&
		creds.ModelID != "" && len(creds.selector()) <= maxRuntimeModelSelectorBytes {
		if directBase, directAPI, direct := DirectPiByokTarget(*creds); direct {
			byokEntry := buildByokProviderEntry(*creds, directBase, directAPI, nil)
			if len(byokEntry.Models) == 1 {
				disabledStreaming := reconcileByokStreamingUsageDisabled(
					piDir, *creds, byokEntry.API, byokEntry.BaseURL, piProviderEntry{}, false, true,
				)
				byokEntry.Models[0].Compat = preserveExplicitDisabledStreamingUsage(
					disabledStreaming, byokEntry.API, byokEntry.Models[0].Compat,
				)
			}
			mergedByok, encErr := mergeProviderEntryIntoRaw(doc.rawProviders[byokPiProviderID], byokEntry)
			if encErr != nil {
				return "", "", encErr
			}
			doc.rawProviders[byokPiProviderID] = mergedByok
			providers[byokPiProviderID] = byokEntry
		}
	}

	prevRawProviders := maps.Clone(doc.rawProviders)
	if replaceAllLocalProviders {
		for id := range doc.rawProviders {
			if IsRemoteKitModel(id) {
				providers[id] = existingProviders[id]
			} else if isManagedLocalPiProvider(id) || isLegacyLocalPiProvider(id) {
				delete(doc.rawProviders, id)
			}
		}
	} else {
		for id, entry := range existingProviders {
			if strings.HasPrefix(id, localPiProviderPrefix) {
				mergedRaw, upgradedEntry, upErr := upgradeManagedLocalProviderRaw(doc.rawProviders[id], entry)
				if upErr != nil {
					return "", "", upErr
				}
				doc.rawProviders[id] = mergedRaw
				providers[id] = upgradedEntry
			}
		}
	}

	savedPresets, presetReadErr := loadModelPresetsMapStrict(stateDir)
	if presetReadErr != nil {
		return "", "", fmt.Errorf("read local model presets: %w", presetReadErr)
	}
	appliedMaxTokens, prevTrackerRaw, hadPrevTracker, trackerReadErr := readPresetAppliedMaxTokens(piDir)
	if trackerReadErr != nil {
		return "", "", trackerReadErr
	}
	appliedMaxTokensDirty := false
	var selected *DirectPiModelSpec
	for i := range sortedSpecs {
		spec := sortedSpecs[i]
		api := strings.TrimSpace(spec.API)
		if api == "" {
			api = "openai-completions"
		}
		nativeContext := spec.NativeContextTokens
		if nativeContext == 0 {
			nativeContext = spec.ContextTokens
		}
		caps := spec.PiCapabilities()
		contextWindow := caps.ContextWindow
		specManaged := isSpecManagedForPresets(spec)
		specCaps := ApplyModelVisionCapability(
			ResolveModelPresetCapabilities(spec.Engine, specManaged, 0, nativeContext, spec.ModelID),
			spec.Vision,
		)
		var (
			preset    ModelPreset
			hasPreset bool
		)
		if !specCaps.ReadOnly {
			if frozen, tracked := lookupPresetForSpec(activePresets, spec); tracked {
				if frozen != nil {
					preset = *frozen
					hasPreset = true
				}
			} else if diskPreset, found := lookupPresetForSpec(savedPresets, spec); found {
				preset = diskPreset
				hasPreset = true
			}
		}
		if hasPreset {
			clampedPreset, _, clampErr := ClampAndValidateModelPreset(preset, specCaps)
			if clampErr != nil {
				return "", "", fmt.Errorf("validate local model preset for %s: %w", spec.Model, clampErr)
			}
			preset = clampedPreset
		}
		if hasPreset && preset.ContextLength != nil && *preset.ContextLength >= ModelPresetMinContextTokens {
			contextWindow = min(*preset.ContextLength, ModelPresetMaxContextTokens)
		}
		caps.ContextWindow = contextWindow
		existing := findExistingPiModel(existingProviders[spec.Provider], spec.Model)
		displayName := strings.TrimSpace(spec.Name)
		if displayName == "" {
			displayName = spec.Model
		}
		entry := spec.piEndpoint()
		if preferredPiModel == "" && IsRemoteKitModel(spec.PiModel) {
			// A concurrent connection change owns its credentials. A background
			// refresh can only replace the same authenticated provider.
			current, err := readRemoteConnection(stateDir, spec.PiModel)
			if err != nil || current.Token != entry.APIKey || current.Origin+"/v1" != entry.BaseURL {
				return "", "", errors.New("remote Kit connection changed")
			}
		}
		appliedKey := spec.Provider + "/" + spec.Model
		existingModel := existing
		var maxTokens uint64
		if hasPreset && preset.MaxTokens != nil && *preset.MaxTokens >= ModelPresetMinMaxTokens {
			maxTokens = ClampPresetMaxTokensToContext(*preset.MaxTokens, contextWindow)
			prevEntry, wasTracked := appliedMaxTokens[appliedKey]
			var prevManual uint64
			if wasTracked {
				if existingModel == nil || existingModel.MaxTokens == prevEntry.Applied {
					// Preserve the original pre-preset manual maxTokens while
					// re-syncing an active preset or after a temporary unload
					// where models.json no longer contains the provider entry.
					prevManual = prevEntry.PreviousManual
				} else if isManualPiMaxTokensForSpec(spec, existingModel) {
					prevManual = existingModel.MaxTokens
				}
			} else if isManualPiMaxTokensForSpec(spec, existingModel) {
				prevManual = existingModel.MaxTokens
			}
			nextEntry := presetAppliedMaxTokensEntry{
				Applied:        maxTokens,
				PreviousManual: prevManual,
			}
			if !wasTracked || prevEntry != nextEntry {
				appliedMaxTokens[appliedKey] = nextEntry
				appliedMaxTokensDirty = true
			}
		} else {
			if prevEntry, tracked := appliedMaxTokens[appliedKey]; tracked {
				if existingModel == nil || existingModel.MaxTokens == prevEntry.Applied {
					// Either the model was temporarily unloaded (no evidence of
					// a newer post-preset manual edit) or models.json still
					// holds the preset value we wrote: restore any saved
					// pre-preset manual override or recompute clean defaults.
					if prevEntry.PreviousManual > 0 {
						maxTokens = clampManualPiMaxTokens(contextWindow, prevEntry.PreviousManual)
					} else {
						maxTokens = resolveManagedPiMaxTokensForSpec(spec, contextWindow, nil)
					}
				} else {
					// User edited models.json after the preset took effect:
					// preserve their newer manual override.
					maxTokens = resolveManagedPiMaxTokensForSpec(spec, contextWindow, existingModel)
				}
				delete(appliedMaxTokens, appliedKey)
				appliedMaxTokensDirty = true
			} else {
				maxTokens = resolveManagedPiMaxTokensForSpec(spec, contextWindow, existingModel)
			}
		}
		modelEntry := caps.profileEntry(spec.Model, displayName, existingModel)
		modelEntry.MaxTokens = maxTokens
		entry.API = api
		entry.Models = []piModelEntry{modelEntry}
		previous := prevRawProviders[spec.Provider]
		if spec.kit != nil {
			// Never inherit an engine's headers or overrides into a Kit credential scope.
			previous = nil
		}
		mergedRaw, encErr := mergeProviderEntryIntoRaw(previous, entry)
		if encErr != nil {
			return "", "", encErr
		}
		doc.rawProviders[spec.Provider] = mergedRaw
		providers[spec.Provider] = entry
		if selected == nil || (preferredPiModel != "" && spec.PiModel == preferredPiModel) {
			copied := spec
			selected = &copied
		}
	}

	if appliedMaxTokensDirty {
		if err := writePresetAppliedMaxTokens(piDir, appliedMaxTokens); err != nil {
			return "", "", err
		}
	}
	if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
		if appliedMaxTokensDirty {
			trackerPath := filepath.Join(piDir, presetAppliedMaxTokensFileName)
			var rbErr error
			if hadPrevTracker {
				rbErr = writePrivateRawBytes(trackerPath, prevTrackerRaw)
			} else if rmErr := os.Remove(trackerPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
				rbErr = rmErr
			}
			if rbErr != nil {
				return "", "", fmt.Errorf("%w (rollback preset max_tokens tracker failed: %w)", err, rbErr)
			}
		}
		return "", "", err
	}
	logPiCatalogWritten("local", existingProviders, providers)

	existingSettings := readManagedPiSettings(piDir)
	localLevels := make(map[string]string, len(sortedSpecs)+len(existingSettings.ModelThinkingLevels))
	for key, lvl := range existingSettings.ModelThinkingLevels {
		if !replaceAllLocalProviders || IsRemoteKitModel(key) {
			if prefix, modelID, ok := strings.Cut(key, "/"); ok && providerHasModel(providers, prefix, modelID) {
				localLevels[key] = lvl
			}
		}
	}
	specByKey := make(map[string]DirectPiModelSpec, len(sortedSpecs))
	for _, spec := range sortedSpecs {
		key := spec.Provider + "/" + spec.Model
		specByKey[key] = spec
		if level := piDefaultThinkingLevel(spec.Efforts, spec.DefaultEffort); level != "" {
			localLevels[key] = level
		} else {
			delete(localLevels, key)
		}
	}
	// Background library refreshes must not silently reset a private
	// selection to the public BYOK provider, even after a downgrade.
	if allowByokDefault && preferredPiModel == "" {
		if active := ReadOverlay(stateDir); active != nil && active.HostedEndpoint {
			id, model, _ := strings.Cut(active.RuntimeModel, "/")
			if !providerHasModel(providers, id, model) {
				return piDir, "", nil
			}
			existingSettings.DefaultProvider, existingSettings.DefaultModel = id, model
		}
	}
	keepExistingDefault := preferredPiModel == "" &&
		providerHasModel(providers, existingSettings.DefaultProvider, existingSettings.DefaultModel) &&
		(allowByokDefault || (existingSettings.DefaultProvider != byokPiProviderID && !isHostedPiProvider(existingSettings.DefaultProvider)))
	var settingsDoc piSettingsFile
	switch {
	case preferredPiModel != "" && selected != nil && selected.PiModel == preferredPiModel:
		defaultPiModel = selected.PiModel
		settingsDoc = piSettingsFile{
			DefaultProvider:      selected.Provider,
			DefaultModel:         selected.Model,
			DefaultThinkingLevel: piDefaultThinkingLevel(selected.Efforts, selected.DefaultEffort),
			ModelThinkingLevels:  localLevels,
		}
	case keepExistingDefault:
		settingsDoc = existingSettings
		settingsDoc.ModelThinkingLevels = localLevels
		defaultPiModel = existingSettings.DefaultProvider + "/" + existingSettings.DefaultModel
		if keptSpec, ok := specByKey[defaultPiModel]; ok {
			existingLevel := strings.ToLower(strings.TrimSpace(existingSettings.DefaultThinkingLevel))
			if existingLevel == "" || !specAllowsThinkingLevel(keptSpec.Efforts, existingLevel) {
				settingsDoc.DefaultThinkingLevel = piDefaultThinkingLevel(keptSpec.Efforts, keptSpec.DefaultEffort)
			} else {
				settingsDoc.DefaultThinkingLevel = existingLevel
			}
		} else if isManagedByokPiProvider(existingSettings.DefaultProvider) && strings.TrimSpace(settingsDoc.DefaultThinkingLevel) == "" && len(providers[existingSettings.DefaultProvider].Models) > 0 {
			settingsDoc.DefaultThinkingLevel = byokDefaultThinkingLevel(providers[existingSettings.DefaultProvider].Models[0])
		}
	case selected != nil:
		defaultPiModel = selected.PiModel
		settingsDoc = piSettingsFile{
			DefaultProvider:      selected.Provider,
			DefaultModel:         selected.Model,
			DefaultThinkingLevel: piDefaultThinkingLevel(selected.Efforts, selected.DefaultEffort),
			ModelThinkingLevels:  localLevels,
		}
	case allowByokDefault && len(providers[byokPiProviderID].Models) > 0:
		byokModel := providers[byokPiProviderID].Models[0]
		settingsDoc = piSettingsFile{
			DefaultProvider:      byokPiProviderID,
			DefaultModel:         byokModel.ID,
			DefaultThinkingLevel: byokDefaultThinkingLevel(byokModel),
			ModelThinkingLevels:  localLevels,
		}
	default:
		if existingSettings.DefaultProvider != "" &&
			!strings.HasPrefix(existingSettings.DefaultProvider, localPiProviderPrefix) &&
			!isManagedByokPiProvider(existingSettings.DefaultProvider) {
			return piDir, defaultPiModel, nil
		}
		settingsDoc = piSettingsFile{ModelThinkingLevels: localLevels}
	}
	if err := writeManagedPiSettings(piDir, settingsDoc); err != nil {
		return "", "", err
	}
	return piDir, defaultPiModel, nil
}

// specAllowsThinkingLevel reports whether level is a valid Pi settings.json
// thinking-level token permitted by efforts. Pi represents product effort
// "none" as "off" in settings.json, so "none" is never a valid settings token
// and "off" is allowed only when efforts explicitly declares "none" (or "off").
func specAllowsThinkingLevel(efforts []string, level string) bool {
	if len(efforts) == 0 {
		return false
	}
	normalized := strings.ToLower(strings.TrimSpace(level))
	if normalized == "" || normalized == "none" {
		return false
	}
	for _, raw := range efforts {
		effort := strings.ToLower(strings.TrimSpace(raw))
		if normalized == "off" && (effort == "none" || effort == "off") {
			return true
		}
		if effort == normalized {
			return true
		}
	}
	return false
}

// RemoveProxyByokPiProvider removes loopback-proxy-backed managed BYOK and
// self-hosted entries from pi-home/.pi/agent/models.json once the in-process
// proxies have stopped so Pi is never directed at a closed loopback port.
// Direct upstream entries are left intact.
func RemoveProxyByokPiProvider(stateDir string) error {
	return removePiProviders(stateDir, func(id string, entry piProviderEntry) bool {
		if !isManagedByokPiProvider(id) {
			return false
		}
		hosted := isHostedPiProvider(id)
		if creds, credErr := loadEndpointCredentials(stateDir, hosted); credErr == nil && creds != nil && creds.providerID() == id {
			if directBase, _, direct := DirectPiByokTarget(*creds); direct && entry.BaseURL == directBase {
				return false
			}
		}
		_, loopback := parseLoopbackHTTPURL(entry.BaseURL, true)
		return loopback
	})
}

func removePiProviders(stateDir string, remove func(string, piProviderEntry) bool) error {
	piDir := ManagedPiDir(stateDir)
	if piDir == "" {
		return nil
	}
	piProfileMu.Lock()
	defer piProfileMu.Unlock()
	modelsPath := filepath.Join(piDir, "models.json")
	if _, err := os.Stat(modelsPath); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	unlockModels, err := acquirePiFileLock(modelsPath)
	if err != nil {
		return err
	}
	defer unlockModels()
	doc, err := readStrictPiModelsDoc(modelsPath)
	if err != nil {
		return err
	}
	existingSettings := readManagedPiSettings(piDir)
	beforeProviders := maps.Clone(doc.typedProviders)
	changed, clearDefault := false, false
	var removedByokEntry *piProviderEntry
	for id := range doc.rawProviders {
		entry := doc.typedProviders[id]
		if remove(id, entry) {
			if id == byokPiProviderID {
				copied := entry
				removedByokEntry = &copied
			}
			delete(doc.rawProviders, id)
			changed = true
			clearDefault = clearDefault || existingSettings.DefaultProvider == id
		}
	}
	if !changed {
		return nil
	}
	if removedByokEntry != nil {
		if creds, credErr := LoadByokCredentials(stateDir); credErr == nil && creds != nil {
			_, piAPI, _ := DirectPiByokTarget(*creds)
			if piAPI == "" {
				piAPI = removedByokEntry.API
			}
			_ = reconcileByokStreamingUsageDisabled(piDir, *creds, piAPI, removedByokEntry.BaseURL, *removedByokEntry, true, true)
		}
	}
	if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
		return err
	}
	afterProviders := make(map[string]piProviderEntry, len(doc.rawProviders))
	for id := range doc.rawProviders {
		if entry, ok := doc.typedProviders[id]; ok {
			afterProviders[id] = entry
		}
	}
	if removedByokEntry != nil {
		logPiCatalogWritten("byok_proxy_removed", beforeProviders, afterProviders)
	}
	if clearDefault {
		if err := writeManagedPiSettings(piDir, piSettingsFile{}); err != nil {
			return err
		}
	}
	return nil
}

// IsManagedPiDir reports whether candidate lies inside a Daemon-managed Pi
// profile directory (pi-home, byok-home, or gateway-home).
func IsManagedPiDir(stateDir, candidate string) bool {
	return isManagedProfilePath(stateDir, candidate, managedProfileHomes...)
}

// ManagedPiCatalogModels returns non-secret model catalog entries for active
// Daemon-managed providers currently materialized in pi-home/.pi/agent/models.json
// (loaded localmodels-lib-* models, active localmodels-byok and saved
// localmodels-byok-<hash> entries, and extgw-magpie external gateway entries).
func ManagedPiCatalogModels(stateDir string, overlay *OverlayState) []provider.RuntimeModel {
	piDir := ManagedPiDir(stateDir)
	if piDir == "" {
		return nil
	}
	return readNonSecretPiModelsCatalog(piDir, true, func(providerID, baseURL string) bool {
		if strings.HasPrefix(providerID, localPiProviderPrefix) {
			return true
		}
		if providerID == byokPiProviderID || hostedProviderID.MatchString(providerID) {
			return isActiveByokProvider(stateDir, providerID, baseURL, overlay)
		}
		if providerID == ExternalGatewayProviderMagpie {
			return true
		}
		return false
	})
}

// ManagedPiHasModel reports whether pi-home/.pi/agent/models.json currently
// declares qualifiedModel (provider/model).
func ManagedPiHasModel(stateDir, qualifiedModel string) bool {
	if stateDir == "" {
		return false
	}
	providerID, modelID, ok := strings.Cut(strings.TrimSpace(qualifiedModel), "/")
	if !ok || providerID == "" || modelID == "" {
		return false
	}
	return providerHasModel(readManagedPiModels(ManagedPiDir(stateDir)), providerID, modelID)
}

func baseURLMatchesGatewayURL(baseURL, gatewayURL string) bool {
	if baseURL == "" || gatewayURL == "" {
		return false
	}
	baseParsed, err1 := url.Parse(baseURL)
	gwParsed, err2 := url.Parse(gatewayURL)
	if err1 != nil || err2 != nil || baseParsed.Host == "" || gwParsed.Host == "" {
		return false
	}
	return strings.EqualFold(baseParsed.Scheme, gwParsed.Scheme) && strings.EqualFold(baseParsed.Host, gwParsed.Host)
}

func isActiveByokProvider(stateDir, providerID, baseURL string, overlay *OverlayState) bool {
	hosted := isHostedPiProvider(providerID)
	if creds, err := loadEndpointCredentials(stateDir, hosted); err == nil && creds != nil {
		if hosted && creds.providerID() != providerID {
			return false
		}
		if directBase, _, direct := DirectPiByokTarget(*creds); direct && baseURL == directBase {
			return true
		}
		if isLiveByokProxyBaseURL(providerID, baseURL) {
			return true
		}
		if overlay != nil && overlay.GatewayURL != "" && baseURLMatchesGatewayURL(baseURL, overlay.GatewayURL) {
			return true
		}
		return false
	}
	if hosted {
		return false
	}
	if _, loopback := parseLoopbackHTTPURL(baseURL, true); loopback {
		if isLiveByokProxyBaseURL(providerID, baseURL) {
			return true
		}
		if overlay == nil || overlay.GatewayURL == "" || !baseURLMatchesGatewayURL(baseURL, overlay.GatewayURL) {
			return false
		}
	}
	return true
}

// piCatalogModelsFile decodes only non-secret model discovery fields from a Pi
// models.json file; apiKey and headers are intentionally omitted.
type piCatalogModelsFile struct {
	Providers map[string]struct {
		BaseURL string `json:"baseUrl"`
		Models  []struct {
			ID               string             `json:"id"`
			Name             string             `json:"name"`
			Reasoning        bool               `json:"reasoning"`
			ThinkingLevelMap map[string]*string `json:"thinkingLevelMap"`
			ContextWindow    uint64             `json:"contextWindow"`
		} `json:"models"`
	} `json:"providers"`
}

func readNonSecretPiModelsCatalog(piDir string, managedOnly bool, allowProvider func(providerID, baseURL string) bool) []provider.RuntimeModel {
	if piDir == "" {
		return nil
	}
	modelsPath := filepath.Join(piDir, "models.json")
	info, err := os.Stat(modelsPath)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	raw, err := readBounded(modelsPath, maxManagedPiModelsBytes)
	if err != nil {
		return nil
	}
	var doc piCatalogModelsFile
	if json.Unmarshal(raw, &doc) != nil || len(doc.Providers) == 0 {
		return nil
	}
	var settings piSettingsFile
	if managedOnly {
		settings = readManagedPiSettings(piDir)
	}
	providerIDs := make([]string, 0, len(doc.Providers))
	for id := range doc.Providers {
		providerIDs = append(providerIDs, id)
	}
	slices.Sort(providerIDs)

	var out []provider.RuntimeModel
	seen := make(map[string]bool)
	named := make(map[string]int)
	hasNameLabel := make([]bool, 0)
	for _, rawProviderID := range providerIDs {
		providerID := strings.TrimSpace(rawProviderID)
		if providerID == "" {
			continue
		}
		isManaged := !isPreservableUserPiProvider(providerID)
		if managedOnly != isManaged {
			continue
		}
		entry := doc.Providers[rawProviderID]
		if allowProvider != nil && !allowProvider(providerID, entry.BaseURL) {
			continue
		}
		for _, model := range entry.Models {
			modelID := strings.TrimSpace(model.ID)
			if modelID == "" {
				continue
			}
			qualifiedID := providerID + "/" + modelID
			if seen[qualifiedID] || len([]rune(qualifiedID)) > provider.MaxRuntimeModelTextRunes {
				continue
			}
			if (providerID == byokPiProviderID || isHostedPiProvider(providerID) || providerID == ExternalGatewayProviderMagpie) &&
				(len(qualifiedID) > maxRuntimeModelSelectorBytes || len(providerID)+1+len(model.ID) > maxRuntimeModelSelectorBytes) {
				continue
			}
			label := qualifiedID
			nameLabel := false
			if name := strings.TrimSpace(model.Name); name != "" && name != modelID && name != qualifiedID {
				label = name
				nameLabel = true
			}
			preferredThinking := ""
			if managedOnly {
				if level := strings.TrimSpace(settings.ModelThinkingLevels[qualifiedID]); level != "" {
					preferredThinking = level
				} else if settings.DefaultProvider == providerID && settings.DefaultModel == modelID {
					preferredThinking = strings.TrimSpace(settings.DefaultThinkingLevel)
				}
			}
			allowed, defaultEffort := runtimeEffortsFromThinkingLevelMap(model.Reasoning, model.ThinkingLevelMap, preferredThinking)
			candidate := provider.RuntimeModel{
				ID:                     qualifiedID,
				Label:                  provider.ClipRuntimeModelLabel(label),
				AllowedReasoningEffort: allowed,
				DefaultReasoningEffort: defaultEffort,
				ContextWindow:          clampContextWindowTokens(model.ContextWindow),
				Link:                   "api",
			}
			if !provider.ValidRuntimeModel(candidate) {
				continue
			}
			seen[qualifiedID] = true
			out = append(out, candidate)
			hasNameLabel = append(hasNameLabel, nameLabel)
			if nameLabel {
				named[candidate.Label]++
			}
		}
	}
	for i := range out {
		if hasNameLabel[i] && named[out[i].Label] > 1 {
			out[i].Label = provider.ClipRuntimeModelLabel(out[i].Label + " (" + out[i].ID + ")")
		}
	}
	return out
}

var piCatalogThinkingOrder = []struct {
	key      string
	value    string
	optional bool
}{
	{"off", "none", false},
	{"minimal", "minimal", false},
	{"low", "low", false},
	{"medium", "medium", false},
	{"high", "high", false},
	{"xhigh", "xhigh", true},
	{"max", "max", true},
}

// runtimeEffortsFromThinkingLevelMap mirrors native.piEffortSupport so catalog
// entries synthesized from models.json match Pi's own RPC discovery exactly.
func runtimeEffortsFromThinkingLevelMap(reasoning bool, levels map[string]*string, preferred string) ([]string, string) {
	if !reasoning {
		return []string{}, ""
	}
	allowed := make([]string, 0, len(piCatalogThinkingOrder))
	for _, level := range piCatalogThinkingOrder {
		mapped, present := levels[level.key]
		isNull := present && mapped == nil
		if level.optional && (!present || isNull) || !level.optional && isNull {
			continue
		}
		allowed = append(allowed, level.value)
	}
	if len(allowed) == 0 {
		return []string{}, ""
	}
	defaultEffort := ""
	if trimmed := strings.TrimSpace(preferred); trimmed != "" {
		defaultEffort = native.NormalizeReasoningEffort(trimmed, allowed, "")
	}
	return allowed, defaultEffort
}

// SyncExternalGatewayPiProfile merges the isolated "extgw-magpie" provider into
// <stateDir>/pi-home/.pi/agent/models.json by provider key while preserving all
// localmodels-lib-* entries and localmodels-byok.
// Serialized output is bounded under maxManagedPiModelsBytes (512 KiB).
func SyncExternalGatewayPiProfile(
	stateDir, userHomeDir string,
	models []ExternalGatewayModel,
	baseURL, apiKey string,
	setDefault bool,
	defaultModelID string,
) (piDir string, written int, err error) {
	_ = userHomeDir
	piDir = ManagedPiDir(stateDir)
	if piDir == "" {
		return "", 0, &ModelSourceError{Code: CodeToolFailed, Message: "Model source state directory is not configured."}
	}
	cleanedURL := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if _, ok := parseLoopbackHTTPURL(cleanedURL, true); !ok {
		return "", 0, ErrExternalGatewayNonLoopback
	}
	keyLiteral := strings.TrimSpace(apiKey)
	if keyLiteral == "" {
		keyLiteral = ExternalGatewayProxyPlaceholderAPIKey
	}

	piProfileMu.Lock()
	defer piProfileMu.Unlock()
	if err := privatefs.EnsureDir(piDir); err != nil {
		return "", 0, err
	}
	modelsPath := filepath.Join(piDir, "models.json")
	unlockModels, err := acquirePiFileLock(modelsPath)
	if err != nil {
		return "", 0, err
	}
	defer unlockModels()

	existing := readManagedPiModels(piDir)
	doc, err := readStrictPiModelsDoc(modelsPath)
	if err != nil {
		return "", 0, err
	}
	savedHostedID := ""
	if hostedCreds, err := loadEndpointCredentials(stateDir, true); err == nil && hostedCreds != nil {
		savedHostedID = hostedCreds.providerID()
	}
	for id := range doc.rawProviders {
		switch {
		case isPreservableUserPiProvider(id):
			// Preserve unrelated custom providers verbatim (authHeader, modelOverrides,
			// per-model headers, unknown keys, exact numbers).
		case strings.HasPrefix(id, localPiProviderPrefix):
			// Preserve loaded local model providers verbatim.
		case id == byokPiProviderID:
			// Preserve BYOK provider (oversized managed entries pruned below).
		case hostedProviderID.MatchString(id) && (savedHostedID == "" || id == savedHostedID):
			// Preserve active/saved self-hosted provider (oversized entries pruned below).
		case id == ExternalGatewayProviderMagpie:
			// Replaced or removed below.
		default:
			delete(doc.rawProviders, id)
			delete(doc.typedProviders, id)
		}
	}
	sanitizePiModelsDoc(doc)
	pruneOversizedManagedByokFromDoc(doc)

	const apiName = "openai-completions"
	compat := standardPiAdapter(apiName, cleanedURL, nil, nil).Compat
	ordered := make([]ExternalGatewayModel, 0, len(models))
	if defaultModelID != "" {
		for _, m := range models {
			if m.ID == defaultModelID && ValidExternalGatewayPiModelID(m.ID) {
				ordered = append(ordered, m)
			}
		}
	}
	for _, m := range models {
		if !ValidExternalGatewayPiModelID(m.ID) || (defaultModelID != "" && m.ID == defaultModelID) {
			continue
		}
		ordered = append(ordered, m)
	}

	piEntries := make([]piModelEntry, 0, len(ordered))
	for _, m := range ordered {
		cw := m.ContextWindow
		if cw == 0 {
			cw = defaultByokContextWindow
		}
		maxOut := m.MaxOutputTokens
		if maxOut == 0 {
			maxOut = piMaxTokens(cw)
		}
		input := []string{"text"}
		if slices.ContainsFunc(m.Modalities, func(mod string) bool {
			return mod == "image" || mod == "vision"
		}) {
			input = []string{"text", "image"}
		}
		name := strings.TrimSpace(m.DisplayName)
		if name == "" {
			name = m.ID
		}
		var thinkingMap map[string]*string
		if m.Reasoning {
			levels := m.ReasoningLevels
			if len(levels) == 0 {
				levels = []string{"low", "medium", "high"}
			}
			thinkingMap = standardPiAdapter(apiName, cleanedURL, kitpolicy.Current().Levels, levels).Levels
			if !slices.ContainsFunc(levels, func(level string) bool {
				n := strings.ToLower(strings.TrimSpace(level))
				return n == "none" || n == "off"
			}) {
				delete(thinkingMap, "off")
			}
		}
		piEntries = append(piEntries, piModelEntry{
			ID:               m.ID,
			Name:             name,
			Reasoning:        m.Reasoning,
			ThinkingLevelMap: thinkingMap,
			Input:            input,
			ContextWindow:    cw,
			MaxTokens:        maxOut,
			Compat:           compat,
		})
	}

	// Keep the serialized models.json strictly below the 512 KiB read budget
	// shared with pi_kv_telemetry.go by trimming excess tail gateway models.
	const softCapBytes = maxManagedPiModelsBytes - 16*1024
	keptEntries := piEntries
	for len(keptEntries) > 0 {
		gwRaw, encErr := json.Marshal(piProviderEntry{
			BaseURL: cleanedURL,
			API:     apiName,
			APIKey:  escapePiConfigLiteral(keyLiteral),
			Models:  keptEntries,
		})
		if encErr != nil {
			return "", 0, encErr
		}
		doc.rawProviders[ExternalGatewayProviderMagpie] = gwRaw
		encoded, encErr := marshalStrictPiModelsDoc(doc)
		if encErr != nil {
			return "", 0, encErr
		}
		if len(encoded) <= softCapBytes {
			break
		}
		step := max(1, len(keptEntries)/4)
		keptEntries = keptEntries[:len(keptEntries)-step]
	}
	if len(keptEntries) == 0 {
		delete(doc.rawProviders, ExternalGatewayProviderMagpie)
	}

	if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
		return "", 0, err
	}
	afterProviders := make(map[string]piProviderEntry, len(doc.rawProviders))
	for id, rawEntry := range doc.rawProviders {
		var entry piProviderEntry
		if json.Unmarshal(rawEntry, &entry) == nil {
			afterProviders[id] = entry
		}
	}
	logPiCatalogWritten("external_gateway", existing, afterProviders)

	if setDefault && len(keptEntries) > 0 {
		chosen := keptEntries[0].ID
		if defaultModelID != "" && slices.ContainsFunc(keptEntries, func(e piModelEntry) bool { return e.ID == defaultModelID }) {
			chosen = defaultModelID
		}
		if err := writeManagedPiSettings(piDir, piSettingsFile{
			DefaultProvider: ExternalGatewayProviderMagpie,
			DefaultModel:    chosen,
		}); err != nil {
			return "", 0, err
		}
	} else if setDefault && len(keptEntries) == 0 {
		// When all gateway models were rejected and extgw-magpie was removed,
		// atomically reread under the settings lock and clear ONLY a still-
		// active extgw-magpie default so concurrent non-gateway selections and
		// thinking-level edits are preserved intact.
		if err := clearManagedPiDefaultIfProvider(piDir, ExternalGatewayProviderMagpie); err != nil {
			return "", 0, err
		}
	}
	return piDir, len(keptEntries), nil
}

// RemoveExternalGatewayPiProvider deletes only the isolated "extgw-magpie"
// provider from managed pi-home/models.json, preserving all localmodels-lib-*
// and localmodels-byok providers, and restores the pre-takeover default
// in settings.json when extgw-magpie was active.
func RemoveExternalGatewayPiProvider(stateDir string, restore *ExternalGatewaySnapshot) error {
	piDir := ManagedPiDir(stateDir)
	if piDir == "" {
		return nil
	}
	piProfileMu.Lock()
	defer piProfileMu.Unlock()
	modelsPath := filepath.Join(piDir, "models.json")
	if _, err := os.Stat(modelsPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	unlockModels, err := acquirePiFileLock(modelsPath)
	if err != nil {
		return err
	}
	defer unlockModels()

	doc, err := readStrictPiModelsDoc(modelsPath)
	if err != nil {
		return err
	}
	existing := readManagedPiModels(piDir)
	if _, ok := doc.rawProviders[ExternalGatewayProviderMagpie]; ok {
		delete(doc.rawProviders, ExternalGatewayProviderMagpie)
		if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
			return err
		}
		next := make(map[string]piProviderEntry, len(existing))
		for id, entry := range existing {
			if id == ExternalGatewayProviderMagpie {
				continue
			}
			next[id] = entry
		}
		logPiCatalogWritten("external_gateway_restore", existing, next)
		existing = next
	}

	settings := readManagedPiSettings(piDir)
	if settings.DefaultProvider == ExternalGatewayProviderMagpie {
		var nextSettings piSettingsFile
		if restore != nil && restore.PiDefaultProvider != "" && restore.PiDefaultModel != "" &&
			providerHasModel(existing, restore.PiDefaultProvider, restore.PiDefaultModel) {
			nextSettings = piSettingsFile{
				DefaultProvider:      restore.PiDefaultProvider,
				DefaultModel:         restore.PiDefaultModel,
				DefaultThinkingLevel: restore.PiDefaultThinkingLevel,
			}
		}
		if err := writeManagedPiSettings(piDir, nextSettings); err != nil {
			return err
		}
	}
	return nil
}
func managedPiMatchesByok(stateDir string, creds ByokCredentials, piBaseURL, piAPI string) bool {
	piDir := ManagedPiDir(stateDir)
	providers, needsRepair := readManagedPiModelsState(piDir)
	if needsRepair {
		return false
	}
	entry, ok := providers[creds.providerID()]
	if !ok {
		return false
	}
	expected := buildByokProviderEntry(creds, piBaseURL, piAPI, findExistingPiModel(entry, creds.ModelID))
	if entry.BaseURL != expected.BaseURL || entry.API != expected.API || entry.APIKey != expected.APIKey {
		return false
	}
	if len(entry.Models) != 1 || len(expected.Models) != 1 {
		return false
	}
	disabledStreaming := reconcileByokStreamingUsageDisabled(
		piDir, creds, expected.API, expected.BaseURL, entry, true, false,
	)
	expectedCompat := preserveExplicitDisabledStreamingUsage(disabledStreaming, entry.API, expected.Models[0].Compat)
	return entry.Models[0].ID == expected.Models[0].ID &&
		entry.Models[0].Reasoning == expected.Models[0].Reasoning &&
		entry.Models[0].ContextWindow == expected.Models[0].ContextWindow &&
		entry.Models[0].MaxTokens == expected.Models[0].MaxTokens &&
		samePiModelCompat(entry.Models[0].Compat, expectedCompat) &&
		thinkingLevelMapsEqual(entry.Models[0].ThinkingLevelMap, expected.Models[0].ThinkingLevelMap)
}

// specsFromSnapshot extracts DirectPiModelSpecs from parsed status specs and
// fills in any loaded snapshot rows that omitted pi_spec (for example older
// tool fixtures or mixed backend snapshots), preserving oMLX/MLX engine and
// 24 GiB family profiles.
func specsFromSnapshot(stateDir string, snapshot wire.LocalModelsSnapshot, parsed []DirectPiModelSpec) []DirectPiModelSpec {
	specs := make([]DirectPiModelSpec, 0, max(len(parsed), len(snapshot.Models)))
	seen := make(map[string]int, len(parsed))
	for _, spec := range parsed {
		idx := len(specs)
		specs = append(specs, spec)
		if key := NormalizeLocalPiModel(spec.PiModel); key != "" {
			seen[key] = idx
		}
	}
	for _, row := range snapshot.Models {
		if row.State != "loaded" || row.Endpoint == nil || row.Endpoint.BaseURL == "" {
			continue
		}
		normalizedPiModel := NormalizeLocalPiModel(row.PiModel)
		if idx, exists := seen[normalizedPiModel]; exists {
			if strings.TrimSpace(specs[idx].ModelID) == "" && row.ID != "" {
				specs[idx].ModelID = row.ID
			}
			if strings.TrimSpace(specs[idx].Engine) == "" && row.Engine != "" {
				specs[idx].Engine = row.Engine
			}
			if strings.TrimSpace(specs[idx].Family) == "" {
				if strings.TrimSpace(row.Family) != "" {
					specs[idx].Family = strings.TrimSpace(row.Family)
				} else if isOMLXSpec(specs[idx]) {
					specs[idx].Family = DetectOMLXModelFamily(specs[idx].Model, row.Family)
				}
			}
			continue
		}
		providerID, servedModel, ok := strings.Cut(normalizedPiModel, "/")
		if !ok || providerID == "" || servedModel == "" {
			continue
		}
		var keyFile string
		if stateDir != "" {
			keyFile = lookupDeployAPIKeyFile(stateDir, row.ID, row.Endpoint.BaseURL)
		}
		efforts := []string{"low", "medium", "high"}
		defaultEffort := "medium"
		family := row.Family
		if row.Engine == EngineOMLX || row.Engine == EngineMLX {
			family = DetectOMLXModelFamily(servedModel, row.Family)
			profile := ResolveOMLXProfile(servedModel, family, row.ContextTokens)
			efforts = slices.Clone(profile.Efforts)
			defaultEffort = profile.DefaultEffort
		}
		seen[normalizedPiModel] = len(specs)
		specs = append(specs, DirectPiModelSpec{
			Provider:      providerID,
			Model:         servedModel,
			ModelID:       row.ID,
			PiModel:       normalizedPiModel,
			Name:          row.Name,
			API:           "openai-completions",
			BaseURL:       row.Endpoint.BaseURL,
			ContextTokens: row.ContextTokens,
			Vision:        slices.Contains(row.Capabilities, "vision"),
			Efforts:       efforts,
			DefaultEffort: defaultEffort,
			APIKeyFile:    keyFile,
			Engine:        row.Engine,
			Family:        family,
		})
	}
	return specs
}

func lookupDeployAPIKeyFile(toolStateDir, modelID, baseURL string) string {
	modelsDir := filepath.Join(toolStateDir, "library", "models")
	entries, err := os.ReadDir(modelsDir)
	if err != nil {
		return ""
	}
	sanitizedTarget := sanitizeModelFilename(modelID)
	normalizedTargetURL := normalizeEndpointURL(baseURL)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		raw, err := readBounded(filepath.Join(modelsDir, entry.Name()), maxDeployRecordBytes)
		if err != nil {
			continue
		}
		var rec rawDiskModelRecord
		if json.Unmarshal(raw, &rec) != nil || rec.Plan == nil || rec.Plan.Service == nil {
			continue
		}
		fileBase := strings.TrimSuffix(entry.Name(), ".json")
		matches := rec.ID == modelID ||
			fileBase == sanitizedTarget ||
			(normalizedTargetURL != "" && rec.Plan.Endpoint != nil && normalizeEndpointURL(rec.Plan.Endpoint.BaseURL) == normalizedTargetURL)
		if matches && strings.TrimSpace(rec.Plan.Service.DeployDir) != "" {
			return filepath.Join(strings.TrimSpace(rec.Plan.Service.DeployDir), "api-key")
		}
	}
	return ""
}

// WriteModelSourceState atomically writes <stateDir>/model-source.json with
// owner-only permissions.
func WriteModelSourceState(stateDir string, doc storedModelSourceFile) error {
	if stateDir == "" {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Model source state directory is not configured."}
	}
	if (doc.Mode == "byok" || doc.Mode == hostedDiskMode) && len(doc.RuntimeModel) > maxRuntimeModelSelectorBytes {
		return &ModelSourceError{Code: "BYOK_INVALID_CONFIG", Message: "Model ID exceeds the supported length."}
	}
	doc.Schema = modelSourceSchema
	doc.RemoteKit = doc.Mode == "local" && IsRemoteKitModel(doc.RuntimeModel)
	// Keep the saved remote selector separate from the active Pi profile.
	if doc.RemoteKit {
		doc.LastKit = NormalizeLocalPiModel(doc.RuntimeModel)
	} else if doc.Mode != hostedDiskMode {
		if prev := ReadOverlay(stateDir); prev != nil {
			doc.LastKit = prev.lastKitSelector()
		}
	}
	return persistModelSource(stateDir, doc)
}

func persistModelSource(stateDir string, doc storedModelSourceFile) error {
	if doc.Environment == nil {
		doc.Environment = map[string]string{}
	}
	path := filepath.Join(stateDir, "model-source.json")
	err := writePrivateJSON(path, doc)
	overlayFileCache.invalidate(path)
	if err != nil {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Could not persist model-source state on this Computer."}
	}
	return nil
}
