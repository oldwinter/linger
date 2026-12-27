package collaboration

import (
	"encoding/json"
	"path"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// LingerX: Server-side tool activity classifier for the Agent Activity Loading
// Ring. Raw tool names and commands are classified strictly at the backend
// boundary into the bounded enum ("shell" | "python") and never serialized into
// room-activity responses.

var pythonToolNames = map[string]struct{}{
	"python":             {},
	"python3":            {},
	"run_python":         {},
	"python_exec":        {},
	"exec_python":        {},
	"execute_python":     {},
	"python_repl":        {},
	"python_interpreter": {},
	"code_interpreter":   {},
	"jupyter":            {},
	"ipython":            {},
	"py_eval":            {},
	"eval_python":        {},
	"run_python_script":  {},
	"python_runner":      {},
	"python_sandbox":     {},
	"sandbox_python":     {},
}

var shellToolNames = map[string]struct{}{
	"bash":                 {},
	"sh":                   {},
	"zsh":                  {},
	"fish":                 {},
	"shell":                {},
	"exec":                 {},
	"exec_command":         {},
	"run_command":          {},
	"terminal":             {},
	"local_shell":          {},
	"command":              {},
	"shell_command":        {},
	"run_shell":            {},
	"run_shell_command":    {},
	"run_terminal":         {},
	"run_terminal_command": {},
	"run_in_terminal":      {},
	"bash_exec":            {},
	"execute_command":      {},
	"powershell":           {},
	"pwsh":                 {},
	"cmd":                  {},
}

var pythonRunnerBinaries = map[string]struct{}{
	"uv":         {},
	"poetry":     {},
	"pipenv":     {},
	"conda":      {},
	"mamba":      {},
	"micromamba": {},
	"pdm":        {},
	"hatch":      {},
	"rye":        {},
	"pixi":       {},
	"pipx":       {},
}

var transparentWrappers = map[string]struct{}{
	"sudo":       {},
	"doas":       {},
	"command":    {},
	"exec":       {},
	"nohup":      {},
	"time":       {},
	"nice":       {},
	"ionice":     {},
	"timeout":    {},
	"stdbuf":     {},
	"caffeinate": {},
	"watch":      {},
	"xargs":      {},
	"arch":       {},
	"setsid":     {},
	"chrt":       {},
	"taskset":    {},
}

// wrapperFlagsWithArg lists option flags that consume the immediately following
// argument token on transparent command wrappers (sudo, timeout, nice, etc.).
var wrapperFlagsWithArg = map[string]struct{}{
	"-u": {}, "-g": {}, "-C": {}, "-n": {}, "-k": {}, "-s": {},
	"-p": {}, "-c": {}, "-i": {}, "-o": {}, "-e": {}, "-t": {},
	"--user": {}, "--group": {}, "--signal": {}, "--kill-after": {},
	"--adjustment": {}, "--interval": {}, "--chdir": {},
}

// runnerFlagsWithArg lists option flags that consume the immediately following
// argument token on Python runner subcommands (uv run, conda run, poetry run).
var runnerFlagsWithArg = map[string]struct{}{
	"-n": {}, "-p": {}, "-w": {}, "-C": {}, "-e": {}, "-P": {},
	"--name": {}, "--prefix": {}, "--python": {}, "--with": {},
	"--with-requirements": {}, "--directory": {}, "--project": {},
	"--env": {}, "--from": {}, "--group": {}, "--extra": {},
	"--cwd": {}, "--env-file": {}, "--index": {}, "--index-url": {},
}

type presentationActivityStartedPayload struct {
	Type       string `json:"type"`
	ActivityID string `json:"activity_id"`
	Kind       string `json:"kind"`
	Title      string `json:"title"`
	Content    []struct {
		Format  string `json:"format"`
		Label   string `json:"label"`
		Content string `json:"content"`
	} `json:"content"`
}

// DeriveRunningRoomActivities classifies open tool activities for running Rooms
// into a strict bounded map of Room ID -> ("shell" | "python"). Only Rooms
// present in allowedRoomIDs (or Thread/Side-chat status rooms whose parent is
// in allowedRoomIDs) are included. Returns nil when no Room has an active shell
// or python tool.
func DeriveRunningRoomActivities(
	rows []store.ListRunningRoomOpenActivitiesForTenantAccountRow,
	workingRoomIDs []string,
) map[string]httpapi.RoomRunningActivityKind {
	if len(rows) == 0 || len(workingRoomIDs) == 0 {
		return nil
	}
	allowed := make(map[string]struct{}, len(workingRoomIDs))
	for _, roomID := range workingRoomIDs {
		if roomID != "" {
			allowed[roomID] = struct{}{}
		}
	}
	type rankedKind struct {
		ordinal int64
		kind    httpapi.RoomRunningActivityKind
	}
	best := make(map[string]rankedKind)
	record := func(roomID string, ordinal int64, kind httpapi.RoomRunningActivityKind) {
		if roomID == "" || !kind.Valid() {
			return
		}
		prev, exists := best[roomID]
		if !exists || ordinal > prev.ordinal ||
			(ordinal == prev.ordinal && kind == httpapi.RoomRunningActivityKindPython && prev.kind != httpapi.RoomRunningActivityKindPython) {
			best[roomID] = rankedKind{ordinal: ordinal, kind: kind}
		}
	}
	for _, row := range rows {
		if _, ok := allowed[row.RoomID]; !ok {
			continue
		}
		kind := ClassifyPresentationEventActivityKind(row.Payload)
		if kind == "" {
			continue
		}
		record(row.RoomID, row.EventOrdinal, kind)
		if row.StatusRoomID != "" && row.StatusRoomID != row.RoomID {
			record(row.StatusRoomID, row.EventOrdinal, kind)
		}
	}
	if len(best) == 0 {
		return nil
	}
	result := make(map[string]httpapi.RoomRunningActivityKind, len(best))
	for roomID, entry := range best {
		result[roomID] = entry.kind
	}
	return result
}

// ClassifyPresentationEventActivityKind classifies one persisted
// activity.started JSON payload into "python", "shell", or "" (generic
// thinking / non-shell tool).
func ClassifyPresentationEventActivityKind(payload json.RawMessage) httpapi.RoomRunningActivityKind {
	if len(payload) == 0 {
		return ""
	}
	var event presentationActivityStartedPayload
	if err := json.Unmarshal(payload, &event); err != nil {
		return ""
	}
	if event.Type != "activity.started" {
		return ""
	}
	if strings.HasPrefix(event.ActivityID, "phase-") {
		return ""
	}
	switch event.Kind {
	case "response", "recovery", "review", "interaction":
		return ""
	}
	command := extractCommandFromActivityContent(event.Content)
	return ClassifyToolActivityKind(event.Title, event.Kind, command)
}

func extractCommandFromActivityContent(content []struct {
	Format  string `json:"format"`
	Label   string `json:"label"`
	Content string `json:"content"`
}) string {
	for _, block := range content {
		text := strings.TrimSpace(block.Content)
		if text == "" {
			continue
		}
		label := strings.ToLower(strings.TrimSpace(block.Label))
		if block.Format == "json" && (label == "" || label == "input" || label == "arguments") {
			var fields map[string]any
			if err := json.Unmarshal([]byte(text), &fields); err != nil {
				continue
			}
			if cmd := extractCommandFromInputMap(fields); cmd != "" {
				return cmd
			}
		} else if label == "command" || (block.Format == "code" && (label == "" || label == "input" || label == "command")) {
			return text
		}
	}
	return ""
}

func extractCommandFromInputMap(fields map[string]any) string {
	if fields == nil {
		return ""
	}
	for _, key := range []string{"command", "cmd", "script", "code"} {
		raw, ok := fields[key]
		if !ok || raw == nil {
			continue
		}
		switch typed := raw.(type) {
		case string:
			if strings.TrimSpace(typed) != "" {
				return typed
			}
		case []any:
			parts := make([]string, 0, len(typed))
			for _, item := range typed {
				if text, ok := item.(string); ok {
					parts = append(parts, text)
				}
			}
			if joined := joinCommandArray(parts); joined != "" {
				return joined
			}
		}
	}
	return ""
}

func joinCommandArray(words []string) string {
	if len(words) == 0 {
		return ""
	}
	if len(words) == 3 && isShellWrapperBinary(words[0]) && isShellExecFlag(words[1]) {
		return words[2]
	}
	return strings.Join(words, " ")
}

// ClassifyToolActivityKind classifies a tool invocation given its tool name,
// optional presentation activity kind, and optional command string into
// "python", "shell", or "" (other/thinking).
func ClassifyToolActivityKind(toolName, activityKind, command string) httpapi.RoomRunningActivityKind {
	normalizedTool := normalizeToolName(toolName)
	if normalizedTool != "" {
		if _, isPython := pythonToolNames[normalizedTool]; isPython {
			return httpapi.RoomRunningActivityKindPython
		}
	}
	_, isShellTool := shellToolNames[normalizedTool]
	if isShellTool || strings.EqualFold(strings.TrimSpace(activityKind), "command") {
		if strings.TrimSpace(command) == "" {
			return httpapi.RoomRunningActivityKindShell
		}
		return ClassifyCommandString(command)
	}
	return ""
}

func normalizeToolName(raw string) string {
	name := strings.ToLower(strings.TrimSpace(raw))
	if name == "" {
		return ""
	}
	// Strip MCP prefix (mcp__server__tool) or namespace separator (ns:tool / ns.tool).
	if strings.HasPrefix(name, "mcp__") {
		if idx := strings.LastIndex(name, "__"); idx >= 0 && idx+2 < len(name) {
			name = name[idx+2:]
		}
	}
	if idx := strings.LastIndexAny(name, ":/"); idx >= 0 && idx+1 < len(name) {
		name = name[idx+1:]
	}
	return name
}

// ClassifyCommandString analyzes a shell command string and returns
// RoomRunningActivityKindPython if any command segment executes Python or a
// .py script in command position, and RoomRunningActivityKindShell otherwise.
func ClassifyCommandString(command string) httpapi.RoomRunningActivityKind {
	return classifyCommandWithDepth(command, 0)
}

func classifyCommandWithDepth(command string, depth int) httpapi.RoomRunningActivityKind {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" || depth > 4 {
		return httpapi.RoomRunningActivityKindShell
	}
	segments := splitShellSegments(trimmed)
	for _, seg := range segments {
		tokens := tokenizeShellSegment(seg)
		if len(tokens) == 0 {
			continue
		}
		if segmentRunsPython(tokens, depth) {
			return httpapi.RoomRunningActivityKindPython
		}
	}
	return httpapi.RoomRunningActivityKindShell
}

// splitShellSegments splits a shell command into pipeline/chain segments on
// unquoted &&, ||, ;, |, &, and newline delimiters.
func splitShellSegments(input string) []string {
	var segments []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	escaped := false

	flush := func() {
		text := strings.TrimSpace(cur.String())
		if text != "" {
			segments = append(segments, text)
		}
		cur.Reset()
	}

	for i := 0; i < len(input); i++ {
		ch := input[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			cur.WriteByte(ch)
			continue
		}
		if inDouble {
			if ch == '\\' {
				escaped = true
				cur.WriteByte(ch)
				continue
			}
			if ch == '"' {
				inDouble = false
			}
			cur.WriteByte(ch)
			continue
		}
		switch ch {
		case '\\':
			escaped = true
			cur.WriteByte(ch)
		case '\'':
			inSingle = true
			cur.WriteByte(ch)
		case '"':
			inDouble = true
			cur.WriteByte(ch)
		case ';', '\n', '\r':
			flush()
		case '&':
			// Keep redirections such as 2>&1 or >&2 intact.
			if i > 0 && input[i-1] == '>' {
				cur.WriteByte(ch)
				continue
			}
			if i+1 < len(input) && input[i+1] == '&' {
				i++
			}
			flush()
		case '|':
			if i+1 < len(input) && input[i+1] == '|' {
				i++
			}
			flush()
		default:
			cur.WriteByte(ch)
		}
	}
	flush()
	return segments
}

// tokenizeShellSegment splits one shell segment into unquoted word tokens,
// stopping at an unquoted `#` comment starter.
func tokenizeShellSegment(segment string) []string {
	var tokens []string
	var cur strings.Builder
	inToken := false
	inSingle := false
	inDouble := false
	escaped := false

	flush := func() {
		if inToken {
			tokens = append(tokens, cur.String())
			cur.Reset()
			inToken = false
		}
	}

	for i := 0; i < len(segment); i++ {
		ch := segment[i]
		if escaped {
			cur.WriteByte(ch)
			inToken = true
			escaped = false
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			} else {
				cur.WriteByte(ch)
			}
			inToken = true
			continue
		}
		if inDouble {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inDouble = false
			} else {
				cur.WriteByte(ch)
			}
			inToken = true
			continue
		}
		switch ch {
		case '\\':
			escaped = true
			inToken = true
		case '\'':
			inSingle = true
			inToken = true
		case '"':
			inDouble = true
			inToken = true
		case ' ', '\t':
			flush()
		case '#':
			if !inToken {
				return tokens
			}
			cur.WriteByte(ch)
		default:
			cur.WriteByte(ch)
			inToken = true
		}
	}
	flush()
	return tokens
}

func segmentRunsPython(tokens []string, depth int) bool {
	idx := 0
	for idx < len(tokens) {
		tok := tokens[idx]
		// Strip leading subshell grouping characters like "(" or "!".
		if tok == "!" || tok == "(" || tok == "{" || tok == "then" || tok == "do" || tok == "else" {
			idx++
			continue
		}
		if isEnvAssignment(tok) {
			idx++
			continue
		}
		base := commandBaseName(tok)
		if base == "env" {
			nextIdx, decided, isPython := skipEnvWrapper(tokens, idx+1, depth)
			if decided {
				return isPython
			}
			idx = nextIdx
			continue
		}
		if _, isWrapper := transparentWrappers[base]; isWrapper {
			idx = skipTransparentWrapper(tokens, base, idx+1)
			continue
		}
		break
	}
	if idx >= len(tokens) {
		return false
	}

	cmdToken := tokens[idx]
	// Handle subshell prefix attached to token like "(python3"
	cmdToken = strings.TrimLeft(cmdToken, "({")
	base := commandBaseName(cmdToken)

	// Unwrap nested shell invocation: bash -lc "python3 script.py"
	if isShellWrapperBinary(cmdToken) {
		for j := idx + 1; j+1 < len(tokens); j++ {
			if isShellExecFlag(tokens[j]) {
				return classifyCommandWithDepth(tokens[j+1], depth+1) == httpapi.RoomRunningActivityKindPython
			}
			if !strings.HasPrefix(tokens[j], "-") {
				break
			}
		}
		return false
	}

	if isDirectPythonExecutable(base) || isPythonScriptPath(cmdToken) {
		return true
	}

	if _, isRunner := pythonRunnerBinaries[base]; isRunner {
		return runnerInvokesPython(tokens[idx+1:], depth)
	}

	return false
}

func skipEnvWrapper(tokens []string, idx int, depth int) (nextIdx int, decided bool, isPython bool) {
	for idx < len(tokens) {
		tok := tokens[idx]
		if tok == "--" {
			return idx + 1, false, false
		}
		if isEnvAssignment(tok) {
			idx++
			continue
		}
		if strings.HasPrefix(tok, "--split-string=") {
			arg := tok[len("--split-string="):]
			return idx + 1, true, classifyCommandWithDepth(arg, depth+1) == httpapi.RoomRunningActivityKindPython
		}
		if tok == "-S" || tok == "--split-string" {
			if idx+1 >= len(tokens) {
				return idx + 1, true, false
			}
			next := tokens[idx+1]
			if classifyCommandWithDepth(next, depth+1) == httpapi.RoomRunningActivityKindPython {
				return idx + 2, true, true
			}
			if strings.ContainsAny(next, " \t\n\r") {
				return idx + 2, true, false
			}
			return idx + 1, false, false
		}
		if strings.HasPrefix(tok, "-") {
			if tok == "-u" || tok == "-C" || tok == "--unset" || tok == "--chdir" {
				idx += 2
				continue
			}
			idx++
			continue
		}
		break
	}
	return idx, false, false
}

func skipTransparentWrapper(tokens []string, wrapper string, idx int) int {
	// `timeout [opts] DURATION cmd ...` consumes the duration positional token.
	needDuration := wrapper == "timeout"
	for idx < len(tokens) {
		tok := tokens[idx]
		if tok == "--" {
			return idx + 1
		}
		if strings.HasPrefix(tok, "-") {
			if _, takesArg := wrapperFlagsWithArg[tok]; takesArg {
				idx += 2
				continue
			}
			idx++
			continue
		}
		if needDuration {
			needDuration = false
			idx++
			continue
		}
		if isEnvAssignment(tok) {
			idx++
			continue
		}
		break
	}
	return idx
}

func runnerInvokesPython(args []string, depth int) bool {
	// Skip leading global runner options before the `run` subcommand.
	idx := 0
	for idx < len(args) {
		tok := args[idx]
		if tok == "run" {
			idx++
			break
		}
		if strings.HasPrefix(tok, "-") {
			if _, takesArg := runnerFlagsWithArg[tok]; takesArg {
				idx += 2
				continue
			}
			idx++
			continue
		}
		return false
	}
	if idx >= len(args) {
		return false
	}
	// Skip `run` subcommand options (e.g. `conda run -n ml`, `uv run --with pandas`).
	for idx < len(args) {
		tok := args[idx]
		if tok == "--" {
			idx++
			break
		}
		if strings.HasPrefix(tok, "-") {
			if !strings.Contains(tok, "=") {
				if _, takesArg := runnerFlagsWithArg[tok]; takesArg {
					idx += 2
					continue
				}
			}
			idx++
			continue
		}
		if isEnvAssignment(tok) {
			idx++
			continue
		}
		break
	}
	if idx >= len(args) {
		return false
	}
	target := args[idx]
	targetBase := commandBaseName(target)
	if isDirectPythonExecutable(targetBase) || isPythonScriptPath(target) {
		return true
	}
	if isShellWrapperBinary(target) && idx+2 < len(args) && isShellExecFlag(args[idx+1]) {
		return classifyCommandWithDepth(args[idx+2], depth+1) == httpapi.RoomRunningActivityKindPython
	}
	return false
}

func isEnvAssignment(tok string) bool {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 {
		return false
	}
	for i := 0; i < eq; i++ {
		c := tok[i]
		isLetter := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_'
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isLetter {
			return false
		}
		if !isLetter && !isDigit {
			return false
		}
	}
	return true
}

func commandBaseName(tok string) string {
	cleaned := strings.TrimSpace(tok)
	if cleaned == "" {
		return ""
	}
	// Support Windows backslash paths too.
	cleaned = strings.ReplaceAll(cleaned, "\\", "/")
	base := strings.ToLower(path.Base(cleaned))
	base = strings.TrimSuffix(base, ".exe")
	return base
}

func isShellWrapperBinary(tok string) bool {
	switch commandBaseName(tok) {
	case "bash", "sh", "zsh", "dash", "ash", "ksh", "fish":
		return true
	default:
		return false
	}
}

func isShellExecFlag(flag string) bool {
	if !strings.HasPrefix(flag, "-") || strings.HasPrefix(flag, "--") {
		return false
	}
	return strings.ContainsRune(flag[1:], 'c')
}

func isDirectPythonExecutable(base string) bool {
	switch base {
	case "python", "pythonw", "pypy", "ipython", "pytest", "py.test", "jupyter", "jupyter-lab", "jupyter-notebook":
		return true
	}
	for _, prefix := range []string{"python", "pypy", "ipython"} {
		if strings.HasPrefix(base, prefix) && len(base) > len(prefix) {
			suffix := base[len(prefix):]
			if isVersionSuffix(suffix) {
				return true
			}
		}
	}
	return false
}

func isVersionSuffix(s string) bool {
	if len(s) == 0 || s[0] < '0' || s[0] > '9' {
		return false
	}
	prevDot := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= '0' && c <= '9' {
			prevDot = false
			continue
		}
		if c == '.' && !prevDot && i+1 < len(s) {
			prevDot = true
			continue
		}
		return false
	}
	return true
}

func isPythonScriptPath(tok string) bool {
	lower := strings.ToLower(strings.TrimSpace(tok))
	if !strings.HasSuffix(lower, ".py") || len(lower) <= 3 {
		return false
	}
	// Reject bare flags like --file.py
	if strings.HasPrefix(lower, "-") {
		return false
	}
	return true
}
