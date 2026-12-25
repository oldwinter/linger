package native

import (
	"slices"
	"strings"
	"unicode"
)

// MaxAntigravityDirectiveCommands caps the number of hoisted Antigravity
// slash commands prepended to a single ACP prompt.
const MaxAntigravityDirectiveCommands = 8

// RuntimeDirectives carries structured, explicit slash-command directives for
// an Operation so the Local Daemon can hoist runtime-native commands (such as
// Antigravity `/goal`, `/plan`, `/grill-me`) without parsing natural-language
// prose.
type RuntimeDirectives struct {
	Runtime    string   `json:"runtime,omitempty"`
	Commands   []string `json:"commands,omitempty"`
	PromptBody string   `json:"prompt_body,omitempty"`
}

// Clone returns a deep copy of d, or nil when d is nil.
func (d *RuntimeDirectives) Clone() *RuntimeDirectives {
	if d == nil {
		return nil
	}
	return &RuntimeDirectives{
		Runtime:    d.Runtime,
		Commands:   slices.Clone(d.Commands),
		PromptBody: d.PromptBody,
	}
}

const antigravityGoalModeNote = "Goal mode note: while working toward the goal, send intermediate progress updates to the room with `--continuing` when appropriate. Once all verification criteria are satisfied (or if cancelled), deliver the final user-facing summary message to the room without `--continuing`."

// isLeadingSlashCommandToken reports whether token is a slash-command token
// (`^/[A-Za-z0-9][A-Za-z0-9_-]*$` with no interior `/`). Genuine filesystem
// paths such as `/etc/hosts` contain a second `/` and return false.
func isLeadingSlashCommandToken(token string) bool {
	if len(token) < 2 || token[0] != '/' {
		return false
	}
	if strings.IndexByte(token[1:], '/') >= 0 {
		return false
	}
	return acpCommandNamePattern.MatchString(strings.ToLower(token[1:]))
}

// sanitizeAntigravityDirectivePromptBody trims surrounding whitespace and
// strips any consecutive leading slash-command tokens (separated by spaces or
// newlines) so PromptBody cannot smuggle extra chained commands such as
// `/usage` or an untracked `/goal` onto the byte-0 directive prefix, while
// preserving genuine filesystem paths like `/etc/hosts`.
func sanitizeAntigravityDirectivePromptBody(raw string) string {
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

// applyAntigravityDirectives hoists validated Antigravity slash commands to
// byte 0 of the ACP session/prompt text block after all LingerX context frames
// have already been assembled into prompt.
//
// `/usage` is explicitly excluded because agy 1.6.4 ACP hangs waiting for a
// JSON-RPC response after emitting text and consumes 0 tokens.
func applyAntigravityDirectives(prompt string, dir *RuntimeDirectives) (finalPrompt string, goalActive bool, applied []string) {
	if dir == nil || len(dir.Commands) == 0 {
		return prompt, false, nil
	}
	targetRuntime := strings.TrimSpace(dir.Runtime)
	if targetRuntime != "" && !strings.EqualFold(targetRuntime, "antigravity") {
		return prompt, false, nil
	}
	limit := min(len(dir.Commands), MaxAntigravityDirectiveCommands)
	seen := make(map[string]struct{}, limit)
	applied = make([]string, 0, limit)
	for _, raw := range dir.Commands {
		if len(applied) >= MaxAntigravityDirectiveCommands {
			break
		}
		name, ok := normalizeACPCommandName(raw)
		if !ok || name == "usage" {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		applied = append(applied, name)
	}
	if len(applied) == 0 {
		return prompt, false, nil
	}

	var prefixBuilder strings.Builder
	for i, name := range applied {
		if i > 0 {
			prefixBuilder.WriteByte(' ')
		}
		prefixBuilder.WriteByte('/')
		prefixBuilder.WriteString(name)
	}
	prefix := prefixBuilder.String()

	body := sanitizeAntigravityDirectivePromptBody(dir.PromptBody)
	header := prefix
	if body != "" {
		header = prefix + " " + body
	}
	if strings.TrimSpace(prompt) != "" {
		finalPrompt = header + "\n\n" + prompt
	} else {
		finalPrompt = header
	}

	goalActive = slices.Contains(applied, "goal")
	if goalActive {
		finalPrompt += "\n\n" + antigravityGoalModeNote
	}
	return finalPrompt, goalActive, applied
}

// antigravityStopHookActive determines whether LingerX's StopHook should treat
// a Stop callback as a re-entry.
//
// In non-goal turns, agy emits continuationActive: false even on re-entry, so
// ExecutionNum > 0 and local turn state (alreadyBlocked) both guard against
// repeat blocking.
//
// In Goal Mode (goalActive == true), agy's internal Goal Stop Hook drives
// multiple continuations that push ExecutionNum > 0 (and may set
// ContinuationActive). Suppressing LingerX's room-reply-guard on ExecutionNum > 0
// would risk a silent finish without a final room message when the goal settles.
// Goal Mode therefore derives stopHookActive strictly from alreadyBlocked
// (t.stopHookBlocked), ensuring room-reply-guard runs once when the goal ends
// while preserving the hard max-1-block invariant.
func antigravityStopHookActive(req AntigravityHookRequest, goalActive, alreadyBlocked bool) bool {
	if goalActive {
		return alreadyBlocked
	}
	return req.ContinuationActive || req.ExecutionNum > 0 || alreadyBlocked
}

// allowDirectiveZeroTokenCompletion reports whether a turn with explicitly
// applied Antigravity directives legitimately completed with zero token usage
// and no tool/reasoning activity (for example a slash command handled natively
// by agy that replies cleanly with end_turn and non-empty text). Any empty
// output, non-end_turn stop reason, inline warning chunk, or ACP log executor
// error remains a failure so genuine auth/quota/upstream errors are preserved.
func allowDirectiveZeroTokenCompletion(
	appliedDirectives []string,
	stopReason string,
	output string,
	lastMessageChunk string,
	acpLogErr string,
) bool {
	if len(appliedDirectives) == 0 || stopReason != "end_turn" {
		return false
	}
	if strings.TrimSpace(output) == "" {
		return false
	}
	if acpLogErr != "" {
		return false
	}
	if antigravityInlineWarningChunk(lastMessageChunk) != "" || antigravityInlineWarningChunk(output) != "" {
		return false
	}
	return true
}
