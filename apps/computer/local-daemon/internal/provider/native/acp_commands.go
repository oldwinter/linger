package native

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
)

const (
	// MaxACPAvailableCommands caps the number of ACP slash commands retained from
	// one available_commands_update payload or serialized in DiagnosticsJSON.
	MaxACPAvailableCommands = 128

	// MaxACPCommandNameLen caps the byte length of a normalized ACP command slug.
	MaxACPCommandNameLen = 64

	// MaxACPCommandDescriptionRunes caps the rune length of an ACP command description.
	MaxACPCommandDescriptionRunes = 240

	// MaxACPCommandHintRunes caps the rune length of an ACP command input hint.
	MaxACPCommandHintRunes = 160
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
// lowercases the result, and validates length <= MaxACPCommandNameLen against
// ^[a-z0-9][a-z0-9_-]*$.
func normalizeACPCommandName(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimPrefix(trimmed, "/")
	normalized := strings.ToLower(trimmed)
	if len(normalized) == 0 || len(normalized) > MaxACPCommandNameLen {
		return "", false
	}
	if !acpCommandNamePattern.MatchString(normalized) {
		return "", false
	}
	return normalized, true
}

// stripANSIEscapes removes ANSI CSI, OSC, and 2-byte ESC sequences in O(n).
func stripANSIEscapes(s string) string {
	if !strings.ContainsRune(s, '\x1b') {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); {
		if s[i] != '\x1b' {
			b.WriteByte(s[i])
			i++
			continue
		}
		if i+1 >= len(s) {
			break
		}
		next := s[i+1]
		switch {
		case next == '[':
			// CSI sequence: ESC '[' parameter bytes (0x30-0x3F), intermediate bytes (0x20-0x2F), final byte (0x40-0x7E).
			j := i + 2
			for j < len(s) && s[j] >= 0x30 && s[j] <= 0x3f {
				j++
			}
			for j < len(s) && s[j] >= 0x20 && s[j] <= 0x2f {
				j++
			}
			if j < len(s) && s[j] >= 0x40 && s[j] <= 0x7e {
				j++
			}
			i = j
		case next == ']':
			// OSC sequence: ESC ']' ... terminated by BEL (0x07) or ST (ESC '\\').
			j := i + 2
			for j < len(s) {
				if s[j] == '\x07' {
					j++
					break
				}
				if s[j] == '\x1b' && j+1 < len(s) && s[j+1] == '\\' {
					j += 2
					break
				}
				j++
			}
			i = j
		case next >= 0x40 && next <= 0x5f:
			// Two-byte Fe escape sequence.
			i += 2
		default:
			// Bare ESC.
			i++
		}
	}
	return b.String()
}

// sanitizeACPCommandText strips ANSI escape sequences and ASCII/Unicode control
// characters, collapses whitespace/newlines into single spaces, and truncates to
// at most maxRunes runes.
func sanitizeACPCommandText(raw string, maxRunes int) string {
	if maxRunes <= 0 || raw == "" {
		return ""
	}
	cleaned := stripANSIEscapes(raw)
	var b strings.Builder
	runeCount := 0
	pendingSpace := false
	for _, r := range cleaned {
		switch {
		case r == '\r' || r == '\n' || r == '\t' || unicode.IsSpace(r):
			if runeCount > 0 {
				pendingSpace = true
			}
		case r < 0x20 || r == 0x7f || unicode.IsControl(r):
			continue
		default:
			if pendingSpace {
				if runeCount+1 >= maxRunes {
					// Do not emit a trailing space right before hitting maxRunes.
					return b.String()
				}
				b.WriteByte(' ')
				runeCount++
				pendingSpace = false
			}
			if runeCount >= maxRunes {
				return b.String()
			}
			b.WriteRune(r)
			runeCount++
		}
	}
	return b.String()
}

type rawACPCommand struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Input       *struct {
		Hint string `json:"hint"`
	} `json:"input"`
}

// parseACPAvailableCommands parses either a JSON array of ACP command objects
// (`availableCommands`) or a single-level ACP `available_commands_update`
// object containing an `availableCommands` JSON array. Nested object envelopes
// are rejected without recursion. Invalid entries are dropped, names are
// normalized and length-bounded, descriptions and hints are stripped of ANSI
// and control characters and rune-bounded, duplicates are removed preserving
// first-seen order, and total commands are capped at MaxACPAvailableCommands.
func parseACPAvailableCommands(raw json.RawMessage) []RuntimeCommand {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] == '{' {
		var envelope struct {
			AvailableCommands json.RawMessage `json:"availableCommands"`
		}
		if err := json.Unmarshal(trimmed, &envelope); err != nil {
			return nil
		}
		inner := bytes.TrimSpace(envelope.AvailableCommands)
		if len(inner) == 0 || inner[0] != '[' {
			return nil
		}
		trimmed = inner
	}
	if trimmed[0] != '[' {
		return nil
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(trimmed, &entries); err != nil {
		return nil
	}
	if len(entries) == 0 {
		return nil
	}
	limit := min(len(entries), MaxACPAvailableCommands)
	seen := make(map[string]struct{}, limit)
	commands := make([]RuntimeCommand, 0, limit)
	for _, rawEntry := range entries {
		if len(commands) >= MaxACPAvailableCommands {
			break
		}
		var entry rawACPCommand
		if err := json.Unmarshal(rawEntry, &entry); err != nil {
			continue
		}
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
			Description: sanitizeACPCommandText(entry.Description, MaxACPCommandDescriptionRunes),
		}
		if entry.Input != nil {
			if hint := sanitizeACPCommandText(entry.Input.Hint, MaxACPCommandHintRunes); hint != "" {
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

// SanitizeRuntimeCommands returns a fresh slice of commands with optional text
// transformation (such as secret redaction), control-character and ANSI
// stripping, deduplication, and all ACP command bounds enforced. It never
// mutates the caller's slice.
func SanitizeRuntimeCommands(commands []RuntimeCommand, transform func(string) string) []RuntimeCommand {
	if len(commands) == 0 {
		return nil
	}
	limit := min(len(commands), MaxACPAvailableCommands)
	seen := make(map[string]struct{}, limit)
	sanitized := make([]RuntimeCommand, 0, limit)
	for _, entry := range commands {
		if len(sanitized) >= MaxACPAvailableCommands {
			break
		}
		name, ok := normalizeACPCommandName(entry.Name)
		if !ok {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		desc := entry.Description
		if transform != nil && desc != "" {
			desc = transform(desc)
		}
		cmd := RuntimeCommand{
			Name:        name,
			Description: sanitizeACPCommandText(desc, MaxACPCommandDescriptionRunes),
		}
		if entry.Input != nil {
			hint := entry.Input.Hint
			if transform != nil && hint != "" {
				hint = transform(hint)
			}
			if cleanHint := sanitizeACPCommandText(hint, MaxACPCommandHintRunes); cleanHint != "" {
				cmd.Input = &RuntimeCommandInput{Hint: cleanHint}
			}
		}
		sanitized = append(sanitized, cmd)
	}
	if len(sanitized) == 0 {
		return nil
	}
	return sanitized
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
