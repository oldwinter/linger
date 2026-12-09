package corebridge

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/state"
)

const (
	workPocketOutboxKind    = "pocket_note.put"
	workDefaultItemsLimit   = 100
	workArchivedItemsLimit  = 50
	workDefaultPocketLimit  = 30
	workDefaultTaskRunLimit = 10
)

// WorkItemListResultDTO is returned by work.listFiltered.
type WorkItemListResultDTO struct {
	Items        []api.WorkItem            `json:"items"`
	NextCursor   string                    `json:"next_cursor,omitempty"`
	HasMore      bool                      `json:"has_more"`
	ActorAvatars map[string]ResolvedAvatar `json:"actor_avatars"`
	Offline      bool                      `json:"offline,omitempty"`
	Demo         bool                      `json:"demo,omitempty"`
}

// WorkItemDetailErrorsDTO reports per-section partial errors from work.detail so
// one failing endpoint does not blank the rest of the Issue Detail screen.
type WorkItemDetailErrorsDTO struct {
	Item             string `json:"item,omitempty"`
	Comments         string `json:"comments,omitempty"`
	Timeline         string `json:"timeline,omitempty"`
	TaskExecution    string `json:"task_execution,omitempty"`
	TaskConversation string `json:"task_conversation,omitempty"`
	TaskRuns         string `json:"task_runs,omitempty"`
}

// WorkItemDetailDTO is returned by work.detail.
type WorkItemDetailDTO struct {
	WorkItemID       string                              `json:"work_item_id"`
	Item             *api.WorkItem                       `json:"item,omitempty"`
	Comments         []api.WorkItemComment               `json:"comments"`
	Timeline         []api.WorkItemTimelineEntry         `json:"timeline"`
	TaskExecution    *api.TaskExecutionProjection        `json:"task_execution,omitempty"`
	TaskConversation *api.TaskConversation               `json:"task_conversation,omitempty"`
	TaskRuns         *api.TaskRuntimePresentationRunPage `json:"task_runs,omitempty"`
	ActorAvatars     map[string]ResolvedAvatar           `json:"actor_avatars"`
	Errors           WorkItemDetailErrorsDTO             `json:"errors,omitempty"`
	Demo             bool                                `json:"demo,omitempty"`
}

// WorkRoutineListResultDTO is returned by work.routine.list.
type WorkRoutineListResultDTO struct {
	Items   []api.Routine `json:"items"`
	Offline bool          `json:"offline,omitempty"`
	Demo    bool          `json:"demo,omitempty"`
}

// WorkPocketListResultDTO is returned by work.pocket.list.
type WorkPocketListResultDTO struct {
	Today             string                 `json:"today"`
	Items             []api.PocketNoteRecord `json:"items"`
	TodayText         string                 `json:"today_text"`
	ServerText        string                 `json:"server_text,omitempty"`
	ExpectedUpdatedAt *string                `json:"expected_updated_at,omitempty"`
	SaveState         string                 `json:"save_state"` // "saved" | "saved_offline" | "conflict" | "error"
	OutboxPending     int                    `json:"outbox_pending"`
	Conflict          bool                   `json:"conflict,omitempty"`
	Error             string                 `json:"error,omitempty"`
	Offline           bool                   `json:"offline,omitempty"`
	Demo              bool                   `json:"demo,omitempty"`
}

// WorkPocketSaveResultDTO is returned by work.pocket.save.
type WorkPocketSaveResultDTO struct {
	Note              api.PocketNoteRecord `json:"note"`
	SaveState         string               `json:"save_state"` // "saved" | "saved_offline" | "conflict" | "error"
	ExpectedUpdatedAt *string              `json:"expected_updated_at,omitempty"`
	ServerText        string               `json:"server_text,omitempty"`
	ServerUpdatedAt   *string              `json:"server_updated_at,omitempty"`
	OutboxPending     int                  `json:"outbox_pending"`
	QueuedOffline     bool                 `json:"queued_offline,omitempty"`
	Conflict          bool                 `json:"conflict,omitempty"`
	Error             string               `json:"error,omitempty"`
	Demo              bool                 `json:"demo,omitempty"`
}

type workPocketOutboxPayload struct {
	TenantID          string  `json:"tenant_id"`
	Text              string  `json:"text"`
	Date              string  `json:"date"`
	ExpectedUpdatedAt *string `json:"expected_updated_at,omitempty"`
}

type workPocketMemJob struct {
	IdempotencyKey string
	Payload        workPocketOutboxPayload
}

type workActionState struct {
	mu             sync.Mutex
	pocketMu       sync.Mutex
	memOutbox      []workPocketMemJob
	pocketToday    string
	pocketExpected map[string]*string // tenantID -> expected_updated_at
	demo           *workDemoData
}

type workDemoData struct {
	seq         int64
	items       []api.WorkItem
	comments    map[string][]api.WorkItemComment
	timeline    map[string][]api.WorkItemTimelineEntry
	taskExecs   map[string]api.TaskExecutionProjection
	taskConvs   map[string]api.TaskConversation
	taskRuns    map[string]api.TaskRuntimePresentationRunPage
	routines    []api.Routine
	pocketToday string
	pocketNotes []api.PocketNoteRecord
}

// workDetailClient captures the *api.Client surface work.detail queries concurrently.
type workDetailClient interface {
	GetWorkItem(ctx context.Context, workItemID string) (api.WorkItem, error)
	ListWorkItemComments(ctx context.Context, workItemID string) (api.WorkItemCommentPage, error)
	ListWorkItemTimelineTyped(ctx context.Context, workItemID string) (api.WorkItemTimelinePage, error)
	GetTaskExecution(ctx context.Context, taskID string) (api.TaskExecutionProjection, error)
	GetTaskConversationTyped(ctx context.Context, taskID string) (api.TaskConversation, error)
	ListTaskRuntimePresentationRuns(ctx context.Context, taskID string, limit int, cursor string) (api.TaskRuntimePresentationRunPage, error)
}

func (r *Runtime) workState() *workActionState {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.work == nil {
		r.work = &workActionState{
			pocketExpected: map[string]*string{},
		}
	}
	return r.work
}

func (r *Runtime) workDemo() *workDemoData {
	ws := r.workState()
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if ws.demo == nil {
		ws.demo = newWorkDemoData(r.demoRef())
	}
	return ws.demo
}

func (r *Runtime) dispatchWorkAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	// Work items
	case "work.listFiltered":
		data, code, err := r.handleWorkListFiltered(ctx, payload)
		return data, code, true, err
	case "work.create":
		data, code, err := r.handleWorkCreate(ctx, payload)
		return data, code, true, err
	case "work.update":
		data, code, err := r.handleWorkUpdate(ctx, payload)
		return data, code, true, err
	case "work.transition":
		data, code, err := r.handleWorkTransition(ctx, payload)
		return data, code, true, err
	case "work.archive":
		data, code, err := r.handleWorkArchive(ctx, payload, true)
		return data, code, true, err
	case "work.unarchive":
		data, code, err := r.handleWorkArchive(ctx, payload, false)
		return data, code, true, err
	case "work.detail":
		data, code, err := r.handleWorkDetail(ctx, payload)
		return data, code, true, err
	case "work.assign":
		data, code, err := r.handleWorkAssign(ctx, payload)
		return data, code, true, err
	case "work.unassign":
		data, code, err := r.handleWorkUnassign(ctx, payload)
		return data, code, true, err
	case "work.comment.create":
		data, code, err := r.handleWorkCommentCreate(ctx, payload)
		return data, code, true, err
	case "work.comment.update":
		data, code, err := r.handleWorkCommentUpdate(ctx, payload)
		return data, code, true, err
	case "work.comment.delete":
		data, code, err := r.handleWorkCommentDelete(ctx, payload)
		return data, code, true, err

	// Routines
	case "work.routine.list":
		data, code, err := r.handleWorkRoutineList(ctx, payload)
		return data, code, true, err
	case "work.routine.create":
		data, code, err := r.handleWorkRoutineCreate(ctx, payload)
		return data, code, true, err
	case "work.routine.update":
		data, code, err := r.handleWorkRoutineUpdate(ctx, payload)
		return data, code, true, err
	case "work.routine.runNow":
		data, code, err := r.handleWorkRoutineRunNow(ctx, payload)
		return data, code, true, err
	case "work.routine.delete":
		data, code, err := r.handleWorkRoutineDelete(ctx, payload)
		return data, code, true, err

	// Pocket notes
	case "work.pocket.list":
		data, code, err := r.handleWorkPocketList(ctx, payload)
		return data, code, true, err
	case "work.pocket.save":
		data, code, err := r.handleWorkPocketSave(ctx, payload)
		return data, code, true, err
	case "work.pocket.delete":
		data, code, err := r.handleWorkPocketDelete(ctx, payload)
		return data, code, true, err
	case "work.pocket.structure":
		data, code, err := r.handleWorkPocketStructure(ctx, payload)
		return data, code, true, err
	case "work.pocket.sendToAnotherMe":
		data, code, err := r.handleWorkPocketSendToAnotherMe(ctx, payload)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

// --- Work Items ---

func (r *Runtime) handleWorkListFiltered(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Scope           string `json:"scope,omitempty"`
		Kind            string `json:"kind,omitempty"`
		State           string `json:"state,omitempty"`
		Priority        string `json:"priority,omitempty"`
		Archived        *bool  `json:"archived,omitempty"`
		IncludeArchived bool   `json:"include_archived,omitempty"`
		AssigneeActorID string `json:"assignee_actor_id,omitempty"`
		Limit           int    `json:"limit,omitempty"`
		Cursor          string `json:"cursor,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	opts := api.WorkItemListOptions{
		Scope:           strings.TrimSpace(p.Scope),
		Kind:            strings.TrimSpace(p.Kind),
		State:           strings.TrimSpace(p.State),
		Priority:        strings.TrimSpace(p.Priority),
		Archived:        p.Archived,
		AssigneeActorID: strings.TrimSpace(p.AssigneeActorID),
		Limit:           p.Limit,
		Cursor:          strings.TrimSpace(p.Cursor),
	}
	if opts.Limit <= 0 {
		opts.Limit = workDefaultItemsLimit
	}

	if d := r.demoRef(); d != nil {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		all := append([]api.WorkItem(nil), demo.items...)
		ws.mu.Unlock()
		filtered := filterWorkItemsLocally(all, opts, p.IncludeArchived, "act_alex")
		return WorkItemListResultDTO{
			Items:        nonNilSlice(filtered),
			ActorAvatars: BuildActorAvatarMap(d.agents(), d.actors(), nil, nil),
			Demo:         true,
		}, "", nil
	}

	snap := r.store.Snapshot()
	client := r.store.Client()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" || !snap.Online {
		cached := r.loadCachedWorkItems(ctx, snap)
		filtered := filterWorkItemsLocally(cached, opts, p.IncludeArchived, currentIdentityActorID(snap))
		return WorkItemListResultDTO{
			Items:        nonNilSlice(filtered),
			ActorAvatars: BuildActorAvatarMap(snap.Agents, snap.Actors, nil, nil),
			Offline:      true,
		}, "", nil
	}

	page, err := client.ListWorkItemsFiltered(ctx, snap.TenantID, opts)
	if err != nil {
		cached := r.loadCachedWorkItems(ctx, snap)
		if len(cached) > 0 {
			filtered := filterWorkItemsLocally(cached, opts, p.IncludeArchived, currentIdentityActorID(snap))
			return WorkItemListResultDTO{
				Items:        nonNilSlice(filtered),
				ActorAvatars: BuildActorAvatarMap(snap.Agents, snap.Actors, nil, nil),
				Offline:      true,
			}, "", nil
		}
		return nil, "", err
	}

	items := page.Items
	if p.IncludeArchived && opts.Archived == nil && opts.State == "" && opts.Cursor == "" {
		archTrue := true
		archOpts := opts
		archOpts.Archived = &archTrue
		archOpts.Limit = workArchivedItemsLimit
		if archPage, aErr := client.ListWorkItemsFiltered(ctx, snap.TenantID, archOpts); aErr == nil {
			items = mergeWorkItemsByID(items, archPage.Items)
		}
	}

	if cs := r.store.Cache(); cs != nil && len(items) > 0 {
		_ = cs.UpsertWorkItems(ctx, items)
	}

	nextCursor := ""
	if page.Page.NextCursor != nil {
		nextCursor = strings.TrimSpace(*page.Page.NextCursor)
	}
	return WorkItemListResultDTO{
		Items:        nonNilSlice(items),
		NextCursor:   nextCursor,
		HasMore:      page.Page.HasMore,
		ActorAvatars: buildWorkAvatars(snap, items, nil, nil),
	}, "", nil
}

func (r *Runtime) handleWorkCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Kind             string   `json:"kind,omitempty"`
		Title            string   `json:"title"`
		Description      *string  `json:"description,omitempty"`
		Priority         *string  `json:"priority,omitempty"`
		AssigneeActorIDs []string `json:"assignee_actor_ids,omitempty"`
		OriginRoomID     *string  `json:"origin_room_id,omitempty"`
		IdempotencyKey   string   `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	title := strings.TrimSpace(p.Title)
	if title == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.create requires title")
	}
	kind := normalizeWorkKind(p.Kind)
	prio := normalizeWorkPriority(p.Priority)
	var descPtr *string
	if p.Description != nil {
		d := strings.TrimSpace(*p.Description)
		if d != "" {
			descPtr = &d
		}
	}
	var originPtr *string
	if p.OriginRoomID != nil {
		o := strings.TrimSpace(*p.OriginRoomID)
		if o != "" {
			originPtr = &o
		}
	}
	assignees := cleanUniqueIDs(p.AssigneeActorIDs)

	if d := r.demoRef(); d != nil {
		ws := r.workState()
		demo := r.workDemo()
		now := time.Now().UTC()
		human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
		demoActors := d.actors()
		var assigned []api.WorkItemAssignment
		for _, aid := range assignees {
			ref := findActorRef(demoActors, aid, demoTenantID)
			assigned = append(assigned, api.WorkItemAssignment{Actor: ref, AssignedBy: &human, AssignedAt: now})
		}
		desc := ""
		if descPtr != nil {
			desc = *descPtr
		}
		ws.mu.Lock()
		demo.seq++
		num := int64(100 + len(demo.items) + 1)
		wi := api.WorkItem{
			ID:           fmt.Sprintf("wi_demo_%d", demo.seq),
			TenantID:     demoTenantID,
			Number:       num,
			Kind:         kind,
			Title:        title,
			Description:  desc,
			State:        "open",
			Priority:     prio,
			Version:      1,
			OriginRoomID: originPtr,
			Assignees:    nonNilSlice(assigned),
			CreatedBy:    human,
			UpdatedBy:    human,
			CreatedAt:    now,
			UpdatedAt:    now,
		}
		demo.items = append([]api.WorkItem{wi}, demo.items...)
		ws.mu.Unlock()
		r.coalescer.MarkDirty("work", "live")
		return map[string]any{"work_item": wi, "demo": true}, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	created, err := client.CreateWorkItemIdempotent(ctx, snap.TenantID, api.WorkItemCreateInput{
		Kind:             kind,
		Title:            title,
		Description:      descPtr,
		Priority:         &prio,
		AssigneeActorIDs: assignees,
		OriginRoomID:     originPtr,
	}, p.IdempotencyKey)
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertWorkItems(ctx, []api.WorkItem{created})
	}
	r.coalescer.MarkDirty("work", "live")
	return map[string]any{"work_item": created}, "", nil
}

func (r *Runtime) handleWorkUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkItemID      string  `json:"work_item_id"`
		ExpectedVersion int64   `json:"expected_version"`
		Title           *string `json:"title,omitempty"`
		Description     *string `json:"description,omitempty"`
		Priority        *string `json:"priority,omitempty"`
		IdempotencyKey  string  `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	if wiID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.update requires work_item_id")
	}
	var titlePtr *string
	if p.Title != nil {
		t := strings.TrimSpace(*p.Title)
		if t == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: work item title cannot be empty")
		}
		titlePtr = &t
	}
	var descPtr *string
	if p.Description != nil {
		d := strings.TrimSpace(*p.Description)
		descPtr = &d
	}
	var prioPtr *string
	if p.Priority != nil && strings.TrimSpace(*p.Priority) != "" {
		pr := normalizeWorkPriority(p.Priority)
		prioPtr = &pr
	}
	if titlePtr == nil && descPtr == nil && prioPtr == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.update requires at least one field")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.items {
			if demo.items[i].ID == wiID {
				if titlePtr != nil {
					demo.items[i].Title = *titlePtr
				}
				if descPtr != nil {
					demo.items[i].Description = *descPtr
				}
				if prioPtr != nil {
					demo.items[i].Priority = *prioPtr
				}
				demo.items[i].Version++
				demo.items[i].UpdatedAt = time.Now().UTC()
				updated := demo.items[i]
				r.coalescer.MarkDirty("work")
				return map[string]any{"work_item": updated, "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo work item %q not found", wiID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	ver := r.resolveWorkItemVersion(wiID, p.ExpectedVersion)
	updated, err := client.UpdateWorkItemIdempotent(ctx, wiID, api.WorkItemUpdateInput{
		ExpectedVersion: ver,
		Title:           titlePtr,
		Description:     descPtr,
		Priority:        prioPtr,
	}, p.IdempotencyKey)
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertWorkItems(ctx, []api.WorkItem{updated})
	}
	r.coalescer.MarkDirty("work")
	return map[string]any{"work_item": updated}, "", nil
}

func (r *Runtime) handleWorkTransition(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkItemID      string  `json:"work_item_id"`
		State           string  `json:"state"`
		Resolution      *string `json:"resolution,omitempty"`
		ExpectedVersion int64   `json:"expected_version"`
		IdempotencyKey  string  `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	nextState := strings.TrimSpace(p.State)
	if wiID == "" || nextState == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.transition requires work_item_id and state")
	}
	var resPtr *string
	if p.Resolution != nil && strings.TrimSpace(*p.Resolution) != "" {
		v := strings.TrimSpace(*p.Resolution)
		resPtr = &v
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.items {
			if demo.items[i].ID == wiID {
				from := demo.items[i].State
				demo.items[i].State = nextState
				demo.items[i].Resolution = resPtr
				demo.items[i].Version++
				now := time.Now().UTC()
				demo.items[i].UpdatedAt = now
				demo.seq++
				to := nextState
				demo.timeline[wiID] = append(demo.timeline[wiID], api.WorkItemTimelineEntry{
					Type: "activity",
					Activity: &api.WorkItemActivity{
						ID:         fmt.Sprintf("wia_demo_%d", demo.seq),
						WorkItemID: wiID,
						Kind:       "state_transition",
						Actor:      api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"},
						FromState:  &from,
						ToState:    &to,
						OccurredAt: now,
					},
				})
				updated := demo.items[i]
				r.coalescer.MarkDirty("work", "live")
				return map[string]any{"work_item": updated, "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo work item %q not found", wiID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	ver := r.resolveWorkItemVersion(wiID, p.ExpectedVersion)
	updated, err := client.TransitionWorkItemIdempotent(ctx, wiID, nextState, resPtr, ver, p.IdempotencyKey)
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertWorkItems(ctx, []api.WorkItem{updated})
	}
	r.coalescer.MarkDirty("work", "live")
	return map[string]any{"work_item": updated}, "", nil
}

func (r *Runtime) handleWorkArchive(ctx context.Context, payload json.RawMessage, archive bool) (any, string, error) {
	var p struct {
		WorkItemID      string `json:"work_item_id"`
		ExpectedVersion int64  `json:"expected_version"`
		IdempotencyKey  string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	if wiID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work item id is required")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.items {
			if demo.items[i].ID == wiID {
				now := time.Now().UTC()
				if archive {
					demo.items[i].ArchivedAt = &now
				} else {
					demo.items[i].ArchivedAt = nil
				}
				demo.items[i].Version++
				demo.items[i].UpdatedAt = now
				updated := demo.items[i]
				r.coalescer.MarkDirty("work", "live")
				return map[string]any{"work_item": updated, "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo work item %q not found", wiID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	ver := r.resolveWorkItemVersion(wiID, p.ExpectedVersion)
	var updated api.WorkItem
	var err error
	if archive {
		updated, err = client.ArchiveWorkItemIdempotent(ctx, wiID, ver, p.IdempotencyKey)
	} else {
		updated, err = client.UnarchiveWorkItemIdempotent(ctx, wiID, ver, p.IdempotencyKey)
	}
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertWorkItems(ctx, []api.WorkItem{updated})
	}
	r.coalescer.MarkDirty("work", "live")
	return map[string]any{"work_item": updated}, "", nil
}

func (r *Runtime) handleWorkDetail(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkItemID string `json:"work_item_id"`
		Kind       string `json:"kind,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	if wiID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.detail requires work_item_id")
	}

	if d := r.demoRef(); d != nil {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		var itemCopy *api.WorkItem
		for i := range demo.items {
			if demo.items[i].ID == wiID {
				cp := demo.items[i]
				itemCopy = &cp
				break
			}
		}
		comments := append([]api.WorkItemComment(nil), demo.comments[wiID]...)
		timeline := append([]api.WorkItemTimelineEntry(nil), demo.timeline[wiID]...)
		var execPtr *api.TaskExecutionProjection
		if ex, ok := demo.taskExecs[wiID]; ok {
			cp := ex
			execPtr = &cp
		}
		var convPtr *api.TaskConversation
		if cv, ok := demo.taskConvs[wiID]; ok {
			cp := cv
			convPtr = &cp
		}
		var runsPtr *api.TaskRuntimePresentationRunPage
		if rn, ok := demo.taskRuns[wiID]; ok {
			cp := rn
			runsPtr = &cp
		}
		ws.mu.Unlock()
		if itemCopy == nil {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo work item %q not found", wiID)
		}
		return WorkItemDetailDTO{
			WorkItemID:       wiID,
			Item:             itemCopy,
			Comments:         nonNilSlice(comments),
			Timeline:         nonNilSlice(timeline),
			TaskExecution:    execPtr,
			TaskConversation: convPtr,
			TaskRuns:         runsPtr,
			ActorAvatars:     BuildActorAvatarMap(d.agents(), d.actors(), nil, nil),
			Demo:             true,
		}, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil {
		// Graceful offline fallback: serve cached work item if available.
		for _, wi := range r.loadCachedWorkItems(ctx, snap) {
			if wi.ID == wiID {
				cp := wi
				return WorkItemDetailDTO{
					WorkItemID:   wiID,
					Item:         &cp,
					Comments:     []api.WorkItemComment{},
					Timeline:     []api.WorkItemTimelineEntry{},
					ActorAvatars: buildWorkAvatars(snap, []api.WorkItem{cp}, nil, nil),
				}, "", nil
			}
		}
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}

	dto := fetchWorkDetailConcurrently(ctx, client, snap, wiID, strings.TrimSpace(p.Kind))
	if dto.Item != nil {
		if cs := r.store.Cache(); cs != nil {
			_ = cs.UpsertWorkItems(ctx, []api.WorkItem{*dto.Item})
		}
	}
	return dto, "", nil
}

func fetchWorkDetailConcurrently(
	ctx context.Context,
	client workDetailClient,
	snap state.Snapshot,
	workItemID string,
	kindHint string,
) WorkItemDetailDTO {
	var snapItem *api.WorkItem
	for i := range snap.WorkItems {
		if snap.WorkItems[i].ID == workItemID {
			cp := snap.WorkItems[i]
			snapItem = &cp
			break
		}
	}
	likelyTask := strings.EqualFold(kindHint, "task") || (snapItem != nil && strings.EqualFold(snapItem.Kind, "task"))

	var (
		wg          sync.WaitGroup
		fetchedItem *api.WorkItem
		itemErr     string
		comments    []api.WorkItemComment
		commentsErr string
		timeline    []api.WorkItemTimelineEntry
		timelineErr string
		taskExec    *api.TaskExecutionProjection
		taskExecErr string
		taskConv    *api.TaskConversation
		taskConvErr string
		taskRuns    *api.TaskRuntimePresentationRunPage
		taskRunsErr string
	)

	fetchTaskSections := func(group *sync.WaitGroup) {
		group.Add(3)
		go func() {
			defer group.Done()
			ex, err := client.GetTaskExecution(ctx, workItemID)
			if err != nil {
				if !isHTTPNotFoundError(err) {
					taskExecErr = api.PresentError(err)
				}
				return
			}
			taskExec = &ex
		}()
		go func() {
			defer group.Done()
			cv, err := client.GetTaskConversationTyped(ctx, workItemID)
			if err != nil {
				if !isHTTPNotFoundError(err) {
					taskConvErr = api.PresentError(err)
				}
				return
			}
			taskConv = &cv
		}()
		go func() {
			defer group.Done()
			rp, err := client.ListTaskRuntimePresentationRuns(ctx, workItemID, workDefaultTaskRunLimit, "")
			if err != nil {
				if !isHTTPNotFoundError(err) {
					taskRunsErr = api.PresentError(err)
				}
				return
			}
			taskRuns = &rp
		}()
	}

	wg.Add(3)
	go func() {
		defer wg.Done()
		wi, err := client.GetWorkItem(ctx, workItemID)
		if err != nil {
			itemErr = api.PresentError(err)
			return
		}
		fetchedItem = &wi
	}()
	go func() {
		defer wg.Done()
		page, err := client.ListWorkItemComments(ctx, workItemID)
		if err != nil {
			commentsErr = api.PresentError(err)
			return
		}
		comments = page.Items
	}()
	go func() {
		defer wg.Done()
		page, err := client.ListWorkItemTimelineTyped(ctx, workItemID)
		if err != nil {
			timelineErr = api.PresentError(err)
			return
		}
		timeline = page.Items
	}()

	if likelyTask {
		fetchTaskSections(&wg)
	}
	wg.Wait()

	effectiveItem := fetchedItem
	if effectiveItem == nil {
		effectiveItem = snapItem
	}
	if !likelyTask && effectiveItem != nil && strings.EqualFold(effectiveItem.Kind, "task") {
		var taskWG sync.WaitGroup
		fetchTaskSections(&taskWG)
		taskWG.Wait()
	}

	var itemSlice []api.WorkItem
	if effectiveItem != nil {
		itemSlice = []api.WorkItem{*effectiveItem}
	}
	return WorkItemDetailDTO{
		WorkItemID:       workItemID,
		Item:             effectiveItem,
		Comments:         nonNilSlice(comments),
		Timeline:         nonNilSlice(timeline),
		TaskExecution:    taskExec,
		TaskConversation: taskConv,
		TaskRuns:         taskRuns,
		ActorAvatars:     buildWorkAvatars(snap, itemSlice, comments, timeline),
		Errors: WorkItemDetailErrorsDTO{
			Item:             itemErr,
			Comments:         commentsErr,
			Timeline:         timelineErr,
			TaskExecution:    taskExecErr,
			TaskConversation: taskConvErr,
			TaskRuns:         taskRunsErr,
		},
	}
}

func (r *Runtime) handleWorkAssign(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkItemID     string `json:"work_item_id"`
		ActorID        string `json:"actor_id"`
		IdempotencyKey string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	actorID := strings.TrimSpace(p.ActorID)
	if wiID == "" || actorID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.assign requires work_item_id and actor_id")
	}

	if d := r.demoRef(); d != nil {
		ws := r.workState()
		demo := r.workDemo()
		ref := findActorRef(d.actors(), actorID, demoTenantID)
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.items {
			if demo.items[i].ID == wiID {
				for _, existing := range demo.items[i].Assignees {
					if existing.Actor.ID == actorID {
						return map[string]any{"assignment": existing, "work_item": demo.items[i], "demo": true}, "", nil
					}
				}
				assign := api.WorkItemAssignment{Actor: ref, AssignedAt: time.Now().UTC()}
				demo.items[i].Assignees = append(demo.items[i].Assignees, assign)
				demo.items[i].Version++
				demo.items[i].UpdatedAt = time.Now().UTC()
				r.coalescer.MarkDirty("work")
				return map[string]any{"assignment": assign, "work_item": demo.items[i], "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo work item %q not found", wiID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	assign, err := client.PutWorkItemAssignment(ctx, wiID, actorID, p.IdempotencyKey)
	if err != nil {
		return nil, "", err
	}
	var latest *api.WorkItem
	if wi, gErr := client.GetWorkItem(ctx, wiID); gErr == nil {
		latest = &wi
		if cs := r.store.Cache(); cs != nil {
			_ = cs.UpsertWorkItems(ctx, []api.WorkItem{wi})
		}
	}
	r.coalescer.MarkDirty("work")
	out := map[string]any{"assignment": assign}
	if latest != nil {
		out["work_item"] = latest
	}
	return out, "", nil
}

func (r *Runtime) handleWorkUnassign(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkItemID     string `json:"work_item_id"`
		ActorID        string `json:"actor_id"`
		IdempotencyKey string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	actorID := strings.TrimSpace(p.ActorID)
	if wiID == "" || actorID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.unassign requires work_item_id and actor_id")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.items {
			if demo.items[i].ID == wiID {
				kept := make([]api.WorkItemAssignment, 0, len(demo.items[i].Assignees))
				for _, existing := range demo.items[i].Assignees {
					if existing.Actor.ID != actorID {
						kept = append(kept, existing)
					}
				}
				demo.items[i].Assignees = kept
				demo.items[i].Version++
				demo.items[i].UpdatedAt = time.Now().UTC()
				r.coalescer.MarkDirty("work")
				return map[string]any{"removed": true, "work_item": demo.items[i], "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo work item %q not found", wiID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	if err := client.DeleteWorkItemAssignment(ctx, wiID, actorID, p.IdempotencyKey); err != nil {
		return nil, "", err
	}
	var latest *api.WorkItem
	if wi, gErr := client.GetWorkItem(ctx, wiID); gErr == nil {
		latest = &wi
		if cs := r.store.Cache(); cs != nil {
			_ = cs.UpsertWorkItems(ctx, []api.WorkItem{wi})
		}
	}
	r.coalescer.MarkDirty("work")
	out := map[string]any{"removed": true}
	if latest != nil {
		out["work_item"] = latest
	}
	return out, "", nil
}

func (r *Runtime) handleWorkCommentCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkItemID     string `json:"work_item_id"`
		Body           string `json:"body"`
		IdempotencyKey string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	body := strings.TrimSpace(p.Body)
	if wiID == "" || body == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.comment.create requires work_item_id and body")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		now := time.Now().UTC()
		ws.mu.Lock()
		demo.seq++
		cm := api.WorkItemComment{
			ID:         fmt.Sprintf("wic_demo_%d", demo.seq),
			TenantID:   demoTenantID,
			WorkItemID: wiID,
			Author:     api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"},
			Body:       body,
			Version:    1,
			CreatedAt:  now,
			UpdatedAt:  now,
		}
		demo.comments[wiID] = append(demo.comments[wiID], cm)
		cmCopy := cm
		demo.timeline[wiID] = append(demo.timeline[wiID], api.WorkItemTimelineEntry{
			Type:    "comment",
			Comment: &cmCopy,
		})
		ws.mu.Unlock()
		return map[string]any{"comment": cm, "demo": true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	cm, err := client.CreateWorkItemCommentIdempotent(ctx, wiID, body, p.IdempotencyKey)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"comment": cm}, "", nil
}

func (r *Runtime) handleWorkCommentUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkItemID      string `json:"work_item_id"`
		CommentID       string `json:"comment_id"`
		Body            string `json:"body"`
		ExpectedVersion int64  `json:"expected_version"`
		IdempotencyKey  string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	commentID := strings.TrimSpace(p.CommentID)
	body := strings.TrimSpace(p.Body)
	if wiID == "" || commentID == "" || body == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.comment.update requires work_item_id, comment_id, and body")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		list := demo.comments[wiID]
		for i := range list {
			if list[i].ID == commentID {
				list[i].Body = body
				list[i].Version++
				list[i].UpdatedAt = time.Now().UTC()
				demo.comments[wiID] = list
				return map[string]any{"comment": list[i], "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo comment %q not found", commentID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	ver := p.ExpectedVersion
	if ver < 1 {
		ver = 1
	}
	cm, err := client.UpdateWorkItemComment(ctx, wiID, commentID, body, ver, p.IdempotencyKey)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"comment": cm}, "", nil
}

func (r *Runtime) handleWorkCommentDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkItemID      string `json:"work_item_id"`
		CommentID       string `json:"comment_id"`
		ExpectedVersion int64  `json:"expected_version"`
		IdempotencyKey  string `json:"idempotency_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wiID := strings.TrimSpace(p.WorkItemID)
	commentID := strings.TrimSpace(p.CommentID)
	if wiID == "" || commentID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.comment.delete requires work_item_id and comment_id")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		list := demo.comments[wiID]
		for i := range list {
			if list[i].ID == commentID {
				now := time.Now().UTC()
				list[i].DeletedAt = &now
				list[i].Version++
				demo.comments[wiID] = list
				return map[string]any{"comment": list[i], "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo comment %q not found", commentID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	ver := p.ExpectedVersion
	if ver < 1 {
		ver = 1
	}
	cm, err := client.DeleteWorkItemComment(ctx, wiID, commentID, ver, p.IdempotencyKey)
	if err != nil {
		return nil, "", err
	}
	return map[string]any{"comment": cm}, "", nil
}

// --- Routines ---

func (r *Runtime) handleWorkRoutineList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID string `json:"room_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomFilter := strings.TrimSpace(p.RoomID)

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		all := append([]api.Routine(nil), demo.routines...)
		ws.mu.Unlock()
		out := filterRoutinesByRoom(all, roomFilter)
		return WorkRoutineListResultDTO{Items: nonNilSlice(out), Demo: true}, "", nil
	}

	snap := r.store.Snapshot()
	client := r.store.Client()
	if client == nil || !snap.Online {
		cached := r.loadCachedRoutines(ctx, snap)
		return WorkRoutineListResultDTO{
			Items:   nonNilSlice(filterRoutinesByRoom(cached, roomFilter)),
			Offline: true,
		}, "", nil
	}

	if roomFilter != "" {
		items, err := client.ListRoomRoutines(ctx, roomFilter)
		if err != nil {
			cached := filterRoutinesByRoom(r.loadCachedRoutines(ctx, snap), roomFilter)
			if len(cached) > 0 {
				return WorkRoutineListResultDTO{Items: cached, Offline: true}, "", nil
			}
			return nil, "", err
		}
		if cs := r.store.Cache(); cs != nil && len(items) > 0 {
			_ = cs.UpsertRoutines(ctx, items)
		}
		return WorkRoutineListResultDTO{Items: nonNilSlice(items)}, "", nil
	}

	rooms := snap.Rooms
	if len(rooms) == 0 && strings.TrimSpace(snap.TenantID) != "" {
		if rp, err := client.ListRooms(ctx, snap.TenantID, 50, ""); err == nil {
			rooms = rp.Items
		}
	}
	seen := map[string]api.Routine{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, rm := range rooms {
		if rm.ID == "" || rm.Kind == "thread" {
			continue
		}
		wg.Add(1)
		go func(roomID string) {
			defer wg.Done()
			rts, err := client.ListRoomRoutines(ctx, roomID)
			if err != nil {
				return
			}
			mu.Lock()
			for _, rt := range rts {
				seen[rt.ID] = rt
			}
			mu.Unlock()
		}(rm.ID)
	}
	wg.Wait()

	all := make([]api.Routine, 0, len(seen))
	for _, rt := range seen {
		all = append(all, rt)
	}
	sort.Slice(all, func(i, j int) bool {
		if !all[i].UpdatedAt.Equal(all[j].UpdatedAt) {
			return all[i].UpdatedAt.After(all[j].UpdatedAt)
		}
		return all[i].ID < all[j].ID
	})
	if cs := r.store.Cache(); cs != nil && len(all) > 0 {
		_ = cs.UpsertRoutines(ctx, all)
	}
	return WorkRoutineListResultDTO{Items: nonNilSlice(all)}, "", nil
}

func (r *Runtime) handleWorkRoutineCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoomID         string             `json:"room_id"`
		Name           string             `json:"name"`
		Instruction    string             `json:"instruction"`
		Cadence        api.RoutineCadence `json:"cadence"`
		Enabled        *bool              `json:"enabled,omitempty"`
		MentionActorID *string            `json:"mention_actor_id,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	roomID := strings.TrimSpace(p.RoomID)
	name := strings.TrimSpace(p.Name)
	instr := strings.TrimSpace(p.Instruction)
	if roomID == "" || name == "" || instr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.routine.create requires room_id, name, and instruction")
	}
	cadence := normalizeRoutineCadence(p.Cadence)

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		cadRaw, _ := json.Marshal(cadence)
		enabled := true
		if p.Enabled != nil {
			enabled = *p.Enabled
		}
		now := time.Now().UTC()
		next := now.Add(time.Hour)
		ws.mu.Lock()
		demo.seq++
		rt := api.Routine{
			ID:               fmt.Sprintf("rt_demo_%d", demo.seq),
			RoomID:           roomID,
			Name:             name,
			Instruction:      instr,
			Enabled:          enabled,
			Revision:         1,
			MentionActorID:   p.MentionActorID,
			Cadence:          cadRaw,
			NextRunAt:        &next,
			CreatedByActorID: "act_alex",
			CreatedAt:        now,
			UpdatedAt:        now,
		}
		demo.routines = append([]api.Routine{rt}, demo.routines...)
		ws.mu.Unlock()
		r.coalescer.MarkDirty("work")
		return map[string]any{"routine": rt, "demo": true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	saved, err := client.CreateRoomRoutineTyped(ctx, roomID, api.RoutineCreateInput{
		Name:           name,
		Instruction:    instr,
		Cadence:        cadence,
		Enabled:        p.Enabled,
		MentionActorID: p.MentionActorID,
	})
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertRoutines(ctx, []api.Routine{saved})
	}
	r.coalescer.MarkDirty("work")
	return map[string]any{"routine": saved}, "", nil
}

func (r *Runtime) handleWorkRoutineUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID        string              `json:"routine_id"`
		ExpectedRevision int64               `json:"expected_revision"`
		Name             *string             `json:"name,omitempty"`
		Instruction      *string             `json:"instruction,omitempty"`
		Cadence          *api.RoutineCadence `json:"cadence,omitempty"`
		Enabled          *bool               `json:"enabled,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID := strings.TrimSpace(p.RoutineID)
	if routineID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.routine.update requires routine_id")
	}
	var namePtr *string
	if p.Name != nil {
		trimmed := strings.TrimSpace(*p.Name)
		if trimmed == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: routine name cannot be empty")
		}
		namePtr = &trimmed
	}
	var instrPtr *string
	if p.Instruction != nil {
		trimmed := strings.TrimSpace(*p.Instruction)
		if trimmed == "" {
			return nil, "INVALID_PAYLOAD", errors.New("corebridge: routine instruction cannot be empty")
		}
		instrPtr = &trimmed
	}
	var cadPtr *api.RoutineCadence
	if p.Cadence != nil {
		norm := normalizeRoutineCadence(*p.Cadence)
		cadPtr = &norm
	}
	if namePtr == nil && instrPtr == nil && cadPtr == nil && p.Enabled == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.routine.update requires at least one field")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.routines {
			if demo.routines[i].ID == routineID {
				if namePtr != nil {
					demo.routines[i].Name = *namePtr
				}
				if instrPtr != nil {
					demo.routines[i].Instruction = *instrPtr
				}
				if p.Enabled != nil {
					demo.routines[i].Enabled = *p.Enabled
				}
				if cadPtr != nil {
					raw, _ := json.Marshal(*cadPtr)
					demo.routines[i].Cadence = raw
				}
				demo.routines[i].Revision++
				demo.routines[i].UpdatedAt = time.Now().UTC()
				updated := demo.routines[i]
				r.coalescer.MarkDirty("work")
				return map[string]any{"routine": updated, "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo routine %q not found", routineID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	rev := r.resolveRoutineRevision(routineID, p.ExpectedRevision)
	updated, err := client.UpdateRoutineTyped(ctx, routineID, api.RoutineUpdateInput{
		ExpectedRevision: rev,
		Name:             namePtr,
		Instruction:      instrPtr,
		Cadence:          cadPtr,
		Enabled:          p.Enabled,
	})
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertRoutines(ctx, []api.Routine{updated})
	}
	r.coalescer.MarkDirty("work")
	return map[string]any{"routine": updated}, "", nil
}

func (r *Runtime) handleWorkRoutineRunNow(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID string `json:"routine_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID := strings.TrimSpace(p.RoutineID)
	if routineID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.routine.runNow requires routine_id")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		for i := range demo.routines {
			if demo.routines[i].ID == routineID {
				demo.routines[i].UpdatedAt = time.Now().UTC()
				updated := demo.routines[i]
				r.coalescer.MarkDirty("work")
				return map[string]any{"routine": updated, "demo": true}, "", nil
			}
		}
		return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo routine %q not found", routineID)
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	updated, err := client.RunRoutineNowTyped(ctx, routineID)
	if err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertRoutines(ctx, []api.Routine{updated})
	}
	r.coalescer.MarkDirty("work")
	return map[string]any{"routine": updated}, "", nil
}

func (r *Runtime) handleWorkRoutineDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RoutineID        string `json:"routine_id"`
		ExpectedRevision int64  `json:"expected_revision"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	routineID := strings.TrimSpace(p.RoutineID)
	if routineID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.routine.delete requires routine_id")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		defer ws.mu.Unlock()
		kept := make([]api.Routine, 0, len(demo.routines))
		found := false
		for _, rt := range demo.routines {
			if rt.ID == routineID {
				found = true
				continue
			}
			kept = append(kept, rt)
		}
		if !found {
			return nil, "NOT_FOUND", fmt.Errorf("corebridge: demo routine %q not found", routineID)
		}
		demo.routines = kept
		r.coalescer.MarkDirty("work")
		return map[string]any{"deleted": true, "routine_id": routineID, "demo": true}, "", nil
	}

	client := r.store.Client()
	if client == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	rev := r.resolveRoutineRevision(routineID, p.ExpectedRevision)
	if err := client.DeleteRoutineWithRevision(ctx, routineID, rev); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("work")
	return map[string]any{"deleted": true, "routine_id": routineID}, "", nil
}

// --- Pocket Notes ---

func (r *Runtime) handleWorkPocketList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Limit        int    `json:"limit,omitempty"`
		Cursor       string `json:"cursor,omitempty"`
		SyncOutbox   *bool  `json:"sync_outbox,omitempty"`
		ReloadLatest bool   `json:"reload_latest,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	limit := p.Limit
	if limit <= 0 {
		limit = workDefaultPocketLimit
	}
	syncOutbox := true
	if p.SyncOutbox != nil {
		syncOutbox = *p.SyncOutbox
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		today := demo.pocketToday
		items := append([]api.PocketNoteRecord(nil), demo.pocketNotes...)
		ws.mu.Unlock()
		todayText, expected := findTodayPocketMeta(items, today)
		return WorkPocketListResultDTO{
			Today:             today,
			Items:             nonNilSlice(items),
			TodayText:         todayText,
			ServerText:        todayText,
			ExpectedUpdatedAt: expected,
			SaveState:         "saved",
			OutboxPending:     0,
			Demo:              true,
		}, "", nil
	}

	ws := r.workState()
	ws.pocketMu.Lock()
	defer ws.pocketMu.Unlock()

	snap := r.store.Snapshot()
	tenantID := strings.TrimSpace(snap.TenantID)
	client := r.store.Client()

	if p.ReloadLatest {
		r.clearPocketOutbox(ctx, tenantID)
	}

	if client == nil || tenantID == "" || !snap.Online {
		return r.buildOfflinePocketList(ctx, tenantID, snap), "", nil
	}

	var drainErr error
	var drainConflict bool
	if syncOutbox && !p.ReloadLatest {
		drainErr, drainConflict = r.drainPocketOutboxLocked(ctx, client, tenantID)
	}

	np, listErr := client.ListPocketNotesC2(ctx, tenantID, limit, strings.TrimSpace(p.Cursor))
	if listErr != nil {
		out := r.buildOfflinePocketList(ctx, tenantID, snap)
		if out.Error == "" {
			out.Error = api.PresentError(listErr)
		}
		return out, "", nil
	}

	today := strings.TrimSpace(np.Today)
	if today == "" {
		today = r.pocketTodayDate()
	}
	ws.mu.Lock()
	ws.pocketToday = today
	ws.mu.Unlock()

	pendingCount, latestOutbox := r.inspectPocketOutbox(ctx, tenantID)
	serverTodayText, serverExpected := findTodayPocketMeta(np.Items, today)

	if pendingCount > 0 || drainConflict {
		// Preserve unsynced or conflicted local today draft while refreshing past days cleanly.
		localText := serverTodayText
		var localExpected *string
		if latestOutbox != nil {
			localText = latestOutbox.Text
			localExpected = cloneWorkStringPtr(latestOutbox.ExpectedUpdatedAt)
		}
		merged := make([]api.PocketNoteRecord, 0, len(np.Items)+1)
		merged = append(merged, api.PocketNoteRecord{
			Date:      today,
			Text:      localText,
			UpdatedAt: time.Now().UTC(),
		})
		pastCache := make([]api.PocketNote, 0, len(np.Items))
		for _, it := range np.Items {
			if it.Date == today {
				continue
			}
			merged = append(merged, it)
			pastCache = append(pastCache, it.ToPocketNote())
		}
		if cs := r.store.Cache(); cs != nil && len(pastCache) > 0 {
			_ = cs.UpsertPocketNotes(ctx, tenantID, pastCache)
		}
		saveState := "saved_offline"
		errMsg := ""
		if drainConflict {
			saveState = "conflict"
			if drainErr != nil {
				errMsg = api.PresentError(drainErr)
			}
		} else if drainErr != nil {
			saveState = "error"
			errMsg = api.PresentError(drainErr)
		}
		ws.mu.Lock()
		if localExpected != nil {
			ws.pocketExpected[tenantID] = cloneWorkStringPtr(localExpected)
		}
		ws.mu.Unlock()
		return WorkPocketListResultDTO{
			Today:             today,
			Items:             nonNilSlice(merged),
			TodayText:         localText,
			ServerText:        serverTodayText,
			ExpectedUpdatedAt: localExpected,
			SaveState:         saveState,
			OutboxPending:     pendingCount,
			Conflict:          drainConflict,
			Error:             errMsg,
		}, "", nil
	}

	// Clean server sync: persist all notes to local cache and update precondition.
	if cs := r.store.Cache(); cs != nil {
		conv := make([]api.PocketNote, 0, len(np.Items)+1)
		hasToday := false
		for _, it := range np.Items {
			if it.Date == today {
				hasToday = true
			}
			conv = append(conv, it.ToPocketNote())
		}
		if !hasToday && today != "" {
			conv = append(conv, api.PocketNote{NoteDate: today, Body: ""})
		}
		_ = cs.UpsertPocketNotes(ctx, tenantID, conv)
	}
	ws.mu.Lock()
	ws.pocketExpected[tenantID] = cloneWorkStringPtr(serverExpected)
	ws.mu.Unlock()

	return WorkPocketListResultDTO{
		Today:             today,
		Items:             nonNilSlice(np.Items),
		TodayText:         serverTodayText,
		ServerText:        serverTodayText,
		ExpectedUpdatedAt: serverExpected,
		SaveState:         "saved",
		OutboxPending:     0,
	}, "", nil
}

func (r *Runtime) handleWorkPocketSave(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Text              string  `json:"text"`
		ExpectedUpdatedAt *string `json:"expected_updated_at,omitempty"`
		ForceOverwrite    bool    `json:"force_overwrite,omitempty"`
		Append            bool    `json:"append,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		now := time.Now().UTC()
		ws.mu.Lock()
		today := demo.pocketToday
		nextText := p.Text
		if p.Append {
			cur, _ := findTodayPocketMeta(demo.pocketNotes, today)
			nextText = appendPocketLine(cur, p.Text)
		}
		rec := api.PocketNoteRecord{Date: today, Text: nextText, UpdatedAt: now}
		replaced := false
		for i := range demo.pocketNotes {
			if demo.pocketNotes[i].Date == today {
				demo.pocketNotes[i] = rec
				replaced = true
				break
			}
		}
		if !replaced {
			demo.pocketNotes = append([]api.PocketNoteRecord{rec}, demo.pocketNotes...)
		}
		ws.mu.Unlock()
		ts := now.Format(time.RFC3339Nano)
		if nextText == "" {
			ts = ""
		}
		r.coalescer.MarkDirty("work")
		return WorkPocketSaveResultDTO{
			Note:              rec,
			SaveState:         "saved",
			ExpectedUpdatedAt: &ts,
			ServerText:        nextText,
			OutboxPending:     0,
			Demo:              true,
		}, "", nil
	}

	ws := r.workState()
	ws.pocketMu.Lock()
	defer ws.pocketMu.Unlock()

	snap := r.store.Snapshot()
	tenantID := strings.TrimSpace(snap.TenantID)
	today := r.pocketTodayDate()

	finalText := p.Text
	if p.Append {
		existing := r.currentLocalTodayPocketText(ctx, tenantID, today, snap)
		finalText = appendPocketLine(existing, p.Text)
	}

	var expected *string
	if !p.ForceOverwrite {
		if p.ExpectedUpdatedAt != nil {
			expected = cloneWorkStringPtr(p.ExpectedUpdatedAt)
		} else {
			ws.mu.Lock()
			expected = cloneWorkStringPtr(ws.pocketExpected[tenantID])
			ws.mu.Unlock()
		}
	}

	// Always persist immediately into local SQLite pocket_notes cache so drafts survive restarts.
	localUpdatedAt := time.Now().UTC()
	if expected != nil && *expected != "" {
		if parsed, err := time.Parse(time.RFC3339Nano, *expected); err == nil {
			localUpdatedAt = parsed
		}
	}
	localNote := api.PocketNoteRecord{
		Date:      today,
		Text:      finalText,
		UpdatedAt: localUpdatedAt,
	}
	if cs := r.store.Cache(); cs != nil && tenantID != "" {
		_ = cs.UpsertPocketNotes(ctx, tenantID, []api.PocketNote{localNote.ToPocketNote()})
	}

	client := r.store.Client()
	if !snap.Online || client == nil || tenantID == "" {
		count := r.enqueuePocketOutbox(ctx, tenantID, today, finalText, expected)
		r.coalescer.MarkDirty("work")
		return WorkPocketSaveResultDTO{
			Note:              localNote,
			SaveState:         "saved_offline",
			ExpectedUpdatedAt: expected,
			OutboxPending:     count,
			QueuedOffline:     true,
		}, "", nil
	}

	saved, err := client.PutTodayPocketNoteWithExpected(ctx, tenantID, finalText, expected)
	if err != nil {
		if isPocketNoteConflictErr(err) {
			count := r.enqueuePocketOutbox(ctx, tenantID, today, finalText, expected)
			serverText, serverUpdated := r.fetchLatestServerPocketToday(ctx, client, tenantID, today)
			return WorkPocketSaveResultDTO{
				Note:              localNote,
				SaveState:         "conflict",
				ExpectedUpdatedAt: expected,
				ServerText:        serverText,
				ServerUpdatedAt:   serverUpdated,
				OutboxPending:     count,
				Conflict:          true,
				Error:             api.PresentError(err),
			}, "", nil
		}

		// Queue in outbox on network or transient server failure so edits are never lost.
		count := r.enqueuePocketOutbox(ctx, tenantID, today, finalText, expected)
		saveState := "saved_offline"
		errMsg := ""
		if r.store.Snapshot().Online {
			saveState = "error"
			errMsg = api.PresentError(err)
		}
		return WorkPocketSaveResultDTO{
			Note:              localNote,
			SaveState:         saveState,
			ExpectedUpdatedAt: expected,
			OutboxPending:     count,
			QueuedOffline:     true,
			Error:             errMsg,
		}, "", nil
	}

	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertPocketNotes(ctx, tenantID, []api.PocketNote{saved.ToPocketNote()})
	}
	r.clearPocketOutbox(ctx, tenantID)

	var nextExpected *string
	if finalText == "" {
		empty := ""
		nextExpected = &empty
	} else if !saved.UpdatedAt.IsZero() {
		ts := saved.UpdatedAt.UTC().Format(time.RFC3339Nano)
		nextExpected = &ts
	}
	ws.mu.Lock()
	ws.pocketExpected[tenantID] = cloneWorkStringPtr(nextExpected)
	if saved.Date != "" {
		ws.pocketToday = saved.Date
	}
	ws.mu.Unlock()
	r.coalescer.MarkDirty("work")

	return WorkPocketSaveResultDTO{
		Note:              saved,
		SaveState:         "saved",
		ExpectedUpdatedAt: nextExpected,
		ServerText:        saved.Text,
		OutboxPending:     0,
	}, "", nil
}

func (r *Runtime) handleWorkPocketDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Date string `json:"date"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	noteDate := strings.TrimSpace(p.Date)
	if noteDate == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.pocket.delete requires date")
	}

	if r.hasDemo() {
		ws := r.workState()
		demo := r.workDemo()
		ws.mu.Lock()
		kept := make([]api.PocketNoteRecord, 0, len(demo.pocketNotes))
		for _, n := range demo.pocketNotes {
			if n.Date != noteDate {
				kept = append(kept, n)
			}
		}
		demo.pocketNotes = kept
		ws.mu.Unlock()
		r.coalescer.MarkDirty("work")
		return map[string]any{"deleted": true, "date": noteDate, "demo": true}, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}
	if err := client.DeletePocketNote(ctx, snap.TenantID, noteDate); err != nil {
		return nil, "", err
	}
	if cs := r.store.Cache(); cs != nil {
		_ = cs.UpsertPocketNotes(ctx, snap.TenantID, []api.PocketNote{{NoteDate: noteDate, Body: ""}})
	}
	r.coalescer.MarkDirty("work")
	return map[string]any{"deleted": true, "date": noteDate}, "", nil
}

func (r *Runtime) handleWorkPocketStructure(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Text string `json:"text"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	var em *edgemodel.EdgeModel
	if r.store != nil {
		em = r.store.EdgeModel()
	}
	if em == nil {
		em = edgemodel.New(config.NormalizeEdgeAIPreferences(config.EdgeAIPreferences{}))
	}
	res, err := em.StructurePocketNote(ctx, p.Text)
	if err != nil {
		return nil, "", err
	}
	res.Tags = nonNilSlice(res.Tags)
	res.Todos = nonNilSlice(res.Todos)
	return res, "", nil
}

func (r *Runtime) handleWorkPocketSendToAnotherMe(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Text string `json:"text"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	text := strings.TrimSpace(p.Text)
	if text == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: work.pocket.sendToAnotherMe requires text")
	}

	if d := r.demoRef(); d != nil {
		msg, err := d.sendMessage("room_scout", text)
		if err != nil {
			return nil, "", err
		}
		r.coalescer.MarkDirty("rooms", "room:room_scout")
		return map[string]any{
			"room_id": "room_scout",
			"message": msg,
			"demo":    true,
		}, "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	tenantID := strings.TrimSpace(snap.TenantID)
	if client == nil || tenantID == "" {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected")
	}

	am, err := client.GetAnotherMe(ctx, tenantID)
	if err != nil {
		return nil, "", err
	}
	targetRoomID := ""
	if am.RoomID != nil {
		targetRoomID = strings.TrimSpace(*am.RoomID)
	}
	if targetRoomID == "" && am.AgentActorID != nil && strings.TrimSpace(*am.AgentActorID) != "" {
		rm, openErr := client.OpenDirectRoom(ctx, tenantID, strings.TrimSpace(*am.AgentActorID))
		if openErr != nil {
			return nil, "", openErr
		}
		targetRoomID = strings.TrimSpace(rm.ID)
	}
	if targetRoomID == "" {
		return nil, "ANOTHER_ME_UNAVAILABLE", errors.New("corebridge: Another Me room is not configured for this workspace")
	}

	msg, err := client.CreateMessage(ctx, targetRoomID, api.CreateMessageRequest{
		RawMessage: text,
		Segments:   []api.MessageSegment{{Type: "text", Content: text}},
	}, newWorkOutboxKey())
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("rooms", "room:"+targetRoomID)
	return map[string]any{
		"room_id": targetRoomID,
		"message": msg,
	}, "", nil
}

// --- Pocket Outbox & Cache Helpers ---

func (r *Runtime) drainPocketOutboxLocked(ctx context.Context, client *api.Client, tenantID string) (error, bool) {
	ws := r.workState()
	if cs := r.store.Cache(); cs != nil {
		_, err := cs.DrainOutboxByKind(ctx, workPocketOutboxKind, func(dCtx context.Context, item cache.OutboxItem) error {
			var pl workPocketOutboxPayload
			if uErr := json.Unmarshal([]byte(item.PayloadJSON), &pl); uErr != nil {
				return uErr
			}
			tid := strings.TrimSpace(pl.TenantID)
			if tid == "" {
				tid = tenantID
			}
			saved, putErr := client.PutTodayPocketNoteWithExpected(dCtx, tid, pl.Text, pl.ExpectedUpdatedAt)
			if putErr != nil {
				return putErr
			}
			_ = cs.UpsertPocketNotes(dCtx, tid, []api.PocketNote{saved.ToPocketNote()})
			r.recordPocketExpected(tid, pl.Text, saved.UpdatedAt)
			return nil
		})
		if err != nil {
			return err, isPocketNoteConflictErr(err)
		}
	}

	ws.mu.Lock()
	mem := append([]workPocketMemJob(nil), ws.memOutbox...)
	ws.mu.Unlock()
	for _, job := range mem {
		tid := strings.TrimSpace(job.Payload.TenantID)
		if tid == "" {
			tid = tenantID
		}
		saved, putErr := client.PutTodayPocketNoteWithExpected(ctx, tid, job.Payload.Text, job.Payload.ExpectedUpdatedAt)
		if putErr != nil {
			return putErr, isPocketNoteConflictErr(putErr)
		}
		if cs := r.store.Cache(); cs != nil {
			_ = cs.UpsertPocketNotes(ctx, tid, []api.PocketNote{saved.ToPocketNote()})
		}
		r.recordPocketExpected(tid, job.Payload.Text, saved.UpdatedAt)
		ws.mu.Lock()
		kept := ws.memOutbox[:0]
		for _, cur := range ws.memOutbox {
			if cur.IdempotencyKey != job.IdempotencyKey {
				kept = append(kept, cur)
			}
		}
		ws.memOutbox = kept
		ws.mu.Unlock()
	}
	return nil, false
}

func (r *Runtime) enqueuePocketOutbox(ctx context.Context, tenantID, noteDate, text string, expected *string) int {
	pl := workPocketOutboxPayload{
		TenantID:          tenantID,
		Date:              noteDate,
		Text:              text,
		ExpectedUpdatedAt: cloneWorkStringPtr(expected),
	}
	if cs := r.store.Cache(); cs != nil {
		if existing, err := cs.ListOutboxByKind(ctx, workPocketOutboxKind); err == nil {
			for _, it := range existing {
				if it.TargetID == tenantID {
					_ = cs.AckOutbox(ctx, it.ID)
				}
			}
		}
		_ = cs.EnqueueOutbox(ctx, newWorkOutboxKey(), workPocketOutboxKind, tenantID, pl)
		if items, err := cs.ListOutboxByKind(ctx, workPocketOutboxKind); err == nil {
			return len(items)
		}
		return 1
	}
	ws := r.workState()
	ws.mu.Lock()
	ws.memOutbox = []workPocketMemJob{{IdempotencyKey: newWorkOutboxKey(), Payload: pl}}
	n := len(ws.memOutbox)
	ws.mu.Unlock()
	return n
}

func (r *Runtime) clearPocketOutbox(ctx context.Context, tenantID string) {
	if cs := r.store.Cache(); cs != nil {
		if existing, err := cs.ListOutboxByKind(ctx, workPocketOutboxKind); err == nil {
			for _, it := range existing {
				if tenantID == "" || it.TargetID == tenantID {
					_ = cs.AckOutbox(ctx, it.ID)
				}
			}
		}
	}
	ws := r.workState()
	ws.mu.Lock()
	ws.memOutbox = nil
	ws.mu.Unlock()
}

func (r *Runtime) inspectPocketOutbox(ctx context.Context, tenantID string) (int, *workPocketOutboxPayload) {
	var latest *workPocketOutboxPayload
	count := 0
	if cs := r.store.Cache(); cs != nil {
		if items, err := cs.ListOutboxByKind(ctx, workPocketOutboxKind); err == nil {
			for _, it := range items {
				if tenantID != "" && it.TargetID != "" && it.TargetID != tenantID {
					continue
				}
				count++
				var pl workPocketOutboxPayload
				if json.Unmarshal([]byte(it.PayloadJSON), &pl) == nil {
					cp := pl
					latest = &cp
				}
			}
		}
	}
	ws := r.workState()
	ws.mu.Lock()
	for _, job := range ws.memOutbox {
		if tenantID != "" && job.Payload.TenantID != "" && job.Payload.TenantID != tenantID {
			continue
		}
		count++
		cp := job.Payload
		latest = &cp
	}
	ws.mu.Unlock()
	return count, latest
}

func (r *Runtime) buildOfflinePocketList(ctx context.Context, tenantID string, snap state.Snapshot) WorkPocketListResultDTO {
	today := r.pocketTodayDate()
	var records []api.PocketNoteRecord
	if cs := r.store.Cache(); cs != nil && tenantID != "" {
		if cached, err := cs.ListPocketNotes(ctx, tenantID); err == nil {
			for _, n := range cached {
				records = append(records, api.PocketNoteRecord{
					Date:      n.NoteDate,
					Text:      n.Body,
					UpdatedAt: n.UpdatedAt,
				})
			}
		}
	}
	if len(records) == 0 {
		for _, n := range snap.PocketNotes {
			records = append(records, api.PocketNoteRecord{
				Date:      n.NoteDate,
				Text:      n.Body,
				UpdatedAt: n.UpdatedAt,
			})
		}
	}
	pending, latestOutbox := r.inspectPocketOutbox(ctx, tenantID)
	if latestOutbox != nil && latestOutbox.Date != "" {
		today = latestOutbox.Date
	}
	todayText, expected := findTodayPocketMeta(records, today)
	saveState := "saved"
	if pending > 0 && latestOutbox != nil {
		saveState = "saved_offline"
		todayText = latestOutbox.Text
		if latestOutbox.ExpectedUpdatedAt != nil {
			expected = cloneWorkStringPtr(latestOutbox.ExpectedUpdatedAt)
		}
	}
	return WorkPocketListResultDTO{
		Today:             today,
		Items:             nonNilSlice(records),
		TodayText:         todayText,
		ExpectedUpdatedAt: expected,
		SaveState:         saveState,
		OutboxPending:     pending,
		Offline:           true,
	}
}

func (r *Runtime) fetchLatestServerPocketToday(ctx context.Context, client *api.Client, tenantID, today string) (string, *string) {
	np, err := client.ListPocketNotesC2(ctx, tenantID, 10, "")
	if err != nil {
		return "", nil
	}
	target := strings.TrimSpace(np.Today)
	if target == "" {
		target = today
	}
	return findTodayPocketMeta(np.Items, target)
}

func (r *Runtime) currentLocalTodayPocketText(ctx context.Context, tenantID, today string, snap state.Snapshot) string {
	_, latestOutbox := r.inspectPocketOutbox(ctx, tenantID)
	if latestOutbox != nil && (latestOutbox.Date == "" || latestOutbox.Date == today) {
		return latestOutbox.Text
	}
	if cs := r.store.Cache(); cs != nil && tenantID != "" {
		if notes, err := cs.ListPocketNotes(ctx, tenantID); err == nil {
			for _, n := range notes {
				if n.NoteDate == today {
					return n.Body
				}
			}
		}
	}
	for _, n := range snap.PocketNotes {
		if n.NoteDate == today {
			return n.Body
		}
	}
	return ""
}

func (r *Runtime) recordPocketExpected(tenantID, text string, updatedAt time.Time) {
	ws := r.workState()
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if text == "" {
		empty := ""
		ws.pocketExpected[tenantID] = &empty
	} else if !updatedAt.IsZero() {
		ts := updatedAt.UTC().Format(time.RFC3339Nano)
		ws.pocketExpected[tenantID] = &ts
	}
}

func (r *Runtime) pocketTodayDate() string {
	ws := r.workState()
	ws.mu.Lock()
	td := ws.pocketToday
	ws.mu.Unlock()
	if td != "" {
		return td
	}
	return time.Now().Format("2006-01-02")
}

// --- General Helpers ---

func (r *Runtime) loadCachedWorkItems(ctx context.Context, snap state.Snapshot) []api.WorkItem {
	if cs := r.store.Cache(); cs != nil && strings.TrimSpace(snap.TenantID) != "" {
		if cached, err := cs.ListWorkItems(ctx, snap.TenantID); err == nil && len(cached) > 0 {
			return cached
		}
	}
	return snap.WorkItems
}

func (r *Runtime) loadCachedRoutines(ctx context.Context, snap state.Snapshot) []api.Routine {
	if cs := r.store.Cache(); cs != nil {
		if cached, err := cs.ListRoutines(ctx); err == nil && len(cached) > 0 {
			return cached
		}
	}
	return snap.Routines
}

func (r *Runtime) resolveWorkItemVersion(workItemID string, provided int64) int64 {
	if provided > 0 {
		return provided
	}
	for _, wi := range r.store.Snapshot().WorkItems {
		if wi.ID == workItemID && wi.Version > 0 {
			return wi.Version
		}
	}
	return 1
}

func (r *Runtime) resolveRoutineRevision(routineID string, provided int64) int64 {
	if provided > 0 {
		return provided
	}
	for _, rt := range r.store.Snapshot().Routines {
		if rt.ID == routineID && rt.Revision > 0 {
			return rt.Revision
		}
	}
	return 1
}

func filterWorkItemsLocally(items []api.WorkItem, opts api.WorkItemListOptions, includeArchived bool, meActorID string) []api.WorkItem {
	out := make([]api.WorkItem, 0, len(items))
	for _, wi := range items {
		isArchived := wi.ArchivedAt != nil
		if opts.Archived != nil {
			if *opts.Archived != isArchived {
				continue
			}
		} else if !includeArchived && isArchived {
			continue
		}
		if opts.Kind != "" && !strings.EqualFold(wi.Kind, opts.Kind) {
			continue
		}
		if opts.State != "" && !strings.EqualFold(wi.State, opts.State) {
			continue
		}
		if opts.Priority != "" && !strings.EqualFold(wi.Priority, opts.Priority) {
			continue
		}
		if opts.AssigneeActorID != "" {
			matched := false
			for _, a := range wi.Assignees {
				if a.Actor.ID == opts.AssigneeActorID {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		if opts.Scope == "personal" && meActorID != "" {
			mine := wi.CreatedBy.ID == meActorID
			for _, a := range wi.Assignees {
				if a.Actor.ID == meActorID {
					mine = true
					break
				}
			}
			if !mine {
				continue
			}
		}
		out = append(out, wi)
	}
	return out
}

func filterRoutinesByRoom(items []api.Routine, roomID string) []api.Routine {
	if roomID == "" {
		return items
	}
	out := make([]api.Routine, 0, len(items))
	for _, rt := range items {
		if rt.RoomID == roomID {
			out = append(out, rt)
		}
	}
	return out
}

func mergeWorkItemsByID(primary, secondary []api.WorkItem) []api.WorkItem {
	seen := make(map[string]struct{}, len(primary)+len(secondary))
	out := make([]api.WorkItem, 0, len(primary)+len(secondary))
	for _, wi := range primary {
		if _, ok := seen[wi.ID]; ok {
			continue
		}
		seen[wi.ID] = struct{}{}
		out = append(out, wi)
	}
	for _, wi := range secondary {
		if _, ok := seen[wi.ID]; ok {
			continue
		}
		seen[wi.ID] = struct{}{}
		out = append(out, wi)
	}
	return out
}

func buildWorkAvatars(
	snap state.Snapshot,
	items []api.WorkItem,
	comments []api.WorkItemComment,
	timeline []api.WorkItemTimelineEntry,
) map[string]ResolvedAvatar {
	actors := append([]api.Actor(nil), snap.Actors...)
	addRef := func(ref api.ActorRef) {
		if ref.ID == "" {
			return
		}
		actors = append(actors, api.Actor{
			ID:          ref.ID,
			TenantID:    ref.TenantID,
			Kind:        ref.Kind,
			DisplayName: ref.DisplayName,
		})
	}
	for _, wi := range items {
		addRef(wi.CreatedBy)
		addRef(wi.UpdatedBy)
		for _, a := range wi.Assignees {
			addRef(a.Actor)
		}
	}
	for _, cm := range comments {
		addRef(cm.Author)
	}
	for _, entry := range timeline {
		if entry.Activity != nil {
			addRef(entry.Activity.Actor)
		}
		if entry.Comment != nil {
			addRef(entry.Comment.Author)
		}
	}
	return BuildActorAvatarMap(snap.Agents, actors, nil, nil)
}

func currentIdentityActorID(snap state.Snapshot) string {
	if snap.Identity == nil {
		return ""
	}
	for _, a := range snap.Identity.Actors {
		if snap.TenantID != "" && a.TenantID == snap.TenantID {
			return a.ID
		}
	}
	if len(snap.Identity.Actors) > 0 {
		return snap.Identity.Actors[0].ID
	}
	return ""
}

func findActorRef(actors []api.Actor, actorID, tenantID string) api.ActorRef {
	for _, a := range actors {
		if a.ID == actorID {
			return api.ActorRef{
				ID:          a.ID,
				TenantID:    a.TenantID,
				Kind:        a.Kind,
				DisplayName: a.DisplayName,
			}
		}
	}
	return api.ActorRef{
		ID:          actorID,
		TenantID:    tenantID,
		Kind:        "agent",
		DisplayName: actorID,
	}
}

func normalizeWorkKind(kind string) string {
	if strings.EqualFold(strings.TrimSpace(kind), "task") {
		return "task"
	}
	return "issue"
}

func normalizeWorkPriority(prio *string) string {
	if prio == nil {
		return "medium"
	}
	switch strings.ToLower(strings.TrimSpace(*prio)) {
	case "low", "medium", "high", "urgent":
		return strings.ToLower(strings.TrimSpace(*prio))
	default:
		return "medium"
	}
}

func normalizeRoutineCadence(cad api.RoutineCadence) api.RoutineCadence {
	cad.Kind = strings.TrimSpace(cad.Kind)
	if cad.Kind == "" {
		cad.Kind = "daily"
	}
	cad.Timezone = strings.TrimSpace(cad.Timezone)
	if cad.Timezone == "" {
		cad.Timezone = "UTC"
	}
	return cad
}

func cleanUniqueIDs(ids []string) []string {
	var out []string
	for _, id := range ids {
		clean := strings.TrimSpace(id)
		if clean == "" || slices.Contains(out, clean) {
			continue
		}
		out = append(out, clean)
	}
	sort.Strings(out)
	return out
}

func findTodayPocketMeta(items []api.PocketNoteRecord, today string) (string, *string) {
	for _, it := range items {
		if it.Date == today || (today == "" && it.Date != "") {
			if it.Text == "" {
				empty := ""
				return "", &empty
			}
			if !it.UpdatedAt.IsZero() {
				ts := it.UpdatedAt.UTC().Format(time.RFC3339Nano)
				return it.Text, &ts
			}
			return it.Text, nil
		}
	}
	empty := ""
	return "", &empty
}

func appendPocketLine(existing, addition string) string {
	add := strings.TrimSpace(addition)
	if add == "" {
		return existing
	}
	cur := strings.TrimRight(existing, "\r\n")
	if strings.TrimSpace(cur) == "" {
		return add
	}
	return cur + "\n" + add
}

func isPocketNoteConflictErr(err error) bool {
	var apiErr *api.APIError
	return errors.As(err, &apiErr) && (apiErr.IsCode("POCKET_NOTE_CONFLICT") || apiErr.StatusCode == http.StatusConflict)
}

func cloneWorkStringPtr(p *string) *string {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func newWorkOutboxKey() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("pn_%d", time.Now().UnixNano())
	}
	return "pn_" + hex.EncodeToString(b[:])
}

func newWorkDemoData(d *demoState) *workDemoData {
	now := time.Now().UTC().Truncate(time.Minute)
	human := api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"}
	scout := api.ActorRef{ID: "act_scout", TenantID: demoTenantID, Kind: "agent", DisplayName: "Scout"}
	ops := api.ActorRef{ID: "act_ops", TenantID: demoTenantID, Kind: "agent", DisplayName: "Release Ops"}
	design := api.ActorRef{ID: "act_axolotl", TenantID: demoTenantID, Kind: "agent", DisplayName: "Design Critic"}
	if d != nil {
		for _, a := range d.actors() {
			switch a.ID {
			case "act_scout":
				scout = api.ActorRef{ID: a.ID, TenantID: a.TenantID, Kind: a.Kind, DisplayName: a.DisplayName}
			case "act_ops":
				ops = api.ActorRef{ID: a.ID, TenantID: a.TenantID, Kind: a.Kind, DisplayName: a.DisplayName}
			case "act_axolotl":
				design = api.ActorRef{ID: a.ID, TenantID: a.TenantID, Kind: a.Kind, DisplayName: a.DisplayName}
			}
		}
	}

	roomAcme := "room_acme"
	roomRelease := "room_release"
	roomDesign := "room_design"
	resDone := "completed"
	waitReason := "Awaiting Android signing keystore approval in Release Ops"
	wakeSource := "decision_card"
	archTime := now.Add(-36 * time.Hour)

	items := []api.WorkItem{
		{
			ID:           "wi_demo_1",
			TenantID:     demoTenantID,
			Number:       101,
			Kind:         "task",
			Title:        "Verify 16 KB ELF alignment for arm64-v8a APK",
			Description:  "Run `check-hybrid-v2.sh --verify-apk` on the signed release candidate and attach the PT_LOAD report.\n\n- Confirm `liblingercore.so` DT_SONAME\n- Confirm uncompressed ZIP_STORED packaging",
			State:        "in_progress",
			Priority:     "high",
			Version:      3,
			OriginRoomID: &roomRelease,
			WorkRoomID:   &roomRelease,
			Assignees: []api.WorkItemAssignment{
				{Actor: ops, AssignedBy: &scout, AssignedAt: now.Add(-2 * time.Hour)},
				{Actor: human, AssignedBy: &human, AssignedAt: now.Add(-1 * time.Hour)},
			},
			CreatedBy:     scout,
			UpdatedBy:     ops,
			TaskExecution: &api.WorkItemTaskExecutionSummary{TaskID: "wi_demo_1", Status: "running"},
			CreatedAt:     now.Add(-4 * time.Hour),
			UpdatedAt:     now.Add(-18 * time.Minute),
		},
		{
			ID:           "wi_demo_2",
			TenantID:     demoTenantID,
			Number:       102,
			Kind:         "issue",
			Title:        "Audit light and dark warm-paper contrast on Work sheets",
			Description:  "Verify 0.5dp inset hairlines and AA ink contrast across Issues, Routines, and Pocket Notes.",
			State:        "open",
			Priority:     "medium",
			Version:      1,
			OriginRoomID: &roomDesign,
			Assignees: []api.WorkItemAssignment{
				{Actor: design, AssignedBy: &human, AssignedAt: now.Add(-3 * time.Hour)},
			},
			CreatedBy: human,
			UpdatedBy: human,
			CreatedAt: now.Add(-5 * time.Hour),
			UpdatedAt: now.Add(-45 * time.Minute),
		},
		{
			ID:           "wi_demo_3",
			TenantID:     demoTenantID,
			Number:       103,
			Kind:         "task",
			Title:        "Cut Android RC2 tag after keystore confirmation",
			Description:  "Tag and publish the internal dogfood build once the keystore prompt clears.",
			State:        "waiting",
			Priority:     "urgent",
			WaitReason:   &waitReason,
			WakeSource:   &wakeSource,
			Version:      2,
			OriginRoomID: &roomAcme,
			WorkRoomID:   &roomAcme,
			Assignees: []api.WorkItemAssignment{
				{Actor: scout, AssignedBy: &human, AssignedAt: now.Add(-90 * time.Minute)},
			},
			CreatedBy:     human,
			UpdatedBy:     scout,
			TaskExecution: &api.WorkItemTaskExecutionSummary{TaskID: "wi_demo_3", Status: api.TenantRunningTaskStatusWaitingForApproval},
			CreatedAt:     now.Add(-6 * time.Hour),
			UpdatedAt:     now.Add(-12 * time.Minute),
		},
		{
			ID:           "wi_demo_4",
			TenantID:     demoTenantID,
			Number:       99,
			Kind:         "issue",
			Title:        "Preserve ActivityResultRegistryOwner in LocalizedContextProvider",
			Description:  "Wrap host Activity instead of bare configuration context so WebView and pickers stay functional after locale switching.",
			State:        "resolved",
			Priority:     "high",
			Resolution:   &resDone,
			Version:      4,
			OriginRoomID: &roomAcme,
			Assignees: []api.WorkItemAssignment{
				{Actor: human, AssignedBy: &human, AssignedAt: now.Add(-20 * time.Hour)},
			},
			CreatedBy: human,
			UpdatedBy: human,
			CreatedAt: now.Add(-24 * time.Hour),
			UpdatedAt: now.Add(-3 * time.Hour),
		},
		{
			ID:          "wi_demo_5",
			TenantID:    demoTenantID,
			Number:      88,
			Kind:        "issue",
			Title:       "Retire legacy MyGo swipe prototype notes",
			Description: "Archived after native Compose SwipeToDismissBox shipped in Wave 1.",
			State:       "resolved",
			Priority:    "low",
			Resolution:  &resDone,
			Version:     2,
			ArchivedAt:  &archTime,
			CreatedBy:   human,
			UpdatedBy:   human,
			CreatedAt:   now.Add(-72 * time.Hour),
			UpdatedAt:   archTime,
		},
	}

	c1 := api.WorkItemComment{
		ID:         "wic_demo_1",
		TenantID:   demoTenantID,
		WorkItemID: "wi_demo_1",
		Author:     ops,
		Body:       "Verified `liblingercore.so` (8.3 MB stripped) and `liblingercore_jni.so` both align to 16384 bytes.",
		Version:    1,
		CreatedAt:  now.Add(-25 * time.Minute),
		UpdatedAt:  now.Add(-25 * time.Minute),
	}
	fromOpen := "open"
	toProg := "in_progress"
	comments := map[string][]api.WorkItemComment{
		"wi_demo_1": {c1},
	}
	timeline := map[string][]api.WorkItemTimelineEntry{
		"wi_demo_1": {
			{
				Type: "activity",
				Activity: &api.WorkItemActivity{
					ID:         "wia_demo_1",
					WorkItemID: "wi_demo_1",
					Kind:       "state_transition",
					Actor:      ops,
					FromState:  &fromOpen,
					ToState:    &toProg,
					OccurredAt: now.Add(-40 * time.Minute),
				},
			},
			{Type: "comment", Comment: &c1},
		},
	}
	taskExecs := map[string]api.TaskExecutionProjection{
		"wi_demo_1": {
			TaskID:                 "wi_demo_1",
			Status:                 "running",
			DesiredControl:         "none",
			Generation:             2,
			ExecutionRevision:      5,
			ControlRevision:        1,
			ControlSettledRevision: 1,
			ExecutionUpdatedAt:     now.Add(-10 * time.Minute),
		},
		"wi_demo_3": {
			TaskID:                 "wi_demo_3",
			Status:                 api.TenantRunningTaskStatusWaitingForApproval,
			DesiredControl:         "none",
			Generation:             1,
			ExecutionRevision:      2,
			ControlRevision:        1,
			ControlSettledRevision: 1,
			ExecutionUpdatedAt:     now.Add(-12 * time.Minute),
		},
	}
	taskConvs := map[string]api.TaskConversation{
		"wi_demo_1": {
			Inputs: []api.TaskConversationInput{
				{
					ID:        "tin_demo_1",
					Body:      "Inspect the arm64-v8a APK ELF headers and confirm ZIP_STORED alignment.",
					Source:    "room_message",
					Author:    human,
					CreatedAt: now.Add(-35 * time.Minute),
				},
			},
			Cards: []api.TaskConversationCard{},
		},
	}
	taskRuns := map[string]api.TaskRuntimePresentationRunPage{
		"wi_demo_1": {
			WorkRoomID: &roomRelease,
			ActiveItems: []api.RoomRunStatus{
				{
					RunID:     "run_demo_1",
					RoomID:    roomRelease,
					Agent:     api.RoomRunStatusAgentRef{ID: ops.ID, DisplayName: ops.DisplayName},
					Status:    "active",
					CreatedAt: now.Add(-20 * time.Minute),
				},
			},
			HistoryItems: []api.RoomRunStatus{},
		},
	}

	h9, m0 := 9, 0
	h17, m30 := 17, 30
	iv6 := 6
	dailyCad, _ := json.Marshal(api.RoutineCadence{Kind: "daily", Timezone: "Asia/Shanghai", Hour: &h9, Minute: &m0})
	weeklyCad, _ := json.Marshal(api.RoutineCadence{Kind: "weekly", Timezone: "UTC", Hour: &h17, Minute: &m30, Weekdays: []string{"monday", "friday"}})
	intervalCad, _ := json.Marshal(api.RoutineCadence{Kind: "every_n_hours", Timezone: "UTC", IntervalHours: &iv6})

	routines := []api.Routine{
		{
			ID:               "rt_demo_1",
			RoomID:           "room_acme",
			Name:             "Morning release standup digest",
			Instruction:      "Summarize overnight CI status, open blockers, and pending approval cards.",
			Enabled:          true,
			Revision:         2,
			Cadence:          dailyCad,
			NextRunAt:        timePtr(now.Add(6 * time.Hour)),
			CreatedByActorID: human.ID,
			CreatedAt:        now.Add(-72 * time.Hour),
			UpdatedAt:        now.Add(-2 * time.Hour),
		},
		{
			ID:               "rt_demo_2",
			RoomID:           "room_release",
			Name:             "Weekly APK size & ABI regression check",
			Instruction:      "Compare stripped liblingercore.so size and verify 16 KB page alignment.",
			Enabled:          true,
			Revision:         1,
			Cadence:          weeklyCad,
			NextRunAt:        timePtr(now.Add(24 * time.Hour)),
			CreatedByActorID: human.ID,
			CreatedAt:        now.Add(-48 * time.Hour),
			UpdatedAt:        now.Add(-5 * time.Hour),
		},
		{
			ID:               "rt_demo_3",
			RoomID:           "room_notes",
			Name:             "Index local SQLite memory snapshots",
			Instruction:      "Refresh FTS5 index and surface stale pocket notes.",
			Enabled:          false,
			Revision:         3,
			Cadence:          intervalCad,
			CreatedByActorID: human.ID,
			CreatedAt:        now.Add(-96 * time.Hour),
			UpdatedAt:        now.Add(-14 * time.Hour),
		},
	}

	today := now.Format("2006-01-02")
	yesterday := now.AddDate(0, 0, -1).Format("2006-01-02")
	twoDaysAgo := now.AddDate(0, 0, -2).Format("2006-01-02")
	pocketNotes := []api.PocketNoteRecord{
		{
			Date:      today,
			Text:      "Um remember to review the Android work tab filters #mobile and follow up with Release Ops on the arm64 APK build.",
			UpdatedAt: now.Add(-15 * time.Minute),
		},
		{
			Date:      yesterday,
			Text:      "Checked LocalizedContextProvider fix. Need to verify dark mode contrast on bottom sheets.",
			UpdatedAt: now.Add(-24 * time.Hour),
		},
		{
			Date:      twoDaysAgo,
			Text:      "Notes from Town Paper review: keep hairlines at 0.5dp and avoid card-soup on primary lists.",
			UpdatedAt: now.Add(-48 * time.Hour),
		},
	}

	return &workDemoData{
		seq:         10,
		items:       items,
		comments:    comments,
		timeline:    timeline,
		taskExecs:   taskExecs,
		taskConvs:   taskConvs,
		taskRuns:    taskRuns,
		routines:    routines,
		pocketToday: today,
		pocketNotes: pocketNotes,
	}
}
