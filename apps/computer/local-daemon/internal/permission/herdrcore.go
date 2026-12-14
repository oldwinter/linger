package permission

import (
	"encoding/json"
	"regexp"
	"slices"
	"strings"
)

// herdr-core (hc, https://github.com/herdrdev/herdr-core) runs persistent
// terminals, remote shell commands, and remote file edits as the user outside
// Linger's sandbox. Read-only queries run without review; every mutating or
// delegating subcommand is reviewed with structured Delegation evidence so the
// judge and SystemPrivacyUI see the exact target machine, command, input, or
// file edit.

// herdrCoreExactReadOnlyCommands print help, version, skill, or schema only
// when given as these exact argument lists.
var herdrCoreExactReadOnlyCommands = [][]string{
	{"--version"},
	{"-V"},
	{"--help"},
	{"-h"},
	{"--skill"},
	{"--licenses"},
	{"schema"},
	{"schema", "--json"},
	{"--json", "schema"},
	{"file"},
	{"file", "--help"},
	{"file", "-h"},
	{"machine"},
	{"machine", "--help"},
	{"machine", "-h"},
	{"server"},
	{"server", "--help"},
	{"server", "-h"},
}

// herdrCoreReadOnlyPrefixes name hc/herdr-core subcommands that only read
// local or remote state, whatever their options or operands.
var herdrCoreReadOnlyPrefixes = [][]string{
	{"ls"},
	{"get"},
	{"read"},
	{"wait"},
	{"events"},
	{"templates"},
	{"server", "status"},
	{"machine", "ls"},
	{"file", "read"},
}

// herdrCoreReadOnly reports whether hc / herdr-core arguments name a read-only
// command. Leading flags other than --json go to review.
func herdrCoreReadOnly(args []string) bool {
	if len(args) == 0 {
		return false
	}
	if slices.ContainsFunc(herdrCoreExactReadOnlyCommands, func(command []string) bool {
		return slices.Equal(args, command)
	}) {
		return true
	}
	trimmed := args
	if trimmed[0] == "--json" {
		trimmed = trimmed[1:]
		if len(trimmed) == 0 {
			return false
		}
	}
	return slices.ContainsFunc(herdrCoreReadOnlyPrefixes, func(prefix []string) bool {
		return len(trimmed) >= len(prefix) && slices.Equal(trimmed[:len(prefix)], prefix)
	})
}

// HerdrCoreUnreadMissing tells the judge the host could not extract what an
// hc / herdr-core command delegates because it uses shell syntax outside
// parseShell's subset.
const HerdrCoreUnreadMissing = "The command runs herdr-core (hc) with shell syntax the host does not read, so the delegated command, terminal input, or file edit is not shown separately."

// herdrCoreMutatingPattern matches an hc or herdr-core invocation (bare,
// full-path, or quoted) followed by optional global flags (including spaced,
// =-joined, attached short, and quoted flag values) and a mutating/delegating
// subcommand across spaces, tabs, or backslash-newline continuations, including
// global flags placed between a subcommand group and its action verb. Read-only
// invocations with unreadable redirect targets (such as `hc read t1 > ~/out`)
// do not match.
var herdrCoreMutatingPattern = func() *regexp.Regexp {
	ws := `(?:[ \t]|\\\n)+`
	shellArg := `(?:(?:'[^']*'|"[^"]*"|[^\s;|&<>'"])+)`
	shortValueFlag := `(?:-j*s|'-j*s'|"-j*s")`
	flagToken := `(?:` +
		`(?:` + herdrShellWord("--session") + `|` + herdrShellWord("--socket") + `|` + shortValueFlag + `)` + ws + shellArg + `|` +
		`--[A-Za-z0-9_-]+(?:=(?:` + shellArg + `)?)?|` +
		`'--[A-Za-z0-9_-]+(?:=[^']*)?'|` +
		`"--[A-Za-z0-9_-]+(?:=[^"]*)?"|` +
		`-j+|` +
		`-j*s` + shellArg + `|` +
		`'-j*(?:j|s[^']+)'|` +
		`"-j*(?:j|s[^"]+)"` +
		`)`
	optFlags := `(?:` + flagToken + ws + `)*`

	return regexp.MustCompile(
		`(^|[^A-Za-z0-9_.-])(?:` +
			herdrShellWord("hc") + `|` + herdrShellWord("herdr-core") +
			`)` + ws + optFlags +
			`(?:` +
			herdrShellWord("run") + `|` +
			herdrShellWord("send") + `|` +
			herdrShellWord("keys") + `|` +
			herdrShellWord("interrupt") + `|` +
			herdrShellWord("put") + `|` +
			herdrShellWord("kill") + `|` +
			herdrShellWord("rm") + `|` +
			herdrShellWord("keep") + `|` +
			herdrShellWord("label") + `|` +
			herdrShellWord("exec") + `|` +
			herdrShellWord("update") + `|` +
			herdrShellWord("attach") + `|` +
			herdrShellWord("connect") + `|` +
			herdrShellWord("doc") + ws + optFlags + herdrShellWord("set") + `|` +
			herdrShellWord("file") + ws + optFlags + `(?:` + herdrShellWord("write") + `|` + herdrShellWord("edit") + `)|` +
			herdrShellWord("machine") + ws + optFlags + `(?:` +
			herdrShellWord("add") + `|` + herdrShellWord("rm") + `|` + herdrShellWord("rename") + `|` + herdrShellWord("login") + `|` + herdrShellWord("update") + `)|` +
			herdrShellWord("server") + ws + optFlags + `(?:` + herdrShellWord("start") + `|` + herdrShellWord("stop") + `|` + herdrShellWord("restart") + `)` +
			`)([^A-Za-z0-9_.-]|$)`,
	)
}()

// isMutatingTeamHubHerdrCorePath reports whether a TeamHub CLI command path is
// a mutating `teamhub computer hc <subcommand>` call that must always go to
// permission review (never auto-allowed).
func isMutatingTeamHubHerdrCorePath(path []string) bool {
	if len(path) < 3 || path[0] != "computer" || path[1] != "hc" {
		return false
	}
	switch path[2] {
	case "run", "send", "keys", "interrupt", "kill", "rm", "exec", "file-edit", "file-write":
		return true
	}
	return false
}

// teamHubHerdrCoreMutatingPattern matches an unreadable shell command invoking
// `teamhub computer hc <mutating-subcommand>` (bare, full-path, or quoted, with
// optional leading teamhub flags such as --json or --operation-id).
var teamHubHerdrCoreMutatingPattern = func() *regexp.Regexp {
	ws := `(?:[ \t]|\\\n)+`
	shellArg := `(?:(?:'[^']*'|"[^"]*"|[^\s;|&<>'"])+)`
	optTeamHubFlags := `(?:(?:` +
		herdrShellWord("--operation-id") + ws + shellArg + `|` +
		`--[A-Za-z0-9_-]+(?:=(?:` + shellArg + `)?)?|` +
		`'--[A-Za-z0-9_-]+(?:=[^']*)?'|` +
		`"--[A-Za-z0-9_-]+(?:=[^"]*)?"` +
		`)` + ws + `)*`

	return regexp.MustCompile(
		`(^|[^A-Za-z0-9_.-])` + herdrShellWord(`(?i:teamhub(?:\.exe)?)`) + ws + optTeamHubFlags +
			herdrShellWord("computer") + ws +
			herdrShellWord("hc") + ws +
			`(?:` +
			herdrShellWord("run") + `|` +
			herdrShellWord("send") + `|` +
			herdrShellWord("keys") + `|` +
			herdrShellWord("interrupt") + `|` +
			herdrShellWord("kill") + `|` +
			herdrShellWord("rm") + `|` +
			herdrShellWord("exec") + `|` +
			herdrShellWord("file-edit") + `|` +
			herdrShellWord("file-write") +
			`)([^A-Za-z0-9_.-]|$)`,
	)
}()

// HerdrCoreDelegations returns structured Delegation entries for each mutating
// or delegating hc / herdr-core (or `teamhub computer hc`) step in a shell
// command. unread is true when parseShell cannot read the command's shell
// syntax and the raw text invokes hc / herdr-core / `teamhub computer hc` with
// a mutating or delegating subcommand.
func HerdrCoreDelegations(command string) (delegations []Delegation, unread bool) {
	steps, ok := parseShell(command)
	if !ok {
		return nil, herdrCoreMutatingPattern.MatchString(command) || teamHubHerdrCoreMutatingPattern.MatchString(command)
	}
	return herdrCoreDelegationsFromSteps(steps), false
}

// HerdrCorePowerShellDelegations returns structured Delegation entries for each
// mutating or delegating hc / herdr-core (or `teamhub computer hc`) step in a
// PowerShell command, matching HerdrCoreDelegations for Bash.
func HerdrCorePowerShellDelegations(command string) (delegations []Delegation, unread bool) {
	steps, ok := parsePowerShellSteps(command)
	if !ok {
		return nil, herdrCoreMutatingPattern.MatchString(command) || teamHubHerdrCoreMutatingPattern.MatchString(command)
	}
	return herdrCoreDelegationsFromSteps(steps), false
}

func herdrCoreDelegationsFromSteps(steps []shellStep) []Delegation {
	var delegations []Delegation
	for _, step := range steps {
		if len(step.words) == 0 {
			continue
		}
		if isHerdrCoreBinary(step.words[0]) {
			if delegation, matched := herdrCoreDelegation(step.words[1:]); matched {
				delegations = append(delegations, delegation)
			}
			continue
		}
		if args, ok := teamHubHerdrCoreArgs(step.words); ok {
			if delegation, matched := teamHubHerdrCoreDelegation(args); matched {
				delegations = append(delegations, delegation)
			}
		}
	}
	return delegations
}

func baseCommandName(word string) string {
	if idx := strings.LastIndexAny(word, `/\`); idx >= 0 {
		word = word[idx+1:]
	}
	base := strings.ToLower(word)
	base = strings.TrimSuffix(base, ".exe")
	base = strings.TrimSuffix(base, ".cmd")
	return base
}

func isHerdrCoreBinary(word string) bool {
	base := baseCommandName(word)
	return base == "hc" || base == "herdr-core"
}

func isTeamHubBinary(word string) bool {
	return baseCommandName(word) == "teamhub"
}

// teamHubHerdrCoreArgs extracts the subcommand arguments after
// `teamhub [global flags] computer hc`, or reports false when words do not
// invoke `teamhub computer hc`.
func teamHubHerdrCoreArgs(words []string) ([]string, bool) {
	if len(words) < 4 || !isTeamHubBinary(words[0]) {
		return nil, false
	}
	args := words[1:]
	for len(args) > 0 {
		arg := args[0]
		switch {
		case arg == "--json":
			args = args[1:]
		case arg == "--operation-id" && len(args) >= 2:
			args = args[2:]
		case strings.HasPrefix(arg, "--operation-id="):
			args = args[1:]
		default:
			goto matchSubcommand
		}
	}
matchSubcommand:
	if len(args) < 3 || args[0] != "computer" || args[1] != "hc" {
		return nil, false
	}
	return args[2:], true
}

func decodeTeamHubArgvJSON(raw string) string {
	var parts []string
	if err := json.Unmarshal([]byte(raw), &parts); err == nil && len(parts) > 0 {
		return strings.Join(parts, " ")
	}
	return raw
}

func teamHubHerdrCoreDelegation(args []string) (Delegation, bool) {
	if len(args) == 0 {
		return Delegation{}, false
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "run":
		_, options, _ := hcParseArgs(rest, []string{
			"--line", "--argv", "--template", "--prompt", "--name", "--cwd", "--on",
			"--label", "--parent", "--size", "--operation-id", "--timeout",
		}, false)
		target := hcRunTarget(options["--on"], options["--name"])
		var parts []string
		if line := strings.TrimSpace(options["--line"]); line != "" {
			parts = append(parts, line)
		}
		if argvRaw := strings.TrimSpace(options["--argv"]); argvRaw != "" {
			parts = append(parts, decodeTeamHubArgvJSON(argvRaw))
		}
		if tmpl := strings.TrimSpace(options["--template"]); tmpl != "" {
			parts = append(parts, "template "+tmpl)
		}
		if prompt := strings.TrimSpace(options["--prompt"]); prompt != "" {
			parts = append(parts, prompt)
		}
		text := strings.Join(parts, " ")
		if text == "" {
			text = "shell"
		}
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: text}, true

	case "exec":
		_, options, _ := hcParseArgs(rest, []string{
			"--line", "--argv", "--cwd", "--on", "--timeout", "--operation-id",
		}, false)
		target := hcMachineTarget(options["--on"])
		text := strings.TrimSpace(options["--line"])
		if text == "" {
			if argvRaw := strings.TrimSpace(options["--argv"]); argvRaw != "" {
				text = decodeTeamHubArgvJSON(argvRaw)
			}
		}
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: text}, true

	case "send":
		operands, options, trailing := hcParseArgs(rest, []string{
			"--text", "--file", "--if", "--timeout", "--operation-id",
		}, false)
		all := slices.Concat(operands, trailing)
		if len(all) == 0 {
			return Delegation{}, false
		}
		text := options["--text"]
		if text == "" && options["--file"] != "" {
			text = "--file " + options["--file"]
		}
		return Delegation{Kind: DelegationTerminalInput, Target: all[0], Text: text}, true

	case "keys":
		operands, keys := hcParseTeamHubKeysArgs(rest)
		if len(operands) == 0 {
			return Delegation{}, false
		}
		return Delegation{Kind: DelegationTerminalInput, Target: operands[0], Text: strings.Join(keys, " ")}, true

	case "interrupt":
		operands, _, trailing := hcParseArgs(rest, []string{"--timeout", "--operation-id"}, false)
		all := slices.Concat(operands, trailing)
		return Delegation{Kind: DelegationTerminalInput, Target: hcTerminalTarget(all), Text: "interrupt"}, true

	case "kill", "rm":
		operands, _, trailing := hcParseArgs(rest, []string{"--operation-id"}, false)
		all := slices.Concat(operands, trailing)
		return Delegation{Kind: DelegationTerminalInput, Target: hcTerminalTarget(all), Text: sub}, true

	case "file-write":
		operands, options, trailing := hcParseArgs(rest, []string{
			"--content", "--file", "--on", "--operation-id",
		}, false)
		all := slices.Concat(operands, trailing)
		filePath := ""
		if len(all) > 0 {
			filePath = all[0]
		}
		target := hcFileTarget(options["--on"], filePath)
		text := strings.TrimSpace("file write " + filePath)
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: text}, true

	case "file-edit":
		operands, options, olds, news := hcParseTeamHubFileEditArgs(rest)
		filePath := ""
		if len(operands) > 0 {
			filePath = operands[0]
		}
		target := hcFileTarget(options["--on"], filePath)
		parts := []string{"file edit"}
		if filePath != "" {
			parts = append(parts, filePath)
		}
		for index := 0; index < len(olds) || index < len(news); index++ {
			if index < len(olds) {
				parts = append(parts, "--old", olds[index])
			}
			if index < len(news) {
				parts = append(parts, "--new", news[index])
			}
		}
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: strings.Join(parts, " ")}, true
	}
	return Delegation{}, false
}

func hcParseTeamHubKeysArgs(args []string) (operands, keys []string) {
	for index := 0; index < len(args); index++ {
		arg := args[index]
		switch {
		case arg == "--":
			return append(operands, args[index+1:]...), keys
		case arg == "--key" && index+1 < len(args):
			keys = append(keys, args[index+1])
			index++
		case strings.HasPrefix(arg, "--key="):
			keys = append(keys, strings.TrimPrefix(arg, "--key="))
		case arg == "--operation-id" && index+1 < len(args):
			index++
		case strings.HasPrefix(arg, "-"):
		default:
			operands = append(operands, arg)
		}
	}
	return operands, keys
}

func hcParseTeamHubFileEditArgs(args []string) (operands []string, options map[string]string, olds, news []string) {
	options = map[string]string{}
	for index := 0; index < len(args); index++ {
		arg := args[index]
		switch {
		case arg == "--":
			return append(operands, args[index+1:]...), options, olds, news
		case (arg == "--old" || arg == "--old-file") && index+1 < len(args):
			olds = append(olds, args[index+1])
			index++
		case strings.HasPrefix(arg, "--old="):
			olds = append(olds, strings.TrimPrefix(arg, "--old="))
		case strings.HasPrefix(arg, "--old-file="):
			olds = append(olds, strings.TrimPrefix(arg, "--old-file="))
		case (arg == "--new" || arg == "--new-file") && index+1 < len(args):
			news = append(news, args[index+1])
			index++
		case strings.HasPrefix(arg, "--new="):
			news = append(news, strings.TrimPrefix(arg, "--new="))
		case strings.HasPrefix(arg, "--new-file="):
			news = append(news, strings.TrimPrefix(arg, "--new-file="))
		case (arg == "--on" || arg == "--operation-id") && index+1 < len(args):
			options[arg] = args[index+1]
			index++
		case strings.HasPrefix(arg, "--"):
			if name, value, found := strings.Cut(arg, "="); found {
				options[name] = value
			} else {
				options[arg] = ""
			}
		case strings.HasPrefix(arg, "-") && len(arg) > 1:
			options[arg] = ""
		default:
			operands = append(operands, arg)
		}
	}
	return operands, options, olds, news
}

// stripHerdrCoreGlobalFlags skips leading hc/herdr-core global options so
// flags placed before the top-level subcommand or between a subcommand group
// and its action verb cannot bypass delegation extraction or SystemPrivacyUI.
func stripHerdrCoreGlobalFlags(args []string) []string {
	for len(args) > 0 {
		arg := args[0]
		switch {
		case arg == "--json":
			args = args[1:]
		case (arg == "--session" || arg == "--socket") && len(args) >= 2:
			args = args[2:]
		case strings.HasPrefix(arg, "--session=") || strings.HasPrefix(arg, "--socket="):
			args = args[1:]
		case strings.HasPrefix(arg, "-") && !strings.HasPrefix(arg, "--") && len(arg) > 1:
			rest := strings.TrimLeft(arg[1:], "j")
			switch {
			case rest == "":
				args = args[1:]
			case rest == "s" && len(args) >= 2:
				args = args[2:]
			case strings.HasPrefix(rest, "s") && len(rest) > 1:
				args = args[1:]
			default:
				return args
			}
		default:
			return args
		}
	}
	return args
}

func herdrCoreDelegation(args []string) (Delegation, bool) {
	args = stripHerdrCoreGlobalFlags(args)
	if len(args) == 0 {
		return Delegation{}, false
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "run":
		operands, options, trailing := hcParseArgs(rest, []string{"--name", "--cwd", "--on", "--label", "--parent", "--timeout"}, true)
		argv := slices.Concat(operands, trailing)
		target := hcRunTarget(options["--on"], options["--name"])
		text := strings.Join(argv, " ")
		if text == "" {
			text = "shell"
		}
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: text}, true

	case "exec":
		operands, options, trailing := hcParseArgs(rest, []string{"--on", "--cwd", "--env", "--timeout"}, true)
		argv := slices.Concat(operands, trailing)
		target := hcMachineTarget(options["--on"])
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: strings.Join(argv, " ")}, true

	case "send":
		operands, _, trailing := hcParseArgs(rest, []string{"--if", "--timeout"}, false)
		all := slices.Concat(operands, trailing)
		if len(all) == 0 {
			return Delegation{}, false
		}
		return Delegation{Kind: DelegationTerminalInput, Target: all[0], Text: strings.Join(all[1:], " ")}, true

	case "keys":
		operands, _, trailing := hcParseArgs(rest, nil, false)
		all := slices.Concat(operands, trailing)
		if len(all) == 0 {
			return Delegation{}, false
		}
		return Delegation{Kind: DelegationTerminalInput, Target: all[0], Text: strings.Join(all[1:], " ")}, true

	case "interrupt":
		operands, _, trailing := hcParseArgs(rest, []string{"--timeout"}, false)
		all := slices.Concat(operands, trailing)
		return Delegation{Kind: DelegationTerminalInput, Target: hcTerminalTarget(all), Text: "interrupt"}, true

	case "put":
		operands, _, trailing := hcParseArgs(rest, nil, false)
		all := slices.Concat(operands, trailing)
		if len(all) == 0 {
			return Delegation{}, false
		}
		return Delegation{Kind: DelegationTerminalInput, Target: all[0], Text: strings.TrimSpace("put " + strings.Join(all[1:], " "))}, true

	case "kill", "rm":
		operands, _, trailing := hcParseArgs(rest, nil, false)
		all := slices.Concat(operands, trailing)
		return Delegation{Kind: DelegationTerminalInput, Target: hcTerminalTarget(all), Text: sub}, true

	case "keep":
		operands, options, trailing := hcParseArgs(rest, nil, false)
		all := slices.Concat(operands, trailing)
		text := "keep"
		if _, off := options["--off"]; off {
			text = "keep --off"
		}
		return Delegation{Kind: DelegationTerminalInput, Target: hcTerminalTarget(all), Text: text}, true

	case "label":
		operands, _, trailing := hcParseArgs(rest, nil, false)
		all := slices.Concat(operands, trailing)
		if len(all) == 0 {
			return Delegation{}, false
		}
		return Delegation{Kind: DelegationTerminalInput, Target: all[0], Text: strings.TrimSpace("label " + strings.Join(all[1:], " "))}, true

	case "file":
		return herdrCoreFileDelegation(rest)

	case "doc":
		return herdrCoreDocDelegation(rest)

	case "machine":
		return herdrCoreMachineDelegation(rest)

	case "server":
		return herdrCoreServerDelegation(rest)

	case "update":
		_, options, _ := hcParseArgs(rest, []string{"--from", "--version"}, false)
		parts := []string{"update"}
		if v := options["--version"]; v != "" {
			parts = append(parts, "--version", v)
		}
		if f := options["--from"]; f != "" {
			parts = append(parts, "--from", f)
		}
		if _, force := options["--force"]; force {
			parts = append(parts, "--force")
		}
		return Delegation{Kind: DelegationShellCommand, Target: "local", Text: strings.Join(parts, " ")}, true

	case "attach":
		operands, _, trailing := hcParseArgs(rest, []string{"--history"}, false)
		all := slices.Concat(operands, trailing)
		return Delegation{Kind: DelegationTerminalInput, Target: hcTerminalTarget(all), Text: "attach"}, true

	case "connect":
		_, options, _ := hcParseArgs(rest, []string{"--session"}, false)
		target := "local"
		if session := options["--session"]; session != "" {
			target = session
		}
		return Delegation{Kind: DelegationTerminalInput, Target: target, Text: "connect"}, true
	}
	return Delegation{}, false
}

func herdrCoreFileDelegation(args []string) (Delegation, bool) {
	args = stripHerdrCoreGlobalFlags(args)
	if len(args) == 0 {
		return Delegation{}, false
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "write":
		operands, options, trailing := hcParseArgs(rest, []string{"--on", "--cwd"}, false)
		all := slices.Concat(operands, trailing)
		filePath := ""
		if len(all) > 0 {
			filePath = all[0]
		}
		target := hcFileTarget(options["--on"], filePath)
		text := strings.TrimSpace("file write " + filePath)
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: text}, true

	case "edit":
		operands, options, olds, news := hcParseFileEditArgs(rest)
		filePath := ""
		if len(operands) > 0 {
			filePath = operands[0]
		}
		target := hcFileTarget(options["--on"], filePath)
		parts := []string{"file edit"}
		if filePath != "" {
			parts = append(parts, filePath)
		}
		for index := 0; index < len(olds) || index < len(news); index++ {
			if index < len(olds) {
				parts = append(parts, "--old", olds[index])
			}
			if index < len(news) {
				parts = append(parts, "--new", news[index])
			}
		}
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: strings.Join(parts, " ")}, true
	}
	return Delegation{}, false
}

func herdrCoreDocDelegation(args []string) (Delegation, bool) {
	args = stripHerdrCoreGlobalFlags(args)
	if len(args) == 0 || args[0] != "set" {
		return Delegation{}, false
	}
	operands, options, trailing := hcParseArgs(args[1:], []string{"--on", "--version"}, false)
	all := slices.Concat(operands, trailing)
	name := ""
	if len(all) > 0 {
		name = all[0]
	}
	target := hcFileTarget(options["--on"], name)
	parts := []string{"doc set"}
	if len(all) > 0 {
		parts = append(parts, all...)
	}
	return Delegation{Kind: DelegationShellCommand, Target: target, Text: strings.Join(parts, " ")}, true
}

func herdrCoreMachineDelegation(args []string) (Delegation, bool) {
	args = stripHerdrCoreGlobalFlags(args)
	if len(args) == 0 {
		return Delegation{}, false
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "add":
		operands, options, trailing := hcParseArgs(rest, []string{"--via", "--name", "--session"}, false)
		all := slices.Concat(operands, trailing)
		target := options["--name"]
		if target == "" && len(all) > 0 {
			target = all[0]
		}
		if target == "" {
			target = "local"
		}
		parts := []string{"machine add"}
		if len(all) > 0 {
			parts = append(parts, all...)
		}
		if via := options["--via"]; via != "" {
			parts = append(parts, "--via", via)
		}
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: strings.Join(parts, " ")}, true

	case "rm", "rename", "login", "update":
		operands, _, trailing := hcParseArgs(rest, nil, false)
		all := slices.Concat(operands, trailing)
		target := "local"
		if len(all) > 0 {
			target = all[0]
		}
		parts := append([]string{"machine", sub}, all...)
		return Delegation{Kind: DelegationShellCommand, Target: target, Text: strings.Join(parts, " ")}, true
	}
	return Delegation{}, false
}

func herdrCoreServerDelegation(args []string) (Delegation, bool) {
	args = stripHerdrCoreGlobalFlags(args)
	if len(args) == 0 {
		return Delegation{}, false
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "start", "stop", "restart":
		_, options, _ := hcParseArgs(rest, nil, false)
		text := "server " + sub
		if _, fresh := options["--fresh"]; fresh {
			text += " --fresh"
		}
		return Delegation{Kind: DelegationShellCommand, Target: "local", Text: text}, true
	}
	return Delegation{}, false
}

// hcParseArgs splits hc subcommand arguments into positional operands, flag
// options (with values for valueFlags), and trailing arguments after "--".
// When stopAtFirstOperand is true (as in `hc run` and `hc exec`), all tokens
// from the first positional operand onward belong to the delegated program's
// argv so its own flags are preserved verbatim.
func hcParseArgs(args []string, valueFlags []string, stopAtFirstOperand bool) (operands []string, options map[string]string, trailing []string) {
	options = map[string]string{}
	for index := 0; index < len(args); index++ {
		arg := args[index]
		switch {
		case arg == "--":
			return operands, options, args[index+1:]
		case slices.Contains(valueFlags, arg) && index+1 < len(args):
			options[arg] = args[index+1]
			index++
		case strings.HasPrefix(arg, "--"):
			if name, value, found := strings.Cut(arg, "="); found {
				options[name] = value
			} else {
				options[arg] = ""
			}
		case strings.HasPrefix(arg, "-") && len(arg) > 1:
			options[arg] = ""
		default:
			if stopAtFirstOperand {
				return operands, options, args[index:]
			}
			operands = append(operands, arg)
		}
	}
	return operands, options, nil
}

func hcParseFileEditArgs(args []string) (operands []string, options map[string]string, olds, news []string) {
	options = map[string]string{}
	for index := 0; index < len(args); index++ {
		arg := args[index]
		switch {
		case arg == "--":
			return append(operands, args[index+1:]...), options, olds, news
		case arg == "--old" && index+1 < len(args):
			olds = append(olds, args[index+1])
			index++
		case strings.HasPrefix(arg, "--old="):
			olds = append(olds, strings.TrimPrefix(arg, "--old="))
		case arg == "--new" && index+1 < len(args):
			news = append(news, args[index+1])
			index++
		case strings.HasPrefix(arg, "--new="):
			news = append(news, strings.TrimPrefix(arg, "--new="))
		case (arg == "--on" || arg == "--cwd") && index+1 < len(args):
			options[arg] = args[index+1]
			index++
		case strings.HasPrefix(arg, "--"):
			if name, value, found := strings.Cut(arg, "="); found {
				options[name] = value
			} else {
				options[arg] = ""
			}
		case strings.HasPrefix(arg, "-") && len(arg) > 1:
			options[arg] = ""
		default:
			operands = append(operands, arg)
		}
	}
	return operands, options, olds, news
}

func hcRunTarget(machine, name string) string {
	switch {
	case machine != "" && name != "":
		return machine + "/" + name
	case machine != "":
		return machine
	case name != "":
		return name
	default:
		return "local"
	}
}

func hcMachineTarget(machine string) string {
	if machine != "" {
		return machine
	}
	return "local"
}

func hcTerminalTarget(operands []string) string {
	if len(operands) > 0 && operands[0] != "" {
		return operands[0]
	}
	return "current"
}

func hcFileTarget(machine, path string) string {
	switch {
	case machine != "" && path != "":
		return machine + ":" + path
	case machine != "":
		return machine
	case path != "":
		return path
	default:
		return "local"
	}
}
