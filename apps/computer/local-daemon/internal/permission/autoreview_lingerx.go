package permission

import (
	"context"
	"encoding/json"
	"path/filepath"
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
// teamhub CLI commands, high/irreversible risk tiers, or privileged browser
// scripting tools.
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

	tool := strings.TrimSpace(request.Action.Tool)
	toolLower := strings.ToLower(tool)

	browserName := strings.TrimPrefix(toolLower, "mcp__browser__")
	if browserName == "browser_evaluate" || browserName == "browser_run_code" || browserName == "browser_file_upload" {
		return false
	}
	if strings.HasPrefix(toolLower, "mcp__computer__") && strings.HasSuffix(toolLower, "run_script") {
		return false
	}

	switch toolLower {
	case "apply_patch":
		patch := request.Action.Input
		if request.Evidence != nil && strings.TrimSpace(request.Evidence.Patch) != "" {
			patch = request.Evidence.Patch
		}
		if strings.TrimSpace(workspace) == "" {
			return false
		}
		return CodexPatchAllowed(patch, workspace, workspace)
	case "write", "edit", "multiedit", "notebookedit":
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

	if tool == "Bash" || tool == "PowerShell" {
		if request.Evidence != nil && len(request.Evidence.Delegations) > 0 {
			return false
		}
		if shellCommandTargetsTeamHubOrProtected(request.Action.Command) {
			return false
		}
	}

	return true
}

func extractFileWriteTargets(rawInput string) ([]string, bool) {
	trimmed := strings.TrimSpace(rawInput)
	if trimmed == "" {
		return nil, false
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
		return nil, false
	}
	var targets []string
	for _, key := range []string{"file_path", "path", "notebook_path", "target_file", "destination", "dest", "source"} {
		if raw, ok := payload[key].(string); ok && strings.TrimSpace(raw) != "" {
			targets = append(targets, strings.TrimSpace(raw))
		}
	}
	if edits, ok := payload["edits"].([]any); ok {
		for _, item := range edits {
			m, ok := item.(map[string]any)
			if !ok {
				continue
			}
			for _, key := range []string{"file_path", "path"} {
				if raw, ok := m[key].(string); ok && strings.TrimSpace(raw) != "" {
					targets = append(targets, strings.TrimSpace(raw))
				}
			}
		}
	}
	return targets, len(targets) > 0
}

func autoReviewFileTargetAllowed(target, workspace string) bool {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return false
	}
	if strings.HasPrefix(trimmed, "~") || IsProtectedWorkspacePath(trimmed) {
		return false
	}
	ws := strings.TrimSpace(workspace)
	if ws == "" || !filepath.IsAbs(ws) {
		return false
	}
	return ordinaryWorkspacePath(trimmed, ws, ws, nil)
}

func shellCommandTargetsTeamHubOrProtected(command string) bool {
	for _, rawField := range strings.Fields(command) {
		token := strings.Trim(rawField, `"'`+"`"+`;|&()<>`)
		if token == "" {
			continue
		}
		lower := strings.ToLower(token)
		base := strings.ToLower(filepath.Base(strings.ReplaceAll(token, `\`, "/")))
		if base == "teamhub" || base == "teamhub.exe" {
			return true
		}
		if strings.HasPrefix(token, "~") || strings.Contains(lower, "$home") || strings.Contains(lower, "${home}") {
			return true
		}
		if IsProtectedWorkspacePath(token) {
			return true
		}
		if eq := strings.IndexByte(token, '='); eq >= 0 && eq+1 < len(token) {
			val := strings.Trim(token[eq+1:], `"'`)
			if strings.HasPrefix(val, "~") || IsProtectedWorkspacePath(val) {
				return true
			}
		}
	}
	return false
}
