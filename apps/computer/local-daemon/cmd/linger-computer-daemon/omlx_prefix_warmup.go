package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	defaultOMLXPrefixWarmupTimeout = 2 * time.Minute
	defaultOMLXPrefixFetchTimeout  = 15 * time.Second
	maxOMLXStaticPrefixBundleBytes = 4 << 20
)

var defaultOMLXPrefixFetchClient = &http.Client{
	Timeout: defaultOMLXPrefixFetchTimeout,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

type omlxStaticPrefixVariants struct {
	Full    string `json:"full"`
	Compact string `json:"compact"`
	Minimal string `json:"minimal,omitempty"`
}

type omlxStaticPrefixBundle struct {
	Version                      int    `json:"version"`
	Marker                       string `json:"marker"`
	DefaultTier                  string `json:"default_tier,omitempty"`
	MinimalMaxContextTokens      int    `json:"minimal_max_context_tokens,omitempty"`
	LocalMinimalMaxContextTokens int    `json:"local_minimal_max_context_tokens,omitempty"`
	CompactMaxContextTokens      int    `json:"compact_max_context_tokens"`
	Prefixes                     struct {
		Meta     omlxStaticPrefixVariants `json:"meta"`
		AlterEgo omlxStaticPrefixVariants `json:"alter_ego"`
	} `json:"prefixes"`
}

// omlxPrefixWarmupRunner fetches deployment-level static system-prompt prefixes
// from Agent Service and pre-fills them into loaded oMLX models via standard
// OpenAI max_tokens=1 Pi turns so oMLX persists KV blocks to RAM / SSD.
// On <=24 GiB unified memory hosts it warms only linger-meta to prevent
// concurrent KV pressure spikes.
type omlxPrefixWarmupRunner struct {
	ContentURL           func() string
	PiInstallation       func() (lingercontext.ProviderInstallation, bool)
	ManagedMCPExtension  string
	ServiceCommand       []string
	ToolGuide            string
	HostEnvironmentGuide string
	TeamHubCLI           bool
	WindowsGitBashPath   string
	WindowsGitBashReport func() *bool
	ContextViewsDir      string
	DisableMicroPrefix   bool
	PinnedSkills         *native.PinnedMinimalSkillsCache
	TempBase             string
	HTTPClient           *http.Client
	Timeout              time.Duration
	HostTotalMemoryBytes uint64
	WarmupMCPServers     func(ctx context.Context) (json.RawMessage, func(), error)
	RunWarmup            func(ctx context.Context, profile native.Profile, dir, instructionsFile, model string, mcpConfig json.RawMessage, opts ...native.PiOMLXWarmupOptions) error
	goos                 string
}

func resolveOMLXWarmupEffort(target localmodels.PrefixWarmupTarget) string {
	if len(target.Efforts) > 0 {
		if resolved := localmodels.ResolveLocalDefaultEffort(target.Efforts, target.DefaultEffort); resolved != "" {
			return resolved
		}
	}
	effort := localmodels.CanonicalReasoningEffort(target.DefaultEffort)
	switch effort {
	case "none", "minimal", "low", "medium", "high", "xhigh", "max":
		return effort
	default:
		return ""
	}
}

func (r *omlxPrefixWarmupRunner) Warmup(ctx context.Context, target localmodels.PrefixWarmupTarget) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if strings.TrimSpace(target.PiModel) == "" {
		return true, nil
	}
	if strings.TrimSpace(r.ManagedMCPExtension) == "" {
		r.PinnedSkills.Invalidate(target.PiModel)
		return true, nil
	}
	if r.ContentURL == nil || r.PiInstallation == nil {
		return false, nil
	}
	contentURL := strings.TrimRight(strings.TrimSpace(r.ContentURL()), "/")
	if contentURL == "" {
		return false, nil
	}
	install, ok := r.PiInstallation()
	if !ok || strings.TrimSpace(install.ExecutablePath) == "" {
		return false, nil
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	// Reserve a generation without clearing any already-persisted pin so
	// transient fetch failures before oMLX warm-up do not wipe a valid pin.
	gen := r.PinnedSkills.Reserve(target.PiModel)

	activeGitBashPath := strings.TrimSpace(r.WindowsGitBashPath)
	var queryGitBash *bool
	if r.WindowsGitBashReport != nil {
		report := r.WindowsGitBashReport()
		if report == nil || !*report {
			activeGitBashPath = ""
		}
		if report != nil {
			enabled := *report && activeGitBashPath != ""
			queryGitBash = &enabled
		}
	} else if activeGitBashPath != "" {
		enabled := true
		queryGitBash = &enabled
	}
	bundle, supported, err := r.staticPrefixes(ctx, contentURL, queryGitBash)
	if err != nil {
		return false, err
	}
	if !supported {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		r.PinnedSkills.ClearIfGen(target.PiModel, gen)
		return true, nil
	}

	poolBytes := target.PoolTotalBytes
	if poolBytes == 0 {
		poolBytes = r.HostTotalMemoryBytes
	}
	// On 24 GB Apple Silicon unified memory hosts, warm only linger-meta to
	// seed the primary dialog SSD KV blocks without doubling warm-up memory or
	// prefill latency.
	constrained24GB := target.Pool == "unified" && (poolBytes == 0 || poolBytes <= localmodels.UnifiedMemory24GiBThresholdBytes)

	minimalLimit := bundle.MinimalMaxContextTokens
	if native.IsManagedLocalPiModel(target.PiModel) && bundle.LocalMinimalMaxContextTokens > 0 {
		minimalLimit = bundle.LocalMinimalMaxContextTokens
	}
	useMinimal := minimalLimit > 0 && target.ContextTokens > 0 &&
		target.ContextTokens <= uint64(minimalLimit) &&
		strings.TrimSpace(bundle.Prefixes.Meta.Minimal) != "" &&
		(constrained24GB || strings.TrimSpace(bundle.Prefixes.AlterEgo.Minimal) != "")
	useCompact := strings.EqualFold(strings.TrimSpace(bundle.DefaultTier), "compact") ||
		(target.ContextTokens > 0 && target.ContextTokens <= uint64(bundle.CompactMaxContextTokens))
	metaPrefix := bundle.Prefixes.Meta.Full
	alterEgoPrefix := bundle.Prefixes.AlterEgo.Full
	if useMinimal {
		metaPrefix = bundle.Prefixes.Meta.Minimal
		if strings.TrimSpace(bundle.Prefixes.AlterEgo.Minimal) != "" {
			alterEgoPrefix = bundle.Prefixes.AlterEgo.Minimal
		}
	} else if useCompact && strings.TrimSpace(bundle.Prefixes.Meta.Compact) != "" {
		metaPrefix = bundle.Prefixes.Meta.Compact
		if strings.TrimSpace(bundle.Prefixes.AlterEgo.Compact) != "" {
			alterEgoPrefix = bundle.Prefixes.AlterEgo.Compact
		}
	}

	var guides []string
	if r.goos != "" {
		guides = lingercontext.PiDaemonStaticGuidesForGOOS(r.goos, r.ServiceCommand, r.ToolGuide, r.HostEnvironmentGuide, true, true, r.TeamHubCLI, activeGitBashPath != "")
	} else {
		guides = lingercontext.PiDaemonStaticGuides(r.ServiceCommand, r.ToolGuide, r.HostEnvironmentGuide, true, true, r.TeamHubCLI, activeGitBashPath != "")
	}
	contextWindow := 0
	if target.ContextTokens <= uint64(math.MaxInt) {
		contextWindow = int(target.ContextTokens)
	}
	useMinimalSkills := useMinimal && native.UsesMinimalSkillIndexForModel(target.PiModel, "", contextWindow, r.DisableMicroPrefix)
	var pinnedSkills []native.PiSkillEntry
	if useMinimalSkills && strings.TrimSpace(r.ContextViewsDir) != "" {
		pinnedSkills = native.DiscoverCommonMinimalSkills(r.ContextViewsDir)
	}
	if skillBlock := native.FormatPiMinimalSkillIndex(pinnedSkills); skillBlock != "" {
		guides = append(guides, skillBlock)
	}
	if r.TempBase != "" {
		if err := os.MkdirAll(r.TempBase, 0o700); err != nil {
			return false, fmt.Errorf("create oMLX prefix warm-up temp root: %w", err)
		}
	}
	workDir, err := os.MkdirTemp(r.TempBase, "omlx-prefix-warmup-*")
	if err != nil {
		return false, fmt.Errorf("create oMLX prefix warm-up directory: %w", err)
	}
	defer os.RemoveAll(workDir)

	entries := []struct {
		name   string
		prefix string
	}{
		{name: "linger-meta", prefix: metaPrefix},
	}
	if !constrained24GB {
		entries = append(entries, struct {
			name   string
			prefix string
		}{name: "linger-alter-ego", prefix: alterEgoPrefix})
	}

	type preparedEntry struct {
		name             string
		instructionsPath string
	}
	prepared := make([]preparedEntry, 0, len(entries))
	for _, entry := range entries {
		assembled := lingercontext.AssembleOMLXWarmupSystemPrompt(entry.prefix, guides)
		if assembled == "" {
			continue
		}
		instructionsPath := filepath.Join(workDir, entry.name+".md")
		if err := os.WriteFile(instructionsPath, []byte(assembled), 0o600); err != nil {
			return false, fmt.Errorf("write oMLX prefix warm-up instructions: %w", err)
		}
		prepared = append(prepared, preparedEntry{
			name:             entry.name,
			instructionsPath: instructionsPath,
		})
	}
	if len(prepared) == 0 {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		r.PinnedSkills.ClearIfGen(target.PiModel, gen)
		return true, nil
	}

	timeout := r.Timeout
	if timeout <= 0 {
		timeout = defaultOMLXPrefixWarmupTimeout
	}
	warmupCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var mcpConfig json.RawMessage
	if r.WarmupMCPServers != nil {
		var closeMCP func()
		mcpConfig, closeMCP, err = r.WarmupMCPServers(warmupCtx)
		if err != nil {
			return false, err
		}
		if closeMCP != nil {
			defer closeMCP()
		}
	}

	localEngine := strings.TrimSpace(target.Engine)
	if localEngine == "" {
		localEngine = localmodels.EngineOMLX
	}
	profile := native.Profile{
		Program:             install.ExecutablePath,
		Env:                 install.Environment,
		Logger:              slog.Default(),
		ManagedMCPExtension: r.ManagedMCPExtension,
		WindowsGitBashPath:  activeGitBashPath,
		LocalEngine:         localEngine,
	}
	run := r.RunWarmup
	if run == nil {
		run = native.WarmupPiOMLXPrefix
	}

	if err := ctx.Err(); err != nil {
		return false, err
	}
	// Clear any prior cached pin right before warming oMLX prefixes so
	// concurrent Runs cannot mix old pinned skills with new prefix state.
	r.PinnedSkills.ClearIfGen(target.PiModel, gen)

	baseOpts := native.PiOMLXWarmupOptions{
		ContextWindow:      contextWindow,
		DisableMicroPrefix: r.DisableMicroPrefix,
		Effort:             resolveOMLXWarmupEffort(target),
	}
	// CD-10: Hybrid GDN models (Qwen3.5/Qwen3.6) have non-sliceable recurrent
	// state. Two minimal divergent max_tokens=1 turns ("a" and "b", without
	// X-oMLX-Cache-Store: off) sharing the exact same static system prompt force
	// oMLX to materialize a shared GDN boundary snapshot right at len(system),
	// giving turn 1 real dialog 98%+ prefix hit rates (~230ms TTFT).
	prompts := []string{""}
	forkedGDN := localmodels.IsOMLXHybridGDNModel(target.ModelID) || localmodels.IsOMLXHybridGDNModel(target.PiModel)
	if forkedGDN {
		prompts = []string{"a", "b"}
	}
	for _, entry := range prepared {
		for _, userPrompt := range prompts {
			entryProfile := profile
			entryProfile.TaskID = "prefix-warmup:" + entry.name
			opts := baseOpts
			if forkedGDN {
				entryProfile.TaskID += ":" + userPrompt
				opts.Prompt = userPrompt
			}
			if err := run(warmupCtx, entryProfile, workDir, entry.instructionsPath, target.PiModel, mcpConfig, opts); err != nil {
				return false, err
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if err := warmupCtx.Err(); err != nil {
		return false, err
	}
	r.PinnedSkills.Commit(target.PiModel, gen, pinnedSkills)
	return true, nil
}

func (r *omlxPrefixWarmupRunner) httpClient() *http.Client {
	if r.HTTPClient != nil {
		return r.HTTPClient
	}
	return defaultOMLXPrefixFetchClient
}

func (r *omlxPrefixWarmupRunner) staticPrefixes(ctx context.Context, contentURL string, windowsGitBash *bool) (omlxStaticPrefixBundle, bool, error) {
	reqCtx, cancel := context.WithTimeout(ctx, defaultOMLXPrefixFetchTimeout)
	defer cancel()
	endpoint := contentURL + "/static-prefixes/v1"
	if windowsGitBash != nil {
		if *windowsGitBash {
			endpoint += "?windows_git_bash=1"
		} else {
			endpoint += "?windows_git_bash=0"
		}
	}
	request, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return omlxStaticPrefixBundle{}, false, err
	}
	request.Header.Set("Cache-Control", "no-store")
	response, err := r.httpClient().Do(request)
	if err != nil {
		return omlxStaticPrefixBundle{}, false, fmt.Errorf("fetch static prefixes: %w", err)
	}
	defer response.Body.Close()

	if response.StatusCode == http.StatusNotFound {
		return omlxStaticPrefixBundle{}, false, nil
	}
	if response.StatusCode != http.StatusOK {
		return omlxStaticPrefixBundle{}, false, fmt.Errorf("fetch static prefixes: unexpected HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxOMLXStaticPrefixBundleBytes+1))
	if err != nil {
		return omlxStaticPrefixBundle{}, false, fmt.Errorf("read static prefixes: %w", err)
	}
	if len(body) > maxOMLXStaticPrefixBundleBytes {
		return omlxStaticPrefixBundle{}, false, fmt.Errorf("static prefixes exceeded %d bytes", maxOMLXStaticPrefixBundleBytes)
	}
	var bundle omlxStaticPrefixBundle
	if err := json.Unmarshal(body, &bundle); err != nil {
		return omlxStaticPrefixBundle{}, false, fmt.Errorf("decode static prefixes: %w", err)
	}
	if bundle.Version != 1 {
		return omlxStaticPrefixBundle{}, false, fmt.Errorf("unsupported static prefixes version %d", bundle.Version)
	}
	if bundle.CompactMaxContextTokens <= 0 {
		return omlxStaticPrefixBundle{}, false, fmt.Errorf("static prefixes compact_max_context_tokens must be positive, got %d", bundle.CompactMaxContextTokens)
	}
	if strings.TrimSpace(bundle.Marker) == "" {
		return omlxStaticPrefixBundle{}, false, fmt.Errorf("static prefixes marker is empty")
	}
	return bundle, true, nil
}

// resolveLocalModelsIdleUnloadTTL resolves the local model idle unload TTL.
// Explicit LINGER_LOCALMODELS_IDLE_UNLOAD_TTL values ("off"/"0", Go durations
// like "5m", or integer seconds like "300") override the host default. When
// unset on <=24 GiB Apple Silicon macOS hosts, defaults to 10 minutes so idle
// model weights release unified RAM while oMLX retains paged SSD KV blocks.
func resolveLocalModelsIdleUnloadTTL(environment map[string]string, hostUnifiedBytes uint64, goos string) time.Duration {
	if raw := strings.TrimSpace(environment["LINGER_LOCALMODELS_IDLE_UNLOAD_TTL"]); raw != "" {
		lower := strings.ToLower(raw)
		if lower == "0" || lower == "off" || lower == "false" || lower == "disabled" {
			return 0
		}
		if d, err := time.ParseDuration(raw); err == nil {
			if d <= 0 {
				return 0
			}
			return d
		}
		if seconds, err := strconv.Atoi(raw); err == nil {
			if seconds <= 0 {
				return 0
			}
			return time.Duration(seconds) * time.Second
		}
		slog.Warn("local_models.invalid_idle_unload_ttl", "value", raw)
	}
	if goos == "darwin" && hostUnifiedBytes > 0 && hostUnifiedBytes <= localmodels.UnifiedMemory24GiBThresholdBytes {
		return time.Duration(localmodels.UnifiedMemory24GiBDefaultIdleUnloadMinutes) * time.Minute
	}
	return 0
}
