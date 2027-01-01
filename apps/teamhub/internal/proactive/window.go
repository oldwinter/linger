package proactive

import (
	"context"
	"errors"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/fence"
)

// WindowSize is how many ordinary messages of an AnotherMe direct Room the
// Agent's proactive review judges at once.
const WindowSize = 20

const (
	maxWakeBodyRunes    = 20000
	maxPlanItemRunes    = 1000
	maxPlanDueTextRunes = 200
)

var planDelimiterTagPattern = regexp.MustCompile(
	`(?i)<\s*/?\s*(items|part-1|rules|mandate_rules|open_items|triage_summary|follow_up_event)\b[^<>\r\n]*>?`,
)

var followUpDelimiterTagPattern = regexp.MustCompile(
	`(?i)<\s*/?\s*follow_up_event\b[^<>\r\n]*>?`,
)

var angleBracketEscaper = strings.NewReplacer("<", "&lt;", ">", "&gt;")

func neutralizePlanDelimiterTags(raw string) string {
	cleaned := fence.NeutralizeTags(raw)
	return planDelimiterTagPattern.ReplaceAllStringFunc(cleaned, angleBracketEscaper.Replace)
}

// neutralizeAndTruncate repeats tag neutralization and rune truncation until
// reaching a fixed point so a rune cut never exposes a newly matching tag at
// the boundary (for example "< / system-remindera" truncated to 19 runes).
func neutralizeAndTruncate(raw string, maxRunes int, neutralize func(string) string) string {
	out := raw
	for {
		truncated := truncateRunes(neutralize(out), maxRunes)
		if truncated == out {
			return out
		}
		out = truncated
	}
}

// ErrNotAnotherMeRoom means the Agent is not the active AnotherMe of the Room.
var ErrNotAnotherMeRoom = errors.New("not an active AnotherMe direct Room")

// ErrWindowMoved means another review advanced the window first.
var ErrWindowMoved = errors.New("conversation window already judged")

// WindowMessage is one ordinary message of a review window.
type WindowMessage struct {
	ID        string    `json:"id"`
	Author    string    `json:"author"`
	Text      string    `json:"text"`
	CreatedAt time.Time `json:"created_at"`
}

// OpenItem is one current Tracking Item given to the review.
type OpenItem struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	Content    string     `json:"content"`
	DueAt      *time.Time `json:"due_at,omitempty"`
	DueText    *string    `json:"due_text,omitempty"`
	SourceDate *string    `json:"source_date,omitempty"`
}

// Keep the original wording and reference date for unresolved timing.
func previewItem(item store.ListProactiveTrackingItemsRow) OpenItem {
	open := OpenItem{ID: item.ID, Kind: item.Kind, Content: item.Content}
	if item.DueAt.Valid {
		open.DueAt = &item.DueAt.Time
	} else if item.DueText.Valid {
		open.DueText = &item.DueText.String
		open.SourceDate = &item.SourceDate
	}
	return open
}

// Window is the next unjudged window of twenty, when one is complete, with what
// the review judges it against.
type Window struct {
	JudgedCount int64           `json:"judged_count"`
	Messages    []WindowMessage `json:"messages"`
	Guideline   JudgeRules      `json:"guideline"`
	OpenItems   []OpenItem      `json:"open_items"`
}

// NextWindow returns the next complete window, or nil while fewer than twenty
// new messages exist. A Room seen for the first time starts after its history.
func (s *Service) NextWindow(ctx context.Context, agentManagementID, roomID string) (*Window, error) {
	queries := store.New(s.pool)
	room, err := s.anotherMeRoom(ctx, queries, agentManagementID, roomID)
	if err != nil {
		return nil, err
	}
	total, err := queries.CountRoomConversationMessages(ctx, roomID)
	if err != nil {
		return nil, err
	}
	judged, err := queries.GetConversationWindowProgress(ctx, roomID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, queries.StartConversationWindowProgress(ctx, store.StartConversationWindowProgressParams{
			RoomID: roomID, TenantID: room.TenantID, JudgedCount: total,
		})
	}
	if err != nil || total < judged+WindowSize {
		return nil, err
	}
	rows, err := queries.ListRoomConversationWindow(ctx, store.ListRoomConversationWindowParams{
		RoomID: roomID, Skip: judged, Take: WindowSize,
	})
	if err != nil || int64(len(rows)) < WindowSize {
		return nil, err
	}
	owner := Owner{TenantID: room.TenantID, ActorID: room.HumanActorID}
	guideline, err := s.guideline(ctx, owner)
	if err != nil {
		return nil, err
	}
	items, err := queries.ListProactiveTrackingItems(ctx, store.ListProactiveTrackingItemsParams{
		TenantID: owner.TenantID, OwnerActorID: owner.ActorID,
	})
	if err != nil {
		return nil, err
	}
	window := &Window{JudgedCount: judged, Guideline: guideline.JudgeRules(), OpenItems: []OpenItem{}}
	for _, row := range rows {
		author := "agent"
		if row.AuthorKind == "human" {
			author = "human"
		}
		window.Messages = append(window.Messages, WindowMessage{ID: row.ID, Author: author, Text: row.Body, CreatedAt: row.CreatedAt.Time})
	}
	for _, item := range items {
		window.OpenItems = append(window.OpenItems, previewItem(item))
	}
	return window, nil
}

// FinishWindow marks the window starting at judgedCount as judged.
func (s *Service) FinishWindow(ctx context.Context, agentManagementID, roomID string, judgedCount int64) error {
	if judgedCount < 0 || judgedCount > math.MaxInt64-WindowSize {
		return ErrInvalidEvent
	}
	queries := store.New(s.pool)
	if _, err := s.anotherMeRoom(ctx, queries, agentManagementID, roomID); err != nil {
		return err
	}
	changed, err := queries.AdvanceConversationWindowProgress(ctx, store.AdvanceConversationWindowProgressParams{
		RoomID: roomID, JudgedCount: judgedCount + WindowSize, ExpectedJudgedCount: judgedCount,
	})
	if err == nil && changed != 1 {
		err = ErrWindowMoved
	}
	return err
}

// QueueWake queues a hidden wake for the AnotherMe, spoken by its Human. It
// goes out once the Room has been quiet for three minutes.
func (s *Service) QueueWake(ctx context.Context, agentManagementID, roomID, body string) error {
	if strings.TrimSpace(body) == "" || !utf8.ValidString(body) || strings.ContainsRune(body, 0) || utf8.RuneCountInString(body) > maxWakeBodyRunes {
		return ErrInvalidEvent
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	room, err := s.anotherMeRoom(ctx, queries, agentManagementID, roomID)
	if err != nil {
		return err
	}
	human, err := queries.GetActor(ctx, store.GetActorParams{ID: room.HumanActorID, TenantID: room.TenantID})
	if err != nil {
		return err
	}
	agent, err := queries.GetActor(ctx, store.GetActorParams{ID: room.AgentActorID, TenantID: room.TenantID})
	if err != nil {
		return err
	}
	if err := reminder.EnqueueTx(ctx, tx, reminder.Wake{
		Source: reminder.SourceReview, TenantID: room.TenantID, RoomID: roomID, Author: human, Agent: agent, Body: body + "\n" + reminder.Prompt(reminder.Arranging, nil),
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// WindowTrackInput holds one lightweight tracking item emitted by Stage-1
// conversation-window triage without waking AnotherMe's Direct Room session.
type WindowTrackInput struct {
	Title     string
	Kind      string
	SourceKey string
	SourceRef string
	DueAt     *time.Time
}

// RecordWindowTrack records a lightweight tracking item for the AnotherMe direct
// Room's owner directly in memory_index.tracking_items without waking AnotherMe.
func (s *Service) RecordWindowTrack(ctx context.Context, agentManagementID, roomID string, input WindowTrackInput) (string, error) {
	title := sanitizeTriageText(input.Title, maxTriageTitleRunes)
	sourceKey := strings.TrimSpace(input.SourceKey)
	if title == "" || sourceKey == "" || len(sourceKey) > 200 || !utf8.ValidString(title) {
		return "", ErrInvalidEvent
	}
	queries := store.New(s.pool)
	room, err := s.anotherMeRoom(ctx, queries, agentManagementID, roomID)
	if err != nil {
		return "", err
	}
	sourceRef := strings.TrimSpace(input.SourceRef)
	if sourceRef == "" {
		sourceRef = "room:" + roomID
	}
	owner := Owner{TenantID: room.TenantID, ActorID: room.HumanActorID}
	return s.recordTriagedTrackingItem(ctx, owner, input.Kind, title, sourceKey, sourceRef, input.DueAt, s.clockNow())
}

// QueuePlanWake asks the Human's AnotherMe to plan Routines for the given open
// Tracking Items. Items that are gone or done are skipped; with none left, or
// without an AnotherMe Room, nothing is queued.
func (s *Service) QueuePlanWake(ctx context.Context, owner Owner, itemIDs []string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := reminder.QueueTrackingPlanTx(ctx, tx, reminder.TrackingOwner{TenantID: owner.TenantID, ActorID: owner.ActorID}, itemIDs); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func formatPlanWakeLines(rules []string, items []store.ListOpenTrackingItemsByIDRow) []string {
	lines := []string{reminder.Prompt(reminder.NightlyPlan, nil), "<part-1>"}
	for _, rule := range rules {
		lines = append(lines, "- "+sanitizePlanLine(rule, maxRuleRunes))
	}
	if len(rules) == 0 {
		lines = append(lines, "(none learned yet)")
	}
	lines = append(lines, "</part-1>", "<items>")
	for _, item := range items {
		line := "- " + sanitizePlanLine(item.ID, 128) + " (" + sanitizePlanLine(item.Kind, 64) + ") " + sanitizePlanLine(item.Content, maxPlanItemRunes)
		if item.DueAt.Valid {
			line += "; due: " + item.DueAt.Time.In(time.Local).Format("2006-01-02 15:04 -07:00")
		}
		if item.DueText.Valid {
			line += "; due text: " + sanitizePlanLine(item.DueText.String, maxPlanDueTextRunes)
		}
		lines = append(lines, line)
	}
	lines = append(lines, "</items>", reminder.Prompt(reminder.Arranging, nil))
	return lines
}

// sanitizePlanLine flattens newlines/control characters, neutralizes reserved
// prompt and plan delimiter tags (<part-1>, <items>, etc.), and caps rune count
// so untrusted Tracking Items cannot break out of the <items> fence.
func sanitizePlanLine(raw string, maxRunes int) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(trimmed))
	for _, r := range trimmed {
		switch {
		case unicode.IsSpace(r):
			b.WriteByte(' ')
		case unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" {
		return ""
	}
	return strings.TrimSpace(neutralizeAndTruncate(out, maxRunes, neutralizePlanDelimiterTags))
}

func (s *Service) anotherMeRoom(ctx context.Context, queries *store.Queries, agentManagementID, roomID string) (store.GetAnotherMeRoomForAgentRow, error) {
	room, err := queries.GetAnotherMeRoomForAgent(ctx, store.GetAnotherMeRoomForAgentParams{
		AgentManagementID: agentManagementID, RoomID: roomID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return room, ErrNotAnotherMeRoom
	}
	return room, err
}
