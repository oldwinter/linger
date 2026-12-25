package native

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
)

// RuntimeCommandInput describes optional argument hints for an ACP slash command.
type RuntimeCommandInput struct {
	Hint string `json:"hint,omitempty"`
}

// RuntimeCommand describes one slash command advertised by an ACP Runtime via
// `available_commands_update`.
type RuntimeCommand struct {
	Name        string               `json:"name"`
	Description string               `json:"description,omitempty"`
	Input       *RuntimeCommandInput `json:"input,omitempty"`
}

var acpCommandNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

// normalizeACPCommandName trims whitespace, removes at most one leading '/',
// lowercases the result, and validates it against ^[a-z0-9][a-z0-9_-]*$.
func normalizeACPCommandName(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimPrefix(trimmed, "/")
	normalized := strings.ToLower(trimmed)
	if !acpCommandNamePattern.MatchString(normalized) {
		return "", false
	}
	return normalized, true
}

type rawACPCommand struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Input       *struct {
		Hint string `json:"hint"`
	} `json:"input"`
}

// parseACPAvailableCommands parses either a JSON array of ACP command objects
// (`availableCommands`) or an ACP `available_commands_update` update object
// containing `availableCommands`. Invalid entries are dropped, names are
// normalized (single optional leading '/' stripped, lowercased), and duplicates
// are removed while preserving first-seen order.
func parseACPAvailableCommands(raw json.RawMessage) []RuntimeCommand {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	var entries []rawACPCommand
	switch trimmed[0] {
	case '[':
		if err := json.Unmarshal(trimmed, &entries); err != nil {
			return nil
		}
	case '{':
		var envelope struct {
			AvailableCommands json.RawMessage `json:"availableCommands"`
		}
		if err := json.Unmarshal(trimmed, &envelope); err != nil {
			return nil
		}
		return parseACPAvailableCommands(envelope.AvailableCommands)
	default:
		return nil
	}
	if len(entries) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(entries))
	commands := make([]RuntimeCommand, 0, len(entries))
	for _, entry := range entries {
		name, ok := normalizeACPCommandName(entry.Name)
		if !ok {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		cmd := RuntimeCommand{
			Name:        name,
			Description: strings.TrimSpace(entry.Description),
		}
		if entry.Input != nil {
			if hint := strings.TrimSpace(entry.Input.Hint); hint != "" {
				cmd.Input = &RuntimeCommandInput{Hint: hint}
			}
		}
		commands = append(commands, cmd)
	}
	if len(commands) == 0 {
		return nil
	}
	return commands
}

// CloneRuntimeCommands returns a deep copy of commands so callers do not alias
// shared command slices or input hint pointers.
func CloneRuntimeCommands(commands []RuntimeCommand) []RuntimeCommand {
	if len(commands) == 0 {
		return nil
	}
	cloned := make([]RuntimeCommand, len(commands))
	for i, cmd := range commands {
		cloned[i] = cmd
		if cmd.Input != nil {
			inputCopy := *cmd.Input
			cloned[i].Input = &inputCopy
		}
	}
	return cloned
}
