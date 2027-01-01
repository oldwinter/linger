// Package mobilepush tells Paired Phones about Messages that need the Human,
// the way agent products do: once when an Agent's turn in a chat ends, not
// for every message, and at once for a decision the Human must make. A reply
// waits ReplyDelay; it is skipped when a later Agent message supersedes it,
// when the Human has read it, or when they are looking at the Room on any
// device. A database trigger enqueues one job per published Message in the
// transaction that publishes it. docs/mobile.md describes the Push Service.
package mobilepush

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/notificationprefs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Queue runs push jobs; the trigger in migration 00903 names it.
const Queue = "mobile"

// Args names one published Message's room event.
type Args struct {
	EventID  string `json:"event_id"`
	TenantID string `json:"tenant_id"`
}

// Kind is the job kind the trigger inserts.
func (Args) Kind() string { return "mobile.push" }

// InsertOpts matches what the trigger inserts.
func (Args) InsertOpts() river.InsertOpts { return river.InsertOpts{Queue: Queue, MaxAttempts: 5} }

// Kinds of push a phone may receive; docs/mobile.md lists their alert text.
const (
	KindMessage         = "message"
	KindDecision        = "decision"
	KindVerification    = "verification"
	KindTerminalBlocked = "terminal_blocked"
	KindLiveActivity    = "liveactivity"
)

// Store supplies the database queries used by Worker, TerminalBlockedWorker,
// and VerificationAlerts.
type Store interface {
	GetMobilePushMessage(ctx context.Context, eventID string) (store.GetMobilePushMessageRow, error)
	GetMobilePushFailedRun(ctx context.Context, runID string) (store.GetMobilePushFailedRunRow, error)
	ListPushTargetsForRoom(ctx context.Context, arg store.ListPushTargetsForRoomParams) ([]store.ListPushTargetsForRoomRow, error)
	ClearPairedPhonePushGrant(ctx context.Context, arg store.ClearPairedPhonePushGrantParams) error
	GetBrowserTakeoverAlertRoom(ctx context.Context, runID string) (store.GetBrowserTakeoverAlertRoomRow, error)
	ListBrowserTakeoverRuns(ctx context.Context, arg store.ListBrowserTakeoverRunsParams) ([]store.ListBrowserTakeoverRunsRow, error)
}

// BlockedTerminalEvent describes a herdr-core coding terminal waiting on Human input.
type BlockedTerminalEvent struct {
	TenantID   string `json:"tenant_id"`
	RoomID     string `json:"room_id,omitempty"`
	TerminalID string `json:"terminal_id"`
	EventID    string `json:"event_id,omitempty"`
	Turn       string `json:"turn,omitempty"`
}

// TerminalBlockedArgs is the River job payload for a blocked herdr-core terminal alert.
type TerminalBlockedArgs struct {
	TenantID   string `json:"tenant_id"`
	RoomID     string `json:"room_id,omitempty"`
	TerminalID string `json:"terminal_id"`
	EventID    string `json:"event_id,omitempty"`
	Turn       string `json:"turn,omitempty"`
}

// Kind identifies the River job kind for blocked terminal alerts.
func (TerminalBlockedArgs) Kind() string { return "mobile.push.terminal_blocked" }

// InsertOpts places blocked terminal push jobs onto the mobile push queue.
func (TerminalBlockedArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: Queue, MaxAttempts: 5}
}

// TerminalBlockedWorker dispatches push alerts for blocked herdr-core terminals.
type TerminalBlockedWorker struct {
	river.WorkerDefaults[TerminalBlockedArgs]
	parent *Worker
}

// Timeout bounds one blocked-terminal delivery round.
func (*TerminalBlockedWorker) Timeout(*river.Job[TerminalBlockedArgs]) time.Duration {
	return 30 * time.Second
}

// Work delivers a blocked-terminal alert to every phone with an active push grant.
func (tw *TerminalBlockedWorker) Work(ctx context.Context, job *river.Job[TerminalBlockedArgs]) error {
	var roundKey string
	if job != nil && job.JobRow != nil && job.ID > 0 {
		roundKey = fmt.Sprintf("tb:job:%d", job.ID)
	}
	return tw.parent.notifyBlockedTerminal(ctx, BlockedTerminalEvent{
		TenantID:   job.Args.TenantID,
		RoomID:     job.Args.RoomID,
		TerminalID: job.Args.TerminalID,
		EventID:    job.Args.EventID,
		Turn:       job.Args.Turn,
	}, roundKey)
}

// Handle tells the phone what to open; it names no content.
type Handle struct {
	HostID     string `json:"host_id"`
	RoomID     string `json:"room_id"`
	EventID    string `json:"event_id"`
	DecisionID string `json:"decision_id,omitempty"`
}

type sendRequest struct {
	Grant        string               `json:"grant"`
	Kind         string               `json:"kind"`
	Handle       Handle               `json:"handle"`
	LiveActivity *LiveActivityPayload `json:"live_activity,omitempty"`
	Ciphertext   string               `json:"ciphertext,omitempty"`
}

// ReplyDelay is how long a finished reply waits before it may alert, so a
// Human who reads it in that time is not alerted and a turn's later messages
// replace it. RunGrace bounds how long a reply waits for a still-working Agent.
const (
	ReplyDelay           = 10 * time.Second
	runRecheck           = 30 * time.Second
	RunGrace             = 10 * time.Minute
	maxRetryDedupEntries = 4096
	retryDedupTTL        = 30 * time.Minute
)

type retryDedupEntry struct {
	updatedAt time.Time
	delivered map[string]struct{}
}

// Presence reports whether an Account looked at the Room on any device
// within the last half minute.
type Presence func(accountID, roomID string) bool

// SubsessionPreferenceReader reads whether an Account opted in to notifications
// for agent-spawned background sub-session completions and failures.
type SubsessionPreferenceReader interface {
	SubsessionCompletionNotificationsEnabled(accountID string) bool
}

// Worker works push jobs.
type Worker struct {
	river.WorkerDefaults[Args]
	queries               Store
	liveActivityStore     LiveActivityStore
	notificationPrefs     SubsessionPreferenceReader
	hostID                string
	hostName              string
	defaultPushServiceURL string
	client                *http.Client
	logger                *slog.Logger
	present               Presence
	now                   func() time.Time
	staticDH              StaticDH

	throttleMu               sync.Mutex
	liveActivityMinUpdateGap time.Duration
	liveActivityThrottle     map[string]liveActivityThrottleEntry

	retryDedupMu   sync.Mutex
	retryDelivered map[string]retryDedupEntry
}

// NewWorker builds the worker. hostID names this computer to the phone;
// present may be nil, which counts nobody as present.
func NewWorker(pool *pgxpool.Pool, hostID string, client *http.Client, logger *slog.Logger, present Presence) *Worker {
	return NewWorkerWithStore(store.New(pool), hostID, client, logger, present)
}

// NewWorkerWithStore builds the worker backed by a custom Store implementation.
func NewWorkerWithStore(queries Store, hostID string, client *http.Client, logger *slog.Logger, present Presence) *Worker {
	if present == nil {
		present = func(string, string) bool { return false }
	}
	if logger == nil {
		logger = slog.Default()
	}
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	laStore, _ := queries.(LiveActivityStore)
	return &Worker{
		queries:                  queries,
		liveActivityStore:        laStore,
		hostID:                   hostID,
		client:                   client,
		logger:                   logger,
		present:                  present,
		now:                      time.Now,
		liveActivityMinUpdateGap: DefaultLiveActivityMinUpdateGap,
		liveActivityThrottle:     make(map[string]liveActivityThrottleEntry),
		retryDelivered:           make(map[string]retryDedupEntry),
	}
}

// SetDefaultPushServiceURL configures the fallback HTTPS Push Service URL used
// for phones that registered a Live Activity grant without a primary push grant.
func (w *Worker) SetDefaultPushServiceURL(serviceURL string) *Worker {
	w.defaultPushServiceURL = strings.TrimSpace(serviceURL)
	return w
}

// SetHostName configures the default sanitized host display name sent in
// Live Activity start attributes when a job does not supply one.
func (w *Worker) SetHostName(hostName string) *Worker {
	w.hostName = SanitizeLiveActivityLabel(hostName)
	return w
}

// SetNotificationPreferences attaches the per-Account notification preference
// store so mobile push honors the same sub-session quiet policy as desktop and
// web notifications.
func (w *Worker) SetNotificationPreferences(prefs SubsessionPreferenceReader) *Worker {
	w.notificationPrefs = prefs
	return w
}

// SetStaticDH installs the computer's static X25519 DH oracle used to seal
// optional end-to-end encrypted lock-screen preview envelopes.
func (w *Worker) SetStaticDH(dh StaticDH) {
	w.staticDH = dh
}

// AddWorker registers the message/decision, milestone, blocked-terminal, and
// Live Activity push jobs and their shared queue.
func AddWorker(workers *river.Workers, queues map[string]river.QueueConfig, worker *Worker) {
	queues[Queue] = river.QueueConfig{MaxWorkers: 2}
	river.AddWorker(workers, worker)
	river.AddWorker(workers, worker.MilestoneWorker())
	river.AddWorker(workers, &TerminalBlockedWorker{parent: worker})
	river.AddWorker(workers, &LiveActivityWorker{parent: worker})
}

// Timeout bounds one delivery round to every phone.
func (w *Worker) Timeout(*river.Job[Args]) time.Duration { return 30 * time.Second }

// Work sends the alert a Message qualifies for to every phone that wants it.
// A phone whose Push Service refused its grant loses the grant; transient
// failures retry only the unfinished phones while skipping targets already
// delivered in an earlier attempt of the same round.
func (w *Worker) Work(ctx context.Context, job *river.Job[Args]) error {
	var jobRoundKey string
	if job != nil && job.JobRow != nil && job.ID > 0 {
		jobRoundKey = fmt.Sprintf("msg:job:%d", job.ID)
	}
	facts, err := w.queries.GetMobilePushMessage(ctx, job.Args.EventID)
	if errors.Is(err, pgx.ErrNoRows) {
		w.clearRetryDelivered(jobRoundKey)
		return nil
	}
	if err != nil {
		return fmt.Errorf("read pushed message: %w", err)
	}
	now := w.currentTime()
	if facts.HasDecision && len(facts.DeciderActorIds) == 0 {
		w.clearRetryDelivered(jobRoundKey)
		return nil
	}
	if len(facts.DeciderActorIds) == 0 {
		if !facts.FromAgent || facts.MessageKind != "conversation" || facts.Continues || facts.Superseded || facts.MeetingSummaryReady {
			w.clearRetryDelivered(jobRoundKey)
			return nil
		}
		age := now.Sub(facts.OccurredAt.Time)
		if age < ReplyDelay {
			return river.JobSnooze(ReplyDelay - age)
		}
		// The turn is not over while its Agent still works, unless it has
		// worked for so long that the Human should hear about this reply.
		if facts.RunActive && age < RunGrace {
			return river.JobSnooze(runRecheck)
		}
	}
	roundKey := jobRoundKey
	if roundKey == "" && job != nil && job.Args.EventID != "" {
		roundKey = fmt.Sprintf("msg:evt:%s", job.Args.EventID)
	}
	return w.deliver(ctx, facts, roundKey, now)
}

func (w *Worker) deliver(ctx context.Context, facts store.GetMobilePushMessageRow, roundKey string, now time.Time) error {
	targets, err := w.queries.ListPushTargetsForRoom(ctx, store.ListPushTargetsForRoomParams{TenantID: facts.TenantID, RoomID: facts.RoomID})
	if err != nil {
		return fmt.Errorf("list push targets: %w", err)
	}
	if roundKey == "" && facts.EventID != "" {
		roundKey = fmt.Sprintf("msg:evt:%s", facts.EventID)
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
		// Fail open when no preference reader is wired so an unwired worker
		// cannot silently drop notifications for an opted-in Account.
		subsessionEnabled := true
		if w.notificationPrefs != nil {
			subsessionEnabled = w.notificationPrefs.SubsessionCompletionNotificationsEnabled(target.AccountID)
		}
		kind := ClassifyWithPolicy(facts, target, subsessionEnabled)
		if kind == "" || (!target.PushWhenActive && w.present(target.AccountID, facts.RoomID)) {
			continue
		}
		targetKey := target.ID + ":" + kind
		if _, alreadyDone := priorDone[targetKey]; alreadyDone {
			if w.logger != nil {
				w.logger.Debug("mobile.push_retry_deduped", "phone_id", target.ID, "kind", kind)
			}
			continue
		}
		handle := Handle{HostID: w.hostID, RoomID: facts.RoomID, EventID: facts.EventID}
		preview := BuildMessagePreview(facts, target, kind)
		if err := w.deliverToTarget(ctx, target, handle, kind, preview); err != nil {
			failed = errors.Join(failed, err)
		} else {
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

// NotifyBlockedTerminal dispatches a push notification to every approved phone
// in ev.TenantID whose push grant is active and decision alerts are enabled.
// When an older Push Service rejects KindTerminalBlocked with HTTP 400, it
// transparently falls back to KindDecision so the Human is still notified.
func (w *Worker) NotifyBlockedTerminal(ctx context.Context, ev BlockedTerminalEvent) error {
	return w.notifyBlockedTerminal(ctx, ev, "")
}

func (w *Worker) notifyBlockedTerminal(ctx context.Context, ev BlockedTerminalEvent, roundKey string) error {
	if strings.TrimSpace(ev.TenantID) == "" {
		w.clearRetryDelivered(roundKey)
		return nil
	}
	targets, err := w.queries.ListPushTargetsForRoom(ctx, store.ListPushTargetsForRoomParams{
		TenantID: ev.TenantID,
		RoomID:   ev.RoomID,
	})
	if err != nil {
		return fmt.Errorf("list push targets for blocked terminal: %w", err)
	}
	roomHandle := SanitizeHandleID(ev.RoomID, "needs_you")
	rawEvent := strings.TrimSpace(ev.EventID)
	if rawEvent == "" {
		rawEvent = strings.TrimSpace(ev.TerminalID)
	}
	eventHandle := SanitizeHandleID(rawEvent, "terminal")
	if roundKey == "" {
		roundKey = fmt.Sprintf("tb:evt:%s:%s:%s:%s", ev.TenantID, roomHandle, eventHandle, strings.ToLower(strings.TrimSpace(ev.Turn)))
	}
	now := w.currentTime()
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
		kind := ClassifyBlockedTerminal(ev, target)
		if kind == "" {
			continue
		}
		if ev.RoomID != "" && !target.PushWhenActive && w.present(target.AccountID, ev.RoomID) {
			continue
		}
		targetKey := target.ID
		if _, alreadyDone := priorDone[targetKey]; alreadyDone {
			if w.logger != nil {
				w.logger.Debug("mobile.push_retry_deduped", "phone_id", target.ID, "kind", kind)
			}
			continue
		}
		request := sendRequest{
			Grant: target.PushGrant,
			Kind:  kind,
			Handle: Handle{
				HostID:  w.hostID,
				RoomID:  roomHandle,
				EventID: eventHandle,
			},
		}
		status, err := w.send(ctx, target.PushServiceUrl, request)
		if err == nil && status == http.StatusBadRequest && request.Kind == KindTerminalBlocked {
			// Fall back to KindDecision for older Push Service deployments.
			request.Kind = KindDecision
			status, err = w.send(ctx, target.PushServiceUrl, request)
		}
		switch {
		case err != nil:
			failed = errors.Join(failed, err)
		case status == http.StatusGone || status == http.StatusUnauthorized:
			if clearErr := w.dropGrant(ctx, target, status); clearErr != nil {
				failed = errors.Join(failed, clearErr)
			} else {
				markDone(targetKey)
			}
		case status == http.StatusTooManyRequests:
			markDone(targetKey)
			w.logger.Info("mobile.push_rate_limited", "phone_id", target.ID)
		case status >= 300:
			failed = errors.Join(failed, fmt.Errorf("push service answered %d", status))
		default:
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

func (w *Worker) currentTime() time.Time {
	if w != nil && w.now != nil {
		return w.now()
	}
	return time.Now()
}

func (w *Worker) retryDeliveredSnapshot(roundKey string, now time.Time) map[string]struct{} {
	if roundKey == "" {
		return nil
	}
	w.retryDedupMu.Lock()
	defer w.retryDedupMu.Unlock()
	entry, ok := w.retryDelivered[roundKey]
	if !ok {
		return nil
	}
	if now.Sub(entry.updatedAt) > retryDedupTTL {
		delete(w.retryDelivered, roundKey)
		return nil
	}
	if len(entry.delivered) == 0 {
		return nil
	}
	snap := make(map[string]struct{}, len(entry.delivered))
	for k := range entry.delivered {
		snap[k] = struct{}{}
	}
	return snap
}

func (w *Worker) recordRetryDelivered(roundKey string, done map[string]struct{}, now time.Time) {
	if roundKey == "" || len(done) == 0 {
		return
	}
	w.retryDedupMu.Lock()
	defer w.retryDedupMu.Unlock()
	if w.retryDelivered == nil {
		w.retryDelivered = make(map[string]retryDedupEntry)
	}
	existing, exists := w.retryDelivered[roundKey]
	if exists && now.Sub(existing.updatedAt) > retryDedupTTL {
		delete(w.retryDelivered, roundKey)
		exists = false
	}
	if !exists && len(w.retryDelivered) >= maxRetryDedupEntries {
		for k, v := range w.retryDelivered {
			if now.Sub(v.updatedAt) > retryDedupTTL {
				delete(w.retryDelivered, k)
			}
		}
		for len(w.retryDelivered) >= maxRetryDedupEntries {
			var oldestKey string
			var oldestTime time.Time
			first := true
			for k, v := range w.retryDelivered {
				if first || v.updatedAt.Before(oldestTime) {
					oldestKey = k
					oldestTime = v.updatedAt
					first = false
				}
			}
			if first {
				break
			}
			delete(w.retryDelivered, oldestKey)
		}
	}
	merged := make(map[string]struct{}, len(existing.delivered)+len(done))
	if exists {
		for k := range existing.delivered {
			merged[k] = struct{}{}
		}
	}
	for k := range done {
		merged[k] = struct{}{}
	}
	w.retryDelivered[roundKey] = retryDedupEntry{
		updatedAt: now,
		delivered: merged,
	}
}

func (w *Worker) clearRetryDelivered(roundKey string) {
	if roundKey == "" {
		return
	}
	w.retryDedupMu.Lock()
	delete(w.retryDelivered, roundKey)
	w.retryDedupMu.Unlock()
}

func mergeRetryDelivered(prior, newly map[string]struct{}) map[string]struct{} {
	if len(prior) == 0 && len(newly) == 0 {
		return nil
	}
	merged := make(map[string]struct{}, len(prior)+len(newly))
	for k := range prior {
		merged[k] = struct{}{}
	}
	for k := range newly {
		merged[k] = struct{}{}
	}
	return merged
}

// ClassifyBlockedTerminal returns KindTerminalBlocked when target has an active
// push grant, decision/approval alerts enabled, and the terminal is blocked.
func ClassifyBlockedTerminal(ev BlockedTerminalEvent, target store.ListPushTargetsForRoomRow) string {
	if !target.PushDecisions || strings.TrimSpace(target.PushGrant) == "" || strings.TrimSpace(target.PushServiceUrl) == "" {
		return ""
	}
	turn := strings.ToLower(strings.TrimSpace(ev.Turn))
	if turn != "" && turn != "blocked" && turn != "waiting" && turn != "needs_input" {
		return ""
	}
	return KindTerminalBlocked
}

// SanitizeHandleID maps an arbitrary identifier onto the Push Service's strict
// [A-Za-z0-9_-]{1,128} handle format, returning fallback if empty.
func SanitizeHandleID(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fallback
	}
	var b strings.Builder
	b.Grow(min(len(trimmed), 128))
	for i := 0; i < len(trimmed) && b.Len() < 128; i++ {
		ch := trimmed[i]
		isAlphaNum := (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')
		if isAlphaNum || ch == '_' || ch == '-' {
			b.WriteByte(ch)
		} else {
			b.WriteByte('_')
		}
	}
	out := b.String()
	if out == "" {
		return fallback
	}
	return out
}

func (w *Worker) deliverToTarget(ctx context.Context, target store.ListPushTargetsForRoomRow, handle Handle, kind string, preview PreviewPayload) error {
	request := sendRequest{Grant: target.PushGrant, Kind: kind, Handle: handle}
	if len(target.PushPublicKey) > 0 && w.staticDH != nil {
		ct, sealErr := SealPreview(w.staticDH, target.PushPublicKey, handle, kind, preview)
		if sealErr != nil {
			if w.logger != nil {
				w.logger.Warn("mobile.push_preview_seal_failed", "phone_id", target.ID, "error", sealErr)
			}
		} else {
			request.Ciphertext = ct
		}
	}
	status, err := w.send(ctx, target.PushServiceUrl, request)
	switch {
	case err != nil:
		return err
	case status == http.StatusGone || status == http.StatusUnauthorized:
		return w.dropGrant(ctx, target, status)
	case status == http.StatusTooManyRequests:
		// The phone's quota is spent; the alert is dropped, not retried.
		w.logger.Info("mobile.push_rate_limited", "phone_id", target.ID)
		return nil
	case status >= 300:
		return fmt.Errorf("push service answered %d", status)
	default:
		return nil
	}
}

func (w *Worker) dropGrant(ctx context.Context, target store.ListPushTargetsForRoomRow, status int) error {
	err := w.queries.ClearPairedPhonePushGrant(ctx, store.ClearPairedPhonePushGrantParams{ID: target.ID, PushGrant: pgtype.Text{String: target.PushGrant, Valid: true}})
	w.logger.Info("mobile.push_grant_dropped", "phone_id", target.ID, "status", status)
	return err
}

// Classify decides which alert, if any, one phone gets for a Message using the
// default quiet sub-session preference (off): a pending blocking decision
// outranks a reply and bypasses per-Room mute, and non-blocking or
// already-settled decision cards never fall through to reply alerts. A finished
// reply alerts in the Human's direct chat with an Agent, or in a collaboration
// Room/Thread according to the effective group mode (per-Room override falling
// back to the phone's global push_group_mode), and only while unread.
func Classify(facts store.GetMobilePushMessageRow, target store.ListPushTargetsForRoomRow) string {
	return ClassifyWithPolicy(facts, target, false)
}

// ClassifyWithPolicy decides which alert, if any, one phone gets for a Message:
// pending decisions and question cards always bypass sub-session quiet mode,
// while ordinary replies from explicitly agent-spawned background sub-sessions
// stay quiet unless subsessionCompletionNotifications is enabled. Unknown and
// user-initiated origins fail open so alerts are never missed.
func ClassifyWithPolicy(facts store.GetMobilePushMessageRow, target store.ListPushTargetsForRoomRow, subsessionCompletionNotifications bool) string {
	switch {
	case len(facts.DeciderActorIds) > 0:
		// Decisions/approvals/question cards always bypass sub-session quiet mode.
		if target.PushDecisions && slices.Contains(facts.DeciderActorIds, target.HumanActorID) {
			return KindDecision
		}
		return ""
	case facts.HasDecision:
		return ""
	case !facts.FromAgent || facts.MessageKind != "conversation" || facts.Continues || facts.MeetingSummaryReady:
		return ""
	case !target.PushReplies || target.ReadThroughRoomSeq >= facts.RoomSeq:
		return ""
	}
	if strings.TrimSpace(facts.SubsessionOrigin) != "" {
		origin := notificationprefs.NormalizeOrigin(facts.SubsessionOrigin)
		decision := notificationprefs.EvaluateSubsessionNotification(origin, notificationprefs.EventCompletion, subsessionCompletionNotifications)
		if decision.Suppress {
			return ""
		}
	}
	switch {
	case facts.DirectHumanActorID != "":
		if facts.FromDirectAgent && facts.DirectHumanActorID == target.HumanActorID {
			return KindMessage
		}
		return ""
	default:
		mode := effectiveGroupPushMode(target)
		switch mode {
		case "all":
			return KindMessage
		case "mentions":
			if slices.Contains(facts.MentionedActorIds, target.HumanActorID) ||
				slices.Contains(facts.RepliedActorIds, target.HumanActorID) {
				return KindMessage
			}
			return ""
		default:
			return ""
		}
	}
}

func effectiveGroupPushMode(target store.ListPushTargetsForRoomRow) string {
	if target.RoomPushMode != "" {
		return target.RoomPushMode
	}
	if target.PushGroupMode != "" {
		return target.PushGroupMode
	}
	return "mentions"
}

func (w *Worker) send(ctx context.Context, serviceURL string, request sendRequest) (int, error) {
	if !strings.HasPrefix(serviceURL, "https://") {
		return 0, errors.New("push service URL is not https")
	}
	body, err := json.Marshal(request)
	if err != nil {
		return 0, err
	}
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(serviceURL, "/")+"/v1/push/send", bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	httpRequest.Header.Set("Content-Type", "application/json")
	response, err := w.client.Do(httpRequest)
	if err != nil {
		return 0, fmt.Errorf("call push service: %w", err)
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64<<10))
	return response.StatusCode, nil
}
