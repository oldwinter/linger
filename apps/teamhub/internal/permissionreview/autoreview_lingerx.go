package permissionreview

import (
	"context"
	"encoding/json"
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

func classifyServerActionAutonomy(action Action, evidence Evidence, workspace string, _ *AutoReviewHint) (category, riskTier, boundary string) {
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
		category, riskTier, boundary = classifyServerFileEditAction(action, evidence, workspace)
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
	// Fields does not implement shell concatenation or expansion. Only grant
	// remembered approval to literal words that do not need a shell parser.
	if strings.ContainsAny(raw, "|;&<>`$\n\r(){}\\'\"*?[") {
		return "shell.compound_command", "high", ""
	}
	tokens := strings.Fields(raw)
	if len(tokens) == 0 {
		return "shell.arbitrary_command", "high", ""
	}
	exe := strings.ToLower(tokens[0])
	// Reject sensitive/external paths, variable overrides, parent directory traversals,
	// and RCE/execution/config override flags in remembered shell rules.
	for _, tok := range tokens[1:] {
		if hasUnsafeShellToken(exe, tok) {
			return "shell.arbitrary_command", "high", ""
		}
	}
	sub := ""
	switch exe {
	case "pnpm", "npm", "yarn", "go", "cargo", "make", "git":
		if len(tokens) > 1 && !strings.HasPrefix(tokens[1], "-") {
			sub = strings.ToLower(tokens[1])
		}
	}
	// A bare name creates a branch, and several flags can move or remove
	// references. Only listing forms can reuse the git.branch approval.
	if exe == "git" && sub == "branch" {
		for _, arg := range tokens[2:] {
			switch arg {
			case "--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current":
			default:
				return "shell.arbitrary_command", "high", ""
			}
		}
	}
	if isSafeRememberableShellPrefix(exe, sub) {
		if sub != "" {
			return "shell.cmd." + exe + "." + sub, "medium", ""
		}
		return "shell.cmd." + exe, "medium", ""
	}
	return "shell.arbitrary_command", "high", ""
}

func hasUnsafeShellToken(exe, tok string) bool {
	// Non-flag KEY=VALUE assignments (e.g. make test SHELL=sh, CC=..., MAKE=...)
	// can hijack execution inside allowlisted command prefixes.
	if !strings.HasPrefix(tok, "-") && strings.Contains(tok, "=") {
		return true
	}
	if hasSensitivePathOrSecretMarker(tok, strings.ToLower(tok)) {
		return true
	}
	if !strings.HasPrefix(tok, "-") {
		return false
	}
	flagPart, valPart, hasEq := strings.Cut(tok, "=")
	if hasEq && hasSensitivePathOrSecretMarker(valPart, strings.ToLower(valPart)) {
		return true
	}
	return isDangerousShellFlag(exe, flagPart)
}

func hasPathTraversal(raw string) bool {
	norm := strings.ReplaceAll(raw, `\`, "/")
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func hasSensitivePathOrSecretMarker(raw, lower string) bool {
	return strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "~") || hasPathTraversal(raw) ||
		(strings.Contains(raw, ".") && raw != "." && raw != "./" && isSensitiveOrEscapingFilePath(raw, "")) ||
		strings.Contains(lower, ".ssh") || strings.Contains(lower, ".aws") || strings.Contains(lower, ".gnupg") ||
		strings.Contains(lower, ".kube") || strings.Contains(lower, ".env") ||
		strings.Contains(lower, ".git/hooks") || strings.Contains(lower, ".git/config") ||
		strings.Contains(lower, ".bashrc") || strings.Contains(lower, ".zshrc") ||
		strings.Contains(lower, ".profile") || strings.Contains(lower, ".bash_profile") || strings.Contains(lower, ".zprofile") ||
		strings.Contains(lower, "credentials") || strings.Contains(lower, "secret") || strings.Contains(lower, "token")
}

func canonicalizeShellFlag(flagPart string) (normFlag, compactFlag string) {
	lowerFlag := strings.ToLower(flagPart)
	normFlag = lowerFlag
	if strings.HasPrefix(normFlag, "--") {
		normFlag = "-" + strings.TrimLeft(normFlag, "-")
	}
	stripped := strings.TrimLeft(lowerFlag, "-")
	var b strings.Builder
	b.Grow(len(stripped))
	for i := 0; i < len(stripped); i++ {
		if stripped[i] == '-' || stripped[i] == '_' {
			continue
		}
		b.WriteByte(stripped[i])
	}
	return normFlag, b.String()
}

func isDangerousShellFlag(exe, flagPart string) bool {
	normFlag, compactFlag := canonicalizeShellFlag(flagPart)
	// Block dotted/prefixed npm/pnpm/yarn/bun config overrides (e.g. --config.script-shell=sh,
	// --config:script-shell=sh, --config_script_shell=sh, --npm-config-script-shell=sh).
	if strings.HasPrefix(compactFlag, "config.") ||
		strings.HasPrefix(compactFlag, "config:") ||
		strings.HasPrefix(compactFlag, "config[") ||
		strings.HasPrefix(normFlag, "-config_") ||
		strings.HasPrefix(compactFlag, "npmconfig") {
		return true
	}
	switch compactFlag {
	case "exec", "toolexec", "vettool", "eval", "scriptshell", "onloadscript", "initmodule",
		"nodeoptions", "overlay", "require", "import", "loader", "experimentalloader",
		"preload", "envfile", "setupfiles", "setupfilesafterenv", "globalsetup", "globalteardown",
		"pnpmfile", "globalpnpmfile", "extrabinpaths", "resolver", "testenvironment", "testrunner",
		"reporters", "environment", "reporter", "runner", "transform", "testsequencer", "snapshotresolver",
		"outputfile", "resultsprocessor", "testresultsprocessor", "requiremodule",
		"userconfig", "globalconfig", "config", "configenv", "registry", "cafile",
		"prefix", "storedir", "cache", "dir", "cwd", "directory",
		"file", "makefile", "environmentoverrides", "includedir",
		"overrideini", "confcutdir", "rootdir", "basetemp", "junitxml", "logfile",
		"pyargs", "doctestmodules", "importmode",
		"manifestpath", "targetdir",
		"execpath", "gitdir", "worktree", "extdiff", "textconv", "output", "uploadpack", "receivepack",
		"ldflags", "gcflags", "asmflags", "gccgoflags", "pkgdir",
		"modfile", "workfile", "buildmode", "compiler",
		"shell", "before", "oldfile", "whatif", "ignorescripts", "noignorescripts":
		return true
	}
	switch exe {
	case "go":
		switch strings.TrimPrefix(compactFlag, "test.") {
		case "o", "c", "cpuprofile", "coverprofile", "memprofile", "blockprofile", "mutexprofile", "trace", "outputdir":
			return true
		}
		if flagPart == "-C" || strings.HasPrefix(flagPart, "-C") {
			return true
		}
	case "make":
		if strings.HasPrefix(flagPart, "-") && !strings.HasPrefix(flagPart, "--") {
			// Block -f, -e, -E, -C, -I, -o, -W both standalone and clustered/attached (-fMakefile, -ef).
			if strings.ContainsAny(flagPart[1:], "feECIoW") {
				return true
			}
		}
	case "pytest":
		if !strings.HasPrefix(flagPart, "--") && strings.ContainsAny(flagPart[1:], "ocp") {
			return true
		}
	case "npm", "pnpm", "yarn", "bun":
		if flagPart == "-C" || flagPart == "-c" || flagPart == "-f" || flagPart == "-e" || flagPart == "-r" ||
			strings.HasPrefix(flagPart, "-C") || strings.HasPrefix(flagPart, "-r") {
			return true
		}
	case "git":
		if flagPart == "-c" || flagPart == "-C" || flagPart == "-o" ||
			strings.HasPrefix(flagPart, "-c") || strings.HasPrefix(flagPart, "-C") {
			return true
		}
	case "cargo":
		if flagPart == "-Z" || flagPart == "-C" ||
			strings.HasPrefix(flagPart, "-Z") || strings.HasPrefix(flagPart, "-C") {
			return true
		}
	}
	return false
}

func classifyServerFileEditAction(action Action, evidence Evidence, workspace string) (category, riskTier, boundary string) {
	paths := extractFileEditPaths(action, evidence)
	if len(paths) == 0 {
		return "file_edit.unknown", "high", ""
	}
	for _, p := range paths {
		if isSensitiveOrEscapingFilePath(p, workspace) {
			return "file_edit.sensitive_path", "irreversible", "security_policy_mutation"
		}
	}
	return "file_edit.workspace", "low", ""
}

func extractFileEditPaths(action Action, evidence Evidence) []string {
	var paths []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p != "" && p != "/dev/null" {
			paths = append(paths, p)
		}
	}
	for _, line := range strings.Split(evidence.Patch, "\n") {
		trimmed := strings.TrimSpace(line)
		for _, prefix := range []string{"*** Update File: ", "*** Add File: ", "*** Delete File: ", "*** Move to: "} {
			if rest, ok := strings.CutPrefix(trimmed, prefix); ok {
				add(rest)
			}
		}
		for _, prefix := range []string{"+++ ", "--- "} {
			if rest, ok := strings.CutPrefix(trimmed, prefix); ok {
				rest = strings.TrimSpace(rest)
				if cut, ok := strings.CutPrefix(rest, "a/"); ok {
					rest = cut
				} else if cut, ok := strings.CutPrefix(rest, "b/"); ok {
					rest = cut
				}
				add(rest)
			}
		}
		if rest, ok := strings.CutPrefix(trimmed, "diff --git "); ok {
			fields := strings.Fields(rest)
			for _, f := range fields {
				f = strings.TrimPrefix(strings.TrimPrefix(f, "a/"), "b/")
				add(f)
			}
		}
	}
	if rawInput := strings.TrimSpace(action.Input); rawInput != "" {
		var fields map[string]any
		if json.Unmarshal([]byte(rawInput), &fields) == nil {
			for _, key := range []string{
				"file_path", "notebook_path", "path", "target_file", "file",
				"filename", "filepath", "destination", "dest", "new_path", "old_path", "target",
			} {
				if val, ok := fields[key].(string); ok {
					add(val)
				}
			}
			for _, key := range []string{"files", "paths"} {
				if list, ok := fields[key].([]any); ok {
					for _, item := range list {
						if s, ok := item.(string); ok {
							add(s)
						}
					}
				}
			}
		} else {
			add(rawInput)
		}
	}
	if cmd := strings.TrimSpace(action.Command); cmd != "" {
		add(cmd)
	}
	return paths
}

func isSensitiveOrEscapingFilePath(rawPath, workspace string) bool {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return true
	}
	norm := strings.ReplaceAll(trimmed, `\`, "/")
	if strings.HasPrefix(norm, "~") {
		return true
	}
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return true
		}
	}
	checkPath := norm
	if strings.HasPrefix(norm, "/") || isWindowsDrivePath(trimmed) {
		if strings.TrimSpace(workspace) == "" {
			return true
		}
		rel, inside := relativeDisplayPath(workspace, trimmed)
		if !inside {
			return true
		}
		checkPath = rel
	} else if len(norm) >= 2 && norm[1] == ':' {
		// Reject drive-relative Windows paths such as C:foo.
		return true
	}
	checkPath = strings.ReplaceAll(strings.TrimSpace(checkPath), `\`, "/")
	rawSegs := strings.Split(strings.ToLower(checkPath), "/")
	segs := make([]string, 0, len(rawSegs))
	for _, seg := range rawSegs {
		seg = strings.TrimSpace(seg)
		if seg == "" || seg == "." {
			continue
		}
		// Apply Windows trailing-dot and space normalization to directory
		// components as well as filenames before matching compound paths.
		segTrim := strings.TrimRight(seg, ". ")
		segs = append(segs, segTrim)
		if seg == ".env" || strings.HasPrefix(seg, ".env.") || seg == ".envrc" ||
			segTrim == ".env" || strings.HasPrefix(segTrim, ".env.") || segTrim == ".envrc" {
			return true
		}
		for _, candidate := range [2]string{seg, segTrim} {
			switch candidate {
			case ".ssh", ".aws", ".gnupg", ".kube", ".git", "launchagents", "launchdaemons",
				".mcp.json", ".claude", ".codex", ".cursor", ".vscode", ".husky",
				".bashrc", ".bash_profile", ".bash_login", ".bash_logout", ".bash_aliases",
				".zshrc", ".zshenv", ".zprofile", ".zlogin", ".zlogout",
				".profile", ".cshrc", ".tcshrc", ".kshrc", "config.fish",
				".gitconfig", ".gitmodules", ".netrc", ".npmrc", ".pypirc", ".dockercfg",
				".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs",
				"authorized_keys", "known_hosts", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa",
				"credentials", "passwd", "shadow", "sudoers":
				return true
			}
		}
	}
	if len(segs) == 0 {
		return true
	}
	clean := strings.Join(segs, "/")
	lowerWrapped := "/" + clean + "/"
	if strings.Contains(lowerWrapped, "/.git/hooks/") ||
		strings.Contains(lowerWrapped, "/.git/config/") ||
		strings.Contains(lowerWrapped, "/.docker/config.json/") ||
		strings.Contains(lowerWrapped, "/.github/workflows/") ||
		strings.Contains(lowerWrapped, "/.ssh/config/") {
		return true
	}
	return false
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
		strings.Contains(lowerText, ".bashrc") || strings.Contains(lowerText, ".bash_profile") ||
		strings.Contains(lowerText, ".zshrc") || strings.Contains(lowerText, ".zprofile") ||
		strings.Contains(lowerText, ".zshenv") || strings.Contains(lowerText, "/.profile") || strings.Contains(lowerText, "~/.profile") ||
		strings.Contains(lowerText, ".git/hooks") || strings.Contains(lowerText, ".git/config") ||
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
	category, riskTier, boundary := classifyServerActionAutonomy(input.Action, input.Evidence, input.Environment.Workspace, input.AutoReview)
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
