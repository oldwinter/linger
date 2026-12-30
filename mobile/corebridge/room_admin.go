package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
)

const roomInspectDocumentsLimit = 50

// RoomInspectErrorsDTO reports per-section partial errors from rooms.inspect so
// one failing endpoint does not blank the rest of the Room Inspector screen.
type RoomInspectErrorsDTO struct {
	Room      string `json:"room,omitempty"`
	Members   string `json:"members,omitempty"`
	Pins      string `json:"pins,omitempty"`
	Documents string `json:"documents,omitempty"`
	TeamMd    string `json:"team_md,omitempty"`
	Shares    string `json:"shares,omitempty"`
}

// RoomHistoryShareDTO enriches api.RoomHistoryShare with the resolved share URL
// when the server returned a share token.
type RoomHistoryShareDTO struct {
	ID              string    `json:"id"`
	RoomName        string    `json:"room_name"`
	MessageCount    int       `json:"message_count"`
	SnapshotRoomSeq int64     `json:"snapshot_room_seq"`
	Revoked         bool      `json:"revoked"`
	Token           *string   `json:"token,omitempty"`
	ShareURL        string    `json:"share_url,omitempty"`
	CreatedAt       time.Time `json:"created_at"`
}

// RoomInspectDTO is returned by rooms.inspect.
type RoomInspectDTO struct {
	RoomID           string                        `json:"room_id"`
	Room             *api.RoomListItem             `json:"room,omitempty"`
	Members          []api.RoomMember              `json:"members"`
	Pins             []api.Message                 `json:"pins"`
	Documents        []api.Document                `json:"documents"`
	TeamMd           *api.TeamMdDocument           `json:"team_md,omitempty"`
	Shares           []RoomHistoryShareDTO         `json:"shares"`
	ContextTelemetry *api.RoomContextTelemetryList `json:"context_telemetry,omitempty"`
	ActorAvatars     map[string]ResolvedAvatar     `json:"actor_avatars"`
	Errors           RoomInspectErrorsDTO          `json:"errors,omitempty"`
}

// roomInspectClient captures the *api.Client surface rooms.inspect queries concurrently.
type roomInspectClient interface {
	BaseURL() string
	GetRoom(ctx context.Context, roomID string) (api.Room, error)
	ListRoomMembers(ctx context.Context, roomID string) (api.RoomMemberPage, error)
	ListMessagePins(ctx context.Context, roomID string) ([]api.Message, error)
	ListRoomDocuments(ctx context.Context, roomID string, limit int, cursor string) (api.DocumentPage, error)
	GetRoomTeamMd(ctx context.Context, roomID string) (api.TeamMdDocument, error)
	ListRoomHistoryShares(ctx context.Context, roomID string) ([]api.RoomHistoryShare, error)
	GetRoomContextTelemetry(ctx context.Context, roomID, sideChatID string) (api.RoomContextTelemetryList, error)
}

func (r *Runtime) dispatchRoomAdminAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "rooms.inspect":
		data, code, err := r.handleRoomsInspect(ctx, payload)
		return data, code, true, err

	case "rooms.update":
		data, code, err := r.handleRoomsUpdate(ctx, payload)
		return data, code, true, err

	case "rooms.addMember":
		data, code, err := r.handleRoomsAddMember(ctx, payload)
		return data, code, true, err

	case "rooms.removeMember":
		data, code, err := r.handleRoomsRemoveMember(ctx, payload)
		return data, code, true, err

	case "rooms.createShare":
		data, code, err := r.handleRoomsCreateShare(ctx, payload)
		return data, code, true, err

	case "rooms.revokeShare":
		data, code, err := r.handleRoomsRevokeShare(ctx, payload)
		return data, code, true, err

	case "rooms.archive":
		data, code, err := r.handleRoomsArchive(ctx, payload)
		return data, code, true, err

	case "rooms.section.create":
		data, code, err := r.handleRoomSectionCreate(payload)
		return data, code, true, err

	case "rooms.section.rename":
		data, code, err := r.handleRoomSectionRename(payload)
		return data, code, true, err

	case "rooms.section.delete":
		data, code, err := r.handleRoomSectionDelete(payload)
		return data, code, true, err

	case "rooms.section.assign":
		data, code, err := r.handleRoomSectionAssign(payload)
		return data, code, true, err

	case "rooms.section.move":
		data, code, err := r.handleRoomSectionMove(payload)
		return data, code, true, err

	case "rooms.section.toggleCollapse":
		data, code, err := r.handleRoomSectionToggleCollapse(payload)
		return data, code, true, err

	case "rooms.setSortMode":
		data, code, err := r.handleRoomSetSortMode(payload)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) handleRoomsInspect(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID string `json:"room_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.inspect requires room_id")
	}
	if d := r.demoRef(); d != nil {
		return d.inspectRoom(roomID), "", nil
	}
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	snap := r.store.Snapshot()
	dto := inspectRoomConcurrently(ctx, client, snap, roomID)
	if dto.Errors.Pins == "" {
		dto.Pins = nonNilSlice(r.store.FilterAndCacheRoomPins(ctx, roomID, dto.Pins))
	}
	return dto, "", nil
}

func inspectRoomConcurrently(
	ctx context.Context,
	client roomInspectClient,
	snap state.Snapshot,
	roomID string,
) RoomInspectDTO {
	var snapRoom *api.RoomListItem
	for i := range snap.Rooms {
		if snap.Rooms[i].ID == roomID {
			cp := snap.Rooms[i]
			snapRoom = &cp
			break
		}
	}

	var (
		wg               sync.WaitGroup
		fetchedRoom      *api.Room
		roomErr          string
		members          []api.RoomMember
		membersErr       string
		pins             []api.Message
		pinsErr          string
		docs             []api.Document
		docsErr          string
		teamMd           *api.TeamMdDocument
		teamMdErr        string
		rawShares        []api.RoomHistoryShare
		sharesErr        string
		contextTelemetry *api.RoomContextTelemetryList
	)

	wg.Add(7)

	go func() {
		defer wg.Done()
		rm, err := client.GetRoom(ctx, roomID)
		if err != nil {
			roomErr = api.PresentError(err)
			return
		}
		fetchedRoom = &rm
	}()

	go func() {
		defer wg.Done()
		page, err := client.ListRoomMembers(ctx, roomID)
		if err != nil {
			membersErr = api.PresentError(err)
			return
		}
		members = page.Items
	}()

	go func() {
		defer wg.Done()
		items, err := client.ListMessagePins(ctx, roomID)
		if err != nil {
			pinsErr = api.PresentError(err)
			return
		}
		pins = items
	}()

	go func() {
		defer wg.Done()
		page, err := client.ListRoomDocuments(ctx, roomID, roomInspectDocumentsLimit, "")
		if err != nil {
			docsErr = api.PresentError(err)
			return
		}
		docs = page.Items
	}()

	go func() {
		defer wg.Done()
		td, err := client.GetRoomTeamMd(ctx, roomID)
		if err != nil {
			if !isHTTPNotFoundError(err) {
				teamMdErr = api.PresentError(err)
			}
			return
		}
		teamMd = &td
	}()

	go func() {
		defer wg.Done()
		items, err := client.ListRoomHistoryShares(ctx, roomID)
		if err != nil {
			sharesErr = api.PresentError(err)
			return
		}
		rawShares = items
	}()

	go func() {
		defer wg.Done()
		ct, err := client.GetRoomContextTelemetry(ctx, roomID, "")
		if err != nil {
			// Best-effort: older TeamHub servers or restricted gateway proxies omit this endpoint.
			return
		}
		cp := ct
		contextTelemetry = &cp
	}()

	wg.Wait()

	mergedRoom := mergeRoomListItem(snapRoom, fetchedRoom)
	baseURL := client.BaseURL()
	shares := make([]RoomHistoryShareDTO, 0, len(rawShares))
	for _, sh := range rawShares {
		shares = append(shares, toRoomHistoryShareDTO(baseURL, sh))
	}

	var roomSlice []api.RoomListItem
	if mergedRoom != nil {
		roomSlice = []api.RoomListItem{*mergedRoom}
	}
	actors := append([]api.Actor(nil), snap.Actors...)
	for _, m := range members {
		actors = append(actors, api.Actor{
			ID:          m.Actor.ID,
			TenantID:    m.Actor.TenantID,
			Kind:        m.Actor.Kind,
			DisplayName: m.Actor.DisplayName,
		})
	}

	return RoomInspectDTO{
		RoomID:           roomID,
		Room:             mergedRoom,
		Members:          nonNilSlice(members),
		Pins:             nonNilSlice(pins),
		Documents:        nonNilSlice(docs),
		TeamMd:           teamMd,
		Shares:           shares,
		ContextTelemetry: contextTelemetry,
		ActorAvatars:     BuildActorAvatarMap(snap.Agents, actors, roomSlice, pins),
		Errors: RoomInspectErrorsDTO{
			Room:      roomErr,
			Members:   membersErr,
			Pins:      pinsErr,
			Documents: docsErr,
			TeamMd:    teamMdErr,
			Shares:    sharesErr,
		},
	}
}

func (r *Runtime) handleRoomsUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID      string  `json:"room_id"`
		Name        *string `json:"name,omitempty"`
		Description *string `json:"description,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.update requires room_id")
	}
	if p.Name == nil && p.Description == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.update requires name or description")
	}
	var namePtr *string
	if p.Name != nil {
		trimmed := strings.TrimSpace(*p.Name)
		if trimmed == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: room name cannot be empty")
		}
		namePtr = &trimmed
	}
	var descPtr *string
	if p.Description != nil {
		trimmed := strings.TrimSpace(*p.Description)
		descPtr = &trimmed
	}
	if d := r.demoRef(); d != nil {
		rm, err := d.updateRoom(roomID, namePtr, descPtr)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("rooms", "room:"+roomID)
		return map[string]any{"room": rm, "demo": true}, "", nil
	}
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	updated, err := client.UpdateRoom(ctx, roomID, namePtr, descPtr)
	if err != nil {
		return nil, "", err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("rooms", "room:"+roomID)
	return map[string]any{"room": updated}, "", nil
}

func (r *Runtime) handleRoomsAddMember(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID  string `json:"room_id"`
		ActorID string `json:"actor_id"`
		Role    string `json:"role,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	actorID := strings.TrimSpace(p.ActorID)
	role := strings.TrimSpace(p.Role)
	if roomID == "" || actorID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.addMember requires room_id and actor_id")
	}
	if role == "" {
		role = "member"
	}
	if d := r.demoRef(); d != nil {
		member, err := d.addRoomMember(roomID, actorID, role)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("rooms", "room:"+roomID)
		return map[string]any{"member": member, "demo": true}, "", nil
	}
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	member, err := client.PutRoomMember(ctx, roomID, actorID, role)
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("rooms", "room:"+roomID)
	return map[string]any{"member": member}, "", nil
}

func (r *Runtime) handleRoomsRemoveMember(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID  string `json:"room_id"`
		ActorID string `json:"actor_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID, err := validateSafePathID("room_id", p.RoomID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	actorID, err := validateSafePathID("actor_id", p.ActorID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if d := r.demoRef(); d != nil {
		if err := d.removeRoomMember(roomID, actorID); err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("rooms", "room:"+roomID)
		return map[string]any{"removed": true, "actor_id": actorID, "demo": true}, "", nil
	}
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	if err := client.DeleteRoomMember(ctx, roomID, actorID); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("rooms", "room:"+roomID)
	return map[string]any{"removed": true, "actor_id": actorID}, "", nil
}

func (r *Runtime) handleRoomsCreateShare(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID     string `json:"room_id"`
		WebVersion string `json:"web_version,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID, err := validateSafePathID("room_id", p.RoomID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if d := r.demoRef(); d != nil {
		dto := d.createRoomShare(roomID)
		return map[string]any{"share": dto, "share_url": dto.ShareURL, "demo": true}, "", nil
	}
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	sh, err := client.CreateRoomHistoryShare(ctx, roomID, strings.TrimSpace(p.WebVersion))
	if err != nil {
		return nil, "", err
	}
	dto := toRoomHistoryShareDTO(client.BaseURL(), sh)
	return map[string]any{"share": dto, "share_url": dto.ShareURL}, "", nil
}

func (r *Runtime) handleRoomsRevokeShare(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID  string `json:"room_id"`
		ShareID string `json:"share_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID, err := validateSafePathID("room_id", p.RoomID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	shareID, err := validateSafePathID("share_id", p.ShareID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if d := r.demoRef(); d != nil {
		d.revokeRoomShare(roomID, shareID)
		return map[string]any{"revoked": true, "share_id": shareID, "demo": true}, "", nil
	}
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	if err := client.RevokeRoomHistoryShare(ctx, roomID, shareID); err != nil {
		return nil, "", err
	}
	return map[string]any{"revoked": true, "share_id": shareID}, "", nil
}

func (r *Runtime) handleRoomsArchive(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID   string `json:"room_id"`
		Archived bool   `json:"archived"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID, err := validateSafePathID("room_id", p.RoomID)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if d := r.demoRef(); d != nil {
		rm, err := d.setRoomArchive(roomID, p.Archived)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("core", "rooms", "room:"+roomID)
		return map[string]any{"room": rm, "archived": p.Archived, "demo": true}, "", nil
	}
	updated, err := r.store.SetRoomArchive(ctx, roomID, p.Archived)
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("core", "rooms", "room:"+roomID)
	return map[string]any{"room": updated, "archived": p.Archived}, "", nil
}

func (r *Runtime) handleRoomSectionCreate(payload json.RawMessage) (any, string, error) {
	var p struct {
		Name          string `json:"name"`
		InitialRoomID string `json:"initial_room_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	sec, err := r.store.CreateRoomCustomSection(p.Name, p.InitialRoomID)
	if err != nil {
		return nil, classifySectionErrorCode(err), err
	}
	r.coalescer.MarkDirty("rooms")
	return map[string]any{
		"section":      sec,
		"organization": r.store.RoomOrganization(),
	}, "", nil
}

func (r *Runtime) handleRoomSectionRename(payload json.RawMessage) (any, string, error) {
	var p struct {
		SectionID string `json:"section_id"`
		Name      string `json:"name"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	sectionID := strings.TrimSpace(p.SectionID)
	if sectionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.section.rename requires section_id")
	}
	if err := r.store.RenameRoomCustomSection(sectionID, p.Name); err != nil {
		return nil, classifySectionErrorCode(err), err
	}
	r.coalescer.MarkDirty("rooms")
	return map[string]any{
		"organization": r.store.RoomOrganization(),
	}, "", nil
}

func (r *Runtime) handleRoomSectionDelete(payload json.RawMessage) (any, string, error) {
	var p struct {
		SectionID string `json:"section_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	sectionID := strings.TrimSpace(p.SectionID)
	if sectionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.section.delete requires section_id")
	}
	if err := r.store.DeleteRoomCustomSection(sectionID); err != nil {
		return nil, classifySectionErrorCode(err), err
	}
	r.coalescer.MarkDirty("rooms")
	return map[string]any{
		"deleted":      true,
		"organization": r.store.RoomOrganization(),
	}, "", nil
}

func (r *Runtime) handleRoomSectionAssign(payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID    string `json:"room_id"`
		SectionID string `json:"section_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	if roomID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.section.assign requires room_id")
	}
	if err := r.store.AssignRoomToCustomSection(roomID, strings.TrimSpace(p.SectionID)); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("rooms")
	return map[string]any{
		"organization": r.store.RoomOrganization(),
	}, "", nil
}

func (r *Runtime) handleRoomSectionMove(payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID                string   `json:"room_id"`
		SectionKind           string   `json:"section_kind"`
		CustomSectionID       string   `json:"custom_section_id"`
		SectionRoomIDs        []string `json:"section_room_ids"`
		AllVisibleUnpinnedIDs []string `json:"all_visible_unpinned_ids"`
		SectionID             string   `json:"section_id"`
		Direction             string   `json:"direction"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	direction := strings.ToLower(strings.TrimSpace(p.Direction))
	if direction != "up" && direction != "down" {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: rooms.section.move direction must be up or down, got %q", p.Direction)
	}
	roomID := strings.TrimSpace(p.RoomID)
	sectionID := strings.TrimSpace(p.SectionID)
	if roomID == "" && sectionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.section.move requires room_id or section_id")
	}

	if roomID != "" {
		switched, err := r.store.MoveRoomInSection(state.MoveRoomParams{
			RoomID:                roomID,
			SectionKind:           state.RoomSectionKind(strings.TrimSpace(p.SectionKind)),
			CustomSectionID:       strings.TrimSpace(p.CustomSectionID),
			SectionRoomIDs:        p.SectionRoomIDs,
			AllVisibleUnpinnedIDs: p.AllVisibleUnpinnedIDs,
			Direction:             direction,
		})
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("rooms")
		return map[string]any{
			"moved":              true,
			"switched_to_manual": switched,
			"organization":       r.store.RoomOrganization(),
		}, "", nil
	}

	// Custom section reordering (when section_id is provided and room_id is empty).
	cur := r.store.RoomOrganization()
	next, moved := moveCustomSectionOrder(cur, sectionID, direction)
	if moved {
		if err := r.store.SetRoomOrganization(next); err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("rooms")
	}
	return map[string]any{
		"moved":        moved,
		"organization": r.store.RoomOrganization(),
	}, "", nil
}

func (r *Runtime) handleRoomSectionToggleCollapse(payload json.RawMessage) (any, string, error) {
	var p struct {
		SectionID string `json:"section_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	sectionID := strings.TrimSpace(p.SectionID)
	if sectionID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: rooms.section.toggleCollapse requires section_id")
	}
	if err := r.store.ToggleRoomSectionCollapsed(sectionID); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("rooms")
	return map[string]any{
		"organization": r.store.RoomOrganization(),
	}, "", nil
}

func (r *Runtime) handleRoomSetSortMode(payload json.RawMessage) (any, string, error) {
	var p struct {
		SortMode             string   `json:"sort_mode"`
		CurrentUnpinnedOrder []string `json:"current_unpinned_order,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	mode := config.RoomSidebarSortMode(strings.ToLower(strings.TrimSpace(p.SortMode)))
	if !config.IsValidRoomSidebarSortMode(mode) {
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid sort_mode %q", p.SortMode)
	}
	if err := r.store.SetRoomSortMode(mode, p.CurrentUnpinnedOrder); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("rooms")
	return map[string]any{
		"organization": r.store.RoomOrganization(),
	}, "", nil
}

func classifySectionErrorCode(err error) string {
	switch {
	case errors.Is(err, state.ErrSectionNameEmpty):
		return "SECTION_NAME_EMPTY"
	case errors.Is(err, state.ErrSectionNameDuplicate):
		return "SECTION_NAME_DUPLICATE"
	case errors.Is(err, state.ErrSectionLimitReached):
		return "SECTION_LIMIT_REACHED"
	case errors.Is(err, state.ErrSectionNotFound):
		return "SECTION_NOT_FOUND"
	default:
		return ""
	}
}

func moveCustomSectionOrder(
	org config.RoomSidebarOrganization,
	sectionID, direction string,
) (config.RoomSidebarOrganization, bool) {
	next := config.CloneRoomSidebarOrganization(org)
	idx := -1
	for i, sec := range next.CustomSections {
		if sec.ID == sectionID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return next, false
	}
	target := idx - 1
	if direction == "down" {
		target = idx + 1
	}
	if target < 0 || target >= len(next.CustomSections) {
		return next, false
	}
	next.CustomSections[idx], next.CustomSections[target] = next.CustomSections[target], next.CustomSections[idx]
	return config.NormalizeRoomSidebarOrganization(next), true
}

func isHTTPNotFoundError(err error) bool {
	var apiErr *api.APIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound
}

func mergeRoomListItem(snapRoom *api.RoomListItem, fetched *api.Room) *api.RoomListItem {
	if snapRoom == nil && fetched == nil {
		return nil
	}
	if snapRoom == nil {
		return &api.RoomListItem{
			ID:               fetched.ID,
			TenantID:         fetched.TenantID,
			Kind:             fetched.Kind,
			Name:             fetched.Name,
			Description:      fetched.Description,
			CreatedBy:        fetched.CreatedBy,
			DirectPeer:       fetched.DirectPeer,
			DirectPeerActive: fetched.DirectPeerActive,
			ParentRoomID:     fetched.ParentRoomID,
			RootMessageID:    fetched.RootMessageID,
			SideChatOfRoomID: fetched.SideChatOfRoomID,
			Participation:    fetched.Participation,
			ArchivedAt:       fetched.ArchivedAt,
			CreatedAt:        fetched.CreatedAt,
			UpdatedAt:        fetched.UpdatedAt,
		}
	}
	merged := *snapRoom
	if fetched != nil {
		if fetched.Name != "" {
			merged.Name = fetched.Name
		}
		merged.Description = fetched.Description
		merged.ArchivedAt = fetched.ArchivedAt
		if fetched.Participation != nil {
			merged.Participation = fetched.Participation
		}
		if fetched.DirectPeerActive != nil {
			merged.DirectPeerActive = fetched.DirectPeerActive
		}
		if fetched.SideChatOfRoomID != nil {
			merged.SideChatOfRoomID = fetched.SideChatOfRoomID
		}
		if !fetched.UpdatedAt.IsZero() {
			merged.UpdatedAt = fetched.UpdatedAt
		}
	}
	return &merged
}

func toRoomHistoryShareDTO(baseURL string, sh api.RoomHistoryShare) RoomHistoryShareDTO {
	return RoomHistoryShareDTO{
		ID:              sh.ID,
		RoomName:        sh.RoomName,
		MessageCount:    sh.MessageCount,
		SnapshotRoomSeq: sh.SnapshotRoomSeq,
		Revoked:         sh.Revoked,
		Token:           sh.Token,
		ShareURL:        buildRoomHistoryShareURL(baseURL, sh),
		CreatedAt:       sh.CreatedAt,
	}
}

func buildRoomHistoryShareURL(baseURL string, share api.RoomHistoryShare) string {
	token := ""
	if share.Token != nil {
		token = strings.TrimSpace(*share.Token)
	}
	if token == "" {
		return ""
	}
	base := strings.TrimSpace(baseURL)
	if base != "" {
		if u, err := url.Parse(base); err == nil && u.Scheme != "" && u.Host != "" {
			u.Path = "/shared-room-history"
			u.RawQuery = ""
			u.Fragment = token
			return u.String()
		}
	}
	return "/shared-room-history#" + token
}

// --- Demo mode support for Room Admin actions (isolated from demo.go) ---

type demoRoomAdminExtras struct {
	sharesByRoom map[string][]RoomHistoryShareDTO
	nextShareSeq int
}

var (
	demoRoomAdminMu    sync.Mutex
	demoRoomAdminStore = map[*demoState]*demoRoomAdminExtras{}
)

func demoExtrasFor(d *demoState) *demoRoomAdminExtras {
	ex, ok := demoRoomAdminStore[d]
	if !ok {
		ex = &demoRoomAdminExtras{sharesByRoom: map[string][]RoomHistoryShareDTO{}}
		demoRoomAdminStore[d] = ex
	}
	return ex
}

func (d *demoState) inspectRoom(roomID string) RoomInspectDTO {
	d.mu.RLock()
	var rmCopy *api.RoomListItem
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			cp := d.rooms[i]
			rmCopy = &cp
			break
		}
	}
	msgs := slices.Clone(d.messages[roomID])
	agents := slices.Clone(d.agentList)
	actors := slices.Clone(d.actorList)
	d.mu.RUnlock()

	now := time.Now().UTC()
	owner := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	members := []api.RoomMember{}
	if rmCopy != nil {
		members = append(members, api.RoomMember{
			RoomID:    roomID,
			Actor:     owner,
			AddedBy:   owner,
			Role:      "owner",
			JoinedAt:  rmCopy.CreatedAt,
			UpdatedAt: rmCopy.UpdatedAt,
		})
		for _, peer := range rmCopy.MemberPreview {
			if peer.ID == owner.ID {
				continue
			}
			members = append(members, api.RoomMember{
				RoomID:    roomID,
				Actor:     peer,
				AddedBy:   owner,
				Role:      "member",
				JoinedAt:  rmCopy.CreatedAt,
				UpdatedAt: rmCopy.UpdatedAt,
			})
		}
	}

	pins := []api.Message{}
	if len(msgs) > 0 {
		pins = append(pins, msgs[0])
	}

	docs := []api.Document{}
	var teamMd *api.TeamMdDocument
	if rmCopy != nil && rmCopy.Kind == "group" {
		docs = append(docs, api.Document{
			ID:                   "doc_demo_" + roomID,
			TenantID:             demoTenantID,
			Title:                rmCopy.Name + " Notes",
			Format:               "markdown",
			RepresentationFormat: "markdown",
			Status:               "ready",
			CreatedAt:            rmCopy.CreatedAt,
			UpdatedAt:            now,
		})
		goal := "Coordinate tasks and approvals cleanly"
		if rmCopy.Description != nil && strings.TrimSpace(*rmCopy.Description) != "" {
			goal = *rmCopy.Description
		}
		teamMd = &api.TeamMdDocument{
			CollaboratePattern: "hub_and_spoke",
			TaskGoal:           goal,
			RawMarkdown:        fmt.Sprintf("# %s Charter\n\n- **Goal:** %s\n- Keep updates concise and verifiable.", rmCopy.Name, goal),
			Revision:           1,
			UpdatedAt:          now,
		}
	}

	demoRoomAdminMu.Lock()
	shares := slices.Clone(demoExtrasFor(d).sharesByRoom[roomID])
	demoRoomAdminMu.Unlock()
	if shares == nil {
		shares = []RoomHistoryShareDTO{}
	}

	var roomSlice []api.RoomListItem
	if rmCopy != nil {
		roomSlice = []api.RoomListItem{*rmCopy}
	}
	demoCtx := demoRoomContextTelemetry(roomID, "")
	return RoomInspectDTO{
		RoomID:           roomID,
		Room:             rmCopy,
		Members:          members,
		Pins:             pins,
		Documents:        docs,
		TeamMd:           teamMd,
		Shares:           shares,
		ContextTelemetry: &api.RoomContextTelemetryList{RoomID: roomID, Items: demoCtx.Items},
		ActorAvatars:     BuildActorAvatarMap(agents, actors, roomSlice, pins),
	}
}

func (d *demoState) updateRoom(roomID string, name, description *string) (api.RoomListItem, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			if name != nil {
				d.rooms[i].Name = *name
			}
			if description != nil {
				if *description == "" {
					d.rooms[i].Description = nil
				} else {
					cp := *description
					d.rooms[i].Description = &cp
				}
			}
			d.rooms[i].UpdatedAt = time.Now().UTC()
			return d.rooms[i], nil
		}
	}
	return api.RoomListItem{}, fmt.Errorf("corebridge: demo room %q not found", roomID)
}

func (d *demoState) addRoomMember(roomID, actorID, role string) (api.RoomMember, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	var actorRef *api.ActorRef
	for _, act := range d.actorList {
		if act.ID == actorID {
			actorRef = &api.ActorRef{ID: act.ID, TenantID: act.TenantID, Kind: act.Kind, DisplayName: act.DisplayName}
			break
		}
	}
	if actorRef == nil {
		return api.RoomMember{}, fmt.Errorf("corebridge: demo actor %q not found", actorID)
	}
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			exists := false
			for _, m := range d.rooms[i].MemberPreview {
				if m.ID == actorID {
					exists = true
					break
				}
			}
			if !exists {
				d.rooms[i].MemberPreview = append(d.rooms[i].MemberPreview, *actorRef)
			}
			now := time.Now().UTC()
			return api.RoomMember{
				RoomID:    roomID,
				Actor:     *actorRef,
				Role:      role,
				JoinedAt:  now,
				UpdatedAt: now,
			}, nil
		}
	}
	return api.RoomMember{}, fmt.Errorf("corebridge: demo room %q not found", roomID)
}

func (d *demoState) removeRoomMember(roomID, actorID string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			kept := make([]api.ActorRef, 0, len(d.rooms[i].MemberPreview))
			for _, m := range d.rooms[i].MemberPreview {
				if m.ID != actorID {
					kept = append(kept, m)
				}
			}
			d.rooms[i].MemberPreview = kept
			return nil
		}
	}
	return fmt.Errorf("corebridge: demo room %q not found", roomID)
}

func (d *demoState) createRoomShare(roomID string) RoomHistoryShareDTO {
	d.mu.RLock()
	roomName := roomID
	var seq int64
	for _, rm := range d.rooms {
		if rm.ID == roomID {
			roomName = rm.Name
			seq = rm.LatestRoomSeq
			break
		}
	}
	msgCount := len(d.messages[roomID])
	baseURL := d.host.PrimaryURL
	d.mu.RUnlock()

	demoRoomAdminMu.Lock()
	defer demoRoomAdminMu.Unlock()
	ex := demoExtrasFor(d)
	ex.nextShareSeq++
	tok := fmt.Sprintf("demo_share_tok_%d", ex.nextShareSeq)
	sh := api.RoomHistoryShare{
		ID:              fmt.Sprintf("share_demo_%d", ex.nextShareSeq),
		RoomName:        roomName,
		MessageCount:    msgCount,
		SnapshotRoomSeq: seq,
		Revoked:         false,
		Token:           &tok,
		CreatedAt:       time.Now().UTC(),
	}
	dto := toRoomHistoryShareDTO(baseURL, sh)
	ex.sharesByRoom[roomID] = append([]RoomHistoryShareDTO{dto}, ex.sharesByRoom[roomID]...)
	return dto
}

func (d *demoState) revokeRoomShare(roomID, shareID string) {
	demoRoomAdminMu.Lock()
	defer demoRoomAdminMu.Unlock()
	ex := demoExtrasFor(d)
	list := ex.sharesByRoom[roomID]
	for i := range list {
		if list[i].ID == shareID {
			list[i].Revoked = true
			list[i].Token = nil
			list[i].ShareURL = ""
		}
	}
	ex.sharesByRoom[roomID] = list
}

func (d *demoState) setRoomArchive(roomID string, archived bool) (api.RoomListItem, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	now := time.Now().UTC()
	for i := range d.rooms {
		if d.rooms[i].ID == roomID {
			if archived {
				ts := now
				d.rooms[i].ArchivedAt = &ts
				d.rooms[i].UnreadMessageCount = 0
				d.rooms[i].UnreadMentionCount = 0
			} else {
				d.rooms[i].ArchivedAt = nil
			}
			d.rooms[i].UpdatedAt = now
			return d.rooms[i], nil
		}
	}
	return api.RoomListItem{}, fmt.Errorf("corebridge: demo room %q not found", roomID)
}
