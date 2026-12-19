package workitem

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type acceptanceEvidence struct {
	Key        string `json:"key"`
	Kind       string `json:"kind"`
	Label      string `json:"label"`
	ItemNumber int64  `json:"item_number"`
	Detail     string `json:"detail,omitempty"`
	Reference  string `json:"reference,omitempty"`
}

func (review *Acceptance) hasEvidence(key string) bool {
	return key != "" && slices.ContainsFunc(review.Evidence, func(e acceptanceEvidence) bool { return e.Key == key })
}

func (review *Acceptance) addOutputs(item store.WorkItem) {
	for _, d := range DecodeDeliverables(item.DeliverablesJson) {
		if d.Ref == "" && d.Summary == "" {
			continue
		}
		kind := "deliverable"
		if d.Kind == "report" && d.Summary != "" {
			kind = "check"
		}
		key := item.ID + ":" + hex.EncodeToString(requestHash(d))
		if !review.hasEvidence(key) {
			review.Evidence = append(review.Evidence, acceptanceEvidence{
				Key: key, Kind: kind, Label: d.Label, ItemNumber: item.Number, Detail: d.Summary, Reference: d.Ref,
			})
		}
	}
}

func (review *Acceptance) loadEvidence(ctx context.Context, cmd humanItemCommand, writing bool) error {
	parent := cmd.item
	items := []string{parent.ID}
	numbers := map[string]int64{parent.ID: parent.Number}
	review.addOutputs(parent)
	var children, bound []string
	for _, row := range review.Rows {
		if row.ReworkID != "" && !slices.Contains(children, row.ReworkID) {
			children = append(children, row.ReworkID)
		}
		if id, _, ok := strings.Cut(row.EvidenceKey, ":"); ok {
			bound = append(bound, id)
		}
	}
	// Only include actual rework children from the review, never arbitrary
	// work item IDs supplied by a browser. Lock writers against resubmission.
	slices.Sort(children)
	for _, id := range children {
		var child store.WorkItem
		var err error
		if writing {
			child, err = cmd.queries.GetWorkItemForHumanForUpdate(ctx, store.GetWorkItemForHumanForUpdateParams{ID: id, AccountID: cmd.actor.AccountID.String})
		} else {
			child, err = cmd.queries.GetWorkItemForHuman(ctx, store.GetWorkItemForHumanParams{ID: id, AccountID: cmd.actor.AccountID.String})
		}
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return err
		}
		if child.TenantID != parent.TenantID || child.ParentWorkItemID.String != parent.ID || child.ArchivedAt.Valid {
			continue
		}
		if child.State != "resolved" {
			review.OpenRework = true
		}
		review.addOutputs(child)
		items = append(items, id)
		numbers[id] = child.Number
	}
	if writing {
		if err := lockDeliveryScope(ctx, cmd.tx, cmd.queries, parent); err != nil {
			return err
		}
		for _, id := range items[1:] {
			if err := document.LockTaskBoundDocuments(ctx, cmd.tx, parent.TenantID, id); err != nil {
				return err
			}
		}
	}
	docs, err := document.AcceptanceSourcesInTx(ctx, cmd.tx, cmd.actor.AccountID.String, parent.TenantID, items)
	if err != nil {
		return err
	}
	for _, d := range docs {
		review.Evidence = append(review.Evidence, acceptanceEvidence{
			Key: d.ItemID + ":" + hex.EncodeToString(requestHash(d)), Kind: "document", Label: d.Title, Reference: d.ID, ItemNumber: numbers[d.ItemID],
		})
	}
	comments, err := cmd.queries.ListAcceptanceComments(ctx, store.ListAcceptanceCommentsParams{Items: items, Bound: bound})
	if err != nil {
		return err
	}
	for _, c := range comments {
		if strings.TrimSpace(c.Body) == "" {
			continue
		}
		review.Evidence = append(review.Evidence, acceptanceEvidence{
			Key: fmt.Sprintf("%s:%d", c.ID, c.Version), Kind: "comment", Label: c.DisplayName, Detail: c.Body, ItemNumber: numbers[c.WorkItemID],
		})
	}
	return nil
}
