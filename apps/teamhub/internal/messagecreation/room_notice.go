package messagecreation

// Room notices are the short lines a Room timeline shows when an Agent creates
// an Agent, someone adds a member, or an Agent's identity changes through the
// Agent CLI. A notice is a room_notice Message: Humans see it, Agent reads
// list Message kinds explicitly and never see it, and it wakes no one.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// noticeActorRef is the public ActorRef a notice names; display names are taken
// when the notice is written.
type noticeActorRef struct {
	ID          string `json:"id"`
	TenantID    string `json:"tenant_id"`
	Kind        string `json:"kind"`
	DisplayName string `json:"display_name"`
}

func noticeRefOf(actor store.Actor) *noticeActorRef {
	return &noticeActorRef{ID: actor.ID, TenantID: actor.TenantID, Kind: actor.Kind, DisplayName: actor.DisplayName}
}

// FieldChange is a name or description before and after an identity change.
type FieldChange struct {
	Field  string `json:"field"`
	Before string `json:"before"`
	After  string `json:"after"`
}

// Notice is one structured line, in the public MessageNotice shape.
type Notice struct {
	Type                string          `json:"type"`
	Agent               *noticeActorRef `json:"agent,omitempty"`
	ApprovedBy          *noticeActorRef `json:"approved_by,omitempty"`
	Member              *noticeActorRef `json:"member,omitempty"`
	Initialized         *bool           `json:"initialized,omitempty"`
	Changes             *[]FieldChange  `json:"changes,omitempty"`
	InstructionsChanged *bool           `json:"instructions_changed,omitempty"`
	SiteDomain          string          `json:"site_domain,omitempty"`
	PageCount           int             `json:"page_count,omitempty"`
	Reason              string          `json:"reason,omitempty"`
	Backend             string          `json:"backend,omitempty"`
	EnginesUsed         []string        `json:"engines_used,omitempty"`
	Enabled             *bool           `json:"enabled,omitempty"`
	Sources             *[]string       `json:"sources,omitempty"`
	FreeSources         *[]string       `json:"free_sources,omitempty"`
	Limit               int             `json:"limit,omitempty"`
	RuntimeType         string          `json:"runtime_type,omitempty"`
	Model               string          `json:"model,omitempty"`
	FallbackModel       string          `json:"fallback_model,omitempty"`
	TokensBefore        *int64          `json:"tokens_before,omitempty"`
	TokensAfter         *int64          `json:"tokens_after,omitempty"`
	Trigger             string          `json:"trigger,omitempty"`
	FromRuntimeType     string          `json:"from_runtime_type,omitempty"`
	FromModel           string          `json:"from_model,omitempty"`
	FromModelLabel      string          `json:"from_model_label,omitempty"`
	FromReasoningEffort string          `json:"from_reasoning_effort,omitempty"`
	ToRuntimeType       string          `json:"to_runtime_type,omitempty"`
	ToModel             string          `json:"to_model,omitempty"`
	ToModelLabel        string          `json:"to_model_label,omitempty"`
	ToReasoningEffort   string          `json:"to_reasoning_effort,omitempty"`
	Scope               string          `json:"scope,omitempty"`
}

// RuntimeSwitchedInput carries before/after Runtime and model fields for a
// runtime_switched Room notice.
type RuntimeSwitchedInput struct {
	Agent               store.Actor
	FromRuntimeType     string
	FromModel           string
	FromModelLabel      string
	FromReasoningEffort string
	ToRuntimeType       string
	ToModel             string
	ToModelLabel        string
	ToReasoningEffort   string
	Scope               string
}

// AgentCreated announces an Agent the author created. Without approvedBy it
// joined this Room; with it, it was created after that Human's approval and
// joined no Room.
func AgentCreated(agent store.Actor, approvedBy *store.Actor) Notice {
	notice := Notice{Type: "agent_created", Agent: noticeRefOf(agent)}
	if approvedBy != nil {
		notice.ApprovedBy = noticeRefOf(*approvedBy)
	}
	return notice
}

// MemberAdded announces a Human or Agent the author added to the Room.
func MemberAdded(member store.Actor) Notice {
	return Notice{Type: "member_added", Member: noticeRefOf(member)}
}

// AgentProfileChanged announces an identity change of agent, named as it is
// after the change. changes holds only the name and description that changed;
// the instruction text itself is never part of a notice.
func AgentProfileChanged(agent store.Actor, initialized bool, changes []FieldChange, instructionsChanged bool) Notice {
	if changes == nil {
		changes = []FieldChange{}
	}
	return Notice{
		Type: "agent_profile_changed", Agent: noticeRefOf(agent), Initialized: &initialized,
		Changes: &changes, InstructionsChanged: &instructionsChanged,
	}
}

// WebSiteAccess announces that the Agent read one or more pages on siteDomain
// using the Human's authorized signed-in local browser.
func WebSiteAccess(siteDomain string, pageCount int) Notice {
	if pageCount < 1 {
		pageCount = 1
	}
	return Notice{
		Type:       "web_site_access",
		SiteDomain: strings.ToLower(strings.TrimSpace(siteDomain)),
		PageCount:  pageCount,
	}
}

// WebSearchTip announces that a search ran via local and built-in free sources
// (either without an API key or after a provider quota limit) so the Human can
// optionally configure Web search in Connectors.
func WebSearchTip(reason, backend string, enginesUsed []string) Notice {
	cleaned := make([]string, 0, len(enginesUsed))
	for _, engine := range enginesUsed {
		if trimmed := strings.TrimSpace(engine); trimmed != "" {
			cleaned = append(cleaned, trimmed)
		}
	}
	return Notice{
		Type:        "web_search_tip",
		Reason:      strings.TrimSpace(reason),
		Backend:     strings.TrimSpace(backend),
		EnginesUsed: cleaned,
	}
}

// WebLocalSearchUpdated announces that an Agent updated the Human's local
// search configuration on their behalf.
func WebLocalSearchUpdated(enabled bool, sources, freeSources []string, limit int) Notice {
	outSources := append([]string{}, sources...)
	outFree := append([]string{}, freeSources...)
	if outSources == nil {
		outSources = []string{}
	}
	if outFree == nil {
		outFree = []string{}
	}
	return Notice{
		Type:        "web_local_search_updated",
		Enabled:     &enabled,
		Sources:     &outSources,
		FreeSources: &outFree,
		Limit:       limit,
	}
}

// ContextCompacted announces that an Agent's native context was compacted in
// this conversation, with optional observed pre- and post-compaction tokens.
func ContextCompacted(agent store.Actor, runtimeType, model string, tokensBefore, tokensAfter *int64, trigger string) Notice {
	return ContextCompactedWithFallbackModel(agent, runtimeType, model, "", tokensBefore, tokensAfter, trigger)
}

// ContextCompactedWithFallbackModel preserves the primary model for normal
// compactions and records a fallback model only after a rate-limit recovery.
func ContextCompactedWithFallbackModel(agent store.Actor, runtimeType, model, fallbackModel string, tokensBefore, tokensAfter *int64, trigger string) Notice {
	notice := Notice{
		Type:          "context_compacted",
		Agent:         noticeRefOf(agent),
		RuntimeType:   trimNoticeToken(runtimeType, 32),
		Model:         trimNoticeToken(model, 128),
		FallbackModel: trimNoticeToken(fallbackModel, 128),
	}
	if tokensBefore != nil && *tokensBefore > 0 {
		v := *tokensBefore
		notice.TokensBefore = &v
	}
	if tokensAfter != nil && *tokensAfter > 0 {
		v := *tokensAfter
		notice.TokensAfter = &v
	}
	switch strings.TrimSpace(trigger) {
	case "auto", "periodic", "manual":
		notice.Trigger = strings.TrimSpace(trigger)
	}
	return notice
}

// RuntimeSwitched announces that an Agent's Runtime, model, or reasoning effort
// changed.
func RuntimeSwitched(input RuntimeSwitchedInput) Notice {
	scope := strings.TrimSpace(input.Scope)
	switch scope {
	case "chat", "agent", "computer", "deferred":
	default:
		scope = "agent"
	}
	return Notice{
		Type:                "runtime_switched",
		Agent:               noticeRefOf(input.Agent),
		FromRuntimeType:     trimNoticeToken(input.FromRuntimeType, 32),
		FromModel:           trimNoticeToken(input.FromModel, 128),
		FromModelLabel:      trimNoticeToken(input.FromModelLabel, 160),
		FromReasoningEffort: trimNoticeToken(input.FromReasoningEffort, 32),
		ToRuntimeType:       trimNoticeToken(input.ToRuntimeType, 32),
		ToModel:             trimNoticeToken(input.ToModel, 128),
		ToModelLabel:        trimNoticeToken(input.ToModelLabel, 160),
		ToReasoningEffort:   trimNoticeToken(input.ToReasoningEffort, 32),
		Scope:               scope,
	}
}

func trimNoticeToken(value string, maxLen int) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return ""
	}
	if len(trimmed) > maxLen {
		return trimmed[:maxLen]
	}
	return trimmed
}

func formatCompactNoticeTokens(tokens int64) string {
	if tokens >= 1_000_000 {
		formatted := fmt.Sprintf("%.1f", float64(tokens)/1_000_000)
		return strings.TrimSuffix(formatted, ".0") + "M"
	}
	if tokens >= 1_000 {
		formatted := fmt.Sprintf("%.1f", float64(tokens)/1_000)
		return strings.TrimSuffix(formatted, ".0") + "k"
	}
	return fmt.Sprintf("%d", tokens)
}

func noticeRuntimeDisplayName(runtimeType string) string {
	switch strings.TrimSpace(runtimeType) {
	case "claude":
		return "Claude Code"
	case "codex":
		return "Codex"
	case "pi":
		return "Pi"
	case "antigravity":
		return "Antigravity"
	case "gemini":
		return "Gemini CLI"
	case "cursor":
		return "Cursor CLI"
	case "opencode":
		return "OpenCode"
	case "hermes":
		return "Hermes"
	case "dsh":
		return "DeepSeek Harness"
	default:
		return strings.TrimSpace(runtimeType)
	}
}

func formatNoticeRuntimeEndpoint(runtimeType, model, modelLabel, effort string, includeEffort bool) string {
	runtimeName := noticeRuntimeDisplayName(runtimeType)
	displayModel := strings.TrimSpace(modelLabel)
	if displayModel == "" {
		displayModel = strings.TrimSpace(model)
	}
	var base string
	switch {
	case displayModel != "" && runtimeName != "":
		lowerModel := strings.ToLower(displayModel)
		lowerRuntime := strings.ToLower(runtimeName)
		if lowerModel == lowerRuntime || strings.HasPrefix(lowerModel, lowerRuntime+" ") || strings.HasSuffix(strings.ToLower(strings.TrimSpace(model)), "-default") {
			base = displayModel
		} else {
			base = displayModel + " · " + runtimeName
		}
	case displayModel != "":
		base = displayModel
	default:
		base = runtimeName
	}
	if includeEffort && strings.TrimSpace(effort) != "" {
		if base != "" {
			return base + " (" + strings.TrimSpace(effort) + ")"
		}
		return strings.TrimSpace(effort)
	}
	return base
}

func noticeScopeDisplayName(scope string) string {
	switch strings.TrimSpace(scope) {
	case "chat":
		return "This chat only"
	case "computer":
		return "Computer default"
	case "deferred":
		return "After run"
	default:
		return "Agent default"
	}
}

// Empty reports an identity change notice with nothing to announce.
func (n Notice) Empty() bool {
	return n.Type == "agent_profile_changed" && (n.Changes == nil || len(*n.Changes) == 0) &&
		(n.InstructionsChanged == nil || !*n.InstructionsChanged)
}

// Text is the plain-text line clients without notice support show.
func (n Notice) Text(author store.Actor) string {
	switch n.Type {
	case "agent_created":
		if n.ApprovedBy != nil {
			return author.DisplayName + " created " + n.Agent.DisplayName + " after " + n.ApprovedBy.DisplayName + " approved it."
		}
		return author.DisplayName + " created " + n.Agent.DisplayName + " and added it to this Room."
	case "member_added":
		return author.DisplayName + " added " + n.Member.DisplayName + " to this Room."
	case "web_site_access":
		if n.PageCount == 1 {
			return fmt.Sprintf("%s read 1 page on %s using your signed-in browser.", author.DisplayName, n.SiteDomain)
		}
		return fmt.Sprintf("%s read %d pages on %s using your signed-in browser.", author.DisplayName, n.PageCount, n.SiteDomain)
	case "web_search_tip":
		if n.Reason == "quota_tip" {
			if n.Backend != "" {
				return fmt.Sprintf("%s search quota was reached; switched to local and free search. Manage Web search in Connectors.", n.Backend)
			}
			return "Search provider quota was reached; switched to local and free search. Manage Web search in Connectors."
		}
		return "Searched via local and free sources. Configure Web search in Connectors."
	case "web_local_search_updated":
		if n.Enabled != nil && !*n.Enabled {
			return fmt.Sprintf("%s disabled local search.", author.DisplayName)
		}
		var sources []string
		if n.Sources != nil {
			sources = *n.Sources
		}
		return fmt.Sprintf("%s updated local search (%s; %d results).", author.DisplayName, strings.Join(sources, ", "), n.Limit)
	case "context_compacted":
		if n.FallbackModel != "" {
			text := fmt.Sprintf("Context compacted with fallback model %s", n.FallbackModel)
			switch {
			case n.TokensBefore != nil && n.TokensAfter != nil:
				return fmt.Sprintf("%s · %s → %s tokens", text, formatCompactNoticeTokens(*n.TokensBefore), formatCompactNoticeTokens(*n.TokensAfter))
			case n.TokensBefore != nil:
				return fmt.Sprintf("%s · %s tokens before", text, formatCompactNoticeTokens(*n.TokensBefore))
			case n.TokensAfter != nil:
				return fmt.Sprintf("%s · %s tokens", text, formatCompactNoticeTokens(*n.TokensAfter))
			default:
				return text
			}
		}
		switch {
		case n.TokensBefore != nil && n.TokensAfter != nil:
			return fmt.Sprintf("Context compacted · %s → %s tokens", formatCompactNoticeTokens(*n.TokensBefore), formatCompactNoticeTokens(*n.TokensAfter))
		case n.TokensBefore != nil:
			return fmt.Sprintf("Context compacted · %s tokens before", formatCompactNoticeTokens(*n.TokensBefore))
		case n.TokensAfter != nil:
			return fmt.Sprintf("Context compacted · %s tokens", formatCompactNoticeTokens(*n.TokensAfter))
		default:
			return "Context compacted"
		}
	case "runtime_switched":
		sameTarget := n.FromRuntimeType == n.ToRuntimeType && n.FromModel == n.ToModel
		fromLabel := formatNoticeRuntimeEndpoint(n.FromRuntimeType, n.FromModel, n.FromModelLabel, n.FromReasoningEffort, sameTarget)
		toLabel := formatNoticeRuntimeEndpoint(n.ToRuntimeType, n.ToModel, n.ToModelLabel, n.ToReasoningEffort, sameTarget)
		scopeLabel := noticeScopeDisplayName(n.Scope)
		switch {
		case fromLabel != "" && toLabel != "":
			return fmt.Sprintf("%s → %s · %s", fromLabel, toLabel, scopeLabel)
		case toLabel != "":
			return fmt.Sprintf("Switched runtime to %s · %s", toLabel, scopeLabel)
		default:
			return fmt.Sprintf("Switched runtime · %s", scopeLabel)
		}
	}
	before := n.Agent.DisplayName
	fields := make([]string, 0, 3)
	var changes []FieldChange
	if n.Changes != nil {
		changes = *n.Changes
	}
	for _, change := range changes {
		if change.Field == "name" {
			before = change.Before
		}
		fields = append(fields, change.Field)
	}
	if n.InstructionsChanged != nil && *n.InstructionsChanged {
		fields = append(fields, "instructions")
	}
	if n.Initialized != nil && *n.Initialized {
		if author.ID == n.Agent.ID {
			return before + " set up its identity as " + n.Agent.DisplayName + "."
		}
		return author.DisplayName + " set up " + before + " as " + n.Agent.DisplayName + "."
	}
	return author.DisplayName + " updated " + n.Agent.DisplayName + ": " + strings.Join(fields, ", ") + "."
}

// CreateNotice writes and publishes the notice in the caller's transaction. A Room
// whose deletion has started takes no notice, so a retried job never fails on
// it; the result is then empty.
func CreateNotice(ctx context.Context, queries *store.Queries, tenantID, roomID string, author store.Actor, notice Notice) (Result, error) {
	return CreateNoticeWithID(ctx, queries, "", tenantID, roomID, author, notice)
}

// CreateNoticeWithID writes and publishes the notice at most once for messageID
// in the caller's transaction. When messageID is non-empty and already exists,
// it succeeds without publishing a duplicate.
func CreateNoticeWithID(ctx context.Context, queries *store.Queries, messageID, tenantID, roomID string, author store.Actor, notice Notice) (Result, error) {
	if notice.Empty() {
		return Result{}, nil
	}
	if messageID != "" {
		exists, err := queries.HasMessageByID(ctx, messageID)
		if err != nil {
			return Result{}, err
		}
		if exists {
			return Result{}, nil
		}
	}
	if _, err := queries.GetActiveRoomForMutation(ctx, roomID); errors.Is(err, pgx.ErrNoRows) {
		return Result{}, nil
	} else if err != nil {
		return Result{}, err
	}
	encoded, err := json.Marshal(notice)
	if err != nil {
		return Result{}, err
	}
	text := notice.Text(author)
	return Create(ctx, queries, Draft{
		ID: messageID, TenantID: tenantID, RoomID: roomID, Author: author, Kind: "room_notice",
		Validated: true, Mentions: []store.Actor{}, Notice: encoded,
		Content: Content{RawMessage: text, Segments: []Segment{{Type: "text", Content: text}}},
	})
}
