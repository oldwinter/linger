package pinnedwidget

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var ErrConflict = errors.New("pinned briefing changed")

// Briefing holds only a rolling range and source references. Old clients
// receive an inert fragment, never a script, transcript or audio URL.
type Briefing struct {
	Days    int      `json:"days"`
	Seconds int      `json:"seconds"`
	RoomIDs []string `json:"room_ids"`
}

func (b Briefing) validate() error {
	if b.Days < 1 || b.Days > 31 || b.Seconds < 15 || b.Seconds > 300 || len(b.RoomIDs) < 1 || len(b.RoomIDs) > 8 {
		return fmt.Errorf("%w: invalid briefing range, duration or room count", ErrInvalidInput)
	}
	for i, id := range b.RoomIDs {
		if strings.TrimSpace(id) == "" || len(id) > 128 || hasControlRune(id) || slices.Contains(b.RoomIDs[:i], id) {
			return fmt.Errorf("%w: invalid or duplicate briefing room", ErrInvalidInput)
		}
	}
	return nil
}

func checkRooms(ctx context.Context, q Queries, tenant, owner, source string, b Briefing) error {
	if err := b.validate(); err != nil {
		return err
	}
	ids := b.RoomIDs
	if !slices.Contains(ids, source) {
		ids = append(slices.Clone(ids), source)
	}
	allowed, err := q.ListBriefingRooms(ctx, store.ListBriefingRoomsParams{TenantID: tenant, OwnerActorID: owner, RoomIds: ids})
	if err != nil {
		return err
	}
	if len(allowed) != len(ids) {
		return ErrSourceNotFound
	}
	return nil
}

func checkVersion(w Widget, expected *time.Time) error {
	if expected == nil && w.Summary.Briefing == nil {
		return nil
	}
	if expected == nil || !w.UpdatedAt.Equal(*expected) {
		return ErrConflict
	}
	return nil
}

// Outline is also the permission check before and after each local synthesis.
// Never hold the transaction open while the speech engine runs.
func (s *Service) Outline(ctx context.Context, tenant, owner, id string, expected time.Time, preview *Briefing) ([]string, error) {
	var lines []string
	err := s.inTx(ctx, func(q Queries) error {
		row, err := q.GetPinnedWidgetByIDForOwner(ctx, store.GetPinnedWidgetByIDForOwnerParams{TenantID: tenant, OwnerActorID: owner, ID: id})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		w := widgetFromRow(row)
		b := w.Summary.Briefing
		if b == nil {
			return ErrNotFound
		}
		if err := checkVersion(w, &expected); err != nil {
			return err
		}
		if err := checkRooms(ctx, q, tenant, owner, w.SourceRoomID, *b); err != nil {
			return err
		}
		if preview != nil {
			b = preview
			if err := checkRooms(ctx, q, tenant, owner, w.SourceRoomID, *b); err != nil {
				return err
			}
		}
		rows, err := q.ListBriefingExcerpts(ctx, store.ListBriefingExcerptsParams{TenantID: tenant, SourceMessageID: w.SourceMessageID, RoomIds: b.RoomIDs, Since: pgtype.Timestamptz{Valid: true, Time: time.Now().Add(-time.Duration(b.Days) * 24 * time.Hour)}})
		if err != nil {
			return err
		}
		// Roughly fifteen seconds per excerpt. Do not fill gaps with synthetic text.
		for _, item := range rows {
			text := strings.Join(strings.Fields(item.Body), " ")
			if text == "" || slices.Contains(lines, text) || len(agentpackage.ScanContent("briefing", text)) > 0 {
				continue
			}
			lines = append(lines, text)
			if len(lines) >= (b.Seconds+14)/15 {
				break
			}
		}
		return nil
	})
	return lines, err
}
