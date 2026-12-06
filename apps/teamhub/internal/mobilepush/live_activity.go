package mobilepush

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// LiveActivityEventStart starts a Live Activity via APNs push-to-start or
	// creates an Android ongoing progress notification.
	LiveActivityEventStart = "start"
	// LiveActivityEventUpdate updates an active Live Activity or Android
	// ongoing progress notification.
	LiveActivityEventUpdate = "update"
	// LiveActivityEventEnd ends an active Live Activity or dismisses an Android
	// ongoing progress notification.
	LiveActivityEventEnd = "end"

	// DefaultLiveActivityAttributesType is the iOS ActivityAttributes Swift
	// type name sent on Live Activity start.
	DefaultLiveActivityAttributesType = "PocketHandoffActivityAttributes"

	// DefaultLiveActivityMinUpdateGap bounds routine Live Activity progress
	// updates per phone so rapid state ticks stay well within Relay's rate
	// bucket (20/min).
	DefaultLiveActivityMinUpdateGap = 3 * time.Second

	maxLiveActivityLabelRunes  = 32
	maxLiveActivityAgentCount  = 99
	maxLiveActivityProgress    = 10000
	maxThrottleEntries         = 4096
	throttleSweepRetention     = 5 * time.Minute
	defaultLiveActivityRoomKey = "pocket_handoff"
)

var (
	liveActivityURLPattern         = regexp.MustCompile(`(?i)\b(?:https?|ftp|file|ssh)://[^\s,;'"()\[\]]+`)
	liveActivityUnixRootPathRegex  = regexp.MustCompile(`(?:^|[\s(])(?:~/[^\s,;'"()\[\]]+|/(?:Users|home|var|tmp|opt|etc|private|Applications|Library)(?:/[^\s,;'"()\[\]]*)*|/[A-Za-z0-9._-]+(?:/[^\s,;'"()\[\]]+)+)`)
	liveActivityWindowsPathPattern = regexp.MustCompile(`\b[A-Za-z]:\\[^\s,;'"()\[\]]+`)
	liveActivityWhitespacePattern  = regexp.MustCompile(`\s+`)
	liveActivityAvatarKeyPattern   = regexp.MustCompile(`^[a-z0-9_-]{1,48}$`)
	liveActivityAttrTypePattern    = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,63}$`)

	validLiveActivityStates = map[string]struct{}{
		"idle":          {},
		"working":       {},
		"look_around":   {},
		"needs_you":     {},
		"error":         {},
		"waiting_quota": {},
		"done":          {},
	}

	validLiveActivityRiskTiers = map[string]struct{}{
		"none":   {},
		"low":    {},
		"medium": {},
		"high":   {},
	}
)

// LiveActivityGrantKind identifies which paired_phones column supplied a Live
// Activity delivery grant.
type LiveActivityGrantKind string

const (
	// LiveActivityGrantKindNone indicates no eligible Live Activity grant is stored.
	LiveActivityGrantKindNone LiveActivityGrantKind = ""
	// LiveActivityGrantKindPushToStart identifies paired_phones.push_to_start_grant.
	LiveActivityGrantKindPushToStart LiveActivityGrantKind = "push_to_start"
	// LiveActivityGrantKindActivityUpdate identifies paired_phones.active_activity_grant.
	LiveActivityGrantKindActivityUpdate LiveActivityGrantKind = "activity_update"
	// LiveActivityGrantKindAndroidFallback identifies an Android phone's primary push_grant fallback.
	LiveActivityGrantKindAndroidFallback LiveActivityGrantKind = "android_fallback"
)

// SelectedLiveActivityGrant pairs a chosen sealed grant with its source column.
type SelectedLiveActivityGrant struct {
	Grant string
	Kind  LiveActivityGrantKind
}

// LiveActivityStore supplies the database queries used by LiveActivityWorker.
// *store.Queries satisfies both Store and LiveActivityStore.
type LiveActivityStore interface {
	ListLiveActivityTargetsForAccount(ctx context.Context, accountID string) ([]store.ListLiveActivityTargetsForAccountRow, error)
	EvictPairedPhonePushToStartGrant(ctx context.Context, arg store.EvictPairedPhonePushToStartGrantParams) error
	EvictPairedPhoneActiveActivityGrant(ctx context.Context, arg store.EvictPairedPhoneActiveActivityGrantParams) error
}

// LiveActivityAttributes matches Relay's live_activity.attributes payload.
type LiveActivityAttributes struct {
	HostID   string `json:"host_id"`
	HostName string `json:"host_name"`
}

// LiveActivityContentState holds the sanitized, zero-secret dynamic state
// matching Relay's live_activity.content_state payload.
type LiveActivityContentState struct {
	ActiveCount       int    `json:"active_count"`
	PrimaryAgentLabel string `json:"primary_agent_label"`
	PrimaryAvatarKey  string `json:"primary_avatar_key"`
	State             string `json:"state"`
	ProgressCurrent   int    `json:"progress_current"`
	ProgressTotal     int    `json:"progress_total"`
	NeedsYouCount     int    `json:"needs_you_count"`
	RiskTier          string `json:"risk_tier"`
}

// LiveActivityPayload matches Relay's /v1/push/send live_activity object.
type LiveActivityPayload struct {
	Event          string                   `json:"event"`
	Timestamp      int64                    `json:"timestamp"`
	DismissalDate  int64                    `json:"dismissal_date,omitempty"`
	AttributesType string                   `json:"attributes_type,omitempty"`
	Attributes     *LiveActivityAttributes  `json:"attributes,omitempty"`
	ContentState   LiveActivityContentState `json:"content_state"`
}

// LiveActivityArgs is the River job payload for Pocket Handoff Live Activity pushes.
type LiveActivityArgs struct {
	AccountID      string                   `json:"account_id"`
	Event          string                   `json:"event"`
	RoomID         string                   `json:"room_id,omitempty"`
	EventID        string                   `json:"event_id,omitempty"`
	DecisionID     string                   `json:"decision_id,omitempty"`
	HostName       string                   `json:"host_name,omitempty"`
	AttributesType string                   `json:"attributes_type,omitempty"`
	DismissalDate  int64                    `json:"dismissal_date,omitempty"`
	ContentState   LiveActivityContentState `json:"content_state"`
}

// Kind identifies the River job kind for Live Activity push deliveries.
func (LiveActivityArgs) Kind() string { return "mobile.push.live_activity" }

// InsertOpts places Live Activity push jobs onto the mobile push queue.
func (LiveActivityArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: Queue, MaxAttempts: 5}
}

// LiveActivityWorker dispatches Live Activity start, update, and end pushes.
type LiveActivityWorker struct {
	river.WorkerDefaults[LiveActivityArgs]
	parent *Worker
}

// Timeout bounds one Live Activity delivery round across the account's phones.
func (*LiveActivityWorker) Timeout(*river.Job[LiveActivityArgs]) time.Duration {
	return 30 * time.Second
}

// Work delivers one Live Activity lifecycle event to the account's eligible phones.
func (lw *LiveActivityWorker) Work(ctx context.Context, job *river.Job[LiveActivityArgs]) error {
	var roundKey string
	if job != nil && job.JobRow != nil && job.ID > 0 {
		roundKey = fmt.Sprintf("la:job:%d", job.ID)
	}
	return lw.parent.deliverLiveActivity(ctx, job.Args, roundKey)
}

type liveActivityThrottleEntry struct {
	lastSentAt time.Time
	lastState  string
	lastDigest string
}

// ValidLiveActivityEvent reports whether event is a known Relay Live Activity
// lifecycle event ("start", "update", or "end").
func ValidLiveActivityEvent(event string) bool {
	switch event {
	case LiveActivityEventStart, LiveActivityEventUpdate, LiveActivityEventEnd:
		return true
	default:
		return false
	}
}

// SanitizeLiveActivityLabel removes URLs, filesystem paths, and control
// characters from raw and truncates the result to at most 32 runes.
func SanitizeLiveActivityLabel(raw string) string {
	if raw == "" {
		return ""
	}
	valid := strings.ToValidUTF8(raw, "")
	cleaned := liveActivityURLPattern.ReplaceAllString(valid, " ")
	cleaned = liveActivityWindowsPathPattern.ReplaceAllString(cleaned, " ")
	cleaned = liveActivityUnixRootPathRegex.ReplaceAllString(cleaned, " ")

	var b strings.Builder
	b.Grow(len(cleaned))
	for _, r := range cleaned {
		switch {
		case r == '\n' || r == '\r' || r == '\t' || r == '\u2028' || r == '\u2029':
			b.WriteByte(' ')
		case r == 0x061C || r == 0x200E || r == 0x200F || (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069):
			continue
		case r < 0x20 || r == 0x7f || unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
		}
	}
	trimmed := strings.TrimSpace(liveActivityWhitespacePattern.ReplaceAllString(b.String(), " "))
	if utf8.RuneCountInString(trimmed) <= maxLiveActivityLabelRunes {
		return trimmed
	}
	runes := []rune(trimmed)
	return strings.TrimSpace(string(runes[:maxLiveActivityLabelRunes]))
}

// SanitizeLiveActivityAvatarKey normalizes raw onto Relay's strict avatar key
// format ([a-z0-9_-]{1,48}), returning empty string when invalid.
func SanitizeLiveActivityAvatarKey(raw string) string {
	key := strings.ToLower(strings.TrimSpace(raw))
	if key == "" || !liveActivityAvatarKeyPattern.MatchString(key) {
		return ""
	}
	return key
}

// SanitizeLiveActivityContentState clamps numeric bounds, normalizes enums,
// and removes any URLs, paths, or control characters from labels so no secret
// or raw chat/terminal text can ever reach Relay.
func SanitizeLiveActivityContentState(in LiveActivityContentState) LiveActivityContentState {
	activeCount := clampInt(in.ActiveCount, 0, maxLiveActivityAgentCount)
	needsYouCount := clampInt(in.NeedsYouCount, 0, maxLiveActivityAgentCount)
	progressCurrent := clampInt(in.ProgressCurrent, 0, maxLiveActivityProgress)
	progressTotal := clampInt(in.ProgressTotal, 0, maxLiveActivityProgress)
	if progressTotal > 0 && progressCurrent > progressTotal {
		progressCurrent = progressTotal
	}

	state := strings.TrimSpace(in.State)
	if _, ok := validLiveActivityStates[state]; !ok {
		switch {
		case needsYouCount > 0:
			state = "needs_you"
		case activeCount > 0:
			state = "working"
		default:
			state = "idle"
		}
	}

	riskTier := strings.TrimSpace(in.RiskTier)
	if _, ok := validLiveActivityRiskTiers[riskTier]; !ok {
		riskTier = "none"
	}

	return LiveActivityContentState{
		ActiveCount:       activeCount,
		PrimaryAgentLabel: SanitizeLiveActivityLabel(in.PrimaryAgentLabel),
		PrimaryAvatarKey:  SanitizeLiveActivityAvatarKey(in.PrimaryAvatarKey),
		State:             state,
		ProgressCurrent:   progressCurrent,
		ProgressTotal:     progressTotal,
		NeedsYouCount:     needsYouCount,
		RiskTier:          riskTier,
	}
}

// SelectLiveActivityGrant picks the appropriate sealed grant for event:
//   - "start" prefers push_to_start_grant, falling back to Android FCM push_grant.
//   - "update" and "end" use active_activity_grant on iOS (never falling back to
//     push_to_start_grant, which APNs rejects with BadDeviceToken and would
//     evict a valid push-to-start grant), falling back to Android FCM push_grant.
func SelectLiveActivityGrant(event string, target store.ListLiveActivityTargetsForAccountRow) SelectedLiveActivityGrant {
	if !target.HandoffEnabled {
		return SelectedLiveActivityGrant{}
	}
	isAndroid := strings.EqualFold(strings.TrimSpace(target.Platform), "android")
	switch event {
	case LiveActivityEventStart:
		if g := strings.TrimSpace(target.PushToStartGrant); g != "" {
			return SelectedLiveActivityGrant{Grant: g, Kind: LiveActivityGrantKindPushToStart}
		}
		if isAndroid {
			if g := strings.TrimSpace(target.PushGrant); g != "" {
				return SelectedLiveActivityGrant{Grant: g, Kind: LiveActivityGrantKindAndroidFallback}
			}
		}
	case LiveActivityEventUpdate, LiveActivityEventEnd:
		if g := strings.TrimSpace(target.ActiveActivityGrant); g != "" {
			return SelectedLiveActivityGrant{Grant: g, Kind: LiveActivityGrantKindActivityUpdate}
		}
		if isAndroid {
			if g := strings.TrimSpace(target.PushGrant); g != "" {
				return SelectedLiveActivityGrant{Grant: g, Kind: LiveActivityGrantKindAndroidFallback}
			}
		}
	}
	return SelectedLiveActivityGrant{}
}

func parseHTTPSPushServiceURL(raw string) (*url.URL, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") ||
		parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, false
	}
	return parsed, true
}

// ResolveLiveActivityServiceURL validates targetURL and defaultURL as HTTPS
// push service URLs without credentials/query/fragments. When defaultURL is
// configured, a non-empty targetURL must match defaultURL's scheme and host
// before Live Activity delivery is permitted.
func ResolveLiveActivityServiceURL(targetURL, defaultURL string) string {
	trimmedDefault := strings.TrimSpace(defaultURL)
	trimmedTarget := strings.TrimSpace(targetURL)
	parsedDefault, hasDefault := parseHTTPSPushServiceURL(trimmedDefault)
	parsedTarget, hasTarget := parseHTTPSPushServiceURL(trimmedTarget)

	if trimmedDefault != "" {
		if !hasDefault {
			return ""
		}
		if trimmedTarget == "" {
			return parsedDefault.String()
		}
		if !hasTarget {
			return ""
		}
		if !strings.EqualFold(parsedTarget.Scheme, parsedDefault.Scheme) ||
			!strings.EqualFold(parsedTarget.Host, parsedDefault.Host) {
			return ""
		}
		return parsedTarget.String()
	}
	if hasTarget {
		return parsedTarget.String()
	}
	return ""
}

// HasEligibleLiveActivityTarget reports whether any phone in targets has both
// an applicable grant for event and an HTTPS push service URL.
func HasEligibleLiveActivityTarget(targets []store.ListLiveActivityTargetsForAccountRow, event, defaultServiceURL string) bool {
	for _, target := range targets {
		selected := SelectLiveActivityGrant(event, target)
		if selected.Grant == "" {
			continue
		}
		if ResolveLiveActivityServiceURL(target.PushServiceUrl, defaultServiceURL) != "" {
			return true
		}
	}
	return false
}

// DeliverLiveActivity delivers one Live Activity lifecycle event to every
// eligible paired phone belonging to args.AccountID.
func (w *Worker) DeliverLiveActivity(ctx context.Context, args LiveActivityArgs) error {
	return w.deliverLiveActivity(ctx, args, "")
}

func (w *Worker) deliverLiveActivity(ctx context.Context, args LiveActivityArgs, roundKey string) error {
	if w.liveActivityStore == nil || strings.TrimSpace(args.AccountID) == "" || !ValidLiveActivityEvent(args.Event) {
		w.clearRetryDelivered(roundKey)
		return nil
	}
	targets, err := w.liveActivityStore.ListLiveActivityTargetsForAccount(ctx, args.AccountID)
	if err != nil {
		return fmt.Errorf("list live activity targets: %w", err)
	}
	if len(targets) == 0 {
		w.clearRetryDelivered(roundKey)
		return nil
	}

	now := w.currentTime().UTC()
	ts := now.Unix()
	contentState := SanitizeLiveActivityContentState(args.ContentState)
	if args.Event == LiveActivityEventEnd && strings.TrimSpace(args.ContentState.State) == "" {
		contentState.State = "done"
	}

	roomHandle := SanitizeHandleID(args.RoomID, defaultLiveActivityRoomKey)
	eventHandle := SanitizeHandleID(args.EventID, fmt.Sprintf("handoff_%s_%d", args.Event, ts))
	decisionHandle := ""
	if strings.TrimSpace(args.DecisionID) != "" {
		decisionHandle = SanitizeHandleID(args.DecisionID, "")
	}

	laPayload := &LiveActivityPayload{
		Event:        args.Event,
		Timestamp:    ts,
		ContentState: contentState,
	}
	if args.Event == LiveActivityEventStart {
		attrType := strings.TrimSpace(args.AttributesType)
		if attrType == "" || !liveActivityAttrTypePattern.MatchString(attrType) {
			attrType = DefaultLiveActivityAttributesType
		}
		hostName := SanitizeLiveActivityLabel(args.HostName)
		if hostName == "" {
			hostName = w.hostName
		}
		laPayload.AttributesType = attrType
		laPayload.Attributes = &LiveActivityAttributes{
			HostID:   w.hostID,
			HostName: hostName,
		}
	}
	if args.Event == LiveActivityEventEnd {
		dismissalDate := args.DismissalDate
		if dismissalDate <= 0 {
			dismissalDate = ts
		}
		laPayload.DismissalDate = dismissalDate
	}

	digest := liveActivityStateDigest(contentState)
	if roundKey == "" {
		roundKey = fmt.Sprintf("la:evt:%s:%s:%s:%s:%s:%s", args.AccountID, args.Event, roomHandle, eventHandle, decisionHandle, digest)
	}
	priorDone := w.retryDeliveredSnapshot(roundKey, now)
	var newlyDone map[string]struct{}
	markDone := func(key string) {
		if newlyDone == nil {
			newlyDone = make(map[string]struct{})
		}
		newlyDone[key] = struct{}{}
	}

	var failed error
	for _, target := range targets {
		selected := SelectLiveActivityGrant(args.Event, target)
		if selected.Grant == "" {
			continue
		}
		serviceURL := ResolveLiveActivityServiceURL(target.PushServiceUrl, w.defaultPushServiceURL)
		if serviceURL == "" {
			continue
		}
		targetKey := target.ID + ":" + string(selected.Kind)
		if _, alreadyDone := priorDone[targetKey]; alreadyDone {
			if w.logger != nil {
				w.logger.Debug("mobile.live_activity_retry_deduped", "phone_id", target.ID, "grant_kind", selected.Kind, "event", args.Event)
			}
			continue
		}
		if w.shouldThrottleLiveActivity(target.ID, args.Event, contentState, digest, now) {
			w.logger.Debug("mobile.live_activity_throttled", "phone_id", target.ID, "event", args.Event)
			continue
		}

		request := sendRequest{
			Grant: selected.Grant,
			Kind:  KindLiveActivity,
			Handle: Handle{
				HostID:     w.hostID,
				RoomID:     roomHandle,
				EventID:    eventHandle,
				DecisionID: decisionHandle,
			},
			LiveActivity: laPayload,
		}
		status, sendErr := w.send(ctx, serviceURL, request)
		switch {
		case sendErr != nil:
			failed = errors.Join(failed, sendErr)
		case status == http.StatusGone || status == http.StatusUnauthorized:
			if evictErr := w.evictStaleLiveActivityGrant(ctx, target.ID, selected); evictErr != nil {
				failed = errors.Join(failed, evictErr)
			} else {
				markDone(targetKey)
			}
			w.clearThrottleEntry(target.ID)
			w.logger.Info("mobile.live_activity_grant_dropped", "phone_id", target.ID, "grant_kind", selected.Kind, "status", status)
		case status == http.StatusTooManyRequests:
			markDone(targetKey)
			w.logger.Info("mobile.live_activity_rate_limited", "phone_id", target.ID, "event", args.Event)
		case status == http.StatusBadRequest:
			markDone(targetKey)
			w.logger.Info("mobile.live_activity_rejected", "phone_id", target.ID, "grant_kind", selected.Kind, "event", args.Event)
		case status >= 300:
			failed = errors.Join(failed, fmt.Errorf("push service answered %d for liveactivity", status))
		default:
			w.recordLiveActivitySent(target.ID, args.Event, contentState.State, digest, now)
			markDone(targetKey)
		}
	}
	if failed == nil {
		w.clearRetryDelivered(roundKey)
	} else if merged := mergeRetryDelivered(priorDone, newlyDone); len(merged) > 0 {
		w.recordRetryDelivered(roundKey, merged, now)
	}
	return failed
}

func (w *Worker) evictStaleLiveActivityGrant(ctx context.Context, phoneID string, selected SelectedLiveActivityGrant) error {
	switch selected.Kind {
	case LiveActivityGrantKindPushToStart:
		return w.liveActivityStore.EvictPairedPhonePushToStartGrant(ctx, store.EvictPairedPhonePushToStartGrantParams{
			ID:               phoneID,
			PushToStartGrant: selected.Grant,
		})
	case LiveActivityGrantKindActivityUpdate:
		return w.liveActivityStore.EvictPairedPhoneActiveActivityGrant(ctx, store.EvictPairedPhoneActiveActivityGrantParams{
			ID:                  phoneID,
			ActiveActivityGrant: selected.Grant,
		})
	default:
		// Never clobber the phone's primary alert push_grant from a Live Activity
		// fallback failure.
		return nil
	}
}

func (w *Worker) shouldThrottleLiveActivity(
	phoneID, event string,
	cs LiveActivityContentState,
	digest string,
	now time.Time,
) bool {
	if event != LiveActivityEventUpdate {
		return false
	}
	minGap := w.liveActivityMinUpdateGap
	if minGap <= 0 {
		return false
	}

	w.throttleMu.Lock()
	defer w.throttleMu.Unlock()
	entry, ok := w.liveActivityThrottle[phoneID]
	if !ok {
		return false
	}
	if now.Before(entry.lastSentAt) || now.Sub(entry.lastSentAt) >= minGap {
		return false
	}
	// Exact duplicate payload within the cooldown window is always skipped.
	if entry.lastDigest == digest {
		return true
	}
	// Urgent state changes always bypass the routine progress throttle.
	if isUrgentLiveActivityState(cs.State) && entry.lastState != cs.State {
		return false
	}
	return true
}

func (w *Worker) recordLiveActivitySent(phoneID, event, state, digest string, now time.Time) {
	w.throttleMu.Lock()
	defer w.throttleMu.Unlock()
	if w.liveActivityThrottle == nil {
		w.liveActivityThrottle = make(map[string]liveActivityThrottleEntry)
	}
	if event == LiveActivityEventEnd {
		delete(w.liveActivityThrottle, phoneID)
		return
	}
	if _, exists := w.liveActivityThrottle[phoneID]; !exists && len(w.liveActivityThrottle) >= maxThrottleEntries {
		for k, v := range w.liveActivityThrottle {
			if now.Sub(v.lastSentAt) > throttleSweepRetention {
				delete(w.liveActivityThrottle, k)
			}
		}
		// Enforce a strict cap even under rapid bursts within the retention window.
		for len(w.liveActivityThrottle) >= maxThrottleEntries {
			var oldestKey string
			var oldestTime time.Time
			first := true
			for k, v := range w.liveActivityThrottle {
				if first || v.lastSentAt.Before(oldestTime) {
					oldestKey = k
					oldestTime = v.lastSentAt
					first = false
				}
			}
			if first {
				break
			}
			delete(w.liveActivityThrottle, oldestKey)
		}
	}
	w.liveActivityThrottle[phoneID] = liveActivityThrottleEntry{
		lastSentAt: now,
		lastState:  state,
		lastDigest: digest,
	}
}

func (w *Worker) clearThrottleEntry(phoneID string) {
	w.throttleMu.Lock()
	delete(w.liveActivityThrottle, phoneID)
	w.throttleMu.Unlock()
}

func isUrgentLiveActivityState(state string) bool {
	switch state {
	case "needs_you", "error", "waiting_quota", "done":
		return true
	default:
		return false
	}
}

func liveActivityStateDigest(cs LiveActivityContentState) string {
	raw, _ := json.Marshal(cs)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:8])
}

func clampInt(v, low, high int) int {
	if v < low {
		return low
	}
	if v > high {
		return high
	}
	return v
}
