package agentruntimestate

import (
	"encoding/json"
	"path"
	"strings"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// LingerX: Server-side tool activity classifier for the Agent Activity Loading
// Ring. Raw tool names, command strings, and argv arrays are classified
// strictly at the backend boundary into the bounded enum ("shell" | "python")
// so delegated Task redaction can preserve only the safe enum without retaining
// raw commands, arguments, paths, or secrets.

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

type activityStartedClassifierPayload struct {
	Type             string `json:"type"`
	ActivityID       string `json:"activity_id"`
	Kind             string `json:"kind"`
	Title            string `json:"title"`
	ToolActivityKind string `json:"tool_activity_kind"`
	Content          []struct {
		Format  string `json:"format"`
		Label   string `json:"label"`
		Content string `json:"content"`
	} `json:"content"`
}

// ExtractedCommand holds either a raw shell command string or a structured
// argv slice whose element boundaries must remain intact.
type extractedCommand struct {
	text string
	argv []string
}

func (c extractedCommand) empty() bool {
	return strings.TrimSpace(c.text) == "" && len(c.argv) == 0
}

func validToolActivityKind(raw *string) bool {
	if raw == nil {
		return true
	}
	return normalizeBoundedActivityKind(*raw) != ""
}

func normalizeBoundedActivityKind(raw string) httpapi.RoomRunningActivityKind {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case string(httpapi.RoomRunningActivityKindShell):
		return httpapi.RoomRunningActivityKindShell
	case string(httpapi.RoomRunningActivityKindPython):
		return httpapi.RoomRunningActivityKindPython
	default:
		return ""
	}
}

// ClassifyPresentationEventActivityKind classifies one persisted or offered
// activity.started JSON payload into "python", "shell", or "" (generic
// thinking / non-shell tool). When private content blocks were redacted on a
// delegated Task, it falls back to the validated bounded tool_activity_kind.
func ClassifyPresentationEventActivityKind(payload json.RawMessage) httpapi.RoomRunningActivityKind {
	if len(payload) == 0 {
		return ""
	}
	var event activityStartedClassifierPayload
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
	cmd := extractCommandFromActivityContent(event.Content)
	if !cmd.empty() {
		return classifyToolActivityExtracted(event.Title, event.Kind, cmd)
	}
	if preclassified := normalizeBoundedActivityKind(event.ToolActivityKind); preclassified != "" {
		return preclassified
	}
	return ClassifyToolActivityKind(event.Title, event.Kind, "")
}

func extractCommandFromActivityContent(content []struct {
	Format  string `json:"format"`
	Label   string `json:"label"`
	Content string `json:"content"`
}) extractedCommand {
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
			if cmd := extractCommandFromInputMap(fields); !cmd.empty() {
				return cmd
			}
		} else if label == "command" || (block.Format == "code" && (label == "" || label == "input" || label == "command")) {
			return extractedCommand{text: text}
		}
	}
	return extractedCommand{}
}

func extractCommandFromInputMap(fields map[string]any) extractedCommand {
	if fields == nil {
		return extractedCommand{}
	}
	for _, key := range []string{"command", "cmd", "script", "code"} {
		raw, ok := fields[key]
		if !ok || raw == nil {
			continue
		}
		switch typed := raw.(type) {
		case string:
			if strings.TrimSpace(typed) != "" {
				return extractedCommand{text: typed}
			}
		case []any:
			parts := make([]string, 0, len(typed))
			for _, item := range typed {
				if text, ok := item.(string); ok {
					parts = append(parts, text)
				}
			}
			if len(parts) > 0 {
				return extractedCommand{argv: parts}
			}
		}
	}
	return extractedCommand{}
}

func classifyToolActivityExtracted(toolName, activityKind string, cmd extractedCommand) httpapi.RoomRunningActivityKind {
	normalizedTool := normalizeToolName(toolName)
	if normalizedTool != "" {
		if _, isPython := pythonToolNames[normalizedTool]; isPython {
			return httpapi.RoomRunningActivityKindPython
		}
	}
	_, isShellTool := shellToolNames[normalizedTool]
	if isShellTool || strings.EqualFold(strings.TrimSpace(activityKind), "command") {
		if len(cmd.argv) > 0 {
			return ClassifyCommandArgv(cmd.argv)
		}
		if strings.TrimSpace(cmd.text) == "" {
			return httpapi.RoomRunningActivityKindShell
		}
		return ClassifyCommandString(cmd.text)
	}
	return ""
}

// ClassifyToolActivityKind classifies a tool invocation given its tool name,
// optional presentation activity kind, and optional command string into
// "python", "shell", or "" (other/thinking).
func ClassifyToolActivityKind(toolName, activityKind, command string) httpapi.RoomRunningActivityKind {
	return classifyToolActivityExtracted(toolName, activityKind, extractedCommand{text: command})
}

// ClassifyToolActivityArgv classifies a tool invocation whose command is an
// already-tokenized argv slice, preserving literal argument boundaries so
// shell metacharacters inside arguments never split into false segments.
func ClassifyToolActivityArgv(toolName, activityKind string, argv []string) httpapi.RoomRunningActivityKind {
	return classifyToolActivityExtracted(toolName, activityKind, extractedCommand{argv: argv})
}

func normalizeToolName(raw string) string {
	name := strings.ToLower(strings.TrimSpace(raw))
	if name == "" {
		return ""
	}
	// Strip MCP prefix (mcp__server__tool) or namespace separator (ns:tool / ns/tool).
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

// ClassifyCommandArgv classifies an already-split argv array without joining
// and re-splitting on shell separators, preserving literal argument strings.
func ClassifyCommandArgv(argv []string) httpapi.RoomRunningActivityKind {
	if len(argv) == 0 {
		return httpapi.RoomRunningActivityKindShell
	}
	if segmentRunsPython(argv, 0) {
		return httpapi.RoomRunningActivityKindPython
	}
	return httpapi.RoomRunningActivityKindShell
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
	cleaned := stripUnquotedShellComments(trimmed)
	segments := splitShellSegments(cleaned)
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

// stripUnquotedShellComments removes POSIX unquoted `# ...` comments that
// begin at a word boundary up to the end of the line, preserving newlines so
// commands on subsequent lines still parse independently.
func stripUnquotedShellComments(input string) string {
	var out strings.Builder
	out.Grow(len(input))
	inSingle := false
	inDouble := false
	escaped := false
	atWordStart := true

	for i := 0; i < len(input); i++ {
		ch := input[i]
		if escaped {
			out.WriteByte(ch)
			escaped = false
			atWordStart = false
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			out.WriteByte(ch)
			atWordStart = false
			continue
		}
		if inDouble {
			if ch == '\\' {
				escaped = true
				out.WriteByte(ch)
				continue
			}
			if ch == '"' {
				inDouble = false
			}
			out.WriteByte(ch)
			atWordStart = false
			continue
		}
		switch ch {
		case '\\':
			escaped = true
			out.WriteByte(ch)
			atWordStart = false
		case '\'':
			inSingle = true
			out.WriteByte(ch)
			atWordStart = false
		case '"':
			inDouble = true
			out.WriteByte(ch)
			atWordStart = false
		case '#':
			if atWordStart {
				for i < len(input) && input[i] != '\n' && input[i] != '\r' {
					i++
				}
				if i < len(input) {
					out.WriteByte(input[i])
					atWordStart = true
				}
				continue
			}
			out.WriteByte(ch)
		case ' ', '\t', '\n', '\r', ';', '&', '|', '(', '{':
			out.WriteByte(ch)
			atWordStart = true
		default:
			out.WriteByte(ch)
			atWordStart = false
		}
	}
	return out.String()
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
