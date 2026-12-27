package native

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/finalpath"
)

const maxCapturedTranscriptEntries = 80

// acpPermissionOption is one selectable decision offered by an ACP child
// runtime in session/request_permission.
type acpPermissionOption struct {
	OptionID string `json:"optionId"`
	Kind     string `json:"kind"`
}

// acpTranscriptBuffer captures chronological assistant and tool events for an
// ACP turn so permission reviews include recent runtime context without user
// turns. Callers must hold their turn mutex while mutating or snapshotting it.
type acpTranscriptBuffer struct {
	assistant strings.Builder
	entries   []permission.TranscriptEntry
}

func (b *acpTranscriptBuffer) appendAssistantChunk(text string) {
	if text == "" {
		return
	}
	b.assistant.WriteString(text)
}

func (b *acpTranscriptBuffer) flushAssistant() {
	if b.assistant.Len() == 0 {
		return
	}
	text := strings.TrimSpace(b.assistant.String())
	b.assistant.Reset()
	if text == "" {
		return
	}
	b.appendEntry(permission.TranscriptEntry{Kind: "assistant", Text: text})
}

func (b *acpTranscriptBuffer) appendToolCall(tool string, rawInput json.RawMessage) {
	b.flushAssistant()
	text := strings.TrimSpace(string(rawInput))
	if text == "" || text == "null" {
		text = "{}"
	}
	b.appendEntry(permission.TranscriptEntry{Kind: "tool_call", Tool: tool, Text: text})
}

func (b *acpTranscriptBuffer) appendToolResult(tool, output string) {
	b.flushAssistant()
	b.appendEntry(permission.TranscriptEntry{Kind: "tool_result", Tool: tool, Text: strings.TrimSpace(output)})
}

func (b *acpTranscriptBuffer) appendEntry(entry permission.TranscriptEntry) {
	b.entries = append(b.entries, entry)
	if len(b.entries) > maxCapturedTranscriptEntries {
		b.entries = append([]permission.TranscriptEntry(nil), b.entries[len(b.entries)-maxCapturedTranscriptEntries:]...)
	}
}

func (b *acpTranscriptBuffer) snapshot() []permission.TranscriptEntry {
	out := make([]permission.TranscriptEntry, 0, len(b.entries)+1)
	out = append(out, b.entries...)
	if text := strings.TrimSpace(b.assistant.String()); text != "" {
		out = append(out, permission.TranscriptEntry{Kind: "assistant", Text: text})
	}
	if len(out) == 0 {
		return nil
	}
	return permission.Trim(out)
}

// selectACPPermissionOption picks the ACP permission option matching allow.
// Approved calls only ever select allow_once (never allow_always or an
// arbitrary first option) so a child runtime cannot persist broad session
// grants that skip future permission reviews. Denied calls select reject_once,
// then reject_always, or return false so the caller cancels the request.
func selectACPPermissionOption(options []acpPermissionOption, allow bool) (string, bool) {
	if allow {
		for _, opt := range options {
			if opt.Kind == "allow_once" && opt.OptionID != "" {
				return opt.OptionID, true
			}
		}
		return "", false
	}
	for _, wanted := range []string{"reject_once", "reject_always"} {
		for _, opt := range options {
			if opt.Kind == wanted && opt.OptionID != "" {
				return opt.OptionID, true
			}
		}
	}
	return "", false
}

// acpPermissionOutcome formats the JSON-RPC result for session/request_permission.
func acpPermissionOutcome(options []acpPermissionOption, allow bool) map[string]any {
	if optionID, ok := selectACPPermissionOption(options, allow); ok {
		return map[string]any{
			"outcome": map[string]any{
				"outcome":  "selected",
				"optionId": optionID,
			},
		}
	}
	return map[string]any{
		"outcome": map[string]any{
			"outcome": "cancelled",
		},
	}
}

var shellToolNames = map[string]bool{
	"run_command":       true,
	"bash":              true,
	"shell":             true,
	"powershell":        true,
	"pwsh":              true,
	"exec":              true,
	"execute":           true,
	"execute_command":   true,
	"run_shell_command": true,
	"terminal":          true,
	"shell_exec":        true,
	"command":           true,
}

var fileMutationToolNames = map[string]bool{
	"write":                      true,
	"edit":                       true,
	"multiedit":                  true,
	"notebookedit":               true,
	"write_file":                 true,
	"edit_file":                  true,
	"write_to_file":              true,
	"create_file":                true,
	"delete_file":                true,
	"replace_file_content":       true,
	"multi_replace_file_content": true,
	"str_replace_editor":         true,
	"apply_patch":                true,
	"patch":                      true,
}

func isShellToolName(toolName string) bool {
	return shellToolNames[strings.ToLower(strings.TrimSpace(toolName))]
}

func isPowerShellToolName(toolName string) bool {
	lower := strings.ToLower(strings.TrimSpace(toolName))
	return lower == "powershell" || lower == "pwsh"
}

func isFileMutationTool(call acpUpdate, toolName string) bool {
	switch strings.ToLower(strings.TrimSpace(call.Kind)) {
	case "edit", "delete", "move", "write":
		return true
	}
	return fileMutationToolNames[strings.ToLower(strings.TrimSpace(toolName))]
}

func isACPCommandCall(call acpUpdate, toolName string, input map[string]any) bool {
	if strings.EqualFold(strings.TrimSpace(call.Kind), "execute") || isShellToolName(toolName) {
		return true
	}
	lowerName := strings.ToLower(strings.TrimSpace(toolName))
	if strings.HasPrefix(lowerName, "mcp__") || lowerName == "apply_patch" {
		return false
	}
	if _, ok := stringField(input, "CommandLine"); ok {
		return true
	}
	kind := strings.ToLower(strings.TrimSpace(call.Kind))
	if kind == "" || kind == "other" {
		if _, ok := stringField(input, "command"); ok {
			return true
		}
		if _, ok := stringField(input, "cmd"); ok {
			return true
		}
	}
	return false
}

func stringField(m map[string]any, key string) (string, bool) {
	if m == nil {
		return "", false
	}
	raw, exists := m[key]
	if !exists {
		return "", false
	}
	s, ok := raw.(string)
	if !ok || strings.TrimSpace(s) == "" {
		return "", false
	}
	return s, true
}

func normalizeToolInput(input map[string]any) map[string]any {
	cloned := make(map[string]any, len(input)+1)
	for k, v := range input {
		cloned[k] = v
	}
	if _, hasCmd := cloned["command"]; !hasCmd {
		if cmdLine, ok := cloned["CommandLine"].(string); ok {
			cloned["command"] = cmdLine
		} else if cmd, ok := cloned["cmd"].(string); ok {
			cloned["command"] = cmd
		}
	}
	return cloned
}

var toolCwdKeys = []string{"Cwd", "cwd", "workdir", "working_directory", "workingDirectory"}

// extractToolCwd reads the working directory parameter from a command tool's
// input. It reports hasCwd=true when any working-directory key is present and
// valid=false when a key holds a non-string value or multiple keys disagree.
func extractToolCwd(input map[string]any) (cwd string, hasCwd bool, valid bool) {
	if len(input) == 0 {
		return "", false, true
	}
	valid = true
	for _, key := range toolCwdKeys {
		raw, exists := input[key]
		if !exists || raw == nil {
			continue
		}
		hasCwd = true
		val, ok := raw.(string)
		if !ok {
			return "", true, false
		}
		trimmed := strings.TrimSpace(val)
		if trimmed == "" {
			continue
		}
		if cwd != "" && cwd != trimmed {
			return "", true, false
		}
		cwd = trimmed
	}
	if !hasCwd || cwd == "" {
		return "", false, true
	}
	return cwd, true, valid
}

func canonicalWorkspaceRoot(workspace string) (string, bool) {
	if workspace == "" || !filepath.IsAbs(workspace) {
		return "", false
	}
	if resolved, err := finalpath.Resolve(workspace); err == nil && resolved != "" {
		return filepath.Clean(resolved), true
	}
	return filepath.Clean(workspace), true
}

func pathWithinRoot(root, candidate string) (string, bool) {
	rel, err := filepath.Rel(root, candidate)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return rel, true
}

func isRootedNonAbsPath(raw string) bool {
	return (strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, `\`)) && !filepath.IsAbs(raw)
}

func hasShellExpansionPrefix(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return strings.HasPrefix(trimmed, "~") || strings.HasPrefix(trimmed, "@")
}

// resolveWorkspaceDir resolves rawDir against workspace and verifies that it
// stays inside the canonical workspace without traversing symlinks out of the
// workspace or entering protected dotfiles/directories.
func resolveWorkspaceDir(rawDir, workspace string) (resolved string, withinWorkspace bool, protected bool) {
	rawDir = strings.TrimSpace(rawDir)
	if rawDir == "" || strings.ContainsRune(rawDir, '\x00') || hasShellExpansionPrefix(rawDir) || isRootedNonAbsPath(rawDir) {
		return "", false, false
	}
	cleanWorkspace := filepath.Clean(workspace)
	canonicalRoot, ok := canonicalWorkspaceRoot(workspace)
	if !ok {
		return "", false, false
	}
	rel, ok := workspaceRelativePath(rawDir, cleanWorkspace, canonicalRoot)
	if !ok {
		return "", false, false
	}
	if rel == "." {
		return canonicalRoot, true, false
	}
	if permission.IsProtectedWorkspacePath(rel) {
		protected = true
	}
	current := canonicalRoot
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			return "", false, false
		}
		if permission.IsProtectedWorkspaceSegment(part) {
			protected = true
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return "", false, protected
		}
		if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			target, err := finalpath.Resolve(current)
			if err != nil {
				return "", false, protected
			}
			targetRel, inside := pathWithinRoot(canonicalRoot, filepath.Clean(target))
			if !inside {
				return "", false, protected
			}
			if permission.IsProtectedWorkspacePath(targetRel) {
				protected = true
			}
			for _, seg := range strings.Split(targetRel, string(filepath.Separator)) {
				if seg != "" && seg != "." && permission.IsProtectedWorkspaceSegment(seg) {
					protected = true
				}
			}
			current = filepath.Clean(target)
		}
	}
	if finalResolved, err := finalpath.Resolve(current); err == nil {
		finalClean := filepath.Clean(finalResolved)
		targetRel, inside := pathWithinRoot(canonicalRoot, finalClean)
		if !inside {
			return "", false, protected
		}
		if permission.IsProtectedWorkspacePath(targetRel) {
			protected = true
		}
		for _, seg := range strings.Split(targetRel, string(filepath.Separator)) {
			if seg != "" && seg != "." && permission.IsProtectedWorkspaceSegment(seg) {
				protected = true
			}
		}
		return finalClean, true, protected
	}
	return current, true, protected
}

func workspaceRelativePath(rawPath, cleanWorkspace, canonicalRoot string) (string, bool) {
	if !filepath.IsAbs(rawPath) {
		joined := filepath.Clean(filepath.Join(canonicalRoot, rawPath))
		return pathWithinRoot(canonicalRoot, joined)
	}
	cleanTarget := filepath.Clean(rawPath)
	if rel, ok := pathWithinRoot(canonicalRoot, cleanTarget); ok {
		return rel, true
	}
	if cleanWorkspace != canonicalRoot {
		if rel, ok := pathWithinRoot(cleanWorkspace, cleanTarget); ok {
			return rel, true
		}
	}
	return "", false
}

var fileToolPathKeys = []string{"path", "file_path", "filePath", "target_file", "TargetFile", "AbsolutePath"}

// extractFileToolPaths returns every file path field provided on a file
// mutation call. valid is false when any known path key is non-string or empty.
func extractFileToolPaths(input map[string]any) (paths []string, valid bool) {
	if len(input) == 0 {
		return nil, false
	}
	foundAny := false
	for _, key := range fileToolPathKeys {
		raw, exists := input[key]
		if !exists || raw == nil {
			continue
		}
		foundAny = true
		val, ok := raw.(string)
		if !ok {
			return nil, false
		}
		trimmed := strings.TrimSpace(val)
		if trimmed == "" {
			return nil, false
		}
		paths = append(paths, trimmed)
	}
	return paths, foundAny
}

// piWorkspaceFileMutationAllowed reports whether a Pi native write or edit
// call modifies only an ordinary file inside workspace (or through the
// verified shared Task link). Out-of-workspace targets, tilde/expansion paths,
// symlinks outside the verified task link, protected entries (.git, .ssh,
// shell rc files, etc.), and missing/invalid path inputs return false so they
// go through full permission review.
func piWorkspaceFileMutationAllowed(input map[string]any, workspace string, taskLinks ...permission.CodexTaskLink) bool {
	paths, valid := extractFileToolPaths(input)
	if !valid || len(paths) == 0 {
		return false
	}
	for _, rawPath := range paths {
		if !ordinaryWorkspaceMutationPath(rawPath, workspace, taskLinks) {
			return false
		}
	}
	return true
}

func ordinaryWorkspaceMutationPath(rawPath, workspace string, taskLinks []permission.CodexTaskLink) bool {
	if rawPath == "" || strings.ContainsRune(rawPath, '\x00') || hasShellExpansionPrefix(rawPath) || isRootedNonAbsPath(rawPath) {
		return false
	}
	cleanWorkspace := filepath.Clean(workspace)
	canonicalRoot, ok := canonicalWorkspaceRoot(workspace)
	if !ok {
		return false
	}
	rel, ok := workspaceRelativePath(rawPath, cleanWorkspace, canonicalRoot)
	if !ok || rel == "." {
		return false
	}
	if permission.IsProtectedWorkspacePath(rel) {
		return false
	}
	current := canonicalRoot
	activeRoot := canonicalRoot
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		if part == "" || part == "." {
			continue
		}
		if part == ".." || permission.IsProtectedWorkspaceSegment(part) {
			return false
		}
		current = filepath.Join(current, part)
		info, err := os.Lstat(current)
		if os.IsNotExist(err) {
			// New intermediate directories or files stay inside the verified
			// parent directory; continue scanning remaining segments for
			// protected names.
			continue
		}
		if err != nil {
			return false
		}
		if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
			linkRoot, matched := matchSharedTaskLink(cleanWorkspace, canonicalRoot, current, taskLinks)
			if !matched {
				return false
			}
			current = linkRoot
			activeRoot = linkRoot
		}
	}
	_, inside := pathWithinRoot(activeRoot, filepath.Clean(current))
	return inside
}

func matchSharedTaskLink(cleanWorkspace, canonicalRoot, current string, taskLinks []permission.CodexTaskLink) (string, bool) {
	for _, link := range taskLinks {
		if link.Path == "" || link.Target == "" {
			continue
		}
		expectedCanon := filepath.Clean(filepath.Join(canonicalRoot, link.Path))
		expectedRaw := filepath.Clean(filepath.Join(cleanWorkspace, link.Path))
		if current != expectedCanon && current != expectedRaw {
			continue
		}
		target, err := os.Readlink(current)
		if err != nil {
			return "", false
		}
		wantTarget := filepath.Clean(link.Target)
		if filepath.Clean(target) != wantTarget {
			return "", false
		}
		if resolved, err := finalpath.Resolve(wantTarget); err == nil && resolved != "" {
			return filepath.Clean(resolved), true
		}
		return wantTarget, true
	}
	return "", false
}

// preparedToolReview holds a normalized permission.Request together with any
// deterministic local denial that must stop execution before contacting the
// reviewer.
type preparedToolReview struct {
	request   permission.Request
	localDeny bool
	denyMsg   string
}

func nonLocalAllowlistShellTool(toolName string) string {
	trimmed := strings.TrimSpace(toolName)
	switch trimmed {
	case "", "Bash":
		return "run_command"
	case "PowerShell":
		return "powershell"
	default:
		return trimmed
	}
}

func commandScriptEvidence(command, effectiveCwd, canonicalWorkspace string, cwdInside bool) *permission.Evidence {
	if !cwdInside {
		if permission.ScriptEvidence(command, canonicalWorkspace) != nil {
			return &permission.Evidence{
				Missing: []string{"script referenced by command in external working directory was not read"},
			}
		}
		return nil
	}
	if effectiveCwd == "" {
		return permission.ScriptEvidence(command, canonicalWorkspace)
	}
	ev := permission.ScriptEvidence(command, effectiveCwd)
	if ev != nil && ev.Script != nil {
		return ev
	}
	if canonicalWorkspace != "" && effectiveCwd != canonicalWorkspace {
		if fallback := permission.ScriptEvidence(command, canonicalWorkspace); fallback != nil {
			return fallback
		}
	}
	return ev
}

func appendMissingEvidence(ev *permission.Evidence, notes ...string) *permission.Evidence {
	var clean []string
	for _, note := range notes {
		if trimmed := strings.TrimSpace(note); trimmed != "" {
			clean = append(clean, trimmed)
		}
	}
	if len(clean) == 0 {
		return ev
	}
	if ev == nil {
		return &permission.Evidence{Missing: clean}
	}
	combined := *ev
	combined.Missing = append(slices.Clone(ev.Missing), clean...)
	return &combined
}

func attachShellDelegations(ev *permission.Evidence, delegations []permission.Delegation, herdrUnread, hcUnread bool) *permission.Evidence {
	if len(delegations) == 0 && !herdrUnread && !hcUnread {
		return ev
	}
	var combined permission.Evidence
	if ev != nil {
		combined = *ev
		combined.Missing = slices.Clone(ev.Missing)
	}
	combined.Delegations = delegations
	if herdrUnread {
		combined.Missing = append(combined.Missing, permission.HerdrUnreadMissing)
	}
	if hcUnread {
		combined.Missing = append(combined.Missing, permission.HerdrCoreUnreadMissing)
	}
	return &combined
}

// prepareToolReview builds a normalized permission.Request for a native tool
// call while strictly enforcing working-directory confinement for shell
// commands and attaching script, run_script, file-path, and transcript
// evidence.
func prepareToolReview(
	runtimeName string,
	call acpUpdate,
	toolName string,
	isCommand bool,
	rawInput map[string]any,
	workspace string,
	reviewer *permission.Reviewer,
	transcript []permission.TranscriptEntry,
) preparedToolReview {
	input := normalizeToolInput(rawInput)
	var locationPaths []string
	for _, loc := range call.Locations {
		if trimmed := strings.TrimSpace(loc.Path); trimmed != "" {
			locationPaths = append(locationPaths, trimmed)
		}
	}
	if len(locationPaths) > 0 {
		if _, hasLocations := input["locations"]; !hasLocations {
			input["locations"] = locationPaths
		}
	}
	if len(rawInput) == 0 {
		if trimmedRaw := strings.TrimSpace(string(call.RawInput)); trimmedRaw != "" {
			var decodedRaw any
			if json.Unmarshal(call.RawInput, &decodedRaw) != nil {
				input["raw_input"] = trimmedRaw
			} else if decodedRaw != nil {
				if obj, isObj := decodedRaw.(map[string]any); !isObj || len(obj) > 0 {
					input["raw_input"] = decodedRaw
				}
			}
		}
	}
	// Always strip any caller-supplied acp_kind (including case variants) so
	// untrusted rawInput can never inject or shadow the authoritative ACP kind,
	// even when call.Kind is empty.
	for key := range input {
		if strings.EqualFold(key, "acp_kind") {
			delete(input, key)
		}
	}
	if acpKind := strings.ToLower(strings.TrimSpace(call.Kind)); acpKind != "" {
		input["acp_kind"] = acpKind
	}
	encoded, _ := json.Marshal(input)
	trimmedTranscript := permission.Trim(transcript)

	if !isCommand {
		surface := permission.Surface(toolName, "")
		if surface == "other" && isFileMutationTool(call, toolName) {
			surface = "file_edit"
		}
		evidence := permission.RunScriptEvidence(toolName, input)
		if surface == "file_edit" {
			hasPathKey := false
			for _, key := range fileToolPathKeys {
				if raw, exists := input[key]; exists && raw != nil {
					hasPathKey = true
					break
				}
			}
			paths, valid := extractFileToolPaths(input)
			allPaths := append(slices.Clone(paths), locationPaths...)
			if (hasPathKey && !valid) || len(allPaths) == 0 {
				evidence = appendMissingEvidence(evidence, "target file path is missing or invalid")
			}
			for _, p := range allPaths {
				if !ordinaryWorkspaceMutationPath(p, workspace, nil) {
					evidence = appendMissingEvidence(evidence, fmt.Sprintf("target path %q is outside the workspace or targets a protected location", p))
				}
			}
		}
		return preparedToolReview{
			request: permission.Request{
				Action: permission.Action{
					Runtime: runtimeName,
					Surface: surface,
					Tool:    toolName,
					Input:   string(encoded),
				},
				Transcript: trimmedTranscript,
				Evidence:   evidence,
			},
		}
	}

	command, _ := input["command"].(string)
	herdrDels, herdrUnread := permission.HerdrDelegations(command)
	hcDels, hcUnread := permission.HerdrCoreDelegations(command)
	delegations := slices.Concat(herdrDels, hcDels)
	if permission.SystemPrivacyUI(command) || slices.ContainsFunc(delegations, func(d permission.Delegation) bool {
		return permission.SystemPrivacyUI(d.Text)
	}) {
		return preparedToolReview{localDeny: true, denyMsg: permission.SystemPrivacyUIMessage}
	}

	canonicalRoot, hasWorkspace := canonicalWorkspaceRoot(workspace)
	rawCwd, hasCwd, cwdValid := extractToolCwd(input)

	effectiveCwd := canonicalRoot
	cwdInside := true
	cwdSameAsWorkspace := true
	cwdNote := ""

	if hasCwd {
		if !cwdValid {
			cwdInside = false
			cwdSameAsWorkspace = false
			cwdNote = "command working directory is invalid or ambiguous"
		} else if !hasWorkspace {
			cwdInside = false
			cwdSameAsWorkspace = false
			cwdNote = fmt.Sprintf("command working directory %q could not be verified against workspace", rawCwd)
		} else {
			resolvedCwd, within, protected := resolveWorkspaceDir(rawCwd, workspace)
			switch {
			case !within:
				cwdInside = false
				cwdSameAsWorkspace = false
				cwdNote = fmt.Sprintf("command working directory %q is outside the workspace", rawCwd)
			case protected:
				cwdInside = false
				cwdSameAsWorkspace = false
				cwdNote = fmt.Sprintf("command working directory %q targets a protected workspace directory", rawCwd)
			default:
				effectiveCwd = resolvedCwd
				cwdInside = true
				cwdSameAsWorkspace = (resolvedCwd == canonicalRoot)
			}
		}
	}

	if !cwdInside {
		if reviewer != nil && reviewer.PolicyMode() == permission.PolicyModeReadOnlySweep {
			return preparedToolReview{
				localDeny: true,
				denyMsg:   permission.ReadOnlySweepBlockedPrefix + cwdNote,
			}
		}
		// Keep a non-Bash/PowerShell tool name so permission.Reviewer.Review
		// never evaluates the workspace-scoped local shell allowlist against
		// an external or unverified Cwd.
		reviewTool := nonLocalAllowlistShellTool(toolName)
		evidence := commandScriptEvidence(command, "", canonicalRoot, false)
		evidence = appendMissingEvidence(evidence, cwdNote)
		evidence = attachShellDelegations(evidence, delegations, herdrUnread, hcUnread)
		return preparedToolReview{
			request: permission.Request{
				Action: permission.Action{
					Runtime: runtimeName,
					Surface: "shell",
					Tool:    reviewTool,
					Command: command,
					Input:   string(encoded),
				},
				Transcript: trimmedTranscript,
				Evidence:   evidence,
			},
		}
	}

	standardTool := "Bash"
	if isPowerShellToolName(toolName) {
		standardTool = "PowerShell"
	}

	if !cwdSameAsWorkspace {
		var teamhubCommands []permission.TeamHubCommand
		if reviewer != nil {
			teamhubCommands = reviewer.TeamHubCommands
		}
		var shellDecision permission.ShellDecision
		var confirm string
		if standardTool == "PowerShell" {
			shellDecision, confirm = permission.ShellPowerShell(command, effectiveCwd, canonicalRoot, teamhubCommands)
		} else {
			shellDecision, confirm = permission.Shell(command, effectiveCwd, canonicalRoot, teamhubCommands)
		}
		switch shellDecision {
		case permission.ShellRunAlone:
			return preparedToolReview{localDeny: true, denyMsg: permission.RunAloneMessage(confirm)}
		case permission.ShellReview:
			// Force remote review instead of letting Reviewer.Review re-run
			// Shell() with cwd=Workspace, which could misclassify relative
			// paths inside effectiveCwd (such as nested symlinks).
			reviewTool := nonLocalAllowlistShellTool(toolName)
			evidence := commandScriptEvidence(command, effectiveCwd, canonicalRoot, true)
			evidence = attachShellDelegations(evidence, delegations, herdrUnread, hcUnread)
			return preparedToolReview{
				request: permission.Request{
					Action: permission.Action{
						Runtime: runtimeName,
						Surface: permission.Surface(standardTool, command),
						Tool:    reviewTool,
						Command: command,
						Input:   string(encoded),
					},
					Transcript: trimmedTranscript,
					Evidence:   evidence,
				},
			}
		}
	}

	evidence := commandScriptEvidence(command, effectiveCwd, canonicalRoot, true)
	return preparedToolReview{
		request: permission.Request{
			Action: permission.Action{
				Runtime: runtimeName,
				Surface: permission.Surface(standardTool, command),
				Tool:    standardTool,
				Command: command,
				Input:   string(encoded),
			},
			Transcript: trimmedTranscript,
			Evidence:   evidence,
		},
	}
}
