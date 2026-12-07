package pushbridge

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestBuildOSWidgetPinnedSnapshotZeroSecretsAndCaps(t *testing.T) {
	widgets := make([]api.PinnedWidget, 0, 8)
	for i := 0; i < 8; i++ {
		metrics := make([]api.PinnedWidgetSummaryMetric, 0, 6)
		for j := 0; j < 6; j++ {
			metrics = append(metrics, api.PinnedWidgetSummaryMetric{
				Label: fmt.Sprintf("Metric %d", j+1),
				Value: fmt.Sprintf("%d%%", (j+1)*10),
				Tone:  api.PinnedWidgetMetricPositive,
			})
		}
		widgets = append(widgets, api.PinnedWidget{
			ID:           fmt.Sprintf("pw_%d", i+1),
			SourceRoomID: "room_eng",
			Title:        fmt.Sprintf("Card %d sk-proj-secret123456789012345678", i+1),
			HTMLFragment: `<script>window.steal("RAW_HTML_MUST_NEVER_APPEAR")</script>`,
			SummaryJSON: api.PinnedWidgetSummary{
				Headline:     "Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb path /Users/bob/.config/token",
				Metrics:      metrics,
				UpdatedLabel: "1m ago",
			},
			SizePreset:    api.PinnedWidgetSizeMedium,
			DesktopPinned: i < 2,
		})
	}

	now := time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC)
	snap := BuildOSWidgetPinnedSnapshot("host_mac", "Studio Mac", widgets, now)
	if snap.SchemaVersion != 1 || snap.TotalCount != 8 || snap.DesktopCount != 2 {
		t.Fatalf("unexpected snapshot header: %+v", snap)
	}
	if len(snap.Cards) != MaxOSWidgetPinnedCards {
		t.Fatalf("cards len = %d, want %d", len(snap.Cards), MaxOSWidgetPinnedCards)
	}
	for _, card := range snap.Cards {
		if len(card.Metrics) != MaxOSWidgetMetricsPerCard {
			t.Fatalf("card %s metrics len = %d, want %d", card.ID, len(card.Metrics), MaxOSWidgetMetricsPerCard)
		}
		if !strings.HasPrefix(card.DeepLinkURI, "lingerx://widget/"+card.ID) {
			t.Fatalf("unexpected deep link URI: %q", card.DeepLinkURI)
		}
	}

	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatalf("marshal snapshot: %v", err)
	}
	body := string(raw)
	for _, forbidden := range []string{"html_fragment", "RAW_HTML_MUST_NEVER_APPEAR", "<script>", "sk-proj-", "eyJhbGci", "/Users/bob"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("OS widget JSON leaked %q: %s", forbidden, body)
		}
	}
}
