package permission

import (
	"path"
	"strings"

	"mvdan.cc/sh/v3/syntax"
)

var teamHubMessageWriteVerbs = map[string]struct{}{
	"send":     {},
	"direct":   {},
	"ask-user": {},
	"card":     {},
	"sequence": {},
	"emoji":    {},
	"pin":      {},
	"unpin":    {},
}

// IsTeamHubMessageWriteCommand reports whether a shell command contains a
// native TeamHub message mutation. It is used only to scope a declined command
// marker, so unrelated shell denials cannot suppress native Run communication
// in the same turn.
func IsTeamHubMessageWriteCommand(command string) bool {
	if steps, ok := parseShell(command); ok {
		for _, step := range steps {
			if teamHubMessageWriteShellWords(step.words) {
				return true
			}
		}
	}

	file, parseErr := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), "")
	powerShellWrapper := hasPowerShellAssignmentPrefix(command)
	if parseErr == nil {
		found := false
		syntax.Walk(file, func(node syntax.Node) bool {
			call, ok := node.(*syntax.CallExpr)
			if !ok || len(call.Args) == 0 {
				return true
			}
			words := make([]string, 0, len(call.Args))
			for _, arg := range call.Args {
				word, _ := messageLiteralBashWord(arg)
				words = append(words, word)
			}
			if isPowerShellAssignmentCall(call) {
				powerShellWrapper = true
			}
			index := firstShellCommandWord(words)
			if index >= 0 && index < len(words) {
				base := shellCommandBase(words[index])
				if base == "powershell" || base == "pwsh" {
					powerShellWrapper = true
				}
			}
			if teamHubMessageWriteShellWords(words) {
				found = true
				return false
			}
			return true
		})
		if found {
			return true
		}
		if !powerShellWrapper {
			return false
		}
	}

	segments, _ := scanPowerShellSegments(command)
	for _, segment := range segments {
		words := make([]string, 0, len(segment.tokens))
		for _, token := range segment.tokens {
			words = append(words, token.text)
		}
		if teamHubMessageWriteShellWords(words) {
			return true
		}
	}
	return false
}

func hasPowerShellAssignmentPrefix(command string) bool {
	trimmed := strings.TrimSpace(command)
	if !strings.HasPrefix(trimmed, "$") {
		return false
	}
	eq := strings.IndexByte(trimmed, '=')
	if eq <= 1 || !psVarNamePattern.MatchString(strings.TrimSpace(trimmed[:eq])) {
		return false
	}
	return strings.TrimSpace(trimmed[eq+1:]) != ""
}

func isPowerShellAssignmentCall(call *syntax.CallExpr) bool {
	if call == nil || len(call.Args) < 3 || len(call.Args[0].Parts) != 1 {
		return false
	}
	param, ok := call.Args[0].Parts[0].(*syntax.ParamExp)
	if !ok || param.Param == nil || !psVarNamePattern.MatchString("$"+param.Param.Value) {
		return false
	}
	eq, ok := literalBashWord(call.Args[1])
	return ok && strings.TrimSpace(eq) == "="
}

func messageLiteralBashWord(word *syntax.Word) (string, bool) {
	if word == nil {
		return "", false
	}
	var b strings.Builder
	for _, part := range word.Parts {
		switch p := part.(type) {
		case *syntax.Lit:
			writeUnescapedBashLit(&b, p.Value, false)
		case *syntax.ParamExp, *syntax.CmdSubst, *syntax.ArithmExp:
			b.WriteString("_linger_dynamic_")
		case *syntax.SglQuoted:
			if p.Dollar {
				return b.String(), false
			}
			b.WriteString(p.Value)
		case *syntax.DblQuoted:
			for _, inner := range p.Parts {
				switch q := inner.(type) {
				case *syntax.Lit:
					writeUnescapedBashLit(&b, q.Value, true)
				case *syntax.ParamExp, *syntax.CmdSubst, *syntax.ArithmExp:
					b.WriteString("_linger_dynamic_")
				default:
					return b.String(), false
				}
			}
		default:
			return b.String(), false
		}
	}
	return b.String(), true
}

// IsTeamHubMessageWriteArgv reports whether argv directly invokes a native
// TeamHub message mutation. Array-shaped Codex commands retain argv boundaries
// here, so a path containing spaces cannot be mistaken for shell syntax.
func IsTeamHubMessageWriteArgv(argv []string) bool {
	index := firstShellCommandWord(argv)
	if index < 0 || index >= len(argv) {
		return false
	}
	if payload, ok := shellWrapperArgvPayload(argv[index:]); ok {
		return IsTeamHubMessageWriteCommand(payload)
	}
	if !isTeamHubCLIWord(argv[index]) {
		return false
	}
	return teamHubMessageWriteArgs(argv[index+1:])
}

func teamHubMessageWriteShellWords(words []string) bool {
	index := firstShellCommandWord(words)
	if index < 0 || index >= len(words) {
		return false
	}
	if payload, ok := shellWrapperPayload(words[index:]); ok {
		return IsTeamHubMessageWriteCommand(payload)
	}
	if !isTeamHubCLIWord(words[index]) {
		return false
	}
	return teamHubMessageWriteArgs(words[index+1:])
}

func firstShellCommandWord(words []string) int {
	index := 0
	for index < len(words) {
		word := strings.TrimSpace(words[index])
		if word == "" || word == "&" || word == "." || isShellEnvironmentAssignment(word) {
			index++
			continue
		}
		if psVarAssignTokenPattern.MatchString(word) {
			index++
			continue
		}
		if strings.HasPrefix(word, "$") && index+1 < len(words) && strings.TrimSpace(words[index+1]) == "=" {
			index += 2
			continue
		}
		base := shellCommandBase(word)
		switch base {
		case "command", "exec", "nohup":
			index++
			continue
		case "env":
			index++
			for index < len(words) {
				option := strings.TrimSpace(words[index])
				if isShellEnvironmentAssignment(option) {
					index++
					continue
				}
				if option == "--" {
					index++
					break
				}
				if envOptionConsumesValue(option) {
					index++
					if index < len(words) {
						index++
					}
					continue
				}
				if strings.HasPrefix(option, "-") {
					index++
					continue
				}
				break
			}
			continue
		}
		return index
	}
	return -1
}

func shellWrapperArgvPayload(argv []string) (string, bool) {
	if len(argv) == 0 {
		return "", false
	}
	base := shellCommandBase(argv[0])
	isPOSIXShell := base == "sh" || base == "bash" || base == "dash" || base == "zsh" || base == "ksh" || base == "fish"
	isPowerShell := base == "powershell" || base == "pwsh"
	isCmd := base == "cmd" || base == "cmd.exe"
	if !isPOSIXShell && !isPowerShell && !isCmd {
		return "", false
	}
	for index := 1; index < len(argv); index++ {
		option := strings.ToLower(strings.TrimSpace(argv[index]))
		isCommandOption := option == "-c" || option == "--command" || option == "/c" || option == "/k"
		if isPOSIXShell && strings.HasPrefix(option, "-") && !strings.HasPrefix(option, "--") && strings.Contains(option[1:], "c") {
			isCommandOption = true
		}
		if isPowerShell && (option == "-command" || option == "-c") {
			isCommandOption = true
		}
		if isCommandOption && index+1 < len(argv) {
			return argv[index+1], true
		}
	}
	return "", false
}

func shellWrapperPayload(words []string) (string, bool) {
	if len(words) == 0 {
		return "", false
	}
	base := shellCommandBase(words[0])
	isPOSIXShell := base == "sh" || base == "bash" || base == "dash" || base == "zsh" || base == "ksh" || base == "fish"
	isPowerShell := base == "powershell" || base == "pwsh"
	isCmd := base == "cmd" || base == "cmd.exe"
	if !isPOSIXShell && !isPowerShell && !isCmd {
		return "", false
	}
	for index := 1; index < len(words); index++ {
		option := strings.ToLower(strings.TrimSpace(words[index]))
		isCommandOption := option == "-c" || option == "--command" || option == "/c" || option == "/k"
		if isPOSIXShell && strings.HasPrefix(option, "-") && !strings.HasPrefix(option, "--") && strings.Contains(option[1:], "c") {
			isCommandOption = true
		}
		if isPowerShell && (option == "-command" || option == "-c") {
			isCommandOption = true
		}
		if !isCommandOption || index+1 >= len(words) {
			continue
		}
		return strings.Join(words[index+1:], " "), true
	}
	return "", false
}

func teamHubMessageWriteArgs(args []string) bool {
	index := 0
	for index < len(args) {
		word := strings.ToLower(strings.TrimSpace(args[index]))
		if word == "" {
			index++
			continue
		}
		if strings.HasPrefix(word, "-") {
			index = skipShellOptionValue(args, index, true)
			continue
		}
		if word != "message" {
			return false
		}
		index++
		for index < len(args) {
			word = strings.ToLower(strings.TrimSpace(args[index]))
			if strings.HasPrefix(word, "-") {
				index = skipShellOptionValue(args, index, false)
				continue
			}
			_, write := teamHubMessageWriteVerbs[word]
			return write
		}
		return false
	}
	return false
}

func skipShellOptionValue(words []string, index int, beforeCommand bool) int {
	index++
	if index >= len(words) || strings.Contains(words[index-1], "=") {
		return index
	}
	next := strings.ToLower(strings.TrimSpace(words[index]))
	if strings.HasPrefix(next, "-") || next == "message" || (beforeCommand && isTeamHubTopLevelCommand(next)) {
		return index
	}
	return index + 1
}

func isTeamHubTopLevelCommand(word string) bool {
	switch word {
	case "message", "apps", "docs", "gmail", "mail", "outlook", "connectors", "connected-apps", "agents", "computer", "task", "tasks", "routine", "automation":
		return true
	default:
		return false
	}
}

func isTeamHubCLIWord(word string) bool {
	base := shellCommandBase(word)
	return base == "teamhub"
}

func shellCommandBase(word string) string {
	trimmed := strings.Trim(strings.TrimSpace(word), "'\"")
	trimmed = strings.TrimRight(trimmed, "/\\")
	base := strings.ToLower(path.Base(strings.ReplaceAll(trimmed, "\\", "/")))
	for _, suffix := range []string{".exe", ".cmd", ".bat"} {
		base = strings.TrimSuffix(base, suffix)
	}
	return base
}

func isShellEnvironmentAssignment(word string) bool {
	eq := strings.IndexByte(word, '=')
	if eq <= 0 {
		return false
	}
	for index, char := range word[:eq] {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || char == '_' || index > 0 && char >= '0' && char <= '9' {
			continue
		}
		return false
	}
	return true
}

func envOptionConsumesValue(option string) bool {
	option = strings.TrimSpace(option)
	if option == "" || option == "--" || strings.Contains(option, "=") {
		return false
	}
	switch option {
	case "-u", "-C", "-S", "--unset", "--chdir", "--argv0", "--split-string":
		return true
	default:
		return false
	}
}
