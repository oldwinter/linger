// Package workitem manages work item access, lifecycle, delivery and review.
package workitem

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// ErrAcceptanceRequired directs a normal completion to the guarded human review.
var ErrAcceptanceRequired = errors.New("work item requires checklist acceptance")

// AcceptanceChange is one versioned human edit or confirmation.
type AcceptanceChange struct {
	Action      string `json:"action"`
	Revision    int64  `json:"revision"`
	ItemVersion int64  `json:"item_version"`
	RowID       string `json:"row_id"`
	Text        string `json:"text"`
	EvidenceKey string `json:"evidence_key"`
	AgentID     string `json:"agent_id"`
	Confirmed   bool   `json:"confirmed"`
}

type acceptanceRow struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Status      string `json:"status"`
	EvidenceKey string `json:"evidence_key,omitempty"`
	Note        string `json:"note,omitempty"`
	ReworkID    string `json:"rework_id,omitempty"`
}

type acceptanceEvent struct {
	At     time.Time     `json:"at"`
	Action string        `json:"action"`
	Row    acceptanceRow `json:"row"`
}

// Persist references and human decisions only. Never persist a copy of the
// document, comment body or file reference in the checklist or command replay.
type acceptanceRecord struct {
	Rows          []acceptanceRow   `json:"rows"`
	History       []acceptanceEvent `json:"history"`
	OriginalAgent string            `json:"original_agent,omitempty"`
}

// Acceptance is the reviewer-only projection with currently accessible evidence.
type Acceptance struct {
	Rows          []acceptanceRow      `json:"rows"`
	History       []acceptanceEvent    `json:"history"`
	Revision      int64                `json:"revision"`
	ItemVersion   int64                `json:"item_version"`
	AgentID       string               `json:"agent_id,omitempty"`
	AgentName     string               `json:"agent_name,omitempty"`
	OpenRework    bool                 `json:"open_rework"`
	Evidence      []acceptanceEvidence `json:"evidence"`
	originalAgent string
}

// AcceptanceForHuman reads the checklist without opting the work item in.
func (s *Service) AcceptanceForHuman(ctx context.Context, accountID, itemID string) (Acceptance, error) {
	cmd, err := s.beginHumanItemCommand(ctx, accountID, itemID)
	if err != nil {
		return Acceptance{}, err
	}
	defer cmd.tx.Rollback(ctx)
	review, err := cmd.loadAcceptance(ctx, false)
	if err != nil {
		return Acceptance{}, err
	}
	return review, cmd.tx.Commit(ctx)
}

func (cmd humanItemCommand) loadAcceptance(ctx context.Context, writing bool) (Acceptance, error) {
	q, item, actor := cmd.queries, cmd.item, cmd.actor
	if actor.ID != item.CreatedByActorID {
		sponsor, err := q.IsAcceptanceSponsor(ctx, store.IsAcceptanceSponsorParams{
			TenantID: item.TenantID, ActorID: item.CreatedByActorID, SponsorActorID: actor.ID,
		})
		if err != nil {
			return Acceptance{}, err
		}
		if !sponsor {
			return Acceptance{}, ErrForbidden
		}
	}
	record, err := q.GetWorkItemAcceptance(ctx, store.GetWorkItemAcceptanceParams{WorkItemID: item.ID, TenantID: item.TenantID})
	saved := acceptanceRecord{Rows: []acceptanceRow{}, History: []acceptanceEvent{}}
	if err == nil {
		if record.ReviewerActorID != actor.ID {
			return Acceptance{}, ErrForbidden
		}
		if err = json.Unmarshal(record.Review, &saved); err != nil {
			return Acceptance{}, err
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return Acceptance{}, err
	}
	review := Acceptance{Revision: record.Revision, ItemVersion: item.Version, Rows: saved.Rows, History: saved.History,
		Evidence: []acceptanceEvidence{}, originalAgent: saved.OriginalAgent}
	agents, err := q.ListAcceptanceAgents(ctx, store.ListAcceptanceAgentsParams{WorkItemID: item.ID, TenantID: item.TenantID})
	if err != nil {
		return Acceptance{}, err
	}
	if len(agents) == 1 {
		a := agents[0]
		if review.originalAgent == "" {
			review.originalAgent = a.ID
		}
		if a.ID == review.originalAgent && a.Status == "active" && a.EffectiveOwnerActorID == actor.ID {
			review.AgentID, review.AgentName = a.ID, a.DisplayName
		}
	}
	if err := review.loadEvidence(ctx, cmd, writing); err != nil {
		return Acceptance{}, err
	}
	for i, row := range review.Rows {
		if row.Status == "passed" && !review.hasEvidence(row.EvidenceKey) {
			review.Rows[i].Status = "pending"
		}
	}
	return review, nil
}

// ChangeAcceptanceForHuman applies one edit and its side effects in a single transaction.
func (s *Service) ChangeAcceptanceForHuman(ctx context.Context, accountID, itemID, key string, input AcceptanceChange) (Result[struct{}], error) {
	var result Result[struct{}]
	cmd, err := s.beginHumanItemCommandWithOptions(ctx, accountID, itemID, input.Action == "rework" || input.Action == "accept")
	if err != nil {
		return result, err
	}
	defer cmd.tx.Rollback(ctx)
	op, hash := "acceptance:"+itemID, requestHash(input)
	if err := idempotency.Lock(ctx, cmd.tx, idempotency.ActorKey(cmd.actor.ID, op, key)); err != nil {
		return result, err
	}
	review, err := cmd.loadAcceptance(ctx, true)
	if err != nil {
		return result, err
	}
	if replay, found, err := lookupReplay[struct{}](ctx, cmd.tx, cmd.actor.ID, op, key, hash); err != nil {
		return result, err
	} else if found {
		return replay, cmd.tx.Commit(ctx)
	}
	if cmd.item.ArchivedAt.Valid || cmd.item.State == "resolved" || review.ItemVersion != input.ItemVersion || review.Revision != input.Revision {
		return result, ErrConflict
	}
	switch input.Action {
	case "accept":
		if !input.Confirmed || !review.ready() {
			return result, ErrConflict
		}
		if err := cmd.acceptDelivery(ctx); err != nil {
			return result, err
		}
		for _, row := range review.Rows {
			review.record(input.Action, row)
		}
	case "rework":
		if err := review.requestRework(ctx, cmd, input); err != nil {
			return result, err
		}
	default:
		if err := review.changeRow(input); err != nil {
			return result, err
		}
	}
	raw, err := json.Marshal(acceptanceRecord{Rows: review.Rows, History: review.History, OriginalAgent: review.originalAgent})
	if err != nil {
		return result, err
	}
	n, err := cmd.queries.SaveWorkItemAcceptance(ctx, store.SaveWorkItemAcceptanceParams{
		WorkItemID: itemID, TenantID: cmd.item.TenantID, ReviewerActorID: cmd.actor.ID, Revision: review.Revision + 1, Review: raw,
	})
	if err != nil {
		return result, err
	}
	if n != 1 {
		return result, ErrConflict
	}
	if err := createReplay(ctx, cmd.tx, cmd.actor.ID, op, key, hash, itemID, http.StatusNoContent, result.Value); err != nil {
		return result, err
	}
	if err := cmd.tx.Commit(ctx); err != nil {
		return result, err
	}
	if input.Action == "accept" {
		completed := "completed"
		s.notifyWorkItemSettled(ctx, Item{
			ID:         itemID,
			TenantID:   cmd.item.TenantID,
			State:      "resolved",
			Resolution: &completed,
		})
	}
	return result, nil
}

func (review *Acceptance) record(action string, row acceptanceRow) {
	review.History = append(review.History, acceptanceEvent{At: time.Now().UTC(), Action: action, Row: row})
}

func (review *Acceptance) ready() bool {
	if len(review.Rows) == 0 || review.OpenRework {
		return false
	}
	for _, row := range review.Rows {
		if row.Status != "passed" || !review.hasEvidence(row.EvidenceKey) {
			return false
		}
	}
	return true
}

func (review *Acceptance) changeRow(input AcceptanceChange) error {
	text := strings.TrimSpace(input.Text)
	if input.Action == "add" || input.Action == "edit" || input.Action == "missing" {
		if text == "" || containsInvalidText(text) || utf8.RuneCountInString(text) > 500 {
			return ErrInvalid
		}
	}
	if input.Action == "add" || input.Action == "edit" {
		if utf8.RuneCountInString(text) > 200 {
			return ErrInvalid
		}
		for _, row := range review.Rows {
			if row.Label == text {
				return ErrConflict
			}
		}
	}
	if input.Action == "add" {
		if len(review.Rows) >= 30 {
			return ErrInvalid
		}
		row := acceptanceRow{ID: ids.New("criterion"), Label: text, Status: "pending"}
		review.Rows = append(review.Rows, row)
		review.record(input.Action, row)
		return nil
	}
	i := slices.IndexFunc(review.Rows, func(row acceptanceRow) bool { return row.ID == input.RowID })
	if i < 0 {
		return ErrConflict
	}
	row := review.Rows[i]
	switch input.Action {
	case "edit":
		row.Label, row.Status, row.Note, row.EvidenceKey = text, "pending", "", ""
	case "remove":
		if !input.Confirmed || len(review.Rows) == 1 || review.OpenRework {
			return ErrConflict
		}
		review.record(input.Action, row)
		review.Rows = slices.Delete(review.Rows, i, i+1)
		return nil
	case "bind":
		if input.EvidenceKey == row.EvidenceKey || !review.hasEvidence(input.EvidenceKey) {
			return ErrConflict
		}
		row.EvidenceKey, row.Status, row.Note = input.EvidenceKey, "pending", ""
	case "pass":
		if !input.Confirmed || row.Status == "passed" || !review.hasEvidence(row.EvidenceKey) {
			return ErrConflict
		}
		row.Status, row.Note = "passed", ""
	case "missing":
		if row.Status == "missing" && row.Note == text {
			return ErrConflict
		}
		row.Status, row.Note = "missing", text
	default:
		return ErrInvalid
	}
	review.Rows[i] = row
	review.record(input.Action, row)
	return nil
}
