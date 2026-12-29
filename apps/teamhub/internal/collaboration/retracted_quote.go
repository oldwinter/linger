package collaboration

import (
	"bytes"
	"context"
	"encoding/json"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func cleanedQuoteOperation(roomID string) string {
	return "createMessageWithoutWithdrawnQuotes:" + roomID
}

// Replays keep the original receipt and idempotency key, but a stored response
// can contain previews which were visible only at the first POST.
func replayRoomMessage(ctx context.Context, tx pgx.Tx, queries *store.Queries, key idempotency.Key, request httpapi.MessageCreateRequest, hash []byte, tenantID, roomID string) (idempotency.Result, bool, error) {
	record, originalHash, found, err := idempotency.Stored(ctx, tx, key)
	if err != nil || !found {
		return idempotency.Result{}, false, err
	}
	var receipt struct {
		ID       string `json:"id"`
		Contexts []struct {
			ID string `json:"message_id"`
		} `json:"context_messages"`
	}
	if err := json.Unmarshal(record.Body, &receipt); err != nil {
		return idempotency.Result{}, false, err
	}
	visible, err := queries.VisibleReplyTarget(ctx, store.VisibleReplyTargetParams{TenantID: tenantID, RoomID: roomID, MessageID: receipt.ID})
	if err != nil {
		return idempotency.Result{}, false, err
	}
	if !visible {
		if !bytes.Equal(hash, originalHash) {
			return idempotency.Result{}, false, idempotency.ErrConflict
		}
		return idempotency.Result{}, false, pgx.ErrNoRows
	}
	original := make([]string, 0, len(receipt.Contexts))
	for _, c := range receipt.Contexts {
		original = append(original, c.ID)
	}
	var kept []string
	body := record.Body
	if len(original) > 0 {
		rows, err := queries.ListMessageContextsForMessages(ctx, []string{receipt.ID})
		if err != nil {
			return idempotency.Result{}, false, err
		}
		for _, row := range rows {
			kept = append(kept, row.ContextMessageID)
		}
		if !slices.Equal(original, kept) {
			var fields map[string]json.RawMessage
			if err := json.Unmarshal(body, &fields); err != nil {
				return idempotency.Result{}, false, err
			}
			var previews []json.RawMessage
			if err := json.Unmarshal(fields["context_messages"], &previews); err != nil {
				return idempotency.Result{}, false, err
			}
			filtered := previews[:0]
			for i, id := range original {
				if slices.Contains(kept, id) {
					filtered = append(filtered, previews[i])
				}
			}
			if len(filtered) == 0 {
				delete(fields, "context_messages")
			} else {
				fields["context_messages"], err = json.Marshal(filtered)
				if err != nil {
					return idempotency.Result{}, false, err
				}
			}
			body, err = json.Marshal(fields)
			if err != nil {
				return idempotency.Result{}, false, err
			}
		}
	}
	if !bytes.Equal(hash, originalHash) {
		// Only the exact removal of unavailable references can be retried
		// with a different request. Reconstruct and verify every other field.
		var submitted []string
		if request.ContextMessageIds != nil {
			submitted = *request.ContextMessageIds
		}
		if !slices.Equal(submitted, kept) {
			return idempotency.Result{}, false, idempotency.ErrConflict
		}
		request.ContextMessageIds = nil
		if len(original) > 0 {
			request.ContextMessageIds = &original
		}
		restoredHash := idempotency.HashRequest(request)
		if len(original) == len(kept) || !bytes.Equal(restoredHash, originalHash) {
			// Only issued after resolveContexts verified each omitted target
			// was a fully withdrawn Message of this same tenant and Room.
			key.Operation = cleanedQuoteOperation(roomID)
			cleaned, found, err := idempotency.Lookup(ctx, tx, key, restoredHash)
			if err != nil {
				return idempotency.Result{}, false, err
			}
			if !found || cleaned.ResourceID != receipt.ID {
				return idempotency.Result{}, false, idempotency.ErrConflict
			}
		}
	}
	return idempotency.Result{Status: record.Status, Body: body, Replay: true}, true, nil
}
