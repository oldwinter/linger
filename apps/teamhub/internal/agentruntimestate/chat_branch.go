// Package agentruntimestate manages durable Agent Runtime contexts, inputs,
// Local Runs, and sessions in TeamHub.
package agentruntimestate

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var branchCredential = regexp.MustCompile(`(?i)(?:[a-z][a-z0-9+.-]*://[^\s/]+@|(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|signature)["']?\s*[:=]|\b(?:basic|bearer)\s+)`)

// ChatBranchText is shared by the comparison and the fresh-session reminder.
// Never carry actionable segments, card bodies, attachment handles or mentions.
// Check the entire text before clipping so a split token cannot escape redaction.
func ChatBranchText(row store.ReadChatBranchRow) string {
	if row.IsCard {
		return ""
	}
	var segments []struct {
		Type    string `json:"type"`
		Content string `json:"content"`
	}
	if json.Unmarshal(row.Segments, &segments) != nil {
		return ""
	}
	var plain strings.Builder
	for _, segment := range segments {
		if segment.Type == "text" {
			plain.WriteString(segment.Content)
		}
	}
	return SafeBranchText(plain.String())
}

// SafeBranchText applies the same credential filter to titles and excerpts.
func SafeBranchText(raw string) string {
	body := strings.TrimSpace(raw)
	if branchCredential.MatchString(body) || RedactRoutineRunText(body) != body {
		return ""
	}
	return body
}

// Read the branch point by reference, only on a fresh session. Existing Room
// history stays last, and keeps its own pagination cursor and inbox identity.
func withBranchContext(ctx context.Context, queries *store.Queries, owner contextRecord, recent *RecentMessages) (*RecentMessages, error) {
	rows, err := queries.ReadChatBranch(ctx, store.ReadChatBranchParams{
		BranchID: owner.RoomID.String, AgentID: owner.AgentActorID, TenantID: owner.TenantID,
	})
	if err != nil {
		return nil, err
	}
	var shared []RecentMessage
	for _, row := range rows {
		if row.Route != "context" {
			continue
		}
		body := ChatBranchText(row)
		if body == "" {
			continue
		}
		kind := "agent"
		if row.IsHuman {
			kind = "human"
		}
		text, truncated := truncateRunes(body, recentMessageMaxRunes)
		shared = append(shared, RecentMessage{
			MessageID: row.ID, Author: "Branch history", AuthorKind: kind,
			Body: text, Truncated: truncated, CreatedAt: row.CreatedAt.Time.UTC(),
		})
	}
	if len(shared) == 0 {
		return recent, nil
	}
	if recent == nil {
		recent = &RecentMessages{InboxID: "room:" + owner.RoomID.String}
	}
	recent.Messages = append(shared, recent.Messages...)
	return recent, nil
}
