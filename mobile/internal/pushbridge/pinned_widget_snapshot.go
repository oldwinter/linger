package pushbridge

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/deeplink"
)

const (
	// MaxOSWidgetPinnedCards caps how many cards are projected into an iOS WidgetKit
	// or Android Glance structured summary snapshot.
	MaxOSWidgetPinnedCards = 6
	// MaxOSWidgetMetricsPerCard caps visible metric slots per OS home-screen widget card.
	MaxOSWidgetMetricsPerCard = 4
	maxOSWidgetTitleRunes     = 48
	maxOSWidgetHeadlineRunes  = 96
	maxOSWidgetMetricRunes    = 28
	maxOSWidgetUpdatedRunes   = 32
)

// OSWidgetMetric is one sanitized, zero-secret metric exposed to OS home-screen widgets.
type OSWidgetMetric struct {
	Label string `json:"label"`
	Value string `json:"value"`
	Tone  string `json:"tone"` // "neutral" | "positive" | "warning" | "danger"
}

// OSWidgetPinnedCard is one secret-free structured summary entry for iOS WidgetKit
// and Android Glance. It intentionally omits html_fragment and auth state.
type OSWidgetPinnedCard struct {
	ID            string           `json:"id"`
	Title         string           `json:"title"`
	Headline      string           `json:"headline,omitempty"`
	Metrics       []OSWidgetMetric `json:"metrics,omitempty"`
	SizePreset    string           `json:"size_preset"`
	DesktopPinned bool             `json:"desktop_pinned"`
	UpdatedLabel  string           `json:"updated_label,omitempty"`
	DeepLinkURI   string           `json:"deep_link_uri"`
	RoomLinkURI   string           `json:"room_link_uri,omitempty"`
}

// OSWidgetPinnedSnapshot is the versioned, zero-secret JSON payload written to
// native App Group / Glance shared widget storage.
type OSWidgetPinnedSnapshot struct {
	SchemaVersion int                  `json:"schema_version"`
	HostID        string               `json:"host_id,omitempty"`
	HostName      string               `json:"host_name,omitempty"`
	GeneratedAt   string               `json:"generated_at"`
	TotalCount    int                  `json:"total_count"`
	DesktopCount  int                  `json:"desktop_count"`
	Cards         []OSWidgetPinnedCard `json:"cards"`
}

// BuildOSWidgetPinnedSnapshot projects active pinned live cards into a compact,
// secret-scrubbed OS widget payload with canonical lingerx://widget/<id> deep links.
// Raw html_fragment markup is never included.
func BuildOSWidgetPinnedSnapshot(hostID, hostName string, widgets []api.PinnedWidget, now time.Time) OSWidgetPinnedSnapshot {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	cleanHostID := strings.TrimSpace(hostID)
	cleanHostName := api.TruncateRunes(api.ScrubPinnedWidgetText(hostName), 40)

	desktopCount := 0
	for _, w := range widgets {
		if w.DesktopPinned {
			desktopCount++
		}
	}

	limit := len(widgets)
	if limit > MaxOSWidgetPinnedCards {
		limit = MaxOSWidgetPinnedCards
	}
	cards := make([]OSWidgetPinnedCard, 0, limit)
	for _, w := range widgets {
		if len(cards) >= limit {
			break
		}
		id := strings.TrimSpace(w.ID)
		if id == "" {
			continue
		}
		link := deeplink.BuildWidgetURI(id, w.SourceRoomID, cleanHostID)
		if link == "" {
			continue
		}
		sanSummary := api.SanitizePinnedWidgetSummary(w.SummaryJSON)
		metrics := make([]OSWidgetMetric, 0, min(len(sanSummary.Metrics), MaxOSWidgetMetricsPerCard))
		for _, m := range sanSummary.Metrics {
			if len(metrics) >= MaxOSWidgetMetricsPerCard {
				break
			}
			lbl := api.TruncateRunes(m.Label, maxOSWidgetMetricRunes)
			val := api.TruncateRunes(m.Value, maxOSWidgetMetricRunes)
			if lbl == "" || val == "" {
				continue
			}
			metrics = append(metrics, OSWidgetMetric{
				Label: lbl,
				Value: val,
				Tone:  string(api.NormalizePinnedWidgetMetricTone(m.Tone)),
			})
		}
		title := api.TruncateRunes(api.ScrubPinnedWidgetText(w.Title), maxOSWidgetTitleRunes)
		if title == "" {
			continue
		}
		cards = append(cards, OSWidgetPinnedCard{
			ID:            id,
			Title:         title,
			Headline:      api.TruncateRunes(sanSummary.Headline, maxOSWidgetHeadlineRunes),
			Metrics:       metrics,
			SizePreset:    string(api.NormalizePinnedWidgetSizePreset(w.SizePreset)),
			DesktopPinned: w.DesktopPinned,
			UpdatedLabel:  api.TruncateRunes(sanSummary.UpdatedLabel, maxOSWidgetUpdatedRunes),
			DeepLinkURI:   link,
			RoomLinkURI:   deeplink.BuildRoomURI(w.SourceRoomID, cleanHostID, ""),
		})
	}
	return OSWidgetPinnedSnapshot{
		SchemaVersion: 1,
		HostID:        cleanHostID,
		HostName:      cleanHostName,
		GeneratedAt:   now.UTC().Format(time.RFC3339),
		TotalCount:    len(widgets),
		DesktopCount:  desktopCount,
		Cards:         cards,
	}
}

// MarshalJSONBytes encodes the OS widget snapshot as compact UTF-8 JSON.
func (s OSWidgetPinnedSnapshot) MarshalJSONBytes() ([]byte, error) {
	return json.Marshal(s)
}
