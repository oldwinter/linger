package agentruntimestate

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	// MaxRuntimeCommands bounds the number of slash commands persisted or
	// projected per Runtime diagnostic entry, aligned with Local Daemon PR #2260.
	MaxRuntimeCommands = 128
	// MaxRuntimeDirectiveCommands bounds the number of slash commands attached
	// to a single Human Message.
	MaxRuntimeDirectiveCommands = 8
	// MaxRuntimeCommandNameRunes bounds a normalized slash command slug.
	MaxRuntimeCommandNameRunes = 64
	// MaxRuntimeCommandDescriptionRunes bounds a Runtime command description.
	MaxRuntimeCommandDescriptionRunes = 240
	// MaxRuntimeCommandHintRunes bounds a Runtime command input hint.
	MaxRuntimeCommandHintRunes = 160
	// MaxRuntimeDirectivePromptBodyRunes bounds a RuntimeDirectives prompt body.
	MaxRuntimeDirectivePromptBodyRunes = 50000
	// MaxGoalObjectiveRunes bounds the public objective summary carried in GoalState.
	MaxGoalObjectiveRunes = 2000
)

var (
	runtimeCommandNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

	// ErrInvalidRuntimeDirectives reports malformed or disallowed runtime_directives.
	ErrInvalidRuntimeDirectives = errors.New("runtime_directives is invalid")
)

// RuntimeCommandInput describes optional argument hints for an ACP slash command.
type RuntimeCommandInput struct {
	Hint string `json:"hint,omitempty"`
}

// RuntimeCommand describes one slash command advertised by an ACP Runtime.
type RuntimeCommand struct {
	Name        string               `json:"name"`
	Description string               `json:"description,omitempty"`
	Input       *RuntimeCommandInput `json:"input,omitempty"`
}

// RuntimeDirectives carries structured, explicit slash-command directives for
// an Agent Run so runtimes such as Antigravity can hoist native commands
// without parsing natural-language prose.
type RuntimeDirectives struct {
	Runtime    string   `json:"runtime,omitempty"`
	Commands   []string `json:"commands"`
	PromptBody string   `json:"prompt_body,omitempty"`
}

// GoalState describes the structured lifecycle state of a Goal Run.
type GoalState struct {
	Status    string `json:"status"`
	Objective string `json:"objective,omitempty"`
	StartedAt string `json:"started_at,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

// NormalizeRuntimeCommandName trims whitespace, strips at most one leading '/',
// lowercases the result, and checks ^[a-z0-9][a-z0-9_-]*$ within the length cap.
func NormalizeRuntimeCommandName(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimPrefix(trimmed, "/")
	normalized := strings.ToLower(trimmed)
	if len(normalized) == 0 || len(normalized) > MaxRuntimeCommandNameRunes {
		return "", false
	}
	if !runtimeCommandNamePattern.MatchString(normalized) {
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

// sanitizeRuntimeCommandText strips ANSI escape sequences, redacts host paths
// and embedded secrets, removes ASCII/Unicode control characters (< 0x20, 0x7f,
// or unicode.IsControl), collapses newlines/tabs/whitespace to single spaces,
// and truncates to maxRunes runes.
func sanitizeRuntimeCommandText(raw string, maxRunes int) string {
	if maxRunes <= 0 || raw == "" {
		return ""
	}
	cleaned := RedactRoutineRunText(stripANSIEscapes(raw))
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

// isLeadingSlashCommandToken reports whether token is a slash-command token
// (`^/[A-Za-z0-9][A-Za-z0-9_-]*$` with no interior `/`). Genuine filesystem
// paths such as `/etc/hosts` contain a second `/` and return false.
// No 64-char upper bound is applied so overlong leading `/<slug>` tokens cannot
// halt stripping and smuggle trailing `/usage` tokens, matching Local Daemon PR #2260.
func isLeadingSlashCommandToken(token string) bool {
	if len(token) < 2 || token[0] != '/' {
		return false
	}
	if strings.IndexByte(token[1:], '/') >= 0 {
		return false
	}
	return runtimeCommandNamePattern.MatchString(strings.ToLower(token[1:]))
}

// SanitizeRuntimeDirectivePromptBody trims surrounding whitespace and strips
// any consecutive leading slash-command tokens (separated by spaces or
// newlines) so prompt_body cannot smuggle extra commands such as `/usage` or
// an untracked `/goal` onto the byte-0 directive prefix, while preserving
// genuine filesystem paths like `/etc/hosts` and internal newlines.
func SanitizeRuntimeDirectivePromptBody(raw string) string {
	rest := strings.TrimSpace(raw)
	for len(rest) > 0 && rest[0] == '/' {
		idx := strings.IndexFunc(rest, unicode.IsSpace)
		var token, after string
		if idx < 0 {
			token = rest
		} else {
			token = rest[:idx]
			after = strings.TrimLeftFunc(rest[idx:], unicode.IsSpace)
		}
		if !isLeadingSlashCommandToken(token) {
			break
		}
		rest = after
	}
	return rest
}

// NormalizeRuntimeCommands validates, deduplicates (preserving first-seen order),
// sanitizes and bounds descriptions and input hints (stripping ANSI/control
// chars and collapsing whitespace), and caps raw commands at MaxRuntimeCommands.
// Invalid entries are dropped; nil is returned when no valid commands remain.
func NormalizeRuntimeCommands(raw []RuntimeCommand) []RuntimeCommand {
	if len(raw) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, min(len(raw), MaxRuntimeCommands))
	commands := make([]RuntimeCommand, 0, min(len(raw), MaxRuntimeCommands))
	for _, entry := range raw {
		if len(commands) >= MaxRuntimeCommands {
			break
		}
		name, ok := NormalizeRuntimeCommandName(entry.Name)
		if !ok {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		cmd := RuntimeCommand{
			Name:        name,
			Description: sanitizeRuntimeCommandText(entry.Description, MaxRuntimeCommandDescriptionRunes),
		}
		if entry.Input != nil {
			if hint := sanitizeRuntimeCommandText(entry.Input.Hint, MaxRuntimeCommandHintRunes); hint != "" {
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

// NormalizeRuntimeDiagnosticsCommands validates that raw is a JSON array and
// normalizes any available_commands field present on each diagnostic entry.
// Malformed or empty available_commands fields are omitted rather than failing
// unrelated runtime diagnostics ingestion.
func NormalizeRuntimeDiagnosticsCommands(raw json.RawMessage) ([]byte, error) {
	if len(raw) == 0 {
		return nil, ErrInvalid
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, ErrInvalid
	}
	normalized := make([]any, 0, len(entries))
	for _, entry := range entries {
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(entry, &obj); err != nil || obj == nil {
			var fallback any
			if err := json.Unmarshal(entry, &fallback); err != nil {
				return nil, ErrInvalid
			}
			normalized = append(normalized, fallback)
			continue
		}
		if rawCommands, exists := obj["available_commands"]; exists {
			var parsed []RuntimeCommand
			if err := json.Unmarshal(rawCommands, &parsed); err != nil {
				delete(obj, "available_commands")
			} else if clean := NormalizeRuntimeCommands(parsed); len(clean) == 0 {
				delete(obj, "available_commands")
			} else {
				encoded, err := json.Marshal(clean)
				if err != nil {
					return nil, ErrInvalid
				}
				obj["available_commands"] = encoded
			}
		}
		out := make(map[string]any, len(obj))
		for key, value := range obj {
			var decoded any
			if err := json.Unmarshal(value, &decoded); err != nil {
				return nil, ErrInvalid
			}
			out[key] = decoded
		}
		normalized = append(normalized, out)
	}
	canonical, err := canonicalJSON(normalized)
	if err != nil {
		return nil, ErrInvalid
	}
	return canonical, nil
}

// NormalizeRuntimeDirectives validates and normalizes user-submitted
// RuntimeDirectives. It requires 1..MaxRuntimeDirectiveCommands valid command
// slugs (stripping at most one leading '/' and lowercasing), defensively
// blocks "usage" (which hangs agy ACP session/prompt), deduplicates while
// preserving order, trims prompt_body (preserving internal newlines), and
// strips consecutive leading slash-command tokens while preserving real paths.
func NormalizeRuntimeDirectives(raw *httpapi.RuntimeDirectives) (*RuntimeDirectives, error) {
	if raw == nil {
		return nil, nil
	}
	if len(raw.Commands) == 0 || len(raw.Commands) > MaxRuntimeDirectiveCommands {
		return nil, ErrInvalidRuntimeDirectives
	}
	seen := make(map[string]struct{}, len(raw.Commands))
	commands := make([]string, 0, len(raw.Commands))
	for _, candidate := range raw.Commands {
		name, ok := NormalizeRuntimeCommandName(candidate)
		if !ok || name == "usage" {
			return nil, ErrInvalidRuntimeDirectives
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		commands = append(commands, name)
	}
	if len(commands) == 0 {
		return nil, ErrInvalidRuntimeDirectives
	}
	result := &RuntimeDirectives{
		Commands: commands,
	}
	if raw.Runtime != nil {
		runtimeName := strings.ToLower(strings.TrimSpace(*raw.Runtime))
		if runtimeName != "" {
			if len(runtimeName) > MaxRuntimeCommandNameRunes || !runtimeCommandNamePattern.MatchString(runtimeName) {
				return nil, ErrInvalidRuntimeDirectives
			}
			result.Runtime = runtimeName
		}
	}
	if raw.PromptBody != nil {
		body := *raw.PromptBody
		if !utf8.ValidString(body) || strings.ContainsRune(body, 0) || utf8.RuneCountInString(body) > MaxRuntimeDirectivePromptBodyRunes {
			return nil, ErrInvalidRuntimeDirectives
		}
		result.PromptBody = SanitizeRuntimeDirectivePromptBody(body)
	}
	return result, nil
}

// NormalizeGoalState validates and normalizes a GoalState payload offered on a
// status.changed presentation event.
func NormalizeGoalState(raw *GoalState) (*GoalState, error) {
	if raw == nil {
		return nil, nil
	}
	if !httpapi.GoalStateStatus(raw.Status).Valid() {
		return nil, ErrInvalid
	}
	if !utf8.ValidString(raw.Objective) || strings.ContainsRune(raw.Objective, 0) {
		return nil, ErrInvalid
	}
	objective := sanitizeRuntimeCommandText(raw.Objective, MaxGoalObjectiveRunes)
	startedAt, err := normalizeOptionalRFC3339(raw.StartedAt)
	if err != nil {
		return nil, ErrInvalid
	}
	updatedAt, err := normalizeOptionalRFC3339(raw.UpdatedAt)
	if err != nil {
		return nil, ErrInvalid
	}
	return &GoalState{
		Status:    raw.Status,
		Objective: objective,
		StartedAt: startedAt,
		UpdatedAt: updatedAt,
	}, nil
}

func normalizeOptionalRFC3339(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	parsed, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return "", err
	}
	return parsed.UTC().Format(time.RFC3339Nano), nil
}

// ResolveTerminalGoalState converts a persisted GoalState into its terminal
// state when a Run stops. On clean completion it preserves already-terminal
// states (such as a soft-cancelled Goal Run) and transitions active -> completed;
// on failure or cancellation it coerces both active and prematurely-published
// completed states to cancelled.
func ResolveTerminalGoalState(prior *GoalState, intent string, now time.Time) *GoalState {
	if prior == nil {
		return nil
	}
	resolved := *prior
	if intent == "complete" {
		if resolved.Status == string(httpapi.GoalStateStatusActive) {
			resolved.Status = string(httpapi.GoalStateStatusCompleted)
			if !now.IsZero() {
				resolved.UpdatedAt = now.UTC().Format(time.RFC3339Nano)
			}
		}
	} else if resolved.Status == string(httpapi.GoalStateStatusActive) || resolved.Status == string(httpapi.GoalStateStatusCompleted) {
		resolved.Status = string(httpapi.GoalStateStatusCancelled)
		if !now.IsZero() {
			resolved.UpdatedAt = now.UTC().Format(time.RFC3339Nano)
		}
	}
	return &resolved
}

// ExtractGoalStateFromEventPayload decodes goal_state from a persisted
// status.changed event payload and projects it into the public GoalState model,
// reconciling active states (and prematurely-published completed states on
// failed/canceled Runs) against terminal Run status when needed.
func ExtractGoalStateFromEventPayload(raw json.RawMessage, runStatus string, finishedAt pgtype.Timestamptz) *httpapi.GoalState {
	if len(raw) == 0 {
		return nil
	}
	var envelope struct {
		GoalState *GoalState `json:"goal_state"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil || envelope.GoalState == nil {
		return nil
	}
	normalized, err := NormalizeGoalState(envelope.GoalState)
	if err != nil || normalized == nil {
		return nil
	}
	switch runStatus {
	case "succeeded":
		if normalized.Status == string(httpapi.GoalStateStatusActive) {
			normalized.Status = string(httpapi.GoalStateStatusCompleted)
			if finishedAt.Valid {
				normalized.UpdatedAt = finishedAt.Time.UTC().Format(time.RFC3339Nano)
			}
		}
	case "failed", "canceled":
		if normalized.Status == string(httpapi.GoalStateStatusActive) || normalized.Status == string(httpapi.GoalStateStatusCompleted) {
			normalized.Status = string(httpapi.GoalStateStatusCancelled)
			if finishedAt.Valid {
				normalized.UpdatedAt = finishedAt.Time.UTC().Format(time.RFC3339Nano)
			}
		}
	}
	model := &httpapi.GoalState{
		Status: httpapi.GoalStateStatus(normalized.Status),
	}
	if normalized.Objective != "" {
		objective := normalized.Objective
		model.Objective = &objective
	}
	if normalized.StartedAt != "" {
		if ts, err := time.Parse(time.RFC3339Nano, normalized.StartedAt); err == nil {
			utc := ts.UTC()
			model.StartedAt = &utc
		}
	}
	if normalized.UpdatedAt != "" {
		if ts, err := time.Parse(time.RFC3339Nano, normalized.UpdatedAt); err == nil {
			utc := ts.UTC()
			model.UpdatedAt = &utc
		}
	}
	return model
}
