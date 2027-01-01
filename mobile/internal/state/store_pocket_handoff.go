package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/deeplink"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
)

// OutboxKindQuickAsk identifies Quick-Talk utterances queued while the paired
// Mac host is asleep or offline, automatically drained to POST /quick-ask on reconnect.
const OutboxKindQuickAsk = "pocket_handoff.quick_ask"

// maxMemOutboxItems bounds in-memory fallback outbox slices when SQLite cache is not open.
const maxMemOutboxItems = 64

type quickAskOutboxPayload struct {
	TenantID     string    `json:"tenant_id"`
	Utterance    string    `json:"utterance"`
	Source       string    `json:"source"`
	QueuedAt     time.Time `json:"queued_at"`
	IncludeAudio bool      `json:"include_audio,omitempty"`
	TimeoutMs    int       `json:"timeout_ms,omitempty"`
}

type quickAskMemJob struct {
	IdempotencyKey string
	Payload        quickAskOutboxPayload
	Attempts       int
}

func classifyOutboxSendError(err error) error {
	if err == nil {
		return nil
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		// Treat non-retryable 4xx client rejections (except 408 and 429) as permanent
		// so a poison-pill item never blocks subsequent valid outbox entries.
		if apiErr.StatusCode >= 400 && apiErr.StatusCode < 500 &&
			apiErr.StatusCode != http.StatusRequestTimeout &&
			apiErr.StatusCode != http.StatusTooManyRequests {
			return cache.PermanentOutboxError(err)
		}
	}
	return err
}

// QuickAskQueuedItem describes one persisted offline Quick-Talk prompt waiting for Mac wake.
type QuickAskQueuedItem struct {
	IdempotencyKey string
	Utterance      string
	Source         string
	QueuedAt       time.Time
}

// SetPendingDeepLink validates and queues an incoming lingerx:// or linger:// deep link.
// Shell consumes it on the next unlocked UI frame so BiometricLocked is never bypassed.
func (s *AppStore) SetPendingDeepLink(rawURL string) bool {
	link, err := deeplink.Parse(rawURL)
	if err != nil {
		return false
	}
	s.mu.Lock()
	s.pendingDeepLink = link.RawURI
	s.mu.Unlock()
	s.notify()
	return true
}

// PeekPendingDeepLink returns the currently queued deep link without clearing it.
func (s *AppStore) PeekPendingDeepLink() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.pendingDeepLink
}

// ConsumePendingDeepLink atomically returns and clears the queued deep link.
func (s *AppStore) ConsumePendingDeepLink() string {
	s.mu.Lock()
	u := s.pendingDeepLink
	s.pendingDeepLink = ""
	s.mu.Unlock()
	return u
}

// SetOnQuickAskFlushed registers an optional callback notified when queued offline
// Quick-Talk utterances auto-flush upon Mac reconnect.
func (s *AppStore) SetOnQuickAskFlushed(fn func(count int)) {
	s.mu.Lock()
	s.onQuickAskFlushed = fn
	s.mu.Unlock()
}

// SetAndroidProgressNotifier configures the Android ongoing progress notification sink
// used by Pocket Handoff FCM data-only liveactivity payloads.
func (s *AppStore) SetAndroidProgressNotifier(n pushbridge.AndroidProgressNotifier) {
	if s.pushMgr != nil {
		s.pushMgr.SetAndroidProgressNotifier(n)
	}
}

// UpdateLiveHandoff applies a liveactivity push payload through pushbridge's
// HandoffProgressTracker and mirrors the active state into AppStore snapshots.
func (s *AppStore) UpdateLiveHandoff(payload pushbridge.LiveActivityPushPayload) *pushbridge.LiveHandoffState {
	if s.pushMgr != nil {
		active, applied := s.pushMgr.ApplyLiveActivity(payload)
		if !applied {
			return nil
		}
		s.setLiveHandoffState(active)
		return s.Snapshot().LiveHandoff
	}
	s.mu.RLock()
	_, allowed := s.authorizeLiveActivityLocked(payload)
	s.mu.RUnlock()
	if !allowed {
		return nil
	}
	candidate := &pushbridge.LiveHandoffState{
		Active:      payload.Event != pushbridge.LiveActivityEventEnd && (payload.ActiveCount > 0 || payload.NeedsYouCount > 0),
		Payload:     payload,
		DeepLinkURI: payload.DeepLinkURI(),
		UpdatedAt:   time.Now().UTC(),
	}
	if !candidate.Active {
		s.setLiveHandoffState(nil)
		return nil
	}
	s.setLiveHandoffState(candidate)
	return s.Snapshot().LiveHandoff
}

// ClearLiveHandoff dismisses any active Pocket Handoff live progress banner and
// cancels the matching Android ongoing progress notification.
func (s *AppStore) ClearLiveHandoff(hostID string) {
	if s.pushMgr != nil && s.pushMgr.HandoffTracker() != nil {
		s.pushMgr.HandoffTracker().Clear(hostID)
		next := s.pushMgr.HandoffTracker().Active()
		s.mu.Lock()
		if next == nil || !next.Active || !s.liveHandoffAllowedLocked(next) {
			s.liveHandoff = nil
		} else {
			cp := *next
			s.liveHandoff = &cp
		}
		s.mu.Unlock()
		s.notify()
		return
	}
	s.setLiveHandoffState(nil)
}

func (s *AppStore) authorizeLiveActivity(payload pushbridge.LiveActivityPushPayload) (uint64, bool) {
	stamp, ok := s.authorizeLiveActivitySession(payload)
	return stamp.WorkspaceGeneration, ok
}

func (s *AppStore) authorizeLiveActivitySession(payload pushbridge.LiveActivityPushPayload) (pushbridge.LiveActivitySessionStamp, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.authorizeLiveActivitySessionLocked(payload)
}

func (s *AppStore) authorizeLiveActivityLocked(payload pushbridge.LiveActivityPushPayload) (uint64, bool) {
	stamp, ok := s.authorizeLiveActivitySessionLocked(payload)
	return stamp.WorkspaceGeneration, ok
}

// SetNotificationPrivacyEpoch monotonically advances the producer notification privacy epoch
// stamped onto Android ongoing progress upserts and cancels.
func (s *AppStore) SetNotificationPrivacyEpoch(epoch uint64) {
	s.mu.Lock()
	advanced := epoch > s.notificationPrivacyEpoch
	if advanced {
		s.notificationPrivacyEpoch = epoch
		s.liveHandoff = nil
	}
	pushMgr := s.pushMgr
	s.mu.Unlock()
	if advanced && pushMgr != nil {
		pushMgr.ResetLiveActivityState()
	}
}

func (s *AppStore) authorizeLiveActivitySessionLocked(payload pushbridge.LiveActivityPushPayload) (pushbridge.LiveActivitySessionStamp, bool) {
	if s.biometricLocked || s.phase == PhaseExpired {
		return pushbridge.LiveActivitySessionStamp{}, false
	}
	session := s.outboxSessionLocked()
	if s.workspaceGen == 0 || session.Generation == 0 || session.Generation != s.workspaceGen ||
		session.Scope == "" || session.Scope != s.workspaceScope || !session.Verified {
		return pushbridge.LiveActivitySessionStamp{}, false
	}
	if s.cfg == nil {
		return pushbridge.LiveActivitySessionStamp{}, false
	}
	ah, ok := s.cfg.ActiveHost()
	if !ok || s.identityHostID != ah.ID || session.hostID != ah.ID {
		return pushbridge.LiveActivitySessionStamp{}, false
	}
	payloadHost := strings.TrimSpace(payload.HostID)
	if payloadHost == "" {
		return pushbridge.LiveActivitySessionStamp{}, false
	}
	stamp := pushbridge.LiveActivitySessionStamp{
		WorkspaceGeneration: session.Generation,
		WorkspaceScope:      session.Scope,
		HostProfileID:       ah.ID,
		PrivacyEpoch:        s.notificationPrivacyEpoch,
	}
	if ah.ID == payloadHost {
		return stamp, true
	}
	resolved := pushbridge.ResolveHostID(ah)
	if resolved != "" && strings.EqualFold(resolved, payloadHost) {
		return stamp, true
	}
	return pushbridge.LiveActivitySessionStamp{}, false
}

func (s *AppStore) liveHandoffAllowedLocked(next *pushbridge.LiveHandoffState) bool {
	if next == nil || !next.Active {
		return false
	}
	_, allowed := s.authorizeLiveActivityLocked(next.Payload)
	return allowed
}

func (s *AppStore) setLiveHandoffState(next *pushbridge.LiveHandoffState) {
	s.mu.Lock()
	if next == nil || !next.Active {
		s.liveHandoff = nil
		s.mu.Unlock()
		s.notify()
		return
	}
	if !s.liveHandoffAllowedLocked(next) {
		if s.liveHandoff != nil && !s.liveHandoffAllowedLocked(s.liveHandoff) {
			s.liveHandoff = nil
			s.mu.Unlock()
			s.notify()
			return
		}
		s.mu.Unlock()
		return
	}
	cp := *next
	s.liveHandoff = &cp
	s.mu.Unlock()
	s.notify()
}

// SyncLiveActivityGrant exchanges an iOS Live Activity token (`apns-la:<hex>`)
// or Android FCM fallback token with Relay and uploads the sealed grant via
// PUT /v0/me/phone/live-activity-grant.
func (s *AppStore) SyncLiveActivityGrant(
	ctx context.Context,
	tokenKind, rawToken, activityID string,
	handoffEnabled *bool,
) (api.PushGrantResponse, error) {
	if s.pushMgr == nil {
		return api.PushGrantResponse{}, errors.New("state: push bridge is unavailable")
	}
	if s.isWorkspaceContextStale(ctx) {
		return api.PushGrantResponse{}, context.Canceled
	}
	session, ah, ok := s.sessionWithHostFor(ctx)
	client := session.Client
	if !ok || client == nil || session.Scope == "" || session.Generation == 0 || !session.Verified {
		return api.PushGrantResponse{}, errors.New("state: no active host connected")
	}
	ctx, release := session.Bind(ctx)
	defer release()
	resp, err := s.pushMgr.SyncLiveActivityGrant(ctx, client, ah, i18n.ActiveLocale(), tokenKind, rawToken, activityID, handoffEnabled)
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.PushGrantResponse{}, context.Canceled
	}
	s.pushStatus = s.pushMgr.Status()
	s.mu.Unlock()
	s.notify()
	return resp, err
}

// ClearLiveActivityGrant clears one token_kind grant or all Live Activity grants
// (when tokenKind is empty) on the active host.
func (s *AppStore) ClearLiveActivityGrant(ctx context.Context, tokenKind string) error {
	if s.pushMgr == nil {
		return nil
	}
	if s.isWorkspaceContextStale(ctx) {
		return context.Canceled
	}
	session, _, ok := s.sessionWithHostFor(ctx)
	client := session.Client
	if !ok || client == nil || session.Scope == "" || session.Generation == 0 || !session.Verified {
		return errors.New("state: no active host connected")
	}
	ctx, release := session.Bind(ctx)
	defer release()
	err := s.pushMgr.ClearLiveActivityGrant(ctx, client, tokenKind)
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	s.pushStatus = s.pushMgr.Status()
	s.mu.Unlock()
	s.notify()
	return err
}

// SwitchHostByRelayOrID switches the active host asynchronously when hostID
// matches a different saved host's profile ID or 32-char Relay Host ID.
// It returns (true, targetProfileID) when an asynchronous host switch was
// started so callers can defer deep-link dispatch until the new host connects.
func (s *AppStore) SwitchHostByRelayOrID(ctx context.Context, hostID string) (bool, string) {
	target := strings.TrimSpace(hostID)
	if target == "" {
		return false, ""
	}
	lowerTarget := strings.ToLower(target)
	for _, host := range s.cfg.Hosts() {
		if host.ID == target || pushbridge.ResolveHostID(host) == lowerTarget {
			ah, hasActive := s.cfg.ActiveHost()
			if !hasActive || ah.ID != host.ID {
				go func(id string) {
					_ = s.ConnectHost(ctx, id)
				}(host.ID)
				return true, host.ID
			}
			return false, host.ID
		}
	}
	return false, ""
}

// QueueQuickAsk persists an offline Quick-Talk utterance into the SQLite outbox
// (in-memory only for stores without a data directory) so it drains
// automatically to POST /v0/tenants/{tenantId}/quick-ask when the Mac wakes.
func (s *AppStore) QueueQuickAsk(ctx context.Context, utterance, source string) (int, error) {
	return s.QueueQuickAskRequest(ctx, s.OutboxSession(), api.TenantQuickAskRequest{
		Utterance:      utterance,
		Source:         source,
		IdempotencyKey: fmt.Sprintf("quickask_%d", time.Now().UnixNano()),
	})
}

// QueueQuickAskRequest keeps the original request identity and parameters on ambiguous network failures.
func (s *AppStore) QueueQuickAskRequest(ctx context.Context, session OutboxSession, req api.TenantQuickAskRequest) (int, error) {
	if current := s.SessionFor(ctx); current.Generation != session.Generation || current.Cache != session.Cache || current.Scope != session.Scope {
		return 0, context.Canceled
	}
	utt := strings.TrimSpace(req.Utterance)
	ikey := req.IdempotencyKey
	if utt == "" {
		return 0, errors.New("state: quick-ask utterance is empty")
	}
	pl := quickAskOutboxPayload{
		TenantID:     session.TenantID,
		Utterance:    utt,
		Source:       api.NormalizeQuickAskSource(req.Source),
		IncludeAudio: req.IncludeAudio,
		TimeoutMs:    req.TimeoutMs,
		QueuedAt:     time.Now().UTC(),
	}
	cs := session.Cache
	var (
		curSession OutboxSession
		sameOwner  bool
	)
	if cs != nil {
		if session.TenantID == "" {
			return 0, errors.New("state: quick-ask tenant unavailable")
		}
		dbCtx, cancelDB, ctxErr := s.sameOwnerCacheContext(ctx, session, cs)
		if ctxErr != nil {
			return 0, ctxErr
		}
		defer cancelDB()
		if err := cs.EnqueueOutbox(dbCtx, ikey, OutboxKindQuickAsk, session.TenantID, pl); err != nil {
			return 0, err
		}
		s.mu.RLock()
		curSession, sameOwner = s.sameOfflineWorkspaceLocked(session, cs)
		s.mu.RUnlock()
		if sameOwner {
			s.refreshQuickAskCount(dbCtx)
		}
	} else {
		s.mu.Lock()
		if s.dataDir != "" || s.connGen != 0 || s.biometricLocked || session != s.outboxSessionLocked() {
			s.mu.Unlock()
			return 0, errors.New("state: offline storage unavailable")
		}
		if len(s.memQuickAsks) >= maxMemOutboxItems {
			s.memQuickAsks = append([]quickAskMemJob(nil), s.memQuickAsks[len(s.memQuickAsks)-maxMemOutboxItems+1:]...)
		}
		s.memQuickAsks = append(s.memQuickAsks, quickAskMemJob{
			IdempotencyKey: ikey,
			Payload:        pl,
		})
		s.mu.Unlock()
	}

	s.mu.RLock()
	total := s.pendingQuickAsks + len(s.memQuickAsks)
	s.mu.RUnlock()
	s.notify()
	if cs != nil && sameOwner && (!session.Online || !session.Verified || curSession.Generation != session.Generation) {
		s.scheduleLateOutboxDrainIfRecovered(cs, curSession.Scope, curSession.TenantID)
	}
	return total, nil
}

// PendingQuickAskItems returns a snapshot of queued Quick-Talk prompts waiting for Mac wake.
func (s *AppStore) PendingQuickAskItems(ctx context.Context) []QuickAskQueuedItem {
	var out []QuickAskQueuedItem
	session := s.SessionFor(ctx)
	if cs := session.Cache; cs != nil {
		if rows, err := cs.ListOutboxByKind(ctx, OutboxKindQuickAsk); err == nil {
			for _, row := range rows {
				var pl quickAskOutboxPayload
				if row.TargetID != session.TenantID || json.Unmarshal([]byte(row.PayloadJSON), &pl) != nil || pl.TenantID != session.TenantID {
					continue
				}
				out = append(out, QuickAskQueuedItem{
					IdempotencyKey: row.IdempotencyKey,
					Utterance:      pl.Utterance,
					Source:         pl.Source,
					QueuedAt:       pl.QueuedAt,
				})
			}
		}
	}
	s.mu.RLock()
	if session.Generation != s.workspaceGen || s.biometricLocked {
		s.mu.RUnlock()
		return nil
	}
	for _, job := range s.memQuickAsks {
		out = append(out, QuickAskQueuedItem{
			IdempotencyKey: job.IdempotencyKey,
			Utterance:      job.Payload.Utterance,
			Source:         job.Payload.Source,
			QueuedAt:       job.Payload.QueuedAt,
		})
	}
	s.mu.RUnlock()
	return out
}

// DrainQuickAskOutbox replays queued Quick-Talk utterances to POST /v0/tenants/{tenantId}/quick-ask
// once the Mac host is connected and reachable.
func (s *AppStore) DrainQuickAskOutbox(ctx context.Context) (int, error) {
	s.quickAskDrainMu.Lock()
	defer s.quickAskDrainMu.Unlock()

	session := s.ReplaySession(ctx)
	client := session.Client
	if client == nil || !session.Online || session.TenantID == "" {
		return 0, nil
	}

	ctx, release := session.Bind(ctx)
	defer release()
	sendOne := func(dCtx context.Context, ikey string, pl quickAskOutboxPayload) error {
		if s.OutboxSession() != session {
			return cache.ErrStopOutboxDrain
		}
		tid := strings.TrimSpace(pl.TenantID)
		if tid == "" {
			tid = session.TenantID
		}
		if tid == "" {
			return errors.New("state: missing tenant ID for quick-ask flush")
		}
		_, err := client.SubmitQuickAsk(dCtx, tid, api.TenantQuickAskRequest{
			Utterance:      pl.Utterance,
			Source:         api.NormalizeQuickAskSource(pl.Source),
			IncludeAudio:   pl.IncludeAudio,
			TimeoutMs:      pl.TimeoutMs,
			IdempotencyKey: ikey,
		})
		if !s.acceptReplayResult(session, err) {
			return cache.ErrStopOutboxDrain
		}
		return classifyOutboxSendError(err)
	}

	totalSent := 0
	var lastErr error
	if cs := session.Cache; cs != nil {
		sent, err := cs.DrainOutboxForTarget(ctx, OutboxKindQuickAsk, session.TenantID, func(dCtx context.Context, item cache.OutboxItem) error {
			var pl quickAskOutboxPayload
			if uErr := json.Unmarshal([]byte(item.PayloadJSON), &pl); uErr != nil {
				return cache.PermanentOutboxError(uErr)
			}
			if pl.TenantID != session.TenantID {
				return cache.ErrSkipOutboxItem
			}
			return sendOne(dCtx, item.IdempotencyKey, pl)
		})
		totalSent += sent
		s.refreshQuickAskCount(ctx)
		if err != nil {
			lastErr = err
			if !errors.Is(err, cache.ErrPermanentOutboxFailure) {
				s.notify()
				return totalSent, err
			}
		}
	}

	s.mu.Lock()
	mem := append([]quickAskMemJob(nil), s.memQuickAsks...)
	s.mu.Unlock()
	removeMemJob := func(ikey string) {
		s.mu.Lock()
		filtered := s.memQuickAsks[:0]
		for _, cur := range s.memQuickAsks {
			if cur.IdempotencyKey != ikey {
				filtered = append(filtered, cur)
			}
		}
		s.memQuickAsks = filtered
		s.mu.Unlock()
	}
	for _, job := range mem {
		if ctx.Err() != nil {
			lastErr = ctx.Err()
			break
		}
		if err := sendOne(ctx, job.IdempotencyKey, job.Payload); err != nil {
			if errors.Is(err, cache.ErrPermanentOutboxFailure) || job.Attempts+1 >= cache.MaxOutboxAttempts {
				removeMemJob(job.IdempotencyKey)
				lastErr = err
				continue
			}
			s.mu.Lock()
			for i := range s.memQuickAsks {
				if s.memQuickAsks[i].IdempotencyKey == job.IdempotencyKey {
					s.memQuickAsks[i].Attempts++
					break
				}
			}
			s.mu.Unlock()
			s.notify()
			return totalSent, err
		}
		totalSent++
		removeMemJob(job.IdempotencyKey)
	}

	if totalSent > 0 {
		s.mu.Lock()
		if s.workspaceGen != session.Generation {
			s.mu.Unlock()
			return totalSent, lastErr
		}
		onFlushed := s.onQuickAskFlushed
		s.statusMessage = i18n.Tf("quicktalk.toast_flushed", map[string]any{"count": totalSent})
		s.mu.Unlock()
		if onFlushed != nil {
			onFlushed(totalSent)
		}
		s.notify()
	} else if lastErr != nil {
		s.notify()
	}
	return totalSent, lastErr
}

func (s *AppStore) refreshQuickAskCount(ctx context.Context) {
	s.mu.RLock()
	cs := sessionFor(ctx, s.outboxSessionLocked()).Cache
	if cs == nil {
		s.mu.RUnlock()
		return
	}
	statsGuard := s.snapshotCacheStatsGuardLocked(cs)
	s.mu.RUnlock()
	items, err := cs.ListOutboxByKind(ctx, OutboxKindQuickAsk)
	if err != nil {
		return
	}
	st, stErr := cs.Stats(ctx)
	s.mu.Lock()
	if s.isCacheStatsGuardCurrentLocked(statsGuard) {
		s.pendingQuickAsks = countQuickAsks(items, s.tenantID)
		if stErr == nil {
			s.applyCacheStatsIfCurrentLocked(statsGuard, st)
		}
	}
	s.mu.Unlock()
}

func countQuickAsks(items []cache.OutboxItem, tenantID string) int {
	n := 0
	for _, item := range items {
		var pl quickAskOutboxPayload
		if tenantID != "" && item.TargetID == tenantID && json.Unmarshal([]byte(item.PayloadJSON), &pl) == nil && pl.TenantID == tenantID {
			n++
		}
	}
	return n
}
