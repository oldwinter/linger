package native

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// piDefaultKeepRecentTokens matches Pi's built-in compaction.keepRecentTokens.
	piDefaultKeepRecentTokens = 20000
	// piMinCompactionReserveTokens prevents overly aggressive compaction at small context windows.
	piMinCompactionReserveTokens = 6144
	// piMaxCompactionReserveTokens matches Pi's built-in compaction.reserveTokens cap.
	piMaxCompactionReserveTokens = 16384
	// piMinCompactionKeepRecentTokens preserves recent conversational turns at small windows.
	piMinCompactionKeepRecentTokens = 1024
	// piMaxCompactionKeepRecentTokens matches Pi's built-in compaction.keepRecentTokens cap.
	piMaxCompactionKeepRecentTokens = 20000
	// Local unified-memory / consumer-VRAM compaction soft-threshold constants:
	// ramp rolling compaction smoothly from 20K at 32K -> 24K at 64K -> 32K cap
	// at >=128K so >64K local models never fall off a KV-cache / prefill cliff.
	piLocalSoftCompactionMinWindow         = 16 * 1024
	piLocalSoftCompactionMaxWindow         = 64 * 1024
	piLocalSoftCompaction128KWindow        = 128 * 1024
	piLocalSoftCompaction32KWindow         = 32 * 1024
	piLocalSoftCompaction32KTrigger        = 20 * 1024
	piLocalSoftCompaction64KTrigger        = 24 * 1024
	piLocalSoftCompaction128KTrigger       = 32 * 1024
	piLocalSoftCompactionMaxKeepRecent     = 6144
	piLocalSoftCompactionHighMaxKeepRecent = 8192
	// piMaxSafeJSInt is Number.MAX_SAFE_INTEGER in JavaScript.
	piMaxSafeJSInt = 9007199254740991
	// piSettingsLockRetries and piSettingsLockRetryGap bound lock contention (~500ms)
	// against Pi's FileSettingsStorage proper-lockfile directory lock (<settingsPath>.lock).
	piSettingsLockRetries  = 25
	piSettingsLockRetryGap = 20 * time.Millisecond
	// piSettingsLockStaleAge matches proper-lockfile's 10s stale directory lock threshold.
	piSettingsLockStaleAge = 10 * time.Second
)

// ErrUnmanagedPiAgentDir reports a refusal to write outside Linger-managed Pi
// agent directories (pi-home/.pi/agent and legacy gateway-home/byok-home).
var ErrUnmanagedPiAgentDir = errors.New("Pi agent directory is not Linger-managed")

var piSettingsSyncMu sync.Mutex

// PiCompactionThresholds computes dynamic Pi compaction.reserveTokens and
// compaction.keepRecentTokens thresholds for a model context window size.
func PiCompactionThresholds(contextWindow int) (reserveTokens, keepRecentTokens int) {
	if contextWindow <= 0 {
		return 0, 0
	}
	reserveTokens = min(max(contextWindow/4, piMinCompactionReserveTokens), piMaxCompactionReserveTokens)
	if half := contextWindow / 2; reserveTokens > half {
		reserveTokens = half
	}
	keepRecentTokens = min(max(contextWindow/8, piMinCompactionKeepRecentTokens), piMaxCompactionKeepRecentTokens)
	if maxKeep := max(0, contextWindow-reserveTokens) / 2; keepRecentTokens > maxKeep {
		keepRecentTokens = maxKeep
	}
	return reserveTokens, keepRecentTokens
}

// IsExternalGatewayPiModel reports whether modelID targets the isolated
// external gateway provider ("extgw-magpie" / "extgw-magpie/*").
func IsExternalGatewayPiModel(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	return lower == "extgw-magpie" || strings.HasPrefix(lower, "extgw-magpie/")
}

// IsByokPiModel reports whether modelID targets a Daemon-managed BYOK model.
// It matches internal/localmodels.IsByokRuntimeModel (exact "localmodels-byok",
// "localmodels-byok/*", or legacy "*/localmodels-byok") and provider-position
// BYOK prefixes ("localmodels-byok-<provider>/<model>" and legacy
// "localmodels-library/localmodels-byok*/<model>"), without misclassifying
// local models whose model-ID segment begins with "localmodels-byok-" (such as
// "localmodels-lib-omlx-qwen36/localmodels-byok-Qwen3.6").
func IsByokPiModel(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	if lower == "" {
		return false
	}
	if lower == "localmodels-byok" ||
		strings.HasSuffix(lower, "/localmodels-byok") ||
		strings.HasPrefix(lower, "localmodels-byok/") {
		return true
	}
	provider, rest, hasSlash := strings.Cut(lower, "/")
	if !hasSlash {
		return false
	}
	provider = strings.TrimSpace(provider)
	rest = strings.TrimSpace(rest)
	if rest == "" {
		return false
	}
	if strings.HasPrefix(provider, "localmodels-byok-") {
		return true
	}
	if provider == "localmodels-library" || provider == "localmodels" {
		innerProvider, innerRest, hasInner := strings.Cut(rest, "/")
		if hasInner && strings.TrimSpace(innerRest) != "" {
			innerProvider = strings.TrimSpace(innerProvider)
			if innerProvider == "localmodels-byok" || strings.HasPrefix(innerProvider, "localmodels-byok-") {
				return true
			}
		}
	}
	return false
}

func piHasLocalModelRemainder(value, prefix string) bool {
	rest, ok := strings.CutPrefix(value, prefix)
	if !ok {
		return false
	}
	rest = strings.TrimSpace(rest)
	if rest == "" {
		return false
	}
	if strings.HasSuffix(prefix, "-") {
		if slashIdx := strings.IndexByte(rest, '/'); slashIdx >= 0 {
			return strings.TrimSpace(rest[:slashIdx]) != "" && strings.TrimSpace(rest[slashIdx+1:]) != ""
		}
	}
	return true
}

// IsLocalPiCompactionModel reports whether modelID targets a local inference
// model (direct llama.cpp, oMLX, MLX, managed local library/agent alias, or a
// local backend wrapped behind extgw-magpie/) that benefits from bounded local
// KV-budget soft compaction triggers across >16K context windows. Cloud and
// BYOK models (including legacy localmodels/localmodels-byok and
// localmodels-library/localmodels-byok) return false and keep standard
// thresholds.
func IsLocalPiCompactionModel(modelID string) bool {
	lower := strings.ToLower(strings.TrimSpace(modelID))
	if lower == "" || IsByokPiModel(lower) {
		return false
	}
	if inner, ok := strings.CutPrefix(lower, "extgw-magpie/"); ok {
		for _, prefix := range []string{
			"omlx/",
			"o-mlx/",
			"omlx-server/",
			"omlx-serve/",
			"mlx/",
			"mlx-lm/",
			"mlx-serve/",
			"ollama/",
			"lmstudio/",
			"lm-studio/",
			"local-llama/",
			"llama.cpp/",
			"llamacpp/",
		} {
			if piHasLocalModelRemainder(inner, prefix) {
				return true
			}
		}
		return false
	}
	for _, prefix := range []string{
		"localmodels-lib-",
		"localmodels/",
		"localmodels-library/",
		"localmodels-llm/",
		"local-llama/",
		"llama.cpp/",
		"llamacpp/",
		"omlx/",
		"omlx-",
		"o-mlx/",
		"o-mlx-",
		"mlx/",
		"mlx-",
		"ollama/",
		"lmstudio/",
		"lm-studio/",
		"local:",
	} {
		if piHasLocalModelRemainder(lower, prefix) {
			return true
		}
	}
	return false
}

// PiCompactionThresholdsForModel returns Pi's compaction.reserveTokens and
// compaction.keepRecentTokens for modelID. For local models above 16K context,
// compaction triggers smoothly along a bounded KV-budget curve (20K at 32K,
// 24K at 64K, 28K at 96K, and capped at 32K for >=128K) to avoid hitting KV
// cache memory spikes and prefill latency cliffs on 24 GB unified memory;
// <=16K and all cloud/BYOK models preserve PiCompactionThresholds unchanged.
func PiCompactionThresholdsForModel(modelID string, contextWindow int) (reserveTokens, keepRecentTokens int) {
	if contextWindow <= 0 {
		return 0, 0
	}
	if !IsLocalPiCompactionModel(modelID) ||
		contextWindow <= piLocalSoftCompactionMinWindow {
		return PiCompactionThresholds(contextWindow)
	}
	var softTrigger int
	switch {
	case contextWindow <= piLocalSoftCompaction32KWindow:
		softTrigger = min(piLocalSoftCompaction32KTrigger, max(contextWindow/2, contextWindow-piMinCompactionReserveTokens))
	case contextWindow <= piLocalSoftCompactionMaxWindow:
		span := piLocalSoftCompactionMaxWindow - piLocalSoftCompaction32KWindow
		triggerDelta := piLocalSoftCompaction64KTrigger - piLocalSoftCompaction32KTrigger
		softTrigger = piLocalSoftCompaction32KTrigger + ((contextWindow-piLocalSoftCompaction32KWindow)*triggerDelta)/span
	case contextWindow < piLocalSoftCompaction128KWindow:
		span := piLocalSoftCompaction128KWindow - piLocalSoftCompactionMaxWindow
		triggerDelta := piLocalSoftCompaction128KTrigger - piLocalSoftCompaction64KTrigger
		softTrigger = piLocalSoftCompaction64KTrigger + ((contextWindow-piLocalSoftCompactionMaxWindow)*triggerDelta)/span
	default:
		softTrigger = piLocalSoftCompaction128KTrigger
	}
	reserveTokens = contextWindow - softTrigger
	if reserveTokens < piMinCompactionReserveTokens {
		reserveTokens = min(piMinCompactionReserveTokens, contextWindow/2)
	}
	headroom := max(0, contextWindow-reserveTokens)
	if contextWindow <= piLocalSoftCompactionMaxWindow {
		keepRecentTokens = min(max(contextWindow/8, piMinCompactionKeepRecentTokens), piLocalSoftCompactionMaxKeepRecent)
	} else {
		keepRecentTokens = min(max(headroom/4, piMinCompactionKeepRecentTokens), piLocalSoftCompactionHighMaxKeepRecent)
	}
	if maxKeep := headroom / 2; keepRecentTokens > maxKeep {
		keepRecentTokens = maxKeep
	}
	return reserveTokens, keepRecentTokens
}

type piCompactionOverride struct {
	reserveTokens    *int
	keepRecentTokens *int
}

type piCompactionSettings struct {
	enabled          *bool
	reserveTokens    *int
	keepRecentTokens *int
	modelOverrides   map[string]piCompactionOverride
}

// piEnvValue reads name from a KEY=VALUE slice, preferring an exact key match
// and falling back to a case-insensitive match for Windows environments.
func piEnvValue(env []string, name string) string {
	var fallback string
	for _, entry := range env {
		key, value, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if key == name {
			return value
		}
		if strings.EqualFold(key, name) {
			fallback = value
		}
	}
	return fallback
}

// piAgentDirFromEnv resolves Pi's managed configuration directory from
// PI_CODING_AGENT_DIR without falling back to the user's personal ~/.pi/agent.
func piAgentDirFromEnv(env []string) string {
	dir := strings.TrimSpace(piEnvValue(env, "PI_CODING_AGENT_DIR"))
	if dir == "" {
		return ""
	}
	home := piEnvValue(env, "HOME")
	if home == "" {
		home = piEnvValue(env, "USERPROFILE")
	}
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if dir == "~" {
		return home
	}
	if strings.HasPrefix(dir, "~/") || strings.HasPrefix(dir, `~\`) {
		if home != "" {
			return filepath.Join(home, dir[2:])
		}
		return dir
	}
	return dir
}

// IsManagedPiAgentDir reports whether agentDir points strictly to a
// Linger-managed Pi agent directory (<managed-root>/(pi-home|gateway-home|byok-home)/.pi/agent)
// rather than a user's personal ~/.pi/agent directory.
func IsManagedPiAgentDir(agentDir string, stateDirs ...string) bool {
	trimmed := strings.TrimSpace(agentDir)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return false
	}
	allowedRoots := piManagedAllowedRoots(stateDirs)
	if len(allowedRoots) == 0 {
		return false
	}
	clean := filepath.Clean(trimmed)
	if !piHasManagedAgentLayout(clean, allowedRoots) {
		return false
	}
	canonical, err := piCanonicalPath(clean)
	if err != nil {
		return false
	}
	return piHasManagedAgentLayout(canonical, allowedRoots)
}

func piPathKey(path string) string {
	clean := filepath.Clean(path)
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

func piPathSegmentEqual(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func piManagedAllowedRoots(stateDirs []string) map[string]struct{} {
	roots := make(map[string]struct{}, len(stateDirs)*4)
	addRoot := func(dir string) {
		if dir == "" || !filepath.IsAbs(dir) {
			return
		}
		clean := filepath.Clean(dir)
		roots[piPathKey(clean)] = struct{}{}
		if canonical, err := piCanonicalPath(clean); err == nil {
			roots[piPathKey(canonical)] = struct{}{}
		}
	}
	for _, stateDir := range stateDirs {
		trimmed := strings.TrimSpace(stateDir)
		if trimmed == "" || !filepath.IsAbs(trimmed) {
			continue
		}
		cleanState := filepath.Clean(trimmed)
		addRoot(cleanState)
		if piPathSegmentEqual(filepath.Base(cleanState), "state") {
			addRoot(filepath.Join(filepath.Dir(cleanState), "tools"))
		}
	}
	return roots
}

func piHasManagedAgentLayout(dir string, allowedRoots map[string]struct{}) bool {
	if dir == "" || !filepath.IsAbs(dir) || len(allowedRoots) == 0 {
		return false
	}
	if !piPathSegmentEqual(filepath.Base(dir), "agent") {
		return false
	}
	piDir := filepath.Dir(dir)
	if !piPathSegmentEqual(filepath.Base(piDir), ".pi") {
		return false
	}
	profileDir := filepath.Dir(piDir)
	profileBase := filepath.Base(profileDir)
	if !piPathSegmentEqual(profileBase, "pi-home") &&
		!piPathSegmentEqual(profileBase, "gateway-home") &&
		!piPathSegmentEqual(profileBase, "byok-home") {
		return false
	}
	parentDir := filepath.Dir(profileDir)
	_, ok := allowedRoots[piPathKey(parentDir)]
	return ok
}

func piCanonicalPath(path string) (string, error) {
	clean := filepath.Clean(path)
	if canonical, err := filepath.EvalSymlinks(clean); err == nil {
		return canonical, nil
	} else if !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	var suffix []string
	cur := clean
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return clean, nil
		}
		suffix = append(suffix, filepath.Base(cur))
		cur = parent
		if canonical, err := filepath.EvalSymlinks(cur); err == nil {
			parts := []string{canonical}
			for i := len(suffix) - 1; i >= 0; i-- {
				parts = append(parts, suffix[i])
			}
			return filepath.Join(parts...), nil
		} else if !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}
	}
}

// SyncPiCompactionModelOverride ensures a single "<provider>/<modelId>" entry
// under compaction.modelOverrides in a Linger-managed <agentDir>/settings.json
// matches PiCompactionThresholds(contextWindow).
func SyncPiCompactionModelOverride(agentDir, modelID string, contextWindow int, stateDirs ...string) error {
	trimmed := strings.TrimSpace(modelID)
	if !piValidOverrideModelKey(trimmed) || contextWindow <= 0 {
		return nil
	}
	return SyncPiCompactionModelOverrides(agentDir, map[string]int{trimmed: contextWindow}, stateDirs...)
}

// SyncPiCompactionModelOverrides atomically merges compaction.modelOverrides
// entries computed by PiCompactionThresholds into a Linger-managed
// <agentDir>/settings.json, preserving all existing settings and file mode 0600.
// It refuses to write to personal ~/.pi/agent or any non-managed directory.
func SyncPiCompactionModelOverrides(agentDir string, modelContextWindows map[string]int, stateDirs ...string) error {
	if !IsManagedPiAgentDir(agentDir, stateDirs...) {
		return fmt.Errorf("%w: %s", ErrUnmanagedPiAgentDir, agentDir)
	}
	updates := make(map[string]int)
	for modelID, contextWindow := range modelContextWindows {
		trimmed := strings.TrimSpace(modelID)
		if !piValidOverrideModelKey(trimmed) || contextWindow <= 0 {
			continue
		}
		updates[trimmed] = contextWindow
	}
	if len(updates) == 0 {
		return nil
	}

	cleanAgentDir := filepath.Clean(agentDir)
	settingsPath := filepath.Join(cleanAgentDir, "settings.json")
	if piSettingsOverridesUpToDate(settingsPath, updates) {
		return nil
	}

	piSettingsSyncMu.Lock()
	defer piSettingsSyncMu.Unlock()

	if err := os.MkdirAll(cleanAgentDir, 0o700); err != nil {
		return err
	}
	if !IsManagedPiAgentDir(agentDir, stateDirs...) {
		return fmt.Errorf("%w: %s", ErrUnmanagedPiAgentDir, agentDir)
	}

	unlock, err := acquirePiSettingsLock(settingsPath)
	if err != nil {
		return err
	}
	defer unlock()

	info, err := os.Lstat(settingsPath)
	if err == nil && info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: settings.json is a symlink", ErrUnmanagedPiAgentDir)
	}
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}

	root, err := piReadSettingsMapForMerge(settingsPath)
	if err != nil {
		return err
	}
	compaction, err := piEnsureNestedObject(root, "compaction")
	if err != nil {
		return err
	}
	overrides, err := piEnsureNestedObject(compaction, "modelOverrides")
	if err != nil {
		return err
	}

	changed := false
	keys := make([]string, 0, len(updates))
	for modelID := range updates {
		keys = append(keys, modelID)
	}
	sort.Strings(keys)
	for _, modelID := range keys {
		entry, err := piEnsureNestedObject(overrides, modelID)
		if err != nil {
			return err
		}
		reserveTokens, keepRecentTokens := effectivePiCompactionThresholds(modelID, updates[modelID], entry)
		if !piJSONIntEquals(entry["reserveTokens"], reserveTokens) {
			entry["reserveTokens"] = reserveTokens
			changed = true
		}
		if !piJSONIntEquals(entry["keepRecentTokens"], keepRecentTokens) {
			entry["keepRecentTokens"] = keepRecentTokens
			changed = true
		}
	}

	needsModeFix := info == nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600)
	if !changed && !needsModeFix {
		return nil
	}

	encoded, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	return piWritePrivate(settingsPath, encoded)
}

func piSettingsOverridesUpToDate(settingsPath string, updates map[string]int) bool {
	info, err := os.Lstat(settingsPath)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return false
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		return false
	}
	root, err := piReadSettingsMapForMerge(settingsPath)
	if err != nil {
		return false
	}
	compaction, ok := root["compaction"].(map[string]any)
	if !ok {
		return false
	}
	overrides, ok := compaction["modelOverrides"].(map[string]any)
	if !ok {
		return false
	}
	for modelID, contextWindow := range updates {
		entry, ok := overrides[modelID].(map[string]any)
		if !ok {
			return false
		}
		reserveTokens, keepRecentTokens := effectivePiCompactionThresholds(modelID, contextWindow, entry)
		if !piJSONIntEquals(entry["reserveTokens"], reserveTokens) || !piJSONIntEquals(entry["keepRecentTokens"], keepRecentTokens) {
			return false
		}
	}
	return true
}

// acquirePiSettingsLock coordinates settings.json writes with Pi's
// proper-lockfile directory lock (<settingsPath>.lock).
func acquirePiSettingsLock(settingsPath string) (func(), error) {
	lockPath := settingsPath + ".lock"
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
		if info, statErr := os.Lstat(lockPath); statErr == nil && info.IsDir() && time.Since(info.ModTime()) > piSettingsLockStaleAge {
			if removeErr := os.Remove(lockPath); (removeErr == nil || errors.Is(removeErr, fs.ErrNotExist)) && staleCleanups < piSettingsLockRetries {
				staleCleanups++
				continue
			}
		}
		if attempt >= piSettingsLockRetries {
			return nil, fmt.Errorf("acquire Pi settings lock %s: %w", lockPath, err)
		}
		attempt++
		time.Sleep(piSettingsLockRetryGap)
	}
}

func piValidOverrideModelKey(modelID string) bool {
	provider, id, ok := strings.Cut(modelID, "/")
	return ok && strings.TrimSpace(provider) != "" && strings.TrimSpace(id) != ""
}

func piReadSettingsMapForMerge(path string) (map[string]any, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return map[string]any{}, nil
		}
		return nil, err
	}
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return map[string]any{}, nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var root map[string]any
	if err := dec.Decode(&root); err != nil {
		return nil, fmt.Errorf("parse Pi settings.json: %w", err)
	}
	if root == nil {
		return nil, errors.New("parse Pi settings.json: root must be a JSON object")
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return nil, errors.New("parse Pi settings.json: trailing content")
	}
	return root, nil
}

func piEnsureNestedObject(parent map[string]any, key string) (map[string]any, error) {
	existing, ok := parent[key]
	if !ok || existing == nil {
		nested := map[string]any{}
		parent[key] = nested
		return nested, nil
	}
	nested, ok := existing.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("Pi settings.json field %q must be a JSON object", key)
	}
	return nested, nil
}

func piJSONIntEquals(value any, want int) bool {
	switch typed := value.(type) {
	case int:
		return typed == want
	case int64:
		return typed == int64(want)
	case json.Number:
		raw, err := json.Marshal(typed)
		if err != nil {
			return false
		}
		got, ok := piParseNonNegativeInt(raw)
		return ok && got == want
	case float64:
		return math.Trunc(typed) == typed && typed >= 0 && int(typed) == want
	default:
		return false
	}
}

// piLoadCompactionSettings snapshots Pi's global compaction settings from
// <agentDir>/settings.json once at process launch, matching Pi's startup load.
// Managed Pi always starts with --no-approve (PiRPCResourceArgs), so Pi runs
// with projectTrusted=false and ignores project <cwd>/.pi/settings.json.
func piLoadCompactionSettings(agentDir string) piCompactionSettings {
	if agentDir == "" {
		return piCompactionSettings{}
	}
	return piReadCompactionSettings(filepath.Join(agentDir, "settings.json"))
}

type piEffectiveCompactionThresholds struct {
	enabled          bool
	reserveTokens    int
	keepRecentTokens int
}

// piResolveCompactionThresholds computes Pi's effective compaction thresholds
// for modelID using Pi's SettingsManager precedence:
// modelOverrides[modelID] -> compaction -> defaults (enabled: true,
// reserveTokens: 16384, keepRecentTokens: 20000).
func piResolveCompactionThresholds(settings piCompactionSettings, modelID string) piEffectiveCompactionThresholds {
	resolved := piEffectiveCompactionThresholds{
		enabled:          true,
		reserveTokens:    piMaxCompactionReserveTokens,
		keepRecentTokens: piDefaultKeepRecentTokens,
	}
	if settings.enabled != nil {
		resolved.enabled = *settings.enabled
	}
	if settings.reserveTokens != nil {
		resolved.reserveTokens = *settings.reserveTokens
	}
	if settings.keepRecentTokens != nil {
		resolved.keepRecentTokens = *settings.keepRecentTokens
	}
	if modelID != "" {
		if override, ok := settings.modelOverrides[modelID]; ok {
			if override.reserveTokens != nil {
				resolved.reserveTokens = *override.reserveTokens
			}
			if override.keepRecentTokens != nil {
				resolved.keepRecentTokens = *override.keepRecentTokens
			}
		}
	}
	return resolved
}

// piResolveKeepRecentTokens computes Pi's effective compaction.keepRecentTokens
// from snapshotted startup settings, applying modelOverrides[modelID] ->
// compaction.keepRecentTokens -> default 20000.
func piResolveKeepRecentTokens(settings piCompactionSettings, modelID string) int {
	return piResolveCompactionThresholds(settings, modelID).keepRecentTokens
}

func piReadCompactionSettings(path string) piCompactionSettings {
	data, err := os.ReadFile(path)
	if err != nil {
		return piCompactionSettings{}
	}
	data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	var root map[string]json.RawMessage
	if err := json.Unmarshal(data, &root); err != nil {
		return piCompactionSettings{}
	}
	rawCompaction, ok := root["compaction"]
	if !ok {
		return piCompactionSettings{}
	}
	var compaction map[string]json.RawMessage
	if err := json.Unmarshal(rawCompaction, &compaction); err != nil || compaction == nil {
		return piCompactionSettings{}
	}
	var result piCompactionSettings
	if rawEnabled, ok := compaction["enabled"]; ok {
		var enabled bool
		if err := json.Unmarshal(rawEnabled, &enabled); err == nil {
			result.enabled = &enabled
		}
	}
	if rawReserve, ok := compaction["reserveTokens"]; ok {
		if value, valid := piParseNonNegativeInt(rawReserve); valid {
			result.reserveTokens = &value
		}
	}
	if rawKeep, ok := compaction["keepRecentTokens"]; ok {
		if value, valid := piParseNonNegativeInt(rawKeep); valid {
			result.keepRecentTokens = &value
		}
	}
	if rawOverrides, ok := compaction["modelOverrides"]; ok {
		var overrides map[string]json.RawMessage
		if err := json.Unmarshal(rawOverrides, &overrides); err == nil && overrides != nil {
			result.modelOverrides = make(map[string]piCompactionOverride, len(overrides))
			for modelKey, rawEntry := range overrides {
				var entry map[string]json.RawMessage
				if err := json.Unmarshal(rawEntry, &entry); err != nil || entry == nil {
					continue
				}
				var parsed piCompactionOverride
				if rawReserve, ok := entry["reserveTokens"]; ok {
					if value, valid := piParseNonNegativeInt(rawReserve); valid {
						parsed.reserveTokens = &value
					}
				}
				if rawKeep, ok := entry["keepRecentTokens"]; ok {
					if value, valid := piParseNonNegativeInt(rawKeep); valid {
						parsed.keepRecentTokens = &value
					}
				}
				if parsed.reserveTokens != nil || parsed.keepRecentTokens != nil {
					result.modelOverrides[modelKey] = parsed
				}
			}
		}
	}
	return result
}

func piParseNonNegativeInt(raw json.RawMessage) (int, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return 0, false
	}
	switch trimmed[0] {
	case '"', '{', '[', 'n', 't', 'f':
		return 0, false
	}
	var value float64
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return 0, false
	}
	if math.IsNaN(value) || math.IsInf(value, 0) || value < 0 || math.Trunc(value) != value || value > piMaxSafeJSInt || value > float64(math.MaxInt) {
		return 0, false
	}
	return int(value), true
}
