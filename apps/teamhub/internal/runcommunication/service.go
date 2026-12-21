// Package runcommunication implements the fixed, target-free tool contract for
// a signed foreground Run. The existing message and card writers still own
// authorization, publication, receipts and transaction boundaries.
package runcommunication

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// MessageSender is the narrow message writer used by native Run communication.
type MessageSender interface {
	Send(context.Context, string, agentsendmessage.Input) (agentsendmessage.Result, error)
}

// Service executes native Run communication actions after signed admission.
type Service struct {
	Pool     *pgxpool.Pool
	Auth     agentauth.Authorizer
	Messages MessageSender
	Cards    *typedcard.Service
}

// Request is the fixed native communication payload.
type Request struct {
	Action  string   `json:"action"`
	Receipt string   `json:"receipt,omitempty"`
	Digest  string   `json:"digest,omitempty"`
	Text    string   `json:"text,omitempty"`
	Options []string `json:"options,omitempty"`
}

func (r Request) validate() (string, bool) {
	if r.Action == "status" {
		return r.Receipt, (r.Receipt == "reply" || r.Receipt == "progress" || r.Receipt == "decision") &&
			r.Text == "" && r.Options == nil
	}
	if r.Digest != "" {
		return "", false
	}
	text := strings.TrimSpace(r.Text)
	if text == "" || text == "NO_REPLY" || len(r.Text) > 16384 || r.Receipt != "" {
		return "", false
	}
	switch r.Action {
	case "reply", "progress":
		return r.Action, r.Options == nil
	case "decision":
		if len(r.Options) < 2 || len(r.Options) > 6 || utf8.RuneCountInString(text) > 2000 {
			return "", false
		}
		seen := map[string]bool{}
		for _, label := range r.Options {
			label = strings.TrimSpace(label)
			if label == "" || seen[label] || utf8.RuneCountInString(label) > 200 {
				return "", false
			}
			seen[label] = true
		}
		return r.Action, true
	}
	return "", false
}

// Execute never sends a message when confirming a previous request. Absence of
// a receipt is inconclusive, including while the original request is in flight.
func (s Service) Execute(ctx context.Context, token string, r Request) (bool, error) {
	action, ok := r.validate()
	if !ok {
		return false, agentauth.ErrInvalid
	}
	permission := "send_message"
	if action == "decision" {
		permission = "ask_user"
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	auth, err := s.Auth.AuthorizeInTx(ctx, tx, token, permission)
	if err != nil {
		return false, err
	}
	if auth.IsReadOnlySweep() || auth.ExternalAttribution.ExternalNonOwner || auth.RoomID == "" ||
		auth.Principal == nil || auth.RunToken == nil || auth.RoomID != auth.RunToken.ContextID || auth.RunID != auth.RunToken.RunID {
		return false, agentauth.ErrForbidden
	}
	q := store.New(tx)
	b, err := agentauth.ResolveRunInbox(ctx, q, auth.Principal)
	if err != nil {
		return false, err
	}
	if r.Action == "status" {
		rec, storedHash, found, err := idempotency.Stored(ctx, tx, b.ReceiptKey(action))
		if err != nil || !found || rec.Reserved || rec.ResourceID == "" {
			return false, err
		}
		if action == "decision" {
			if rec.Status != http.StatusCreated {
				return false, nil
			}
		} else if rec.Status != http.StatusOK || rec.InvocationID != b.Invocation(action) {
			return false, nil
		}
		if r.Digest != "" {
			digest, err := hex.DecodeString(r.Digest)
			if err != nil || len(digest) != sha256.Size || !bytes.Equal(digest, storedHash) {
				return false, nil
			}
		}
		// A receipt identifies the publication, but only a matching, attributed
		// Message confirms this action. Never fetch a body for a status check.
		var confirmed bool
		err = tx.QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM messages m
			WHERE m.id=$1 AND m.tenant_id=$2 AND m.room_id=$3 AND m.author_actor_id=$4
			AND m.local_run_id=$5 AND m.message_kind='conversation' AND m.continues=$6
			AND EXISTS (SELECT 1 FROM decisions d WHERE d.message_id=m.id)=$7
		)`, rec.ResourceID, b.TenantID, b.RoomID, b.ActorID, b.RunID, action != "reply", action == "decision").Scan(&confirmed)
		return confirmed, err
	}
	// The existing writers acquire Run locks before Room locks and revalidate
	// these facts. Do not hold admission locks while entering either writer.
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	encoded, err := json.Marshal(r)
	if err != nil {
		return false, err
	}
	hash := sha256.Sum256(encoded)
	if action == "decision" {
		choices := make([]typedcard.DecisionQuestionOption, len(r.Options))
		for i, label := range r.Options {
			choices[i] = typedcard.DecisionQuestionOption{ID: string(rune('a' + i)), Label: label}
		}
		result, err := s.Cards.CreateDecision(ctx, b.RoomID, auth.AgentID, b.ReceiptKey(action).Key, hash[:], typedcard.DecisionCommand{
			Principal: auth.Principal, DeciderActorID: auth.SponsorActorID, RunInbox: &b, RunID: b.RunID,
			Question: &typedcard.QuestionDecision{Prompt: r.Text, Questions: []typedcard.DecisionQuestion{
				{ID: "choice", Prompt: r.Text, Input: "radio", Options: choices},
			}},
		})
		return err == nil && result.MessageID != "", err
	}
	result, err := s.Messages.Send(ctx, token, agentsendmessage.Input{
		RunInbox: &b, RunDigest: hash, InvocationID: b.Invocation(action), InboxID: b.InboxID, SourceMessageID: b.SourceID,
		Continues: action == "progress",
		Atomic:    &agentsendmessage.AtomicInput{Segments: []agentsendmessage.PreparedSegment{{Type: "text", Content: r.Text}}},
	})
	return err == nil && result.Accepted && result.MessageID != "" && result.InboxID == b.InboxID, err
}
