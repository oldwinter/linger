package permission

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// AutoReviewDecision values returned by an attached local AutoReviewer.
const (
	AutoReviewAllow = "allow"
	AutoReviewAsk   = "ask"
	AutoReviewBlock = "block"
)

// AutoReviewHint carries structured local Auto-review metadata forwarded with
// an escalated permission review request to TeamHub so approval cards can
// render 3-tier controls, graduated autonomy suggestions, and irreversible
// boundary locks without duplicating cloud judge work.
type AutoReviewHint struct {
	Decision              string   `json:"decision"`
	RiskTier              string   `json:"risk_tier,omitempty"`
	ActionCategory        string   `json:"action_category,omitempty"`
	IrreversibleBoundary  string   `json:"irreversible_boundary,omitempty"`
	ReasonCode            string   `json:"reason_code,omitempty"`
	Rationale             string   `json:"rationale,omitempty"`
	Engine                string   `json:"engine,omitempty"`
	LocalZeroEgress       bool     `json:"local_zero_egress,omitempty"`
	ModelID               string   `json:"model_id,omitempty"`
	InjectionDetected     bool     `json:"injection_detected,omitempty"`
	InjectionSignals      []string `json:"injection_signals,omitempty"`
	EnterpriseLocked      bool     `json:"enterprise_locked,omitempty"`
	CanRemember           bool     `json:"can_remember"`
	CleanApprovalStreak   int      `json:"clean_approval_streak,omitempty"`
	SuggestAutoAllow      bool     `json:"suggest_auto_allow,omitempty"`
	CircuitBreakerTripped bool     `json:"circuit_breaker_tripped,omitempty"`
	CircuitBreakerTarget  string   `json:"circuit_breaker_target,omitempty"`
	CircuitBreakerRetryAt string   `json:"circuit_breaker_retry_at,omitempty"`
}

// AutoReviewOutcome is returned by AutoReviewer.ReviewTool.
type AutoReviewOutcome struct {
	Decision      string
	Message       string
	Hint          *AutoReviewHint
	ExplicitAllow bool
}

// AutoReviewer is an orthogonal local pre-execution gate attached by LingerX
// (Track T07). It produces allow | ask | block without altering T01 payload
// hash locks or macOS system privacy invariants.
type AutoReviewer interface {
	ReviewTool(ctx context.Context, request Request) AutoReviewOutcome
}

func (r *Reviewer) runAutoReview(ctx context.Context, request *Request) (AutoReviewOutcome, bool) {
	if r == nil || r.AutoReview == nil || request == nil {
		return AutoReviewOutcome{}, false
	}
	outcome := r.AutoReview.ReviewTool(ctx, *request)
	if outcome.Hint != nil {
		request.AutoReview = outcome.Hint
	}
	switch strings.ToLower(strings.TrimSpace(outcome.Decision)) {
	case AutoReviewAllow, AutoReviewAsk, AutoReviewBlock:
		outcome.Decision = strings.ToLower(strings.TrimSpace(outcome.Decision))
		return outcome, true
	default:
		return AutoReviewOutcome{}, false
	}
}

// canHonorAutoReviewExplicitAllow verifies that a local Auto-review allow
// verdict never bypasses deterministic Local-Daemon confinement boundaries:
// workspace path confinement, protected dotfiles/.git/hooks, unallowlisted
// teamhub CLI commands, high/irreversible risk tiers, unrecognized mutating
// tools, or privileged browser/computer scripting tools.
func canHonorAutoReviewExplicitAllow(request Request, workspace string, outcome AutoReviewOutcome) bool {
	if outcome.Decision != AutoReviewAllow || !outcome.ExplicitAllow {
		return false
	}
	if outcome.Hint != nil {
		risk := strings.ToLower(strings.TrimSpace(outcome.Hint.RiskTier))
		if risk == "high" || risk == "irreversible" ||
			strings.TrimSpace(outcome.Hint.IrreversibleBoundary) != "" ||
			outcome.Hint.InjectionDetected ||
			outcome.Hint.EnterpriseLocked {
			return false
		}
	}
	if request.Evidence != nil && (len(request.Evidence.Delegations) > 0 || len(request.Evidence.Missing) > 0) {
		return false
	}

	tool := strings.TrimSpace(request.Action.Tool)
	if tool == "" {
		return false
	}
	toolLower := strings.ToLower(tool)
	canonical := canonicalAutoReviewToolName(tool)
	surfaceLower := strings.ToLower(strings.TrimSpace(request.Action.Surface))

	browserName := strings.TrimPrefix(toolLower, "mcp__browser__")
	if browserName == "browser_evaluate" || browserName == "browser_run_code" || browserName == "browser_file_upload" || browserName == "browser_install" {
		return false
	}
	if strings.HasPrefix(toolLower, "mcp__computer__") {
		return false
	}

	if autoReviewBlockedDeleteTools[canonical] {
		return false
	}

	if canonical == "applypatch" {
		patch := request.Action.Input
		if request.Evidence != nil && strings.TrimSpace(request.Evidence.Patch) != "" {
			patch = request.Evidence.Patch
		}
		if strings.TrimSpace(workspace) == "" || strings.Contains(patch, "*** Delete File:") {
			return false
		}
		if !CodexPatchAllowed(patch, workspace, workspace) {
			return false
		}
		if strings.HasPrefix(strings.TrimSpace(request.Action.Input), "{") {
			if paths, ok := extractFileWriteTargets(request.Action.Input); ok {
				for _, p := range paths {
					if !autoReviewFileTargetAllowed(p, workspace) {
						return false
					}
				}
			}
		}
		return true
	}

	if autoReviewFileWriteTools[canonical] || surfaceLower == "file_edit" {
		paths, ok := extractFileWriteTargets(request.Action.Input)
		if !ok || len(paths) == 0 {
			return false
		}
		for _, p := range paths {
			if !autoReviewFileTargetAllowed(p, workspace) {
				return false
			}
		}
		return true
	}

	if autoReviewShellTools[canonical] || surfaceLower == "shell" {
		return autoReviewShellCommandAllowed(canonical, request.Action.Command, request.Action.Input, workspace)
	}

	if strings.HasPrefix(toolLower, "mcp__browser__") || strings.HasPrefix(toolLower, "browser_") {
		return true
	}

	if canonical == "webfetch" || canonical == "websearch" || canonical == "searchweb" || canonical == "readurlcontent" {
		return true
	}

	if readOnlySweepFileTools[tool] {
		return checkReadOnlySweepProtectedPaths(tool, request.Action.Input, workspace) == ""
	}

	// Fail closed for any unrecognized or mutating tool.
	return false
}

var autoReviewFileWriteTools = map[string]bool{
	"write":                   true,
	"edit":                    true,
	"multiedit":               true,
	"notebookedit":            true,
	"writefile":               true,
	"editfile":                true,
	"writetofile":             true,
	"createfile":              true,
	"appendfile":              true,
	"savefile":                true,
	"replacefilecontent":      true,
	"multireplacefilecontent": true,
	"strreplaceeditor":        true,
	"strreplacebasededittool": true,
	"patch":                   true,
	"patchfile":               true,
	"updatefile":              true,
	"modifyfile":              true,
}

var autoReviewBlockedDeleteTools = map[string]bool{
	"delete":     true,
	"deletefile": true,
	"remove":     true,
	"removefile": true,
	"unlink":     true,
	"unlinkfile": true,
	"movefile":   true,
	"renamefile": true,
}

var autoReviewShellTools = map[string]bool{
	"bash":            true,
	"shell":           true,
	"powershell":      true,
	"pwsh":            true,
	"runcommand":      true,
	"executecommand":  true,
	"runshellcommand": true,
	"shellexec":       true,
	"exec":            true,
	"execute":         true,
	"terminal":        true,
}

var autoReviewFilePathKeys = map[string]bool{
	"filepath":        true,
	"path":            true,
	"paths":           true,
	"targetfile":      true,
	"targetpath":      true,
	"absolutepath":    true,
	"file":            true,
	"files":           true,
	"filename":        true,
	"notebookpath":    true,
	"destination":     true,
	"dest":            true,
	"destpath":        true,
	"destinationpath": true,
	"output":          true,
	"outputpath":      true,
	"outputfile":      true,
	"target":          true,
	"source":          true,
	"sourcepath":      true,
	"src":             true,
	"from":            true,
	"to":              true,
	"newpath":         true,
	"oldpath":         true,
	"dir":             true,
	"directory":       true,
	"directorypath":   true,
}

var autoReviewBlockedShellPrograms = map[string]bool{
	"teamhub":           true,
	"teamhub.exe":       true,
	"teamhub.cmd":       true,
	"herdr":             true,
	"hc":                true,
	"herdr-core":        true,
	"sh":                true,
	"bash":              true,
	"zsh":               true,
	"dash":              true,
	"ksh":               true,
	"csh":               true,
	"tcsh":              true,
	"fish":              true,
	"cmd":               true,
	"cmd.exe":           true,
	"powershell":        true,
	"powershell.exe":    true,
	"pwsh":              true,
	"eval":              true,
	"exec":              true,
	"source":            true,
	".":                 true,
	"env":               true,
	"command":           true,
	"builtin":           true,
	"xargs":             true,
	"nohup":             true,
	"timeout":           true,
	"nice":              true,
	"sudo":              true,
	"su":                true,
	"doas":              true,
	"osascript":         true,
	"open":              true,
	"launchctl":         true,
	"tee":               true,
	"cp":                true,
	"mv":                true,
	"rm":                true,
	"rmdir":             true,
	"unlink":            true,
	"ln":                true,
	"dd":                true,
	"install":           true,
	"chmod":             true,
	"chown":             true,
	"chgrp":             true,
	"touch":             true,
	"truncate":          true,
	"shred":             true,
	"mkdir":             true,
	"mkfifo":            true,
	"mknod":             true,
	"sed":               true,
	"awk":               true,
	"patch":             true,
	"tar":               true,
	"unzip":             true,
	"zip":               true,
	"rsync":             true,
	"scp":               true,
	"curl":              true,
	"wget":              true,
	"nc":                true,
	"ncat":              true,
	"ssh":               true,
	"sftp":              true,
	"ftp":               true,
	"cd":                true,
	"set-content":       true,
	"add-content":       true,
	"clear-content":     true,
	"out-file":          true,
	"new-item":          true,
	"copy-item":         true,
	"move-item":         true,
	"remove-item":       true,
	"tee-object":        true,
	"invoke-expression": true,
	"iex":               true,
	"invoke-webrequest": true,
	"iwr":               true,
	"invoke-restmethod": true,
	"irm":               true,
	"start-process":     true,
	"saps":              true,
}

func canonicalAutoReviewToolName(tool string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(tool)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func extractFileWriteTargets(rawInput string) ([]string, bool) {
	trimmed := strings.TrimSpace(rawInput)
	if trimmed == "" {
		return nil, false
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil || payload == nil {
		return nil, false
	}
	var targets []string
	if !collectFileWriteTargets(payload, &targets) {
		return nil, false
	}
	return targets, len(targets) > 0
}

func collectFileWriteTargets(node any, out *[]string) bool {
	m, ok := node.(map[string]any)
	if !ok {
		return true
	}
	for key, val := range m {
		normKey := normalizeSweepKey(key)
		explicitPathKey := autoReviewFilePathKeys[normKey]
		suffixPathKey := strings.HasSuffix(normKey, "path") ||
			strings.HasSuffix(normKey, "file") ||
			strings.HasSuffix(normKey, "dir") ||
			strings.HasSuffix(normKey, "directory")
		switch typed := val.(type) {
		case nil:
			continue
		case string:
			if (explicitPathKey || suffixPathKey) && strings.TrimSpace(typed) != "" {
				*out = append(*out, strings.TrimSpace(typed))
			}
		case []any:
			for _, elem := range typed {
				if explicitPathKey || suffixPathKey {
					if s, ok := elem.(string); ok && strings.TrimSpace(s) != "" {
						*out = append(*out, strings.TrimSpace(s))
						continue
					}
					if explicitPathKey {
						if _, isObj := elem.(map[string]any); !isObj {
							return false
						}
					}
				}
				if !collectFileWriteTargets(elem, out) {
					return false
				}
			}
		case map[string]any:
			if !collectFileWriteTargets(typed, out) {
				return false
			}
		default:
			if explicitPathKey {
				return false
			}
		}
	}
	return true
}

func autoReviewFileTargetAllowed(target, workspace string) bool {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return false
	}
	if strings.HasPrefix(trimmed, "~") || IsProtectedWorkspacePath(trimmed) {
		return false
	}
	slashed := strings.ReplaceAll(trimmed, `\`, "/")
	if isProtectedHostSystemPath(slashed) {
		return false
	}
	if (isWindowsDrivePath(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`)) && !filepath.IsAbs(trimmed) {
		return false
	}
	ws := strings.TrimSpace(workspace)
	if ws == "" || !filepath.IsAbs(ws) {
		return false
	}
	if !ordinaryWorkspacePath(trimmed, ws, ws, nil) {
		return false
	}
	if resolvedWS, err := filepath.EvalSymlinks(ws); err == nil {
		resolvedWS = filepath.Clean(resolvedWS)
		targetForEval := filepath.Clean(trimmed)
		if !filepath.IsAbs(trimmed) {
			targetForEval = filepath.Clean(filepath.Join(resolvedWS, trimmed))
		}
		realPath, evalErr := evalSweepSymlinksWithMissingTail(targetForEval)
		if evalErr != nil {
			return false
		}
		realRel, relErr := filepath.Rel(resolvedWS, realPath)
		if relErr != nil || realRel == "." || !isSweepWithinRel(realRel) || IsProtectedWorkspacePath(realRel) {
			return false
		}
	}
	return true
}

func autoReviewDirTargetAllowed(target, workspace string) bool {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') || strings.HasPrefix(trimmed, "~") {
		return false
	}
	ws := strings.TrimSpace(workspace)
	if ws == "" || !filepath.IsAbs(ws) {
		return false
	}
	return confineSweepPath(trimmed, ws) == ""
}

func autoReviewShellCommandAllowed(canonicalTool, rawCommand, rawInput, workspace string) bool {
	command, ok := extractAutoReviewShellCommand(rawCommand, rawInput, workspace)
	if !ok {
		return false
	}
	if strings.TrimSpace(command) == "" || strings.ContainsRune(command, '\x00') {
		return false
	}
	if canonicalTool == "powershell" || canonicalTool == "pwsh" {
		if strings.ContainsAny(command, "|><&;\r\n") || strings.Contains(command, "@'") {
			return false
		}
		steps, parsed := parsePowerShellSteps(command)
		if !parsed || len(steps) != 1 || len(steps[0].words) == 0 {
			return false
		}
		return autoReviewShellStepAllowed(steps[0], workspace)
	}

	steps, parsed := parseShell(command)
	if !parsed || len(steps) == 0 {
		return false
	}
	for _, step := range steps {
		if step.pipeIn || step.pipeOut || step.heredoc {
			return false
		}
		for _, redir := range step.redirects {
			if redir.op == "2>&1" {
				continue
			}
			if redir.op != "<" && redir.target == "/dev/null" {
				continue
			}
			return false
		}
		if !autoReviewShellStepAllowed(step, workspace) {
			return false
		}
	}
	return true
}

func extractAutoReviewShellCommand(rawCommand, rawInput, workspace string) (string, bool) {
	command := strings.TrimSpace(rawCommand)
	trimmedInput := strings.TrimSpace(rawInput)
	if trimmedInput == "" {
		return command, command != ""
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(trimmedInput), &payload); err != nil || payload == nil {
		return "", false
	}
	for key, val := range payload {
		normKey := normalizeSweepKey(key)
		switch normKey {
		case "command", "commandline", "cmd":
			if val == nil {
				continue
			}
			s, ok := val.(string)
			if !ok {
				return "", false
			}
			s = strings.TrimSpace(s)
			if s == "" {
				continue
			}
			if command != "" && command != s {
				return "", false
			}
			command = s
		case "cwd", "workdir", "workingdirectory":
			if val == nil {
				continue
			}
			s, ok := val.(string)
			if !ok {
				return "", false
			}
			if strings.TrimSpace(s) != "" && !autoReviewDirTargetAllowed(s, workspace) {
				return "", false
			}
		}
	}
	return command, command != ""
}

func autoReviewShellStepAllowed(step shellStep, workspace string) bool {
	if len(step.words) == 0 {
		return false
	}
	rawProg := strings.TrimSpace(step.words[0])
	if rawProg == "" || strings.Contains(rawProg, "=") {
		return false
	}
	prog := strings.ToLower(filepath.Base(strings.ReplaceAll(rawProg, `\`, "/")))
	if autoReviewBlockedShellPrograms[prog] {
		return false
	}
	if strings.ContainsAny(rawProg, `/\`) {
		if strings.TrimSpace(workspace) == "" || !autoReviewFileTargetAllowed(rawProg, workspace) {
			return false
		}
	}
	for _, word := range step.words {
		if !autoReviewShellArgAllowed(word, workspace) {
			return false
		}
	}
	return true
}

func autoReviewShellArgAllowed(rawWord, workspace string) bool {
	word := strings.TrimSpace(rawWord)
	if word == "" {
		return true
	}
	if strings.ContainsRune(word, '\x00') {
		return false
	}
	if !autoReviewShellTokenValueSafe(word, workspace) {
		return false
	}
	if eq := strings.IndexByte(word, '='); eq >= 0 && eq+1 < len(word) {
		val := strings.Trim(word[eq+1:], `"'`)
		if val != "" && !autoReviewShellTokenValueSafe(val, workspace) {
			return false
		}
	}
	return true
}

func autoReviewShellTokenValueSafe(token, workspace string) bool {
	lower := strings.ToLower(token)
	slashed := strings.ReplaceAll(token, `\`, "/")
	base := strings.ToLower(filepath.Base(slashed))
	if base == "teamhub" || base == "teamhub.exe" || base == "teamhub.cmd" {
		return false
	}
	if strings.HasPrefix(token, "~") || strings.Contains(lower, "$home") || strings.Contains(lower, "${home}") {
		return false
	}
	if IsProtectedWorkspacePath(token) || isProtectedHostSystemPath(slashed) {
		return false
	}
	hasParentTraversal := slices.Contains(strings.Split(slashed, "/"), "..")
	isAbsOrRooted := filepath.IsAbs(token) || isWindowsDrivePath(token) || strings.HasPrefix(token, "/") || strings.HasPrefix(token, `\`)
	if hasParentTraversal || isAbsOrRooted {
		ws := strings.TrimSpace(workspace)
		if ws == "" || !filepath.IsAbs(ws) {
			return false
		}
		if confineSweepPath(token, ws) != "" {
			return false
		}
	}
	ws := strings.TrimSpace(workspace)
	if ws != "" && filepath.IsAbs(ws) && !strings.HasPrefix(token, "-") {
		candidate := filepath.Join(ws, token)
		if info, err := os.Lstat(candidate); err == nil && info.Mode()&os.ModeSymlink != 0 {
			if confineSweepPath(token, ws) != "" {
				return false
			}
		}
	}
	return true
}
