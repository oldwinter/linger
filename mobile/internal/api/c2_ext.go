package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"strconv"
	"strings"
	"time"
)

func newIdempotencyKey() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("mob_%d", time.Now().UnixNano())
	}
	return "mob_" + hex.EncodeToString(b[:])
}

func resolveIdempotencyHeaders(key string) map[string]string {
	k := strings.TrimSpace(key)
	if k == "" {
		k = newIdempotencyKey()
	}
	return map[string]string{"Idempotency-Key": k}
}

// --- Work Items, Comments, Timeline & Task Projections ---

// WorkItemListOptions filters GET /v0/tenants/:tenantId/work-items.
type WorkItemListOptions struct {
	Scope           string // "personal" | "tenant"
	Kind            string // "issue" | "task"
	State           string // "open" | "in_progress" | "resolved"
	Priority        string
	Archived        *bool
	AssigneeActorID string
	Limit           int
	Cursor          string
}

// WorkItemCreateInput creates a Work Item via POST /v0/tenants/:tenantId/work-items.
type WorkItemCreateInput struct {
	Kind             string   `json:"kind"`
	Title            string   `json:"title"`
	Description      *string  `json:"description,omitempty"`
	Priority         *string  `json:"priority,omitempty"`
	AssigneeActorIDs []string `json:"assignee_actor_ids,omitempty"`
	OriginRoomID     *string  `json:"origin_room_id,omitempty"`
}

// WorkItemUpdateInput patches a Work Item via PATCH /v0/work-items/:workItemId.
type WorkItemUpdateInput struct {
	ExpectedVersion int64   `json:"expected_version"`
	Title           *string `json:"title,omitempty"`
	Description     *string `json:"description,omitempty"`
	Priority        *string `json:"priority,omitempty"`
}

// WorkItemCommentSegment is one structured segment in a Work Item comment.
type WorkItemCommentSegment struct {
	Type    string `json:"type"`
	Content string `json:"content"`
	ActorID string `json:"actor_id,omitempty"`
}

// WorkItemActivity represents one audit event in a Work Item's timeline.
type WorkItemActivity struct {
	ID            string         `json:"id"`
	WorkItemID    string         `json:"work_item_id"`
	Kind          string         `json:"kind"`
	Actor         ActorRef       `json:"actor"`
	FromState     *string        `json:"from_state,omitempty"`
	ToState       *string        `json:"to_state,omitempty"`
	TargetActorID *string        `json:"target_actor_id,omitempty"`
	CommentID     *string        `json:"comment_id,omitempty"`
	RoomID        *string        `json:"room_id,omitempty"`
	Details       map[string]any `json:"details,omitempty"`
	OccurredAt    time.Time      `json:"occurred_at"`
}

// WorkItemTimelineEntry represents either a comment or an activity entry.
type WorkItemTimelineEntry struct {
	Type     string            `json:"type"` // "comment" | "activity"
	Comment  *WorkItemComment  `json:"comment,omitempty"`
	Activity *WorkItemActivity `json:"activity,omitempty"`
}

// WorkItemTimelinePage wraps GET /v0/work-items/:workItemId/timeline.
type WorkItemTimelinePage struct {
	Items []WorkItemTimelineEntry `json:"items"`
	Page  PageMeta                `json:"page"`
}

// TaskConversationInput records one prompt/input delivered to a Task's Agent.
type TaskConversationInput struct {
	ID        string    `json:"id"`
	Body      string    `json:"body"`
	Source    string    `json:"source"`
	Author    ActorRef  `json:"author"`
	CreatedAt time.Time `json:"created_at"`
}

// TaskConversationCard records one AlterEgo decision card created for a Task.
type TaskConversationCard struct {
	DecisionID string    `json:"decision_id"`
	RoomID     string    `json:"room_id"`
	MessageID  string    `json:"message_id"`
	CreatedAt  time.Time `json:"created_at"`
}

// TaskConversation wraps GET /v0/tasks/:taskId/conversation.
type TaskConversation struct {
	Inputs []TaskConversationInput `json:"inputs"`
	Cards  []TaskConversationCard  `json:"cards"`
}

// TaskRuntimePresentationRunPage wraps GET /v0/tasks/:taskId/runtime-presentation-runs.
type TaskRuntimePresentationRunPage struct {
	WorkRoomID   *string         `json:"work_room_id,omitempty"`
	ActiveItems  []RoomRunStatus `json:"active_items"`
	HistoryItems []RoomRunStatus `json:"history_items"`
	NextCursor   *string         `json:"next_cursor,omitempty"`
}

// ListWorkItemsFiltered fetches filtered Work Items from GET /v0/tenants/:tenantId/work-items.
func (c *Client) ListWorkItemsFiltered(ctx context.Context, tenantID string, opts WorkItemListOptions) (WorkItemPage, error) {
	q := url.Values{}
	if opts.Scope != "" {
		q.Set("scope", opts.Scope)
	}
	if opts.Kind != "" {
		q.Set("kind", opts.Kind)
	}
	if opts.State != "" {
		q.Set("state", opts.State)
	}
	if opts.Priority != "" {
		q.Set("priority", opts.Priority)
	}
	if opts.Archived != nil {
		q.Set("archived", strconv.FormatBool(*opts.Archived))
	}
	if opts.AssigneeActorID != "" {
		q.Set("assignee_actor_id", opts.AssigneeActorID)
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if opts.Cursor != "" {
		q.Set("cursor", opts.Cursor)
	}
	var out WorkItemPage
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/work-items%s", url.PathEscape(tenantID), BuildQuery(q)), nil, &out)
	return out, err
}

// CreateWorkItemIdempotent creates a Work Item with an Idempotency-Key header.
func (c *Client) CreateWorkItemIdempotent(ctx context.Context, tenantID string, in WorkItemCreateInput, idempotencyKey string) (WorkItem, error) {
	var out WorkItem
	err := c.DoJSONWithHeaders(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/work-items", url.PathEscape(tenantID)), in, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// UpdateWorkItemIdempotent patches a Work Item with an Idempotency-Key header.
func (c *Client) UpdateWorkItemIdempotent(ctx context.Context, workItemID string, in WorkItemUpdateInput, idempotencyKey string) (WorkItem, error) {
	var out WorkItem
	err := c.DoJSONWithHeaders(ctx, http.MethodPatch, fmt.Sprintf("/v0/work-items/%s", url.PathEscape(workItemID)), in, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// TransitionWorkItemIdempotent transitions a Work Item's state with an Idempotency-Key header.
func (c *Client) TransitionWorkItemIdempotent(ctx context.Context, workItemID, state string, resolution *string, expectedVersion int64, idempotencyKey string) (WorkItem, error) {
	body := map[string]any{
		"state":            state,
		"expected_version": expectedVersion,
	}
	if resolution != nil && *resolution != "" {
		body["resolution"] = *resolution
	}
	var out WorkItem
	err := c.DoJSONWithHeaders(ctx, http.MethodPost, fmt.Sprintf("/v0/work-items/%s/transitions", url.PathEscape(workItemID)), body, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// ArchiveWorkItemIdempotent archives a Work Item with an Idempotency-Key header.
func (c *Client) ArchiveWorkItemIdempotent(ctx context.Context, workItemID string, expectedVersion int64, idempotencyKey string) (WorkItem, error) {
	var out WorkItem
	err := c.DoJSONWithHeaders(ctx, http.MethodPost, fmt.Sprintf("/v0/work-items/%s/archive", url.PathEscape(workItemID)), map[string]int64{
		"expected_version": expectedVersion,
	}, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// UnarchiveWorkItemIdempotent unarchives a Work Item with an Idempotency-Key header.
func (c *Client) UnarchiveWorkItemIdempotent(ctx context.Context, workItemID string, expectedVersion int64, idempotencyKey string) (WorkItem, error) {
	var out WorkItem
	err := c.DoJSONWithHeaders(ctx, http.MethodPost, fmt.Sprintf("/v0/work-items/%s/unarchive", url.PathEscape(workItemID)), map[string]int64{
		"expected_version": expectedVersion,
	}, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// PutWorkItemAssignment assigns actorID to workItemID via PUT /v0/work-items/:workItemId/assignments/:actorId.
func (c *Client) PutWorkItemAssignment(ctx context.Context, workItemID, actorID, idempotencyKey string) (WorkItemAssignment, error) {
	var out WorkItemAssignment
	err := c.DoJSONWithHeaders(ctx, http.MethodPut, fmt.Sprintf("/v0/work-items/%s/assignments/%s", url.PathEscape(workItemID), url.PathEscape(actorID)), struct{}{}, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// DeleteWorkItemAssignment removes actorID from workItemID via DELETE /v0/work-items/:workItemId/assignments/:actorId.
func (c *Client) DeleteWorkItemAssignment(ctx context.Context, workItemID, actorID, idempotencyKey string) error {
	return c.DoJSONWithHeaders(ctx, http.MethodDelete, fmt.Sprintf("/v0/work-items/%s/assignments/%s", url.PathEscape(workItemID), url.PathEscape(actorID)), nil, resolveIdempotencyHeaders(idempotencyKey), nil)
}

// CreateWorkItemCommentIdempotent creates a Work Item comment with segments and Idempotency-Key.
func (c *Client) CreateWorkItemCommentIdempotent(ctx context.Context, workItemID, body, idempotencyKey string) (WorkItemComment, error) {
	req := map[string]any{
		"body": body,
		"segments": []WorkItemCommentSegment{
			{Type: "text", Content: body},
		},
	}
	var out WorkItemComment
	err := c.DoJSONWithHeaders(ctx, http.MethodPost, fmt.Sprintf("/v0/work-items/%s/comments", url.PathEscape(workItemID)), req, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// UpdateWorkItemComment edits a Work Item comment via PATCH /v0/work-items/:workItemId/comments/:commentId.
func (c *Client) UpdateWorkItemComment(ctx context.Context, workItemID, commentID, body string, expectedVersion int64, idempotencyKey string) (WorkItemComment, error) {
	req := map[string]any{
		"body":             body,
		"expected_version": expectedVersion,
		"segments": []WorkItemCommentSegment{
			{Type: "text", Content: body},
		},
	}
	var out WorkItemComment
	err := c.DoJSONWithHeaders(ctx, http.MethodPatch, fmt.Sprintf("/v0/work-items/%s/comments/%s", url.PathEscape(workItemID), url.PathEscape(commentID)), req, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// DeleteWorkItemComment deletes a Work Item comment via DELETE /v0/work-items/:workItemId/comments/:commentId.
func (c *Client) DeleteWorkItemComment(ctx context.Context, workItemID, commentID string, expectedVersion int64, idempotencyKey string) (WorkItemComment, error) {
	var out WorkItemComment
	err := c.DoJSONWithHeaders(ctx, http.MethodDelete, fmt.Sprintf("/v0/work-items/%s/comments/%s", url.PathEscape(workItemID), url.PathEscape(commentID)), map[string]int64{
		"expected_version": expectedVersion,
	}, resolveIdempotencyHeaders(idempotencyKey), &out)
	return out, err
}

// ListWorkItemTimelineTyped fetches typed Work Item timeline entries.
func (c *Client) ListWorkItemTimelineTyped(ctx context.Context, workItemID string) (WorkItemTimelinePage, error) {
	var out WorkItemTimelinePage
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/work-items/%s/timeline", url.PathEscape(workItemID)), nil, &out)
	return out, err
}

// GetTaskConversationTyped fetches GET /v0/tasks/:taskId/conversation.
func (c *Client) GetTaskConversationTyped(ctx context.Context, taskID string) (TaskConversation, error) {
	var out TaskConversation
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tasks/%s/conversation", url.PathEscape(taskID)), nil, &out)
	return out, err
}

// ListTaskRuntimePresentationRuns fetches GET /v0/tasks/:taskId/runtime-presentation-runs.
func (c *Client) ListTaskRuntimePresentationRuns(ctx context.Context, taskID string, limit int, cursor string) (TaskRuntimePresentationRunPage, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	var out TaskRuntimePresentationRunPage
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tasks/%s/runtime-presentation-runs%s", url.PathEscape(taskID), BuildQuery(q)), nil, &out)
	return out, err
}

// --- Routines ---

// OptionalString models a tri-state JSON string field on PATCH requests:
// Set=false omits the field; Set=true with Value=nil emits JSON null (clear);
// Set=true with Value!=nil emits the string value.
type OptionalString struct {
	Set   bool
	Value *string
}

// OptionalStringValue constructs a present non-null OptionalString.
func OptionalStringValue(v string) OptionalString {
	return OptionalString{Set: true, Value: &v}
}

// OptionalStringNull constructs a present null OptionalString (clears field on PATCH).
func OptionalStringNull() OptionalString {
	return OptionalString{Set: true, Value: nil}
}

func (o *OptionalString) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		o.Value = nil
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Value = &s
	return nil
}

// OptionalInt models a tri-state JSON integer field on PATCH requests.
type OptionalInt struct {
	Set   bool
	Value *int
}

// OptionalIntValue constructs a present non-null OptionalInt.
func OptionalIntValue(v int) OptionalInt {
	return OptionalInt{Set: true, Value: &v}
}

// OptionalIntNull constructs a present null OptionalInt (clears field on PATCH).
func OptionalIntNull() OptionalInt {
	return OptionalInt{Set: true, Value: nil}
}

func (o *OptionalInt) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		o.Value = nil
		return nil
	}
	var n int
	if err := json.Unmarshal(trimmed, &n); err != nil {
		return err
	}
	o.Value = &n
	return nil
}

// RoutineCadence describes a scheduled, RRULE, event-wait, or event-listener Automation trigger rule.
type RoutineCadence struct {
	Kind            string            `json:"kind"` // "daily" | "weekly" | "every_n_hours" | "every_n_minutes" | "once" | "cron" | "rrule" | "once_wait" | "event_listener"
	Timezone        string            `json:"timezone"`
	Hour            *int              `json:"hour,omitempty"`
	Minute          *int              `json:"minute,omitempty"`
	Weekdays        []string          `json:"weekdays,omitempty"`
	RunAt           *time.Time        `json:"run_at,omitempty"`
	IntervalHours   *int              `json:"interval_hours,omitempty"`
	IntervalMinutes *int              `json:"interval_minutes,omitempty"`
	CronExpression  *string           `json:"cron_expression,omitempty"`
	RRule           *string           `json:"rrule,omitempty"`
	WaitEventSource *string           `json:"wait_event_source,omitempty"`
	WaitEventKey    *string           `json:"wait_event_key,omitempty"`
	WaitEventKinds  []string          `json:"wait_event_kinds,omitempty"`
	EventRules      []json.RawMessage `json:"event_rules,omitempty"`
}

// RoutineCreateInput creates a Routine via POST /v0/rooms/:roomId/routines.
type RoutineCreateInput struct {
	Name                    string         `json:"name"`
	Instruction             string         `json:"instruction"`
	Cadence                 RoutineCadence `json:"cadence"`
	Enabled                 *bool          `json:"enabled,omitempty"`
	MentionActorID          *string        `json:"mention_actor_id,omitempty"`
	ModelOverride           *string        `json:"model_override,omitempty"`
	ReasoningEffortOverride *string        `json:"reasoning_effort_override,omitempty"`
	WorkItemID              *string        `json:"work_item_id,omitempty"`
	MissedRunGraceMinutes   *int           `json:"missed_run_grace_minutes,omitempty"`
	RunsInMode              *string        `json:"runs_in_mode,omitempty"`
	ResultsToMode           *string        `json:"results_to_mode,omitempty"`
	ResultsToTarget         *string        `json:"results_to_target,omitempty"`
	PrecheckCommand         *string        `json:"precheck_command,omitempty"`
	QuietWhenUnchanged      *bool          `json:"quiet_when_unchanged,omitempty"`
	FailLoudOnMissingSource *bool          `json:"fail_loud_on_missing_source,omitempty"`
}

// RoutineUpdateInput patches a Routine via PATCH /v0/routines/:routineId.
type RoutineUpdateInput struct {
	ExpectedRevision        int64
	Name                    *string
	Instruction             *string
	Cadence                 *RoutineCadence
	Enabled                 *bool
	MentionActorID          OptionalString
	ModelOverride           OptionalString
	ReasoningEffortOverride OptionalString
	WorkItemID              OptionalString
	MissedRunGraceMinutes   OptionalInt
	RunsInMode              *string
	ResultsToMode           *string
	ResultsToTarget         OptionalString
	PrecheckCommand         OptionalString
	QuietWhenUnchanged      *bool
	FailLoudOnMissingSource *bool
}

// MarshalJSON encodes RoutineUpdateInput preserving explicit null values for
// cleared nullable fields while omitting unset fields.
func (in RoutineUpdateInput) MarshalJSON() ([]byte, error) {
	m := map[string]any{
		"expected_revision": in.ExpectedRevision,
	}
	if in.Name != nil {
		m["name"] = *in.Name
	}
	if in.Instruction != nil {
		m["instruction"] = *in.Instruction
	}
	if in.Cadence != nil {
		m["cadence"] = *in.Cadence
	}
	if in.Enabled != nil {
		m["enabled"] = *in.Enabled
	}
	if in.MentionActorID.Set {
		m["mention_actor_id"] = in.MentionActorID.Value
	}
	if in.ModelOverride.Set {
		m["model_override"] = in.ModelOverride.Value
	}
	if in.ReasoningEffortOverride.Set {
		m["reasoning_effort_override"] = in.ReasoningEffortOverride.Value
	}
	if in.WorkItemID.Set {
		m["work_item_id"] = in.WorkItemID.Value
	}
	if in.MissedRunGraceMinutes.Set {
		m["missed_run_grace_minutes"] = in.MissedRunGraceMinutes.Value
	}
	if in.RunsInMode != nil {
		m["runs_in_mode"] = *in.RunsInMode
	}
	if in.ResultsToMode != nil {
		m["results_to_mode"] = *in.ResultsToMode
	}
	if in.ResultsToTarget.Set {
		m["results_to_target"] = in.ResultsToTarget.Value
	}
	if in.PrecheckCommand.Set {
		m["precheck_command"] = in.PrecheckCommand.Value
	}
	if in.QuietWhenUnchanged != nil {
		m["quiet_when_unchanged"] = *in.QuietWhenUnchanged
	}
	if in.FailLoudOnMissingSource != nil {
		m["fail_loud_on_missing_source"] = *in.FailLoudOnMissingSource
	}
	return json.Marshal(m)
}

// UnmarshalJSON decodes PATCH payloads into RoutineUpdateInput preserving
// tri-state nullable fields (omitted vs null vs value).
func (in *RoutineUpdateInput) UnmarshalJSON(data []byte) error {
	var raw struct {
		ExpectedRevision        int64           `json:"expected_revision"`
		Name                    *string         `json:"name"`
		Instruction             *string         `json:"instruction"`
		Cadence                 *RoutineCadence `json:"cadence"`
		Enabled                 *bool           `json:"enabled"`
		MentionActorID          OptionalString  `json:"mention_actor_id"`
		ModelOverride           OptionalString  `json:"model_override"`
		ReasoningEffortOverride OptionalString  `json:"reasoning_effort_override"`
		WorkItemID              OptionalString  `json:"work_item_id"`
		MissedRunGraceMinutes   OptionalInt     `json:"missed_run_grace_minutes"`
		RunsInMode              *string         `json:"runs_in_mode"`
		ResultsToMode           *string         `json:"results_to_mode"`
		ResultsToTarget         OptionalString  `json:"results_to_target"`
		PrecheckCommand         OptionalString  `json:"precheck_command"`
		QuietWhenUnchanged      *bool           `json:"quiet_when_unchanged"`
		FailLoudOnMissingSource *bool           `json:"fail_loud_on_missing_source"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	in.ExpectedRevision = raw.ExpectedRevision
	in.Name = raw.Name
	in.Instruction = raw.Instruction
	in.Cadence = raw.Cadence
	in.Enabled = raw.Enabled
	in.MentionActorID = raw.MentionActorID
	in.ModelOverride = raw.ModelOverride
	in.ReasoningEffortOverride = raw.ReasoningEffortOverride
	in.WorkItemID = raw.WorkItemID
	in.MissedRunGraceMinutes = raw.MissedRunGraceMinutes
	in.RunsInMode = raw.RunsInMode
	in.ResultsToMode = raw.ResultsToMode
	in.ResultsToTarget = raw.ResultsToTarget
	in.PrecheckCommand = raw.PrecheckCommand
	in.QuietWhenUnchanged = raw.QuietWhenUnchanged
	in.FailLoudOnMissingSource = raw.FailLoudOnMissingSource
	return nil
}

// TenantRoutineListOptions filters GET /v0/tenants/:tenantId/routines.
type TenantRoutineListOptions struct {
	RoomID  string
	Enabled *bool
	Limit   int
	Cursor  string
}

// ListTenantRoutines fetches accessible Routines across a Tenant via GET /v0/tenants/:tenantId/routines.
func (c *Client) ListTenantRoutines(ctx context.Context, tenantID string, opts TenantRoutineListOptions) (RoutinePage, error) {
	safeTenantID, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return RoutinePage{}, err
	}
	q := url.Values{}
	if strings.TrimSpace(opts.RoomID) != "" {
		q.Set("room_id", strings.TrimSpace(opts.RoomID))
	}
	if opts.Enabled != nil {
		q.Set("enabled", strconv.FormatBool(*opts.Enabled))
	}
	if opts.Limit > 0 {
		q.Set("limit", strconv.Itoa(opts.Limit))
	}
	if strings.TrimSpace(opts.Cursor) != "" {
		q.Set("cursor", strings.TrimSpace(opts.Cursor))
	}
	var out RoutinePage
	err = c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/routines%s", url.PathEscape(safeTenantID), BuildQuery(q)), nil, &out)
	return out, err
}

// CreateRoomRoutineTyped creates a Routine in roomID.
func (c *Client) CreateRoomRoutineTyped(ctx context.Context, roomID string, in RoutineCreateInput) (Routine, error) {
	safeRoomID, err := validatePathSegmentID("room_id", roomID)
	if err != nil {
		return Routine{}, err
	}
	var out Routine
	err = c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/rooms/%s/routines", url.PathEscape(safeRoomID)), in, &out)
	return out, err
}

// UpdateRoutineTyped updates a Routine via PATCH /v0/routines/:routineId.
func (c *Client) UpdateRoutineTyped(ctx context.Context, routineID string, in RoutineUpdateInput) (Routine, error) {
	safeRoutineID, err := validatePathSegmentID("routine_id", routineID)
	if err != nil {
		return Routine{}, err
	}
	var out Routine
	err = c.DoJSON(ctx, http.MethodPatch, fmt.Sprintf("/v0/routines/%s", url.PathEscape(safeRoutineID)), in, &out)
	return out, err
}

// RunRoutineNowTyped triggers a Routine via POST /v0/routines/:routineId/run and returns the updated Routine.
func (c *Client) RunRoutineNowTyped(ctx context.Context, routineID string) (Routine, error) {
	safeRoutineID, err := validatePathSegmentID("routine_id", routineID)
	if err != nil {
		return Routine{}, err
	}
	var out Routine
	err = c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/routines/%s/run", url.PathEscape(safeRoutineID)), struct{}{}, &out)
	return out, err
}

// ListRoutineRuns lists execution history runs for a Routine via GET /v0/routines/:routineId/runs.
func (c *Client) ListRoutineRuns(ctx context.Context, routineID string, limit int, cursor string) (RoutineRunPage, error) {
	safeRoutineID, err := validatePathSegmentID("routine_id", routineID)
	if err != nil {
		return RoutineRunPage{}, err
	}
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if strings.TrimSpace(cursor) != "" {
		q.Set("cursor", strings.TrimSpace(cursor))
	}
	var out RoutineRunPage
	err = c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/routines/%s/runs%s", url.PathEscape(safeRoutineID), BuildQuery(q)), nil, &out)
	return out, err
}

// CancelRoutineRun cancels an in-progress Routine run via POST /v0/routines/:routineId/runs/:runId/cancel.
// Returns the updated RoutineRun and exact HTTP status code (200 canceled immediately, 202 cancellation requested).
func (c *Client) CancelRoutineRun(ctx context.Context, routineID, runID string) (RoutineRun, int, error) {
	safeRoutineID, err := validatePathSegmentID("routine_id", routineID)
	if err != nil {
		return RoutineRun{}, 0, err
	}
	safeRunID, err := validatePathSegmentID("run_id", runID)
	if err != nil {
		return RoutineRun{}, 0, err
	}
	var out RoutineRun
	status, err := c.DoJSONWithStatus(ctx, http.MethodPost, fmt.Sprintf("/v0/routines/%s/runs/%s/cancel", url.PathEscape(safeRoutineID), url.PathEscape(safeRunID)), nil, nil, &out)
	return out, status, err
}

// DeleteRoutineWithRevision deletes a Routine with the required expected_revision query parameter.
func (c *Client) DeleteRoutineWithRevision(ctx context.Context, routineID string, expectedRevision int64) error {
	safeRoutineID, err := validatePathSegmentID("routine_id", routineID)
	if err != nil {
		return err
	}
	if expectedRevision < 1 {
		expectedRevision = 1
	}
	q := url.Values{}
	q.Set("expected_revision", strconv.FormatInt(expectedRevision, 10))
	return c.DoJSON(ctx, http.MethodDelete, fmt.Sprintf("/v0/routines/%s%s", url.PathEscape(safeRoutineID), BuildQuery(q)), nil, nil)
}

// ListTenantWebhooks fetches owned inbound webhook summaries via GET /v0/tenants/:tenantId/webhooks.
func (c *Client) ListTenantWebhooks(ctx context.Context, tenantID string, limit int) ([]WebhookEndpointSummary, error) {
	safeTenantID, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return nil, err
	}
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out WebhookEndpointList
	if err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/webhooks%s", url.PathEscape(safeTenantID), BuildQuery(q)), nil, &out); err != nil {
		return nil, err
	}
	if out.Items == nil {
		return []WebhookEndpointSummary{}, nil
	}
	return out.Items, nil
}

// --- Pocket Notes ---

// PocketNoteRecord represents one daily Pocket Note page, supporting both
// TeamHub's canonical ("date", "text") schema and Wave B's ("note_date", "body") fixture schema.
type PocketNoteRecord struct {
	Date      string    `json:"date"`
	Text      string    `json:"text"`
	UpdatedAt time.Time `json:"updated_at"`
}

// UnmarshalJSON accepts both TeamHub ("date"/"text") and legacy ("note_date"/"body") fields.
func (p *PocketNoteRecord) UnmarshalJSON(data []byte) error {
	var raw struct {
		Date      string    `json:"date"`
		NoteDate  string    `json:"note_date"`
		Text      string    `json:"text"`
		Body      string    `json:"body"`
		UpdatedAt time.Time `json:"updated_at"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	p.Date = raw.Date
	if p.Date == "" {
		p.Date = raw.NoteDate
	}
	p.Text = raw.Text
	if p.Text == "" {
		p.Text = raw.Body
	}
	p.UpdatedAt = raw.UpdatedAt
	return nil
}

// ToPocketNote converts a PocketNoteRecord into the Wave B cache.Store PocketNote representation.
func (p PocketNoteRecord) ToPocketNote() PocketNote {
	return PocketNote{
		NoteDate:  p.Date,
		Body:      p.Text,
		UpdatedAt: p.UpdatedAt,
	}
}

// PocketNoteRecordPage wraps GET /v0/tenants/:tenantId/me/pocket-notes.
type PocketNoteRecordPage struct {
	Today string             `json:"today"`
	Items []PocketNoteRecord `json:"items"`
	Page  PageMeta           `json:"page"`
}

// ListPocketNotesC2 lists daily Pocket Notes using TeamHub's canonical fields.
func (c *Client) ListPocketNotesC2(ctx context.Context, tenantID string, limit int, cursor string) (PocketNoteRecordPage, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	var out PocketNoteRecordPage
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/me/pocket-notes%s", url.PathEscape(tenantID), BuildQuery(q)), nil, &out)
	return out, err
}

// PutTodayPocketNoteWithExpected updates today's page. Send the last known
// server day as a query parameter so older servers with strict JSON decoding
// can still process the request. Verify the receipt even on those servers.
// expectedUpdatedAt is tri-state matching TeamHub's PocketNoteUpdateRequest contract:
//   - nil: unconditional write (omit expected_updated_at)
//   - ptr(""): require today's page to currently be empty
//   - ptr(RFC3339): require today's stored updated_at to match
func (c *Client) PutTodayPocketNoteWithExpected(ctx context.Context, tenantID, text, expectedDate string, expectedUpdatedAt *string) (PocketNoteRecord, error) {
	body := map[string]string{
		"text": text,
	}
	if expectedUpdatedAt != nil {
		body["expected_updated_at"] = strings.TrimSpace(*expectedUpdatedAt)
	}
	var out PocketNoteRecord
	path := fmt.Sprintf("/v0/tenants/%s/me/pocket-notes/today", url.PathEscape(tenantID))
	if expectedDate != "" {
		path += "?expected_date=" + url.QueryEscape(expectedDate)
	}
	err := c.DoJSON(ctx, http.MethodPut, path, body, &out)
	if err == nil && expectedDate != "" && out.Date != expectedDate {
		return PocketNoteRecord{}, errors.New("pocket note write returned a different calendar day")
	}
	return out, err
}

// PutTodayPocketNoteC2 updates today's Pocket Note via PUT /v0/tenants/:tenantId/me/pocket-notes/today.
func (c *Client) PutTodayPocketNoteC2(ctx context.Context, tenantID, text string) (PocketNoteRecord, error) {
	return c.PutTodayPocketNoteWithExpected(ctx, tenantID, text, "", nil)
}

// --- Library Documents, Trees, History, Comments, Link Share & Preview ---

// DocumentTreeNode represents either a folder or document placement in a tree.
type DocumentTreeNode struct {
	ID         string    `json:"id"`
	NodeKind   string    `json:"node_kind"` // "folder" | "document"
	ParentID   *string   `json:"parent_id,omitempty"`
	SortKey    string    `json:"sort_key"`
	Name       string    `json:"name,omitempty"`
	DocumentID string    `json:"document_id,omitempty"`
	Document   *Document `json:"document,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
	UpdatedAt  time.Time `json:"updated_at"`
}

// DocumentTree wraps GET /v0/tenants/:tenantId/me/document-tree and .../shared-document-tree.
type DocumentTree struct {
	Items []DocumentTreeNode `json:"items"`
}

// DocumentHistoryActor identifies the contributor on a history entry.
type DocumentHistoryActor struct {
	ActorID     string `json:"actor_id,omitempty"`
	ID          string `json:"id,omitempty"`
	DisplayName string `json:"display_name,omitempty"`
}

// DocumentHistoryEntry represents one revision checkpoint in GET /v0/documents/:documentId/history.
type DocumentHistoryEntry struct {
	ID           string               `json:"id"`
	DocumentID   string               `json:"document_id"`
	RevisionID   string               `json:"revision_id"`
	PersistedSeq int64                `json:"persisted_seq"`
	Trigger      string               `json:"trigger"`
	CreatedBy    DocumentHistoryActor `json:"created_by"`
	CreatedAt    time.Time            `json:"created_at"`
}

// DocumentHistoryPage wraps GET /v0/documents/:documentId/history.
type DocumentHistoryPage struct {
	Items []DocumentHistoryEntry `json:"items"`
	Page  PageMeta               `json:"page"`
}

// DocumentVersionRef matches TeamHub's UnifiedDocumentVersionRef on GET /v0/documents/:documentId.
type DocumentVersionRef struct {
	ID            string `json:"id"`
	VersionNumber int    `json:"version_number"`
	SHA256        string `json:"sha256,omitempty"`
}

// DocumentWithVersion extends Document with TeamHub's current_version and draft_capability fields.
type DocumentWithVersion struct {
	Document
	CurrentVersion  *DocumentVersionRef `json:"current_version,omitempty"`
	DraftCapability string              `json:"draft_capability,omitempty"`
}

// GetDocumentWithVersion fetches GET /v0/documents/:documentId including current_version metadata.
func (c *Client) GetDocumentWithVersion(ctx context.Context, docID string) (DocumentWithVersion, error) {
	var out DocumentWithVersion
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/documents/%s", url.PathEscape(docID)), nil, &out)
	return out, err
}

// DocumentPreviewSession is returned by POST /v0/document-versions/:documentVersionId/preview-sessions.
type DocumentPreviewSession struct {
	PreviewURL string    `json:"preview_url"`
	ExpiresAt  time.Time `json:"expires_at"`
}

// GetMyDocumentTreeTyped fetches the caller's personal Document tree.
func (c *Client) GetMyDocumentTreeTyped(ctx context.Context, tenantID string) (DocumentTree, error) {
	var out DocumentTree
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/me/document-tree", url.PathEscape(tenantID)), nil, &out)
	return out, err
}

// GetMySharedDocumentTreeTyped fetches the caller's shared Document tree.
func (c *Client) GetMySharedDocumentTreeTyped(ctx context.Context, tenantID string) (DocumentTree, error) {
	var out DocumentTree
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/me/shared-document-tree", url.PathEscape(tenantID)), nil, &out)
	return out, err
}

// ListRoomDocuments fetches GET /v0/rooms/:roomId/documents.
func (c *Client) ListRoomDocuments(ctx context.Context, roomID string, limit int, cursor string) (DocumentPage, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	var out DocumentPage
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/rooms/%s/documents%s", url.PathEscape(roomID), BuildQuery(q)), nil, &out)
	return out, err
}

// CreateDocument creates a native Document via POST /v0/tenants/:tenantId/documents.
func (c *Client) CreateDocument(ctx context.Context, tenantID string, parentID *string, reprFormat string) (Document, error) {
	body := map[string]any{}
	if parentID != nil && *parentID != "" {
		body["parent_id"] = *parentID
	}
	if reprFormat != "" {
		body["representation_format"] = reprFormat
	}
	var out Document
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/documents", url.PathEscape(tenantID)), body, &out)
	return out, err
}

// UpdateDocumentMetadata renames a Document via PATCH /v0/documents/:documentId.
func (c *Client) UpdateDocumentMetadata(ctx context.Context, docID, title string) (Document, error) {
	var out Document
	err := c.DoJSON(ctx, http.MethodPatch, fmt.Sprintf("/v0/documents/%s", url.PathEscape(docID)), map[string]string{
		"title": title,
	}, &out)
	return out, err
}

// UpdateDocumentDraftTitle updates a native Draft Document's title via PATCH /v0/documents/:documentId/draft-title.
func (c *Client) UpdateDocumentDraftTitle(ctx context.Context, docID, title string) (Document, error) {
	var out Document
	err := c.DoJSON(ctx, http.MethodPatch, fmt.Sprintf("/v0/documents/%s/draft-title", url.PathEscape(docID)), map[string]string{
		"title": title,
	}, &out)
	return out, err
}

// DeleteDocument trashes a Document via DELETE /v0/documents/:documentId.
func (c *Client) DeleteDocument(ctx context.Context, docID string) error {
	return c.DoJSON(ctx, http.MethodDelete, fmt.Sprintf("/v0/documents/%s", url.PathEscape(docID)), nil, nil)
}

// UploadTenantDocument uploads a file via POST /v0/tenants/:tenantId/documents/uploads.
func (c *Client) UploadTenantDocument(ctx context.Context, tenantID, filename, reprFormat, mediaType string, parentID *string, data []byte, idempotencyKey string) (Document, error) {
	if reprFormat == "" {
		reprFormat = "file"
	}
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	safeFilename := sanitizeMultipartHeaderValue(filename)
	safeMediaType := sanitizeMultipartHeaderValue(mediaType)
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if err := mw.WriteField("filename", filename); err != nil {
		return Document{}, err
	}
	if err := mw.WriteField("representation_format", reprFormat); err != nil {
		return Document{}, err
	}
	if err := mw.WriteField("media_type", safeMediaType); err != nil {
		return Document{}, err
	}
	if parentID != nil && *parentID != "" {
		if err := mw.WriteField("parent_id", *parentID); err != nil {
			return Document{}, err
		}
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="content"; filename="%s"`, safeFilename))
	h.Set("Content-Type", safeMediaType)
	part, err := mw.CreatePart(h)
	if err != nil {
		return Document{}, err
	}
	if _, err := part.Write(data); err != nil {
		return Document{}, err
	}
	if err := mw.Close(); err != nil {
		return Document{}, err
	}

	headers := resolveIdempotencyHeaders(idempotencyKey)
	headers["Content-Type"] = mw.FormDataContentType()
	raw, _, err := c.DoBytes(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/documents/uploads", url.PathEscape(tenantID)), &buf, headers)
	if err != nil {
		return Document{}, err
	}
	var out Document
	if err := json.Unmarshal(raw, &out); err != nil {
		return Document{}, fmt.Errorf("api: decode document upload: %w", err)
	}
	return out, nil
}

// UploadDocumentVersion uploads a replacement version for an ordinary file Document via
// POST /v0/documents/:documentId/versions with optimistic concurrency (expected_current_version_id)
// and an Idempotency-Key header.
func (c *Client) UploadDocumentVersion(ctx context.Context, docID, expectedCurrentVersionID, filename, reprFormat, mediaType string, data []byte, idempotencyKey string) (DocumentVersion, error) {
	docID = strings.TrimSpace(docID)
	expectedCurrentVersionID = strings.TrimSpace(expectedCurrentVersionID)
	filename = strings.TrimSpace(filename)
	reprFormat = strings.TrimSpace(reprFormat)
	mediaType = strings.TrimSpace(mediaType)
	if docID == "" {
		return DocumentVersion{}, errors.New("api: document id is required")
	}
	if expectedCurrentVersionID == "" {
		return DocumentVersion{}, errors.New("api: expected_current_version_id is required")
	}
	if filename == "" {
		return DocumentVersion{}, errors.New("api: filename is required")
	}
	if reprFormat == "" {
		reprFormat = "file"
	}
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}

	safeFilename := sanitizeMultipartHeaderValue(filename)
	safeMediaType := sanitizeMultipartHeaderValue(mediaType)
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if err := mw.WriteField("expected_current_version_id", expectedCurrentVersionID); err != nil {
		return DocumentVersion{}, err
	}
	if err := mw.WriteField("filename", filename); err != nil {
		return DocumentVersion{}, err
	}
	if err := mw.WriteField("representation_format", reprFormat); err != nil {
		return DocumentVersion{}, err
	}
	if err := mw.WriteField("media_type", safeMediaType); err != nil {
		return DocumentVersion{}, err
	}
	h := make(textproto.MIMEHeader)
	h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="content"; filename="%s"`, safeFilename))
	h.Set("Content-Type", safeMediaType)
	part, err := mw.CreatePart(h)
	if err != nil {
		return DocumentVersion{}, err
	}
	if len(data) > 0 {
		if _, err := part.Write(data); err != nil {
			return DocumentVersion{}, err
		}
	}
	if err := mw.Close(); err != nil {
		return DocumentVersion{}, err
	}

	idem := strings.TrimSpace(idempotencyKey)
	if len(idem) < 8 {
		idem = ""
	}
	headers := resolveIdempotencyHeaders(idem)
	headers["Content-Type"] = mw.FormDataContentType()
	raw, _, err := c.DoBytes(ctx, http.MethodPost, fmt.Sprintf("/v0/documents/%s/versions", url.PathEscape(docID)), &buf, headers)
	if err != nil {
		return DocumentVersion{}, err
	}
	var out DocumentVersion
	if err := json.Unmarshal(raw, &out); err != nil {
		return DocumentVersion{}, fmt.Errorf("api: decode document version upload: %w", err)
	}
	return out, nil
}

// ListDocumentHistory fetches GET /v0/documents/:documentId/history.
func (c *Client) ListDocumentHistory(ctx context.Context, docID string, limit int) (DocumentHistoryPage, error) {
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out DocumentHistoryPage
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/documents/%s/history%s", url.PathEscape(docID), BuildQuery(q)), nil, &out)
	return out, err
}

// RestoreDocumentHistoryEntry restores a checkpoint via POST /v0/documents/:documentId/history/:historyEntryId/restore.
func (c *Client) RestoreDocumentHistoryEntry(ctx context.Context, docID, historyEntryID string) error {
	return c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/documents/%s/history/%s/restore", url.PathEscape(docID), url.PathEscape(historyEntryID)), struct{}{}, nil)
}

// CreateDocumentPreviewSession creates a signed HTML preview capability URL for versionID.
func (c *Client) CreateDocumentPreviewSession(ctx context.Context, versionID string) (DocumentPreviewSession, error) {
	var out DocumentPreviewSession
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/document-versions/%s/preview-sessions", url.PathEscape(versionID)), struct{}{}, &out)
	return out, err
}

// CreateDocumentCommentThread creates a comment thread via POST /v0/documents/:documentId/comment-threads.
func (c *Client) CreateDocumentCommentThread(ctx context.Context, docID, body string) (DocumentCommentThread, error) {
	req := map[string]any{
		"initial_comment": map[string]any{
			"segments": []map[string]string{
				{"type": "text", "content": body},
			},
		},
	}
	var out DocumentCommentThread
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/documents/%s/comment-threads", url.PathEscape(docID)), req, &out)
	return out, err
}

// ReplyDocumentCommentThread adds a reply to threadID via POST /v0/document-comment-threads/:threadId/comments.
func (c *Client) ReplyDocumentCommentThread(ctx context.Context, threadID, body string) (DocumentComment, error) {
	req := map[string]any{
		"segments": []map[string]string{
			{"type": "text", "content": body},
		},
	}
	var out DocumentComment
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/document-comment-threads/%s/comments", url.PathEscape(threadID)), req, &out)
	return out, err
}

// SetDocumentCommentThreadResolved resolves or reopens a Document comment thread.
func (c *Client) SetDocumentCommentThreadResolved(ctx context.Context, threadID string, resolved bool) (DocumentCommentThread, error) {
	var out DocumentCommentThread
	err := c.DoJSON(ctx, http.MethodPatch, fmt.Sprintf("/v0/document-comment-threads/%s", url.PathEscape(threadID)), map[string]bool{
		"resolved": resolved,
	}, &out)
	return out, err
}

// --- Personal Wiki, Knowledge Graph & Memory ---

// WikiGraphNode represents one entity/page in the Personal Knowledge Graph.
type WikiGraphNode struct {
	ID          string   `json:"id"`
	Title       string   `json:"title"`
	Category    string   `json:"category,omitempty"`
	Description string   `json:"description,omitempty"`
	Body        string   `json:"body,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	Links       []string `json:"links,omitempty"`
	Backlinks   []string `json:"backlinks,omitempty"`
	Size        int      `json:"size,omitempty"`
}

// WikiGraphEdge links two WikiGraphNodes.
type WikiGraphEdge struct {
	Source   string  `json:"source"`
	Target   string  `json:"target"`
	Kind     string  `json:"kind,omitempty"`
	Strength float64 `json:"strength,omitempty"`
}

// WikiGraphData holds parsed nodes and edges for native rendering.
type WikiGraphData struct {
	Root        string          `json:"root,omitempty"`
	GeneratedAt string          `json:"generatedAt,omitempty"`
	Types       []string        `json:"types,omitempty"`
	Nodes       []WikiGraphNode `json:"nodes"`
	Edges       []WikiGraphEdge `json:"edges"`
}

// MemoryMeetingFiles links a Meeting memory entry to its Voice Capture and Documents.
type MemoryMeetingFiles struct {
	CaptureID            string    `json:"capture_id"`
	RecordingDocumentID  string    `json:"recording_document_id"`
	RecordingFilename    string    `json:"recording_filename"`
	RecordingVersionID   string    `json:"recording_version_id"`
	StartedAt            time.Time `json:"started_at"`
	SummaryPath          *string   `json:"summary_path,omitempty"`
	SummaryReady         bool      `json:"summary_ready"`
	TranscriptDocumentID string    `json:"transcript_document_id"`
	TranscriptVersionID  string    `json:"transcript_version_id"`
}

// PersonalMemoryEntryC2 represents a daily/weekly/meeting Memory entry.
type PersonalMemoryEntryC2 struct {
	ID        string              `json:"id"`
	Kind      string              `json:"kind,omitempty"`
	Title     string              `json:"title,omitempty"`
	Summary   string              `json:"summary,omitempty"`
	Content   string              `json:"content,omitempty"`
	Date      *string             `json:"date,omitempty"`
	Path      string              `json:"path,omitempty"`
	Meeting   *MemoryMeetingFiles `json:"meeting,omitempty"`
	UpdatedAt time.Time           `json:"updated_at"`
}

// PersonalMemoryPageC2 wraps GET /v0/tenants/:tenantId/memory.
type PersonalMemoryPageC2 struct {
	Items      []PersonalMemoryEntryC2 `json:"items"`
	NextCursor *string                 `json:"next_cursor,omitempty"`
	Page       PageMeta                `json:"page,omitempty"`
}

// GetPersonalWikiPreview fetches GET /v0/tenants/:tenantId/personal-wiki/preview.
func (c *Client) GetPersonalWikiPreview(ctx context.Context, tenantID, refreshID string) (map[string]string, error) {
	q := url.Values{}
	if refreshID != "" {
		q.Set("refresh_id", refreshID)
	}
	var out map[string]string
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/personal-wiki/preview%s", url.PathEscape(tenantID), BuildQuery(q)), nil, &out)
	return out, err
}

// GetPersonalWikiGraphData fetches GET /v0/tenants/:tenantId/personal-wiki/graph
// and extracts structured nodes and edges from either raw JSON or TeamHub's HTML visualization.
func (c *Client) GetPersonalWikiGraphData(ctx context.Context, tenantID string) (WikiGraphData, error) {
	raw, _, err := c.DoBytes(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/personal-wiki/graph", url.PathEscape(tenantID)), nil, nil)
	if err != nil {
		return WikiGraphData{}, err
	}
	return ParseWikiGraphPayload(raw)
}

// ParseWikiGraphPayload extracts WikiGraphData from either raw JSON or embedded
// "const graph={...};" HTML served by TeamHub's memory graph visualization endpoint.
func ParseWikiGraphPayload(raw []byte) (WikiGraphData, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return WikiGraphData{}, errors.New("api: empty wiki graph payload")
	}
	if trimmed[0] == '{' {
		var out WikiGraphData
		if err := json.Unmarshal(trimmed, &out); err != nil {
			return WikiGraphData{}, fmt.Errorf("api: decode wiki graph JSON: %w", err)
		}
		return out, nil
	}
	marker := []byte("const graph=")
	idx := bytes.Index(trimmed, marker)
	if idx < 0 {
		return WikiGraphData{}, errors.New("api: wiki graph JSON not found in payload")
	}
	rest := trimmed[idx+len(marker):]
	start := bytes.IndexByte(rest, '{')
	if start < 0 {
		return WikiGraphData{}, errors.New("api: wiki graph JSON object start not found")
	}
	rest = rest[start:]
	dec := json.NewDecoder(bytes.NewReader(rest))
	var out WikiGraphData
	if err := dec.Decode(&out); err != nil {
		return WikiGraphData{}, fmt.Errorf("api: decode embedded wiki graph: %w", err)
	}
	return out, nil
}

// ListPersonalMemoryC2 fetches GET /v0/tenants/:tenantId/memory with optional kind filter.
func (c *Client) ListPersonalMemoryC2(ctx context.Context, tenantID, kind string, limit int, cursor string) (PersonalMemoryPageC2, error) {
	q := url.Values{}
	if kind != "" {
		q.Set("kind", kind)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	var out PersonalMemoryPageC2
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/memory%s", url.PathEscape(tenantID), BuildQuery(q)), nil, &out)
	return out, err
}

// GetPersonalMemoryEntry fetches GET /v0/tenants/:tenantId/memory/:entryId.
func (c *Client) GetPersonalMemoryEntry(ctx context.Context, tenantID, entryID string) (PersonalMemoryEntryC2, error) {
	var out PersonalMemoryEntryC2
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/memory/%s", url.PathEscape(tenantID), url.PathEscape(entryID)), nil, &out)
	return out, err
}

// --- Settings: Proactive Rules, Personal Profile, Connectors, Search & Voice Keys ---

// ProactiveShadowDivergence shows where a shadow rule would have acted differently.
type ProactiveShadowDivergence struct {
	ID               string    `json:"id"`
	RuleID           string    `json:"rule_id"`
	GuidelineVersion int       `json:"guideline_version"`
	Matter           string    `json:"matter"`
	TakenAction      string    `json:"taken_action"`
	ShadowAction     string    `json:"shadow_action"`
	CreatedAt        time.Time `json:"created_at"`
}

// ProactiveRuleBookC2 is the full rule book returned by GET and all proactive-rule mutations.
type ProactiveRuleBookC2 struct {
	Version     int                         `json:"version"`
	Rules       []ProactiveRule             `json:"rules"`
	Divergences []ProactiveShadowDivergence `json:"divergences,omitempty"`
	Clues       []json.RawMessage           `json:"clues,omitempty"`
	Mandates    []json.RawMessage           `json:"mandates,omitempty"`
}

// PersonalProfileRevisionC2 represents one Personal Profile revision.
type PersonalProfileRevisionC2 struct {
	ID            string    `json:"id"`
	TenantID      string    `json:"tenant_id,omitempty"`
	PromptVersion string    `json:"prompt_version,omitempty"`
	Markdown      string    `json:"markdown"`
	SourceApps    []string  `json:"source_apps,omitempty"`
	CreatedAt     time.Time `json:"created_at"`
}

// PersonalProfileC2 wraps GET /v0/tenants/:tenantId/personal-profile.
type PersonalProfileC2 struct {
	BuildingSince *time.Time                  `json:"building_since,omitempty"`
	Current       *PersonalProfileRevisionC2  `json:"current,omitempty"`
	History       []PersonalProfileRevisionC2 `json:"history"`
	HasMore       bool                        `json:"has_more"`
}

// ExternalConnectionC2 mirrors TeamHub's ExternalConnection schema including check fields.
type ExternalConnectionC2 struct {
	ID                     string     `json:"id"`
	Provider               string     `json:"provider"`
	Status                 string     `json:"status"`
	IdentityLabel          *string    `json:"identity_label,omitempty"`
	AutoReminders          bool       `json:"auto_reminders"`
	ConnectURL             *string    `json:"connect_url,omitempty"`
	Revision               int64      `json:"revision"`
	StatusCheckRequestedAt *time.Time `json:"status_check_requested_at,omitempty"`
	StatusCheckedAt        *time.Time `json:"status_checked_at,omitempty"`
	StatusErrorCode        *string    `json:"status_error_code,omitempty"`
	CreatedAt              time.Time  `json:"created_at"`
	UpdatedAt              time.Time  `json:"updated_at"`
}

// ExternalConnectionAgentAccess represents one Agent's permission on an external connection.
type ExternalConnectionAgentAccess struct {
	AgentActorID      string `json:"agent_actor_id"`
	AgentManagementID string `json:"agent_management_id"`
	AgentDisplayName  string `json:"agent_display_name"`
	TenantID          string `json:"tenant_id"`
	Granted           bool   `json:"granted"`
	WritePolicy       string `json:"write_policy,omitempty"` // "auto" | "always_allow" | "always_ask"
	Revision          int64  `json:"revision"`
}

// VoiceProviderKeyStatusC2 decodes both TeamHub's {source, can_save} and Wave B's {configured, source}.
type VoiceProviderKeyStatusC2 struct {
	Source     string `json:"source"`
	CanSave    bool   `json:"can_save"`
	Configured bool   `json:"configured"`
}

// UnmarshalJSON derives Configured when TeamHub omits the boolean and populates CanSave.
func (v *VoiceProviderKeyStatusC2) UnmarshalJSON(data []byte) error {
	var raw struct {
		Source     string `json:"source"`
		CanSave    *bool  `json:"can_save"`
		Configured *bool  `json:"configured"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	v.Source = raw.Source
	if raw.CanSave != nil {
		v.CanSave = *raw.CanSave
	} else {
		v.CanSave = raw.Source != "environment"
	}
	if raw.Configured != nil {
		v.Configured = *raw.Configured
	} else {
		v.Configured = raw.Source != "" && raw.Source != "none"
	}
	return nil
}

// VoiceMediaPolicyC2 mirrors GET /v0/tenants/:tenantId/voice-media-policy.
type VoiceMediaPolicyC2 struct {
	ActiveRoomID        *string                   `json:"active_room_id,omitempty"`
	VoiceAvailable      *bool                     `json:"voice_available,omitempty"`
	VoiceMediaSupported bool                      `json:"voice_media_supported"`
	LiveEnabled         *bool                     `json:"live_enabled,omitempty"`
	LiveSupported       *bool                     `json:"live_supported,omitempty"`
	SonioxKey           *VoiceProviderKeyStatusC2 `json:"soniox_key,omitempty"`
	XaiKey              *VoiceProviderKeyStatusC2 `json:"xai_key,omitempty"`
}

// ListProactiveRulesC2 fetches GET /v0/tenants/:tenantId/me/proactive-rules.
func (c *Client) ListProactiveRulesC2(ctx context.Context, tenantID string) (ProactiveRuleBookC2, error) {
	var out ProactiveRuleBookC2
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/me/proactive-rules", url.PathEscape(tenantID)), nil, &out)
	return out, err
}

// EditProactiveRuleBook edits a rule and returns the updated ProactiveRuleBookC2.
func (c *Client) EditProactiveRuleBook(ctx context.Context, tenantID, ruleID, text string) (ProactiveRuleBookC2, error) {
	var out ProactiveRuleBookC2
	err := c.DoJSON(ctx, http.MethodPatch, fmt.Sprintf("/v0/tenants/%s/me/proactive-rules/%s", url.PathEscape(tenantID), url.PathEscape(ruleID)), map[string]string{
		"text": text,
	}, &out)
	return out, err
}

// SetProactiveRulePinBook pins/unpins a rule and returns the updated ProactiveRuleBookC2.
func (c *Client) SetProactiveRulePinBook(ctx context.Context, tenantID, ruleID string, pinned bool) (ProactiveRuleBookC2, error) {
	var out ProactiveRuleBookC2
	err := c.DoJSON(ctx, http.MethodPut, fmt.Sprintf("/v0/tenants/%s/me/proactive-rules/%s/pin", url.PathEscape(tenantID), url.PathEscape(ruleID)), map[string]bool{
		"pinned": pinned,
	}, &out)
	return out, err
}

// SetProactiveRuleMandateBook sets a rule mandate and returns the updated ProactiveRuleBookC2.
func (c *Client) SetProactiveRuleMandateBook(ctx context.Context, tenantID, ruleID, mandate string) (ProactiveRuleBookC2, error) {
	var out ProactiveRuleBookC2
	err := c.DoJSON(ctx, http.MethodPut, fmt.Sprintf("/v0/tenants/%s/me/proactive-rules/%s/mandate", url.PathEscape(tenantID), url.PathEscape(ruleID)), map[string]string{
		"mandate": mandate,
	}, &out)
	return out, err
}

// PromoteProactiveRuleBook promotes a shadow rule to active and returns the updated ProactiveRuleBookC2.
func (c *Client) PromoteProactiveRuleBook(ctx context.Context, tenantID, ruleID string) (ProactiveRuleBookC2, error) {
	var out ProactiveRuleBookC2
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/me/proactive-rules/%s/promotion", url.PathEscape(tenantID), url.PathEscape(ruleID)), struct{}{}, &out)
	return out, err
}

// DeleteProactiveRuleBook deletes a rule and returns the updated ProactiveRuleBookC2.
func (c *Client) DeleteProactiveRuleBook(ctx context.Context, tenantID, ruleID string) (ProactiveRuleBookC2, error) {
	var out ProactiveRuleBookC2
	err := c.DoJSON(ctx, http.MethodDelete, fmt.Sprintf("/v0/tenants/%s/me/proactive-rules/%s", url.PathEscape(tenantID), url.PathEscape(ruleID)), nil, &out)
	return out, err
}

// GetPersonalProfileC2 fetches GET /v0/tenants/:tenantId/personal-profile.
func (c *Client) GetPersonalProfileC2(ctx context.Context, tenantID string) (PersonalProfileC2, error) {
	var out PersonalProfileC2
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/personal-profile", url.PathEscape(tenantID)), nil, &out)
	return out, err
}

// ReplacePersonalProfile publishes an edited Personal Profile revision.
func (c *Client) ReplacePersonalProfile(ctx context.Context, tenantID, baseRevisionID, markdown string) (PersonalProfileRevisionC2, error) {
	var out PersonalProfileRevisionC2
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/personal-profile/revisions", url.PathEscape(tenantID)), map[string]string{
		"base_revision_id": baseRevisionID,
		"markdown":         markdown,
	}, &out)
	return out, err
}

// ListExternalConnectionsC2 fetches GET /v0/external-connections.
func (c *Client) ListExternalConnectionsC2(ctx context.Context) ([]ExternalConnectionC2, error) {
	var out struct {
		Connections []ExternalConnectionC2 `json:"connections"`
	}
	err := c.DoJSON(ctx, http.MethodGet, "/v0/external-connections", nil, &out)
	return out.Connections, err
}

// CheckExternalConnectionStatus runs a live status check via POST /v0/external-connections/:id/status-checks.
func (c *Client) CheckExternalConnectionStatus(ctx context.Context, connID string, expectedRevision int64) (ExternalConnectionC2, error) {
	var out ExternalConnectionC2
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/external-connections/%s/status-checks", url.PathEscape(connID)), map[string]int64{
		"expected_revision": expectedRevision,
	}, &out)
	return out, err
}

// DisconnectExternalConnectionC2 disconnects an external connection with expected_revision.
func (c *Client) DisconnectExternalConnectionC2(ctx context.Context, connID string, expectedRevision int64) (ExternalConnectionC2, error) {
	var out ExternalConnectionC2
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/external-connections/%s/disconnects", url.PathEscape(connID)), map[string]int64{
		"expected_revision": expectedRevision,
	}, &out)
	return out, err
}

// ListExternalConnectionAgentGrants lists per-agent access grants for connID.
func (c *Client) ListExternalConnectionAgentGrants(ctx context.Context, connID string) ([]ExternalConnectionAgentAccess, error) {
	var out struct {
		Agents []ExternalConnectionAgentAccess `json:"agents"`
	}
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/external-connections/%s/agent-grants", url.PathEscape(connID)), nil, &out)
	return out.Agents, err
}

// SetExternalConnectionAgentGrantWithPolicy updates an agent's access grant and optional write_policy on connID.
func (c *Client) SetExternalConnectionAgentGrantWithPolicy(ctx context.Context, connID, agentActorID string, granted bool, writePolicy string) (ExternalConnectionAgentAccess, error) {
	body := map[string]any{
		"granted": granted,
	}
	if strings.TrimSpace(writePolicy) != "" {
		body["write_policy"] = strings.TrimSpace(writePolicy)
	}
	var out ExternalConnectionAgentAccess
	err := c.DoJSON(ctx, http.MethodPut, fmt.Sprintf("/v0/external-connections/%s/agent-grants/%s", url.PathEscape(connID), url.PathEscape(agentActorID)), body, &out)
	return out, err
}

// SetExternalConnectionAgentGrant toggles an agent's access grant on connID.
func (c *Client) SetExternalConnectionAgentGrant(ctx context.Context, connID, agentActorID string, granted bool) (ExternalConnectionAgentAccess, error) {
	return c.SetExternalConnectionAgentGrantWithPolicy(ctx, connID, agentActorID, granted, "")
}

// SetExternalConnectionAutoRemindersC2 toggles auto-reminders using TeamHub's {"enabled": bool} field.
func (c *Client) SetExternalConnectionAutoRemindersC2(ctx context.Context, connID string, enabled bool) (ExternalConnectionC2, error) {
	var out ExternalConnectionC2
	err := c.DoJSON(ctx, http.MethodPut, fmt.Sprintf("/v0/external-connections/%s/auto-reminders", url.PathEscape(connID)), map[string]bool{
		"enabled": enabled,
	}, &out)
	return out, err
}

// ClearWebSearchDefault clears any custom web search default via DELETE /v0/web-search/default.
func (c *Client) ClearWebSearchDefault(ctx context.Context) error {
	return c.DoJSON(ctx, http.MethodDelete, "/v0/web-search/default", nil, nil)
}

// GetVoiceMediaPolicyC2 fetches GET /v0/tenants/:tenantId/voice-media-policy.
func (c *Client) GetVoiceMediaPolicyC2(ctx context.Context, tenantID string) (VoiceMediaPolicyC2, error) {
	var out VoiceMediaPolicyC2
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/voice-media-policy", url.PathEscape(tenantID)), nil, &out)
	return out, err
}

// SaveVoiceProviderKeyC2 validates and stores a voice provider API key.
func (c *Client) SaveVoiceProviderKeyC2(ctx context.Context, provider, apiKey string) (VoiceProviderKeyStatusC2, error) {
	var out VoiceProviderKeyStatusC2
	err := c.DoJSON(ctx, http.MethodPut, fmt.Sprintf("/v0/voice-provider-keys/%s", url.PathEscape(provider)), map[string]string{
		"api_key": apiKey,
	}, &out)
	return out, err
}
