// Package shellinput identifies the shell command sources shared by the
// permission reviewer and the local risk classifier.
package shellinput

import (
	"encoding/json"
	"slices"
	"strings"
)

var keySeparators = strings.NewReplacer("_", "", "-", "", " ", "")

func IsTool(canonical string) bool {
	switch canonical {
	case "bash", "sh", "zsh", "shell", "powershell", "pwsh", "runcommand", "executecommand",
		"execcommand", "shellcommand", "runshell", "runshellcommand", "executeshellcommand",
		"shellexec", "exec", "execute", "terminal":
		return true
	}
	return strings.HasSuffix(canonical, "runcommand")
}

// Parse keeps every command for privacy checks, even on malformed or
// conflicting inputs. Only one unambiguous command can qualify for local allow.
func Parse(command, input string) (commands []string, cwd string, valid bool) {
	add := func(s string) {
		if s = strings.TrimSpace(s); s != "" && !slices.Contains(commands, s) {
			commands = append(commands, s)
		}
	}
	add(command)
	if strings.TrimSpace(input) == "" {
		return commands, "", len(commands) == 1
	}
	var payload map[string]any
	if json.Unmarshal([]byte(input), &payload) != nil || payload == nil {
		add(input)
		return commands, "", false
	}
	valid = true
	for key, value := range payload {
		if value == nil {
			continue
		}
		s, ok := value.(string)
		key = strings.ToLower(strings.TrimSpace(key))
		switch keySeparators.Replace(key) {
		case "command", "commandline", "cmd", "script", "shellcommand":
			valid = valid && ok
			add(s)
		case "cwd", "workdir", "workingdirectory":
			s = strings.TrimSpace(s)
			valid = valid && ok && (cwd == "" || s == "" || s == cwd)
			if s != "" {
				cwd = s
			}
		}
	}
	return commands, cwd, valid && len(commands) == 1
}
