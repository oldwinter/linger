package reminder

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/mail"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/secguard-go/fence"
)

const (
	// MaxEventRulesPerRoutine caps the number of `--on` rules attached to one
	// persistent event_listener Routine.
	MaxEventRulesPerRoutine = 8
	// MaxFoldedEventsPerRun caps how many follow-up events with the same fold
	// key can be folded into one in-flight running RoutineRun.
	MaxFoldedEventsPerRun = 20
	// MaxEventRuleContainsRunes caps the length of a rule's `contains` filter.
	MaxEventRuleContainsRunes = 512
	// MaxEventRuleListItems caps items in `in`, `from`, or `except` lists.
	MaxEventRuleListItems = 16
	// MaxEventListenerContextRunes enforces the strict UTF-8 rune ceiling for
	// untrusted event context injected into an Agent execution.
	MaxEventListenerContextRunes = 4096
	maxEventRuleScopeRunes       = 200
	maxEventRuleActorRunes       = 128
	maxEventRuleLabelRunes       = 128
	maxEventRuleProjectRunes     = 200
	maxEventRuleSubjectRunes     = 512
	maxEventRuleWebhookIDRunes   = 128
	maxFoldKeyRunes              = 512
)

// EventRule is one structured persistent listener trigger rule (`--on`).
// Multiple rules on one Routine are evaluated as OR; filters inside a single
// rule are evaluated as AND.
type EventRule struct {
	Source    string   `json:"source"`
	Event     string   `json:"event"`
	In        []string `json:"in,omitempty"`
	Subject   string   `json:"subject,omitempty"`
	Contains  string   `json:"contains,omitempty"`
	From      []string `json:"from,omitempty"`
	Except    []string `json:"except,omitempty"`
	Label     string   `json:"label,omitempty"`
	Project   string   `json:"project,omitempty"`
	WebhookID string   `json:"webhook_id,omitempty"`
	On        string   `json:"on,omitempty"`
}

// EventListenerEvent is the normalized inbound event evaluated against
// persistent `event_listener` Routines.
type EventListenerEvent struct {
	TenantID          string
	OwnerActorID      string
	Grant             *GrantReference
	ComputerID        string
	WebhookEndpointID string
	EventID           string
	Source            string
	Event             string
	Events            []string
	Scope             string
	AltScopes         []string
	Subject           string
	AltSubjects       []string
	Title             string
	Text              string
	Summary           string
	ActorKind         string
	ActorID           string
	ActorHandle       string
	ActorDisplayName  string
	ActorEmail        string
	IsSelfActor       bool
	WorkspaceID       string
	Reaction          string
	IsOnMine          bool
	TargetAuthorID    string
	TargetBotID       string
	Label             string
	Labels            []string
	Project           string
	ProjectID         string
	ProjectSlug       string
	AssigneeID        string
	AssigneeName      string
	AssigneeEmail     string
	Conclusion        string
	FoldKey           string
}

// EventListenerTriggerResult reports one persistent event_listener Routine
// action taken for an inbound event (new run, folded follow-up, idempotent
// replay, or throttled fold-cap skip).
type EventListenerTriggerResult struct {
	RoutineID        string
	RoomID           string
	RunID            string
	MessageID        string
	RoomSeq          int64
	Folded           bool
	FoldedEventCount int
	FoldCapReached   bool
	Skipped          bool
	AlreadyProcessed bool
}

// OwnerExternalIdentity carries one verified owner or bot identity on an
// external connector or channel binding used to enforce anti-self-triggering,
// anti-bot-loop isolation, and `github.pr_opened from=me`.
type OwnerExternalIdentity struct {
	Provider      string
	ConnectionID  string
	WorkspaceID   string
	RemoteUserID  string
	IdentityLabel string
	PrincipalKey  string
	BotID         string
	BotHandle     string
	// AntiSelfOnly marks bot bindings present only because another owner's
	// Agent shares a Room with an active event_listener. They participate in
	// anti-bot-loop suppression but NEVER satisfy owner-self or `on=mine`.
	AntiSelfOnly bool
}

// EventListenerEventOption describes one canonical event under a source.
type EventListenerEventOption struct {
	Event       string
	Description string
}

// EventListenerSourceSpec describes one wired persistent listener event source
// for both validation and `trigger-options`.
type EventListenerSourceSpec struct {
	Source      string
	Description string
	Events      []EventListenerEventOption
	FilterKeys  []string
}

var linearEventAliases = map[string]string{
	"issue.create":   "issue_created",
	"issue.update":   "issue_updated",
	"issue.remove":   "issue_removed",
	"comment.create": "comment_created",
	"comment.update": "comment_updated",
	"comment.remove": "comment_removed",
}

// EventListenerCatalog returns the canonical wired persistent event listener
// sources, their supported events, and supported filter keys.
func EventListenerCatalog() []EventListenerSourceSpec {
	return []EventListenerSourceSpec{
		{
			Source:      "github",
			Description: "GitHub repository, pull request, issue, CI, deployment, security alert, and workflow events delivered via inbound GitHub webhook.",
			FilterKeys:  []string{"in", "subject", "contains", "from", "except", "label"},
			Events: []EventListenerEventOption{
				{Event: "ci_finished", Description: "A single check_run completed or a CI run finished with a non-conclusive result."},
				{Event: "ci_passed", Description: "A check_suite, workflow_run, or commit status succeeded."},
				{Event: "ci_failed", Description: "A CI check or workflow failed."},
				{Event: "pr_conflicted", Description: "A pull request became conflicted with its base branch."},
				{Event: "pr_merged", Description: "A pull request was merged."},
				{Event: "pr_closed", Description: "A pull request was closed without merge."},
				{Event: "review", Description: "A pull request review was submitted or dismissed."},
				{Event: "review_comment", Description: "An inline review comment was posted on a pull request."},
				{Event: "comment", Description: "An issue or pull request conversation comment was posted."},
				{Event: "pr_pushed", Description: "New commits were pushed to a pull request head branch."},
				{Event: "issue_opened", Description: "A GitHub issue was opened."},
				{Event: "issue_closed", Description: "A GitHub issue was closed."},
				{Event: "pr_opened", Description: "A pull request was opened or reopened (explicitly supports from=me for the owner's own PRs)."},
				{Event: "pr_ready", Description: "A draft pull request was marked ready for review."},
				{Event: "labeled", Description: "A label was added to an issue or pull request (supports label=<name>)."},
				{Event: "mentioned", Description: "An actor was @mentioned in an issue, PR, or comment."},
				{Event: "review_requested", Description: "A reviewer was requested on a pull request."},
				{Event: "assigned", Description: "An assignee was added to an issue or pull request."},
				{Event: "deploy_finished", Description: "A deployment status reached a terminal state."},
				{Event: "security_alert", Description: "A repository security alert was created or reopened."},
				{Event: "workflow_finished", Description: "A GitHub Actions workflow run completed."},
			},
		},
		{
			Source:      "linear",
			Description: "Linear issue and comment events delivered via inbound Linear webhook.",
			FilterKeys:  []string{"in", "subject", "contains", "from", "except", "project", "label"},
			Events: []EventListenerEventOption{
				{Event: "assigned", Description: "Linear issue assigned to a user (supports in=<team>, project=<project>, subject=<issue>, label=<label>)."},
				{Event: "mentioned", Description: "Actor mentioned in a Linear issue description or comment."},
				{Event: "issue_created", Description: "Linear issue created (alias: issue.create)."},
				{Event: "issue_moved", Description: "Linear issue workflow state changed."},
				{Event: "issue_updated", Description: "Linear issue updated (alias: issue.update)."},
				{Event: "issue_removed", Description: "Linear issue removed (alias: issue.remove)."},
				{Event: "comment_created", Description: "Comment posted on a Linear issue (alias: comment.create)."},
				{Event: "comment_updated", Description: "Linear issue comment updated (alias: comment.update)."},
				{Event: "comment_removed", Description: "Linear issue comment removed (alias: comment.remove)."},
			},
		},
		{
			Source:      "webhook",
			Description: "Custom inbound HTTP webhook deliveries (standard, sentry, pagerduty, stripe, or fallback payloads).",
			FilterKeys:  []string{"webhook_id", "subject", "contains"},
			Events: []EventListenerEventOption{
				{Event: "call", Description: "Any verified inbound delivery on the matched webhook endpoint."},
			},
		},
		{
			Source:      "slack",
			Description: "Slack connector events routed from the connected Slack workspace.",
			FilterKeys:  []string{"in", "subject", "contains", "from", "except", "on"},
			Events: []EventListenerEventOption{
				{Event: "mention", Description: "Slack @mention in a monitored channel (wired via Slack app listener)."},
				{Event: "message", Description: "Slack message posted in a monitored channel or thread (supports in=<channel>, subject=<thread>, contains=, from=, except=)."},
				{Event: "reaction", Description: "Slack emoji reaction added to a message (supports on=mine for reactions on your own messages)."},
			},
		},
		{
			Source:      "gmail",
			Description: "Inbound Gmail messages delivered via the connected Gmail app listener.",
			FilterKeys:  []string{"subject", "contains", "from", "except"},
			Events: []EventListenerEventOption{
				{Event: "new_mail", Description: "New message received in the connected Gmail inbox."},
			},
		},
		{
			Source:      "outlook",
			Description: "Inbound Outlook Mail messages delivered via the connected Outlook app listener.",
			FilterKeys:  []string{"subject", "contains", "from", "except"},
			Events: []EventListenerEventOption{
				{Event: "new_mail", Description: "New message received in the connected Outlook inbox."},
			},
		},
		{
			Source:      "feishu_mail",
			Description: "Inbound Feishu Mail messages delivered via the connected Feishu Mail app listener.",
			FilterKeys:  []string{"subject", "contains", "from", "except"},
			Events: []EventListenerEventOption{
				{Event: "new_mail", Description: "New message received in the connected Feishu Mail inbox."},
			},
		},
		{
			Source:      "calendar",
			Description: "Google Calendar and Outlook Calendar event changes delivered via connected calendar app listeners.",
			FilterKeys:  []string{"subject", "contains", "from", "except"},
			Events: []EventListenerEventOption{
				{Event: "created", Description: "A calendar event was created."},
				{Event: "updated", Description: "A calendar event time, location, or description changed."},
				{Event: "cancelled", Description: "A calendar event was cancelled."},
			},
		},
	}
}

var eventListenerCatalogBySource = func() map[string]EventListenerSourceSpec {
	catalog := EventListenerCatalog()
	index := make(map[string]EventListenerSourceSpec, len(catalog))
	for _, spec := range catalog {
		index[spec.Source] = spec
	}
	return index
}()

var eventListenerAllowedEventsBySource = func() map[string]map[string]struct{} {
	out := make(map[string]map[string]struct{}, len(eventListenerCatalogBySource))
	for source, spec := range eventListenerCatalogBySource {
		events := make(map[string]struct{}, len(spec.Events))
		for _, opt := range spec.Events {
			events[opt.Event] = struct{}{}
		}
		out[source] = events
	}
	return out
}()

// NormalizeLinearEventKind maps Linear raw `<type>.<action>` names to canonical
// snake_case event names used by persistent event listeners.
func NormalizeLinearEventKind(raw string) string {
	norm := strings.ToLower(strings.TrimSpace(raw))
	if mapped, ok := linearEventAliases[norm]; ok {
		return mapped
	}
	return norm
}

// NormalizeEventRules validates and canonicalizes 1-8 persistent event rules.
func NormalizeEventRules(rules []EventRule) ([]EventRule, error) {
	if len(rules) < 1 || len(rules) > MaxEventRulesPerRoutine {
		return nil, fmt.Errorf("%w: event_rules must contain between 1 and %d rules", ErrEventRuleInvalid, MaxEventRulesPerRoutine)
	}
	out := make([]EventRule, 0, len(rules))
	for i, rule := range rules {
		normalized, err := NormalizeEventRule(rule)
		if err != nil {
			return nil, fmt.Errorf("%w: rule[%d]: %w", ErrEventRuleInvalid, i, err)
		}
		out = append(out, normalized)
	}
	return out, nil
}

// NormalizeEventRule validates and canonicalizes one EventRule.
func NormalizeEventRule(rule EventRule) (EventRule, error) {
	if strings.Contains(rule.WebhookID, "[redacted]") || strings.Contains(rule.Subject, "[redacted]") || strings.Contains(rule.Contains, "[redacted]") ||
		strings.Contains(rule.Label, "[redacted]") || strings.Contains(rule.Project, "[redacted]") || strings.Contains(rule.On, "[redacted]") {
		return EventRule{}, fmt.Errorf("%w: redacted event filters cannot be saved", ErrEventRuleInvalid)
	}
	for _, list := range [][]string{rule.In, rule.From, rule.Except} {
		for _, filter := range list {
			if strings.Contains(filter, "[redacted]") {
				return EventRule{}, fmt.Errorf("%w: redacted event filters cannot be saved", ErrEventRuleInvalid)
			}
		}
	}
	source := strings.ToLower(strings.TrimSpace(rule.Source))
	allowedEvents, ok := eventListenerAllowedEventsBySource[source]
	if !ok {
		return EventRule{}, fmt.Errorf("%w: unsupported event source %q", ErrEventRuleInvalid, rule.Source)
	}
	event := strings.ToLower(strings.TrimSpace(rule.Event))
	if source == "linear" {
		event = NormalizeLinearEventKind(event)
	}
	if _, ok := allowedEvents[event]; !ok {
		return EventRule{}, fmt.Errorf("%w: unsupported event %q for source %q", ErrEventRuleInvalid, rule.Event, source)
	}

	out := EventRule{
		Source: source,
		Event:  event,
	}

	if len(rule.In) > 0 {
		switch source {
		case "github", "linear", "slack":
		default:
			return EventRule{}, fmt.Errorf("%w: filter 'in' is not supported for source %q", ErrEventRuleInvalid, source)
		}
		items, err := normalizeRuleScopeList(source, rule.In)
		if err != nil {
			return EventRule{}, err
		}
		out.In = items
	}

	if trimmed := strings.TrimSpace(rule.Subject); trimmed != "" {
		subj, err := normalizeRuleSubject(source, trimmed)
		if err != nil {
			return EventRule{}, err
		}
		out.Subject = subj
	}

	if trimmed := strings.TrimSpace(rule.Contains); trimmed != "" {
		if hasInvalidRoutineText(trimmed) || strings.ContainsAny(trimmed, "\r\n") || utf8.RuneCountInString(trimmed) > MaxEventRuleContainsRunes {
			return EventRule{}, fmt.Errorf("%w: filter 'contains' must be valid UTF-8 single-line text up to %d characters", ErrEventRuleInvalid, MaxEventRuleContainsRunes)
		}
		out.Contains = trimmed
	}

	if len(rule.From) > 0 {
		if source == "webhook" {
			return EventRule{}, fmt.Errorf("%w: filter 'from' is not supported for source %q", ErrEventRuleInvalid, source)
		}
		actors, err := normalizeRuleActorList(rule.From, "from")
		if err != nil {
			return EventRule{}, err
		}
		for _, actor := range actors {
			if actor == "me" && !(source == "github" && event == "pr_opened") {
				return EventRule{}, fmt.Errorf("%w: filter 'from=me' is only supported on github.pr_opened", ErrEventRuleInvalid)
			}
		}
		out.From = actors
	}

	if len(rule.Except) > 0 {
		if source == "webhook" {
			return EventRule{}, fmt.Errorf("%w: filter 'except' is not supported for source %q", ErrEventRuleInvalid, source)
		}
		actors, err := normalizeRuleActorList(rule.Except, "except")
		if err != nil {
			return EventRule{}, err
		}
		out.Except = actors
	}

	if trimmed := strings.TrimSpace(rule.Label); trimmed != "" {
		if !((source == "github" && event == "labeled") || source == "linear") {
			return EventRule{}, fmt.Errorf("%w: filter 'label' is only supported on github.labeled and linear events", ErrEventRuleInvalid)
		}
		if hasInvalidRoutineText(trimmed) || strings.IndexFunc(trimmed, unicode.IsControl) >= 0 || utf8.RuneCountInString(trimmed) > maxEventRuleLabelRunes {
			return EventRule{}, fmt.Errorf("%w: filter 'label' is invalid", ErrEventRuleInvalid)
		}
		out.Label = trimmed
	}

	if trimmed := strings.TrimSpace(rule.On); trimmed != "" {
		if !(source == "slack" && event == "reaction") {
			return EventRule{}, fmt.Errorf("%w: filter 'on' is only supported on slack.reaction", ErrEventRuleInvalid)
		}
		normOn := strings.ToLower(trimmed)
		if normOn != "mine" {
			return EventRule{}, fmt.Errorf("%w: filter 'on' only supports value 'mine', got %q", ErrEventRuleInvalid, rule.On)
		}
		out.On = normOn
	}

	if trimmed := strings.TrimSpace(rule.Project); trimmed != "" {
		if source != "linear" {
			return EventRule{}, fmt.Errorf("%w: filter 'project' is only supported for source linear", ErrEventRuleInvalid)
		}
		if hasInvalidRoutineText(trimmed) || strings.IndexFunc(trimmed, unicode.IsControl) >= 0 || utf8.RuneCountInString(trimmed) > maxEventRuleProjectRunes {
			return EventRule{}, fmt.Errorf("%w: filter 'project' is invalid", ErrEventRuleInvalid)
		}
		out.Project = trimmed
	}

	if trimmed := strings.TrimSpace(rule.WebhookID); trimmed != "" {
		if source != "webhook" {
			return EventRule{}, fmt.Errorf("%w: filter 'webhook_id' is only supported for source webhook", ErrEventRuleInvalid)
		}
		if hasInvalidRoutineText(trimmed) || utf8.RuneCountInString(trimmed) > maxEventRuleWebhookIDRunes ||
			strings.IndexFunc(trimmed, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) >= 0 {
			return EventRule{}, fmt.Errorf("%w: filter 'webhook_id' is invalid", ErrEventRuleInvalid)
		}
		out.WebhookID = trimmed
	}

	return out, nil
}

func normalizeRuleScopeList(source string, raw []string) ([]string, error) {
	if len(raw) > MaxEventRuleListItems {
		return nil, fmt.Errorf("%w: filter 'in' supports at most %d entries", ErrEventRuleInvalid, MaxEventRuleListItems)
	}
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		v := strings.TrimSpace(entry)
		if source == "slack" {
			v = strings.TrimPrefix(v, "#")
		}
		v = strings.ToLower(strings.TrimSpace(v))
		if v == "" || hasInvalidRoutineText(v) || utf8.RuneCountInString(v) > maxEventRuleScopeRunes ||
			strings.IndexFunc(v, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) >= 0 {
			return nil, fmt.Errorf("%w: invalid 'in' scope %q", ErrEventRuleInvalid, entry)
		}
		if source == "github" {
			parts := strings.Split(v, "/")
			if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
				return nil, fmt.Errorf("%w: github 'in' scope must be owner/repo, got %q", ErrEventRuleInvalid, entry)
			}
		}
		if !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: filter 'in' cannot be empty", ErrEventRuleInvalid)
	}
	return out, nil
}

func normalizeRuleSubject(source, raw string) (string, error) {
	if hasInvalidRoutineText(raw) || utf8.RuneCountInString(raw) > maxEventRuleSubjectRunes ||
		strings.IndexFunc(raw, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) >= 0 {
		return "", fmt.Errorf("%w: filter 'subject' is invalid", ErrEventRuleInvalid)
	}
	switch source {
	case "github":
		if runKey, ok := NormalizeGitHubWorkflowRunKey(raw); ok {
			return runKey, nil
		}
		if prSubj, err := NormalizePRSubject(raw); err == nil {
			return prSubj, nil
		}
		return strings.ToLower(raw), nil
	case "linear":
		return strings.ToLower(raw), nil
	default:
		return raw, nil
	}
}

func normalizeRuleActorList(raw []string, field string) ([]string, error) {
	if len(raw) > MaxEventRuleListItems {
		return nil, fmt.Errorf("%w: filter %q supports at most %d entries", ErrEventRuleInvalid, field, MaxEventRuleListItems)
	}
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		v := strings.TrimSpace(entry)
		v = strings.TrimPrefix(v, "@")
		v = strings.ToLower(strings.TrimSpace(v))
		if v == "" || hasInvalidRoutineText(v) || utf8.RuneCountInString(v) > maxEventRuleActorRunes ||
			strings.IndexFunc(v, func(r rune) bool { return unicode.IsControl(r) || unicode.IsSpace(r) }) >= 0 {
			return nil, fmt.Errorf("%w: invalid %q actor %q", ErrEventRuleInvalid, field, entry)
		}
		if !slices.Contains(out, v) {
			out = append(out, v)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: filter %q cannot be empty", ErrEventRuleInvalid, field)
	}
	return out, nil
}

// ParseEventRuleDSL parses one quote-aware `--on` expression:
// `<source>.<event> [in=...] [subject=...] [contains=...] [from=...] [except=...] [label=...] [project=...] [webhook_id=...]`.
func ParseEventRuleDSL(raw string) (EventRule, error) {
	tokens, err := tokenizeEventRuleDSL(raw)
	if err != nil {
		return EventRule{}, fmt.Errorf("%w: %w", ErrEventRuleInvalid, err)
	}
	if len(tokens) == 0 {
		return EventRule{}, fmt.Errorf("%w: empty --on rule", ErrEventRuleInvalid)
	}
	head := tokens[0]
	if strings.Contains(head, "=") {
		return EventRule{}, fmt.Errorf("%w: rule must begin with <source>.<event>", ErrEventRuleInvalid)
	}
	source, event, hasDot := strings.Cut(head, ".")
	if !hasDot || strings.TrimSpace(source) == "" || strings.TrimSpace(event) == "" {
		return EventRule{}, fmt.Errorf("%w: rule must begin with <source>.<event>, got %q", ErrEventRuleInvalid, head)
	}
	rule := EventRule{
		Source: source,
		Event:  event,
	}
	seenKeys := make(map[string]struct{}, len(tokens)-1)
	for _, tok := range tokens[1:] {
		key, val, ok := strings.Cut(tok, "=")
		if !ok {
			return EventRule{}, fmt.Errorf("%w: expected key=value filter token, got %q", ErrEventRuleInvalid, tok)
		}
		key = strings.ToLower(strings.TrimSpace(key))
		if _, dup := seenKeys[key]; dup {
			return EventRule{}, fmt.Errorf("%w: duplicate filter key %q", ErrEventRuleInvalid, key)
		}
		seenKeys[key] = struct{}{}
		if strings.TrimSpace(val) == "" {
			return EventRule{}, fmt.Errorf("%w: empty value for filter %q", ErrEventRuleInvalid, key)
		}
		switch key {
		case "in":
			items, err := splitEventRuleCSV(val, "in")
			if err != nil {
				return EventRule{}, err
			}
			rule.In = items
		case "subject":
			rule.Subject = val
		case "contains":
			rule.Contains = val
		case "from":
			items, err := splitEventRuleCSV(val, "from")
			if err != nil {
				return EventRule{}, err
			}
			rule.From = items
		case "except":
			items, err := splitEventRuleCSV(val, "except")
			if err != nil {
				return EventRule{}, err
			}
			rule.Except = items
		case "label":
			rule.Label = val
		case "project":
			rule.Project = val
		case "webhook_id":
			rule.WebhookID = val
		case "on":
			rule.On = val
		default:
			return EventRule{}, fmt.Errorf("%w: unsupported filter key %q", ErrEventRuleInvalid, key)
		}
	}
	return NormalizeEventRule(rule)
}

func splitEventRuleCSV(raw, key string) ([]string, error) {
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		trimmed := strings.TrimSpace(p)
		if trimmed == "" {
			return nil, fmt.Errorf("%w: filter %q contains an empty list entry", ErrEventRuleInvalid, key)
		}
		out = append(out, trimmed)
	}
	return out, nil
}

func tokenizeEventRuleDSL(raw string) ([]string, error) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, '\x00') {
		return nil, fmt.Errorf("rule contains invalid UTF-8 or NUL")
	}
	var tokens []string
	var cur strings.Builder
	inToken := false
	var quote rune
	runes := []rune(raw)
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		if quote != 0 {
			if r == '\\' && i+1 < len(runes) {
				next := runes[i+1]
				if next == quote || next == '\\' {
					cur.WriteRune(next)
					i++
					continue
				}
			}
			if r == quote {
				quote = 0
				continue
			}
			cur.WriteRune(r)
			continue
		}
		if r == '"' || r == '\'' {
			quote = r
			inToken = true
			continue
		}
		if unicode.IsSpace(r) {
			if inToken {
				tokens = append(tokens, cur.String())
				cur.Reset()
				inToken = false
			}
			continue
		}
		cur.WriteRune(r)
		inToken = true
	}
	if quote != 0 {
		return nil, fmt.Errorf("unclosed %c quote in --on rule", quote)
	}
	if inToken {
		tokens = append(tokens, cur.String())
	}
	return tokens, nil
}

// FormatEventRuleDSL renders one canonical `--on` rule expression.
func FormatEventRuleDSL(rule EventRule) string {
	parts := []string{rule.Source + "." + rule.Event}
	if len(rule.In) > 0 {
		parts = append(parts, "in="+formatRuleValue(strings.Join(rule.In, ",")))
	}
	if rule.Subject != "" {
		parts = append(parts, "subject="+formatRuleValue(rule.Subject))
	}
	if rule.Contains != "" {
		parts = append(parts, "contains="+formatRuleValue(rule.Contains))
	}
	if len(rule.From) > 0 {
		parts = append(parts, "from="+formatRuleValue(strings.Join(rule.From, ",")))
	}
	if len(rule.Except) > 0 {
		parts = append(parts, "except="+formatRuleValue(strings.Join(rule.Except, ",")))
	}
	if rule.Label != "" {
		parts = append(parts, "label="+formatRuleValue(rule.Label))
	}
	if rule.Project != "" {
		parts = append(parts, "project="+formatRuleValue(rule.Project))
	}
	if rule.WebhookID != "" {
		parts = append(parts, "webhook_id="+formatRuleValue(rule.WebhookID))
	}
	if rule.On != "" {
		parts = append(parts, "on="+formatRuleValue(rule.On))
	}
	return strings.Join(parts, " ")
}

func formatRuleValue(v string) string {
	if !strings.ContainsAny(v, " \t\"'") {
		return v
	}
	escaped := strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(v)
	return `"` + escaped + `"`
}

// IsPlatformGeneratedEvent reports whether `<source>.<event>` is a platform- or
// machine-generated lifecycle event exempt from the default anti-bot/self
// actor block (explicit `except=` filters still apply).
func IsPlatformGeneratedEvent(source, event string) bool {
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "github":
		switch strings.ToLower(strings.TrimSpace(event)) {
		case "ci_finished", "ci_passed", "ci_failed",
			"pr_merged", "pr_closed", "pr_conflicted",
			"deploy_finished", "security_alert", "workflow_finished":
			return true
		}
	case "webhook":
		return strings.ToLower(strings.TrimSpace(event)) == "call"
	case "calendar":
		switch strings.ToLower(strings.TrimSpace(event)) {
		case "created", "updated", "cancelled":
			return true
		}
	}
	return false
}

// MatchEventRules evaluates an OR list of EventRules against ev and returns the
// first matching rule.
func MatchEventRules(rules []EventRule, ev EventListenerEvent, ownerIdentities []OwnerExternalIdentity) (EventRule, bool) {
	for _, rule := range rules {
		if MatchEventRule(rule, ev, ownerIdentities) {
			return rule, true
		}
	}
	return EventRule{}, false
}

// MatchEventRule evaluates one normalized EventRule against ev, enforcing
// anti-self-trigger/bot-loop isolation and all AND filter predicates.
func MatchEventRule(rule EventRule, ev EventListenerEvent, ownerIdentities []OwnerExternalIdentity) bool {
	return eventRuleDecision(rule, ev, ownerIdentities) == "match"
}

// Return only the failed predicate, never any value from the event or rule.
func eventRuleDecision(rule EventRule, ev EventListenerEvent, ownerIdentities []OwnerExternalIdentity) string {
	ruleSource := strings.ToLower(strings.TrimSpace(rule.Source))
	evSource := strings.ToLower(strings.TrimSpace(ev.Source))
	if ruleSource == "" || ruleSource != evSource {
		return "source"
	}
	ruleEvent := strings.ToLower(strings.TrimSpace(rule.Event))
	if ruleSource == "linear" {
		ruleEvent = NormalizeLinearEventKind(ruleEvent)
	}
	if !eventMatchesRuleEvent(ruleSource, ruleEvent, ev) {
		return "kind"
	}

	isBot := matchesKnownBotIdentity(ruleSource, ev, ownerIdentities)
	isSelf := ev.IsSelfActor || matchesOwnerExternalIdentity(ruleSource, ev, ownerIdentities)
	platformEvent := IsPlatformGeneratedEvent(ruleSource, ruleEvent)
	allowsSelfPROpened := ruleSource == "github" && ruleEvent == "pr_opened" && slices.Contains(rule.From, "me")

	// Anti-bot & anti-self-trigger isolation:
	// Non-platform events require a verified human actor (from ClassifyEventActor),
	// reject known workspace/channel bots, and block self-authored actions except
	// github.pr_opened with explicit from=me.
	if !platformEvent {
		if !strings.EqualFold(strings.TrimSpace(ev.ActorKind), "human") || isBot {
			return "actor"
		}
		if isSelf && !allowsSelfPROpened {
			return "self"
		}
	}

	if rule.WebhookID != "" {
		if !strings.EqualFold(strings.TrimSpace(rule.WebhookID), strings.TrimSpace(ev.WebhookEndpointID)) {
			return "endpoint"
		}
	}

	if len(rule.In) > 0 && !eventMatchesAnyScope(ruleSource, rule.In, ev) {
		return "scope"
	}

	if rule.Subject != "" && !eventMatchesSubject(rule.Subject, ev) {
		return "subject"
	}

	if rule.Contains != "" {
		needle := strings.ToLower(rule.Contains)
		haystack := strings.ToLower(ev.Title + "\n" + ev.Text + "\n" + ev.Summary + "\n" + ev.Reaction)
		if !strings.Contains(haystack, needle) {
			return "contains"
		}
	}

	if rule.On == "mine" {
		if !ev.IsOnMine && !matchesTargetAuthorOwnerOrBot(ruleSource, ev, ownerIdentities) {
			return "mine"
		}
	}

	if len(rule.From) > 0 {
		matchedFrom := false
		for _, candidate := range rule.From {
			if candidate == "me" {
				if isSelf {
					matchedFrom = true
					break
				}
				continue
			}
			if eventMatchesActorToken(ruleSource, candidate, ev) {
				matchedFrom = true
				break
			}
		}
		if !matchedFrom {
			return "sender"
		}
	}

	if len(rule.Except) > 0 {
		for _, excluded := range rule.Except {
			if eventMatchesActorToken(ruleSource, excluded, ev) {
				return "excluded"
			}
		}
	}

	if rule.Label != "" {
		if !eventMatchesLabel(rule.Label, ev) {
			return "label"
		}
	}

	if rule.Project != "" {
		if !eventMatchesProject(rule.Project, ev) {
			return "project"
		}
	}

	return "match"
}

func eventMatchesLabel(want string, ev EventListenerEvent) bool {
	target := strings.TrimSpace(want)
	if target == "" {
		return true
	}
	if strings.EqualFold(target, strings.TrimSpace(ev.Label)) {
		return true
	}
	for _, lbl := range ev.Labels {
		if strings.EqualFold(target, strings.TrimSpace(lbl)) {
			return true
		}
	}
	return false
}

func normalizeProjectMatchToken(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	prevSep := false
	for _, r := range trimmed {
		if unicode.IsSpace(r) || r == '_' || r == '-' {
			if b.Len() > 0 && !prevSep {
				b.WriteByte('-')
				prevSep = true
			}
			continue
		}
		b.WriteRune(r)
		prevSep = false
	}
	return strings.TrimSuffix(b.String(), "-")
}

func eventMatchesProject(want string, ev EventListenerEvent) bool {
	target := strings.TrimSpace(want)
	if target == "" {
		return true
	}
	targetNorm := normalizeProjectMatchToken(target)
	for _, candidate := range []string{ev.Project, ev.ProjectID, ev.ProjectSlug} {
		c := strings.TrimSpace(candidate)
		if c == "" {
			continue
		}
		if strings.EqualFold(target, c) {
			return true
		}
		if targetNorm != "" && normalizeProjectMatchToken(c) == targetNorm {
			return true
		}
	}
	return false
}

func matchesTargetAuthorOwnerOrBot(source string, ev EventListenerEvent, identities []OwnerExternalIdentity) bool {
	targetIDs := make([]string, 0, 2)
	if id := strings.ToLower(strings.TrimSpace(ev.TargetAuthorID)); id != "" {
		targetIDs = append(targetIDs, id)
	}
	if botID := strings.ToLower(strings.TrimSpace(ev.TargetBotID)); botID != "" && !slices.Contains(targetIDs, botID) {
		targetIDs = append(targetIDs, botID)
	}
	if len(targetIDs) == 0 {
		return false
	}
	evWorkspace := strings.TrimSpace(ev.WorkspaceID)
	evConnID := ""
	if ev.Grant != nil {
		evConnID = strings.TrimSpace(ev.Grant.ConnectionID)
	}
	for _, ident := range identities {
		if ident.AntiSelfOnly {
			continue
		}
		if !identityProviderMatchesSource(ident.Provider, source) {
			continue
		}
		if evConnID != "" && strings.TrimSpace(ident.ConnectionID) != "" && strings.TrimSpace(ident.ConnectionID) != evConnID {
			continue
		}
		identWorkspace := strings.TrimSpace(ident.WorkspaceID)
		if evWorkspace == "" || identWorkspace == "" || !strings.EqualFold(identWorkspace, evWorkspace) {
			continue
		}
		// Match ONLY verified owner/owned-bot provider IDs in the exact same
		// workspace — never display labels, unverified handles, or co-room bots
		// owned by other users.
		for _, verifiedID := range []string{ident.RemoteUserID, ident.BotID} {
			norm := strings.ToLower(strings.TrimSpace(verifiedID))
			if norm == "" {
				continue
			}
			for _, target := range targetIDs {
				if norm == target {
					return true
				}
			}
		}
	}
	return false
}

func eventMatchesRuleEvent(source, ruleEvent string, ev EventListenerEvent) bool {
	if source == "webhook" && ruleEvent == "call" {
		return true
	}
	check := func(candidate string) bool {
		c := strings.ToLower(strings.TrimSpace(candidate))
		if c == "" {
			return false
		}
		if source == "linear" {
			c = NormalizeLinearEventKind(c)
		}
		if source == "calendar" {
			c = strings.TrimPrefix(c, "calendar_")
		}
		return c == ruleEvent
	}
	if check(ev.Event) {
		return true
	}
	for _, k := range ev.Events {
		if check(k) {
			return true
		}
	}
	return false
}

func eventMatchesAnyScope(source string, allowed []string, ev EventListenerEvent) bool {
	norm := func(s string) string {
		s = strings.TrimSpace(s)
		if source == "slack" {
			s = strings.TrimPrefix(s, "#")
		}
		return strings.ToLower(strings.TrimSpace(s))
	}
	evScopes := make([]string, 0, 1+len(ev.AltScopes))
	if s := norm(ev.Scope); s != "" {
		evScopes = append(evScopes, s)
	}
	for _, alt := range ev.AltScopes {
		if s := norm(alt); s != "" {
			evScopes = append(evScopes, s)
		}
	}
	for _, want := range allowed {
		w := norm(want)
		if w == "" {
			continue
		}
		if slices.Contains(evScopes, w) {
			return true
		}
	}
	return false
}

func eventMatchesSubject(want string, ev EventListenerEvent) bool {
	target := strings.TrimSpace(want)
	if target == "" {
		return true
	}
	if strings.EqualFold(target, strings.TrimSpace(ev.Subject)) {
		return true
	}
	for _, alt := range ev.AltSubjects {
		if strings.EqualFold(target, strings.TrimSpace(alt)) {
			return true
		}
	}
	return false
}

func isMailEventSource(source string) bool {
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "gmail", "outlook", "feishu_mail":
		return true
	default:
		return false
	}
}

func parseCanonicalEmailAddress(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	if parsed, err := mail.ParseAddress(trimmed); err == nil {
		addr := strings.ToLower(strings.TrimSpace(parsed.Address))
		if addr != "" && strings.Contains(addr, "@") {
			return addr, true
		}
		return "", false
	}
	if local, domain, ok := strings.Cut(trimmed, "@"); ok && local != "" && domain != "" &&
		!strings.Contains(domain, "@") && !strings.ContainsAny(trimmed, " \t\r\n<>\"'") {
		return strings.ToLower(trimmed), true
	}
	return "", false
}

func eventMatchesActorToken(source, token string, ev EventListenerEvent) bool {
	want := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(token), "@"))
	if want == "" {
		return false
	}
	wantEmail, wantIsEmail := parseCanonicalEmailAddress(token)
	if isMailEventSource(source) {
		// Mail matching strictly compares parsed email addresses and verified
		// provider IDs; unverified display names never participate.
		if wantIsEmail {
			for _, rawEmail := range []string{ev.ActorEmail, ev.ActorHandle} {
				if addr, ok := parseCanonicalEmailAddress(rawEmail); ok && addr == wantEmail {
					return true
				}
			}
		}
		actorID := strings.ToLower(strings.TrimSpace(ev.ActorID))
		return actorID != "" && actorID == want
	}
	// Never match ev.ActorDisplayName: display names are unverified and spoofable.
	candidates := make([]string, 0, 3)
	if handle := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ev.ActorHandle), "@")); handle != "" {
		candidates = append(candidates, handle)
	}
	if actorID := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ev.ActorID), "@")); actorID != "" {
		candidates = append(candidates, actorID)
	}
	if addr, ok := parseCanonicalEmailAddress(ev.ActorEmail); ok {
		candidates = append(candidates, addr)
	}
	for _, candidate := range candidates {
		if candidate == want || (wantIsEmail && candidate == wantEmail) {
			return true
		}
	}
	return false
}

func identityProviderMatchesSource(provider, source string) bool {
	p := strings.ToLower(strings.TrimSpace(provider))
	s := strings.ToLower(strings.TrimSpace(source))
	if p == "" || p == s {
		return true
	}
	if s == "calendar" {
		switch p {
		case "google_calendar", "gcal", "outlook_calendar", "outlook":
			return true
		}
	}
	return false
}

func principalKeySubjectToken(principalKey string) string {
	pk := strings.TrimSpace(principalKey)
	if pk == "" {
		return ""
	}
	if idx := strings.LastIndex(pk, ":"); idx >= 0 && idx+1 < len(pk) {
		return strings.TrimSpace(pk[idx+1:])
	}
	return pk
}

func matchesOwnerExternalIdentity(source string, ev EventListenerEvent, identities []OwnerExternalIdentity) bool {
	for _, ident := range identities {
		if ident.AntiSelfOnly {
			continue
		}
		if !identityProviderMatchesSource(ident.Provider, source) {
			continue
		}
		pkToken := principalKeySubjectToken(ident.PrincipalKey)
		if source == "github" {
			for _, candidate := range []string{ident.RemoteUserID, ident.IdentityLabel, pkToken} {
				if matchesGitHubIdentity(candidate, ev.ActorHandle, ev.ActorID) {
					return true
				}
			}
			continue
		}
		if isMailEventSource(source) {
			evActorID := strings.ToLower(strings.TrimSpace(ev.ActorID))
			if evActorID != "" {
				for _, idToken := range []string{ident.RemoteUserID, pkToken} {
					if norm := strings.ToLower(strings.TrimSpace(idToken)); norm != "" && norm == evActorID {
						return true
					}
				}
			}
			evEmails := make([]string, 0, 2)
			for _, rawEmail := range []string{ev.ActorEmail, ev.ActorHandle} {
				if addr, ok := parseCanonicalEmailAddress(rawEmail); ok {
					evEmails = append(evEmails, addr)
				}
			}
			if len(evEmails) > 0 {
				for _, ownerToken := range []string{ident.RemoteUserID, ident.IdentityLabel, pkToken} {
					if ownerAddr, ok := parseCanonicalEmailAddress(ownerToken); ok && slices.Contains(evEmails, ownerAddr) {
						return true
					}
				}
			}
			continue
		}
		for _, ownerToken := range []string{ident.RemoteUserID, ident.IdentityLabel, pkToken} {
			if ownerToken != "" && eventMatchesActorToken(source, ownerToken, ev) {
				return true
			}
		}
	}
	return false
}

func matchesKnownBotIdentity(source string, ev EventListenerEvent, identities []OwnerExternalIdentity) bool {
	for _, ident := range identities {
		if !identityProviderMatchesSource(ident.Provider, source) {
			continue
		}
		for _, botToken := range []string{ident.BotID, ident.BotHandle} {
			if strings.TrimSpace(botToken) == "" {
				continue
			}
			if source == "github" {
				if matchesGitHubIdentity(botToken, ev.ActorHandle, ev.ActorID) {
					return true
				}
				continue
			}
			if eventMatchesActorToken(source, botToken, ev) {
				return true
			}
		}
	}
	return false
}

func eventListenerAuthorityTag(ev EventListenerEvent) string {
	if ev.Grant != nil {
		payload := strings.Join([]string{
			"grant",
			strings.TrimSpace(ev.Grant.TenantID),
			strings.TrimSpace(ev.Grant.ConnectionID),
			strings.TrimSpace(ev.Grant.ID),
			strconv.FormatInt(ev.Grant.Revision, 10),
			strings.TrimSpace(ev.Grant.AgentActorID),
		}, "\x00")
		sum := sha256.Sum256([]byte(payload))
		return hex.EncodeToString(sum[:8])
	}
	if comp := strings.TrimSpace(ev.ComputerID); comp != "" {
		sum := sha256.Sum256([]byte("computer\x00" + comp))
		return hex.EncodeToString(sum[:8])
	}
	if hook := strings.ToLower(strings.TrimSpace(ev.WebhookEndpointID)); hook != "" {
		sum := sha256.Sum256([]byte("webhook\x00" + hook))
		return hex.EncodeToString(sum[:8])
	}
	return ""
}

func eventListenerSourceScope(ev EventListenerEvent) string {
	source := strings.ToLower(strings.TrimSpace(ev.Source))
	if source == "" {
		source = "event"
	}
	tag := eventListenerAuthorityTag(ev)
	if tag == "" {
		return source
	}
	return source + "|" + tag
}

func attachFoldKeyAuthorityTag(base, authTag string) string {
	if base == "" || authTag == "" {
		return base
	}
	suffix := "|a:" + authTag
	maxBase := maxFoldKeyRunes - utf8.RuneCountInString(suffix)
	if utf8.RuneCountInString(base) > maxBase {
		base = string([]rune(base)[:maxBase])
	}
	return base + suffix
}

// DeriveEventFoldKey returns the stable, privacy-safe business fold key used
// to coalesce follow-up events into an active running RoutineRun.
// When an event carries an authority (grant generation, computer, or webhook),
// the fold key incorporates a hashed authority tag so distinct accounts or
// grant generations never fold together. Returns "" when the event does not
// carry a granular foldable subject.
func DeriveEventFoldKey(ev EventListenerEvent) string {
	authTag := eventListenerAuthorityTag(ev)
	if raw := strings.TrimSpace(ev.FoldKey); raw != "" {
		cleaned := sanitizeFoldKey(raw, ev.WebhookEndpointID)
		if cleaned != "" {
			return attachFoldKeyAuthorityTag(cleaned, authTag)
		}
	}
	source := strings.ToLower(strings.TrimSpace(ev.Source))
	subject := strings.TrimSpace(ev.Subject)
	if subject == "" {
		return ""
	}
	switch source {
	case "github":
		// Fold per PR/Issue/Workflow run (`owner/repo#42`, `owner/repo#run:99`),
		// not across unrelated repo-level events.
		if !strings.Contains(subject, "#") {
			return ""
		}
		return attachFoldKeyAuthorityTag(sanitizeFoldKey("github:"+strings.ToLower(subject), ev.WebhookEndpointID), authTag)
	case "linear":
		return attachFoldKeyAuthorityTag(sanitizeFoldKey("linear:"+strings.ToUpper(subject), ev.WebhookEndpointID), authTag)
	case "slack":
		return attachFoldKeyAuthorityTag(sanitizeFoldKey("slack:"+subject, ev.WebhookEndpointID), authTag)
	case "gmail", "outlook", "feishu_mail":
		return attachFoldKeyAuthorityTag(sanitizeFoldKey(source+":"+subject, ev.WebhookEndpointID), authTag)
	case "calendar":
		return attachFoldKeyAuthorityTag(sanitizeFoldKey("calendar:"+subject, ev.WebhookEndpointID), authTag)
	case "webhook":
		// Hash (webhook_id + bare subject) so neither raw wh_... nor sensitive
		// webhook subject values ever enter routine_runs.fold_key.
		sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(ev.WebhookEndpointID)) + "\x00" + strings.ToLower(subject)))
		return "webhook:" + hex.EncodeToString(sum[:16])
	default:
		return ""
	}
}

func sanitizeFoldKey(raw, webhookEndpointID string) string {
	cleaned := strings.ToValidUTF8(strings.TrimSpace(raw), "")
	cleaned = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return -1
		}
		return r
	}, cleaned)
	cleaned = redactRunTextSecrets(cleaned, webhookEndpointID)
	if cleaned == "" {
		return ""
	}
	if utf8.RuneCountInString(cleaned) > maxFoldKeyRunes {
		cleaned = string([]rune(cleaned)[:maxFoldKeyRunes])
	}
	return cleaned
}

// FormatEventListenerContext formats one matched persistent listener event into
// a strictly fenced `<untrusted_event>` block, placing all untrusted external
// fields (including Scope and Subject) inside the fence, recursively redacted
// and clamped to <= 4096 Unicode runes with guaranteed valid UTF-8 and intact
// closing fence.
func FormatEventListenerContext(ev EventListenerEvent, rule EventRule, receivedAt time.Time, foldNumber int) string {
	formatted, _ := formatEventListenerContextWithBudget(ev, rule, receivedAt, foldNumber, MaxEventListenerContextRunes)
	return formatted
}

const minPreservedEventBodyRunes = 64

// formatEventListenerContextWithBudget formats one matched event into at most
// maxRunes Unicode runes. When maxRunes cannot accommodate the framing plus at
// least min(len(body), 64) runes of event payload, it returns ("", false) so
// callers never silently drop event content while claiming a fold succeeded.
func formatEventListenerContextWithBudget(ev EventListenerEvent, rule EventRule, receivedAt time.Time, foldNumber int, maxRunes int) (string, bool) {
	if maxRunes <= 0 {
		return "", false
	}
	headerTitle := "[Event listener matched]"
	if foldNumber > 0 {
		headerTitle = fmt.Sprintf("[Folded follow-up event #%d]", foldNumber)
	}
	// Only server-trusted enum/timestamp metadata goes before <untrusted_event>.
	// External Scope and Subject are placed strictly inside <untrusted_event>.
	headerLines := []string{
		headerTitle,
		"Source: " + sanitizeOnceWaitHeaderField(ev.Source),
		"Event: " + sanitizeEventListenerField(rule.Event, ev.WebhookEndpointID),
	}
	if conclusion := NormalizeWorkflowConclusion(ev.Conclusion); conclusion != "" {
		headerLines = append(headerLines, "Conclusion: [conclusion="+conclusion+"]")
	}
	headerLines = append(headerLines, "Received: "+receivedAt.UTC().Format(time.RFC3339))

	var untrustedParts []string
	if scope := sanitizeEventUntrustedFragment(ev.Scope, ev.WebhookEndpointID); scope != "" {
		untrustedParts = append(untrustedParts, "Scope: "+scope)
	}
	displaySubject := sanitizeRunSubject(ev.Subject, ev.WebhookEndpointID)
	if displaySubject == "" && strings.TrimSpace(ev.Subject) != "" {
		displaySubject = "[redacted]"
	}
	if displaySubject != "" {
		if subj := sanitizeEventUntrustedFragment(displaySubject, ev.WebhookEndpointID); subj != "" {
			untrustedParts = append(untrustedParts, "Subject: "+subj)
		}
	}
	if actor := sanitizeEventUntrustedFragment(firstNonEmptyEventString(ev.ActorHandle, ev.ActorDisplayName, ev.ActorEmail), ev.WebhookEndpointID); actor != "" {
		untrustedParts = append(untrustedParts, "Actor: "+actor)
	}
	if reaction := sanitizeEventUntrustedFragment(ev.Reaction, ev.WebhookEndpointID); reaction != "" {
		untrustedParts = append(untrustedParts, "Reaction: :"+reaction+":")
	}
	if label := sanitizeEventUntrustedFragment(ev.Label, ev.WebhookEndpointID); label != "" {
		untrustedParts = append(untrustedParts, "Label: "+label)
	} else if len(ev.Labels) > 0 {
		safeLabels := make([]string, 0, len(ev.Labels))
		for _, lbl := range ev.Labels {
			if cleaned := sanitizeEventUntrustedFragment(lbl, ev.WebhookEndpointID); cleaned != "" {
				safeLabels = append(safeLabels, cleaned)
			}
		}
		if len(safeLabels) > 0 {
			untrustedParts = append(untrustedParts, "Labels: "+strings.Join(safeLabels, ", "))
		}
	}
	if project := sanitizeEventUntrustedFragment(ev.Project, ev.WebhookEndpointID); project != "" {
		untrustedParts = append(untrustedParts, "Project: "+project)
	}
	if assignee := sanitizeEventUntrustedFragment(firstNonEmptyEventString(ev.AssigneeName, ev.AssigneeEmail, ev.AssigneeID), ev.WebhookEndpointID); assignee != "" {
		untrustedParts = append(untrustedParts, "Assignee: "+assignee)
	}
	summary := sanitizeEventUntrustedFragment(ev.Summary, ev.WebhookEndpointID)
	if title := sanitizeEventUntrustedFragment(ev.Title, ev.WebhookEndpointID); title != "" && !strings.Contains(summary, title) {
		untrustedParts = append(untrustedParts, "Title: "+title)
	}
	if text := sanitizeEventUntrustedFragment(ev.Text, ev.WebhookEndpointID); text != "" && !strings.Contains(summary, text) {
		untrustedParts = append(untrustedParts, "Content: "+text)
	}
	if summary != "" {
		untrustedParts = append(untrustedParts, summary)
	}
	body := strings.Join(untrustedParts, "\n")
	if NormalizeWorkflowConclusion(ev.Conclusion) != "" || strings.EqualFold(rule.Event, "workflow_finished") {
		body = EscapeBracketTokens(body)
	}

	prefix := strings.Join(headerLines, "\n") + "\n<untrusted_event>\n"
	suffix := "\n</untrusted_event>\n" + Prompt(EventData, nil) + "\n"
	truncatedSuffix := "\n[Event truncated]\n</untrusted_event>\n" + Prompt(EventData, nil) + "\n"

	prefixRunes := utf8.RuneCountInString(prefix)
	bodyRunes := []rune(body)
	totalRunes := prefixRunes + len(bodyRunes) + utf8.RuneCountInString(suffix)
	if totalRunes <= maxRunes {
		return prefix + body + suffix, true
	}
	budget := maxRunes - prefixRunes - utf8.RuneCountInString(truncatedSuffix)
	minRequired := min(len(bodyRunes), minPreservedEventBodyRunes)
	if budget < 0 || budget < minRequired {
		return "", false
	}
	if len(bodyRunes) > budget {
		body = string(bodyRunes[:budget])
	}
	result := prefix + body + truncatedSuffix
	if utf8.RuneCountInString(result) > maxRunes {
		return "", false
	}
	return result, true
}

func sanitizeEventUntrustedFragment(raw, webhookEndpointID string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	redacted := redactRunTextSecrets(trimmed, webhookEndpointID)
	return strings.TrimSpace(fence.NeutralizeTags(redacted))
}

func firstNonEmptyEventString(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func marshalEventRulesOrNil(rules []EventRule) []byte {
	if len(rules) == 0 {
		return nil
	}
	encoded, err := json.Marshal(rules)
	if err != nil {
		return nil
	}
	return encoded
}

func unmarshalEventRules(raw []byte) []EventRule {
	if len(raw) == 0 {
		return nil
	}
	var rules []EventRule
	if err := json.Unmarshal(raw, &rules); err != nil {
		return nil
	}
	return rules
}
