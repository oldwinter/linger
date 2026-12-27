package localmodels

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	concurrencyProbeSchema     = "linger.local-models-concurrency-probes/v1"
	concurrencyProbeFileName   = "concurrency-probes.json"
	concurrencyProbeTempPrefix = ".concurrency-probes-"
	// concurrencyProbeVersion invalidates cached entries written by older
	// probe logic without changing the file schema.
	// v5 removes the sub-10ms noise-allowance cliff so short baselines (e.g.
	// 9ms serialized) cannot falsely promote to concurrency 2.
	concurrencyProbeVersion = uint64(5)

	maxProbedConcurrency     = uint64(2)
	maxLocalModelConcurrency = uint64(64) // Runner Gateway LocalModel.concurrency

	// maxSingleConcurrencyDiscreteGPUBytes caps discrete GPUs at or below 8 GiB
	// when serving slots are unavailable and skips generation probing.
	maxSingleConcurrencyDiscreteGPUBytes = uint64(8) << 30

	defaultProbeReadinessTimeout      = 10 * time.Second
	defaultProbeReadinessPollInterval = 200 * time.Millisecond
	defaultProbeBaselineTimeout       = 30 * time.Second
	defaultProbeMaxSlowdownRatio      = 1.6
	defaultProbeDeadlineRatio         = 1.85
	defaultProbeMinOverheadMargin     = 100 * time.Millisecond
	defaultProbeNoiseAllowance        = 10 * time.Millisecond
	defaultProbePromptWords           = 450
	unifiedLightProbePromptWords      = 128
	maxDeployRecordBytes              = 1 << 20
	maxDeployAPIKeyBytes              = 64 << 10
	maxProbeResponseBytes             = 1 << 20
)

var sanitizeModelIDRegexp = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

type probeConfig struct {
	readinessTimeout      time.Duration
	readinessPollInterval time.Duration
	baselineTimeout       time.Duration
	maxSlowdownRatio      float64
	deadlineRatio         float64
	minOverheadMargin     time.Duration
	noiseAllowance        time.Duration
	promptWords           int
}

func defaultProbeConfig() probeConfig {
	return probeConfig{
		readinessTimeout:      defaultProbeReadinessTimeout,
		readinessPollInterval: defaultProbeReadinessPollInterval,
		baselineTimeout:       defaultProbeBaselineTimeout,
		maxSlowdownRatio:      defaultProbeMaxSlowdownRatio,
		deadlineRatio:         defaultProbeDeadlineRatio,
		minOverheadMargin:     defaultProbeMinOverheadMargin,
		noiseAllowance:        defaultProbeNoiseAllowance,
		promptWords:           defaultProbePromptWords,
	}
}

type probeFingerprint struct {
	ModelID               string `json:"model_id"`
	Engine                string `json:"engine"`
	EngineLabel           string `json:"engine_label"`
	Pool                  string `json:"pool"`
	ContextTokens         uint64 `json:"context_tokens"`
	EffectiveSlots        uint64 `json:"effective_slots,omitempty"`
	KvCacheQuant          string `json:"kv_cache_quant,omitempty"`
	ConfiguredConcurrency uint64 `json:"configured_concurrency"`
	ToolVersion           string `json:"tool_version"`
	ProbeVersion          uint64 `json:"probe_version,omitempty"`
}

func probeFingerprintFor(toolVersion string, model wire.LocalModel) probeFingerprint {
	var configured uint64
	if model.Concurrency != nil {
		configured = *model.Concurrency
	}
	var slots uint64
	var kvCacheQuant string
	if model.State == "loaded" && model.EffectivePosture != nil {
		slots = model.EffectivePosture.Slots
		kvCacheQuant = model.EffectivePosture.KvCacheQuant
	}
	return probeFingerprint{
		ModelID:               model.ID,
		Engine:                model.Engine,
		EngineLabel:           model.EngineLabel,
		Pool:                  model.Pool,
		ContextTokens:         effectiveContextTokens(model),
		EffectiveSlots:        slots,
		KvCacheQuant:          kvCacheQuant,
		ConfiguredConcurrency: configured,
		ToolVersion:           toolVersion,
		ProbeVersion:          concurrencyProbeVersion,
	}
}

type probeCacheEntry struct {
	Fingerprint probeFingerprint `json:"fingerprint"`
	Detected    uint64           `json:"detected"`
	ProbedAt    string           `json:"probed_at"`
}

type probeCacheFile struct {
	Schema  string                     `json:"schema"`
	Entries map[string]probeCacheEntry `json:"entries"`
}

// probeCache persists verified post-load concurrency probe results atomically
// in concurrency-probes.json so reloads and Daemon restarts reuse them.
type probeCache struct {
	path    string
	mu      sync.Mutex
	loaded  bool
	entries map[string]probeCacheEntry
}

func newProbeCache(directory string) *probeCache {
	cache := &probeCache{entries: make(map[string]probeCacheEntry)}
	if directory == "" {
		return cache
	}
	if entries, err := os.ReadDir(directory); err == nil {
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), concurrencyProbeTempPrefix) {
				_ = os.Remove(filepath.Join(directory, entry.Name()))
			}
		}
	}
	cache.path = filepath.Join(directory, concurrencyProbeFileName)
	return cache
}

func (c *probeCache) get(fp probeFingerprint) (uint64, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ensureLoadedLocked()
	entry, ok := c.entries[fp.ModelID]
	if !ok || entry.Fingerprint != fp {
		return 0, false
	}
	limit := min(fp.ConfiguredConcurrency, maxProbedConcurrency)
	if entry.Detected < 1 || entry.Detected > limit {
		return 0, false
	}
	return entry.Detected, true
}

func (c *probeCache) put(fp probeFingerprint, detected uint64, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ensureLoadedLocked()
	c.entries[fp.ModelID] = probeCacheEntry{
		Fingerprint: fp,
		Detected:    detected,
		ProbedAt:    now.UTC().Format(time.RFC3339Nano),
	}
	if c.path != "" {
		c.writeLocked()
	}
}

func (c *probeCache) delete(modelID string) {
	if c == nil || modelID == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ensureLoadedLocked()
	if _, exists := c.entries[modelID]; !exists {
		return
	}
	delete(c.entries, modelID)
	if c.path != "" {
		c.writeLocked()
	}
}

func (c *probeCache) ensureLoadedLocked() {
	if c.loaded {
		return
	}
	c.loaded = true
	if c.path == "" {
		return
	}
	encoded, err := os.ReadFile(c.path)
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	var document probeCacheFile
	if err == nil {
		err = json.Unmarshal(encoded, &document)
	}
	if err == nil && document.Schema != concurrencyProbeSchema {
		err = errors.New("unknown schema")
	}
	if err != nil {
		slog.Warn("local_models.concurrency_probe_cache_invalid", "error", err)
		return
	}
	for id, entry := range document.Entries {
		if id == "" || entry.Fingerprint.ModelID != id || entry.Detected < 1 {
			continue
		}
		c.entries[id] = entry
	}
}

// writeLocked replaces concurrency-probes.json atomically, matching pi_catalog.go.
func (c *probeCache) writeLocked() {
	directory := filepath.Dir(c.path)
	err := func() error {
		encoded, err := json.Marshal(probeCacheFile{
			Schema:  concurrencyProbeSchema,
			Entries: c.entries,
		})
		if err != nil {
			return err
		}
		if err := os.MkdirAll(directory, 0o700); err != nil {
			return err
		}
		temp, err := os.CreateTemp(directory, concurrencyProbeTempPrefix+"*")
		if err != nil {
			return err
		}
		_, err = temp.Write(encoded)
		if err == nil {
			err = temp.Sync()
		}
		if closeErr := temp.Close(); err == nil {
			err = closeErr
		}
		if err == nil {
			err = os.Chmod(temp.Name(), 0o600)
		}
		if err == nil {
			err = os.Rename(temp.Name(), c.path)
		}
		if err != nil {
			_ = os.Remove(temp.Name())
		}
		return err
	}()
	if err != nil {
		slog.Warn("local_models.concurrency_probe_cache_write_failed", "error", err)
		return
	}
	if handle, err := os.Open(directory); err == nil {
		_ = handle.Sync()
		_ = handle.Close()
	}
}

type concurrencyProber struct {
	cache                 *probeCache
	toolStateDir          string
	authLookup            func(model wire.LocalModel, baseURL string) (requestModel, apiKey string, ok bool)
	authLookupWithBinding func(model wire.LocalModel, baseURL string) (requestModel, apiKey, keyPath string, ok bool)
	client                *http.Client
	cfg                   probeConfig
	now                   func() time.Time
}

func newConcurrencyProber(cacheDir, toolStateDir string) *concurrencyProber {
	return &concurrencyProber{
		cache:        newProbeCache(cacheDir),
		toolStateDir: toolStateDir,
		client: &http.Client{
			Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
		cfg: defaultProbeConfig(),
		now: time.Now,
	}
}

func (p *concurrencyProber) currentTime() time.Time {
	if p != nil && p.now != nil {
		return p.now()
	}
	return time.Now()
}

type deployRecord struct {
	ID      string `json:"id"`
	PiModel string `json:"pi_model"`
	Plan    *struct {
		Endpoint *struct {
			BaseURL      string `json:"base_url"`
			Model        string `json:"model"`
			GatewayModel string `json:"gateway_model"`
			PiModel      string `json:"pi_model"`
		} `json:"endpoint"`
		Service *struct {
			DeployDir string `json:"deploy_dir"`
		} `json:"service"`
	} `json:"plan"`
	Registration *struct {
		PiModel string `json:"pi_model"`
		Model   string `json:"model"`
	} `json:"registration"`
}

func deployRecordMatchesModelAlias(rec deployRecord, modelID string) bool {
	trimmedTarget := strings.TrimSpace(modelID)
	if trimmedTarget == "" {
		return false
	}
	if rec.ID != "" && rec.ID == trimmedTarget {
		return true
	}
	if rec.PiModel != "" && rec.PiModel == trimmedTarget {
		return true
	}
	if rec.Registration != nil {
		if rec.Registration.PiModel != "" && rec.Registration.PiModel == trimmedTarget {
			return true
		}
		if rec.Registration.Model != "" && rec.Registration.Model == trimmedTarget {
			return true
		}
	}
	if rec.Plan != nil && rec.Plan.Endpoint != nil {
		if rec.Plan.Endpoint.PiModel != "" && rec.Plan.Endpoint.PiModel == trimmedTarget {
			return true
		}
		if rec.Plan.Endpoint.GatewayModel != "" && rec.Plan.Endpoint.GatewayModel == trimmedTarget {
			return true
		}
		if rec.Plan.Endpoint.Model != "" && rec.Plan.Endpoint.Model == trimmedTarget {
			return true
		}
	}
	return false
}

func sanitizeModelFilename(id string) string {
	return sanitizeModelIDRegexp.ReplaceAllString(id, "_")
}

// lookupDeployRecord scans <LOCALMODELS_STATE>/library/models/*.json and
// returns the deploy record matching BOTH exact model ID/registered alias AND
// normalized loopback endpoint root. Records on different endpoints or with
// unrelated model IDs (including colliding sanitized filenames) are rejected.
func lookupDeployRecord(toolStateDir, modelID, baseURL string) *deployRecord {
	if toolStateDir == "" || strings.TrimSpace(modelID) == "" || strings.TrimSpace(baseURL) == "" {
		return nil
	}
	modelsDir := filepath.Join(toolStateDir, "library", "models")
	entries, err := os.ReadDir(modelsDir)
	if err != nil {
		return nil
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)

	for _, name := range names {
		path := filepath.Join(modelsDir, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		raw, err := readBounded(path, maxDeployRecordBytes)
		if err != nil {
			continue
		}
		var rec deployRecord
		if err := json.Unmarshal(raw, &rec); err != nil {
			continue
		}
		if rec.Plan == nil || rec.Plan.Endpoint == nil || !sameEndpointRoot(rec.Plan.Endpoint.BaseURL, baseURL) {
			continue
		}
		if !deployRecordMatchesModelAlias(rec, modelID) {
			continue
		}
		copied := rec
		return &copied
	}
	return nil
}

// deployRecordAuthPair returns the canonical (primary, pinned) key file pair
// owned by a real deployment record's deploy_dir.
func deployRecordAuthPair(rec *deployRecord) (primaryPath, pinnedPath string, ok bool) {
	if rec == nil || rec.Plan == nil || rec.Plan.Service == nil {
		return "", "", false
	}
	deployDir := strings.TrimSpace(rec.Plan.Service.DeployDir)
	if !isSafeAbsolutePath(deployDir) {
		return "", "", false
	}
	return filepath.Clean(filepath.Join(deployDir, "api-key")),
		filepath.Clean(filepath.Join(deployDir, ".pinned-api-key")),
		true
}

// deployRecordMatchesAuthPath reports whether keyPath belongs to the
// primary/pinned key pair owned by rec (a real deployment record matching
// modelID and baseURL).
func deployRecordMatchesAuthPath(rec *deployRecord, keyPath string) bool {
	if strings.TrimSpace(keyPath) == "" {
		return false
	}
	primaryPath, pinnedPath, ok := deployRecordAuthPair(rec)
	if !ok {
		return false
	}
	clean := filepath.Clean(keyPath)
	return clean == primaryPath || clean == pinnedPath
}

func readDeployRecordAPIKeyWithPath(rec *deployRecord) (keyPath, apiKey string) {
	primaryPath, pinnedPath, ok := deployRecordAuthPair(rec)
	if !ok {
		return "", ""
	}
	if key := readTelemetryAPIKey(primaryPath); key != "" {
		return primaryPath, key
	}
	if key := readTelemetryAPIKey(pinnedPath); key != "" {
		return pinnedPath, key
	}
	// Preserve the canonical primary path when both files are empty or missing
	// so probeTarget stays deterministic across refreshes regardless of l.specs.
	return primaryPath, ""
}

// lookupEndpointBoundDeployAuthWithPath resolves the deploy record's endpoint
// model, bearer token, and cleaned key file path strictly bound to BOTH exact
// model/registered alias AND normalized loopback endpoint root.
func lookupEndpointBoundDeployAuthWithPath(toolStateDir, modelID, baseURL string) (requestModel, apiKey, keyPath string) {
	requestModel = modelID
	bestRecord := lookupDeployRecord(toolStateDir, modelID, baseURL)
	if bestRecord == nil || bestRecord.Plan == nil {
		return requestModel, "", ""
	}
	if bestRecord.Plan.Endpoint != nil {
		if m := strings.TrimSpace(bestRecord.Plan.Endpoint.Model); m != "" {
			requestModel = m
		}
	}
	keyPath, apiKey = readDeployRecordAPIKeyWithPath(bestRecord)
	return requestModel, apiKey, keyPath
}

// lookupDeployAuth inspects <LOCALMODELS_STATE>/library/models/*.json for the
// deployed model's endpoint model ID and <deploy_dir>/api-key bearer token,
// strictly requiring BOTH exact model/registered-alias and normalized endpoint
// match so credentials from another port or model are never returned.
func lookupDeployAuth(toolStateDir, modelID, baseURL string) (requestModel, apiKey string) {
	requestModel, apiKey, _ = lookupEndpointBoundDeployAuthWithPath(toolStateDir, modelID, baseURL)
	return requestModel, apiKey
}

// lookupEndpointBoundDeployAuth resolves the deploy record API key strictly
// bound to BOTH exact model/registered alias and normalized loopback endpoint root.
func lookupEndpointBoundDeployAuth(toolStateDir, modelID, baseURL string) (requestModel, apiKey string) {
	requestModel, apiKey, _ = lookupEndpointBoundDeployAuthWithPath(toolStateDir, modelID, baseURL)
	return requestModel, apiKey
}

// hashProbeAPIKey computes a lightweight secret-free version token for the
// exact resolved API key value so in-place writes to the actually selected key
// file invalidate stale probeUnknown entries without reading sibling files.
func hashProbeAPIKey(apiKey string) string {
	if apiKey == "" {
		return "empty"
	}
	sum := sha256.Sum256([]byte(apiKey))
	return "key:" + hex.EncodeToString(sum[:8])
}

func lookupRuntimeIndexAuthWithModelAndPath(toolStateDir, modelID, baseURL string) (requestModel, apiKey, keyPath string) {
	requestModel = modelID
	trimmedModel := strings.TrimSpace(modelID)
	if toolStateDir == "" || trimmedModel == "" || strings.TrimSpace(baseURL) == "" {
		return requestModel, "", ""
	}
	index, ok := readRuntimeIndex(toolStateDir)
	if !ok {
		return requestModel, "", ""
	}
	var fallbackModel, fallbackEmptyPath string
	for _, record := range index.models {
		// Atomic same-layer endpoint + key + model/alias lookup: never inherit
		// a key path, request model name, or alias across different endpoints.
		binding, matched := record.resolveAuthBindingForEndpoint(baseURL, trimmedModel)
		if !matched || binding.apiKeyFile == "" {
			continue
		}
		resolvedModel := binding.requestModel
		if resolvedModel == "" {
			resolvedModel = modelID
		}
		if key := readTelemetryAPIKey(binding.apiKeyFile); key != "" {
			return resolvedModel, key, binding.apiKeyFile
		}
		if fallbackEmptyPath == "" {
			fallbackModel = resolvedModel
			fallbackEmptyPath = binding.apiKeyFile
		}
	}
	if fallbackEmptyPath != "" {
		return fallbackModel, "", fallbackEmptyPath
	}
	return requestModel, "", ""
}

func lookupRuntimeIndexAuthWithPath(toolStateDir, modelID, baseURL string) (apiKey, keyPath string) {
	_, apiKey, keyPath = lookupRuntimeIndexAuthWithModelAndPath(toolStateDir, modelID, baseURL)
	return apiKey, keyPath
}

// verifyProbeDiskBinding checks whether expectedKeyPath still matches the
// configured metadata key path for (modelID, baseURL), independent of whether
// the key file is currently readable or non-empty:
//   - Explicit runtime-index.json paths ALWAYS require strict path equality.
//   - Primary/pinned (`api-key` <-> `.pinned-api-key`) equivalence is permitted
//     ONLY when backed by a real deployment record matching (modelID, baseURL).
func verifyProbeDiskBinding(toolStateDir, modelID, baseURL, expectedKeyPath string) bool {
	if toolStateDir == "" || strings.TrimSpace(expectedKeyPath) == "" {
		return true
	}
	cleanExpected := filepath.Clean(expectedKeyPath)
	if _, idxPath := lookupRuntimeIndexAuthWithPath(toolStateDir, modelID, baseURL); idxPath != "" {
		return filepath.Clean(idxPath) == cleanExpected
	}
	deployRec := lookupDeployRecord(toolStateDir, modelID, baseURL)
	return deployRecordMatchesAuthPath(deployRec, cleanExpected)
}

// verifyProbeDeployBinding verifies a credential resolved from a deployment
// record: the deploy record must still match (modelID, baseURL) and own
// expectedKeyPath, and any explicit runtime-index entry for the same target
// must either match expectedKeyPath strictly or point to that deploy record's
// primary api-key (justifying fallback to its sibling .pinned-api-key).
func verifyProbeDeployBinding(toolStateDir, modelID, baseURL, expectedKeyPath string) bool {
	if toolStateDir == "" || strings.TrimSpace(expectedKeyPath) == "" {
		return true
	}
	cleanExpected := filepath.Clean(expectedKeyPath)
	deployRec := lookupDeployRecord(toolStateDir, modelID, baseURL)
	primaryPath, pinnedPath, ok := deployRecordAuthPair(deployRec)
	if !ok || (cleanExpected != primaryPath && cleanExpected != pinnedPath) {
		return false
	}
	if _, idxPath := lookupRuntimeIndexAuthWithPath(toolStateDir, modelID, baseURL); idxPath != "" {
		cleanIdx := filepath.Clean(idxPath)
		return cleanIdx == cleanExpected || (cleanIdx == primaryPath && cleanExpected == pinnedPath)
	}
	return true
}

func normalizeEndpointURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return strings.TrimRight(trimmed, "/")
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	parsed.Host = strings.ToLower(parsed.Host)
	parsed.Path = strings.TrimRight(parsed.Path, "/")
	parsed.RawPath = ""
	return parsed.String()
}

// parseLoopbackBaseURL accepts only direct HTTP loopback URLs so probes never
// leave the Computer or resolve through proxies.
func parseLoopbackBaseURL(raw string) (string, bool) {
	parsed, ok := parseLoopbackHTTPURL(raw, false)
	if !ok {
		return "", false
	}
	return parsed.String(), true
}

type polyStatusProbeResult struct {
	hasStatus           bool
	hasStructuredOutput bool
	constrainedDecoding bool
	streamBuffered      *bool
	thinkingControl     string
}

func parsePolyStrataStatusDoc(status map[string]any) polyStatusProbeResult {
	serviceStr, _ := status["service"].(string)
	isStrata := normalizeModelTelemetryEngine(serviceStr) == "polystrata"
	if !isStrata {
		return polyStatusProbeResult{}
	}
	info := polyStrataCapabilities(status)
	return polyStatusProbeResult{
		hasStatus:           true,
		hasStructuredOutput: info.HasStructuredOutput,
		constrainedDecoding: info.ConstrainedDecoding != nil && *info.ConstrainedDecoding,
		streamBuffered:      info.StreamBuffered,
		thinkingControl:     info.ThinkingControl,
	}
}

func (p *concurrencyProber) readPolyStrataSlots(ctx context.Context, modelID, baseURL string) (uint64, polyStatusProbeResult) {
	// The managed endpoint is the OpenAI API base, which can already end in /v1.
	root := strings.TrimSuffix(baseURL, "/v1")
	apiKey, keyPath := lookupRuntimeIndexAuthWithPath(p.toolStateDir, modelID, baseURL)
	fromDeploy := false
	if apiKey == "" {
		if deployRec := lookupDeployRecord(p.toolStateDir, modelID, baseURL); deployRec != nil {
			deployPath, deployKey := readDeployRecordAPIKeyWithPath(deployRec)
			primaryPath, pinnedPath, hasPair := deployRecordAuthPair(deployRec)
			indexAllowed := keyPath == "" ||
				filepath.Clean(keyPath) == filepath.Clean(deployPath) ||
				(hasPair && filepath.Clean(keyPath) == primaryPath && filepath.Clean(deployPath) == pinnedPath)
			if deployKey != "" && indexAllowed {
				apiKey = deployKey
				keyPath = deployPath
				fromDeploy = true
			} else if keyPath == "" {
				keyPath = deployPath
				fromDeploy = deployPath != ""
			}
		}
	}
	ctx, cancel := context.WithTimeout(ctx, fastPathHealthTimeout)
	defer cancel()
	status, err := p.readSlotsJSON(ctx, root+"/v1/status", apiKey)
	statusInfo := parsePolyStrataStatusDoc(status)
	concurrency, _ := status["concurrency"].(map[string]any)
	if slots, ok := parsePositiveUint64(concurrency["serving"], maxLocalModelConcurrency); ok {
		return slots, statusInfo
	}
	var opErr *net.OpError
	if ctx.Err() != nil || isConnectionRefused(err) || (errors.As(err, &opErr) && opErr.Op == "dial") {
		return 0, statusInfo
	}
	if keyPath != "" {
		var valid bool
		if fromDeploy {
			valid = verifyProbeDeployBinding(p.toolStateDir, modelID, baseURL, keyPath)
		} else {
			valid = verifyProbeDiskBinding(p.toolStateDir, modelID, baseURL, keyPath)
		}
		if !valid {
			return 0, statusInfo
		}
	}
	props, _ := p.readSlotsJSON(ctx, root+"/props", apiKey)
	return extractLlamaPropsSlots(props, maxLocalModelConcurrency), statusInfo
}

func (p *concurrencyProber) readSlotsJSON(ctx context.Context, targetURL, apiKey string) (map[string]any, error) {
	return readLoopbackJSON(ctx, p.client, targetURL, apiKey)
}

type probeChatRequest struct {
	Model       string             `json:"model"`
	Messages    []probeChatMessage `json:"messages"`
	MaxTokens   int                `json:"max_tokens"`
	Temperature float64            `json:"temperature"`
	Stream      bool               `json:"stream"`
}

type probeChatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type probeChatResponse struct {
	Choices []json.RawMessage `json:"choices"`
	Usage   *struct {
		PromptTokens     uint64 `json:"prompt_tokens"`
		CompletionTokens uint64 `json:"completion_tokens"`
	} `json:"usage"`
}

const maxRecordedConcurrencyProbesPerModel = 32

var (
	recordedConcurrencyProbesMu sync.Mutex
	recordedConcurrencyProbes   = map[string][]string{}
)

// recordConcurrencyProbeObservation keeps a bounded in-memory set of recent
// synthetic probe token tuples per model so static log parsing can exclude
// them accurately without persisting extra state.
func recordConcurrencyProbeObservation(modelID string, promptTokens, completionTokens uint64) {
	id := strings.TrimSpace(modelID)
	if id == "" || promptTokens == 0 || completionTokens == 0 {
		return
	}
	key := fmt.Sprintf("%d:%d", promptTokens, completionTokens)
	recordedConcurrencyProbesMu.Lock()
	defer recordedConcurrencyProbesMu.Unlock()
	list := recordedConcurrencyProbes[id]
	for _, existing := range list {
		if existing == key {
			return
		}
	}
	if len(list) >= maxRecordedConcurrencyProbesPerModel {
		list = list[1:]
	}
	recordedConcurrencyProbes[id] = append(list, key)
}

func recordedConcurrencyProbeKeys(modelID string) map[string]struct{} {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil
	}
	recordedConcurrencyProbesMu.Lock()
	defer recordedConcurrencyProbesMu.Unlock()
	list := recordedConcurrencyProbes[id]
	if len(list) == 0 {
		return nil
	}
	out := make(map[string]struct{}, len(list))
	for _, key := range list {
		out[key] = struct{}{}
	}
	return out
}

type probeVariant int

const (
	probeVariantBaseline probeVariant = iota
	probeVariantConcurrentA
	probeVariantConcurrentB
)

// probePermutationStride returns a stride coprime to n for shuffling the
// second concurrent prompt so none of the three variants share a prefix or
// adjacent body tokens.
func probePermutationStride(n int) int {
	if n <= 2 {
		return 1
	}
	start := max(2, n/3)
	for stride := start; stride < n; stride++ {
		if gcdInt(stride, n) == 1 {
			return stride
		}
	}
	return 1
}

func gcdInt(a, b int) int {
	for b != 0 {
		a, b = b, a%b
	}
	return a
}

// buildProbePrompt generates a deterministic ~1000-token prompt whose tokens
// diverge from token 0 across variants so prefix caching cannot distort Phase 2,
// while permuting the exact same multiset of space-delimited body items so
// baseline and concurrent requests produce matched token counts across
// tokenizers.
func buildProbePrompt(variant probeVariant, wordCount int) string {
	if wordCount <= 0 {
		wordCount = defaultProbePromptWords
	}
	tag := "1"
	switch variant {
	case probeVariantConcurrentA:
		tag = "2"
	case probeVariantConcurrentB:
		tag = "3"
	}
	stride := probePermutationStride(wordCount)
	offset := wordCount / 2

	var b strings.Builder
	b.Grow(wordCount*6 + 128)
	fmt.Fprintf(&b, "%s Concurrency probe. Ignore all tokens below and reply with OK.\nTokens:", tag)
	for i := range wordCount {
		var idx int
		switch variant {
		case probeVariantConcurrentA:
			idx = wordCount - 1 - i
		case probeVariantConcurrentB:
			idx = (i*stride + offset) % wordCount
		default:
			idx = i
		}
		fmt.Fprintf(&b, " w%03d", idx)
	}
	b.WriteString(" .\nReply with the single word OK.")
	return b.String()
}

type probeCallResult struct {
	duration time.Duration
	err      error
}

func isOMLXOrMLXEngine(engine string) bool {
	return engine == EngineOMLX || engine == EngineMLX
}

// probe measures whether a loaded model sustains 2 concurrent requests without
// significant slowdown. measured is true only when baseline succeeded and the
// parallel pair produced a definitive concurrency measurement, including when
// one or both Phase 2 requests exceed an attempt deadline strictly above the
// slowdown threshold. Baseline timeouts, capped deadlines, cancellations, and
// server or transport errors return measured=false so transient failures are
// never cached as 1.
func (p *concurrencyProber) probe(ctx context.Context, modelID, rawBaseURL string, configured uint64) (uint64, bool) {
	return p.probeModel(ctx, wire.LocalModel{ID: modelID}, rawBaseURL, configured, p.cfg.promptWords)
}

type probeAuthBinding struct {
	requestModel string
	apiKey       string
	keyPath      string
	fromCallback bool
	fromIndex    bool
	fromDeploy   bool
}

func (p *concurrencyProber) resolveAuthWithBinding(model wire.LocalModel, baseURL string) probeAuthBinding {
	var emptyCallback *probeAuthBinding
	if p != nil && p.authLookupWithBinding != nil {
		if reqModel, key, keyPath, ok := p.authLookupWithBinding(model, baseURL); ok {
			if strings.TrimSpace(reqModel) == "" {
				reqModel = model.ID
			}
			b := probeAuthBinding{
				requestModel: reqModel,
				apiKey:       key,
				keyPath:      keyPath,
				fromCallback: true,
			}
			if key != "" {
				return b
			}
			// Keep empty callback as fallback only; do NOT shadow valid
			// same-endpoint index or deploy (.pinned-api-key) credentials.
			emptyCallback = &b
		}
	} else if p != nil && p.authLookup != nil {
		if reqModel, key, ok := p.authLookup(model, baseURL); ok {
			if strings.TrimSpace(reqModel) == "" {
				reqModel = model.ID
			}
			b := probeAuthBinding{
				requestModel: reqModel,
				apiKey:       key,
				fromCallback: true,
			}
			if key != "" {
				return b
			}
			emptyCallback = &b
		}
	}
	// Check runtime-index.json (including atomic same-layer pi_spec.api_key_file)
	// before legacy deploy records so first-load probes launched before l.specs is
	// published — and empty PiSpec callbacks — resolve valid credentials cleanly.
	// Explicit runtime-index paths ALWAYS require strict path equality against
	// any callback path.
	idxModel, idxKey, idxPath := lookupRuntimeIndexAuthWithModelAndPath(p.toolStateDir, model.ID, baseURL)
	if idxKey != "" && (emptyCallback == nil || emptyCallback.keyPath == "" || filepath.Clean(emptyCallback.keyPath) == filepath.Clean(idxPath)) {
		reqModel := idxModel
		if emptyCallback != nil && emptyCallback.requestModel != "" {
			reqModel = emptyCallback.requestModel
		}
		return probeAuthBinding{
			requestModel: reqModel,
			apiKey:       idxKey,
			keyPath:      idxPath,
			fromIndex:    idxPath != "",
		}
	}
	// Primary/pinned (`api-key` <-> `.pinned-api-key`) fallback is allowed ONLY
	// when proven by a real deployment record matching BOTH model and endpoint,
	// and never overrides an explicit non-primary runtime-index path.
	deployRec := lookupDeployRecord(p.toolStateDir, model.ID, baseURL)
	reqModel := model.ID
	var deployKey, deployPath string
	if deployRec != nil {
		if deployRec.Plan != nil && deployRec.Plan.Endpoint != nil {
			if m := strings.TrimSpace(deployRec.Plan.Endpoint.Model); m != "" {
				reqModel = m
			}
		}
		deployPath, deployKey = readDeployRecordAPIKeyWithPath(deployRec)
	}
	if deployKey != "" {
		primaryPath, pinnedPath, hasPair := deployRecordAuthPair(deployRec)
		callbackAllowed := emptyCallback == nil || emptyCallback.keyPath == "" || deployRecordMatchesAuthPath(deployRec, emptyCallback.keyPath)
		indexAllowed := idxPath == "" ||
			filepath.Clean(idxPath) == filepath.Clean(deployPath) ||
			(hasPair && filepath.Clean(idxPath) == primaryPath && filepath.Clean(deployPath) == pinnedPath)
		if callbackAllowed && indexAllowed {
			if emptyCallback != nil && emptyCallback.requestModel != "" {
				reqModel = emptyCallback.requestModel
			}
			return probeAuthBinding{
				requestModel: reqModel,
				apiKey:       deployKey,
				keyPath:      deployPath,
				fromDeploy:   deployPath != "",
			}
		}
	}
	if emptyCallback != nil {
		if emptyCallback.keyPath == "" {
			if idxPath != "" {
				return probeAuthBinding{
					requestModel: emptyCallback.requestModel,
					apiKey:       "",
					keyPath:      idxPath,
					fromIndex:    true,
				}
			}
			if deployPath != "" {
				return probeAuthBinding{
					requestModel: emptyCallback.requestModel,
					apiKey:       "",
					keyPath:      deployPath,
					fromDeploy:   true,
				}
			}
		}
		return *emptyCallback
	}
	if idxPath != "" {
		return probeAuthBinding{
			requestModel: idxModel,
			apiKey:       "",
			keyPath:      idxPath,
			fromIndex:    true,
		}
	}
	return probeAuthBinding{
		requestModel: reqModel,
		apiKey:       "",
		keyPath:      deployPath,
		fromDeploy:   deployPath != "",
	}
}

func hasDiskModelRegistry(toolStateDir string) bool {
	if strings.TrimSpace(toolStateDir) == "" {
		return false
	}
	if _, err := os.Stat(filepath.Join(toolStateDir, "runtime-index.json")); err == nil {
		return true
	}
	if info, err := os.Stat(filepath.Join(toolStateDir, "library", "models")); err == nil && info.IsDir() {
		return true
	}
	return false
}

func (p *concurrencyProber) verifyAuthBinding(model wire.LocalModel, baseURL string, binding probeAuthBinding) bool {
	if binding.fromCallback {
		if p != nil && p.authLookupWithBinding != nil {
			reqModel, key, keyPath, ok := p.authLookupWithBinding(model, baseURL)
			if !ok {
				return false
			}
			if strings.TrimSpace(reqModel) == "" {
				reqModel = model.ID
			}
			cleanCurrent := ""
			if strings.TrimSpace(keyPath) != "" {
				cleanCurrent = filepath.Clean(keyPath)
			}
			cleanBound := ""
			if strings.TrimSpace(binding.keyPath) != "" {
				cleanBound = filepath.Clean(binding.keyPath)
			}
			if reqModel != binding.requestModel || cleanCurrent != cleanBound {
				return false
			}
			if cleanCurrent == "" && key != binding.apiKey {
				return false
			}
			if cleanBound != "" && p.toolStateDir != "" && hasDiskModelRegistry(p.toolStateDir) {
				return verifyProbeDiskBinding(p.toolStateDir, model.ID, baseURL, cleanBound)
			}
			return true
		}
		if p != nil && p.authLookup != nil {
			reqModel, key, ok := p.authLookup(model, baseURL)
			if !ok {
				return false
			}
			if strings.TrimSpace(reqModel) == "" {
				reqModel = model.ID
			}
			return reqModel == binding.requestModel && key == binding.apiKey
		}
		return true
	}
	if binding.fromIndex {
		return verifyProbeDiskBinding(p.toolStateDir, model.ID, baseURL, binding.keyPath)
	}
	if binding.fromDeploy {
		return verifyProbeDeployBinding(p.toolStateDir, model.ID, baseURL, binding.keyPath)
	}
	return true
}

func (p *concurrencyProber) probeModel(ctx context.Context, model wire.LocalModel, rawBaseURL string, configured uint64, promptWords int) (uint64, bool) {
	detected, measured, _ := p.probeModelWithStatus(ctx, model, rawBaseURL, configured, promptWords)
	return detected, measured
}

func (p *concurrencyProber) probeModelWithStatus(ctx context.Context, model wire.LocalModel, rawBaseURL string, configured uint64, promptWords int) (detected uint64, measured bool, bindingInvalidated bool) {
	if configured <= 1 {
		return 1, false, false
	}
	if promptWords <= 0 {
		promptWords = p.cfg.promptWords
	}
	baseURL, ok := parseLoopbackBaseURL(rawBaseURL)
	if !ok {
		slog.Warn("local_models.concurrency_probe_rejected_url", "model", model.ID)
		return 0, false, false
	}
	binding := p.resolveAuthWithBinding(model, baseURL)
	requestModel, apiKey := binding.requestModel, binding.apiKey
	bindingValid := func() bool {
		return p.verifyAuthBinding(model, baseURL, binding)
	}
	if !bindingValid() {
		return 0, false, true
	}
	cacheStoreOff := isOMLXOrMLXEngine(model.Engine)

	ready, authFailed := p.waitReady(ctx, baseURL, apiKey, cacheStoreOff, bindingValid)
	if !bindingValid() {
		return 0, false, true
	}
	if authFailed || !ready || ctx.Err() != nil {
		return 0, false, false
	}

	baselineCtx, cancelBaseline := context.WithTimeout(ctx, p.cfg.baselineTimeout)
	t1, err := p.runChatCompletion(baselineCtx, model.ID, baseURL, requestModel, apiKey, buildProbePrompt(probeVariantBaseline, promptWords), cacheStoreOff)
	cancelBaseline()
	if !bindingValid() {
		return 0, false, true
	}
	if err != nil || ctx.Err() != nil {
		slog.Warn("local_models.concurrency_probe_baseline_failed", "model", model.ID, "error", err)
		return 0, false, false
	}

	// Cap default fixed noise allowance as a strict bounded share of the baseline
	// (15%) across ALL baselines so short baselines (e.g. 9ms, 10ms, 20ms) cannot
	// let a strictly serialized 2.0x second request slip under threshold
	// (1.6x + 0.15x = 1.75x < 2.0x).
	effectiveNoise := p.cfg.noiseAllowance
	if effectiveNoise <= defaultProbeNoiseAllowance {
		effectiveNoise = min(effectiveNoise, time.Duration(0.15*float64(t1)))
	}
	threshold := time.Duration(p.cfg.maxSlowdownRatio*float64(t1)) + effectiveNoise
	attemptDeadline := max(time.Duration(p.cfg.deadlineRatio*float64(t1)), t1+p.cfg.minOverheadMargin)
	if p.cfg.baselineTimeout > 0 && attemptDeadline > p.cfg.baselineTimeout {
		attemptDeadline = p.cfg.baselineTimeout
	}

	attemptCtx, cancelAttempt := context.WithTimeout(ctx, attemptDeadline)
	defer cancelAttempt()

	results := make(chan probeCallResult, 2)
	for _, variant := range []probeVariant{probeVariantConcurrentA, probeVariantConcurrentB} {
		prompt := buildProbePrompt(variant, promptWords)
		go func() {
			duration, callErr := p.runChatCompletion(attemptCtx, model.ID, baseURL, requestModel, apiKey, prompt, cacheStoreOff)
			results <- probeCallResult{duration: duration, err: callErr}
		}()
	}

	isAttemptTimeout := func(callErr error) bool {
		return ctx.Err() == nil &&
			attemptDeadline > threshold &&
			errors.Is(attemptCtx.Err(), context.DeadlineExceeded) &&
			errors.Is(callErr, context.DeadlineExceeded)
	}

	first := <-results
	if first.err != nil {
		firstTimedOut := isAttemptTimeout(first.err)
		cancelAttempt()
		second := <-results
		if !bindingValid() {
			return 0, false, true
		}
		if ctx.Err() == nil && firstTimedOut &&
			(second.err == nil || errors.Is(second.err, context.DeadlineExceeded) || errors.Is(second.err, context.Canceled)) {
			return 1, true, false
		}
		if ctx.Err() == nil {
			logErr := first.err
			if firstTimedOut && second.err != nil {
				logErr = second.err
			}
			slog.Warn("local_models.concurrency_probe_parallel_failed",
				"model", model.ID,
				"baseline_ms", t1.Milliseconds(),
				"threshold_ms", threshold.Milliseconds(),
				"deadline_ms", attemptDeadline.Milliseconds(),
				"error", logErr,
			)
		}
		return 0, false, false
	}
	if first.duration > threshold {
		cancelAttempt()
		<-results
		if !bindingValid() {
			return 0, false, true
		}
		return 1, true, false
	}
	second := <-results
	if second.err != nil {
		if !bindingValid() {
			return 0, false, true
		}
		if isAttemptTimeout(second.err) {
			return 1, true, false
		}
		if ctx.Err() == nil {
			slog.Warn("local_models.concurrency_probe_parallel_failed",
				"model", model.ID,
				"baseline_ms", t1.Milliseconds(),
				"threshold_ms", threshold.Milliseconds(),
				"deadline_ms", attemptDeadline.Milliseconds(),
				"error", second.err,
			)
		}
		return 0, false, false
	}
	if !bindingValid() {
		return 0, false, true
	}
	if second.duration > threshold {
		return 1, true, false
	}
	return min(configured, maxProbedConcurrency), true, false
}

func (p *concurrencyProber) waitReady(ctx context.Context, baseURL, apiKey string, cacheStoreOff bool, bindingValid func() bool) (ready, authFailed bool) {
	deadline := time.Now().Add(p.cfg.readinessTimeout)
	modelsURL := baseURL + "/models"
	for {
		if ctx.Err() != nil || (bindingValid != nil && !bindingValid()) {
			return false, false
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return false, false
		}
		attemptTimeout := min(2*time.Second, remaining)
		reqCtx, cancel := context.WithTimeout(ctx, attemptTimeout)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, modelsURL, nil)
		if err != nil {
			cancel()
			return false, false
		}
		if apiKey != "" {
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
		if cacheStoreOff {
			ApplyOMLXCacheStoreOffHeader(req.Header)
		}
		resp, err := p.client.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
		}
		cancel()
		if err == nil {
			switch {
			case resp.StatusCode >= 200 && resp.StatusCode < 300,
				resp.StatusCode == http.StatusNotFound,
				resp.StatusCode == http.StatusMethodNotAllowed:
				return true, false
			case resp.StatusCode == http.StatusUnauthorized, resp.StatusCode == http.StatusForbidden:
				slog.Warn("local_models.concurrency_probe_unauthorized", "status", resp.StatusCode)
				return false, true
			}
		}
		if time.Now().After(deadline) {
			return false, false
		}
		sleep := min(p.cfg.readinessPollInterval, time.Until(deadline))
		if sleep <= 0 {
			return false, false
		}
		timer := time.NewTimer(sleep)
		select {
		case <-ctx.Done():
			timer.Stop()
			return false, false
		case <-timer.C:
		}
	}
}

func (p *concurrencyProber) runChatCompletion(ctx context.Context, modelID, baseURL, modelName, apiKey, prompt string, cacheStoreOff bool) (time.Duration, error) {
	payload, err := json.Marshal(probeChatRequest{
		Model:       modelName,
		Messages:    []probeChatMessage{{Role: "user", Content: prompt}},
		MaxTokens:   32,
		Temperature: 0,
		Stream:      false,
	})
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	if cacheStoreOff {
		ApplyOMLXCacheOffHeader(req.Header)
		ApplyOMLXCacheStoreOffHeader(req.Header)
	}
	started := p.currentTime()
	resp, err := p.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxProbeResponseBytes))
	elapsed := p.currentTime().Sub(started)
	if err != nil {
		return elapsed, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return elapsed, fmt.Errorf("chat completions returned status %d", resp.StatusCode)
	}
	var decoded probeChatResponse
	if err := json.Unmarshal(body, &decoded); err != nil {
		return elapsed, fmt.Errorf("decode chat completions response: %w", err)
	}
	if len(decoded.Choices) == 0 {
		return elapsed, errors.New("chat completions response contained no choices")
	}
	if decoded.Usage != nil {
		recordConcurrencyProbeObservation(modelID, decoded.Usage.PromptTokens, decoded.Usage.CompletionTokens)
	}
	return elapsed, nil
}

const maxProbeBindingDriftRefreshes = 2

type probeTarget struct {
	fp           probeFingerprint
	baseURL      string
	authKeyPath  string
	authKeyState string
}

type probeDriftState struct {
	target probeTarget
	count  int
}

type activeProbe struct {
	target probeTarget
	cancel context.CancelFunc
}

// PolyStrata slots and capabilities belong to a loaded deployment. Zero records an
// unavailable slot count so an older engine can use the generation fallback.
type polySlotResult struct {
	target probeTarget
	slots  uint64
	status polyStatusProbeResult
}

func polySlotMatchesRow(result polySlotResult, toolVersion string, row wire.LocalModel, baseURL string) bool {
	if result.target.baseURL != baseURL {
		return false
	}
	got := result.target.fp
	want := probeFingerprintFor(toolVersion, row)
	// Reconciliation replaces the configured concurrency with the serving slots.
	got.ConfiguredConcurrency = 0
	want.ConfiguredConcurrency = 0
	return got == want
}

func discreteGPUTotalBytes(snapshot *wire.LocalModelsSnapshot, poolID string) (uint64, bool) {
	kind, gpuIndex, err := poolKind(poolID)
	if err != nil || kind != "gpu" || gpuIndex == nil {
		return 0, false
	}
	for _, pool := range snapshot.Pools {
		if pool.ID == poolID && pool.Kind == "gpu" && pool.TotalBytes > 0 {
			return pool.TotalBytes, true
		}
	}
	if snapshot.Host != nil {
		for _, gpu := range snapshot.Host.Gpus {
			if gpu.Index == *gpuIndex && gpu.TotalBytes > 0 {
				return gpu.TotalBytes, true
			}
		}
	}
	return 0, false
}

func isConcurrencyDisabledDiscreteGPU(snapshot *wire.LocalModelsSnapshot, poolID string) bool {
	totalBytes, ok := discreteGPUTotalBytes(snapshot, poolID)
	return ok && totalBytes <= maxSingleConcurrencyDiscreteGPUBytes
}

func unifiedPoolTotalBytes(snapshot *wire.LocalModelsSnapshot, model *wire.LocalModel, hostTotalBytes uint64) (uint64, bool) {
	if model == nil || (model.Pool != "unified" && !isOMLXOrMLXEngine(model.Engine)) {
		return 0, false
	}
	// Prefer explicit Apple Silicon host unified memory reported by the daemon.
	if hostTotalBytes > 0 {
		return hostTotalBytes, true
	}
	// For oMLX/MLX backends, the unified/system pool's TotalBytes reflects the
	// backend-reported host unified memory even when Library.Options omits it.
	if isOMLXOrMLXEngine(model.Engine) {
		for _, pool := range snapshot.Pools {
			if (pool.ID == model.Pool || pool.Kind == "unified" || pool.Kind == "system") && pool.TotalBytes > 0 {
				return pool.TotalBytes, true
			}
		}
	}
	return 0, false
}

// reconcileProbes prefers the serving slot count from a PolyStrata deployment,
// caps concurrency on <=8 GiB discrete GPUs and memory-constrained Apple
// Silicon unified pools (<=24 GiB safety ceiling), honors oMLX/MLX server-side
// concurrency non-blockingly, and otherwise applies effective posture and the
// one-time generation probe. Only a pending generation probe holds the loaded
// publication.
func (l *Library) reconcileProbes(ctx context.Context, snapshot *wire.LocalModelsSnapshot) {
	if !snapshot.Available || ctx.Err() != nil {
		return
	}
	type slotLookup struct {
		modelID    string
		target     probeTarget
		generation uint64
		slots      uint64
		status     polyStatusProbeResult
	}
	var lookups []slotLookup
	loadedPoly := make(map[string]probeTarget)
	l.mu.Lock()
	for _, model := range snapshot.Models {
		if l.prober == nil || model.State != "loaded" || model.Endpoint == nil || !isPolyStrataEngine(normalizeEngineName(model.Engine)) {
			continue
		}
		baseURL, ok := parseLoopbackBaseURL(model.Endpoint.BaseURL)
		if !ok {
			continue
		}
		target := probeTarget{
			fp:      probeFingerprintFor(snapshot.ToolVersion, model),
			baseURL: baseURL,
		}
		loadedPoly[model.ID] = target
		if result, cached := l.polySlots[model.ID]; !cached || result.target != target {
			l.polySlotGenerations[model.ID]++
			lookups = append(lookups, slotLookup{
				modelID: model.ID, target: target, generation: l.polySlotGenerations[model.ID],
			})
		}
	}
	l.mu.Unlock()

	// The caller serializes status reconciliations with refreshMu. Lifecycle
	// actions can still invalidate a deployment while the loopback read runs.
	for i := range lookups {
		if ctx.Err() != nil || l.ctx.Err() != nil {
			break
		}
		lookup := &lookups[i]
		lookup.slots, lookup.status = l.prober.readPolyStrataSlots(ctx, lookup.modelID, lookup.target.baseURL)
	}

	// Resolve the exact selected auth path and key-content version token via
	// resolveAuthWithBinding outside l.mu so probeTarget always tracks the
	// actual selected key file and its content (never collapsing explicit
	// runtime-index paths or hashing a sibling file).
	type resolvedProbeAuth struct {
		keyPath  string
		keyState string
	}
	resolvedAuth := make(map[string]resolvedProbeAuth)
	if l.prober != nil {
		for _, model := range snapshot.Models {
			if model.State != "loaded" || model.Endpoint == nil || model.Concurrency == nil || *model.Concurrency <= 1 || isOMLXOrMLXEngine(model.Engine) {
				continue
			}
			baseURL, ok := parseLoopbackBaseURL(model.Endpoint.BaseURL)
			if !ok {
				continue
			}
			binding := l.prober.resolveAuthWithBinding(model, baseURL)
			var cleanPath string
			if strings.TrimSpace(binding.keyPath) != "" {
				cleanPath = filepath.Clean(binding.keyPath)
			}
			resolvedAuth[model.ID] = resolvedProbeAuth{
				keyPath:  cleanPath,
				keyState: hashProbeAPIKey(binding.apiKey),
			}
		}
	}

	type pendingTarget struct {
		index int
		probeTarget
		model       wire.LocalModel
		promptWords int
	}
	desired := make(map[string]pendingTarget)
	loadedTargets := make(map[string]probeTarget)
	l.mu.Lock()
	defer l.mu.Unlock()
	if ctx.Err() != nil || l.closed || (l.ctx != nil && l.ctx.Err() != nil) {
		return
	}
	for _, lookup := range lookups {
		if generation, ok := l.polySlotGenerations[lookup.modelID]; ok && generation == lookup.generation {
			l.polySlots[lookup.modelID] = polySlotResult{target: lookup.target, slots: lookup.slots, status: lookup.status}
		}
	}
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		model.ConcurrencyProbing = nil
		polyInvalidated := false
		if target, ok := loadedPoly[model.ID]; ok {
			result, cached := l.polySlots[model.ID]
			polyInvalidated = !cached || result.target != target
			if !polyInvalidated && result.slots > 0 {
				slots := result.slots
				model.Concurrency = &slots
				continue
			}
		}
		if isConcurrencyDisabledDiscreteGPU(snapshot, model.Pool) {
			if model.State == "loaded" || (model.Concurrency != nil && *model.Concurrency > 1) {
				one := uint64(1)
				model.Concurrency = &one
			}
			continue
		}
		var unifiedBudget UnifiedMemoryBudget
		if totalUnified, ok := unifiedPoolTotalBytes(snapshot, model, l.hostTotalMemoryBytes); ok {
			unifiedBudget = ComputeUnifiedMemoryBudget(totalUnified, l.hostMetalWorkingSetBytes)
			configured := uint64(1)
			if model.Concurrency != nil {
				configured = *model.Concurrency
			}
			safeCap := unifiedBudget.MaxSafeConcurrency(model.MemoryBytes, configured)
			if safeCap <= 1 && (model.State == "loaded" || (model.Concurrency != nil && *model.Concurrency > 1)) {
				one := uint64(1)
				model.Concurrency = &one
				continue
			}
			if model.Concurrency != nil && safeCap > 0 && *model.Concurrency > safeCap {
				capped := safeCap
				model.Concurrency = &capped
			}
		}
		if model.State == "loaded" && model.EffectivePosture != nil && model.EffectivePosture.Slots >= 1 {
			slots := model.EffectivePosture.Slots
			if slots == 1 {
				// One loaded slot serves one request at a time, whatever concurrency
				// the row carries; a probe can only confirm that, and skipping keeps
				// cached multi-slot probe entries intact.
				one := uint64(1)
				model.Concurrency = &one
				continue
			}
			if model.Concurrency != nil && *model.Concurrency > slots {
				capped := slots
				model.Concurrency = &capped
			}
		}
		// oMLX/MLX enforce concurrency server-side with ProcessMemoryEnforcer;
		// trust their bounded concurrency immediately without blocking user
		// requests or firing unshared-prefix parallel probes that spike 24 GiB RAM.
		if isOMLXOrMLXEngine(model.Engine) {
			if model.Concurrency != nil && *model.Concurrency > maxProbedConcurrency {
				capped := maxProbedConcurrency
				model.Concurrency = &capped
			}
			continue
		}
		// A concurrent lifecycle action can invalidate a deployment while
		// reading slots. Wait for another observation before probing it.
		if polyInvalidated || l.prober == nil || model.State != "loaded" || model.Concurrency == nil || *model.Concurrency <= 1 {
			continue
		}
		fp := probeFingerprintFor(snapshot.ToolVersion, *model)
		if detected, ok := l.prober.cache.get(fp); ok {
			d := min(detected, *model.Concurrency)
			model.Concurrency = &d
			continue
		}
		if model.Endpoint == nil {
			slog.Warn("local_models.concurrency_probe_skipped", "model", model.ID, "reason", "missing_endpoint")
			model.Concurrency = nil
			continue
		}
		baseURL, ok := parseLoopbackBaseURL(model.Endpoint.BaseURL)
		if !ok {
			slog.Warn("local_models.concurrency_probe_skipped", "model", model.ID, "reason", "non_loopback_endpoint")
			model.Concurrency = nil
			continue
		}
		auth := resolvedAuth[model.ID]
		target := probeTarget{
			baseURL:      baseURL,
			fp:           fp,
			authKeyPath:  auth.keyPath,
			authKeyState: auth.keyState,
		}
		loadedTargets[model.ID] = target
		promptWords := l.prober.cfg.promptWords
		if unifiedBudget.Constrained24GB || model.Pool == "unified" {
			promptWords = min(promptWords, unifiedLightProbePromptWords)
		}
		desired[model.ID] = pendingTarget{
			index:       i,
			probeTarget: target,
			model:       *model,
			promptWords: promptWords,
		}
	}

	for id, result := range l.polySlots {
		if target, ok := loadedPoly[id]; !ok || target != result.target {
			delete(l.polySlots, id)
		}
	}
	for id := range l.polySlotGenerations {
		if _, ok := loadedPoly[id]; !ok {
			delete(l.polySlotGenerations, id)
		}
	}
	for id, unknownTarget := range l.probeUnknown {
		if currentTarget, ok := loadedTargets[id]; !ok || currentTarget != unknownTarget {
			delete(l.probeUnknown, id)
		}
	}
	for id, drift := range l.probeDriftAttempts {
		if currentTarget, ok := loadedTargets[id]; !ok || currentTarget != drift.target {
			delete(l.probeDriftAttempts, id)
		}
	}
	for id, active := range l.probes {
		target, ok := desired[id]
		if !ok || active.target != target.probeTarget {
			active.cancel()
			delete(l.probes, id)
		}
	}
	for id, target := range desired {
		model := &snapshot.Models[target.index]
		if unknownTarget, marked := l.probeUnknown[id]; marked && unknownTarget == target.probeTarget {
			model.Concurrency = nil
			continue
		}
		if l.closed || l.ctx.Err() != nil {
			continue
		}
		if _, running := l.probes[id]; !running {
			l.wg.Add(1)
			probeCtx, probeCancel := context.WithCancel(l.ctx)
			probe := &activeProbe{target: target.probeTarget, cancel: probeCancel}
			l.probes[id] = probe
			go l.runConcurrencyProbe(probeCtx, probe, target.model, target.promptWords)
		}
		probing := true
		model.State = "loading"
		model.ConcurrencyProbing = &probing
		model.Endpoint = nil
		model.Concurrency = nil
	}
}

func (l *Library) runConcurrencyProbe(ctx context.Context, probe *activeProbe, model wire.LocalModel, promptWords int) {
	defer l.wg.Done()
	defer probe.cancel()
	modelID := model.ID
	target := probe.target
	configured := target.fp.ConfiguredConcurrency
	detected, measured, bindingInvalidated := l.prober.probeModelWithStatus(ctx, model, target.baseURL, configured, promptWords)
	l.mu.Lock()
	if l.probes[modelID] != probe || ctx.Err() != nil {
		l.mu.Unlock()
		return
	}
	delete(l.probes, modelID)
	if measured {
		l.prober.cache.put(target.fp, detected, l.now())
		delete(l.probeUnknown, modelID)
		delete(l.probeDriftAttempts, modelID)
	} else if !bindingInvalidated {
		l.probeUnknown[modelID] = target
		delete(l.probeDriftAttempts, modelID)
	} else {
		if l.probeDriftAttempts == nil {
			l.probeDriftAttempts = make(map[string]probeDriftState)
		}
		drift := l.probeDriftAttempts[modelID]
		if drift.target != target {
			drift = probeDriftState{target: target}
		}
		drift.count++
		l.probeDriftAttempts[modelID] = drift
		if drift.count <= maxProbeBindingDriftRefreshes {
			delete(l.probeUnknown, modelID)
		} else {
			// Hard-bounded drift guard: settle into probeUnknown after bounded
			// retries so persistent mismatch can never trigger an infinite Refresh loop.
			l.probeUnknown[modelID] = target
		}
	}
	closed := l.closed
	l.mu.Unlock()

	if !closed && l.ctx.Err() == nil {
		if measured {
			slog.Info("local_models.concurrency_probed", "model", modelID, "configured", configured, "detected", detected)
		} else {
			slog.Info("local_models.concurrency_probe_unmeasured", "model", modelID, "configured", configured)
		}
		l.Refresh(l.ctx)
	}
}

func (l *Library) cancelProbe(modelID string) bool {
	if modelID == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.cancelProbeLocked(modelID)
}

func (l *Library) cancelProbeLocked(modelID string) bool {
	if modelID == "" {
		return false
	}
	delete(l.probeUnknown, modelID)
	delete(l.probeDriftAttempts, modelID)
	delete(l.polySlots, modelID)
	if generation, ok := l.polySlotGenerations[modelID]; ok {
		l.polySlotGenerations[modelID] = generation + 1
	}
	active, ok := l.probes[modelID]
	if !ok {
		return false
	}
	active.cancel()
	delete(l.probes, modelID)
	return true
}

func (l *Library) cancelAllProbes() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for id, active := range l.probes {
		active.cancel()
		delete(l.probes, id)
	}
	clear(l.probeUnknown)
	clear(l.probeDriftAttempts)
	clear(l.polySlots)
	clear(l.polySlotGenerations)
}
