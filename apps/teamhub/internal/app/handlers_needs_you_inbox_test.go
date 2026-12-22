package app

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestNeedsYouInboxTrackingItemsSerializeRevisionAcrossAll100Entries(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	entries := make([]needsyouinbox.TrackingItemEntry, 0, 100)
	for i := 1; i <= 100; i++ {
		dueAt := now.Add(-time.Duration(101-i) * time.Minute)
		rev := int64(i + 2)
		if i == 1 {
			rev = 0
		}
		var snoozedUntil *time.Time
		snoozed := false
		if i == 75 {
			until := now.Add(2 * time.Hour)
			snoozedUntil = &until
			snoozed = true
		}
		entries = append(entries, needsyouinbox.TrackingItemEntry{
			ID:           fmt.Sprintf("trk_%03d", i),
			Kind:         "todo",
			Content:      fmt.Sprintf("Follow-up #%d", i),
			DueAt:        dueAt,
			SourceRef:    "/library/wiki",
			Revision:     rev,
			Overdue:      true,
			CreatedAt:    dueAt.Add(-time.Hour),
			UpdatedAt:    dueAt,
			SnoozedUntil: snoozedUntil,
			Snoozed:      snoozed,
		})
	}

	mapped := needsYouInboxTrackingItems(entries)
	payload, err := json.Marshal(httpapi.NeedsYouInboxResponse{
		GeneratedAt:      now,
		Counts:           httpapi.NeedsYouInboxCounts{NeedsYou: 99, Snoozed: 1, Waiting: 0},
		Decisions:        []httpapi.NeedsYouInboxDecisionItem{},
		WaitingWorkItems: []httpapi.NeedsYouInboxWorkItemEntry{},
		HerdrTerminals:   []httpapi.NeedsYouInboxHerdrTerminalItem{},
		DueTrackingItems: &mapped,
	})
	if err != nil {
		t.Fatalf("marshal NeedsYouInboxResponse: %v", err)
	}

	var decoded struct {
		DueTrackingItems []struct {
			ID       string `json:"id"`
			Revision *int64 `json:"revision"`
			Snoozed  bool   `json:"snoozed"`
		} `json:"due_tracking_items"`
	}
	if err := json.Unmarshal(payload, &decoded); err != nil {
		t.Fatalf("unmarshal NeedsYouInboxResponse: %v", err)
	}
	if len(decoded.DueTrackingItems) != 100 {
		t.Fatalf("len(due_tracking_items) = %d, want 100", len(decoded.DueTrackingItems))
	}
	if decoded.DueTrackingItems[0].Revision == nil || *decoded.DueTrackingItems[0].Revision != 1 {
		t.Fatalf("item #1 revision = %v, want 1 fallback", decoded.DueTrackingItems[0].Revision)
	}
	for idx := 50; idx < 100; idx++ {
		item := decoded.DueTrackingItems[idx]
		wantID := fmt.Sprintf("trk_%03d", idx+1)
		wantRev := int64(idx + 3)
		if item.ID != wantID || item.Revision == nil || *item.Revision != wantRev {
			t.Fatalf("item[%d] = (id=%q rev=%v), want (%q, %d)", idx, item.ID, item.Revision, wantID, wantRev)
		}
	}
	if !decoded.DueTrackingItems[74].Snoozed || decoded.DueTrackingItems[74].Revision == nil || *decoded.DueTrackingItems[74].Revision != 77 {
		t.Fatalf("snoozed item #75 = %+v, want snoozed=true rev=77", decoded.DueTrackingItems[74])
	}
}
