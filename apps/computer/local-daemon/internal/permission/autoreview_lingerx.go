package permission

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission/shellinput"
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

	if shellinput.IsTool(canonical) || surfaceLower == "shell" {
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

func autoReviewPathConfined(target, workspace string) bool {
	if target == "" || !filepath.IsAbs(workspace) || slices.Contains(strings.Split(filepath.ToSlash(target), "/"), "..") {
		return false
	}
	// A missing workspace would only get lexical checks in confineSweepPath.
	info, err := os.Stat(workspace)
	return err == nil && info.IsDir() && confineSweepPath(target, workspace) == ""
}

func autoReviewFileTargetAllowed(target, workspace string) bool {
	target, workspace = strings.TrimSpace(target), strings.TrimSpace(workspace)
	if !autoReviewPathConfined(target, workspace) {
		return false
	}
	// A workspace may itself be in the user's Library. Check the authorized
	// relative path and keep the stricter no-symlink policy for file writes.
	return ordinaryWorkspacePath(target, workspace, workspace, nil)
}

func autoReviewShellCommandAllowed(canonicalTool, rawCommand, rawInput, workspace string) bool {
	commands, cwd, valid := shellinput.Parse(rawCommand, rawInput)
	if !valid || strings.ContainsRune(commands[0], '\x00') {
		return false
	}
	command := commands[0]
	if cwd != "" {
		if !autoReviewPathConfined(cwd, workspace) {
			return false
		}
		if !filepath.IsAbs(cwd) {
			cwd = filepath.Join(workspace, cwd)
		}
		workspace = cwd
	}
	if canonicalTool == "powershell" || canonicalTool == "pwsh" {
		if strings.ContainsAny(command, "|><&;\r\n") || strings.Contains(command, "@'") {
			return false
		}
		steps, parsed := parsePowerShellSteps(command)
		if !parsed || len(steps) != 1 || len(steps[0].words) == 0 {
			return false
		}
		// PowerShell aliases and parameters do not have POSIX semantics.
		return command == "pwd" && steps[0].words[0] == "pwd"
	}

	steps, parsed := parseShell(command)
	if !parsed || len(steps) != 1 {
		return false
	}
	step := steps[0]
	if step.pipeIn || step.pipeOut || step.heredoc || len(step.redirects) != 0 {
		return false
	}
	return autoReviewShellStepAllowed(step, workspace)
}

// This is deliberately narrower than Shell's general read-only policy.
// Do not run project scripts, path-qualified programs, helpers or arbitrary options.
func autoReviewShellStepAllowed(step shellStep, workspace string) bool {
	if len(step.words) == 0 {
		return false
	}
	args := step.words[1:]
	switch step.words[0] {
	case "pwd":
		return len(args) == 0
	case "ls":
		if len(args) > 0 && slices.Contains([]string{"-a", "-l", "-la", "-al"}, args[0]) {
			args = args[1:]
		}
	case "cat", "head", "tail", "wc":
		if len(args) == 0 {
			return false
		}
	default:
		return false
	}
	if !filepath.IsAbs(workspace) {
		return false
	}
	for _, arg := range args {
		if !autoReviewShellTokenValueSafe(arg, workspace) {
			return false
		}
	}
	return true
}

func autoReviewShellTokenValueSafe(token, workspace string) bool {
	if token == "" || strings.TrimSpace(token) != token || strings.HasPrefix(token, "-") {
		return false
	}
	// Even a plain relative operand may have a symlink in a parent directory.
	return autoReviewPathConfined(token, workspace)
}
