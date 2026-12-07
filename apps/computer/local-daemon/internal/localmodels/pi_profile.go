package localmodels

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	byokPiProviderID        = "localmodels-byok"
	localPiProviderPrefix   = "localmodels-lib-"
	legacyLocalPiPrefix     = "localmodels-library/"
	defaultDirectAPIKey     = "localmodels-direct"
	defaultLocalContext     = uint64(65536)
	defaultPiMaxTokens      = uint64(8192)
	unknownCtxPiMaxTokens   = uint64(16384)
	maxAutoPiMaxTokens      = uint64(32768)
	legacyMinPiMaxTokens    = uint64(4096)
	maxPiModelsFileBytes    = 512 * 1024
	maxManagedPiModelsBytes = maxPiModelsFileBytes
	maxLocalAPIKeyBytes     = 64 << 10
	piFileLockRetries       = 40
	piFileLockRetryGap      = 25 * time.Millisecond
	piFileLockStaleAge      = 30 * time.Second
	windowsRenameRetryWait  = 25 * time.Millisecond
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
	piThinkingLevels = []string{"minimal", "low", "medium", "high", "xhigh", "max"}
	// piProfileMu serializes read-modify-write updates to the unified managed
	// Pi models.json and settings.json shared by local models and BYOK.
	piProfileMu sync.Mutex
)

// DirectPiModelSpec carries the local inference server metadata localmodels
// emits so the Daemon can maintain pi-home/.pi/agent/models.json without
// Bifrost or localmodels mutating Pi profiles.
type DirectPiModelSpec struct {
	Provider      string   `json:"provider"`
	Model         string   `json:"model"`
	PiModel       string   `json:"pi_model"`
	Name          string   `json:"name"`
	API           string   `json:"api"`
	BaseURL       string   `json:"base_url"`
	ContextTokens uint64   `json:"context_tokens"`
	Vision        bool     `json:"vision"`
	Efforts       []string `json:"efforts"`
	DefaultEffort string   `json:"default_effort"`
	APIKeyFile    string   `json:"api_key_file"`
	// APIKey carries an optional in-memory bearer key (for example from an
	// attached loopback oMLX server) and is never serialized to public JSON.
	APIKey string `json:"-"`
	Engine string `json:"engine,omitempty"`
	Family string `json:"family,omitempty"`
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
	BaseURL string            `json:"baseUrl"`
	API     string            `json:"api"`
	APIKey  string            `json:"apiKey"`
	Headers map[string]string `json:"headers,omitempty"`
	Models  []piModelEntry    `json:"models"`
}

type piModelEntry struct {
	ID               string             `json:"id"`
	Name             string             `json:"name"`
	Reasoning        bool               `json:"reasoning"`
	ThinkingLevelMap map[string]*string `json:"thinkingLevelMap,omitempty"`
	Input            []string           `json:"input"`
	ContextWindow    uint64             `json:"contextWindow"`
	MaxTokens        uint64             `json:"maxTokens"`
	Cost             piModelCost        `json:"cost"`
	Compat           *piModelCompat     `json:"compat,omitempty"`
}

type piModelCompat struct {
	SupportsDeveloperRole *bool `json:"supportsDeveloperRole,omitempty"`
}

// piModelCompatForEndpoint returns Pi's model-level compat override for an
// endpoint. Pi's openai-completions adapter defaults supportsDeveloperRole to
// true for unrecognized hosts, causing third-party OpenAI-compatible providers
// and local inference servers to reject reasoning models with HTTP 400 when Pi
// sends role "developer". Official OpenAI and OpenRouter keep Pi's built-in
// detection; non-openai-completions APIs omit compat.
func piModelCompatForEndpoint(piAPI, baseURL string) *piModelCompat {
	if piAPI != "openai-completions" || piHostUsesBuiltinDeveloperRoleCompat(baseURL) {
		return nil
	}
	supportsDeveloperRole := false
	return &piModelCompat{SupportsDeveloperRole: &supportsDeveloperRole}
}

func piHostUsesBuiltinDeveloperRoleCompat(rawBaseURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawBaseURL))
	if err != nil {
		return false
	}
	host := strings.TrimRight(strings.ToLower(parsed.Hostname()), ".")
	return host == "api.openai.com" || host == "openrouter.ai" || strings.HasSuffix(host, ".openrouter.ai")
}

func samePiModelCompat(a, b *piModelCompat) bool {
	if a == nil || b == nil {
		return a == b
	}
	if a.SupportsDeveloperRole == nil || b.SupportsDeveloperRole == nil {
		return a.SupportsDeveloperRole == b.SupportsDeveloperRole
	}
	return *a.SupportsDeveloperRole == *b.SupportsDeveloperRole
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

// ResolveLocalDefaultEffort picks a supported default reasoning effort from
// allowed, preferring an allowed explicit preferred value, then medium -> low
// -> high -> first non-none level -> first allowed level.
func ResolveLocalDefaultEffort(allowed []string, preferred string) string {
	normalized := make([]string, 0, len(allowed))
	for _, raw := range allowed {
		effort := strings.ToLower(strings.TrimSpace(raw))
		if effort == "" || slices.Contains(normalized, effort) {
			continue
		}
		normalized = append(normalized, effort)
	}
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
		if effort != "none" && effort != "off" {
			return effort
		}
	}
	return normalized[0]
}

// piDefaultThinkingLevel resolves Pi's settings.json thinking level token
// ("off", "minimal", "low", "medium", "high", "xhigh", "max") for a local
// model spec. Empty efforts mean a non-reasoning model and return "".
func piDefaultThinkingLevel(efforts []string, preferred string) string {
	if len(efforts) == 0 {
		return ""
	}
	pref := strings.ToLower(strings.TrimSpace(preferred))
	if pref == "off" || pref == "none" {
		return "off"
	}
	resolved := ResolveLocalDefaultEffort(efforts, pref)
	if resolved == "none" {
		return "off"
	}
	return resolved
}

// ResolveLocalSpecThinkingLevel resolves a Run or model-call reasoning effort
// against a loaded local model's DirectPiModelSpec. Models without declared
// efforts leave the level empty; omitted efforts select the model's default
// effort, supported levels (including "none"/"off") are preserved, and
// unsupported efforts clamp downward on ties via NormalizeReasoningEffort.
func ResolveLocalSpecThinkingLevel(spec DirectPiModelSpec, requested string) string {
	if len(spec.Efforts) == 0 {
		return ""
	}
	trimmed := strings.ToLower(strings.TrimSpace(requested))
	if trimmed == "off" {
		trimmed = "none"
	}
	defaultEffort := ResolveLocalDefaultEffort(spec.Efforts, spec.DefaultEffort)
	if trimmed == "" {
		return defaultEffort
	}
	// Pi always allows "off"/"none" on managed local models because
	// piThinkingLevelMap never emits "off": null.
	if trimmed == "none" {
		return "none"
	}
	allowed := make([]string, 0, len(spec.Efforts)+1)
	allowed = append(allowed, "none")
	for _, raw := range spec.Efforts {
		effort := strings.ToLower(strings.TrimSpace(raw))
		if effort == "" {
			continue
		}
		if effort == trimmed {
			return trimmed
		}
		if !slices.Contains(allowed, effort) {
			allowed = append(allowed, effort)
		}
	}
	return native.NormalizeReasoningEffort(trimmed, allowed, defaultEffort)
}

func piMaxTokens(contextWindow uint64) uint64 {
	if contextWindow == 0 {
		return unknownCtxPiMaxTokens
	}
	tokens := max(contextWindow/4, defaultPiMaxTokens)
	if tokens > maxAutoPiMaxTokens {
		tokens = maxAutoPiMaxTokens
	}
	if half := contextWindow / 2; tokens > half {
		tokens = max(half, 1)
	}
	return tokens
}

func legacyAutoPiMaxTokens(contextWindow uint64) uint64 {
	if contextWindow == 0 {
		return unknownCtxPiMaxTokens
	}
	quarter := contextWindow / 4
	if quarter < legacyMinPiMaxTokens {
		return legacyMinPiMaxTokens
	}
	if quarter > maxAutoPiMaxTokens {
		return maxAutoPiMaxTokens
	}
	return quarter
}

func byokPiMaxTokens(contextWindow uint64) uint64 {
	tokens := legacyAutoPiMaxTokens(contextWindow)
	if contextWindow > 0 {
		if half := max(contextWindow/2, 1); tokens > half {
			tokens = half
		}
	}
	return tokens
}

func isLegacyOrAutoLocalPiMaxTokens(contextWindow, maxTokens uint64) bool {
	if maxTokens == 0 {
		return true
	}
	if maxTokens == legacyMinPiMaxTokens && (contextWindow == 0 || contextWindow <= 32768) {
		return true
	}
	return maxTokens == legacyAutoPiMaxTokens(contextWindow) || maxTokens == piMaxTokens(contextWindow)
}

func clampManualPiMaxTokens(contextWindow, manual uint64) uint64 {
	if contextWindow == 0 {
		return manual
	}
	if limit := max(contextWindow/2, 1); manual > limit {
		return limit
	}
	return manual
}

func resolveManagedPiMaxTokens(contextWindow uint64, existing *piModelEntry) uint64 {
	if existing != nil && existing.MaxTokens > 0 && !isLegacyOrAutoLocalPiMaxTokens(existing.ContextWindow, existing.MaxTokens) {
		return clampManualPiMaxTokens(contextWindow, existing.MaxTokens)
	}
	return piMaxTokens(contextWindow)
}

func resolveManagedPiMaxTokensForSpec(spec DirectPiModelSpec, contextWindow uint64, existing *piModelEntry) uint64 {
	if isOMLXSpec(spec) {
		defaultMax := maxTokensForSpec(spec, contextWindow)
		if existing != nil && existing.MaxTokens > 0 && existing.MaxTokens != defaultMax && !isLegacyOrAutoLocalPiMaxTokens(existing.ContextWindow, existing.MaxTokens) {
			return clampManualPiMaxTokens(contextWindow, existing.MaxTokens)
		}
		return defaultMax
	}
	return resolveManagedPiMaxTokens(contextWindow, existing)
}

func resolveByokPiMaxTokens(contextWindow uint64, existing *piModelEntry) uint64 {
	if existing != nil && existing.MaxTokens > 0 && existing.MaxTokens != byokPiMaxTokens(existing.ContextWindow) {
		return clampManualPiMaxTokens(contextWindow, existing.MaxTokens)
	}
	return byokPiMaxTokens(contextWindow)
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

func piThinkingLevelMap(efforts []string) map[string]*string {
	normalized := make([]string, 0, len(efforts))
	hasNone := false
	for _, raw := range efforts {
		effort := strings.ToLower(strings.TrimSpace(raw))
		if effort == "" {
			continue
		}
		if effort == "none" {
			hasNone = true
			continue
		}
		normalized = append(normalized, effort)
	}
	result := make(map[string]*string, len(piThinkingLevels)+1)
	if hasNone {
		// Emit an explicit wire value for Pi's "off" level so models whose
		// templates treat an omitted reasoning_effort as "high" receive
		// top-level reasoning_effort="none" instead of omitting the field.
		noneValue := "none"
		result["off"] = &noneValue
	}
	for _, level := range piThinkingLevels {
		if slices.Contains(normalized, level) {
			value := level
			result[level] = &value
		} else {
			result[level] = nil
		}
	}
	return result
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
	if piDir == "" {
		return nil
	}
	raw, err := readBounded(filepath.Join(piDir, "models.json"), maxPiModelsFileBytes)
	if err != nil {
		return nil
	}
	var doc piModelsFile
	if json.Unmarshal(raw, &doc) != nil {
		return nil
	}
	return doc.Providers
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
			if isManagedLocalPiProvider(id) || id == byokPiProviderID {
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
	sameEndpoint := normalizeProviderBaseURLForMatch(prevBase) == normalizeProviderBaseURLForMatch(entry.BaseURL)
	out := maps.Clone(baseMap)
	for _, key := range []string{"baseUrl", "api", "apiKey"} {
		out[key] = entryMap[key]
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
						if prevCompat, ok := modelOut["compat"].(map[string]any); ok {
							maps.Copy(mergedCompat, prevCompat)
						}
						maps.Copy(mergedCompat, compatMap)
						modelOut["compat"] = mergedCompat
						continue
					}
				}
				modelOut[k] = v
			}
			if _, hasCompat := m["compat"]; !hasCompat {
				delete(modelOut, "compat")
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
		nextMax := resolveManagedPiMaxTokens(models[i].ContextWindow, &models[i])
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

// writeStrictPiModelsDoc serializes models.json while guaranteeing the written
// file never exceeds maxPiModelsFileBytes (falling back from indented to compact
// JSON when indentation alone crosses maxPiModelsFileBytes, and failing closed
// before touching disk if compact JSON also exceeds maxPiModelsFileBytes).
func writeStrictPiModelsDoc(modelsPath string, doc *strictPiModelsDoc) error {
	provBytes, err := json.Marshal(doc.rawProviders)
	if err != nil {
		return err
	}
	nextFields := maps.Clone(doc.rawFields)
	nextFields["providers"] = provBytes
	encoded, err := json.MarshalIndent(nextFields, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if int64(len(encoded)) > maxPiModelsFileBytes {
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
	return writePrivateRawBytes(modelsPath, encoded)
}

func isLegacyLocalPiProvider(id string) bool {
	switch strings.ToLower(strings.TrimSpace(id)) {
	case "localmodels", "localmodels-library", "localmodels-llm":
		return true
	default:
		return false
	}
}

func isPreservableUserPiProvider(id string) bool {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" || trimmed == byokPiProviderID || trimmed == ExternalGatewayProviderMagpie {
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

func managedPiMissingUserProviders(stateDir, userHomeDir string) bool {
	if stateDir == "" || strings.TrimSpace(userHomeDir) == "" {
		return false
	}
	userProviders, err := ReadUserPiModelsReadOnly(userHomeDir)
	if err != nil || len(userProviders) == 0 {
		return false
	}
	managed := readManagedPiModels(ManagedPiDir(stateDir))
	for id := range userProviders {
		entry, ok := managed[id]
		if !ok || len(entry.Models) == 0 {
			return true
		}
	}
	return false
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

func buildByokProviderEntry(creds ByokCredentials, piBaseURL, piAPI string) piProviderEntry {
	key := creds.APIKey
	if key == "" {
		key = defaultDirectAPIKey
	}
	contextWindow := creds.ContextWindow
	if contextWindow == 0 {
		contextWindow = defaultByokContextWindow
	}
	efforts := []string{"low", "medium", "high"}
	return piProviderEntry{
		BaseURL: piBaseURL,
		API:     piAPI,
		APIKey:  escapePiConfigLiteral(key),
		Models: []piModelEntry{
			{
				ID:               creds.ModelID,
				Name:             creds.ModelID,
				Reasoning:        true,
				ThinkingLevelMap: piThinkingLevelMap(efforts),
				Input:            []string{"text", "image"},
				ContextWindow:    contextWindow,
				MaxTokens:        byokPiMaxTokens(contextWindow),
				Compat:           piModelCompatForEndpoint(piAPI, piBaseURL),
			},
		},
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
		if id == ExternalGatewayProviderMagpie || isPreservableUserPiProvider(id) {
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
		} else if id == ExternalGatewayProviderMagpie || isPreservableUserPiProvider(id) {
			providers[id] = entry
		}
	}
	byokEntry := buildByokProviderEntry(creds, piBaseURL, piAPI)
	if existingByok, ok := doc.typedProviders[byokPiProviderID]; ok && len(byokEntry.Models) == 1 {
		existingModel := findExistingPiModel(existingByok, creds.ModelID)
		byokEntry.Models[0].MaxTokens = resolveByokPiMaxTokens(byokEntry.Models[0].ContextWindow, existingModel)
	}
	mergedByokRaw, err := mergeProviderEntryIntoRaw(doc.rawProviders[byokPiProviderID], byokEntry)
	if err != nil {
		return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not encode the managed Pi models configuration."}
	}
	doc.rawProviders[byokPiProviderID] = mergedByokRaw
	providers[byokPiProviderID] = byokEntry

	if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
		return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not write the managed Pi models configuration."}
	}
	logPiCatalogWritten("byok", existingProviders, providers)
	if setDefault {
		settingsDoc := piSettingsFile{
			DefaultProvider:      byokPiProviderID,
			DefaultModel:         creds.ModelID,
			DefaultThinkingLevel: "off",
		}
		if err := writeManagedPiSettings(piDir, settingsDoc); err != nil {
			return "", "", &ModelSourceError{Code: CodeToolFailed, Message: "Could not write the managed Pi settings."}
		}
	}
	return piDir, byokPiProviderID + "/" + creds.ModelID, nil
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
	allowByokDefault := overlay != nil && overlay.Mode == "byok"
	return syncLocalPiProfileWithOptions(stateDir, userHomeDir, specs, preferredPiModel, allowByokDefault)
}

func syncLocalPiProfileWithMode(stateDir string, specs []DirectPiModelSpec, preferredPiModel string, allowByokDefault bool) (piDir, defaultPiModel string, err error) {
	return syncLocalPiProfileWithOptions(stateDir, "", specs, preferredPiModel, allowByokDefault)
}

func syncLocalPiProfileWithOptions(stateDir, userHomeDir string, specs []DirectPiModelSpec, preferredPiModel string, allowByokDefault bool) (piDir, defaultPiModel string, err error) {
	return syncLocalPiProfileInternal(stateDir, userHomeDir, specs, preferredPiModel, allowByokDefault, true)
}

func upsertLocalPiModelSpecsWithUserHome(stateDir, userHomeDir string, specs []DirectPiModelSpec, preferredPiModel string) (piDir, defaultPiModel string, err error) {
	overlay := ReadOverlay(stateDir)
	allowByokDefault := overlay != nil && overlay.Mode == "byok"
	return syncLocalPiProfileInternal(stateDir, userHomeDir, specs, preferredPiModel, allowByokDefault, false)
}

func syncLocalPiProfileInternal(stateDir, userHomeDir string, specs []DirectPiModelSpec, preferredPiModel string, allowByokDefault bool, replaceAllLocalProviders bool) (piDir, defaultPiModel string, err error) {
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
		if _, ok := parseLoopbackHTTPURL(spec.BaseURL, true); !ok {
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
	existingProviders := maps.Clone(doc.typedProviders)
	for id, rawEntry := range doc.rawProviders {
		if _, already := existingProviders[id]; already {
			continue
		}
		if id == ExternalGatewayProviderMagpie || isPreservableUserPiProvider(id) {
			var entry piProviderEntry
			if json.Unmarshal(rawEntry, &entry) == nil && len(entry.Models) > 0 {
				existingProviders[id] = entry
			}
		}
	}
	providers := make(map[string]piProviderEntry, len(sortedSpecs)+len(existingProviders)+1)
	// Preserve existing external gateway and merged user providers by provider key.
	for id, entry := range existingProviders {
		if (id == ExternalGatewayProviderMagpie || isPreservableUserPiProvider(id)) && len(entry.Models) > 0 {
			providers[id] = entry
		}
	}
	if userHomeDir != "" {
		if userProviders, userErr := ReadUserPiModelsReadOnly(userHomeDir); userErr == nil {
			for id, entry := range userProviders {
				if isPreservableUserPiProvider(id) {
					mergedUserRaw, encErr := mergeProviderEntryIntoRaw(doc.rawProviders[id], entry)
					if encErr != nil {
						return "", "", encErr
					}
					doc.rawProviders[id] = mergedUserRaw
					providers[id] = entry
				}
			}
		} else {
			slog.Warn("local_models.user_pi_models_skipped", "reason", "safety_or_parse_check")
		}
	}
	if existingByok, ok := existingProviders[byokPiProviderID]; ok && len(existingByok.Models) > 0 {
		// Preserve existing BYOK provider raw JSON untouched during local model sync.
		providers[byokPiProviderID] = existingByok
	} else if creds, credErr := LoadByokCredentials(stateDir); credErr == nil && creds != nil {
		if directBase, directAPI, direct := DirectPiByokTarget(*creds); direct {
			byokEntry := buildByokProviderEntry(*creds, directBase, directAPI)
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
			if isManagedLocalPiProvider(id) || isLegacyLocalPiProvider(id) {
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

	var selected *DirectPiModelSpec
	for i := range sortedSpecs {
		spec := sortedSpecs[i]
		api := strings.TrimSpace(spec.API)
		if api == "" {
			api = "openai-completions"
		}
		contextWindow := spec.ContextTokens
		if contextWindow == 0 {
			contextWindow = defaultLocalContext
		}
		input := []string{"text"}
		if spec.Vision {
			input = []string{"text", "image"}
		}
		displayName := strings.TrimSpace(spec.Name)
		if displayName == "" {
			displayName = spec.Model
		}
		baseURL := strings.TrimRight(strings.TrimSpace(spec.BaseURL), "/")
		apiKey := resolveDirectPiSpecAPIKey(spec)
		entry := piProviderEntry{
			BaseURL: baseURL,
			API:     api,
			APIKey:  escapePiConfigLiteral(apiKey),
			// Local llama-server closes idle keep-alive sockets after ~5s;
			// Connection: close prevents stale-socket resets on Windows while
			// preserving HTTP keep-alive on macOS and Linux.
			Headers: localProviderHeadersForOS(runtime.GOOS),
			Models: []piModelEntry{
				{
					ID:               spec.Model,
					Name:             displayName,
					Reasoning:        len(spec.Efforts) > 0,
					ThinkingLevelMap: thinkingLevelMapForSpec(spec),
					Input:            input,
					ContextWindow:    contextWindow,
					MaxTokens:        resolveManagedPiMaxTokensForSpec(spec, contextWindow, findExistingPiModel(existingProviders[spec.Provider], spec.Model)),
					Compat:           piModelCompatForEndpoint(api, baseURL),
				},
			},
		}
		mergedRaw, encErr := mergeProviderEntryIntoRaw(prevRawProviders[spec.Provider], entry)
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

	if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
		return "", "", err
	}
	logPiCatalogWritten("local", existingProviders, providers)

	existingSettings := readManagedPiSettings(piDir)
	localLevels := make(map[string]string, len(sortedSpecs)+len(existingSettings.ModelThinkingLevels))
	if !replaceAllLocalProviders {
		for key, lvl := range existingSettings.ModelThinkingLevels {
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
		}
	}
	keepExistingDefault := preferredPiModel == "" &&
		providerHasModel(providers, existingSettings.DefaultProvider, existingSettings.DefaultModel) &&
		(allowByokDefault || existingSettings.DefaultProvider != byokPiProviderID)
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
		byokModel := providers[byokPiProviderID].Models[0].ID
		settingsDoc = piSettingsFile{
			DefaultProvider:      byokPiProviderID,
			DefaultModel:         byokModel,
			DefaultThinkingLevel: "off",
			ModelThinkingLevels:  localLevels,
		}
	default:
		if existingSettings.DefaultProvider != "" &&
			!strings.HasPrefix(existingSettings.DefaultProvider, localPiProviderPrefix) &&
			existingSettings.DefaultProvider != byokPiProviderID {
			return piDir, defaultPiModel, nil
		}
		settingsDoc = piSettingsFile{ModelThinkingLevels: localLevels}
	}
	if err := writeManagedPiSettings(piDir, settingsDoc); err != nil {
		return "", "", err
	}
	return piDir, defaultPiModel, nil
}

func specAllowsThinkingLevel(efforts []string, level string) bool {
	if len(efforts) == 0 {
		return false
	}
	if level == "off" {
		return true
	}
	if level == "none" {
		return false
	}
	for _, raw := range efforts {
		if strings.ToLower(strings.TrimSpace(raw)) == level {
			return true
		}
	}
	return false
}

// RemoveProxyByokPiProvider removes a loopback-proxy-backed localmodels-byok
// entry from pi-home/.pi/agent/models.json once the in-process BYOK proxy has
// stopped so Pi is never directed at a closed loopback port. Direct upstream
// BYOK entries are left intact.
func RemoveProxyByokPiProvider(stateDir string) error {
	piDir := ManagedPiDir(stateDir)
	if piDir == "" {
		return nil
	}
	piProfileMu.Lock()
	defer piProfileMu.Unlock()
	modelsPath := filepath.Join(piDir, "models.json")
	if _, err := os.Stat(modelsPath); err != nil {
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
	entry, ok := doc.typedProviders[byokPiProviderID]
	if !ok {
		return nil
	}
	creds, credErr := LoadByokCredentials(stateDir)
	if credErr == nil && creds != nil {
		if directBase, _, direct := DirectPiByokTarget(*creds); direct && entry.BaseURL == directBase {
			return nil
		}
	}
	if _, loopback := parseLoopbackHTTPURL(entry.BaseURL, true); !loopback {
		return nil
	}
	delete(doc.rawProviders, byokPiProviderID)
	if err := writeStrictPiModelsDoc(modelsPath, doc); err != nil {
		return err
	}
	afterProviders := maps.Clone(doc.typedProviders)
	delete(afterProviders, byokPiProviderID)
	logPiCatalogWritten("byok_proxy_removed", readBeforeByokDelete(afterProviders, byokPiProviderID, entry), afterProviders)
	existingSettings := readManagedPiSettings(piDir)
	if existingSettings.DefaultProvider == byokPiProviderID {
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

// ManagedPiProfileHasActiveProviders reports whether pi-home/.pi/agent/models.json
// currently holds at least one usable provider (loaded local model or active BYOK).
func ManagedPiProfileHasActiveProviders(stateDir string, overlay *OverlayState) bool {
	return managedPiProfileHasActiveProviders(stateDir, overlay)
}

// PersonalPiDir returns the user's non-managed Pi agent directory derived from
// base: an explicit non-managed PI_CODING_AGENT_DIR when set, otherwise
// <HOME>/.pi/agent (or <USERPROFILE>/.pi/agent on Windows when HOME is unset).
func PersonalPiDir(base map[string]string, stateDir string) string {
	if explicit := strings.TrimSpace(localworkspace.EnvLookup(base, "PI_CODING_AGENT_DIR")); explicit != "" &&
		filepath.IsAbs(explicit) && !IsManagedPiDir(stateDir, explicit) {
		return filepath.Clean(explicit)
	}
	home := strings.TrimSpace(localworkspace.EnvLookup(base, "HOME"))
	if home == "" && runtime.GOOS == "windows" {
		home = strings.TrimSpace(localworkspace.EnvLookup(base, "USERPROFILE"))
	}
	if home == "" || !filepath.IsAbs(home) {
		return ""
	}
	return filepath.Join(filepath.Clean(home), ".pi", "agent")
}

// HasPersonalPiProfile reports whether the user has a personal Pi profile
// (non-managed providers in models.json or a non-empty auth.json file, without
// reading credentials from auth.json) that OverlayEnvironment must not shadow
// when loading a local model or configuring BYOK in nil/subscription modes.
func HasPersonalPiProfile(base map[string]string, stateDir string) bool {
	dir := PersonalPiDir(base, stateDir)
	if dir == "" {
		return false
	}
	if len(readNonSecretPiModelsCatalog(dir, false, nil)) > 0 {
		return true
	}
	// Never read auth.json bytes; any valid non-empty JSON object (e.g. {"a":1})
	// is larger than an empty "{}\n" placeholder.
	if info, err := os.Stat(filepath.Join(dir, "auth.json")); err == nil && info.Mode().IsRegular() && info.Size() > 4 {
		return true
	}
	return false
}

// PersonalPiCatalogModels returns non-secret model catalog entries declared in
// the user's personal models.json (excluding Daemon-managed local/BYOK
// providers). API keys, headers, and auth.json are never read.
func PersonalPiCatalogModels(base map[string]string, stateDir string) []provider.RuntimeModel {
	dir := PersonalPiDir(base, stateDir)
	if dir == "" {
		return nil
	}
	return readNonSecretPiModelsCatalog(dir, false, nil)
}

// ManagedPiCatalogModels returns non-secret model catalog entries for active
// Daemon-managed providers currently materialized in pi-home/.pi/agent/models.json
// (loaded localmodels-lib-* models and active localmodels-byok entries).
func ManagedPiCatalogModels(stateDir string, overlay *OverlayState) []provider.RuntimeModel {
	piDir := ManagedPiDir(stateDir)
	if piDir == "" {
		return nil
	}
	return readNonSecretPiModelsCatalog(piDir, true, func(providerID, baseURL string) bool {
		if strings.HasPrefix(providerID, localPiProviderPrefix) {
			return true
		}
		if providerID == byokPiProviderID {
			return isActiveByokProvider(stateDir, baseURL, overlay)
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

// managedPiMissingPersonalProfile reports whether pointing PI_CODING_AGENT_DIR
// at managed pi-home would hide any personal Pi configuration: a non-empty
// auth.json (never copied into pi-home), an unmerged user provider/model in
// <HOME>/.pi/agent/models.json, or an explicit non-managed PI_CODING_AGENT_DIR.
func managedPiMissingPersonalProfile(base map[string]string, stateDir string) bool {
	dir := PersonalPiDir(base, stateDir)
	if dir == "" {
		return false
	}
	// Never read auth.json bytes; any valid non-empty JSON object (e.g. {"a":1})
	// is larger than an empty "{}\n" placeholder.
	if info, err := os.Stat(filepath.Join(dir, "auth.json")); err == nil && info.Mode().IsRegular() && info.Size() > 4 {
		return true
	}
	if managedPiMissingUserProviders(stateDir, localworkspace.EnvLookup(base, "HOME")) {
		return true
	}
	personal := readNonSecretPiModelsCatalog(dir, false, nil)
	if len(personal) == 0 {
		return false
	}
	managed := readManagedPiModels(ManagedPiDir(stateDir))
	for _, model := range personal {
		providerID, modelID, ok := strings.Cut(model.ID, "/")
		if !ok || !providerHasModel(managed, providerID, modelID) {
			return true
		}
	}
	return false
}

func isActiveByokProvider(stateDir, baseURL string, overlay *OverlayState) bool {
	if creds, err := LoadByokCredentials(stateDir); err == nil && creds != nil {
		if directBase, _, direct := DirectPiByokTarget(*creds); !direct || baseURL != directBase {
			if overlay == nil || overlay.GatewayURL == "" {
				return false
			}
		}
	} else if _, loopback := parseLoopbackHTTPURL(baseURL, true); loopback && (overlay == nil || overlay.GatewayURL == "") {
		return false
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

// managedPiProfileHasActiveProviders reports whether pi-home/.pi/agent/models.json
// currently holds at least one usable provider (loaded local model or active BYOK).
// A stopped loopback-proxy BYOK entry is not counted so Pi is never hijacked to
// a closed loopback port.
func managedPiProfileHasActiveProviders(stateDir string, overlay *OverlayState) bool {
	piDir := ManagedPiDir(stateDir)
	providers := readManagedPiModels(piDir)
	for id, entry := range providers {
		if len(entry.Models) == 0 {
			continue
		}
		if strings.HasPrefix(id, localPiProviderPrefix) {
			return true
		}
		if id == byokPiProviderID {
			if !isActiveByokProvider(stateDir, entry.BaseURL, overlay) {
				continue
			}
			return true
		}
		if id == ExternalGatewayProviderMagpie {
			if gw, err := ReadExternalGatewayState(stateDir); err == nil && ExternalGatewayTakesOverRuntime(gw, "pi") {
				return true
			}
			continue
		}
	}
	return false
}

func readBeforeByokDelete(after map[string]piProviderEntry, key string, entry piProviderEntry) map[string]piProviderEntry {
	before := make(map[string]piProviderEntry, len(after)+1)
	for k, v := range after {
		before[k] = v
	}
	before[key] = entry
	return before
}

// MergeUserPiModelsIntoManagedProfile performs a read-only merge of third-party
// providers from <userHomeDir>/.pi/agent/models.json into <stateDir>/pi-home/.pi/agent/models.json
// without overwriting Linger-managed providers (localmodels-lib-*, localmodels-byok,
// extgw-magpie) and without touching the user's personal Pi files.
func MergeUserPiModelsIntoManagedProfile(stateDir, userHomeDir string) (int, error) {
	piDir := ManagedPiDir(stateDir)
	if piDir == "" || strings.TrimSpace(userHomeDir) == "" {
		return 0, nil
	}
	userProviders, err := ReadUserPiModelsReadOnly(userHomeDir)
	if err != nil || len(userProviders) == 0 {
		return 0, err
	}
	piProfileMu.Lock()
	defer piProfileMu.Unlock()
	if err := privatefs.EnsureDir(piDir); err != nil {
		return 0, err
	}
	modelsPath := filepath.Join(piDir, "models.json")
	unlockModels, err := acquirePiFileLock(modelsPath)
	if err != nil {
		return 0, err
	}
	defer unlockModels()

	existing := readManagedPiModels(piDir)
	next := make(map[string]piProviderEntry, len(existing)+len(userProviders))
	for id, entry := range existing {
		if isLegacyLocalPiProvider(id) {
			continue
		}
		next[id] = entry
	}
	added := 0
	for id, entry := range userProviders {
		if !isPreservableUserPiProvider(id) {
			continue
		}
		if _, present := next[id]; !present {
			added++
		}
		next[id] = entry
	}
	if err := writePrivateJSON(modelsPath, piModelsFile{Providers: next}); err != nil {
		return 0, err
	}
	logPiCatalogWritten("user_pi_merge", existing, next)
	return added, nil
}

// SyncExternalGatewayPiProfile merges the isolated "extgw-magpie" provider into
// <stateDir>/pi-home/.pi/agent/models.json by provider key while preserving all
// localmodels-lib-* entries, localmodels-byok, and read-only user providers.
// Serialized output is bounded under maxManagedPiModelsBytes (512 KiB).
func SyncExternalGatewayPiProfile(
	stateDir, userHomeDir string,
	models []ExternalGatewayModel,
	baseURL, apiKey string,
	setDefault bool,
	defaultModelID string,
) (piDir string, written int, err error) {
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
	providers := make(map[string]piProviderEntry, len(existing)+2)
	for id, entry := range existing {
		if strings.HasPrefix(id, localPiProviderPrefix) || id == byokPiProviderID || isPreservableUserPiProvider(id) {
			providers[id] = entry
		}
	}
	if userHomeDir != "" {
		if userProviders, userErr := ReadUserPiModelsReadOnly(userHomeDir); userErr == nil {
			for id, entry := range userProviders {
				if isPreservableUserPiProvider(id) {
					providers[id] = entry
				}
			}
		}
	}

	const apiName = "openai-completions"
	compat := piModelCompatForEndpoint(apiName, cleanedURL)
	ordered := make([]ExternalGatewayModel, 0, len(models))
	if defaultModelID != "" {
		for _, m := range models {
			if m.ID == defaultModelID && ValidExternalGatewayModelID(m.ID) {
				ordered = append(ordered, m)
			}
		}
	}
	for _, m := range models {
		if !ValidExternalGatewayModelID(m.ID) || (defaultModelID != "" && m.ID == defaultModelID) {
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
			thinkingMap = piThinkingLevelMap(levels)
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
		providers[ExternalGatewayProviderMagpie] = piProviderEntry{
			BaseURL: cleanedURL,
			API:     apiName,
			APIKey:  escapePiConfigLiteral(keyLiteral),
			Models:  keptEntries,
		}
		encoded, encErr := json.MarshalIndent(piModelsFile{Providers: providers}, "", "  ")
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
		delete(providers, ExternalGatewayProviderMagpie)
	}

	if err := writePrivateJSON(modelsPath, piModelsFile{Providers: providers}); err != nil {
		return "", 0, err
	}
	logPiCatalogWritten("external_gateway", existing, providers)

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
	}
	return piDir, len(keptEntries), nil
}

// RemoveExternalGatewayPiProvider deletes only the isolated "extgw-magpie"
// provider from managed pi-home/models.json, preserving all localmodels-lib-*,
// localmodels-byok, and user providers, and restores the pre-takeover default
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

	existing := readManagedPiModels(piDir)
	if _, ok := existing[ExternalGatewayProviderMagpie]; ok {
		next := make(map[string]piProviderEntry, len(existing)-1)
		for id, entry := range existing {
			if id == ExternalGatewayProviderMagpie {
				continue
			}
			next[id] = entry
		}
		if err := writePrivateJSON(modelsPath, piModelsFile{Providers: next}); err != nil {
			return err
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
	providers := readManagedPiModels(piDir)
	entry, ok := providers[byokPiProviderID]
	if !ok {
		return false
	}
	expected := buildByokProviderEntry(creds, piBaseURL, piAPI)
	if entry.BaseURL != expected.BaseURL || entry.API != expected.API || entry.APIKey != expected.APIKey {
		return false
	}
	if len(entry.Models) != 1 || len(expected.Models) != 1 {
		return false
	}
	expectedMaxTokens := resolveByokPiMaxTokens(expected.Models[0].ContextWindow, &entry.Models[0])
	return entry.Models[0].ID == expected.Models[0].ID &&
		entry.Models[0].ContextWindow == expected.Models[0].ContextWindow &&
		entry.Models[0].MaxTokens == expectedMaxTokens &&
		samePiModelCompat(entry.Models[0].Compat, expected.Models[0].Compat)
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
		var rec deployRecord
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
	doc.Schema = modelSourceSchema
	if doc.Environment == nil {
		doc.Environment = map[string]string{}
	}
	if err := writePrivateJSON(filepath.Join(stateDir, "model-source.json"), doc); err != nil {
		return &ModelSourceError{Code: CodeToolFailed, Message: "Could not persist model-source state on this Computer."}
	}
	return nil
}
