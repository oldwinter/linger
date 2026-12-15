package permission

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
)

// PolicyMode selects the hard local enforcement mode applied by Reviewer.
type PolicyMode string

const (
	// PolicyModeDefault applies standard TeamHub permission review and allowlists.
	PolicyModeDefault PolicyMode = "default"
	// PolicyModeReadOnlySweep enforces code-level hard read-only restrictions
	// for proactive Look Around sweeps regardless of LLM instructions.
	PolicyModeReadOnlySweep PolicyMode = "read_only_sweep"
	// EnvPolicyMode is the internal OperationSpec environment key that carries
	// the resolved PolicyMode into daemon preparation and reviewer wiring.
	EnvPolicyMode = "LINGER_POLICY_MODE"
	// ReadOnlySweepBlockedPrefix prefixes denial messages returned under
	// PolicyModeReadOnlySweep so runtimes and logs can recognize hard blocks.
	ReadOnlySweepBlockedPrefix   = "READ_ONLY_SWEEP_BLOCKED: "
	maxReadOnlySweepCommandBytes = 8192
)

// ValidateStrictLexicalText verifies that a shell command string is non-empty,
// within maxBytes, and free of null bytes, newlines, line separators, Unicode
// smart quotes, and control characters. Shared by both read_only_sweep and
// Routine precheck lexical sandboxes.
func ValidateStrictLexicalText(raw string, maxBytes int) error {
	if strings.TrimSpace(raw) == "" {
		return errors.New("empty shell command")
	}
	if maxBytes > 0 && len(raw) > maxBytes {
		return fmt.Errorf("shell command exceeds %d bytes", maxBytes)
	}
	for _, r := range raw {
		switch {
		case r == '\n' || r == '\r' || r == '\x00' || r == '\u2028' || r == '\u2029':
			return errors.New("multiline commands, heredocs, and null bytes are forbidden")
		case r == '\u2018' || r == '\u2019' || r == '\u201c' || r == '\u201d':
			return errors.New("smart quotes are forbidden")
		case r != ' ' && r != '\t' && (r < 0x20 || r == 0x7f || unicode.IsControl(r)):
			return errors.New("control characters are forbidden")
		}
	}
	return nil
}

// ParsePolicyMode validates and canonicalizes a wire policy mode value.
// An empty string defaults to PolicyModeDefault; unknown values are rejected.
func ParsePolicyMode(raw string) (PolicyMode, error) {
	switch PolicyMode(strings.TrimSpace(raw)) {
	case "", PolicyModeDefault:
		return PolicyModeDefault, nil
	case PolicyModeReadOnlySweep:
		return PolicyModeReadOnlySweep, nil
	default:
		return "", fmt.Errorf("unsupported permission policy mode %q", raw)
	}
}

// PolicyModeFromEnv reads the resolved policy mode from an OperationSpec
// environment map, defaulting to PolicyModeDefault when unset.
func PolicyModeFromEnv(env map[string]string) PolicyMode {
	for key, value := range env {
		if strings.EqualFold(key, EnvPolicyMode) {
			if strings.EqualFold(strings.TrimSpace(value), string(PolicyModeReadOnlySweep)) {
				return PolicyModeReadOnlySweep
			}
			return PolicyModeDefault
		}
	}
	return PolicyModeDefault
}

// PolicyMode returns the effective hard policy mode for this Reviewer.
func (r *Reviewer) PolicyMode() PolicyMode {
	if r == nil {
		return PolicyModeDefault
	}
	if r.Mode == PolicyModeReadOnlySweep || r.Environment.PolicyMode == PolicyModeReadOnlySweep {
		return PolicyModeReadOnlySweep
	}
	return PolicyModeDefault
}

// ClaudeReadOnlySweepDisallowedTools returns the explicit Claude tool denylist
// used alongside Reviewer enforcement during read_only_sweep runs.
func ClaudeReadOnlySweepDisallowedTools() []string {
	return []string{
		"Write",
		"Edit",
		"MultiEdit",
		"NotebookEdit",
		"WebFetch",
		"WebSearch",
		"Task",
		"Agent",
		"TodoWrite",
		"AskUserQuestion",
		"Skill",
		"SlashCommand",
	}
}

// CodexReadOnlySweepRules returns a restrictive Codex execpolicy file that
// allows no shell prefixes without passing through the PermissionRequest hook.
func CodexReadOnlySweepRules() string {
	return "# Written by the Linger Computer Daemon for read_only_sweep mode; all shell commands require hard policy review.\n"
}

var readOnlySweepFileTools = map[string]bool{
	"Read":              true,
	"Grep":              true,
	"Glob":              true,
	"LS":                true,
	"ListDir":           true,
	"ReadFile":          true,
	"Find":              true,
	"Search":            true,
	"View":              true,
	"read":              true,
	"grep":              true,
	"glob":              true,
	"ls":                true,
	"read_file":         true,
	"list_dir":          true,
	"find_by_name":      true,
	"grep_search":       true,
	"view_file":         true,
	"view_file_outline": true,
	"view_code_item":    true,
}

var readOnlySweepShellTools = map[string]bool{
	"Bash":        true,
	"bash":        true,
	"Shell":       true,
	"shell":       true,
	"PowerShell":  true,
	"powershell":  true,
	"run_command": true,
}

var readOnlySweepExplicitlyBlockedTools = map[string]string{
	"Write":               "file write tools are disabled in read_only_sweep mode",
	"write":               "file write tools are disabled in read_only_sweep mode",
	"WriteFile":           "file write tools are disabled in read_only_sweep mode",
	"write_file":          "file write tools are disabled in read_only_sweep mode",
	"write_to_file":       "file write tools are disabled in read_only_sweep mode",
	"CreateFile":          "file write tools are disabled in read_only_sweep mode",
	"Edit":                "file edit tools are disabled in read_only_sweep mode",
	"edit":                "file edit tools are disabled in read_only_sweep mode",
	"MultiEdit":           "file edit tools are disabled in read_only_sweep mode",
	"edit_file":           "file edit tools are disabled in read_only_sweep mode",
	"NotebookEdit":        "file edit tools are disabled in read_only_sweep mode",
	"apply_patch":         "patch tools are disabled in read_only_sweep mode",
	"Patch":               "patch tools are disabled in read_only_sweep mode",
	"Delete":              "file delete tools are disabled in read_only_sweep mode",
	"Remove":              "file delete tools are disabled in read_only_sweep mode",
	"str_replace_editor":  "file edit tools are disabled in read_only_sweep mode",
	"write_stdin":         "interactive stdin writes are disabled in read_only_sweep mode",
	"request_permissions": "permission escalation is disabled in read_only_sweep mode",
	"WebFetch":            "network fetch tools are disabled in read_only_sweep mode",
	"WebSearch":           "web search tools are disabled in read_only_sweep mode",
	"Fetch":               "network fetch tools are disabled in read_only_sweep mode",
	"Task":                "subagent and task spawning tools are disabled in read_only_sweep mode",
	"Agent":               "subagent and task spawning tools are disabled in read_only_sweep mode",
	"Subagent":            "subagent and task spawning tools are disabled in read_only_sweep mode",
	"invoke_subagent":     "subagent and task spawning tools are disabled in read_only_sweep mode",
	"define_subagent":     "subagent and task spawning tools are disabled in read_only_sweep mode",
	"Dispatch":            "subagent and task spawning tools are disabled in read_only_sweep mode",
	"SendMessage":         "messaging tools are disabled in read_only_sweep mode",
	"send_message":        "messaging tools are disabled in read_only_sweep mode",
	"TodoWrite":           "state mutation tools are disabled in read_only_sweep mode",
	"AskUserQuestion":     "interactive user prompts are disabled in read_only_sweep mode",
	"Skill":               "skill execution tools are disabled in read_only_sweep mode",
	"SlashCommand":        "slash command execution is disabled in read_only_sweep mode",
}

// EvaluateReadOnlySweep enforces the deterministic code-level policy for a
// single tool invocation under PolicyModeReadOnlySweep. It never delegates to
// an LLM judge or human approval card: every call is strictly Allow or Deny.
func EvaluateReadOnlySweep(request Request, workspace string) Verdict {
	tool := strings.TrimSpace(request.Action.Tool)
	if tool == "" {
		return sweepDeny("missing tool name")
	}
	if strings.ContainsRune(request.Action.Input, '\x00') || strings.ContainsRune(request.Action.Command, '\x00') {
		return sweepDeny("null bytes are forbidden in tool input")
	}
	lowerTool := strings.ToLower(tool)
	if strings.HasPrefix(lowerTool, "mcp__") || strings.Contains(tool, "__") {
		return sweepDeny("MCP tools are disabled in read_only_sweep mode")
	}
	if reason, blocked := readOnlySweepExplicitlyBlockedTools[tool]; blocked {
		return sweepDeny(reason)
	}
	if readOnlySweepFileTools[tool] {
		if reason := checkReadOnlySweepProtectedPaths(tool, request.Action.Input, workspace); reason != "" {
			return sweepDeny(reason)
		}
		return Verdict{Decision: Allow}
	}
	if readOnlySweepShellTools[tool] {
		command, reason := extractAndValidateSweepCommand(request.Action, workspace)
		if reason != "" {
			return sweepDeny(reason)
		}
		ok, reason := evaluateReadOnlySweepCommandInWorkspace(command, workspace)
		if ok {
			return Verdict{Decision: Allow}
		}
		return sweepDeny(reason)
	}
	return sweepDeny(fmt.Sprintf("tool %q is not in the read_only_sweep allowlist", tool))
}

var readOnlySweepPathKeys = map[string]bool{
	"filepath":         true,
	"path":             true,
	"paths":            true,
	"targetfile":       true,
	"targetpath":       true,
	"directory":        true,
	"dir":              true,
	"directorypath":    true,
	"dirpath":          true,
	"searchpath":       true,
	"searchdir":        true,
	"searchdirectory":  true,
	"absolutepath":     true,
	"root":             true,
	"rootdir":          true,
	"rootpath":         true,
	"basepath":         true,
	"basedir":          true,
	"workdir":          true,
	"workingdirectory": true,
	"cwd":              true,
	"file":             true,
	"files":            true,
	"filename":         true,
	"include":          true,
	"includes":         true,
}

func normalizeSweepKey(key string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(key)) {
		if r == '_' || r == '-' || r == ' ' {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func isReadOnlySweepPathKey(normKey string, includePattern bool) bool {
	if readOnlySweepPathKeys[normKey] || normKey == "glob" || (includePattern && normKey == "pattern") {
		return true
	}
	return strings.HasSuffix(normKey, "path") ||
		strings.HasSuffix(normKey, "dir") ||
		strings.HasSuffix(normKey, "directory") ||
		strings.HasSuffix(normKey, "file")
}

func checkReadOnlySweepProtectedPaths(tool, inputJSON, workspace string) string {
	trimmed := strings.TrimSpace(inputJSON)
	if trimmed == "" {
		return ""
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
		return "malformed non-JSON tool input is forbidden in read_only_sweep mode"
	}
	if payload == nil {
		return "malformed non-object tool input is forbidden in read_only_sweep mode"
	}
	isGlobTool := strings.EqualFold(tool, "glob") || strings.EqualFold(tool, "find_by_name") || strings.EqualFold(tool, "find")
	var paths []string
	collectSweepPaths(payload, isGlobTool, &paths)
	for _, candidate := range paths {
		if reason := confineSweepPath(candidate, workspace); reason != "" {
			return reason
		}
	}
	return ""
}

func collectSweepPaths(node any, includePattern bool, out *[]string) {
	m, ok := node.(map[string]any)
	if !ok {
		return
	}
	for k, v := range m {
		normKey := normalizeSweepKey(k)
		isPathKey := isReadOnlySweepPathKey(normKey, includePattern)
		switch typed := v.(type) {
		case string:
			if isPathKey && strings.TrimSpace(typed) != "" {
				*out = append(*out, typed)
			}
		case []any:
			for _, elem := range typed {
				if isPathKey {
					if s, ok := elem.(string); ok && strings.TrimSpace(s) != "" {
						*out = append(*out, s)
					}
				}
				collectSweepPaths(elem, includePattern, out)
			}
		case map[string]any:
			collectSweepPaths(typed, includePattern, out)
		}
	}
}

func confineSweepPath(candidate, workspace string) string {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" {
		return ""
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return "null byte in path is forbidden in read_only_sweep mode"
	}
	if strings.HasPrefix(trimmed, "~") {
		return fmt.Sprintf("home-relative path %q is forbidden in read_only_sweep mode", candidate)
	}
	if isSweepProtectedPath(trimmed, workspace) {
		return fmt.Sprintf("access to protected workspace path %q is forbidden in read_only_sweep mode", candidate)
	}

	ws := strings.TrimSpace(workspace)
	if ws == "" {
		if LooksLikeExternalGitPath(trimmed) {
			return fmt.Sprintf("external path %q is forbidden in read_only_sweep mode", candidate)
		}
		if realPath, err := filepath.EvalSymlinks(trimmed); err == nil {
			if isSweepProtectedPath(realPath, "") {
				return fmt.Sprintf("symlink target for %q points to protected path in read_only_sweep mode", candidate)
			}
			if cwd, cwdErr := os.Getwd(); cwdErr == nil {
				if resolvedCwd, resErr := filepath.EvalSymlinks(cwd); resErr == nil {
					rel, relErr := filepath.Rel(filepath.Clean(resolvedCwd), filepath.Clean(realPath))
					if relErr != nil || !isSweepWithinRel(rel) {
						return fmt.Sprintf("symlink target for %q escapes working directory in read_only_sweep mode", candidate)
					}
					if rel != "." && IsProtectedWorkspacePath(rel) {
						return fmt.Sprintf("symlink target for %q points to protected workspace path in read_only_sweep mode", candidate)
					}
				}
			}
		} else if info, lerr := os.Lstat(trimmed); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
			return fmt.Sprintf("dangling symlink %q is forbidden in read_only_sweep mode", candidate)
		}
		return ""
	}

	absWS := filepath.Clean(ws)
	if !filepath.IsAbs(absWS) {
		if resolved, err := filepath.Abs(absWS); err == nil {
			absWS = filepath.Clean(resolved)
		}
	}

	var lexTarget string
	switch {
	case filepath.IsAbs(trimmed) || isWindowsDrivePath(trimmed):
		lexTarget = filepath.Clean(trimmed)
	case strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`):
		return fmt.Sprintf("path %q escapes workspace in read_only_sweep mode", candidate)
	default:
		lexTarget = filepath.Clean(filepath.Join(absWS, trimmed))
	}

	rel, err := filepath.Rel(absWS, lexTarget)
	if err != nil || !isSweepWithinRel(rel) {
		return fmt.Sprintf("path %q escapes workspace in read_only_sweep mode", candidate)
	}
	if rel != "." && IsProtectedWorkspacePath(rel) {
		return fmt.Sprintf("access to protected workspace path %q is forbidden in read_only_sweep mode", candidate)
	}

	// Resolve symlinks along the deepest existing prefix when the workspace exists
	// on disk so symlinks escaping the workspace or targeting protected dotfiles
	// cannot bypass lexical path checks.
	if resolvedWS, wsErr := filepath.EvalSymlinks(absWS); wsErr == nil {
		resolvedWS = filepath.Clean(resolvedWS)
		targetForEval := lexTarget
		if !filepath.IsAbs(trimmed) && !isWindowsDrivePath(trimmed) {
			targetForEval = filepath.Clean(filepath.Join(resolvedWS, trimmed))
		}
		realPath, evalErr := evalSweepSymlinksWithMissingTail(targetForEval)
		if evalErr != nil {
			return fmt.Sprintf("path %q cannot be resolved safely inside workspace in read_only_sweep mode", candidate)
		}
		realRel, relErr := filepath.Rel(resolvedWS, realPath)
		if relErr != nil || !isSweepWithinRel(realRel) {
			return fmt.Sprintf("symlink path %q escapes workspace in read_only_sweep mode", candidate)
		}
		if realRel != "." && IsProtectedWorkspacePath(realRel) {
			return fmt.Sprintf("symlink target for %q points to protected workspace path in read_only_sweep mode", candidate)
		}
	}
	return ""
}

func isSweepWithinRel(rel string) bool {
	if rel == "." {
		return true
	}
	if filepath.IsAbs(rel) || rel == ".." {
		return false
	}
	if strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return false
	}
	return !slices.Contains(strings.Split(filepath.ToSlash(rel), "/"), "..")
}

func isSweepSymlinkPath(target string) bool {
	info, err := os.Lstat(target)
	return err == nil && info.Mode()&os.ModeSymlink != 0
}

func evalSweepSymlinksWithMissingTail(target string) (string, error) {
	cleaned := filepath.Clean(target)
	var missing []string
	cur := cleaned
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			parts := make([]string, 0, len(missing)+1)
			parts = append(parts, resolved)
			for i := len(missing) - 1; i >= 0; i-- {
				parts = append(parts, missing[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		if isSweepSymlinkPath(cur) {
			return "", errors.New("dangling symlink cannot be resolved safely")
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
	}
}

func isProtectedHostSystemPath(slashed string) bool {
	cleaned := strings.ToLower(path.Clean(slashed))
	if cleaned == "/etc" || strings.HasPrefix(cleaned, "/etc/") ||
		cleaned == "/private/etc" || strings.HasPrefix(cleaned, "/private/etc/") ||
		cleaned == "/library/keychains" || strings.HasPrefix(cleaned, "/library/keychains/") {
		return true
	}
	// Block macOS user Library directories (/Users/<user>/Library/...).
	if strings.HasPrefix(cleaned, "/users/") {
		parts := strings.Split(strings.TrimPrefix(cleaned, "/"), "/")
		if len(parts) >= 3 && parts[2] == "library" {
			return true
		}
	}
	return false
}

func isSweepProtectedPath(candidate, workspace string) bool {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" {
		return false
	}
	if workspace != "" && filepath.IsAbs(workspace) && filepath.IsAbs(trimmed) {
		if rel, err := filepath.Rel(workspace, filepath.Clean(trimmed)); err == nil &&
			rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return IsProtectedWorkspacePath(rel)
		}
	}
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) {
		slashed := strings.ReplaceAll(trimmed, `\`, "/")
		return isProtectedHostSystemPath(slashed) || hasProtectedSegment(slashed, false)
	}
	return IsProtectedWorkspacePath(trimmed)
}

func sweepDeny(reason string) Verdict {
	return Verdict{
		Decision: Deny,
		Message:  ReadOnlySweepBlockedPrefix + reason,
	}
}

func extractAndValidateSweepCommand(action Action, workspace string) (string, string) {
	command := strings.TrimSpace(action.Command)
	trimmedInput := strings.TrimSpace(action.Input)
	if trimmedInput == "" {
		return command, ""
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(trimmedInput), &payload); err != nil {
		return "", "malformed non-JSON shell tool input is forbidden in read_only_sweep mode"
	}
	if payload == nil {
		return "", "malformed non-object shell tool input is forbidden in read_only_sweep mode"
	}
	for k, v := range payload {
		normKey := normalizeSweepKey(k)
		switch normKey {
		case "command", "commandline", "cmd":
			if v == nil {
				continue
			}
			s, ok := v.(string)
			if !ok {
				return "", "non-string command parameter is forbidden in read_only_sweep mode"
			}
			trimmed := strings.TrimSpace(s)
			if trimmed == "" {
				continue
			}
			if command != "" && command != trimmed {
				return "", "conflicting command keys are forbidden in read_only_sweep mode"
			}
			command = trimmed
		case "cwd", "workdir", "workingdirectory":
			if v == nil {
				continue
			}
			s, ok := v.(string)
			if !ok {
				return "", "non-string working directory parameter is forbidden in read_only_sweep mode"
			}
			if strings.TrimSpace(s) != "" {
				if reason := confineSweepPath(s, workspace); reason != "" {
					return "", reason
				}
			}
		}
	}
	return command, ""
}

// EvaluateReadOnlySweepCommand strictly parses a single shell command and
// reports whether it is permitted under PolicyModeReadOnlySweep. When denied,
// reason explains the exact policy violation.
func EvaluateReadOnlySweepCommand(command string) (bool, string) {
	return evaluateReadOnlySweepCommandInWorkspace(command, "")
}

func evaluateReadOnlySweepCommandInWorkspace(command, workspace string) (bool, string) {
	words, reason := parseSweepCommand(command)
	if reason != "" {
		return false, reason
	}
	program := words[0]
	args := words[1:]
	switch program {
	case "git":
		return validateReadOnlyGitInWorkspace(args, workspace)
	case "gh":
		return validateReadOnlyGH(args)
	case "teamhub":
		return validateReadOnlyTeamHub(args)
	default:
		return false, fmt.Sprintf("command %q is not in the read_only_sweep shell allowlist", program)
	}
}

// parseSweepCommand parses a single simple command while hard-blocking shell
// metacharacters, command chaining, pipes, redirections, subshells, command
// substitution, unsafe double quotes, environment assignments, newlines,
// control characters, smart quotes, and path-qualified binaries.
func parseSweepCommand(command string) ([]string, string) {
	if err := ValidateStrictLexicalText(command, maxReadOnlySweepCommandBytes); err != nil {
		return nil, err.Error()
	}

	var words []string
	i := 0
	for i < len(command) {
		for i < len(command) && (command[i] == ' ' || command[i] == '\t') {
			i++
		}
		if i >= len(command) {
			break
		}
		var word strings.Builder
		hasContent := false
		for i < len(command) {
			c := command[i]
			if c == ' ' || c == '\t' {
				break
			}
			switch {
			case c == '\'':
				closing := strings.IndexByte(command[i+1:], '\'')
				if closing < 0 {
					return nil, "unterminated single quote"
				}
				segment := command[i+1 : i+1+closing]
				if strings.Contains(segment, "$(") || strings.ContainsRune(segment, '`') {
					return nil, "command substitution is forbidden"
				}
				word.WriteString(segment)
				i += closing + 2
				hasContent = true
			case c == '"':
				closing := strings.IndexByte(command[i+1:], '"')
				if closing < 0 {
					return nil, "unterminated double quote"
				}
				segment := command[i+1 : i+1+closing]
				if strings.ContainsAny(segment, "$`\\!%") {
					return nil, "expansion and escape characters inside double quotes are forbidden"
				}
				word.WriteString(segment)
				i += closing + 2
				hasContent = true
			case c == '|' || c == ';' || c == '&':
				return nil, "shell chaining and pipes are forbidden"
			case c == '>' || c == '<':
				return nil, "shell redirections are forbidden"
			case c == '$' || c == '`' || c == '%':
				return nil, "command substitution and variable expansion are forbidden"
			case c == '(' || c == ')' || c == '{' || c == '}':
				return nil, "subshells and command groups are forbidden"
			case c == '\\' || c == '!' || c == '#' || c == '*' || c == '?' || c == '[' || c == ']':
				return nil, "shell metacharacters and expansions are forbidden"
			case c == '@':
				if !hasContent {
					return nil, "leading @ splatting is forbidden"
				}
				word.WriteByte(c)
				i++
				hasContent = true
			case c == '~':
				if !hasContent || strings.HasSuffix(word.String(), "=") {
					return nil, "tilde home expansion is forbidden"
				}
				word.WriteByte(c)
				i++
				hasContent = true
			case shellWordByte(c):
				word.WriteByte(c)
				i++
				hasContent = true
			default:
				return nil, fmt.Sprintf("unsupported shell character %q", c)
			}
		}
		if !hasContent {
			return nil, "empty token in command"
		}
		words = append(words, word.String())
	}

	if len(words) == 0 {
		return nil, "empty shell command"
	}
	if strings.Contains(words[0], "=") {
		return nil, "inline environment variable mutation is forbidden"
	}
	if strings.ContainsAny(words[0], "/\\") {
		return nil, "path-qualified executables are forbidden"
	}
	return words, ""
}

// ReadOnlyGitInvocation holds the parsed global -C directories, subcommand
// name, and subcommand arguments from a validated read-only git invocation.
type ReadOnlyGitInvocation struct {
	GlobalCDirs []string
	Subcommand  string
	SubArgs     []string
}

// ValidateReadOnlyGit checks whether git arguments satisfy the read-only allowlist.
func ValidateReadOnlyGit(args []string) (bool, string) {
	return validateReadOnlyGit(args)
}

// ValidateReadOnlyGitInWorkspace validates git arguments against the read-only
// allowlist and protected workspace paths, returning the parsed invocation so
// callers such as precheck share the exact same subcommand and flag logic.
func ValidateReadOnlyGitInWorkspace(args []string, workspace string) (ReadOnlyGitInvocation, bool, string) {
	return validateAndParseReadOnlyGitInWorkspace(args, workspace)
}

// ExtractGitSubcommand skips standard git global flags before the subcommand
// and returns the subcommand name and its remaining arguments.
func ExtractGitSubcommand(args []string) (string, []string) {
	idx := 0
	for idx < len(args) && strings.HasPrefix(args[idx], "-") {
		flag := args[idx]
		if flag == "--" {
			return "", nil
		}
		switch flag {
		case "-C", "-c", "--config-env", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--attr-source":
			idx += 2
		default:
			idx++
		}
	}
	if idx >= len(args) {
		return "", nil
	}
	return args[idx], args[idx+1:]
}

// ValidateReadOnlyGH checks whether gh arguments satisfy the read-only allowlist.
func ValidateReadOnlyGH(args []string) (bool, string) {
	return validateReadOnlyGH(args)
}

// ValidateReadOnlyTeamHub checks whether teamhub arguments satisfy the read-only allowlist.
func ValidateReadOnlyTeamHub(args []string) (bool, string) {
	return validateReadOnlyTeamHub(args)
}

// validateReadOnlyGit permits only safe read-only git subcommands and rejects
// configuration injection, arbitrary command execution, output redirection flags,
// protected workspace path reads, and all repository mutations.
func validateReadOnlyGit(args []string) (bool, string) {
	return validateReadOnlyGitInWorkspace(args, "")
}

func validateReadOnlyGitInWorkspace(args []string, workspace string) (bool, string) {
	_, ok, reason := validateAndParseReadOnlyGitInWorkspace(args, workspace)
	return ok, reason
}

func validateAndParseReadOnlyGitInWorkspace(args []string, workspace string) (ReadOnlyGitInvocation, bool, string) {
	if len(args) == 0 {
		return ReadOnlyGitInvocation{}, false, "git requires an allowlisted read-only subcommand"
	}
	var globalCDirs []string
	effectiveDir := ""
	if strings.TrimSpace(workspace) != "" {
		effectiveDir = filepath.Clean(workspace)
	}
	idx := 0
	for idx < len(args) && strings.HasPrefix(args[idx], "-") {
		flag := args[idx]
		switch {
		case flag == "--no-pager" || flag == "--literal-pathspecs":
			idx++
		case flag == "-C":
			if idx+1 >= len(args) || strings.TrimSpace(args[idx+1]) == "" || strings.HasPrefix(args[idx+1], "-") {
				return ReadOnlyGitInvocation{}, false, "git -C requires a repository directory path"
			}
			dir := args[idx+1]
			if isGitExternalPathOperand(dir, workspace) {
				return ReadOnlyGitInvocation{}, false, fmt.Sprintf("git -C external path %q is forbidden in read_only_sweep mode", dir)
			}
			if isSweepProtectedPath(dir, workspace) {
				return ReadOnlyGitInvocation{}, false, fmt.Sprintf("git -C protected path %q is forbidden in read_only_sweep mode", dir)
			}
			candidateDir := dir
			if effectiveDir != "" && !filepath.IsAbs(dir) && !isWindowsDrivePath(dir) {
				candidateDir = filepath.Join(effectiveDir, dir)
			}
			if reason := confineSweepPath(candidateDir, workspace); reason != "" {
				return ReadOnlyGitInvocation{}, false, fmt.Sprintf("git -C %s", reason)
			}
			if effectiveDir != "" {
				effectiveDir = filepath.Clean(candidateDir)
			} else {
				effectiveDir = filepath.Clean(filepath.Join(effectiveDir, dir))
			}
			globalCDirs = append(globalCDirs, dir)
			idx += 2
		default:
			return ReadOnlyGitInvocation{}, false, fmt.Sprintf("git global flag %q is forbidden in read_only_sweep mode", flag)
		}
	}
	if idx >= len(args) {
		return ReadOnlyGitInvocation{}, false, "git requires an allowlisted read-only subcommand"
	}
	subcommand := args[idx]
	subArgs := args[idx+1:]
	inv := ReadOnlyGitInvocation{
		GlobalCDirs: globalCDirs,
		Subcommand:  subcommand,
		SubArgs:     subArgs,
	}

	for _, arg := range subArgs {
		if reason := checkBannedGitArgForSubcommand(subcommand, arg); reason != "" {
			return ReadOnlyGitInvocation{}, false, reason
		}
		if reason := checkGitProtectedOperand(arg, workspace); reason != "" {
			return ReadOnlyGitInvocation{}, false, reason
		}
		if name, eqVal, hasEq := strings.Cut(arg, "="); hasEq && eqVal != "" {
			if name == "--relative" || name == "--skip-to" || name == "--rotate-to" || name == "--prefix" || name == "--git-path" {
				if reason := checkGitProtectedOperand(eqVal, workspace); reason != "" {
					return ReadOnlyGitInvocation{}, false, reason
				}
			}
		}
		if (subcommand == "log" || subcommand == "show") && strings.HasPrefix(arg, "-L") && len(arg) > 2 {
			if reason := checkGitProtectedOperand(arg[2:], workspace); reason != "" {
				return ReadOnlyGitInvocation{}, false, reason
			}
		}
	}

	switch subcommand {
	case "status", "log", "show", "rev-parse", "ls-files", "ls-tree", "rev-list", "merge-base", "describe", "shortlog", "blame":
		return inv, true, ""
	case "diff":
		if ok, reason := validateReadOnlyGitDiff(subArgs, workspace, effectiveDir); !ok {
			return ReadOnlyGitInvocation{}, false, reason
		}
		return inv, true, ""
	case "branch":
		if ok, reason := validateReadOnlyGitBranch(subArgs); !ok {
			return ReadOnlyGitInvocation{}, false, reason
		}
		return inv, true, ""
	case "tag":
		if ok, reason := validateReadOnlyGitTag(subArgs); !ok {
			return ReadOnlyGitInvocation{}, false, reason
		}
		return inv, true, ""
	case "remote":
		if ok, reason := validateReadOnlyGitRemote(subArgs); !ok {
			return ReadOnlyGitInvocation{}, false, reason
		}
		return inv, true, ""
	default:
		return ReadOnlyGitInvocation{}, false, fmt.Sprintf("git subcommand %q is not in the read_only_sweep allowlist", subcommand)
	}
}

func validateReadOnlyGitDiff(subArgs []string, workspace, effectiveDir string) (bool, string) {
	afterDoubleDash := false
	baseDir := effectiveDir
	if baseDir == "" {
		baseDir = workspace
	}
	for i := 0; i < len(subArgs); i++ {
		arg := subArgs[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && arg == "--no-index" {
			return false, "git diff --no-index is forbidden in read_only_sweep mode"
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") {
			if name, eqVal, hasEq := strings.Cut(arg, "="); hasEq {
				if name == "--relative" || name == "--skip-to" || name == "--rotate-to" {
					if isGitExternalPathOperand(eqVal, workspace) {
						return false, fmt.Sprintf("git diff external path %q is forbidden in read_only_sweep mode", arg)
					}
					if reason := confineGitOperand(eqVal, workspace, baseDir); reason != "" {
						return false, fmt.Sprintf("git diff %s", reason)
					}
				}
				continue
			}
			if isGitDiffNonPathValueFlag(arg) && i+1 < len(subArgs) {
				i++
			}
			continue
		}
		// Reject external path operands and symlink escapes that trigger git
		// diff's implicit --no-index mode to read arbitrary files outside the
		// workspace or protected workspace files.
		if isGitExternalPathOperand(arg, workspace) {
			return false, fmt.Sprintf("git diff external path %q is forbidden in read_only_sweep mode", arg)
		}
		if reason := confineGitOperand(arg, workspace, baseDir); reason != "" {
			return false, fmt.Sprintf("git diff %s", reason)
		}
	}
	return true, ""
}

func confineGitOperand(arg, workspace, baseDir string) string {
	checkSingle := func(raw string) string {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return ""
		}
		candidate := trimmed
		if baseDir != "" && !filepath.IsAbs(trimmed) && !isWindowsDrivePath(trimmed) && !strings.HasPrefix(trimmed, "~") {
			candidate = filepath.Join(baseDir, trimmed)
		}
		return confineSweepPath(candidate, workspace)
	}
	if reason := checkSingle(arg); reason != "" {
		return reason
	}
	for rest := arg; ; {
		_, pathPart, ok := strings.Cut(rest, ":")
		if !ok || pathPart == "" {
			break
		}
		if reason := checkSingle(pathPart); reason != "" {
			return reason
		}
		rest = pathPart
	}
	return ""
}

func isGitDiffNonPathValueFlag(flag string) bool {
	switch flag {
	case "-S", "-G", "-I", "-l",
		"--diff-algorithm", "--diff-filter", "--anchored", "--word-diff-regex",
		"--ws-error-highlight", "--src-prefix", "--dst-prefix", "--line-prefix",
		"--inter-hunk-context", "--output-indicator-new", "--output-indicator-old",
		"--output-indicator-context", "--stat-width", "--stat-name-width",
		"--stat-graph-width", "--stat-count", "--color-moved-ws", "--find-object",
		"--max-depth":
		return true
	default:
		return false
	}
}

// CheckBannedReadOnlyGitFlag returns a non-empty denial reason if arg matches
// a file-reading, config-injecting, or otherwise unsafe git flag in read-only
// contexts (including unambiguous git parse-options prefix abbreviations).
// Callers that know the git subcommand should use
// CheckBannedReadOnlyGitSubcommandFlag so subcommand-specific flags are also enforced.
func CheckBannedReadOnlyGitFlag(arg string) string {
	return checkBannedGitArgForSubcommand("", arg)
}

// CheckBannedReadOnlyGitSubcommandFlag returns a non-empty denial reason if arg
// matches a globally banned or subcommand-specific unsafe git flag (including
// unambiguous long-option prefix abbreviations and bundled short-option clusters
// such as git blame/annotate -S, git ls-files -mX, or git diff/log/show -wO).
func CheckBannedReadOnlyGitSubcommandFlag(subcommand, arg string) string {
	return checkBannedGitArgForSubcommand(subcommand, arg)
}

func checkBannedGitArgForSubcommand(subcommand, arg string) string {
	bannedPrefixes := []string{
		"--config",
		"--config-env",
		"--contents",
		"--exec-path",
		"--exec",
		"--git-dir",
		"--work-tree",
		"--namespace",
		"--super-prefix",
		"--ext-diff",
		"--textconv",
		"--upload-pack",
		"--receive-pack",
		"--output",
		"--orderfile",
		"--exclude-from",
		"--exclude-per-directory",
		"--ignore-revs-file",
		"--mailmap",
		"--use-mailmap",
		"--pathspec-from-file",
		"--file",
		"--no-index",
		"--resolve-git-dir",
		"--parseopt",
		"--attr-source",
		"--paginate",
		"--open-files-in-pager",
		"--ext-grep",
	}
	for _, prefix := range bannedPrefixes {
		if arg == prefix || strings.HasPrefix(arg, prefix+"=") {
			return fmt.Sprintf("git flag %q is forbidden in read_only_sweep mode", arg)
		}
	}
	// Git parse-options accepts unambiguous long-option prefix abbreviations
	// (for example --con=<path> for git blame --contents=<path>, --exclude-f
	// for git ls-files --exclude-from, or --exclude-p for --exclude-per-directory).
	flagName, _, _ := strings.Cut(arg, "=")
	if strings.HasPrefix(flagName, "--") {
		abbreviatedBanned := []struct {
			full   string
			minLen int
		}{
			{"--contents", len("--con")},
			{"--ignore-revs-file", len("--ignore-revs")},
			{"--pathspec-from-file", len("--pathspec-fr")},
			{"--exclude-from", len("--exclude-f")},
			{"--exclude-per-directory", len("--exclude-p")},
			{"--orderfile", len("--orderf")},
			{"--open-files-in-pager", len("--open-files")},
		}
		for _, banned := range abbreviatedBanned {
			if len(flagName) >= banned.minLen && strings.HasPrefix(banned.full, flagName) {
				return fmt.Sprintf("git flag %q is forbidden in read_only_sweep mode", arg)
			}
		}
	}
	if arg == "-c" || (strings.HasPrefix(arg, "-c") && !strings.HasPrefix(arg, "--") && len(arg) > 2 && arg != "-color") {
		return fmt.Sprintf("git flag %q is forbidden in read_only_sweep mode", arg)
	}
	if arg == "-o" || arg == "-O" || ((strings.HasPrefix(arg, "-o") || strings.HasPrefix(arg, "-O")) && !strings.HasPrefix(arg, "--")) {
		return fmt.Sprintf("git flag %q is forbidden in read_only_sweep mode", arg)
	}
	if arg == "-X" || (strings.HasPrefix(arg, "-X") && !strings.HasPrefix(arg, "--")) {
		return fmt.Sprintf("git flag %q is forbidden in read_only_sweep mode", arg)
	}

	sub := strings.ToLower(strings.TrimSpace(subcommand))
	switch sub {
	case "blame", "annotate":
		// In git blame / git annotate, -S <revs-file> / -S<revs-file> (standalone,
		// sticky, or bundled after boolean short flags like -nS, -wS, -bnS) reads
		// arbitrary files from disk as grafts/revs-file and leaks every invalid line
		// to stderr with exit code 0. Value-taking short options (-L, -C, -M, -G,
		// -I, -U) consume the remainder of the token as their operand.
		if hasBundledGitShortFlag(arg, 'S', "LCMGIU") {
			return fmt.Sprintf("git %s flag %q is forbidden in read_only_sweep mode", sub, arg)
		}
	case "ls-files":
		// In git ls-files, -X <file> / -X<file> (--exclude-from) can be bundled
		// after any boolean short flag (for example -mX<file>, -iX<file>, -zX<file>).
		// Only -x <pattern> consumes the remainder of the short-option token.
		if hasBundledGitShortFlag(arg, 'X', "x") {
			return fmt.Sprintf("git %s flag %q is forbidden in read_only_sweep mode", sub, arg)
		}
	case "diff", "log", "show", "rev-list", "shortlog":
		// In diff/log/show, -O <orderfile> / -O<orderfile> can be bundled after
		// boolean diff short flags (for example -wO<file>, -pO<file>, -uO<file>).
		// Value-taking short options (-S, -G, -I, -L, -U, -B, -C, -M, -l, -n, -X)
		// consume the remainder of the token as their operand, preserving pickaxe
		// queries such as git log -S<string> / git diff -S<string>.
		if hasBundledGitShortFlag(arg, 'O', "SGILUBCMlnX") {
			return fmt.Sprintf("git %s flag %q is forbidden in read_only_sweep mode", sub, arg)
		}
	case "grep":
		// Defense-in-depth (grep is not allowlisted): block -f <pattern-file>
		// and -O <pager> in standalone, sticky, and bundled forms.
		if hasBundledGitShortFlag(arg, 'f', "eABCmO") || hasBundledGitShortFlag(arg, 'O', "eABCmf") {
			return fmt.Sprintf("git %s flag %q is forbidden in read_only_sweep mode", sub, arg)
		}
	case "tag":
		// Defense-in-depth (validateReadOnlyGitTag also strictly allowlists flags):
		// block -F <message-file> in standalone, sticky, and bundled forms.
		if hasBundledGitShortFlag(arg, 'F', "mun") {
			return fmt.Sprintf("git %s flag %q is forbidden in read_only_sweep mode", sub, arg)
		}
	}
	return ""
}

// hasBundledGitShortFlag reports whether single-dash option token arg invokes
// short option target either directly (-X, -Xval) or bundled after boolean
// short flags (-abX, -abXval). Any short option byte in valueTakingFlags
// consumes the remainder of the token as its argument, stopping the flag scan.
func hasBundledGitShortFlag(arg string, target byte, valueTakingFlags string) bool {
	if len(arg) < 2 || arg[0] != '-' || arg[1] == '-' {
		return false
	}
	for i := 1; i < len(arg); i++ {
		ch := arg[i]
		if ch == target {
			return true
		}
		if strings.IndexByte(valueTakingFlags, ch) >= 0 {
			return false
		}
	}
	return false
}

func checkGitProtectedOperand(arg, workspace string) string {
	if arg == "" || strings.HasPrefix(arg, "-") {
		return ""
	}
	if isSweepProtectedPath(arg, workspace) {
		return fmt.Sprintf("git access to protected path %q is forbidden in read_only_sweep mode", arg)
	}
	// Guard rev:path, :stage:path, and -L range:path specs (for example
	// HEAD:.env, :0:.env, :func:.env, or main:.ssh/id_rsa).
	for rest := arg; ; {
		_, pathPart, ok := strings.Cut(rest, ":")
		if !ok || pathPart == "" {
			break
		}
		if isSweepProtectedPath(pathPart, workspace) {
			return fmt.Sprintf("git access to protected path %q is forbidden in read_only_sweep mode", pathPart)
		}
		rest = pathPart
	}
	return ""
}

// LooksLikeExternalGitPath reports whether arg resembles an absolute,
// home-relative, Windows drive-qualified, or parent-traversing filesystem path
// while permitting git revision ranges such as A..B or HEAD~1.
func LooksLikeExternalGitPath(arg string) bool {
	if arg == "" || strings.HasPrefix(arg, "-") {
		return false
	}
	if strings.HasPrefix(arg, "/") || strings.HasPrefix(arg, `\`) || strings.HasPrefix(arg, "~") {
		return true
	}
	if filepath.IsAbs(arg) || isWindowsDrivePath(arg) {
		return true
	}
	if arg == ".." || strings.HasPrefix(arg, "../") || strings.HasPrefix(arg, `..\`) ||
		strings.Contains(arg, "/../") || strings.Contains(arg, `\..\`) ||
		strings.HasSuffix(arg, "/..") || strings.HasSuffix(arg, `\..`) {
		return true
	}
	return false
}

func isWindowsDrivePath(s string) bool {
	return len(s) >= 2 &&
		((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= 'A' && s[0] <= 'Z')) &&
		s[1] == ':' &&
		(len(s) == 2 || s[2] == '/' || s[2] == '\\')
}

func isGitExternalPathOperand(arg, workspace string) bool {
	if arg == "" {
		return false
	}
	for rest := arg; ; {
		_, pathPart, ok := strings.Cut(rest, ":")
		if !ok || pathPart == "" {
			break
		}
		if isSingleExternalGitPath(pathPart, workspace) {
			return true
		}
		rest = pathPart
	}
	return isSingleExternalGitPath(arg, workspace)
}

func isSingleExternalGitPath(candidate, workspace string) bool {
	if !LooksLikeExternalGitPath(candidate) {
		return false
	}
	if workspace != "" && filepath.IsAbs(workspace) && filepath.IsAbs(candidate) {
		rel, err := filepath.Rel(filepath.Clean(workspace), filepath.Clean(candidate))
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel) {
			return false
		}
	}
	return true
}

func validateReadOnlyGitBranch(args []string) (bool, string) {
	hasListMode := false
	afterDoubleDash := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			name, _, _ := strings.Cut(arg, "=")
			switch name {
			case "--list", "--all", "--remotes", "--verbose", "--show-current", "--merged", "--no-merged",
				"--contains", "--no-contains", "--format", "--sort", "--points-at", "--abbrev", "--no-abbrev", "--color", "--no-color":
				if name == "--list" {
					hasListMode = true
				}
				if (name == "--merged" || name == "--no-merged" || name == "--contains" || name == "--no-contains" || name == "--format" || name == "--sort" || name == "--points-at") && !strings.Contains(arg, "=") && i+1 < len(args) {
					i++
				}
			default:
				return false, fmt.Sprintf("git branch flag %q is forbidden in read_only_sweep mode", arg)
			}
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			for _, ch := range arg[1:] {
				switch ch {
				case 'l':
					hasListMode = true
				case 'a', 'r', 'v':
				default:
					return false, fmt.Sprintf("git branch flag %q is forbidden in read_only_sweep mode", arg)
				}
			}
			continue
		}
		if !hasListMode {
			return false, "git branch positional arguments require --list in read_only_sweep mode"
		}
	}
	return true, ""
}

func validateReadOnlyGitTag(args []string) (bool, string) {
	hasReadMode := false
	afterDoubleDash := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			name, _, _ := strings.Cut(arg, "=")
			switch name {
			case "--list", "--verify", "--sort", "--format", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--color":
				if name == "--list" || name == "--verify" {
					hasReadMode = true
				}
				if (name == "--sort" || name == "--format" || name == "--contains" || name == "--no-contains" || name == "--merged" || name == "--no-merged" || name == "--points-at") && !strings.Contains(arg, "=") && i+1 < len(args) {
					i++
				}
			default:
				return false, fmt.Sprintf("git tag flag %q is forbidden in read_only_sweep mode", arg)
			}
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			for _, ch := range arg[1:] {
				switch ch {
				case 'l', 'v':
					hasReadMode = true
				case 'n':
				default:
					return false, fmt.Sprintf("git tag flag %q is forbidden in read_only_sweep mode", arg)
				}
			}
			continue
		}
		if !hasReadMode {
			return false, "git tag positional arguments require --list or --verify in read_only_sweep mode"
		}
	}
	return true, ""
}

func validateReadOnlyGitRemote(args []string) (bool, string) {
	if len(args) == 0 {
		return true, ""
	}
	if len(args) == 1 && (args[0] == "-v" || args[0] == "--verbose") {
		return true, ""
	}
	if args[0] == "show" && len(args) == 2 && !strings.HasPrefix(args[1], "-") {
		return true, ""
	}
	if args[0] == "get-url" && len(args) >= 2 {
		positionals := 0
		for _, arg := range args[1:] {
			switch arg {
			case "--all", "--push":
			default:
				if strings.HasPrefix(arg, "-") {
					return false, fmt.Sprintf("git remote get-url flag %q is forbidden in read_only_sweep mode", arg)
				}
				positionals++
			}
		}
		if positionals == 1 {
			return true, ""
		}
	}
	return false, "git remote only allows read-only inspection in read_only_sweep mode"
}

// validateReadOnlyGH permits only explicit read-only GitHub CLI inspection
// commands against github.com and rejects write flags, non-GET methods, and
// non-github.com hosts.
func validateReadOnlyGH(args []string) (bool, string) {
	if len(args) == 0 {
		return false, "gh requires an allowlisted read-only subcommand"
	}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		name, eqVal, hasEq := strings.Cut(arg, "=")

		// Enforce github.com host only.
		if name == "--hostname" {
			host := eqVal
			if !hasEq {
				if i+1 >= len(args) {
					return false, "gh --hostname requires a value"
				}
				i++
				host = args[i]
			}
			if !strings.EqualFold(strings.TrimSpace(host), "github.com") {
				return false, fmt.Sprintf("gh non-github.com host %q is forbidden in read_only_sweep mode", host)
			}
			continue
		}
		if name == "-R" || name == "--repo" {
			repo := eqVal
			if !hasEq {
				if i+1 >= len(args) {
					return false, "gh --repo requires a value"
				}
				i++
				repo = args[i]
			}
			if reason := checkGHRepoHost(repo); reason != "" {
				return false, reason
			}
			continue
		}
		if arg == "-w" || arg == "--web" {
			return false, "gh --web is forbidden in read_only_sweep mode"
		}
		if name == "-X" || name == "--method" {
			method := eqVal
			if !hasEq {
				if i+1 >= len(args) {
					return false, "gh --method requires a value"
				}
				i++
				method = args[i]
			}
			if !strings.EqualFold(strings.TrimSpace(method), "GET") {
				return false, fmt.Sprintf("gh HTTP method %q is forbidden in read_only_sweep mode", method)
			}
			continue
		}
		if name == "-f" || name == "-F" || name == "--field" || name == "--raw-field" || name == "--input" ||
			name == "--output" || name == "--dir" || name == "--clobber" || name == "--download" || name == "-D" {
			return false, fmt.Sprintf("gh mutating flag %q is forbidden in read_only_sweep mode", arg)
		}
		if strings.HasPrefix(arg, "-") && !strings.HasPrefix(arg, "--") && len(arg) > 2 {
			if strings.ContainsAny(arg[1:], "fFXwD") {
				return false, fmt.Sprintf("gh flag %q is forbidden in read_only_sweep mode", arg)
			}
		}
	}

	group := args[0]
	if group == "api" {
		return validateReadOnlyGHAPI(args[1:])
	}
	if len(args) < 2 {
		return false, fmt.Sprintf("gh %q requires an allowlisted read-only subcommand", group)
	}
	sub := args[1]
	allowedSubcommands := map[string][]string{
		"pr":      {"list", "view", "checks", "diff", "status"},
		"issue":   {"list", "view", "status"},
		"run":     {"list", "view"},
		"repo":    {"view", "list"},
		"release": {"list", "view"},
		"search":  {"issues", "prs", "commits", "code", "repos"},
	}
	if allowed, ok := allowedSubcommands[group]; ok && slices.Contains(allowed, sub) {
		return true, ""
	}
	return false, fmt.Sprintf("gh subcommand \"%s %s\" is not in the read_only_sweep allowlist", group, sub)
}

func checkGHRepoHost(repo string) string {
	trimmed := strings.TrimSpace(repo)
	if trimmed == "" {
		return "gh --repo must not be empty"
	}
	if strings.Contains(trimmed, "://") {
		parsed, err := url.Parse(trimmed)
		if err != nil || parsed.Scheme != "https" || !strings.EqualFold(parsed.Hostname(), "github.com") || parsed.User != nil {
			return fmt.Sprintf("gh repo URL %q must target https://github.com without credentials", repo)
		}
		return ""
	}
	parts := strings.Split(trimmed, "/")
	if len(parts) >= 3 && !strings.EqualFold(parts[0], "github.com") {
		return fmt.Sprintf("gh repo host %q is forbidden in read_only_sweep mode", parts[0])
	}
	return ""
}

func validateReadOnlyGHAPI(args []string) (bool, string) {
	endpoints := make([]string, 0, 1)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			endpoints = append(endpoints, args[i+1:]...)
			break
		}
		if strings.HasPrefix(arg, "-") {
			name, _, hasEq := strings.Cut(arg, "=")
			if !hasEq && slices.Contains([]string{"--hostname", "-X", "--method", "-H", "--header", "-q", "--jq", "-t", "--template", "--cache", "-p", "--preview"}, name) && i+1 < len(args) {
				i++
			}
			continue
		}
		endpoints = append(endpoints, arg)
	}
	if len(endpoints) == 0 {
		return false, "gh api requires a read-only endpoint"
	}
	if len(endpoints) > 1 {
		return false, "gh api accepts only a single read-only endpoint in read_only_sweep mode"
	}
	return validateReadOnlyGHAPIEndpoint(endpoints[0])
}

func validateReadOnlyGHAPIEndpoint(endpoint string) (bool, string) {
	trimmed := strings.TrimSpace(endpoint)
	if trimmed == "" {
		return false, "gh api requires a read-only endpoint"
	}
	if strings.ContainsRune(trimmed, '\\') {
		return false, fmt.Sprintf("gh api endpoint %q contains forbidden backslash", endpoint)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Opaque != "" {
		return false, fmt.Sprintf("gh api endpoint %q is invalid", endpoint)
	}
	isURL := strings.Contains(trimmed, "://") || strings.HasPrefix(trimmed, "//") || parsed.Scheme != "" || parsed.Host != ""
	if isURL {
		if !strings.EqualFold(parsed.Scheme, "https") || parsed.User != nil {
			return false, fmt.Sprintf("gh api URL %q must use https without embedded credentials", endpoint)
		}
		host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
		if host != "api.github.com" && host != "github.com" {
			return false, fmt.Sprintf("gh api non-github.com host %q is forbidden in read_only_sweep mode", host)
		}
	}

	candidates := []string{parsed.Path}
	if parsed.RawPath != "" && parsed.RawPath != parsed.Path {
		candidates = append(candidates, parsed.RawPath)
	}
	if unescaped, uErr := url.PathUnescape(parsed.Path); uErr == nil && unescaped != parsed.Path {
		candidates = append(candidates, unescaped)
	}
	for _, rawPath := range candidates {
		if hasDotDotPathSegment(rawPath) {
			return false, fmt.Sprintf("gh api path traversal %q is forbidden in read_only_sweep mode", endpoint)
		}
		cleaned := strings.TrimLeft(strings.ToLower(path.Clean("/"+rawPath)), "/")
		if cleaned == "" {
			return false, "gh api requires a read-only endpoint"
		}
		if isForbiddenGHGraphQLPath(cleaned) {
			return false, "gh api graphql is forbidden in read_only_sweep mode"
		}
	}
	return true, ""
}

func hasDotDotPathSegment(rawPath string) bool {
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == ".." {
			return true
		}
		if unescaped, err := url.PathUnescape(seg); err == nil && unescaped == ".." {
			return true
		}
	}
	return false
}

func isForbiddenGHGraphQLPath(cleaned string) bool {
	return cleaned == "graphql" ||
		strings.HasPrefix(cleaned, "graphql/") ||
		cleaned == "api/graphql" ||
		strings.HasPrefix(cleaned, "api/graphql/")
}

var readOnlySweepTeamHubPaths = [][]string{
	{"message", "read"},
	{"message", "search"},
	{"docs", "list"},
	{"docs", "get"},
	{"knowledge", "search"},
	{"knowledge", "read"},
	{"task", "check"},
	{"work-items", "list"},
	{"work-items", "get"},
	{"work-item", "list"},
	{"work-item", "get"},
	{"tracking-items", "list"},
	{"automation", "list"},
	{"automation", "show"},
	{"automation", "runs"},
	{"routine", "list"},
	{"routine", "show"},
	{"routine", "runs"},
	{"mcp", "list"},
	{"agent", "list"},
	{"agent", "get"},
	{"agent", "look-around", "get"},
	{"agent", "look-around", "list"},
	{"agent", "look-around", "suggest"},
	{"agent", "suggest"},
}

func validateReadOnlyTeamHub(args []string) (bool, string) {
	if len(args) < 2 {
		return false, "teamhub requires an allowlisted read-only subcommand"
	}
	var matched []string
	for _, allowed := range readOnlySweepTeamHubPaths {
		if len(args) >= len(allowed) && slices.Equal(args[:len(allowed)], allowed) {
			if len(allowed) > len(matched) {
				matched = allowed
			}
		}
	}
	if len(matched) == 0 {
		return false, fmt.Sprintf("teamhub subcommand %q is not in the read_only_sweep allowlist", strings.Join(args[:min(len(args), 3)], " "))
	}
	rest := args[len(matched):]
	for _, arg := range rest {
		name, _, _ := strings.Cut(arg, "=")
		switch name {
		case "-o", "--output", "--file", "--message-file", "--prompt-file", "--requirement-file":
			return false, fmt.Sprintf("teamhub file I/O flag %q is forbidden in read_only_sweep mode", arg)
		}
	}
	return true, ""
}
