package pushbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/deeplink"
)

const (
	// KindLiveActivity matches Relay Push Service's liveactivity push kind.
	KindLiveActivity = "liveactivity"

	// LiveActivityEventStart starts an iOS Live Activity or Android ongoing progress notification.
	LiveActivityEventStart = "start"
	// LiveActivityEventUpdate updates an active Live Activity or Android ongoing progress notification.
	LiveActivityEventUpdate = "update"
	// LiveActivityEventEnd ends an active Live Activity or dismisses an Android ongoing progress notification.
	LiveActivityEventEnd = "end"

	// AndroidProgressChannelID is the Android notification channel for Pocket Handoff ongoing progress.
	AndroidProgressChannelID = "pocket_handoff_progress"

	maxLiveActivityLabelRunes = 32
	maxLiveActivityAgentCount = 99
	maxLiveActivityProgress   = 10000
)

var validStudioAgentStates = map[string]struct{}{
	"idle":          {},
	"working":       {},
	"look_around":   {},
	"needs_you":     {},
	"error":         {},
	"waiting_quota": {},
	"done":          {},
}

var validLiveActivityRiskTiers = map[string]struct{}{
	"none":   {},
	"low":    {},
	"medium": {},
	"high":   {},
}

// LiveActivityPushPayload holds a parsed, sanitized, zero-secret Pocket Handoff
// push payload delivered via Android FCM data-only messages or iOS APNs.
type LiveActivityPushPayload struct {
	Kind              string `json:"kind"`
	Event             string `json:"event"` // "start" | "update" | "end"
	Timestamp         int64  `json:"timestamp"`
	DismissalDate     int64  `json:"dismissal_date,omitempty"`
	HostID            string `json:"host_id"`
	HostName          string `json:"host_name,omitempty"`
	RoomID            string `json:"room_id"`
	EventID           string `json:"event_id"`
	DecisionID        string `json:"decision_id,omitempty"`
	ActiveCount       int    `json:"active_count"`
	PrimaryAgentLabel string `json:"primary_agent_label"`
	PrimaryAvatarKey  string `json:"primary_avatar_key,omitempty"`
	State             string `json:"state"`
	ProgressCurrent   int    `json:"progress_current"`
	ProgressTotal     int    `json:"progress_total"`
	NeedsYouCount     int    `json:"needs_you_count"`
	RiskTier          string `json:"risk_tier"`
}

// DeepLinkURI builds the canonical lingerx:// destination for tapping this Live Activity
// or Android ongoing progress notification.
func (p LiveActivityPushPayload) DeepLinkURI() string {
	if strings.TrimSpace(p.DecisionID) != "" {
		return deeplink.BuildApprovalURI(p.DecisionID, p.RoomID, p.HostID, p.EventID)
	}
	if p.NeedsYouCount > 0 || p.State == "needs_you" {
		return deeplink.BuildApprovalURI("", p.RoomID, p.HostID, p.EventID)
	}
	if strings.TrimSpace(p.RoomID) != "" {
		return deeplink.BuildRoomURI(p.RoomID, p.HostID, p.EventID)
	}
	return ""
}

// LiveHandoffState represents the currently active Pocket Handoff progress state
// displayed by the mobile shell and Android ongoing progress notification fallback.
type LiveHandoffState struct {
	Active      bool
	Payload     LiveActivityPushPayload
	DeepLinkURI string
	UpdatedAt   time.Time
}

// AndroidProgressNotification carries the sanitized payload and deep-link target
// for Android's ongoing progress notification fallback when iOS Live Activities
// are not available.
type AndroidProgressNotification struct {
	Payload     LiveActivityPushPayload
	DeepLinkURI string
	Ongoing     bool
	ChannelID   string
}

// AndroidProgressNotifier abstracts Android's ongoing progress notification bar
// (show/update on start|update, clean dismiss on end so zero zombies remain).
type AndroidProgressNotifier interface {
	ShowOrUpdate(notification AndroidProgressNotification) error
	Cancel(hostID string) error
}

// HandoffProgressTracker tracks active Pocket Handoff Live Activity / Android FCM
// progress state across hosts in a thread-safe manner and drives AndroidProgressNotifier.
type HandoffProgressTracker struct {
	notifierMu      sync.Mutex
	mu              sync.RWMutex
	notifier        AndroidProgressNotifier
	onChange        func(*LiveHandoffState)
	states          map[string]LiveHandoffState
	activeID        string
	resetEpoch      uint64
	minWorkspaceGen uint64
	now             func() time.Time
}

// NewHandoffProgressTracker creates a thread-safe Live Activity & Android fallback tracker.
func NewHandoffProgressTracker(notifier AndroidProgressNotifier, onChange func(*LiveHandoffState)) *HandoffProgressTracker {
	return &HandoffProgressTracker{
		notifier: notifier,
		onChange: onChange,
		states:   map[string]LiveHandoffState{},
		now:      time.Now,
	}
}

// SetNotifier replaces the Android ongoing progress notification sink safely.
func (t *HandoffProgressTracker) SetNotifier(n AndroidProgressNotifier) {
	t.mu.Lock()
	t.notifier = n
	t.mu.Unlock()
}

// SetOnChange registers a callback invoked whenever active handoff state changes.
func (t *HandoffProgressTracker) SetOnChange(fn func(*LiveHandoffState)) {
	t.mu.Lock()
	t.onChange = fn
	t.mu.Unlock()
}

// Active returns a copy of the currently active LiveHandoffState, or nil when idle.
func (t *HandoffProgressTracker) Active() *LiveHandoffState {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.activeCopyLocked()
}

func (t *HandoffProgressTracker) activeCopyLocked() *LiveHandoffState {
	if t.activeID == "" {
		return nil
	}
	st, ok := t.states[t.activeID]
	if !ok || !st.Active {
		return nil
	}
	cp := st
	return &cp
}

func hostTrackerKey(hostID string) string {
	k := strings.ToLower(strings.TrimSpace(hostID))
	if k == "" {
		return "default"
	}
	return k
}

// ResetEpoch returns the monotonic epoch incremented on every tracker reset.
func (t *HandoffProgressTracker) ResetEpoch() uint64 {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.resetEpoch
}

// FenceWorkspace advances the minimum workspace generation accepted by
// ApplyFenced so payloads from superseded workspace generations are discarded.
func (t *HandoffProgressTracker) FenceWorkspace(generation uint64) {
	t.mu.Lock()
	if generation > t.minWorkspaceGen {
		t.minWorkspaceGen = generation
	}
	t.mu.Unlock()
}

// Apply processes an incoming liveactivity push payload (start, update, or end),
// updates active state, dispatches ShowOrUpdate or Cancel to AndroidProgressNotifier,
// and returns the resulting active state (or nil when ended).
func (t *HandoffProgressTracker) Apply(payload LiveActivityPushPayload) *LiveHandoffState {
	active, _ := t.applyInternal(payload, false, 0, 0, nil)
	return active
}

// ApplyFenced applies payload only while expectedResetEpoch, workspaceGen, and
// verify remain valid, preventing stale, locked, or cross-workspace payloads
// from reaching HandoffProgressTracker state or AndroidProgressNotifier.
func (t *HandoffProgressTracker) ApplyFenced(
	payload LiveActivityPushPayload,
	expectedResetEpoch uint64,
	workspaceGen uint64,
	verify func() bool,
) (*LiveHandoffState, bool) {
	return t.applyInternal(payload, true, expectedResetEpoch, workspaceGen, verify)
}

func (t *HandoffProgressTracker) applyInternal(
	payload LiveActivityPushPayload,
	fenced bool,
	expectedResetEpoch uint64,
	workspaceGen uint64,
	verify func() bool,
) (*LiveHandoffState, bool) {
	key := hostTrackerKey(payload.HostID)

	t.notifierMu.Lock()
	if fenced && verify != nil && !verify() {
		t.notifierMu.Unlock()
		return nil, false
	}

	t.mu.Lock()
	if fenced {
		if t.resetEpoch != expectedResetEpoch || (workspaceGen > 0 && workspaceGen < t.minWorkspaceGen) {
			t.mu.Unlock()
			t.notifierMu.Unlock()
			return nil, false
		}
	}
	if existing, ok := t.states[key]; ok {
		if payload.Timestamp > 0 && existing.Payload.Timestamp > 0 && payload.Timestamp < existing.Payload.Timestamp {
			active := t.activeCopyLocked()
			t.mu.Unlock()
			t.notifierMu.Unlock()
			return active, true
		}
	}

	notifier := t.notifier
	onChange := t.onChange
	appliedEpoch := t.resetEpoch
	prevState, hadPrev := t.states[key]
	prevActiveID := t.activeID

	shouldEnd := payload.Event == LiveActivityEventEnd ||
		(payload.ActiveCount <= 0 && payload.NeedsYouCount <= 0)

	var (
		notif      *AndroidProgressNotification
		cancelHost bool
	)

	if shouldEnd {
		delete(t.states, key)
		if t.activeID == key {
			t.recomputeActiveLocked()
		}
		cancelHost = true
	} else {
		uri := payload.DeepLinkURI()
		st := LiveHandoffState{
			Active:      true,
			Payload:     payload,
			DeepLinkURI: uri,
			UpdatedAt:   t.now().UTC(),
		}
		t.states[key] = st
		t.activeID = key
		n := AndroidProgressNotification{
			Payload:     payload,
			DeepLinkURI: uri,
			Ongoing:     true,
			ChannelID:   AndroidProgressChannelID,
		}
		notif = &n
	}
	active := t.activeCopyLocked()
	t.mu.Unlock()

	if fenced && (t.ResetEpoch() != appliedEpoch || (verify != nil && !verify())) {
		t.mu.Lock()
		if t.resetEpoch == appliedEpoch {
			if hadPrev {
				t.states[key] = prevState
			} else {
				delete(t.states, key)
			}
			t.activeID = prevActiveID
		}
		t.mu.Unlock()
		t.notifierMu.Unlock()
		return nil, false
	}

	if notifier != nil {
		if cancelHost {
			_ = notifier.Cancel(payload.HostID)
		} else if notif != nil {
			_ = notifier.ShowOrUpdate(*notif)
		}
	}
	t.notifierMu.Unlock()

	if fenced && (t.ResetEpoch() != appliedEpoch || (verify != nil && !verify())) {
		return nil, false
	}
	if onChange != nil {
		onChange(active)
	}
	return active, true
}

// Clear removes tracked handoff state for hostID (or all hosts when hostID is empty)
// and cancels any corresponding Android ongoing progress notification.
func (t *HandoffProgressTracker) Clear(hostID string) {
	t.notifierMu.Lock()
	t.mu.Lock()
	notifier := t.notifier
	onChange := t.onChange
	var cancelIDs []string
	if strings.TrimSpace(hostID) == "" {
		for _, st := range t.states {
			cancelIDs = append(cancelIDs, st.Payload.HostID)
		}
		t.states = map[string]LiveHandoffState{}
		t.activeID = ""
	} else {
		key := hostTrackerKey(hostID)
		if st, ok := t.states[key]; ok {
			cancelIDs = append(cancelIDs, st.Payload.HostID)
		} else {
			cancelIDs = append(cancelIDs, hostID)
		}
		delete(t.states, key)
		if t.activeID == key {
			t.recomputeActiveLocked()
		}
	}
	active := t.activeCopyLocked()
	t.mu.Unlock()

	if notifier != nil {
		for _, id := range cancelIDs {
			_ = notifier.Cancel(id)
		}
	}
	t.notifierMu.Unlock()
	if onChange != nil {
		onChange(active)
	}
}

// ResetSilent clears all tracked Live Activity states without invoking onChange
// so callers holding another mutex (such as AppStore.mu) can wipe stale states
// safely and cancel any Android ongoing notifications outside locks.
func (t *HandoffProgressTracker) ResetSilent() ([]string, AndroidProgressNotifier) {
	t.mu.Lock()
	t.resetEpoch++
	notifier := t.notifier
	var cancelIDs []string
	for _, st := range t.states {
		cancelIDs = append(cancelIDs, st.Payload.HostID)
	}
	t.states = map[string]LiveHandoffState{}
	t.activeID = ""
	t.mu.Unlock()
	return cancelIDs, notifier
}

func (t *HandoffProgressTracker) cancelAsync(cancelIDs []string, notifier AndroidProgressNotifier) {
	if notifier == nil || len(cancelIDs) == 0 {
		return
	}
	go func() {
		t.notifierMu.Lock()
		defer t.notifierMu.Unlock()
		for _, id := range cancelIDs {
			_ = notifier.Cancel(id)
		}
	}()
}

func (t *HandoffProgressTracker) recomputeActiveLocked() {
	t.activeID = ""
	var latest time.Time
	for k, st := range t.states {
		if !st.Active {
			continue
		}
		if t.activeID == "" || st.UpdatedAt.After(latest) {
			t.activeID = k
			latest = st.UpdatedAt
		}
	}
}

// ParseLiveActivityPush parses an incoming Android FCM flat data-only map
// (`kind: "liveactivity"`) or nested APNs Live Activity payload, validating event,
// canonical 7-state StudioAgentState, risk tier, and sanitizing labels to <= 32 runes.
func ParseLiveActivityPush(raw []byte) (LiveActivityPushPayload, bool) {
	if len(raw) == 0 {
		return LiveActivityPushPayload{}, false
	}
	var top map[string]any
	if err := json.Unmarshal(raw, &top); err != nil {
		return LiveActivityPushPayload{}, false
	}

	// 1. Flat FCM data-only map or nested "data" object.
	src := top
	if mapString(top, "kind") == "" {
		if nested, ok := top["data"].(map[string]any); ok && mapString(nested, "kind") != "" {
			src = nested
		}
	}

	if strings.EqualFold(mapString(src, "kind"), KindLiveActivity) {
		return parseFlatLiveActivityMap(src)
	}

	// 2. Nested APNs Live Activity envelope (`{"aps": {"event": "...", "content-state": {...}}}`).
	if aps, ok := top["aps"].(map[string]any); ok {
		return parseAPNsLiveActivityEnvelope(aps, top)
	}
	return LiveActivityPushPayload{}, false
}

func parseFlatLiveActivityMap(m map[string]any) (LiveActivityPushPayload, bool) {
	event := strings.ToLower(mapString(m, "event"))
	if !isValidLiveActivityEvent(event) {
		return LiveActivityPushPayload{}, false
	}

	state := strings.ToLower(mapString(m, "state"))
	if state == "" {
		state = "idle"
	} else if _, ok := validStudioAgentStates[state]; !ok {
		return LiveActivityPushPayload{}, false
	}

	riskTier := strings.ToLower(mapString(m, "risk_tier"))
	if riskTier == "" {
		riskTier = "none"
	} else if _, ok := validLiveActivityRiskTiers[riskTier]; !ok {
		return LiveActivityPushPayload{}, false
	}

	activeCount, ok := mapInt(m, "active_count")
	if !ok || activeCount < 0 || activeCount > maxLiveActivityAgentCount {
		return LiveActivityPushPayload{}, false
	}
	needsYouCount, ok := mapInt(m, "needs_you_count")
	if !ok || needsYouCount < 0 || needsYouCount > maxLiveActivityAgentCount {
		return LiveActivityPushPayload{}, false
	}
	progCur, ok := mapInt(m, "progress_current")
	if !ok || progCur < 0 || progCur > maxLiveActivityProgress {
		return LiveActivityPushPayload{}, false
	}
	progTotal, ok := mapInt(m, "progress_total")
	if !ok || progTotal < 0 || progTotal > maxLiveActivityProgress {
		return LiveActivityPushPayload{}, false
	}
	ts, ok := mapInt64(m, "timestamp")
	if !ok || ts < 0 {
		return LiveActivityPushPayload{}, false
	}
	dismissal, ok := mapInt64(m, "dismissal_date")
	if !ok || dismissal < 0 {
		return LiveActivityPushPayload{}, false
	}

	return LiveActivityPushPayload{
		Kind:              KindLiveActivity,
		Event:             event,
		Timestamp:         ts,
		DismissalDate:     dismissal,
		HostID:            mapString(m, "host_id"),
		HostName:          sanitizeLiveActivityLabel(mapString(m, "host_name")),
		RoomID:            mapString(m, "room_id"),
		EventID:           mapString(m, "event_id"),
		DecisionID:        mapString(m, "decision_id"),
		ActiveCount:       activeCount,
		PrimaryAgentLabel: sanitizeLiveActivityLabel(mapString(m, "primary_agent_label")),
		PrimaryAvatarKey:  mapString(m, "primary_avatar_key"),
		State:             state,
		ProgressCurrent:   progCur,
		ProgressTotal:     progTotal,
		NeedsYouCount:     needsYouCount,
		RiskTier:          riskTier,
	}, true
}

func parseAPNsLiveActivityEnvelope(aps, top map[string]any) (LiveActivityPushPayload, bool) {
	event := strings.ToLower(mapString(aps, "event"))
	if !isValidLiveActivityEvent(event) {
		return LiveActivityPushPayload{}, false
	}
	cs, ok := aps["content-state"].(map[string]any)
	if !ok {
		return LiveActivityPushPayload{}, false
	}
	merged := map[string]any{
		"kind":  KindLiveActivity,
		"event": event,
	}
	for _, k := range []string{"timestamp", "dismissal-date", "dismissal_date"} {
		if v, exists := aps[k]; exists {
			if k == "dismissal-date" {
				merged["dismissal_date"] = v
			} else {
				merged[k] = v
			}
		}
	}
	for k, v := range cs {
		if k == "handle" {
			continue
		}
		merged[k] = v
	}
	if handle, ok := cs["handle"].(map[string]any); ok {
		for k, v := range handle {
			merged[k] = v
		}
	}
	if attrs, ok := aps["attributes"].(map[string]any); ok {
		if hn := mapString(attrs, "host_name"); hn != "" {
			merged["host_name"] = hn
		}
		if hid := mapString(attrs, "host_id"); hid != "" && mapString(merged, "host_id") == "" {
			merged["host_id"] = hid
		}
	}
	if data, ok := top["data"].(map[string]any); ok {
		for _, k := range []string{"host_id", "room_id", "event_id", "decision_id", "host_name"} {
			if mapString(merged, k) == "" {
				if v := mapString(data, k); v != "" {
					merged[k] = v
				}
			}
		}
	}
	return parseFlatLiveActivityMap(merged)
}

func isValidLiveActivityEvent(event string) bool {
	return event == LiveActivityEventStart || event == LiveActivityEventUpdate || event == LiveActivityEventEnd
}

func sanitizeLiveActivityLabel(raw string) string {
	if raw == "" {
		return ""
	}
	valid := strings.ToValidUTF8(raw, "")
	var b strings.Builder
	b.Grow(len(valid))
	for _, r := range valid {
		if r < 0x20 || r == 0x7f || unicode.IsControl(r) || r == '\u2028' || r == '\u2029' ||
			(r >= '\u202A' && r <= '\u202E') || (r >= '\u2066' && r <= '\u2069') {
			continue
		}
		b.WriteRune(r)
	}
	trimmed := strings.TrimSpace(b.String())
	if utf8.RuneCountInString(trimmed) <= maxLiveActivityLabelRunes {
		return trimmed
	}
	runes := []rune(trimmed)
	return strings.TrimSpace(string(runes[:maxLiveActivityLabelRunes]))
}

func mapString(m map[string]any, key string) string {
	v, exists := m[key]
	if !exists || v == nil {
		return ""
	}
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func mapInt(m map[string]any, key string) (int, bool) {
	v, exists := m[key]
	if !exists || v == nil {
		return 0, true
	}
	switch val := v.(type) {
	case float64:
		if val != float64(int(val)) {
			return 0, false
		}
		return int(val), true
	case int:
		return val, true
	case int64:
		return int(val), true
	case string:
		trimmed := strings.TrimSpace(val)
		if trimmed == "" {
			return 0, true
		}
		n, err := strconv.Atoi(trimmed)
		if err != nil {
			return 0, false
		}
		return n, true
	default:
		return 0, false
	}
}

func mapInt64(m map[string]any, key string) (int64, bool) {
	v, exists := m[key]
	if !exists || v == nil {
		return 0, true
	}
	switch val := v.(type) {
	case float64:
		if val != float64(int64(val)) {
			return 0, false
		}
		return int64(val), true
	case int:
		return int64(val), true
	case int64:
		return val, true
	case string:
		trimmed := strings.TrimSpace(val)
		if trimmed == "" {
			return 0, true
		}
		n, err := strconv.ParseInt(trimmed, 10, 64)
		if err != nil {
			return 0, false
		}
		return n, true
	default:
		return 0, false
	}
}

// HandoffTracker returns the manager's Pocket Handoff progress tracker.
func (m *Manager) HandoffTracker() *HandoffProgressTracker {
	return m.handoffTracker
}

// SetAndroidProgressNotifier configures the Android ongoing progress notification sink.
func (m *Manager) SetAndroidProgressNotifier(n AndroidProgressNotifier) {
	if m.handoffTracker != nil {
		m.handoffTracker.SetNotifier(n)
	}
}

// SetLiveActivityCallbacks wires liveactivity state updates and tap deep-link routing.
func (m *Manager) SetLiveActivityCallbacks(onState func(*LiveHandoffState), onOpenDeepLink func(rawURI string)) {
	m.mu.Lock()
	m.onLiveActivityOpen = onOpenDeepLink
	m.mu.Unlock()
	if m.handoffTracker != nil {
		m.handoffTracker.SetOnChange(onState)
	}
}

// SyncLiveActivityGrant exchanges an iOS Live Activity token (`apns-la:<hex>`)
// or Android FCM fallback token (`fcm:<token>`) with Relay `POST /v1/push/grants`
// and uploads the sealed grant via `PUT /v0/me/phone/live-activity-grant`.
func (m *Manager) SyncLiveActivityGrant(
	ctx context.Context,
	client *api.Client,
	host config.HostProfile,
	locale, tokenKind, rawToken, activityID string,
	handoffEnabled *bool,
) (api.PushGrantResponse, error) {
	if client == nil {
		return api.PushGrantResponse{}, errors.New("pushbridge: API client is nil")
	}
	epoch := m.currentHostEpoch()
	tokenKind = strings.TrimSpace(tokenKind)
	if tokenKind != api.LiveActivityTokenKindPushToStart && tokenKind != api.LiveActivityTokenKindActivityUpdate {
		return api.PushGrantResponse{}, fmt.Errorf("pushbridge: invalid live activity token kind %q", tokenKind)
	}
	hostID := ResolveHostID(host)
	if hostID == "" {
		return api.PushGrantResponse{}, ErrMissingHostID
	}

	parsed, ok := ParseToken(rawToken)
	if !ok {
		return api.PushGrantResponse{}, ErrInvalidToken
	}
	if parsed.Kind != TokenKindAPNsLiveActivity && parsed.Kind != TokenKindFCM {
		return api.PushGrantResponse{}, ErrInvalidToken
	}

	serviceURL := strings.TrimRight(strings.TrimSpace(host.PushServiceURL), "/")
	if serviceURL == "" {
		serviceURL = api.DefaultPushServiceURL
	}
	lang := MapPushLanguage(locale)

	grantResp, err := api.RequestLiveActivityGrant(
		ctx,
		m.httpClient,
		serviceURL,
		parsed.Canonical,
		parsed.Platform,
		hostID,
		lang,
	)
	if err != nil {
		var apiErr *api.APIError
		if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusServiceUnavailable &&
			strings.EqualFold(strings.TrimSpace(apiErr.Code), ErrCodeBackendNotConfigured) {
			return api.PushGrantResponse{}, &BackendNotConfiguredError{
				Kind:       parsed.Kind,
				ServiceURL: serviceURL,
			}
		}
		return api.PushGrantResponse{}, err
	}

	err = client.PutPhoneLiveActivityGrant(ctx, api.PhoneLiveActivityGrantRequest{
		TokenKind:      tokenKind,
		Grant:          grantResp.Grant,
		ActivityID:     strings.TrimSpace(activityID),
		HandoffEnabled: handoffEnabled,
	})
	if err != nil {
		return api.PushGrantResponse{}, err
	}

	m.mu.Lock()
	if m.hostEpoch != epoch || ctx.Err() != nil {
		m.mu.Unlock()
		return api.PushGrantResponse{}, context.Canceled
	}
	m.status.LiveActivityGrantActive = true
	m.mu.Unlock()
	return grantResp, nil
}

// ClearLiveActivityGrant clears one token_kind grant or all Live Activity grants
// (when tokenKind is empty) on TeamHub via `DELETE /v0/me/phone/live-activity-grant`.
func (m *Manager) ClearLiveActivityGrant(ctx context.Context, client *api.Client, tokenKind string) error {
	if client == nil {
		return errors.New("pushbridge: API client is nil")
	}
	epoch := m.currentHostEpoch()
	if err := client.DeletePhoneLiveActivityGrant(ctx, tokenKind); err != nil {
		return err
	}
	m.mu.Lock()
	if m.hostEpoch != epoch || ctx.Err() != nil {
		m.mu.Unlock()
		return context.Canceled
	}
	if strings.TrimSpace(tokenKind) == "" {
		m.status.LiveActivityGrantActive = false
	}
	m.mu.Unlock()
	return nil
}
