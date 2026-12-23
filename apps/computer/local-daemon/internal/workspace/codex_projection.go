package workspace

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"github.com/pelletier/go-toml/v2"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// The caller resolves the user identity and holds the Runtime home lease.
// No process environment is consulted to choose a source home.
type CodexHomeOptions struct {
	SharedHome, UserHome, CodexVersion string
	// WorkingDirectory is the Codex session working directory when known.
	// When it resolves to UserHome or lies inside a project root matched by
	// ProjectRootMarkers, Codex CLI scans <anchor>/.codex/skills as scope=repo,
	// so PrepareCodexHome enforces native visibility safety on that root too.
	WorkingDirectory string
	// ProjectRootMarkers overrides Codex CLI's project_root_markers setting
	// when non-nil (e.g., []string{} matching production CodexAppServerArgs
	// --config project_root_markers=[]). When nil, project_root_markers from
	// config.toml is honored (defaulting to [".git"] if unset).
	ProjectRootMarkers []string
	CodexCustomArgs    []string
	// ReadOnlySweep selects sandbox_mode="read-only" for autonomous Look Around
	// sweeps instead of workspace-write.
	ReadOnlySweep bool
	// ModelsCache names the homes a models cache is seeded from; nil seeds
	// nothing.
	ModelsCache *CodexModelsCachePeers
	probeOnly   bool
	testHooks   *codexSkillTestHooks
}

const projectionState = ".linger-projection.json"
const projectionAssets = ".linger-config"

type projectionRecord struct {
	Configuration string   `json:"configuration"`
	Assets        []string `json:"assets"`
}

// CodexProjection is what PrepareCodexHome delivered to a Codex home.
type CodexProjection struct {
	// Args are the Codex `-c` overrides the Daemon owns for the home.
	Args []string
	// ConfigDigest identifies the configuration files the Daemon wrote. The
	// MCP servers are left out: every Operation brings its own set.
	ConfigDigest string
	// SkillDigest identifies the Skills the Daemon linked and the disable
	// rules it wrote. Skills Codex installs itself are not part of it.
	SkillDigest string
	// ModelProvider is the active model_provider resolved from the projected
	// config.toml (honoring an active profile, defaulting to "openai").
	ModelProvider string
}

// PrepareCodexHome snapshots configuration, then publishes private files through
// an opened directory handle. Session state is never read from the source home.
func PrepareCodexHome(home string, opts CodexHomeOptions, logger *slog.Logger) (projection CodexProjection, retErr error) {
	if !filepath.IsAbs(home) || !filepath.IsAbs(opts.SharedHome) || filepath.Clean(home) == filepath.Clean(opts.SharedHome) {
		return CodexProjection{}, errors.New("Codex projection requires distinct absolute source and Runtime homes")
	}
	// Enforce the 4 MiB config.toml cap BEFORE TOML parsing so oversized files
	// (whether 4 MiB+1 malformed TOML or 32 MiB+1 valid TOML) always classify
	// as ErrCodexConfigLimitExceeded rather than unreadable or a generic error.
	var (
		config    []byte
		configErr error
	)
	rawConfig, readConfigErr := readBoundedRegularFile(filepath.Join(opts.SharedHome, "config.toml"), maxCodexConfigBytes, ErrCodexConfigLimitExceeded)
	if readConfigErr != nil {
		if errors.Is(readConfigErr, ErrCodexConfigLimitExceeded) {
			configErr = ErrCodexConfigLimitExceeded
		} else {
			configErr = ErrCodexConfigUnreadable
		}
	} else {
		config = rawConfig
	}
	settings := make(map[string]any)
	if configErr == nil && len(config) != 0 {
		if err := toml.Unmarshal(config, &settings); err != nil {
			configErr = ErrCodexConfigUnreadable
		}
	}
	if configErr != nil {
		return CodexProjection{}, failClosedCodexHomeOnConfigError(home, opts, configErr, logger)
	}
	stripCodexUserKeys(settings)
	if profiles, ok := settings["profiles"].(map[string]any); ok {
		for _, value := range profiles {
			if profile, ok := value.(map[string]any); ok {
				stripCodexUserKeys(profile)
			}
		}
	}
	// Enforce least-privilege Codex sandbox policy: read-only during Look Around
	// sweeps and workspace-write otherwise (never unconditional danger-full-access).
	// On Windows, keep the unelevated sandbox mode so shell commands retain read
	// access to the TeamHub CLI and Agent credential without switching accounts.
	args := codexSandboxArgs(runtime.GOOS, opts.ReadOnlySweep)
	files := make(map[string][]byte)
	references := make(map[string][]byte)
	jsonConfig, err := readProjectionSource(filepath.Join(opts.SharedHome, "config.json"))
	if err != nil {
		return CodexProjection{}, err
	}
	files["config.json"] = jsonConfig
	// Agent instructions come only from the Daemon. The user's personal
	// instruction files stay out of the home, and a nil entry removes a copy
	// an earlier projection left there.
	for _, name := range codexPersonalInstructionFiles {
		files[name] = nil
	}
	// Parse and serialize the tree once. Desktop Skill entries are regenerated
	// from the same config snapshot and merged before config.toml is published.
	if table, ok := settings["skills"].(map[string]any); ok {
		delete(table, "config")
		if len(table) == 0 {
			delete(settings, "skills")
		}
	}
	if err := collectConfigAssets(settings, home, opts, files, references, "root"); err != nil {
		return CodexProjection{}, err
	}
	if profiles, ok := settings["profiles"].(map[string]any); ok {
		for name, value := range profiles {
			if profile, ok := value.(map[string]any); ok {
				if err := collectConfigAssets(profile, home, opts, files, references, "profile:"+name); err != nil {
					return CodexProjection{}, err
				}
			}
		}
	}
	projected, err := toml.Marshal(settings)
	if err != nil {
		return CodexProjection{}, err
	}
	// Always publish config.toml, even when empty; a nil entry means removal.
	files["config.toml"] = append([]byte{}, projected...)
	configDigest, err := codexConfigDigest(settings, files, references)
	if err != nil {
		return CodexProjection{}, err
	}
	// Bind to the source configuration as well as projected referenced bytes.
	// Shared caches have no reliable provider binding and are never imported.
	encoded, err := json.Marshal(struct {
		Source     []byte
		Files      map[string][]byte
		References map[string][]byte
	}{config, files, references})
	if err != nil {
		return CodexProjection{}, err
	}
	sum := sha256.Sum256(encoded)
	record := projectionRecord{Configuration: hex.EncodeToString(sum[:])}
	for name := range files {
		if strings.HasPrefix(name, projectionAssets+string(filepath.Separator)) {
			record.Assets = append(record.Assets, name)
		}
	}
	slices.Sort(record.Assets)

	root, err := openCodexProjectionRoot(home)
	if err != nil {
		return CodexProjection{}, err
	}
	defer root.Close()
	if source, err := os.Stat(opts.SharedHome); err == nil {
		if root.Identity().matches(dirIdentityOf(source, opts.SharedHome)) {
			return CodexProjection{}, errors.New("Codex source resolves to the Runtime home")
		}
	}
	for _, name := range []string{"sessions", projectionAssets} {
		if err := codexLocalDirectory(root, name); err != nil {
			return CodexProjection{}, err
		}
	}
	// Validate any existing projection record BEFORE mutating links or files
	// using a single non-blocking O_NOFOLLOW|O_NONBLOCK openat + fstat so
	// static FIFOs never hang and corrupt state never leaves orphaned Skill
	// links behind (P1-6).
	var previous projectionRecord
	previousBytes, prevOK, readErr := root.ReadChildRegularNoFollow(projectionState, maxCodexConfigBytes)
	if readErr != nil {
		if !errors.Is(readErr, os.ErrNotExist) {
			return CodexProjection{}, stripPathError(readErr)
		}
	} else if !prevOK {
		return CodexProjection{}, errors.New("invalid Codex projection record")
	} else {
		parsedPrevious, parseErr := parseCodexProjectionRecord(previousBytes)
		if parseErr != nil {
			return CodexProjection{}, parseErr
		}
		previous = parsedPrevious
	}

	var (
		skillDigest       string
		skillsDir         *pinnedDir
		pluginsDir        *pinnedDir
		syncResult        codexSkillSyncResult
		createdSkillLinks []string
		pluginsCacheState pluginsCacheRollbackState
		committed         bool
	)
	if !opts.probeOnly {
		userHome := opts.UserHome
		if userHome == "" {
			userHome = filepath.Dir(opts.SharedHome)
		}
		// Materialize plugins/cache BEFORE final-graph skill auditing so any
		// preserved link under skills/ pointing into ../plugins/cache/... is
		// audited on the final link graph and rolled back on failure (P1-2).
		openedPluginsDir, plugErr := root.ensureChildDirNoFollow("plugins", 0o700)
		if plugErr != nil {
			return CodexProjection{}, stripPathError(plugErr)
		}
		pluginsDir = openedPluginsDir
		defer pluginsDir.Close()
		pluginsCacheSource := filepath.Join(opts.SharedHome, "plugins", "cache")
		rbState, cacheErr := syncPluginsCacheLink(pluginsDir, pluginsCacheSource)
		if cacheErr != nil {
			return CodexProjection{}, stripPathError(cacheErr)
		}
		pluginsCacheState = rbState
		defer func() {
			if committed {
				return
			}
			if rbErr := rollbackPluginsCacheLink(pluginsDir, pluginsCacheState); rbErr != nil {
				retErr = errors.Join(retErr, fmt.Errorf("rollback Codex plugins cache link: %w", stripPathError(rbErr)))
			}
		}()

		// Pin the verified real skills directory handle once (with Windows
		// no-FILE_SHARE_DELETE lock, P1-10) for sync, exclusive link creation,
		// final-graph audit, failure cleanup, and publish-failure rollback.
		openedSkillsDir, openErr := root.ensureChildDirNoFollow("skills", 0o700)
		if openErr != nil {
			return CodexProjection{}, stripPathError(openErr)
		}
		skillsDir = openedSkillsDir
		defer skillsDir.Close()
		defer func() {
			if committed || len(createdSkillLinks) == 0 {
				return
			}
			if rbErr := rollbackCreatedCodexSkillLinks(skillsDir, createdSkillLinks); rbErr != nil {
				retErr = errors.Join(retErr, fmt.Errorf("rollback created Codex Skill links: %w", rbErr))
			}
		}()
		// Compute skills, materialize managed links, audit the FINAL link graph
		// (managed slots + preserved entries + plugins/cache), verify BFS
		// reachability, and build disable rules BEFORE publishing config.toml.
		res, syncErr := syncCodexSkills(skillsDir, home, opts.SharedHome, userHome, opts.WorkingDirectory, opts.ProjectRootMarkers, config, logger, opts.testHooks)
		if syncErr != nil {
			sanitizedErr := sanitizeCodexSkillSyncError(syncErr)
			if logger != nil {
				logger.Warn(
					"Codex Skill projection unavailable",
					"error", sanitizedErr,
					"impact", "Codex home preparation failed closed so disable rules and stale skill projections cannot leak",
					"remediation", "fix the Codex config.toml, skill directory size, or skills directory permissions and re-run",
				)
			}
			return CodexProjection{}, fmt.Errorf("project Codex skills: %w", sanitizedErr)
		}
		syncResult = res
		skillDigest = res.SkillDigest
		createdSkillLinks = res.CreatedLinks
		if len(res.DisableConfigs) > 0 {
			skillsTable, _ := settings["skills"].(map[string]any)
			if skillsTable == nil {
				skillsTable = make(map[string]any, 1)
				settings["skills"] = skillsTable
			}
			skillsTable["config"] = res.DisableConfigs
			merged, marshalErr := toml.Marshal(settings)
			if marshalErr != nil {
				return CodexProjection{}, marshalErr
			}
			files["config.toml"] = merged
		}
	}
	// Enforce the 4 MiB config.toml cap uniformly on the final encoded bytes
	// whether or not skill rules were appended (e.g. TOML re-encoding growth).
	if int64(len(files["config.toml"])) > maxCodexConfigBytes {
		if !opts.probeOnly {
			if cleanErr := cleanupProjectedCodexSkills(skillsDir, logger); cleanErr != nil {
				return CodexProjection{}, fmt.Errorf("project Codex skills: %w", errors.Join(ErrCodexConfigLimitExceeded, sanitizeCodexSkillSyncError(cleanErr)))
			}
			return CodexProjection{}, fmt.Errorf("project Codex skills: %w", ErrCodexConfigLimitExceeded)
		}
		return CodexProjection{}, ErrCodexConfigLimitExceeded
	}
	if previous.Configuration != record.Configuration {
		if err := removeProjectionFile(root, "models_cache.json"); err != nil {
			return CodexProjection{}, err
		}
	}
	// Retire the old daemon cache binding. It is not an alternative read format.
	if err := removeProjectionFile(root, ".models_cache_config.sha256"); err != nil {
		return CodexProjection{}, err
	}
	for _, name := range previous.Assets {
		if !slices.Contains(record.Assets, name) {
			if err := removeProjectionFile(root, name); err != nil {
				return CodexProjection{}, err
			}
		}
	}
	if !opts.probeOnly {
		if opts.testHooks != nil && opts.testHooks.onBeforePublishConfig != nil {
			opts.testHooks.onBeforePublishConfig()
		}
		if verifyErr := verifyFinalProjectionBeforePublish(skillsDir, pluginsDir, filepath.Join(home, "skills"), pluginsCacheState.expectedTarget, syncResult, opts.testHooks); verifyErr != nil {
			if cleanErr := cleanupProjectedCodexSkills(skillsDir, logger); cleanErr != nil {
				return CodexProjection{}, fmt.Errorf("project Codex skills: %w", errors.Join(verifyErr, sanitizeCodexSkillSyncError(cleanErr)))
			}
			return CodexProjection{}, fmt.Errorf("project Codex skills: %w", verifyErr)
		}
	}
	for name, data := range files {
		if data == nil {
			if err := removeProjectionFile(root, name); err != nil {
				return CodexProjection{}, err
			}
		} else if err := replaceProjectionFile(root, name, data); err != nil {
			return CodexProjection{}, err
		}
	}
	if codexAuthRequired(settings, opts.CodexCustomArgs) {
		var authErr error
		if opts.probeOnly {
			authErr = projectAuthentication(root, opts.SharedHome)
		} else {
			authErr = projectAuthenticationCopy(root, opts.SharedHome)
		}
		if authErr != nil {
			return CodexProjection{}, authErr
		}
	} else {
		if logger != nil {
			logger.Info("Codex auth projection skipped", "model_provider", settings["model_provider"])
		}
		if err := removeProjectionFile(root, "auth.json"); err != nil {
			return CodexProjection{}, err
		}
	}
	encoded, err = json.Marshal(record)
	if err != nil {
		return CodexProjection{}, err
	}
	if err := replaceProjectionFile(root, projectionState, encoded); err != nil {
		return CodexProjection{}, err
	}
	committed = true
	if opts.ModelsCache != nil {
		seedCodexModelsCache(root, home, opts.SharedHome, opts.CodexVersion, *opts.ModelsCache, logger)
	}
	return CodexProjection{
		Args:          args,
		ConfigDigest:  configDigest,
		SkillDigest:   skillDigest,
		ModelProvider: codexProjectedModelProvider(settings),
	}, nil
}

// parseCodexProjectionRecord strictly validates an existing
// .linger-projection.json file, rejecting empty files, JSON null, missing
// configuration digests ({}), unknown fields, trailing tokens, and invalid
// asset paths.
func parseCodexProjectionRecord(raw []byte) (projectionRecord, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return projectionRecord{}, errors.New("invalid Codex projection record")
	}
	var record projectionRecord
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&record); err != nil {
		return projectionRecord{}, errors.New("invalid Codex projection record")
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return projectionRecord{}, errors.New("invalid Codex projection record")
	}
	if !isLowerHexSHA256(record.Configuration) {
		return projectionRecord{}, errors.New("invalid Codex projection record")
	}
	for _, name := range record.Assets {
		if !filepath.IsLocal(name) || filepath.Dir(name) != projectionAssets {
			return projectionRecord{}, errors.New("invalid Codex projection asset")
		}
	}
	return record, nil
}

func isLowerHexSHA256(value string) bool {
	if len(value) != 64 {
		return false
	}
	for i := range len(value) {
		ch := value[i]
		if (ch < '0' || ch > '9') && (ch < 'a' || ch > 'f') {
			return false
		}
	}
	return true
}

// failClosedCodexHomeOnConfigError verifies real-directory identity (without
// creating directories or following symlink aliases), validates any existing
// projection record first (so corrupt state is never silently mutated), then
// cleans pre-existing managed Skill links in the pinned real skills directory
// before returning the path-free config error.
func failClosedCodexHomeOnConfigError(home string, opts CodexHomeOptions, configErr error, logger *slog.Logger) error {
	root, openErr := openExistingCodexProjectionRoot(home)
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return sanitizeCodexSkillSyncError(configErr)
		}
		sanitizedErr := sanitizeCodexSkillSyncError(errors.Join(configErr, stripPathError(openErr)))
		if !opts.probeOnly && logger != nil {
			logger.Warn(
				"Codex Skill projection unavailable",
				"error", sanitizedErr,
				"impact", "Codex home preparation failed closed so disable rules and stale skill projections cannot leak",
				"remediation", "fix the Codex config.toml, skill directory size, or skills directory permissions and re-run",
			)
		}
		return fmt.Errorf("project Codex skills: %w", sanitizedErr)
	}
	defer root.Close()
	if source, statErr := os.Stat(opts.SharedHome); statErr == nil {
		if root.Identity().matches(dirIdentityOf(source, opts.SharedHome)) {
			return errors.New("Codex source resolves to the Runtime home")
		}
	}
	previousBytes, prevOK, readErr := root.ReadChildRegularNoFollow(projectionState, maxCodexConfigBytes)
	if readErr != nil {
		if !errors.Is(readErr, os.ErrNotExist) {
			return stripPathError(readErr)
		}
	} else if !prevOK {
		return errors.New("invalid Codex projection record")
	} else if _, parseErr := parseCodexProjectionRecord(previousBytes); parseErr != nil {
		return parseErr
	}
	if opts.probeOnly {
		return sanitizeCodexSkillSyncError(configErr)
	}
	finalErr := configErr
	skillsDir, openSkillsErr := openExistingCodexLocalDirectory(root, "skills")
	if openSkillsErr == nil {
		defer skillsDir.Close()
		if cleanErr := cleanupProjectedCodexSkills(skillsDir, logger); cleanErr != nil {
			finalErr = errors.Join(finalErr, wrapTrustedSkillErr(cleanErr, "cleanup stale Codex Skill projections: %v", stripPathError(cleanErr)))
		}
	} else if !errors.Is(openSkillsErr, os.ErrNotExist) {
		finalErr = errors.Join(finalErr, wrapTrustedSkillErr(openSkillsErr, "open Codex skills directory for cleanup: %v", stripPathError(openSkillsErr)))
	}
	sanitizedErr := sanitizeCodexSkillSyncError(finalErr)
	if logger != nil {
		logger.Warn(
			"Codex Skill projection unavailable",
			"error", sanitizedErr,
			"impact", "Codex home preparation failed closed so disable rules and stale skill projections cannot leak",
			"remediation", "fix the Codex config.toml, skill directory size, or skills directory permissions and re-run",
		)
	}
	return fmt.Errorf("project Codex skills: %w", sanitizedErr)
}

// sanitizeCodexSkillSyncError removes raw host filesystem paths from known
// unreadable-directory and unreadable-config errors while preserving errors.Is
// chains (including errors.Join cleanup failures).
func sanitizeCodexSkillSyncError(err error) error {
	if err == nil {
		return nil
	}
	if multi, ok := err.(interface{ Unwrap() []error }); ok {
		parts := multi.Unwrap()
		sanitized := make([]error, 0, len(parts))
		for _, part := range parts {
			if part != nil {
				sanitized = append(sanitized, sanitizeCodexSkillSyncError(part))
			}
		}
		return errors.Join(sanitized...)
	}
	switch {
	case errors.Is(err, ErrSkillDirectoryUnreadable):
		return ErrSkillDirectoryUnreadable
	case errors.Is(err, ErrCodexConfigUnreadable):
		return ErrCodexConfigUnreadable
	case errors.Is(err, ErrCodexConfigLimitExceeded):
		return ErrCodexConfigLimitExceeded
	default:
		return stripPathError(err)
	}
}

// codexProjectedModelProvider resolves the active model_provider declared in
// config.toml (honoring a legacy profile table when selected), defaulting to
// "openai" when unset.
func codexProjectedModelProvider(settings map[string]any) string {
	provider, _ := settings["model_provider"].(string)
	provider = strings.TrimSpace(provider)
	if profileName, _ := settings["profile"].(string); strings.TrimSpace(profileName) != "" {
		if profiles, ok := settings["profiles"].(map[string]any); ok {
			if profile, ok := profiles[strings.TrimSpace(profileName)].(map[string]any); ok {
				if profileProvider, _ := profile["model_provider"].(string); strings.TrimSpace(profileProvider) != "" {
					provider = strings.TrimSpace(profileProvider)
				}
			}
		}
	}
	if provider == "" {
		return "openai"
	}
	return provider
}

// codexConfigDigest identifies the projected configuration without the MCP
// servers, at the root or in a profile, which the Daemon replaces for every
// Operation.
func codexConfigDigest(settings map[string]any, files, references map[string][]byte) (string, error) {
	withoutMCP := make(map[string]any, len(settings))
	for key, value := range settings {
		switch key {
		case "mcp_servers":
		case "profiles":
			profiles, _ := value.(map[string]any)
			trimmed := make(map[string]any, len(profiles))
			for name, raw := range profiles {
				profile, ok := raw.(map[string]any)
				if !ok {
					trimmed[name] = raw
					continue
				}
				copied := make(map[string]any, len(profile))
				for field, setting := range profile {
					if field != "mcp_servers" {
						copied[field] = setting
					}
				}
				trimmed[name] = copied
			}
			withoutMCP[key] = trimmed
		default:
			withoutMCP[key] = value
		}
	}
	config, err := toml.Marshal(withoutMCP)
	if err != nil {
		return "", err
	}
	projected := make(map[string][]byte, len(files))
	for name, data := range files {
		projected[name] = data
	}
	projected["config.toml"] = config
	encoded, err := json.Marshal(struct {
		Files      map[string][]byte
		References map[string][]byte
	}{projected, references})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:]), nil
}

// codexSandboxArgs returns the daemon-owned `-c` sandbox overrides for Codex.
func codexSandboxArgs(goos string, readOnlySweep bool) []string {
	mode := "workspace-write"
	if readOnlySweep {
		mode = "read-only"
	}
	args := []string{"-c", fmt.Sprintf(`sandbox_mode=%q`, mode)}
	if goos == "windows" {
		args = append(args, "-c", `windows.sandbox="unelevated"`)
	}
	return args
}

// codexPersonalInstructionFiles are the instruction files Codex reads from its
// home; the user's copies never reach an Agent's home.
var codexPersonalInstructionFiles = []string{"instructions.md", "AGENTS.md", "AGENTS.override.md"}

// stripCodexUserKeys keeps personal instructions and hooks out of Agent runs.
// The Daemon supplies instructions and owns the hooks used for reviewed runs.
func stripCodexUserKeys(table map[string]any) {
	for _, key := range []string{"hooks", "instructions", "developer_instructions", "model_instructions_file", "experimental_instructions_file"} {
		delete(table, key)
	}
}

func collectConfigAssets(table map[string]any, home string, opts CodexHomeOptions, files map[string][]byte, references map[string][]byte, scope string) error {
	const key = "model_catalog_json"
	value, exists := table[key]
	if !exists {
		return nil
	}
	path, ok := value.(string)
	if !ok {
		return fmt.Errorf("Codex %s must be a path string", key)
	}
	if path == "" {
		return nil
	}
	source := path
	switch {
	case strings.HasPrefix(path, "~/") || strings.HasPrefix(path, `~\`):
		user := opts.UserHome
		if user == "" {
			user = filepath.Dir(opts.SharedHome)
		}
		source = filepath.Join(user, path[2:])
	case filepath.IsAbs(path):
	case filepath.IsLocal(path):
		source = filepath.Join(opts.SharedHome, path)
	default:
		return fmt.Errorf("Codex %s cannot traverse outside its source home", key)
	}
	data, err := readProjectionSource(source)
	if err != nil {
		return err
	}
	if data == nil {
		return fmt.Errorf("Codex %s references a missing file", key)
	}
	references[scope+"/"+key] = data
	// Always copy referenced catalog files into the isolated runtime home so
	// sandboxed Codex subprocesses can read them even when the source path
	// lives inside a host-denied directory (e.g. ~/.codex/magpie-models.json).
	digest := sha256.Sum256([]byte(scope + "\x00" + key))
	name := filepath.Join(projectionAssets, hex.EncodeToString(digest[:12]))
	files[name] = data
	table[key] = filepath.Join(home, name)
	return nil
}

func readProjectionSource(path string) ([]byte, error) {
	const limit = 32 << 20
	data, regularAndBounded, err := readRegularFileNonBlocking(path, limit)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read Codex projection source %s: %w", filepath.Base(path), stripPathError(err))
	}
	if !regularAndBounded {
		return nil, errors.New("Codex projection source must be a regular file of at most 32 MiB")
	}
	return data, nil
}

type pluginsCacheRollbackState struct {
	mutated        bool
	hadPriorLink   bool
	priorTarget    string
	expectedTarget string
}

// syncPluginsCacheLink updates <home>/plugins/cache strictly through the pinned
// pluginsDir handle BEFORE final-graph skill auditing (P1-2) and records prior
// state so any subsequent projection failure rolls back the link atomically.
func syncPluginsCacheLink(pluginsDir *pinnedDir, source string) (pluginsCacheRollbackState, error) {
	source = filepath.Clean(source)
	var state pluginsCacheRollbackState
	if priorInfo, err := pluginsDir.lstatChild("cache"); err == nil && isLinkFileInfo(priorInfo) {
		if target, readErr := pluginsDir.readlinkChild("cache"); readErr == nil {
			state.hadPriorLink = true
			state.priorTarget = target
		}
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return state, err
	}

	sourceInfo, statErr := os.Stat(source)
	if errors.Is(statErr, os.ErrNotExist) {
		if removeErr := pluginsDir.removeChildTree("cache"); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return state, removeErr
		}
		state.mutated = state.hadPriorLink
		return state, nil
	}
	if statErr != nil {
		return state, statErr
	}
	state.expectedTarget = source
	if state.hadPriorLink && filepath.Clean(state.priorTarget) == source {
		return state, nil
	}
	if removeErr := pluginsDir.removeChildTree("cache"); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
		return state, removeErr
	}
	if sourceInfo.IsDir() {
		if err := createExclusiveDirectoryLinkInDir(pluginsDir, "cache", source); err != nil {
			return state, err
		}
	} else if err := pluginsDir.symlinkChild(source, "cache"); err != nil {
		return state, err
	}
	state.mutated = true
	return state, nil
}

func rollbackPluginsCacheLink(pluginsDir *pinnedDir, state pluginsCacheRollbackState) error {
	if pluginsDir == nil || !state.mutated {
		return nil
	}
	if err := pluginsDir.removeChild("cache"); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if state.hadPriorLink && state.priorTarget != "" {
		if info, statErr := os.Stat(state.priorTarget); statErr == nil && info.IsDir() {
			return createExclusiveDirectoryLinkInDir(pluginsDir, "cache", state.priorTarget)
		}
		return pluginsDir.symlinkChild(state.priorTarget, "cache")
	}
	return nil
}

func openExistingCodexProjectionRoot(path string) (*pinnedDir, error) {
	dir, err := openPinnedDirNoFollow(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		return nil, errors.New("Runtime home must remain a real directory")
	}
	return dir, nil
}

func openExistingCodexLocalDirectory(root *pinnedDir, path string) (*pinnedDir, error) {
	subDir, err := root.openChildDirNoFollow(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		return nil, fmt.Errorf("Runtime home %s must be a real directory", path)
	}
	return subDir, nil
}

func openCodexProjectionRoot(path string) (*pinnedDir, error) {
	if err := privatefs.EnsureDir(path); err != nil {
		return nil, err
	}
	return openExistingCodexProjectionRoot(path)
}

func codexLocalDirectory(root *pinnedDir, path string) error {
	sub, err := root.ensureChildDirNoFollow(path, 0o700)
	if err != nil {
		return fmt.Errorf("Runtime home %s must be a real directory", path)
	}
	return sub.Close()
}

func openExistingProjectionRoot(path string) (*os.Root, error) {
	named, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if named.Mode()&os.ModeSymlink != 0 || !named.IsDir() {
		return nil, errors.New("Runtime home must remain a real directory")
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	opened, e1 := root.Stat(".")
	rechecked, e2 := os.Lstat(path)
	if e1 != nil || e2 != nil || rechecked.Mode()&os.ModeSymlink != 0 || !rechecked.IsDir() || !os.SameFile(opened, named) || !os.SameFile(opened, rechecked) {
		_ = root.Close()
		return nil, errors.New("Runtime home must remain the same real directory")
	}
	return root, nil
}

func openProjectionRoot(path string) (*os.Root, error) {
	if err := privatefs.EnsureDir(path); err != nil {
		return nil, err
	}
	return openExistingProjectionRoot(path)
}

func localProjectionDirectory(root *os.Root, path string) error {
	if err := root.MkdirAll(path, 0o700); err != nil {
		return err
	}
	info, err := root.Lstat(path)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("Runtime home %s must be a real directory", path)
	}
	return nil
}

func removeProjectionFile(root projectionDirHandle, name string) error {
	err := root.Remove(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func replaceProjectionFile(root projectionDirHandle, name string, data []byte) error {
	if !filepath.IsLocal(name) {
		return errors.New("invalid projection destination")
	}
	// The root lease serializes publishers. Remove a stale temporary entry
	// without following it, then create a new inode with exclusive access.
	temporary := name + ".pending"
	if err := removeProjectionFile(root, temporary); err != nil {
		return err
	}
	out, err := root.OpenFile(temporary, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = root.Remove(temporary) }()
	_, writeErr := out.Write(data)
	closeErr := out.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		return err
	}
	// Rename replaces destination links themselves instead of their targets.
	return root.Rename(temporary, name)
}

// Custom providers that do not request OpenAI auth must not receive the user's
// ChatGPT token: an expired token makes app-server refresh it before initialize.
// Any profile or provider override in launch args may switch providers, so it
// keeps authentication projected.
func codexAuthRequired(settings map[string]any, customArgs []string) bool {
	provider, ok := settings["model_provider"].(string)
	if !ok || provider == "" || provider == "openai" {
		return true
	}
	if _, ok := settings["profile"]; ok {
		return true
	}
	for _, arg := range customArgs {
		if strings.Contains(arg, "model_provider") || strings.Contains(arg, "profile") || arg == "-p" {
			return true
		}
	}
	providers, ok := settings["model_providers"].(map[string]any)
	if !ok {
		return true
	}
	entry, ok := providers[provider].(map[string]any)
	if !ok {
		return true
	}
	if value, exists := entry["requires_openai_auth"]; exists && value != false {
		return true
	}
	return false
}

// projectAuthenticationCopy projects auth.json as a confined regular file copy
// inside root so sandboxed Context Runtime homes remain readable when host
// ~/.codex is denied by macOS Seatbelt or Linux Landlock.
func projectAuthenticationCopy(root *pinnedDir, source string) error {
	path := filepath.Join(source, "auth.json")
	data, err := readProjectionSource(path)
	if err != nil {
		return err
	}
	if data == nil {
		return removeProjectionFile(root, "auth.json")
	}
	if existingInfo, statErr := root.lstatChild("auth.json"); statErr == nil && existingInfo.Mode().IsRegular() {
		if existing, ok, readErr := root.ReadChildRegularNoFollow("auth.json", 32<<20); readErr == nil && ok && bytes.Equal(existing, data) {
			if runtime.GOOS == "windows" || existingInfo.Mode().Perm() == 0o600 {
				return nil
			}
		}
	}
	return replaceProjectionFile(root, "auth.json", data)
}

func projectAuthentication(root *pinnedDir, source string) error {
	if runtime.GOOS == "windows" {
		return projectAuthenticationCopy(root, source)
	}
	path := filepath.Join(source, "auth.json")
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return removeProjectionFile(root, "auth.json")
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("Codex authentication source is not a regular file")
	}
	if err := removeProjectionFile(root, "auth.json"); err != nil {
		return err
	}
	return root.symlinkChild(path, "auth.json")
}
