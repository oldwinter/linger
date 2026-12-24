package state

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func clonePinnedWidgets(src []api.PinnedWidget) []api.PinnedWidget {
	if len(src) == 0 {
		return nil
	}
	out := make([]api.PinnedWidget, len(src))
	for i, w := range src {
		if b := w.SummaryJSON.Briefing; b != nil {
			copy := *b
			copy.RoomIDs = append([]string(nil), b.RoomIDs...)
			w.SummaryJSON.Briefing = &copy
		}
		if len(w.SummaryJSON.Metrics) > 0 {
			w.SummaryJSON.Metrics = append([]api.PinnedWidgetSummaryMetric(nil), w.SummaryJSON.Metrics...)
		}
		out[i] = w
	}
	return out
}

func countDesktopPinnedWidgets(items []api.PinnedWidget) int {
	n := 0
	for _, w := range items {
		if w.DesktopPinned {
			n++
		}
	}
	return n
}

// resetPinnedWidgetsLocked clears all host-bound pinned live card state in RAM.
// Pinned widget HTML fragments are never stored in SQLite. Caller must hold s.mu.
func (s *AppStore) resetPinnedWidgetsLocked() {
	s.pinnedWidgets = nil
	s.pinnedWidgetsMax = api.DefaultMaxPinnedWidgets
	s.pinnedWidgetsMaxDesktop = api.DefaultMaxDesktopPinnedWidgets
	s.pinnedWidgetsDesktopCount = 0
	s.pinnedWidgetsLoading = false
	s.pinnedWidgetsErr = ""
	s.pinnedWidgetsSyncedAt = time.Time{}
	s.pinnedWidgetsMutGen++
}

// applyPinnedWidgetListLocked writes a fetched list response into memory. Caller holds s.mu.
func (s *AppStore) applyPinnedWidgetListLocked(resp api.PinnedWidgetListResponse, syncedAt time.Time) {
	s.pinnedWidgets = clonePinnedWidgets(resp.Items)
	if resp.MaxWidgets > 0 {
		s.pinnedWidgetsMax = resp.MaxWidgets
	} else {
		s.pinnedWidgetsMax = api.DefaultMaxPinnedWidgets
	}
	if resp.MaxDesktopPinned > 0 {
		s.pinnedWidgetsMaxDesktop = resp.MaxDesktopPinned
	} else {
		s.pinnedWidgetsMaxDesktop = api.DefaultMaxDesktopPinnedWidgets
	}
	if resp.DesktopPinnedCount >= 0 {
		s.pinnedWidgetsDesktopCount = resp.DesktopPinnedCount
	} else {
		s.pinnedWidgetsDesktopCount = countDesktopPinnedWidgets(s.pinnedWidgets)
	}
	s.pinnedWidgetsErr = ""
	s.pinnedWidgetsSyncedAt = syncedAt
}

// RefreshPinnedWidgets fetches GET /v0/tenants/{tenantId}/pinned-widgets for the active host.
func (s *AppStore) RefreshPinnedWidgets(ctx context.Context) error {
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, gen := session.Client, session.Generation
	tenantID := strings.TrimSpace(s.tenantID)
	if client == nil || tenantID == "" {
		s.pinnedWidgetsLoading = false
		s.mu.Unlock()
		s.notify()
		return errors.New("state: no connected tenant for pinned widgets")
	}
	s.pinnedWidgetsMutGen++
	revision := s.pinnedWidgetsMutGen
	s.pinnedWidgetsLoading = true
	s.mu.Unlock()
	s.notify()

	resp, err := client.ListPinnedWidgets(ctx, tenantID)

	s.mu.Lock()
	if s.workspaceGen != gen || s.client != client {
		s.mu.Unlock()
		return context.Canceled
	}
	if revision != s.pinnedWidgetsMutGen {
		s.mu.Unlock()
		return context.Canceled
	}
	s.pinnedWidgetsLoading = false
	if err != nil {
		s.pinnedWidgetsErr = api.PresentError(err)
		s.mu.Unlock()
		s.notify()
		return err
	}
	s.applyPinnedWidgetListLocked(resp, time.Now().UTC())
	s.pinnedWidgetsMutGen++
	s.mu.Unlock()
	s.notify()
	return nil
}

// CreatePinnedWidget pins an inline chat HTML card via POST /v0/tenants/{tenantId}/pinned-widgets
// and prepends the created card to the in-memory list (newest first).
func (s *AppStore) CreatePinnedWidget(ctx context.Context, req api.CreatePinnedWidgetRequest) (api.PinnedWidget, error) {
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, gen := session.Client, session.Generation
	tenantID := strings.TrimSpace(s.tenantID)
	s.mu.Unlock()
	if client == nil || tenantID == "" {
		return api.PinnedWidget{}, errors.New("state: no connected tenant for pinned widgets")
	}

	created, err := client.CreatePinnedWidget(ctx, tenantID, req)
	if err != nil {
		return api.PinnedWidget{}, err
	}

	s.mu.Lock()
	if s.workspaceGen != gen || s.client != client {
		s.mu.Unlock()
		return api.PinnedWidget{}, context.Canceled
	}
	filtered := make([]api.PinnedWidget, 0, len(s.pinnedWidgets)+1)
	filtered = append(filtered, created)
	for _, existing := range s.pinnedWidgets {
		if existing.ID != created.ID {
			filtered = append(filtered, existing)
		}
	}
	s.pinnedWidgets = clonePinnedWidgets(filtered)
	s.pinnedWidgetsDesktopCount = countDesktopPinnedWidgets(s.pinnedWidgets)
	if s.pinnedWidgetsMax <= 0 {
		s.pinnedWidgetsMax = api.DefaultMaxPinnedWidgets
	}
	if s.pinnedWidgetsMaxDesktop <= 0 {
		s.pinnedWidgetsMaxDesktop = api.DefaultMaxDesktopPinnedWidgets
	}
	s.pinnedWidgetsErr = ""
	s.pinnedWidgetsLoading = false
	s.pinnedWidgetsSyncedAt = time.Now().UTC()
	s.pinnedWidgetsMutGen++
	s.mu.Unlock()
	s.notify()
	return created, nil
}

// UpdatePinnedWidget patches metadata, size preset, summary, or desktop pin state.
func (s *AppStore) UpdatePinnedWidget(ctx context.Context, widgetID string, req api.UpdatePinnedWidgetRequest) (api.PinnedWidget, error) {
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, gen := session.Client, session.Generation
	tenantID := strings.TrimSpace(s.tenantID)
	s.mu.Unlock()
	if client == nil || tenantID == "" {
		return api.PinnedWidget{}, errors.New("state: no connected tenant for pinned widgets")
	}

	updated, err := client.UpdatePinnedWidget(ctx, tenantID, widgetID, req)
	if err != nil {
		return api.PinnedWidget{}, err
	}

	s.mu.Lock()
	if s.workspaceGen != gen || s.client != client {
		s.mu.Unlock()
		return api.PinnedWidget{}, context.Canceled
	}
	replaced := false
	next := make([]api.PinnedWidget, 0, len(s.pinnedWidgets)+1)
	for _, existing := range s.pinnedWidgets {
		if existing.ID == updated.ID {
			next = append(next, updated)
			replaced = true
		} else {
			next = append(next, existing)
		}
	}
	if !replaced {
		next = append([]api.PinnedWidget{updated}, next...)
	}
	s.pinnedWidgets = clonePinnedWidgets(next)
	s.pinnedWidgetsDesktopCount = countDesktopPinnedWidgets(s.pinnedWidgets)
	s.pinnedWidgetsErr = ""
	s.pinnedWidgetsLoading = false
	s.pinnedWidgetsSyncedAt = time.Now().UTC()
	s.pinnedWidgetsMutGen++
	s.mu.Unlock()
	s.notify()
	return updated, nil
}

// DeletePinnedWidget removes a pinned live card via DELETE /v0/tenants/{tenantId}/pinned-widgets/{id}.
func (s *AppStore) DeletePinnedWidget(ctx context.Context, widgetID, expected string) error {
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, gen := session.Client, session.Generation
	tenantID := strings.TrimSpace(s.tenantID)
	s.mu.Unlock()
	if client == nil || tenantID == "" {
		return errors.New("state: no connected tenant for pinned widgets")
	}

	if err := client.DeletePinnedWidget(ctx, tenantID, widgetID, expected); err != nil {
		return err
	}

	s.mu.Lock()
	if s.workspaceGen != gen || s.client != client {
		s.mu.Unlock()
		return context.Canceled
	}
	next := make([]api.PinnedWidget, 0, len(s.pinnedWidgets))
	for _, existing := range s.pinnedWidgets {
		if existing.ID != widgetID {
			next = append(next, existing)
		}
	}
	s.pinnedWidgets = clonePinnedWidgets(next)
	s.pinnedWidgetsDesktopCount = countDesktopPinnedWidgets(s.pinnedWidgets)
	s.pinnedWidgetsErr = ""
	s.pinnedWidgetsLoading = false
	s.pinnedWidgetsSyncedAt = time.Now().UTC()
	s.pinnedWidgetsMutGen++
	s.mu.Unlock()
	s.notify()
	return nil
}

// FindPinnedWidgetBySource returns the first pinned card linked to (roomID, messageID).
func (s Snapshot) FindPinnedWidgetBySource(roomID, messageID string) (api.PinnedWidget, bool) {
	roomID = strings.TrimSpace(roomID)
	messageID = strings.TrimSpace(messageID)
	if roomID == "" || messageID == "" {
		return api.PinnedWidget{}, false
	}
	for _, w := range s.PinnedWidgets {
		if w.SourceRoomID == roomID && w.SourceMessageID == messageID {
			return w, true
		}
	}
	return api.PinnedWidget{}, false
}

// Transcripts and WAVs never enter the snapshot or offline cache.
func (s *AppStore) RenderPinnedBriefing(ctx context.Context, id string, req api.RenderBriefingRequest) (api.RenderBriefingResponse, error) {
	s.mu.Lock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	client, tenant, gen := session.Client, session.TenantID, session.Generation
	s.mu.Unlock()
	if client == nil {
		return api.RenderBriefingResponse{}, errors.New("state: not connected")
	}
	out, err := client.RenderPinnedBriefing(ctx, tenant, id, req)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.workspaceGen != gen || s.client != client {
		return api.RenderBriefingResponse{}, context.Canceled
	}
	return out, err
}
