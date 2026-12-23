package native

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"regexp"
	"strings"

	"github.com/pelletier/go-toml/v2"
)

const (
	codexConfigName           = "config.toml"
	codexConfigLimit          = 4 << 20
	codexDefaultModelProvider = "openai"
	// codexOAuthStoreKey selects where Codex keeps MCP OAuth credentials.
	codexOAuthStoreKey = "mcp_oauth_credentials_store"
)

var (
	codexServerNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	errCodexMissingHome    = errors.New("codex: CODEX_HOME env var is not configured; cannot apply the managed MCP set")
)

// codexProjectMCP writes the managed MCP set into <home>/config.toml,
// replacing the mcp_servers namespace and the MCP OAuth credential store and
// keeping every other key. All file access stays inside home.
func codexProjectMCP(home string, raw json.RawMessage) error {
	raw = mcpNamespace(raw)
	if strings.TrimSpace(home) == "" {
		return errCodexMissingHome
	}
	servers, err := codexProjectedServers(raw)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(home)
	if err != nil {
		return fmt.Errorf("open Codex home: %w", err)
	}
	defer root.Close()
	data, err := codexReadConfig(root)
	if err != nil {
		return err
	}
	config := map[string]any{}
	if len(data) > 0 {
		if err := toml.Unmarshal(data, &config); err != nil {
			return fmt.Errorf("decode Codex configuration: %w", err)
		}
	}
	codexDropMCPServers(config)
	config["mcp_servers"] = servers
	// Every managed server carries its access in its URL or headers, never
	// OAuth. The default store asks the OS keyring for each URL server, and
	// on Linux a session bus whose Secret Service never answers blocks the
	// turn and thread/resume until the Run times out.
	config[codexOAuthStoreKey] = "file"
	encoded, err := toml.Marshal(config)
	if err != nil {
		return fmt.Errorf("encode Codex configuration: %w", err)
	}
	if len(encoded) > codexConfigLimit {
		return errors.New("Codex configuration is too large")
	}
	return codexReplaceConfig(root, encoded)
}

// codexReadConfig returns config.toml, or nothing when it does not exist.
// A symlink or other non-regular file is refused.
func codexReadConfig(root *os.Root) ([]byte, error) {
	info, err := root.Lstat(codexConfigName)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("inspect Codex configuration: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("Codex configuration must be a bounded regular file")
	}
	if info.Size() > codexConfigLimit {
		return nil, errors.New("Codex configuration is too large")
	}
	file, err := root.Open(codexConfigName)
	if err != nil {
		return nil, fmt.Errorf("read Codex configuration: %w", err)
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, codexConfigLimit+1))
	if err != nil {
		return nil, fmt.Errorf("read Codex configuration: %w", err)
	}
	if len(data) > codexConfigLimit {
		return nil, errors.New("Codex configuration is too large")
	}
	return data, nil
}

func codexReplaceConfig(root *os.Root, data []byte) (err error) {
	suffix, err := freshToken(12)
	if err != nil {
		return err
	}
	name := ".mcp-" + suffix
	file, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("write Codex configuration: %w", err)
	}
	defer func() {
		if err != nil {
			_ = root.Remove(name)
		}
	}()
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return fmt.Errorf("write Codex configuration: %w", err)
	}
	if err = root.Rename(name, codexConfigName); err != nil {
		return fmt.Errorf("replace Codex configuration: %w", err)
	}
	return nil
}

// codexDropMCPServers removes mcp_servers at the top level and from every
// profile table.
func codexDropMCPServers(config map[string]any) {
	delete(config, "mcp_servers")
	if profiles, ok := config["profiles"].(map[string]any); ok {
		for _, profile := range profiles {
			if table, ok := profile.(map[string]any); ok {
				delete(table, "mcp_servers")
			}
		}
	}
}

// codexProjectedServers maps {"mcpServers":{...}} to Codex's mcp_servers
// table.
func codexProjectedServers(raw json.RawMessage) (map[string]any, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var document any
	if err := decoder.Decode(&document); err != nil {
		return nil, errors.New("MCP configuration must be an object")
	}
	top, ok := document.(map[string]any)
	if !ok {
		return nil, errors.New("MCP configuration must be an object")
	}
	projected := map[string]any{}
	rawServers, present := top["mcpServers"]
	if !present {
		return projected, nil
	}
	servers, ok := rawServers.(map[string]any)
	if !ok {
		return nil, errors.New("mcpServers must be an object")
	}
	for name, value := range servers {
		server, ok := value.(map[string]any)
		if name == "" || !ok {
			return nil, errors.New("MCP server requires a name and object configuration")
		}
		if !codexServerNamePattern.MatchString(name) {
			return nil, errors.New("MCP server name is not supported by Codex")
		}
		projected[name] = codexProjectServer(server)
	}
	return projected, nil
}

func codexProjectServer(server map[string]any) map[string]any {
	out := make(map[string]any, len(server))
	for key, value := range server {
		switch key {
		case "tools", "prompts", "resources":
			continue
		}
		out[key] = codexTOMLValue(value)
	}
	kind, _ := server["type"].(string)
	_, hasURL := server["url"]
	_, hasCommand := server["command"]
	if strings.EqualFold(kind, "http") || (hasURL && !hasCommand) {
		delete(out, "type")
		if headers, ok := out["headers"]; ok {
			if _, exists := out["http_headers"]; !exists {
				out["http_headers"] = headers
			}
			delete(out, "headers")
		}
	}
	return out
}

// codexTOMLValue turns decoded JSON numbers into TOML integers or floats and
// drops nulls, which TOML cannot express.
func codexTOMLValue(value any) any {
	switch typed := value.(type) {
	case json.Number:
		if integer, err := typed.Int64(); err == nil {
			return integer
		}
		float, _ := typed.Float64()
		return float
	case map[string]any:
		out := make(map[string]any, len(typed))
		for key, item := range typed {
			if item != nil {
				out[key] = codexTOMLValue(item)
			}
		}
		return out
	case []any:
		out := make([]any, 0, len(typed))
		for _, item := range typed {
			if item != nil {
				out = append(out, codexTOMLValue(item))
			}
		}
		return out
	}
	return value
}

// codexMCPHash identifies the MCP config a process was given.
func codexMCPHash(raw json.RawMessage) string {
	sum := sha256.Sum256(bytes.TrimSpace(mcpNamespace(raw)))
	return hex.EncodeToString(sum[:])
}

// codexNormalizeModelProvider returns the trimmed model_provider, defaulting
// empty to Codex's built-in "openai" provider.
func codexNormalizeModelProvider(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return codexDefaultModelProvider
	}
	return value
}

// codexBindingFingerprint certifies that a loaded thread was bound under
// the same inputs: the declared ones and the digest of the configuration
// the Daemon projected. A file Codex writes into its home later is not an
// input. Empty means "never reuse".
func codexBindingFingerprint(home, configDigest, modelProvider string, launchConfigArgs []string, spec RunSpec) string {
	if strings.TrimSpace(home) == "" {
		return ""
	}
	hash := sha256.New()
	field := func(value string) {
		_, _ = fmt.Fprintf(hash, "%d:%s\n", len(value), value)
	}
	optional := func(value *string) {
		if value == nil {
			field("nil")
			return
		}
		field("set")
		field(*value)
	}
	field(spec.Dir)
	field(spec.Model)
	field(spec.Effort)
	field(fmt.Sprint(toolOutputTokenLimit(spec.ContextWindow)))
	baseInstructions, developerInstructions := codexEffectiveInstructions(spec)
	optional(baseInstructions)
	optional(developerInstructions)
	field(spec.Title)
	reviewHook := spec.CodexPermissionHook != nil && spec.CodexPermissionHook.ReviewPermissions
	stopHook := spec.CodexPermissionHook != nil && spec.CodexPermissionHook.StopHook
	readOnlySweep := spec.CodexPermissionHook != nil && spec.CodexPermissionHook.ReadOnlySweep
	field(fmt.Sprintf("%t:%t:%t", reviewHook, stopHook, readOnlySweep))
	// Dynamic tools are registered only at thread/start. A prepared thread
	// without them cannot serve the first negotiated Run. Never key on tokens.
	if codexRunToolsEnabled(spec) {
		field("teamhub-run-communication-v1")
	}
	field(spec.ShellTextHook)
	field(configDigest)
	field(codexNormalizeModelProvider(modelProvider))
	field(fmt.Sprint(len(launchConfigArgs)))
	for _, arg := range launchConfigArgs {
		field(arg)
	}
	return hex.EncodeToString(hash.Sum(nil))
}

// codexStaticPrefixEndMarker must match StaticPrefixEndMarker in
// apps/computer/local-daemon/internal/linger/context/resolver.go and
// STATIC_PREFIX_END_MARKER in apps/node-services/src/agent/prompt/prefix-boundary.ts.
const codexStaticPrefixEndMarker = "<!-- LINGER_STATIC_PREFIX_END -->"

func codexJoinSections(parts ...string) string {
	nonEmpty := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			nonEmpty = append(nonEmpty, trimmed)
		}
	}
	return strings.Join(nonEmpty, "\n\n")
}

func codexStripPrefixMarker(text string) string {
	if !strings.Contains(text, codexStaticPrefixEndMarker) {
		return text
	}
	before, after, _ := strings.Cut(text, codexStaticPrefixEndMarker)
	after = strings.ReplaceAll(after, codexStaticPrefixEndMarker, "")
	return codexJoinSections(before, after)
}

// codexEffectiveInstructions returns the cache-friendly (baseInstructions,
// developerInstructions) pair sent to Codex thread/start and thread/resume.
// Whenever shared developer instructions coexist with per-Agent base
// instructions (with or without StaticPrefixEndMarker), the shared static
// prefix is placed first in baseInstructions ahead of per-Agent instructions
// and the dynamic tail so cross-agent Prompt Cache prefixes stay aligned.
// StaticPrefixEndMarker is always consumed and never emitted to Codex.
func codexEffectiveInstructions(spec RunSpec) (*string, *string) {
	base := ""
	if spec.BaseInstructions != nil {
		base = strings.TrimSpace(*spec.BaseInstructions)
	}
	dev := ""
	if spec.DeveloperInstructions != nil {
		dev = strings.TrimSpace(*spec.DeveloperInstructions)
	}
	if dev != "" && strings.Contains(dev, codexStaticPrefixEndMarker) {
		staticPart, dynamicPart, _ := strings.Cut(dev, codexStaticPrefixEndMarker)
		dynamicPart = strings.ReplaceAll(dynamicPart, codexStaticPrefixEndMarker, "")
		merged := codexJoinSections(staticPart, codexStripPrefixMarker(base), dynamicPart)
		if merged == "" {
			return nil, nil
		}
		return &merged, nil
	}
	if base != "" && strings.Contains(base, codexStaticPrefixEndMarker) {
		cleanBase := codexStripPrefixMarker(base)
		cleanDev := codexStripPrefixMarker(dev)
		if cleanDev != "" {
			merged := codexJoinSections(cleanBase, cleanDev)
			return &merged, nil
		}
		if cleanBase == "" {
			return nil, nil
		}
		return &cleanBase, nil
	}
	if base != "" && dev != "" {
		merged := codexJoinSections(dev, base)
		return &merged, nil
	}
	if spec.BaseInstructions != nil || spec.DeveloperInstructions != nil {
		var resolvedBase, resolvedDev *string
		if spec.BaseInstructions != nil {
			value := codexStripPrefixMarker(*spec.BaseInstructions)
			resolvedBase = &value
		}
		if spec.DeveloperInstructions != nil {
			value := codexStripPrefixMarker(*spec.DeveloperInstructions)
			resolvedDev = &value
		}
		return resolvedBase, resolvedDev
	}
	if spec.SystemPrompt != "" {
		value := codexStripPrefixMarker(spec.SystemPrompt)
		return nil, &value
	}
	return nil, nil
}
