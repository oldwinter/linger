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

	if file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), ""); err == nil {
		found := false
		syntax.Walk(file, func(node syntax.Node) bool {
			call, ok := node.(*syntax.CallExpr)
			if !ok || len(call.Args) == 0 {
				return true
			}
			words := make([]string, 0, len(call.Args))
			for _, arg := range call.Args {
				word, _ := literalBashWord(arg)
				words = append(words, word)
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
				if strings.HasPrefix(option, "-") {
					index++
					if index < len(words) && !strings.HasPrefix(strings.TrimSpace(words[index]), "-") {
						index++
					}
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
