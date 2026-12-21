package permission

import (
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/finalpath"
)

// ShellDecision is the Daemon's own answer to a shell command.
type ShellDecision int

const (
	// ShellReview sends the command to the permission review.
	ShellReview ShellDecision = iota
	// ShellAllow runs it: each step only reads, is an allowed or confirmed
	// TeamHub command, or is a local step that stays in the workspace. A
	// confirmed command still asks the sponsor itself before its write.
	ShellAllow
	// ShellRunAlone refuses it: it mixes a confirmed TeamHub command with
	// steps that need review, so the sponsor's own confirmation card would
	// follow a review card for the same write. The Agent runs that command
	// on its own instead.
	ShellRunAlone
)

// Shell decides a shell command made of read-only commands, TeamHub CLI
// commands, and local steps, alone or chained by &&, ||, ;, | and newlines.
// It reads only a small shell subset: plain words, single quotes, double
// quotes without expansion, quoted heredocs, line continuations, and
// redirections to files. Anything else goes to the review, and so do writes to
// protected workspace paths or any local file/directory write that is not
// explicitly consumed by a subsequent TeamHub CLI step (or written directly by
// a pipeline fed by a TeamHub CLI step). cwd is the directory the command runs
// in, or empty when the Runtime does not report it; relative paths then go to
// the review too. The returned name is the confirmed TeamHub command for
// ShellRunAlone.
func Shell(command, cwd, workspace string, commands []TeamHubCommand) (ShellDecision, string) {
	steps, ok := parseShell(command)
	if !ok {
		return ShellReview, ""
	}
	paths := shellPaths{workspace: workspace, places: []string{cwd}}
	review, confirm := false, ""
	pipeFromTeamHub, pipeHeredocPending := false, false
	writtenFiles := map[string]bool{}
	createdDirs := map[string]struct{}{}
	var teamhubUsedPaths []string

	for _, step := range steps {
		if !step.pipeIn {
			pipeFromTeamHub = false
			if pipeHeredocPending {
				review = true
				pipeHeredocPending = false
			}
		}
		switch {
		case isBareShellTeamHub(step.words[0]):
			pipeHeredocPending = false
			allowed := teamhubCommand(step.words, commands)
			if allowed == nil {
				review = true
				pipeFromTeamHub = false
				continue
			}
			inputs, outputs, okPaths := paths.teamhubStepPaths(step, allowed)
			if !okPaths {
				review = true
				pipeFromTeamHub = false
				continue
			}
			if allowed.Confirm && confirm == "" {
				confirm = "teamhub " + strings.Join(allowed.Path, " ")
			}
			for _, ref := range inputs {
				if _, written := writtenFiles[ref]; written {
					writtenFiles[ref] = true
				}
				teamhubUsedPaths = append(teamhubUsedPaths, ref)
			}
			teamhubUsedPaths = append(teamhubUsedPaths, outputs...)
			pipeFromTeamHub = step.pipeOut
		case paths.cd(step):
			if pipeHeredocPending {
				review = true
				pipeHeredocPending = false
			}
			pipeFromTeamHub = false
		case readOnlyStep(step):
			if step.words[0] == "cd" {
				// It left the workspace or the known directory, so relative
				// paths after it are reviewed.
				paths.places = append(paths.places, "")
			}
			if !step.pipeOut {
				if pipeHeredocPending {
					review = true
					pipeHeredocPending = false
				}
				pipeFromTeamHub = false
			}
		default:
			dirs, files, okWrite := paths.write(step)
			if !okWrite {
				review = true
				pipeFromTeamHub = false
				pipeHeredocPending = false
				continue
			}
			if step.heredoc && len(dirs) == 0 && len(files) == 0 {
				if !step.pipeOut {
					review = true
				} else {
					pipeHeredocPending = true
				}
				pipeFromTeamHub = false
				continue
			}
			if step.pipeIn && pipeFromTeamHub && len(dirs) == 0 {
				// Direct output of a TeamHub pipeline saved to non-protected workspace file(s).
				teamhubUsedPaths = append(teamhubUsedPaths, files...)
				pipeFromTeamHub = step.pipeOut
				continue
			}
			for _, dir := range dirs {
				createdDirs[dir] = struct{}{}
			}
			for _, file := range files {
				writtenFiles[file] = false
			}
			pipeFromTeamHub = false
			if !step.pipeOut {
				pipeHeredocPending = false
			}
		}
	}
	if pipeHeredocPending {
		review = true
	}
	for _, consumed := range writtenFiles {
		if !consumed {
			review = true
			break
		}
	}
	if !review && len(createdDirs) > 0 {
		for dir := range createdDirs {
			used := false
			for _, target := range teamhubUsedPaths {
				if target == dir || strings.HasPrefix(target, dir+"/") {
					used = true
					break
				}
			}
			if !used {
				review = true
				break
			}
		}
	}
	switch {
	case review && confirm != "":
		return ShellRunAlone, confirm
	case review:
		return ShellReview, ""
	}
	return ShellAllow, ""
}

// isBareShellTeamHub reports whether word names the native TeamHub CLI in a
// POSIX or Git Bash command. Unlike ShellPowerShell, Shell does not reject
// cmd.exe metacharacters, so teamhub.cmd must always go to review.
func isBareShellTeamHub(word string) bool {
	return word == "teamhub" || strings.EqualFold(word, "teamhub.exe")
}

// IsTeamHubMessageWriteCommand reports whether a parsed shell command contains
// a native TeamHub message mutation. It is used only to scope a declined
// command marker, so unrelated shell denials cannot suppress native Run
// communication in the same turn.
func IsTeamHubMessageWriteCommand(command string) bool {
	steps, ok := parseShell(command)
	if !ok {
		return false
	}
	for _, step := range steps {
		if len(step.words) < 3 || !isBareShellTeamHub(step.words[0]) || !strings.EqualFold(step.words[1], "message") {
			continue
		}
		switch strings.ToLower(step.words[2]) {
		case "send", "direct", "ask-user", "pin", "unpin", "react", "unreact":
			return true
		}
	}
	return false
}

// tccutil resets privacy grants; an AppleScript aimed at System Settings can
// switch a grant on. The check matches program names and bundle ids, never
// prose, and reads the raw command because a heredoc or a nested shell hides
// the script from parseShell.
var (
	tccutilCommand       = regexp.MustCompile(`(^|[^A-Za-z0-9_.-])tccutil([^A-Za-z0-9_.-]|$)`)
	privacyCommandQuotes = strings.NewReplacer("\\\n", "", "\\", "", "'", "", "\"", "")
	privacySettings      = []string{"system settings", "system preferences", "com.apple.preference.security", "com.apple.systempreferences", "x-apple.systempreferences"}
)

// SystemPrivacyUI reports whether a shell command changes macOS privacy
// grants or drives the System Settings app, which only the user may do.
func SystemPrivacyUI(command string) bool {
	// macOS application and executable names are case-insensitive on the
	// default volume. Inspect joined literal fragments even in nested scripts.
	raw := strings.ToLower(command)
	command = privacyCommandQuotes.Replace(raw)
	if tccutilCommand.MatchString(raw) || tccutilCommand.MatchString(command) {
		return true
	}
	if !strings.Contains(command, "osascript") {
		return false
	}
	for _, target := range privacySettings {
		if strings.Contains(command, target) {
			return true
		}
	}
	return false
}

// SystemPrivacyUIMessage tells the Agent how to get a missing permission
// instead.
const SystemPrivacyUIMessage = "SYSTEM_PRIVACY_UI_PROTECTED: this command did not run. Only the user changes macOS privacy permissions. Run `teamhub computer permissions request` to post a permission card for them, then end your turn; the card wakes you once they grant it."

// RunAloneMessage tells the Agent why a mixed command did not run.
func RunAloneMessage(confirm string) string {
	return "This command did not run: it combines `" + confirm + "`, which asks the sponsor to confirm its write, with steps that need a permission review. Run `" + confirm + "` as its own command, and the other steps as separate commands."
}

// teamhubCommand returns the longest allowed command path the words start
// with, or nil. Before any command prefix is allowed, any `--precheck` token
// (either `--precheck` or `--precheck=...`, in any position) and any external
// `--results-to` target (anything other than `room`, `thread`, or `none`, in
// any position) globally return nil so the invocation falls through to the
// permission reviewer; conditional judge_flags on the matched command are also
// enforced.
func teamhubCommand(words []string, commands []TeamHubCommand) *TeamHubCommand {
	if len(words) > 1 && teamhubArgsHavePrecheckFlag(words[1:]) {
		return nil
	}
	if len(words) > 1 && teamhubArgsHaveExternalResultsToFlag(words[1:]) {
		return nil
	}
	if len(words) > 1 && isMutatingTeamHubHerdrCorePath(words[1:]) {
		return nil
	}
	var match *TeamHubCommand
	for index, command := range commands {
		if len(words) > len(command.Path) && slices.Equal(words[1:1+len(command.Path)], command.Path) &&
			(match == nil || len(command.Path) > len(match.Path)) {
			match = &commands[index]
		}
	}
	if match == nil {
		return nil
	}
	if isMutatingTeamHubHerdrCorePath(match.Path) {
		return nil
	}
	if teamhubArgsHaveJudgedFlag(words[1+len(match.Path):], effectiveTeamHubJudgeFlags(match.Path, match.JudgeFlags)) {
		return nil
	}
	return match
}

func teamhubArgsHavePrecheckFlag(args []string) bool {
	for _, arg := range args {
		lower := strings.ToLower(arg)
		if lower == "--precheck" || strings.HasPrefix(lower, "--precheck=") {
			return true
		}
	}
	return false
}

func isLocalResultsToValue(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "room", "thread", "none":
		return true
	default:
		return false
	}
}

// teamhubArgsHaveExternalResultsToFlag reports whether args contain any
// `--results-to` flag whose target is outside local delivery modes (`room`,
// `thread`, `none`), or any direct `--results-to-target` flag. Missing, empty,
// malformed, or duplicate flags fail closed so every cross-channel delivery
// mutation is escalated to the permission judge.
func teamhubArgsHaveExternalResultsToFlag(args []string) bool {
	for i := 0; i < len(args); i++ {
		trimmed := strings.TrimSpace(args[i])
		lower := strings.ToLower(trimmed)
		if lower == "--results-to" {
			if i+1 >= len(args) || !isLocalResultsToValue(args[i+1]) {
				return true
			}
			continue
		}
		if strings.HasPrefix(lower, "--results-to=") {
			val := trimmed[len("--results-to="):]
			if !isLocalResultsToValue(val) {
				return true
			}
			continue
		}
		if lower == "--results-to-target" || strings.HasPrefix(lower, "--results-to-target=") {
			return true
		}
	}
	return false
}

func teamhubArgsHaveJudgedFlag(args, judgeFlags []string) bool {
	if len(judgeFlags) == 0 || len(args) == 0 {
		return false
	}
	for _, arg := range args {
		lower := strings.ToLower(arg)
		for _, flag := range judgeFlags {
			if isTeamHubOutputPathFlag(flag) {
				// Output path flags (-o/--output) exclude the command from
				// runtime prefix allow rules (Claude/Codex) and are validated
				// per target path by shellPaths.teamhubStepPaths so ordinary
				// in-workspace writes stay allowed while protected or external
				// targets escalate to ShellReview.
				continue
			}
			if lower == flag || strings.HasPrefix(lower, flag+"=") {
				return true
			}
		}
	}
	return false
}

type shellStep struct {
	words     []string
	redirects []shellRedirect
	// heredoc is set when stdin is a quoted heredoc, whose body is literal.
	heredoc bool
	pipeIn  bool
	pipeOut bool
}

type shellRedirect struct {
	op, target string
}

// shellWordByte is a byte that is literal in an unquoted shell word. Bytes
// of multi-byte UTF-8 characters are literal too.
func shellWordByte(c byte) bool {
	return c >= 0x80 || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("_./:@,+=%-", c) >= 0
}

var heredocDelimiter = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

type heredocMark struct {
	delimiter string
	stripTabs bool
}

// parseShell splits a command into its simple commands, or reports false
// for anything outside the subset Shell reads.
func parseShell(command string) ([]shellStep, bool) {
	var steps []shellStep
	var current shellStep
	var pending []heredocMark
	// joined is set after an operator that needs a following command.
	joined := false
	end := func(pipe bool) bool {
		if len(current.words) == 0 {
			return false
		}
		current.pipeOut = pipe
		steps = append(steps, current)
		current = shellStep{pipeIn: pipe}
		joined = true
		return true
	}
	for i := 0; i < len(command); {
		c := command[i]
		next := byte(0)
		if i+1 < len(command) {
			next = command[i+1]
		}
		switch {
		case c == ' ' || c == '\t':
			i++
		case c == '\\' && next == '\n':
			i += 2
		case c == '\n':
			if len(current.words) > 0 {
				end(false)
				joined = false
			} else if len(current.redirects) > 0 {
				return nil, false
			}
			i++
			for _, mark := range pending {
				var ok bool
				if i, ok = skipHeredoc(command, i, mark); !ok {
					return nil, false
				}
			}
			pending = nil
		case c == ';':
			if !end(false) {
				return nil, false
			}
			i++
		case c == '&' && next == '&', c == '|' && next == '|':
			if !end(false) {
				return nil, false
			}
			i += 2
		case c == '|' && next != '&':
			if !end(true) {
				return nil, false
			}
			i++
		case c == '>' || c == '<' || c == '&' && next == '>' || c == '2' && (next == '>' || next == '<'):
			redirect, mark, after, ok := parseRedirect(command, i)
			if !ok || mark != nil && current.heredoc {
				return nil, false
			}
			if mark != nil {
				current.heredoc = true
				pending = append(pending, *mark)
			} else {
				current.redirects = append(current.redirects, redirect)
			}
			i = after
		default:
			word, after, ok := parseWord(command, i)
			if !ok {
				return nil, false
			}
			current.words = append(current.words, word)
			joined = false
			i = after
		}
	}
	if len(pending) > 0 {
		return nil, false
	}
	if len(current.words) > 0 {
		end(false)
		joined = false
	}
	if joined || len(current.redirects) > 0 || len(steps) == 0 {
		return nil, false
	}
	return steps, true
}

// parseWord reads one word of plain bytes, single-quoted text, and
// double-quoted text without expansion or escapes.
func parseWord(command string, i int) (string, int, bool) {
	var word strings.Builder
	start := i
	for i < len(command) {
		switch c := command[i]; {
		case c == '\'':
			closing := strings.IndexByte(command[i+1:], '\'')
			if closing < 0 {
				return "", 0, false
			}
			word.WriteString(command[i+1 : i+1+closing])
			i += closing + 2
		case c == '"':
			closing := strings.IndexByte(command[i+1:], '"')
			if closing < 0 || strings.ContainsAny(command[i+1:i+1+closing], "$`\\!") {
				return "", 0, false
			}
			word.WriteString(command[i+1 : i+1+closing])
			i += closing + 2
		case shellWordByte(c):
			word.WriteByte(c)
			i++
		case c == ' ' || c == '\t' || c == '\n' || strings.IndexByte(";&|<>", c) >= 0:
			return word.String(), i, i > start
		default:
			return "", 0, false
		}
	}
	return word.String(), i, i > start
}

// parseRedirect reads one redirection: output to a file, input from a file,
// stderr to stdout, or a quoted heredoc.
func parseRedirect(command string, i int) (shellRedirect, *heredocMark, int, bool) {
	for _, op := range []string{"2>&1", "<<-", "<<", "2>>", "2>", ">>", "&>", ">", "<"} {
		if !strings.HasPrefix(command[i:], op) {
			continue
		}
		i += len(op)
		if op == "2>&1" {
			return shellRedirect{op: op}, nil, i, true
		}
		for i < len(command) && (command[i] == ' ' || command[i] == '\t') {
			i++
		}
		if op == "<<" || op == "<<-" {
			if i >= len(command) || command[i] != '\'' && command[i] != '"' {
				return shellRedirect{}, nil, 0, false
			}
			closing := strings.IndexByte(command[i+1:], command[i])
			if closing < 0 || !heredocDelimiter.MatchString(command[i+1:i+1+closing]) {
				return shellRedirect{}, nil, 0, false
			}
			mark := &heredocMark{delimiter: command[i+1 : i+1+closing], stripTabs: op == "<<-"}
			i += closing + 2
			if i < len(command) && shellWordByte(command[i]) {
				return shellRedirect{}, nil, 0, false
			}
			return shellRedirect{}, mark, i, true
		}
		if i < len(command) && strings.IndexByte("<>&|", command[i]) >= 0 {
			return shellRedirect{}, nil, 0, false
		}
		target, after, ok := parseWord(command, i)
		return shellRedirect{op: op, target: target}, nil, after, ok
	}
	return shellRedirect{}, nil, 0, false
}

// skipHeredoc returns the position after a heredoc body that starts at i.
func skipHeredoc(command string, i int, mark heredocMark) (int, bool) {
	for i < len(command) {
		line, rest, found := strings.Cut(command[i:], "\n")
		if mark.stripTabs {
			line = strings.TrimLeft(line, "\t")
		}
		next := len(command)
		if found {
			next = len(command) - len(rest)
		}
		if line == mark.delimiter {
			return next, true
		}
		i = next
	}
	return 0, false
}

// shellPaths checks the paths a command names against the workspace. places
// are the directories the command may be in at a step: a cd that fails
// leaves the earlier one, so a path must stay inside from each.
type shellPaths struct {
	workspace  string
	places     []string
	powershell bool
}

func hasWindowsDrivePrefix(p string) bool {
	return len(p) >= 2 && ((p[0] >= 'a' && p[0] <= 'z') || (p[0] >= 'A' && p[0] <= 'Z')) && p[1] == ':'
}

func isWindowsDriveAbsPath(p string) bool {
	return len(p) >= 3 && hasWindowsDrivePrefix(p) && (p[2] == '\\' || p[2] == '/')
}

func hasWindowsDevicePrefix(p string) bool {
	return strings.HasPrefix(p, `\\?\`) || strings.HasPrefix(p, `\\.\`) ||
		strings.HasPrefix(p, `//?/`) || strings.HasPrefix(p, `//./`)
}

// normalizeMSYSDrivePath converts a Git Bash / MSYS drive path such as
// "/c/Users/alice/work" into "C:\Users\alice\work" when workspace is a
// Windows drive path, leaving POSIX paths and non-drive paths untouched.
func normalizeMSYSDrivePath(path, workspace string) string {
	if !isWindowsDriveAbsPath(workspace) {
		return path
	}
	if len(path) < 3 || path[0] != '/' || path[2] != '/' {
		return path
	}
	drive := path[1]
	if !((drive >= 'a' && drive <= 'z') || (drive >= 'A' && drive <= 'Z')) {
		return path
	}
	return strings.ToUpper(string(drive)) + ":" + strings.ReplaceAll(path[2:], "/", `\`)
}

func (p *shellPaths) normalizeTargetPath(raw string) (string, bool) {
	if raw == "" || strings.ContainsRune(raw, '\x00') || hasWindowsDevicePrefix(raw) {
		return "", false
	}
	if slices.Contains(strings.Split(strings.ReplaceAll(raw, `\`, "/"), "/"), "..") {
		return "", false
	}
	raw = normalizeMSYSDrivePath(raw, p.workspace)
	if hasWindowsDrivePrefix(raw) {
		// Reject drive-relative paths like "C:foo" on every OS, and reject
		// Windows drive paths like "C:\foo" when evaluating against a POSIX
		// host where filepath.IsAbs does not treat them as absolute.
		if !isWindowsDriveAbsPath(raw) || !filepath.IsAbs(raw) {
			return "", false
		}
	}
	if p.powershell || runtime.GOOS == "windows" || isWindowsDriveAbsPath(p.workspace) {
		rest := raw
		if isWindowsDriveAbsPath(raw) {
			rest = raw[2:]
		}
		if strings.ContainsRune(rest, ':') {
			return "", false
		}
	}
	// A leading slash or backslash is rooted in POSIX/Git Bash shells and
	// drive-relative or UNC on Windows, never a path relative to the workspace.
	if (strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, `\`)) && !filepath.IsAbs(raw) {
		return "", false
	}
	if p.powershell && runtime.GOOS != "windows" {
		raw = strings.ReplaceAll(raw, `\`, "/")
	}
	return raw, true
}

func (p *shellPaths) resolveWorkspaceRelative(raw string, checkProtected bool) (string, bool) {
	normalized, ok := p.normalizeTargetPath(raw)
	if !ok {
		return "", false
	}
	if p.workspace == "" || !filepath.IsAbs(p.workspace) {
		return "", false
	}
	root, err := finalpath.Resolve(p.workspace)
	if err != nil {
		return "", false
	}
	primary := ""
	for _, place := range p.places {
		rel, ok := resolveSinglePlace(p.workspace, root, place, normalized, checkProtected)
		if !ok {
			return "", false
		}
		primary = rel
	}
	return primary, len(p.places) > 0
}

func (p *shellPaths) resolveCurrentWorkspaceRelative(raw string) (string, bool) {
	if len(p.places) == 0 {
		return "", false
	}
	normalized, ok := p.normalizeTargetPath(raw)
	if !ok {
		return "", false
	}
	if p.workspace == "" || !filepath.IsAbs(p.workspace) {
		return "", false
	}
	root, err := finalpath.Resolve(p.workspace)
	if err != nil {
		return "", false
	}
	return resolveSinglePlace(p.workspace, root, p.places[len(p.places)-1], normalized, true)
}

func resolveSinglePlace(workspace, resolvedRoot, place, raw string, checkProtected bool) (string, bool) {
	resolved := raw
	if !filepath.IsAbs(raw) {
		if place == "" {
			return "", false
		}
		resolved = filepath.Join(place, raw)
	}
	cleaned := filepath.Clean(resolved)
	lexRel, err := filepath.Rel(workspace, cleaned)
	if err != nil || lexRel == ".." || strings.HasPrefix(lexRel, ".."+string(filepath.Separator)) {
		return "", false
	}
	if checkProtected && (lexRel == "." || IsProtectedWorkspacePath(lexRel)) {
		return "", false
	}
	realPath, ok := resolveWorkspacePath(cleaned)
	if !ok {
		return "", false
	}
	realRel, err := filepath.Rel(resolvedRoot, realPath)
	if err != nil || realRel == ".." || strings.HasPrefix(realRel, ".."+string(filepath.Separator)) {
		return "", false
	}
	if checkProtected && (realRel == "." || IsProtectedWorkspacePath(realRel)) {
		return "", false
	}
	return path.Clean(filepath.ToSlash(realRel)), true
}

func (p *shellPaths) inside(target string) bool {
	_, ok := p.resolveWorkspaceRelative(target, false)
	return ok
}

func (p *shellPaths) writableInside(target string) (string, bool) {
	return p.resolveWorkspaceRelative(target, true)
}

// redirects reports whether every redirection stays inside non-protected
// workspace paths (or /dev/null for outputs) and returns resolved output paths.
func (p *shellPaths) redirects(step shellStep) ([]string, bool) {
	var outputs []string
	for _, redirect := range step.redirects {
		if redirect.op == "2>&1" || (redirect.target == "/dev/null" && redirect.op != "<") {
			continue
		}
		rel, ok := p.writableInside(redirect.target)
		if !ok {
			return nil, false
		}
		if redirect.op != "<" {
			outputs = append(outputs, rel)
		}
	}
	return outputs, true
}

// teamhubStepPaths validates redirects and output flags of a TeamHub CLI step
// against non-protected workspace paths, and returns workspace-relative input
// and output file paths explicitly referenced by the step.
func (p *shellPaths) teamhubStepPaths(step shellStep, allowed *TeamHubCommand) (inputs []string, outputs []string, ok bool) {
	redirOuts, ok := p.redirects(step)
	if !ok {
		return nil, nil, false
	}
	outputs = append(outputs, redirOuts...)
	for _, redirect := range step.redirects {
		if redirect.op == "<" {
			if rel, valid := p.resolveCurrentWorkspaceRelative(redirect.target); valid {
				inputs = append(inputs, rel)
			}
		}
	}
	args := step.words[1+len(allowed.Path):]
	afterDoubleDash := false
	sawOutputFlag := false
	isPositionalInputCmd := slices.Equal(allowed.Path, []string{"docs", "image", "put"}) ||
		slices.Equal(allowed.Path, []string{"docs", "file", "put"}) ||
		slices.Equal(allowed.Path, []string{"gdrive", "upload"}) ||
		slices.Equal(allowed.Path, []string{"briefing", "transcribe"})
	writesDefaultCwdAsset := slices.Equal(allowed.Path, []string{"docs", "image", "get"}) ||
		slices.Equal(allowed.Path, []string{"docs", "file", "get"})
	writesDefaultCwdDoc := slices.Equal(allowed.Path, []string{"docs", "get"})
	var docPositionals []string
	allowPosixDevNull := !p.powershell && runtime.GOOS != "windows" && !isWindowsDriveAbsPath(p.workspace)
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") {
			flag, eqVal, hasEq := strings.Cut(arg, "=")
			lowerFlag := strings.ToLower(flag)
			switch {
			case isTeamHubOutputPathFlag(lowerFlag):
				sawOutputFlag = true
				val := eqVal
				if !hasEq {
					if i+1 >= len(args) {
						return nil, nil, false
					}
					i++
					val = args[i]
				}
				if !(allowPosixDevNull && val == "/dev/null") {
					rel, valid := p.writableInside(val)
					if !valid {
						return nil, nil, false
					}
					outputs = append(outputs, rel)
				}
			case lowerFlag == "-f" || lowerFlag == "--file" || lowerFlag == "--attach" || strings.HasSuffix(lowerFlag, "-file"):
				val := eqVal
				if !hasEq {
					if i+1 >= len(args) {
						return nil, nil, false
					}
					i++
					val = args[i]
				}
				if val == "" {
					return nil, nil, false
				}
				if val != "-" {
					rel, valid := p.resolveCurrentWorkspaceRelative(val)
					if !valid {
						return nil, nil, false
					}
					inputs = append(inputs, rel)
				}
			case writesDefaultCwdDoc && (lowerFlag == "--format" || lowerFlag == "--operation-id"):
				if !hasEq && i+1 < len(args) {
					i++
				}
			case isPositionalInputCmd && (lowerFlag == "--caption" || lowerFlag == "--after" || lowerFlag == "--replace" || lowerFlag == "--language" || lowerFlag == "--mime-type" || lowerFlag == "--operation-id"):
				if !hasEq && i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if writesDefaultCwdDoc {
			docPositionals = append(docPositionals, arg)
		}
		if isPositionalInputCmd {
			rel, valid := p.resolveCurrentWorkspaceRelative(arg)
			if !valid {
				return nil, nil, false
			}
			inputs = append(inputs, rel)
		}
	}
	if writesDefaultCwdAsset && !sawOutputFlag {
		// docs image get and docs file get save the Asset into cwd even when
		// -o/--output is omitted, so cwd must be a known, non-protected
		// workspace directory.
		if _, valid := p.writableInside("teamhub-asset-output"); !valid {
			return nil, nil, false
		}
	}
	if writesDefaultCwdDoc && !sawOutputFlag {
		// docs get writes the downloaded document into cwd under its
		// <name-or-id> positional argument when -o/--output is omitted, so cwd
		// must be a known workspace directory and the target filename must not
		// escape the workspace or touch protected dotfiles.
		if _, valid := p.writableInside("teamhub-doc-output"); !valid {
			return nil, nil, false
		}
		if len(docPositionals) == 0 {
			return nil, nil, false
		}
		for _, pos := range docPositionals {
			rel, valid := p.writableInside(pos)
			if !valid {
				return nil, nil, false
			}
			outputs = append(outputs, rel)
		}
	}
	return inputs, outputs, true
}

// cd follows a cd into the workspace.
func (p *shellPaths) cd(step shellStep) bool {
	words := step.words
	if words[0] != "cd" || len(words) != 2 || step.pipeIn || step.pipeOut || step.heredoc || len(step.redirects) > 0 || !p.inside(words[1]) {
		return false
	}
	target := normalizeMSYSDrivePath(words[1], p.workspace)
	for _, place := range p.places {
		if filepath.IsAbs(target) {
			p.places = append(p.places, filepath.Clean(target))
			break
		}
		p.places = append(p.places, filepath.Join(place, target))
	}
	return true
}

// write reports whether a step writes only non-protected workspace files:
// mkdir -p, a heredoc written with cat or tee, or a read-only command's output.
func (p *shellPaths) write(step shellStep) (dirs []string, files []string, ok bool) {
	name, args := step.words[0], step.words[1:]
	if name == "cd" {
		return nil, nil, false
	}
	redirOuts, ok := p.redirects(step)
	if !ok {
		return nil, nil, false
	}
	switch name {
	case "mkdir":
		for _, arg := range args {
			switch {
			case arg == "-p":
			case strings.HasPrefix(arg, "-"):
				return nil, nil, false
			default:
				rel, valid := p.writableInside(arg)
				if !valid {
					return nil, nil, false
				}
				dirs = append(dirs, rel)
			}
		}
		return dirs, redirOuts, len(dirs) > 0 && !step.heredoc && !step.pipeIn
	case "tee":
		for _, arg := range args {
			switch {
			case arg == "-a":
			case strings.HasPrefix(arg, "-"):
				return nil, nil, false
			default:
				rel, valid := p.writableInside(arg)
				if !valid {
					return nil, nil, false
				}
				files = append(files, rel)
			}
		}
		files = append(files, redirOuts...)
		return nil, files, len(files) > 0 && step.heredoc != step.pipeIn
	}
	if step.heredoc {
		if name == "cat" && len(args) == 0 && !step.pipeIn {
			return nil, redirOuts, true
		}
		return nil, nil, false
	}
	if len(redirOuts) > 0 && readOnlyCommand(step.words) {
		return nil, redirOuts, true
	}
	return nil, nil, false
}

// readOnlyStep reports whether a step only reads: a read-only command whose
// output goes to the terminal, a pipe, or /dev/null.
func readOnlyStep(step shellStep) bool {
	if step.heredoc {
		return false
	}
	for _, redirect := range step.redirects {
		switch {
		case redirect.op == "2>&1":
		case redirect.op == "<":
			// Bash opens a network connection for /dev/tcp and /dev/udp.
			if strings.HasPrefix(redirect.target, "/dev/") {
				return false
			}
		case redirect.target != "/dev/null":
			return false
		}
	}
	return readOnlyCommand(step.words)
}

// readOnlyNames only read, whatever their arguments. They and the checks in
// readOnlyCommand follow Codex's known-safe commands
// (codex-rs/shell-command/src/command_safety/is_safe_command.rs before Codex
// moved them to exec policy rules), plus jq. git is left out because a
// repository's config can make even its read-only commands run helpers.
var readOnlyNames = []string{
	"cat", "cd", "cut", "echo", "expr", "false", "grep", "head", "id", "jq", "ls", "nl",
	"paste", "pwd", "rev", "seq", "stat", "tail", "tr", "true", "uname", "wc", "which", "whoami",
}

// linuxReadOnlyNames are trusted only on Linux, where they are coreutils.
var linuxReadOnlyNames = []string{"numfmt", "tac"}

var sedPrint = regexp.MustCompile(`^([0-9]+,)?[0-9]+p$`)

// readOnlyCommand reports whether a command only reads: a read-only name,
// uniq, base64, find, rg, or sed without the options that write files or run
// other programs, or a herdr / herdr-core (hc) command that reads session state.
func readOnlyCommand(words []string) bool {
	name, args := words[0], words[1:]
	if slices.Contains(readOnlyNames, name) || runtime.GOOS == "linux" && slices.Contains(linuxReadOnlyNames, name) {
		return true
	}
	switch name {
	case "uniq":
		// A second operand is the file uniq writes.
		operands, options := 0, true
		for _, arg := range args {
			switch {
			case options && arg == "--":
				options = false
			case options && strings.HasPrefix(arg, "-") && arg != "-":
			default:
				operands++
			}
		}
		return operands <= 1
	case "base64":
		// -o and --output, also abbreviated or in a cluster of short options,
		// name the file it writes.
		return !slices.ContainsFunc(args, func(arg string) bool {
			return strings.HasPrefix(arg, "--o") || strings.HasPrefix(arg, "-") && !strings.HasPrefix(arg, "--") && strings.Contains(arg, "o")
		})
	case "find":
		return !slices.ContainsFunc(args, func(arg string) bool {
			return slices.Contains([]string{"-exec", "-execdir", "-ok", "-okdir", "-delete", "-fls", "-fprint", "-fprint0", "-fprintf"}, arg)
		})
	case "rg":
		// --pre and --hostname-bin run a program; -z runs decompressors.
		return !slices.ContainsFunc(args, func(arg string) bool {
			return arg == "--search-zip" || strings.HasPrefix(arg, "-") && !strings.HasPrefix(arg, "--") && strings.Contains(arg, "z") ||
				slices.ContainsFunc([]string{"--pre", "--hostname-bin"}, func(option string) bool { return arg == option || strings.HasPrefix(arg, option+"=") })
		})
	case "sed":
		return len(words) >= 3 && len(words) <= 4 && words[1] == "-n" && sedPrint.MatchString(words[2])
	case "herdr":
		return herdrReadOnly(args)
	case "hc", "herdr-core":
		return herdrCoreReadOnly(args)
	}
	return false
}

// resolveWorkspacePath resolves symlinks on the longest existing prefix of an
// absolute path and rejoins any non-existent suffix segments.
func resolveWorkspacePath(target string) (string, bool) {
	if !filepath.IsAbs(target) {
		return "", false
	}
	existing, rest := target, ""
	for {
		if _, err := os.Lstat(existing); err == nil {
			break
		}
		parent := filepath.Dir(existing)
		if parent == existing {
			return "", false
		}
		rest = filepath.Join(filepath.Base(existing), rest)
		existing = parent
	}
	resolved, err := finalpath.Resolve(existing)
	if err != nil {
		return "", false
	}
	return filepath.Join(resolved, rest), true
}
