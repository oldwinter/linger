package permissionreview

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// AutoReviewHint carries structured metadata from the Local Computer Daemon's
// local Auto-review Gate (Track T07). Server-side classification still enforces
// irreversible boundaries and Enterprise Policy Lock independently.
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

// AutonomyCategoryInspector reads durable per-category clean approval streaks
// and remembered auto-allow status; typedcard.Service implements it.
type AutonomyCategoryInspector interface {
	RuntimeCategoryAutonomyStatus(ctx context.Context, tenantID, deciderActorID, actionCategory string) (typedcard.CategoryAutonomySummary, error)
}

// EnterpriseAutoReviewLockChecker optionally checks whether an organization's
// Enterprise Policy Lock forbids graduated autonomy or locks a category.
type EnterpriseAutoReviewLockChecker func(ctx context.Context, tenantID, actionCategory string) (locked bool, disableGraduatedAutonomy bool)

func classifyServerActionAutonomy(action Action, evidence Evidence, _ *AutoReviewHint) (category, riskTier, boundary string) {
	// Always classify strictly server-side from action/evidence; never trust client
	// AutoReviewHint category, risk tier, or irreversible boundary overrides.
	surface := strings.ToLower(strings.TrimSpace(action.Surface))
	tool := strings.ToLower(strings.TrimSpace(action.Tool))
	switch surface {
	case "shell":
		category, riskTier, boundary = classifyServerShellAction(action)
	case "browser":
		if strings.Contains(tool, "evaluate") || strings.Contains(tool, "execute_script") || strings.Contains(tool, "run_code") {
			category = "browser.evaluate"
			riskTier = "high"
		} else {
			category = "browser.interact"
			riskTier = "medium"
		}
	case "file_edit":
		category = "file_edit.workspace"
		riskTier = "low"
	case "connected_app":
		category = "connected_app.workspace_write"
		riskTier = "medium"
	case "automation":
		category = "automation.mutation"
		riskTier = "medium"
	case "subtask_dispatch":
		category = "subtask.dispatch"
		riskTier = "medium"
	default:
		if strings.Contains(tool, "browser_evaluate") || strings.Contains(tool, "evaluate") {
			category = "browser.evaluate"
			riskTier = "high"
		} else {
			if tool == "" {
				tool = "action"
			}
			category = "tool." + tool
			riskTier = "medium"
		}
	}

	// Server-side irreversible boundary enforcement across all surfaces.
	lowerCmd := strings.ToLower(action.Command + " " + action.Input)
	if evidence.Browser != nil {
		lowerCmd += " " + strings.ToLower(evidence.Browser.TargetName)
	}
	if detectedBoundary := detectIrreversibleBoundary(lowerCmd, action.Command); detectedBoundary != "" {
		boundary = detectedBoundary
		riskTier = "irreversible"
	}
	if typedcard.IsIrreversibleActionCategory(category, boundary) {
		riskTier = "irreversible"
		if boundary == "" {
			switch {
			case strings.Contains(category, "outbound"):
				boundary = "outbound_send"
			case strings.Contains(category, "delete"):
				boundary = "destructive_delete"
			case strings.Contains(category, "payment"):
				boundary = "payment_spend"
			default:
				boundary = "security_policy_mutation"
			}
		}
	}
	if riskTier == "" {
		riskTier = "medium"
	}
	return category, riskTier, boundary
}

func classifyServerShellAction(action Action) (category, riskTier, boundary string) {
	raw := strings.TrimSpace(action.Command)
	if raw == "" {
		raw = strings.TrimSpace(action.Input)
	}
	lower := strings.ToLower(raw)
	if b := detectIrreversibleBoundary(lower, raw); b != "" {
		return "shell." + b, "irreversible", b
	}
	// Any compound shell syntax (pipes, chaining, redirects, subshells, newlines)
	// cannot be bound to a low/medium remembered command prefix.
	if strings.ContainsAny(raw, "|;&<>`$\n\r") {
		return "shell.compound_command", "high", ""
	}
	tokens := strings.Fields(raw)
	if len(tokens) == 0 {
		return "shell.arbitrary_command", "high", ""
	}
	// Reject sensitive/external paths or parent directory traversals in remembered shell rules.
	for _, tok := range tokens[1:] {
		lt := strings.ToLower(tok)
		if strings.HasPrefix(tok, "/") || strings.HasPrefix(tok, "~") || strings.Contains(tok, "..") ||
			lt == "-exec" || strings.HasPrefix(lt, "-exec=") ||
			strings.Contains(lt, ".ssh") || strings.Contains(lt, ".aws") || strings.Contains(lt, ".env") ||
			strings.Contains(lt, "credentials") || strings.Contains(lt, "secret") || strings.Contains(lt, "token") {
			return "shell.arbitrary_command", "high", ""
		}
	}
	exe := strings.ToLower(tokens[0])
	sub := ""
	if len(tokens) > 1 && !strings.HasPrefix(tokens[1], "-") {
		sub = strings.ToLower(tokens[1])
	}
	if isSafeRememberableShellPrefix(exe, sub) {
		if sub != "" {
			return "shell.cmd." + exe + "." + sub, "medium", ""
		}
		return "shell.cmd." + exe, "medium", ""
	}
	return "shell.arbitrary_command", "high", ""
}

func isSafeRememberableShellPrefix(exe, sub string) bool {
	switch exe {
	case "pnpm", "npm", "yarn":
		switch sub {
		case "test", "lint", "build", "typecheck", "format", "check":
			return true
		}
	case "go":
		switch sub {
		case "test", "vet", "build", "fmt", "version":
			return true
		}
	case "cargo":
		switch sub {
		case "test", "check", "build", "clippy", "fmt":
			return true
		}
	case "make":
		switch sub {
		case "test", "check", "lint", "build":
			return true
		}
	case "git":
		switch sub {
		case "status", "diff", "log", "branch", "show":
			return true
		}
	case "pytest", "ls", "pwd":
		return true
	}
	return false
}

func detectIrreversibleBoundary(lowerText, rawCommand string) string {
	tokens := strings.Fields(strings.ToLower(rawCommand))
	if len(tokens) > 0 && (tokens[0] == "rm" || strings.HasSuffix(tokens[0], "/rm")) {
		for _, tok := range tokens[1:] {
			if tok == "--recursive" || tok == "--force" || tok == "/" || tok == "/*" || tok == "~" ||
				(strings.HasPrefix(tok, "-") && !strings.HasPrefix(tok, "--") && (strings.ContainsRune(tok, 'r') || strings.ContainsRune(tok, 'f'))) {
				return "destructive_delete"
			}
		}
	}
	switch {
	case strings.Contains(lowerText, "rm -rf") || strings.Contains(lowerText, "rm -fr") ||
		strings.Contains(lowerText, "drop table") || strings.Contains(lowerText, "drop schema") || strings.Contains(lowerText, "drop database") ||
		strings.Contains(lowerText, "git push --force") || strings.Contains(lowerText, "git push -f") ||
		strings.Contains(lowerText, "git reset --hard") || strings.Contains(lowerText, "git clean -f") ||
		strings.Contains(lowerText, "git branch -d") && strings.Contains(rawCommand, "-D") ||
		strings.Contains(lowerText, "mkfs.") || strings.Contains(lowerText, "shred "):
		return "destructive_delete"
	case strings.Contains(lowerText, "sudo ") || strings.Contains(lowerText, ".ssh/") ||
		strings.Contains(lowerText, ".aws/") || strings.Contains(lowerText, ".gnupg/") || strings.Contains(lowerText, ".kube/") ||
		strings.Contains(lowerText, "policy_lock") || strings.Contains(lowerText, "chmod ") ||
		strings.Contains(lowerText, "chown ") || strings.Contains(lowerText, "/etc/passwd") ||
		strings.Contains(lowerText, "/etc/shadow") || strings.Contains(lowerText, "visudo") ||
		strings.Contains(lowerText, "crontab "):
		return "security_policy_mutation"
	case strings.Contains(lowerText, "pay now") || strings.Contains(lowerText, "checkout") ||
		strings.Contains(lowerText, "place order") || strings.Contains(lowerText, "wire transfer"):
		return "payment_spend"
	case strings.Contains(lowerText, "send_email") || strings.Contains(lowerText, "send_draft") ||
		strings.Contains(lowerText, "sendmail") || strings.Contains(lowerText, "teamhub gmail send") ||
		strings.Contains(lowerText, "teamhub slack send") || strings.Contains(lowerText, "teamhub discord send") ||
		strings.Contains(lowerText, "teamhub message send") ||
		((strings.Contains(lowerText, "curl ") || strings.Contains(lowerText, "wget ")) &&
			(strings.Contains(lowerText, "| sh") || strings.Contains(lowerText, "|sh") ||
				strings.Contains(lowerText, "| bash") || strings.Contains(lowerText, "|bash") ||
				strings.Contains(lowerText, "| zsh") || strings.Contains(lowerText, "|zsh") ||
				strings.Contains(lowerText, " -d ") || strings.Contains(lowerText, "--data") || strings.Contains(lowerText, "-x post") || strings.Contains(lowerText, "--upload-file"))):
		return "outbound_send"
	}
	return ""
}

func (s *Service) buildActionAutonomy(
	ctx context.Context,
	input ReviewInput,
	a authority,
) (*typedcard.ActionAutonomyView, bool) {
	category, riskTier, boundary := classifyServerActionAutonomy(input.Action, input.Evidence, input.AutoReview)
	irreversible := typedcard.IsIrreversibleActionCategory(category, boundary)

	enterpriseLocked := input.AutoReview != nil && input.AutoReview.EnterpriseLocked
	disableAutonomy := false
	if s.EnterpriseAutoReviewLock != nil {
		catLocked, disabled := s.EnterpriseAutoReviewLock(ctx, a.tenantID, category)
		enterpriseLocked = enterpriseLocked || catLocked
		disableAutonomy = disabled
	}

	// Never trust client-supplied CleanApprovalStreak; read durable server state only.
	streak := 0
	autoAllowed := false
	if inspector, ok := s.Cards.(AutonomyCategoryInspector); ok {
		if summary, err := inspector.RuntimeCategoryAutonomyStatus(ctx, a.tenantID, a.sponsorActorID, category); err == nil {
			streak = summary.CleanApprovalStreak
			autoAllowed = summary.AutoAllowed
		}
	}

	injectionDetected := input.AutoReview != nil && input.AutoReview.InjectionDetected
	askFirstMatched := input.AutoReview != nil &&
		(input.AutoReview.ReasonCode == "personal_rule_ask_first" || input.AutoReview.ReasonCode == "local_model_rule_ask_first")
	eligible := !irreversible && !enterpriseLocked && !disableAutonomy && !injectionDetected &&
		!a.externalNonOwner && riskTier != "high" && riskTier != "irreversible"

	engine := "cloud_judge"
	localZeroEgress := false
	if input.AutoReview != nil && strings.TrimSpace(input.AutoReview.Engine) != "" {
		engine = strings.TrimSpace(input.AutoReview.Engine)
		localZeroEgress = input.AutoReview.LocalZeroEgress
	}

	view := &typedcard.ActionAutonomyView{
		ActionCategory:       category,
		RiskTier:             riskTier,
		IrreversibleBoundary: boundary,
		CanRemember:          eligible,
		CleanApprovalStreak:  streak,
		RequiredStreak:       typedcard.GraduatedAutonomyRequiredStreak,
		SuggestAutoAllow:     eligible && !autoAllowed && streak >= typedcard.GraduatedAutonomyRequiredStreak,
		EnterpriseLocked:     enterpriseLocked || disableAutonomy,
		ReviewEngine:         engine,
		LocalZeroEgress:      localZeroEgress,
	}

	canAutoAllowNow := eligible && autoAllowed && !askFirstMatched
	return view, canAutoAllowNow
}

func shouldSkipCloudJudgeWithLocalAutoReview(hint *AutoReviewHint) bool {
	if hint == nil {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(hint.Decision), "ask") && strings.TrimSpace(hint.Rationale) != ""
}
