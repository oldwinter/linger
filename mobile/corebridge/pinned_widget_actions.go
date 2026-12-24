package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// --- Pinned Widget Cards Handlers ---

func (r *Runtime) handlePinnedList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Refresh *bool `json:"refresh,omitempty"`
	}
	if len(strings.TrimSpace(string(payload))) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	wantRefresh := true
	if p.Refresh != nil {
		wantRefresh = *p.Refresh
	}

	if d := r.demoRef(); d != nil {
		return companionDemoFor(d).listPinnedWidgets(), "", nil
	}

	client := r.store.SessionFor(ctx).Client
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	if wantRefresh || len(snap.PinnedWidgets) == 0 {
		if err := r.store.RefreshPinnedWidgets(ctx); err != nil {
			return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
		}
		snap = r.store.Snapshot()
	}

	return buildPinnedWidgetListDTO(snap.PinnedWidgets, snap.PinnedWidgetsMax, snap.PinnedWidgetsMaxDesktop, false), "", nil
}

func (r *Runtime) handlePinnedCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Briefing        *api.CommuteBriefing            `json:"briefing,omitempty"`
		SourceRoomID    string                          `json:"source_room_id,omitempty"`
		SourceMessageID string                          `json:"source_message_id,omitempty"`
		Title           string                          `json:"title"`
		Headline        string                          `json:"headline,omitempty"`
		HTMLFragment    string                          `json:"html_fragment,omitempty"`
		SizePreset      string                          `json:"size_preset,omitempty"`
		DesktopPinned   bool                            `json:"desktop_pinned,omitempty"`
		Metrics         []api.PinnedWidgetSummaryMetric `json:"metrics,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	cleanTitle := api.TruncateRunes(api.ScrubPinnedWidgetText(p.Title), api.MaxPinnedWidgetTitleRunes)
	if cleanTitle == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: pinned.create requires title")
	}
	preset := api.NormalizePinnedWidgetSizePreset(api.PinnedWidgetSizePreset(p.SizePreset))
	summary := api.SanitizePinnedWidgetSummary(api.PinnedWidgetSummary{
		Headline:     p.Headline,
		Metrics:      p.Metrics,
		UpdatedLabel: "Just now",
	})
	if p.Briefing != nil {
		if r.demoRef() != nil || p.SourceMessageID == "" || p.SourceRoomID == "" {
			return nil, "INVALID_PAYLOAD", errors.New("briefing requires a connected message")
		}
		summary = api.PinnedWidgetSummary{Briefing: p.Briefing}
	}
	htmlFrag := strings.TrimSpace(p.HTMLFragment)
	if htmlFrag == "" {
		htmlFrag = buildMinimalPinnedCardHTML(cleanTitle, summary)
	}
	if len(htmlFrag) > api.MaxPinnedWidgetHTMLBytes {
		return nil, "PAYLOAD_TOO_LARGE", api.ErrPinnedWidgetHTMLTooLarge
	}

	if d := r.demoRef(); d != nil {
		roomID := strings.TrimSpace(p.SourceRoomID)
		if roomID == "" {
			roomID = "room_scout"
		}
		msgID := strings.TrimSpace(p.SourceMessageID)
		if msgID == "" {
			msgID = fmt.Sprintf("manual_card_%d", time.Now().UnixNano())
		}
		res, code, err := companionDemoFor(d).createPinnedWidget(
			roomID,
			msgID,
			cleanTitle,
			htmlFrag,
			summary,
			preset,
			p.DesktopPinned,
		)
		if err != nil {
			return nil, code, err
		}
		return res, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	roomID := strings.TrimSpace(p.SourceRoomID)
	if roomID == "" && len(snap.Rooms) > 0 {
		roomID = snap.Rooms[0].ID
	}
	if roomID == "" {
		roomID = "room_general"
	}
	msgID := strings.TrimSpace(p.SourceMessageID)
	if msgID == "" {
		msgID = fmt.Sprintf("manual_card_%d", time.Now().UnixNano())
	}
	desktopPinned := p.DesktopPinned
	created, err := r.store.CreatePinnedWidget(ctx, api.CreatePinnedWidgetRequest{
		SourceRoomID:    roomID,
		SourceMessageID: msgID,
		Title:           cleanTitle,
		HTMLFragment:    htmlFrag,
		SummaryJSON:     &summary,
		SizePreset:      &preset,
		DesktopPinned:   &desktopPinned,
	})
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	fresh := r.store.Snapshot()
	return PinnedWidgetMutationResultDTO{
		Widget: toPinnedWidgetItemDTO(created),
		List:   buildPinnedWidgetListDTO(fresh.PinnedWidgets, fresh.PinnedWidgetsMax, fresh.PinnedWidgetsMaxDesktop, false),
	}, "", nil
}

func (r *Runtime) handlePinnedUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Briefing          *api.CommuteBriefing             `json:"briefing,omitempty"`
		ExpectedUpdatedAt string                           `json:"expected_updated_at,omitempty"`
		WidgetID          string                           `json:"widget_id"`
		Title             *string                          `json:"title,omitempty"`
		Headline          *string                          `json:"headline,omitempty"`
		SizePreset        *string                          `json:"size_preset,omitempty"`
		DesktopPinned     *bool                            `json:"desktop_pinned,omitempty"`
		Metrics           *[]api.PinnedWidgetSummaryMetric `json:"metrics,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	widgetID := strings.TrimSpace(p.WidgetID)
	if widgetID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: pinned.update requires widget_id")
	}

	var cleanTitle *string
	if p.Title != nil {
		t := api.TruncateRunes(api.ScrubPinnedWidgetText(*p.Title), api.MaxPinnedWidgetTitleRunes)
		if t == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: title cannot be empty")
		}
		cleanTitle = &t
	}
	var normPreset *api.PinnedWidgetSizePreset
	if p.SizePreset != nil {
		norm := api.NormalizePinnedWidgetSizePreset(api.PinnedWidgetSizePreset(*p.SizePreset))
		normPreset = &norm
	}

	if d := r.demoRef(); d != nil {
		res, code, err := companionDemoFor(d).updatePinnedWidget(widgetID, cleanTitle, p.Headline, normPreset, p.DesktopPinned, p.Metrics)
		if err != nil {
			return nil, code, err
		}
		return res, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	var summaryPtr *api.PinnedWidgetSummary
	if p.Headline != nil || p.Metrics != nil {
		var base api.PinnedWidgetSummary
		for _, w := range snap.PinnedWidgets {
			if w.ID == widgetID {
				base = w.SummaryJSON
				break
			}
		}
		if p.Headline != nil {
			base.Headline = *p.Headline
		}
		if p.Metrics != nil {
			base.Metrics = *p.Metrics
		}
		san := api.SanitizePinnedWidgetSummary(base)
		summaryPtr = &san
	}

	if p.Briefing != nil {
		summaryPtr = &api.PinnedWidgetSummary{Briefing: p.Briefing}
	}
	updated, err := r.store.UpdatePinnedWidget(ctx, widgetID, api.UpdatePinnedWidgetRequest{
		ExpectedUpdatedAt: p.ExpectedUpdatedAt,
		Title:             cleanTitle,
		SizePreset:        normPreset,
		DesktopPinned:     p.DesktopPinned,
		SummaryJSON:       summaryPtr,
	})
	if err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	fresh := r.store.Snapshot()
	return PinnedWidgetMutationResultDTO{
		Widget: toPinnedWidgetItemDTO(updated),
		List:   buildPinnedWidgetListDTO(fresh.PinnedWidgets, fresh.PinnedWidgetsMax, fresh.PinnedWidgetsMaxDesktop, false),
	}, "", nil
}

func (r *Runtime) handlePinnedDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ExpectedUpdatedAt string `json:"expected_updated_at,omitempty"`
		WidgetID          string `json:"widget_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	widgetID := strings.TrimSpace(p.WidgetID)
	if widgetID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: pinned.delete requires widget_id")
	}

	if d := r.demoRef(); d != nil {
		res, code, err := companionDemoFor(d).deletePinnedWidget(widgetID)
		if err != nil {
			return nil, code, err
		}
		return res, "", nil
	}

	client := r.store.SessionFor(ctx).Client
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a host")
	}

	if err := r.store.DeletePinnedWidget(ctx, widgetID, p.ExpectedUpdatedAt); err != nil {
		return nil, classifyCompanionErrorCode(err), errors.New(api.PresentError(err))
	}

	fresh := r.store.Snapshot()
	return PinnedWidgetDeleteResultDTO{
		DeletedID: widgetID,
		List:      buildPinnedWidgetListDTO(fresh.PinnedWidgets, fresh.PinnedWidgetsMax, fresh.PinnedWidgetsMaxDesktop, false),
	}, "", nil
}
