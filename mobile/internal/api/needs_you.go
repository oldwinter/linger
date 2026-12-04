package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Needs You inbox item kinds accepted by TeamHub snooze/unsnooze endpoints.
const (
	NeedsYouItemKindDecision      = "decision"
	NeedsYouItemKindWorkItem      = "work_item"
	NeedsYouItemKindHerdrTerminal = "herdr_terminal"
)

// Snooze preset identifiers shared with LingerX Web/Desktop Action Center.
const (
	SnoozePreset1h         = "1h"
	SnoozePresetLaterToday = "later_today"
	SnoozePresetTomorrow   = "tomorrow"
)

// ComputeSnoozeUntil computes the target wake time for one-tap snooze presets
// matching LingerX Web/Desktop Action Center semantics.
func ComputeSnoozeUntil(preset string, now time.Time) time.Time {
	if now.IsZero() {
		now = time.Now()
	}
	switch preset {
	case SnoozePreset1h:
		return now.Add(time.Hour)
	case SnoozePresetLaterToday:
		return now.Add(3 * time.Hour)
	case SnoozePresetTomorrow:
		local := now.In(now.Location())
		nextDay := local.AddDate(0, 0, 1)
		target := time.Date(nextDay.Year(), nextDay.Month(), nextDay.Day(), 9, 0, 0, 0, local.Location())
		if !target.After(now) {
			return now.Add(24 * time.Hour)
		}
		return target
	default:
		return now.Add(time.Hour)
	}
}

// NeedsYouInboxCounts summarizes pending decisions, waiting items, and snoozed items.
type NeedsYouInboxCounts struct {
	NeedsYou int `json:"needs_you"`
	Waiting  int `json:"waiting"`
	Snoozed  int `json:"snoozed"`
}

// NeedsYouInboxDecisionItem represents one pending decision card from the Needs You inbox.
type NeedsYouInboxDecisionItem struct {
	DecisionID                string          `json:"decision_id"`
	MessageID                 string          `json:"message_id"`
	RoomID                    string          `json:"room_id"`
	RoomName                  string          `json:"room_name"`
	RoomKind                  string          `json:"room_kind"`
	ParentRoomID              *string         `json:"parent_room_id,omitempty"`
	AlterEgoTaskID            *string         `json:"alter_ego_task_id,omitempty"`
	CreatedAt                 time.Time       `json:"created_at"`
	SnoozedUntil              *time.Time      `json:"snoozed_until,omitempty"`
	Snoozed                   bool            `json:"snoozed"`
	RoomMemberDecisionAllowed bool            `json:"room_member_decision_allowed"`
	Card                      json.RawMessage `json:"card"`
}

// FlexTurn unmarshals a herdr-core terminal turn field whether encoded as a
// JSON integer (TeamHub public API) or a JSON string (legacy test fixtures).
type FlexTurn string

// UnmarshalJSON accepts either a JSON number or a JSON string.
func (f *FlexTurn) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		*f = ""
		return nil
	}
	if strings.HasPrefix(trimmed, "\"") {
		var s string
		if err := json.Unmarshal(data, &s); err != nil {
			return err
		}
		*f = FlexTurn(s)
		return nil
	}
	var num json.Number
	if err := json.Unmarshal(data, &num); err != nil {
		return err
	}
	*f = FlexTurn(num.String())
	return nil
}

// Int returns the parsed integer turn number when present and numeric.
func (f FlexTurn) Int() (int, bool) {
	n, err := strconv.Atoi(strings.TrimSpace(string(f)))
	if err != nil {
		return 0, false
	}
	return n, true
}

// NeedsYouInboxHerdrTerminalItem represents one blocked herdr-core terminal in the Needs You inbox.
type NeedsYouInboxHerdrTerminalItem struct {
	ID             string     `json:"id"`
	ComputerID     string     `json:"computer_id"`
	ComputerName   string     `json:"computer_name"`
	ComputerOnline bool       `json:"computer_online"`
	Address        string     `json:"address"`
	Machine        *string    `json:"machine,omitempty"`
	Turn           FlexTurn   `json:"turn"`
	StatusMs       int64      `json:"status_ms"`
	App            *string    `json:"app,omitempty"`
	Name           *string    `json:"name,omitempty"`
	Cwd            *string    `json:"cwd,omitempty"`
	Title          *string    `json:"title,omitempty"`
	RoomID         *string    `json:"room_id,omitempty"`
	RoomName       *string    `json:"room_name,omitempty"`
	WorkItemID     *string    `json:"work_item_id,omitempty"`
	BlockKind      *string    `json:"block_kind,omitempty"`
	BlockReason    *string    `json:"block_reason,omitempty"`
	Tail           *string    `json:"tail,omitempty"`
	UpdatedAt      time.Time  `json:"updated_at"`
	SnoozedUntil   *time.Time `json:"snoozed_until,omitempty"`
	Snoozed        bool       `json:"snoozed"`
}

// NeedsYouInboxWorkItemEntry represents one waiting Work Item or approval-blocked
// delegated Task surfaced in the Needs You inbox.
type NeedsYouInboxWorkItemEntry struct {
	WorkItem           WorkItem `json:"work_item"`
	OriginRoomName     *string  `json:"origin_room_name,omitempty"`
	NeedsApproval      bool     `json:"needs_approval"`
	PendingDecisionIDs []string `json:"pending_decision_ids"`
	Snoozed            bool     `json:"snoozed"`
}

// NeedsYouInboxResponse is returned by GET /v0/tenants/{tenantId}/inbox/needs-you.
type NeedsYouInboxResponse struct {
	GeneratedAt      time.Time                        `json:"generated_at"`
	Counts           NeedsYouInboxCounts              `json:"counts"`
	Decisions        []NeedsYouInboxDecisionItem      `json:"decisions"`
	WaitingWorkItems []NeedsYouInboxWorkItemEntry     `json:"waiting_work_items"`
	HerdrTerminals   []NeedsYouInboxHerdrTerminalItem `json:"herdr_terminals"`
}

// NeedsYouSnoozeResponse is returned by snooze and unsnooze Needs You endpoints.
type NeedsYouSnoozeResponse struct {
	ItemKind     string     `json:"item_kind"`
	ItemID       string     `json:"item_id"`
	SnoozedUntil *time.Time `json:"snoozed_until,omitempty"`
}

// GetNeedsYouInbox fetches pending decision cards, waiting work items, and
// blocked herdr-core coding terminals for tenantID.
func (c *Client) GetNeedsYouInbox(ctx context.Context, tenantID string, includeSnoozed bool, limit int) (NeedsYouInboxResponse, error) {
	q := url.Values{}
	if includeSnoozed {
		q.Set("include_snoozed", "true")
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	path := "/v0/tenants/" + url.PathEscape(tenantID) + "/inbox/needs-you" + BuildQuery(q)
	var out NeedsYouInboxResponse
	if err := c.DoJSON(ctx, http.MethodGet, path, nil, &out); err != nil {
		return NeedsYouInboxResponse{}, err
	}
	return out, nil
}

// SnoozeNeedsYouItem snoozes one Needs You inbox item until snoozedUntil.
func (c *Client) SnoozeNeedsYouItem(ctx context.Context, tenantID, itemKind, itemID string, snoozedUntil time.Time) (NeedsYouSnoozeResponse, error) {
	path := "/v0/tenants/" + url.PathEscape(tenantID) + "/inbox/needs-you/snooze"
	body := map[string]any{
		"item_kind":     itemKind,
		"item_id":       itemID,
		"snoozed_until": snoozedUntil.UTC().Format(time.RFC3339),
	}
	var out NeedsYouSnoozeResponse
	if err := c.DoJSON(ctx, http.MethodPost, path, body, &out); err != nil {
		return NeedsYouSnoozeResponse{}, err
	}
	return out, nil
}

// UnsnoozeNeedsYouItem clears the snooze on one Needs You inbox item.
func (c *Client) UnsnoozeNeedsYouItem(ctx context.Context, tenantID, itemKind, itemID string) (NeedsYouSnoozeResponse, error) {
	path := "/v0/tenants/" + url.PathEscape(tenantID) + "/inbox/needs-you/unsnooze"
	body := map[string]any{
		"item_kind": itemKind,
		"item_id":   itemID,
	}
	var out NeedsYouSnoozeResponse
	if err := c.DoJSON(ctx, http.MethodPost, path, body, &out); err != nil {
		return NeedsYouSnoozeResponse{}, err
	}
	return out, nil
}
