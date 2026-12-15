package reminder

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Listener polling runs entirely on River: a maintenance sweep enqueues one
// poll job per due binding and external-queue workers do the provider reads.
// poll_cursor is a JSON object owned by each source; an empty cursor means
// bootstrap (establish position, deliver nothing).
const (
	listenerPollKind  = "listener.poll"
	listenerSweepKind = "listener.sweep"

	listenerMaxAttempts   = 4
	listenerErrorBackoff  = 60 // seconds added to the interval after a failed poll
	listenerPollGridGuard = 30 * time.Second
	// maxRateLimitBackoff bounds upstream Retry-After headers so a malformed or
	// extreme provider header cannot silence a listener for days or years.
	maxRateLimitBackoff = time.Hour
	// maxListenerPollEnqueuePerSweep bounds one sweep transaction so a large
	// downtime backlog drains across sweeps without holding a single long tx.
	maxListenerPollEnqueuePerSweep = 500
	// maxEventsPerPoll caps the events one poll routes; the rest wait in the
	// cursor for the next poll.
	maxEventsPerPoll = 25
	// maxPendingEventsPerCursor bounds queued events persisted inside poll_cursor
	// so a pathological provider burst cannot bloat the cursor row unboundedly.
	maxPendingEventsPerCursor = 1000
)

type pollCursor struct {
	Grant     *GrantReference     `json:"grant,omitempty"`
	V         string              `json:"v,omitempty"`
	PageToken string              `json:"page_token,omitempty"`
	Newest    string              `json:"newest,omitempty"`
	Slack     *slackPollCursor    `json:"slack,omitempty"`
	SlackAux  *slackAuxPollCursor `json:"slack_aux,omitempty"`
	Channels  map[string]string   `json:"channels,omitempty"`
	Pending   []ListenerEvent     `json:"pending,omitempty"`
}

// Slack commits one channel page per poll so a later rate limit cannot discard
// earlier work. The channel checkpoint advances only after its last page.
type slackPollCursor struct {
	ChannelID string `json:"channel_id"`
	PageToken string `json:"page_token,omitempty"`
	Newest    string `json:"newest,omitempty"`
}

// slackAuxPollCursor maintains independent pull cursors for Slack reactions
// added to historical messages and normal (non-broadcast) thread replies so
// advancing cursor.Channels never causes delayed reactions or thread replies
// to be missed or replayed.
type slackAuxPollCursor struct {
	ChannelID            string                       `json:"channel_id,omitempty"`
	BootstrappedChannels map[string]bool              `json:"bootstrapped_channels,omitempty"`
	ThreadCursors        map[string]map[string]string `json:"thread_cursors,omitempty"`
	SeenReactions        map[string]bool              `json:"seen_reactions,omitempty"`
	TrackedMessages      map[string][]string          `json:"tracked_messages,omitempty"`
}

func cloneSlackAuxCursor(src *slackAuxPollCursor) *slackAuxPollCursor {
	if src == nil {
		return nil
	}
	dst := &slackAuxPollCursor{
		ChannelID:            src.ChannelID,
		BootstrappedChannels: maps.Clone(src.BootstrappedChannels),
		SeenReactions:        maps.Clone(src.SeenReactions),
	}
	if src.ThreadCursors != nil {
		dst.ThreadCursors = make(map[string]map[string]string, len(src.ThreadCursors))
		for ch, threads := range src.ThreadCursors {
			dst.ThreadCursors[ch] = maps.Clone(threads)
		}
	}
	if src.TrackedMessages != nil {
		dst.TrackedMessages = make(map[string][]string, len(src.TrackedMessages))
		for ch, msgs := range src.TrackedMessages {
			dst.TrackedMessages[ch] = slices.Clone(msgs)
		}
	}
	return dst
}

func decodePollCursor(raw pgtype.Text) pollCursor {
	var cursor pollCursor
	if raw.Valid && raw.String != "" {
		_ = json.Unmarshal([]byte(raw.String), &cursor)
	}
	return cursor
}

func (c pollCursor) encode() (pgtype.Text, error) {
	payload, err := json.Marshal(c)
	if err != nil {
		return pgtype.Text{}, err
	}
	return pgtype.Text{String: string(payload), Valid: true}, nil
}

func (c pollCursor) bootstrapped() bool {
	return c.V != "" || len(c.Channels) > 0
}

type PollArgs struct {
	BindingID string `json:"binding_id"`
}

func (PollArgs) Kind() string { return listenerPollKind }
func (PollArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueExternal, MaxAttempts: listenerMaxAttempts, UniqueOpts: jobs.UniqueUnfinished}
}

type SweepArgs struct{}

func (SweepArgs) Kind() string { return listenerSweepKind }
func (SweepArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{Queue: jobs.QueueMaintenance, MaxAttempts: 1, UniqueOpts: jobs.UniqueUnfinished}
}

// AddListenerJobWorkers registers listener workers next to AddJobWorkers. Every
// listener Routine is AnotherMe's app listener, so router takes all new events.
// While configured reports false, the sweep enqueues no poll and a poll returns
// without calling Composio.
func AddListenerJobWorkers(workers *river.Workers, service *Service, provider *composio.Client, router EventRouter, logger *slog.Logger, configured func() bool) {
	if logger == nil {
		logger = slog.Default()
	}
	jobs.AddWorkerWhen[PollArgs](workers, configured, &pollWorker{service: service, provider: provider, router: router, logger: logger})
	jobs.AddWorkerWhen[SweepArgs](workers, configured, &sweepWorker{service: service})
}

type sweepWorker struct {
	river.WorkerDefaults[SweepArgs]
	service *Service
}

func (*sweepWorker) Timeout(*river.Job[SweepArgs]) time.Duration { return jobs.SweepTimeout }

// Work deletes the listener Routines whose connection or grant went away, then
// enqueues one poll for every due binding of an enabled Routine.
func (w *sweepWorker) Work(ctx context.Context, job *river.Job[SweepArgs]) error {
	tx, err := w.service.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	if err := deleteInvalidListenersTx(ctx, queries); err != nil {
		return err
	}
	rows, err := queries.ListDueListenerPolls(ctx)
	if err != nil {
		return err
	}
	enqueued := 0
	for _, row := range rows {
		if !row.RoutineEnabled {
			continue
		}
		if enqueued >= maxListenerPollEnqueuePerSweep {
			break
		}
		if err := jobs.InsertTx(ctx, tx, PollArgs{BindingID: row.ID}, nil); err != nil {
			return err
		}
		enqueued++
	}
	return tx.Commit(ctx)
}

type pollWorker struct {
	river.WorkerDefaults[PollArgs]
	service  *Service
	provider *composio.Client
	router   EventRouter
	logger   *slog.Logger
}

func (w *pollWorker) log() *slog.Logger {
	if w.logger != nil {
		return w.logger
	}
	return slog.Default()
}

// Timeout bounds provider paging and body hydration on the shared external queue.
func (*pollWorker) Timeout(*river.Job[PollArgs]) time.Duration { return 5 * time.Minute }

func (w *pollWorker) Work(ctx context.Context, job *river.Job[PollArgs]) error {
	err := w.service.pollBinding(ctx, w.provider, w.router, job.Args.BindingID)
	var failed *listenerPollFailed
	if errors.As(err, &failed) {
		// The binding already waits out its backoff; a sweep polls it again.
		w.log().Warn("routine listener poll failed", "binding_id", job.Args.BindingID, "error", failed.cause)
		return nil
	}
	return err
}

type listenerPollFailed struct{ cause error }

func (e *listenerPollFailed) Error() string { return e.cause.Error() }
func (e *listenerPollFailed) Unwrap() error { return e.cause }

type pollRead struct {
	events   []ListenerEvent
	cursor   pollCursor
	nextPoll time.Duration
}

type pollTarget struct {
	binding    store.RoomRoutineListener
	record     store.RoomReminder
	spec       ListenerSpec
	connection store.LockGrantedConnectionForListenerRow
}

// pollBinding polls one binding of a listener Routine that still has its
// connection and grant.
func (s *Service) pollBinding(ctx context.Context, provider *composio.Client, router EventRouter, bindingID string) error {
	target, err := s.loadPollTarget(ctx, bindingID)
	if err != nil || target == nil {
		return err
	}
	interval := time.Duration(target.binding.PollIntervalSeconds) * time.Second
	if interval <= 0 {
		interval = defaultPollIntervalSec * time.Second
	}
	cursor := decodePollCursor(target.binding.PollCursor)
	grant := GrantReference{ID: target.connection.GrantID, Revision: target.connection.GrantRevision, ConnectionID: target.binding.ConnectionID, AgentActorID: target.record.MentionActorID.String, TenantID: target.binding.TenantID}
	if cursor.Grant == nil || *cursor.Grant != grant {
		cursor = pollCursor{Grant: &grant}
	}
	if !target.record.Enabled {
		// Disabled routine: hold position on the Room's grid without fetching so resume is cheap.
		return s.advancePoll(ctx, bindingID, cursor, nextAlignedPollAt(s.currentTime(), interval, target.binding.RoomID))
	}
	// Each provider request and retry checks authority without holding a DB lock over I/O.
	callCtx := composio.WithRequestAuthorization(ctx, func(ctx context.Context) error { return grant.Check(ctx, store.New(s.pool)) })
	read, err := s.fetchListenerPoll(callCtx, provider, target.connection.UpstreamConnectionID, target.spec, cursor)
	if err != nil {
		if derr := s.delayPoll(ctx, bindingID, pollFailureDelay(interval, err)); derr != nil {
			return derr
		}
		return &listenerPollFailed{cause: err}
	}
	read.cursor.Grant = &grant
	if !read.cursor.bootstrapped() {
		read.cursor = cursor // defensive: fetchers must bootstrap, never lose the old cursor
	}
	if target.spec.Type == ListenerSlack && read.cursor.bootstrapped() && len(cursor.Pending) == 0 {
		auxEvents, updatedAux, auxErr := fetchSlackReactionsAndThreads(callCtx, provider, target.connection.UpstreamConnectionID, read.cursor, read.events)
		if auxErr != nil {
			if derr := s.delayPoll(ctx, bindingID, pollFailureDelay(interval, auxErr)); derr != nil {
				return derr
			}
			return &listenerPollFailed{cause: auxErr}
		}
		read.cursor.SlackAux = updatedAux
		if len(auxEvents) > 0 {
			seenEventIDs := make(map[string]struct{}, len(read.events)+len(auxEvents))
			for _, ev := range read.events {
				seenEventIDs[ev.EventID] = struct{}{}
			}
			for _, ev := range auxEvents {
				if _, dup := seenEventIDs[ev.EventID]; dup {
					continue
				}
				seenEventIDs[ev.EventID] = struct{}{}
				read.events = append(read.events, ev)
			}
		}
	}
	admitAllSlackEvents := false
	var slackOwnerActorID string
	if target.spec.Type == ListenerSlack && target.record.MentionActorID.Valid {
		queries := store.New(s.pool)
		ownerID, ownerErr := queries.GetAnotherMeHuman(ctx, store.GetAnotherMeHumanParams{
			AgentActorID: target.record.MentionActorID.String,
			TenantID:     target.binding.TenantID,
		})
		if ownerErr != nil && !errors.Is(ownerErr, pgx.ErrNoRows) {
			if derr := s.delayPoll(ctx, bindingID, pollFailureDelay(interval, ownerErr)); derr != nil {
				return derr
			}
			return &listenerPollFailed{cause: ownerErr}
		}
		slackOwnerActorID = strings.TrimSpace(ownerID)
		if slackOwnerActorID != "" {
			hasListener, checkErr := queries.HasActiveEventListenerForSource(ctx, store.HasActiveEventListenerForSourceParams{
				TenantID:     target.binding.TenantID,
				OwnerActorID: slackOwnerActorID,
				Source:       ListenerSlack,
			})
			if checkErr != nil {
				if derr := s.delayPoll(ctx, bindingID, pollFailureDelay(interval, checkErr)); derr != nil {
					return derr
				}
				return &listenerPollFailed{cause: checkErr}
			}
			admitAllSlackEvents = hasListener
		}
	}
	matched := slices.Clone(read.cursor.Pending)
	queries := store.New(s.pool)
	for _, event := range read.events {
		if target.spec.Type == ListenerSlack && event.EventKind == "message" && strings.TrimSpace(event.MessageID) != "" && slackOwnerActorID != "" {
			ownDelivery, rerr := queries.HasRoutineExternalDeliveryReceipt(ctx, store.HasRoutineExternalDeliveryReceiptParams{
				TenantID:          target.binding.TenantID,
				OwnerActorID:      slackOwnerActorID,
				Provider:          "slack",
				WorkspaceID:       strings.TrimSpace(event.WorkspaceID),
				ExternalChannelID: strings.TrimSpace(event.ChannelID),
				ExternalMessageID: event.MessageID,
			})
			if rerr != nil {
				if derr := s.delayPoll(ctx, bindingID, pollFailureDelay(interval, rerr)); derr != nil {
					return derr
				}
				return &listenerPollFailed{cause: rerr}
			}
			if ownDelivery {
				event.IsSelfActor = true
				event.IsBot = true
			}
		}
		if MatchEvent(target.spec, event) {
			matched = append(matched, event)
			continue
		}
		if admitAllSlackEvents && target.spec.Type == ListenerSlack &&
			(event.EventKind == "message" || event.EventKind == "reaction") &&
			!event.IsSelfActor && !event.IsBot {
			matched = append(matched, event)
		}
	}
	read.cursor.Pending = nil
	shown := matched
	fastPoll := read.nextPoll
	if len(shown) > maxEventsPerPoll {
		overflow := matched[maxEventsPerPoll:]
		if len(overflow) > maxPendingEventsPerCursor {
			overflow = overflow[:maxPendingEventsPerCursor]
		}
		shown = slices.Clone(matched[:maxEventsPerPoll])
		read.cursor.Pending = slices.Clone(overflow)
		fastPoll = time.Minute
	}
	for i := range shown {
		shown[i].Grant = &grant
	}
	nextAt := nextPollAt(s.currentTime(), interval, fastPoll, target.binding.RoomID)
	return s.commitPoll(ctx, target.binding, target.record, read.cursor, nextAt, shown, router)
}

// nextAlignedPollAt maps roomID to a deterministic phase offset in
// [0, interval) and returns the next grid slot strictly after now plus a small
// guard margin, so multiple connections in the same Room converge onto the same
// poll ticks while different Rooms spread across the interval.
func nextAlignedPollAt(now time.Time, interval time.Duration, roomID string) time.Time {
	if interval <= 0 {
		interval = defaultPollIntervalSec * time.Second
	}
	now = now.UTC()
	sum := sha256.Sum256([]byte(roomID))
	// Quantize phase to whole seconds (or microseconds for sub-second test
	// intervals) so slots survive PostgreSQL timestamptz round-trips exactly.
	step := time.Second
	if interval < time.Second {
		step = time.Microsecond
	}
	slots := uint64(interval / step)
	var phase time.Duration
	if slots > 0 {
		phase = time.Duration(binary.BigEndian.Uint64(sum[:8])%slots) * step
	}
	guard := min(listenerPollGridGuard, interval/4)
	cutoff := now.Add(guard)
	slot := cutoff.Truncate(interval).Add(phase)
	if !slot.After(cutoff) {
		slot = slot.Add(interval)
	}
	return slot
}

func nextPollAt(now time.Time, interval, fastPoll time.Duration, roomID string) time.Time {
	if fastPoll > 0 {
		return now.UTC().Add(fastPoll)
	}
	return nextAlignedPollAt(now, interval, roomID)
}

// loadPollTarget reads what one poll needs. A nil target means there is
// nothing to poll: the binding is gone, or its Routine lost its connection or
// grant and waits for the sweep to delete it.
func (s *Service) loadPollTarget(ctx context.Context, bindingID string) (*pollTarget, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	binding, err := queries.GetRoomRoutineListener(ctx, bindingID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil // binding removed between enqueue and run
	}
	if err != nil {
		return nil, err
	}
	record, specs, err := routineSpecForBinding(ctx, queries, binding)
	if err != nil {
		return nil, err
	}
	connection, err := queries.LockGrantedConnectionForListener(ctx, store.LockGrantedConnectionForListenerParams{ConnectionID: binding.ConnectionID, AgentActorID: record.MentionActorID.String, TenantID: binding.TenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &pollTarget{binding: binding, record: record, spec: specs[binding.Ordinal], connection: connection}, nil
}

func (s *Service) advancePoll(ctx context.Context, bindingID string, cursor pollCursor, nextAt time.Time) error {
	encoded, err := cursor.encode()
	if err != nil {
		return err
	}
	return store.New(s.pool).AdvanceRoutineListenerPoll(ctx, store.AdvanceRoutineListenerPollParams{
		PollCursor: encoded,
		PollNextAt: pgtype.Timestamptz{Time: nextAt.UTC(), Valid: true},
		ID:         bindingID,
	})
}

// delayPoll keeps a failed poll's cursor and tries again after delay.
func (s *Service) delayPoll(ctx context.Context, bindingID string, delay time.Duration) error {
	return store.New(s.pool).DelayRoutineListenerPoll(ctx, store.DelayRoutineListenerPollParams{
		PollNextAt: pgtype.Timestamptz{Time: s.currentTime().Add(delay), Valid: true},
		ID:         bindingID,
	})
}

// commitPoll routes the new events, writes their dedup rows, and advances the
// cursor in one transaction. Nothing is routed once the Routine lost its
// connection or grant during the read.
func (s *Service) commitPoll(ctx context.Context, binding store.RoomRoutineListener, record store.RoomReminder, cursor pollCursor, nextAt time.Time, shown []ListenerEvent, router EventRouter) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	lockedBinding, err := queries.GetRoomRoutineListener(ctx, binding.ID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		return err
	}
	// Guard against a concurrent or rescued poll that already advanced this
	// binding's cursor while our provider read was in flight.
	if lockedBinding.PollCursor != binding.PollCursor {
		return nil
	}
	if err := cursor.Grant.Check(ctx, queries); errors.Is(err, ErrGrantRevoked) {
		return nil
	} else if err != nil {
		return err
	}
	current, err := queries.GetRoomReminder(ctx, store.GetRoomReminderParams{ID: record.ID, RoomID: record.RoomID, TenantID: record.TenantID})
	if err != nil {
		return err
	}
	if !current.Enabled || current.MentionActorID.String != cursor.Grant.AgentActorID {
		return nil
	}

	pending := shown[:0]
	for _, event := range shown {
		if event.EventID == "" {
			pending = append(pending, event)
			continue
		}
		_, derr := queries.GetRoutineEventDelivery(ctx, store.GetRoutineEventDeliveryParams{
			RoutineID: current.ID, Source: event.Source, UpstreamEventID: event.EventID,
		})
		if errors.Is(derr, pgx.ErrNoRows) {
			pending = append(pending, event)
			continue
		}
		if derr != nil {
			return derr
		}
	}
	if len(pending) > 0 {
		if err := routeListenerEventsTx(ctx, tx, queries, current, pending, router); err != nil {
			return err
		}
	}
	encoded, err := cursor.encode()
	if err != nil {
		return err
	}
	if err := queries.AdvanceRoutineListenerPoll(ctx, store.AdvanceRoutineListenerPollParams{
		PollCursor: encoded,
		PollNextAt: pgtype.Timestamptz{Time: nextAt.UTC(), Valid: true},
		ID:         binding.ID,
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func routineSpecForBinding(ctx context.Context, queries *store.Queries, binding store.RoomRoutineListener) (store.RoomReminder, []ListenerSpec, error) {
	record, err := queries.GetRoomReminder(ctx, store.GetRoomReminderParams{
		ID: binding.RoutineID, TenantID: binding.TenantID, RoomID: binding.RoomID,
	})
	if err != nil {
		return record, nil, err
	}
	var specs []ListenerSpec
	if err := json.Unmarshal(record.Trigger, &specs); err != nil {
		return record, nil, err
	}
	if int(binding.Ordinal) >= len(specs) {
		return record, nil, fmt.Errorf("listener ordinal %d out of range", binding.Ordinal)
	}
	return record, specs, nil
}

// ---- per-source fetchers -------------------------------------------------

type pollFetcher func(ctx context.Context, provider *composio.Client, connectedAccountID string, spec ListenerSpec, cursor pollCursor) (pollRead, error)

var pollFetchers = map[string]pollFetcher{
	ListenerSlack:           fetchSlack,
	ListenerGmail:           fetchGmail,
	ListenerOutlook:         fetchOutlook,
	ListenerGCal:            fetchGCal,
	ListenerOutlookCalendar: fetchOutlookCalendar,
}

// Slack: per-channel conversations.history with oldest=cursor over every
// channel the connection can see. Newly discovered channels share an observation
// boundary persisted before rotating through history, so waiting cannot lose messages.
func fetchSlack(ctx context.Context, provider *composio.Client, ca string, spec ListenerSpec, cursor pollCursor) (pollRead, error) {
	identity, err := provider.IdentifySlack(ctx, ca)
	if err != nil {
		return pollRead{}, err
	}
	observedAt := time.Now().UTC()
	channels, err := provider.ListSlackChannels(ctx, ca)
	if err != nil {
		return pollRead{}, err
	}
	channelsMap := maps.Clone(cursor.Channels)
	if channelsMap == nil {
		channelsMap = map[string]string{}
	}
	cursor.Channels = channelsMap
	if cursor.Slack != nil {
		copied := *cursor.Slack
		cursor.Slack = &copied
	}
	cursor.SlackAux = cloneSlackAuxCursor(cursor.SlackAux)
	if len(channels) == 0 {
		return pollRead{cursor: cursor}, nil
	}
	boundary := fmt.Sprintf("%d.%06d", observedAt.Unix(), observedAt.Nanosecond()/1000)
	discovered := false
	for _, channel := range channels {
		if cursor.Channels[channel.ID] == "" {
			cursor.Channels[channel.ID] = boundary
			discovered = true
		}
	}
	if discovered {
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	sort.Slice(channels, func(i, j int) bool { return channels[i].ID < channels[j].ID })
	if cursor.Slack == nil {
		cursor.Slack = &slackPollCursor{}
	}
	index := 0
	for index < len(channels)-1 && channels[index].ID < cursor.Slack.ChannelID {
		index++
	}
	channel := channels[index]
	if channel.ID != cursor.Slack.ChannelID {
		cursor.Slack = &slackPollCursor{ChannelID: channel.ID}
	}
	oldest := cursor.Channels[channel.ID]
	page, err := provider.ListSlackChannelMessagesPage(ctx, ca, channel.ID, oldest, cursor.Slack.PageToken, 15)
	if errors.Is(err, composio.ErrSlackPageTokenInvalid) && cursor.Slack.PageToken != "" {
		// A restart may outlive Slack's continuation. Replay from the committed
		// channel checkpoint; existing event receipts suppress delivered messages.
		cursor.Slack = &slackPollCursor{ChannelID: channel.ID}
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	if err != nil {
		return pollRead{}, err
	}
	read := pollRead{cursor: cursor}
	for _, m := range page.Messages {
		isBot := m.Subtype == "bot_message" || strings.TrimSpace(m.BotID) != ""
		isOwnerMsg := (identity.UserID != "" && strings.EqualFold(strings.TrimSpace(m.User), strings.TrimSpace(identity.UserID))) ||
			(identity.BotID != "" && strings.EqualFold(strings.TrimSpace(m.BotID), strings.TrimSpace(identity.BotID)))
		targetAuthor := strings.TrimSpace(m.User)
		targetBotID := strings.TrimSpace(m.BotID)
		if targetAuthor == "" {
			targetAuthor = targetBotID
		}
		event := ListenerEvent{
			Source: ListenerSlack, EventID: channel.ID + ":" + m.Ts, EventKind: "message",
			Channel: channel.Name, ChannelID: channel.ID, WorkspaceID: identity.TeamID,
			Sender: m.User, Text: m.Text,
			IsMention:   strings.Contains(m.Text, "<@"+identity.UserID+">"),
			IsSelfActor: isOwnerMsg,
			IsBot:       isBot,
			BotID:       targetBotID,
			MessageID:   m.Ts, ThreadID: m.ThreadTs,
		}
		read.events = append(read.events, event)
		for _, rx := range m.Reactions {
			for _, reactor := range rx.Users {
				reactorID := strings.TrimSpace(reactor)
				if reactorID == "" {
					continue
				}
				rxSelf := identity.UserID != "" && strings.EqualFold(reactorID, strings.TrimSpace(identity.UserID))
				read.events = append(read.events, ListenerEvent{
					Source:         ListenerSlack,
					EventID:        channel.ID + ":" + m.Ts + ":rx:" + rx.Name + ":" + reactorID,
					EventKind:      "reaction",
					Channel:        channel.Name,
					ChannelID:      channel.ID,
					WorkspaceID:    identity.TeamID,
					Sender:         reactorID,
					Text:           m.Text,
					Reaction:       rx.Name,
					IsOnMine:       isOwnerMsg,
					TargetAuthorID: targetAuthor,
					TargetBotID:    targetBotID,
					IsSelfActor:    rxSelf,
					MessageID:      m.Ts,
					ThreadID:       m.ThreadTs,
				})
			}
		}
	}
	cursor.Slack.Newest = max(cursor.Slack.Newest, page.Newest)
	if page.NextCursor != "" {
		cursor.Slack.PageToken = page.NextCursor
		read.nextPoll = time.Minute
	} else {
		cursor.Channels[channel.ID] = max(oldest, cursor.Slack.Newest)
		cursor.Slack = &slackPollCursor{ChannelID: channels[(index+1)%len(channels)].ID}
		if len(channels) > 1 {
			interval := time.Duration(spec.PollIntervalSeconds) * time.Second
			if interval <= 0 {
				interval = defaultPollIntervalSec * time.Second
			}
			read.nextPoll = max(time.Minute, interval/time.Duration(len(channels)))
		}
	}
	read.cursor = cursor
	return read, nil
}

const (
	slackAuxRecentHistoryLimit = 25
	slackAuxThreadRepliesLimit = 25
	slackAuxMaxTrackedPerChan  = 48
	slackAuxMaxThreadsPerChan  = 64
	slackAuxMaxSeenReactions   = 500
	slackAuxMaxThreadPages     = 4
)

// fetchSlackReactionsAndThreads executes an independent pull pass for Slack
// reactions added to historical (pre-checkpoint) messages and normal
// (non-broadcast) thread replies using independent per-thread cursors and
// persistent EventIDs. Previously tracked messages and active threads outside
// the recent history window are polled BEFORE merging new messages and pruning
// so scrolled-off messages (position 26+) never lose delayed reactions or
// normal thread replies. Caller cursor is never mutated.
func fetchSlackReactionsAndThreads(
	ctx context.Context,
	provider *composio.Client,
	ca string,
	cursor pollCursor,
	incrementalEvents []ListenerEvent,
) ([]ListenerEvent, *slackAuxPollCursor, error) {
	aux := cloneSlackAuxCursor(cursor.SlackAux)
	if aux == nil {
		aux = &slackAuxPollCursor{}
	}
	if aux.BootstrappedChannels == nil {
		aux.BootstrappedChannels = map[string]bool{}
	}
	if aux.ThreadCursors == nil {
		aux.ThreadCursors = map[string]map[string]string{}
	}
	if aux.SeenReactions == nil {
		aux.SeenReactions = map[string]bool{}
	}
	if aux.TrackedMessages == nil {
		aux.TrackedMessages = map[string][]string{}
	}

	identity, err := provider.IdentifySlack(ctx, ca)
	if err != nil {
		return nil, aux, err
	}
	channels, err := provider.ListSlackChannels(ctx, ca)
	if err != nil {
		return nil, aux, err
	}
	if len(channels) == 0 {
		return nil, aux, nil
	}
	sort.Slice(channels, func(i, j int) bool { return channels[i].ID < channels[j].ID })
	index := 0
	for index < len(channels)-1 && channels[index].ID < aux.ChannelID {
		index++
	}
	channel := channels[index]
	nextChannel := channels[(index+1)%len(channels)].ID
	bootstrapped := aux.BootstrappedChannels[channel.ID]

	// Snapshot previously tracked messages and stored active thread roots for
	// this channel BEFORE merging incremental or recent messages so pruning
	// never evicts older timestamps before they are polled.
	previouslyTracked := slices.Clone(aux.TrackedMessages[channel.ID])
	var incrementalChanTs []string
	for _, ev := range incrementalEvents {
		if ev.EventKind == "reaction" && ev.EventID != "" {
			aux.SeenReactions[ev.EventID] = true
		}
		if ev.EventKind == "message" && ev.ChannelID != "" && ev.MessageID != "" {
			if ev.ChannelID == channel.ID {
				incrementalChanTs = append(incrementalChanTs, ev.MessageID)
			} else {
				aux.TrackedMessages[ev.ChannelID] = appendTrackedSlackMessage(aux.TrackedMessages[ev.ChannelID], ev.MessageID)
			}
		}
	}

	recentPage, err := provider.ListSlackChannelRecentMessages(ctx, ca, channel.ID, slackAuxRecentHistoryLimit)
	if err != nil {
		return nil, aux, err
	}
	if aux.ThreadCursors[channel.ID] == nil {
		aux.ThreadCursors[channel.ID] = map[string]string{}
	}
	threadMap := aux.ThreadCursors[channel.ID]
	existingThreadRoots := make([]string, 0, len(threadMap))
	for rootTs := range threadMap {
		existingThreadRoots = append(existingThreadRoots, rootTs)
	}
	sort.Strings(existingThreadRoots)

	var events []ListenerEvent
	seenRecentTs := make(map[string]struct{}, len(recentPage.Messages))
	for _, m := range recentPage.Messages {
		if m.Ts != "" {
			seenRecentTs[m.Ts] = struct{}{}
		}
	}

	collectReactions := func(msg composio.SlackMessage) {
		isOwnerMsg := (identity.UserID != "" && strings.EqualFold(strings.TrimSpace(msg.User), strings.TrimSpace(identity.UserID))) ||
			(identity.BotID != "" && strings.EqualFold(strings.TrimSpace(msg.BotID), strings.TrimSpace(identity.BotID)))
		targetAuthor := strings.TrimSpace(msg.User)
		targetBotID := strings.TrimSpace(msg.BotID)
		if targetAuthor == "" {
			targetAuthor = targetBotID
		}
		for _, rx := range msg.Reactions {
			for _, reactor := range rx.Users {
				reactorID := strings.TrimSpace(reactor)
				if reactorID == "" {
					continue
				}
				eventID := channel.ID + ":" + msg.Ts + ":rx:" + rx.Name + ":" + reactorID
				if aux.SeenReactions[eventID] {
					continue
				}
				aux.SeenReactions[eventID] = true
				if !bootstrapped {
					continue
				}
				rxSelf := identity.UserID != "" && strings.EqualFold(reactorID, strings.TrimSpace(identity.UserID))
				events = append(events, ListenerEvent{
					Source:         ListenerSlack,
					EventID:        eventID,
					EventKind:      "reaction",
					Channel:        channel.Name,
					ChannelID:      channel.ID,
					WorkspaceID:    identity.TeamID,
					Sender:         reactorID,
					Text:           msg.Text,
					Reaction:       rx.Name,
					IsOnMine:       isOwnerMsg,
					TargetAuthorID: targetAuthor,
					TargetBotID:    targetBotID,
					IsSelfActor:    rxSelf,
					MessageID:      msg.Ts,
					ThreadID:       msg.ThreadTs,
				})
			}
		}
	}

	pollThreadReplies := func(rootTs, latestHint string) error {
		prevReplyTs := threadMap[rootTs]
		if !bootstrapped {
			baseline := latestHint
			if baseline == "" {
				baseline = rootTs
			}
			threadMap[rootTs] = max(prevReplyTs, baseline)
			return nil
		}
		if prevReplyTs != "" && latestHint != "" && latestHint <= prevReplyTs {
			return nil
		}
		newestReply := prevReplyTs
		pageCursor := ""
		for pageNum := 0; pageNum < slackAuxMaxThreadPages; pageNum++ {
			repliesPage, rerr := provider.ListSlackThreadRepliesPage(ctx, ca, channel.ID, rootTs, prevReplyTs, pageCursor, slackAuxThreadRepliesLimit)
			if rerr != nil {
				var accessErr *composio.SlackAccessError
				var apiErr *composio.SlackAPIError
				if errors.As(rerr, &accessErr) {
					return nil
				}
				if errors.As(rerr, &apiErr) && (apiErr.Code == "thread_not_found" || apiErr.Code == "message_not_found") {
					delete(threadMap, rootTs)
					return nil
				}
				return rerr
			}
			for _, rep := range repliesPage.Messages {
				if rep.Ts == "" {
					continue
				}
				collectReactions(rep)
				if rep.Ts == rootTs {
					continue // skip root message itself
				}
				if prevReplyTs != "" && rep.Ts <= prevReplyTs {
					continue
				}
				if rep.Ts > newestReply {
					newestReply = rep.Ts
				}
				isBotRep := rep.Subtype == "bot_message" || strings.TrimSpace(rep.BotID) != ""
				isOwnerRep := identity.UserID != "" && strings.EqualFold(strings.TrimSpace(rep.User), strings.TrimSpace(identity.UserID))
				threadID := rep.ThreadTs
				if threadID == "" {
					threadID = rootTs
				}
				events = append(events, ListenerEvent{
					Source:      ListenerSlack,
					EventID:     channel.ID + ":thread:" + rootTs + ":" + rep.Ts,
					EventKind:   "message",
					Channel:     channel.Name,
					ChannelID:   channel.ID,
					WorkspaceID: identity.TeamID,
					Sender:      rep.User,
					Text:        rep.Text,
					IsMention:   strings.Contains(rep.Text, "<@"+identity.UserID+">"),
					IsSelfActor: isOwnerRep,
					IsBot:       isBotRep,
					BotID:       strings.TrimSpace(rep.BotID),
					MessageID:   rep.Ts,
					ThreadID:    threadID,
				})
			}
			if repliesPage.NextCursor == "" {
				break
			}
			pageCursor = repliesPage.NextCursor
		}
		if newestReply == "" && latestHint != "" {
			newestReply = latestHint
		}
		if newestReply != "" {
			threadMap[rootTs] = max(prevReplyTs, newestReply)
		}
		return nil
	}

	deletedTracked := map[string]struct{}{}
	polledHistoricalThreads := map[string]struct{}{}

	// Step 1: Independently poll delayed reactions on previously tracked (and
	// older incremental) messages that already scrolled past recentPage.Messages
	// BEFORE merging or pruning TrackedMessages.
	if bootstrapped {
		historicalCandidates := mergeUniqueSortedStrings(previouslyTracked, incrementalChanTs)
		for _, trackedTs := range historicalCandidates {
			if _, inRecent := seenRecentTs[trackedTs]; inRecent {
				continue
			}
			msg, rerr := provider.GetSlackMessageReactions(ctx, ca, channel.ID, trackedTs)
			if rerr != nil {
				var accessErr *composio.SlackAccessError
				var apiErr *composio.SlackAPIError
				if errors.As(rerr, &accessErr) {
					continue
				}
				if errors.As(rerr, &apiErr) && apiErr.Code == "message_not_found" {
					deletedTracked[trackedTs] = struct{}{}
					continue
				}
				return nil, aux, rerr
			}
			collectReactions(msg)
			if msg.ReplyCount > 0 || msg.LatestReply != "" {
				polledHistoricalThreads[trackedTs] = struct{}{}
				if err := pollThreadReplies(trackedTs, msg.LatestReply); err != nil {
					return nil, aux, err
				}
			}
		}

		// Step 2: Independently poll stored active thread roots that already
		// scrolled past recentPage.Messages so normal (non-broadcast) replies
		// on older threads are never dropped.
		for _, rootTs := range existingThreadRoots {
			if _, inRecent := seenRecentTs[rootTs]; inRecent {
				continue
			}
			if _, already := polledHistoricalThreads[rootTs]; already {
				continue
			}
			if err := pollThreadReplies(rootTs, ""); err != nil {
				return nil, aux, err
			}
		}
	}

	// Step 3: Process the current recent history page (reactions + active threads).
	recentTracked := make([]string, 0, len(recentPage.Messages))
	for _, m := range recentPage.Messages {
		if m.Ts == "" {
			continue
		}
		recentTracked = append(recentTracked, m.Ts)
		collectReactions(m)
		if m.ReplyCount <= 0 && m.LatestReply == "" {
			continue
		}
		if err := pollThreadReplies(m.Ts, m.LatestReply); err != nil {
			return nil, aux, err
		}
	}

	// Step 4: Merge new timestamps and apply controlled pruning AFTER polling.
	merged := mergeUniqueSortedStrings(previouslyTracked, incrementalChanTs, recentTracked)
	filtered := merged[:0]
	for _, ts := range merged {
		if _, removed := deletedTracked[ts]; removed {
			continue
		}
		filtered = append(filtered, ts)
	}
	if len(filtered) > slackAuxMaxTrackedPerChan {
		filtered = filtered[len(filtered)-slackAuxMaxTrackedPerChan:]
	}
	aux.TrackedMessages[channel.ID] = filtered

	aux.BootstrappedChannels[channel.ID] = true
	aux.ChannelID = nextChannel
	pruneSlackThreadCursors(threadMap, slackAuxMaxThreadsPerChan)
	pruneSlackSeenReactions(aux.SeenReactions, slackAuxMaxSeenReactions)
	return events, aux, nil
}

func mergeUniqueSortedStrings(slicesList ...[]string) []string {
	seen := map[string]struct{}{}
	var out []string
	for _, group := range slicesList {
		for _, raw := range group {
			ts := strings.TrimSpace(raw)
			if ts == "" {
				continue
			}
			if _, exists := seen[ts]; exists {
				continue
			}
			seen[ts] = struct{}{}
			out = append(out, ts)
		}
	}
	sort.Strings(out)
	return out
}

func appendTrackedSlackMessage(existing []string, ts string) []string {
	ts = strings.TrimSpace(ts)
	if ts == "" {
		return existing
	}
	if slices.Contains(existing, ts) {
		return existing
	}
	out := append(slices.Clone(existing), ts)
	sort.Strings(out)
	if len(out) > slackAuxMaxTrackedPerChan {
		out = out[len(out)-slackAuxMaxTrackedPerChan:]
	}
	return out
}

func pruneSlackThreadCursors(threads map[string]string, maxEntries int) {
	if len(threads) <= maxEntries {
		return
	}
	keys := make([]string, 0, len(threads))
	for k := range threads {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		actI := max(keys[i], threads[keys[i]])
		actJ := max(keys[j], threads[keys[j]])
		if actI != actJ {
			return actI < actJ
		}
		return keys[i] < keys[j]
	})
	for _, k := range keys[:len(keys)-maxEntries] {
		delete(threads, k)
	}
}

func pruneSlackSeenReactions(seen map[string]bool, maxEntries int) {
	if len(seen) <= maxEntries {
		return
	}
	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys[:len(keys)-maxEntries] {
		delete(seen, k)
	}
}

// Gmail: users.history(messageAdded) from startHistoryId, hydrating each new
// message for headers. Bootstrap reads the profile historyId only.
func fetchGmail(ctx context.Context, provider *composio.Client, ca string, spec ListenerSpec, cursor pollCursor) (pollRead, error) {
	if cursor.V == "" {
		historyID, err := provider.BootstrapGmailHistoryID(ctx, ca)
		if err != nil {
			return pollRead{}, err
		}
		cursor.V = historyID
		cursor.PageToken = ""
		return pollRead{cursor: cursor}, nil
	}
	page, err := provider.ListGmailNewMessagesPage(ctx, ca, cursor.V, cursor.PageToken)
	if errors.Is(err, composio.ErrGmailPageTokenInvalid) {
		// Replay from the committed history checkpoint; event receipts deduplicate it.
		cursor.PageToken = ""
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	if errors.Is(err, composio.ErrGmailHistoryExpired) {
		// startHistoryId aged out: re-bootstrap and take the lost window as a
		// miss; the provider cannot replay it.
		historyID, berr := provider.BootstrapGmailHistoryID(ctx, ca)
		if berr != nil {
			return pollRead{}, berr
		}
		cursor.V = historyID
		cursor.PageToken = ""
		return pollRead{cursor: cursor}, nil
	}
	if err != nil {
		return pollRead{}, err
	}
	read := pollRead{cursor: cursor}
	for _, m := range page.Messages {
		read.events = append(read.events, ListenerEvent{
			Source: ListenerGmail, EventID: m.ID, EventKind: "message",
			From: m.From, To: m.To, Subject: m.Subject, Snippet: m.Snippet,
			MessageID: m.ID, ThreadID: m.ThreadID, LabelIDs: m.LabelIDs,
			AutoSubmitted: m.AutoSubmitted,
		})
	}
	cursor.PageToken = page.NextPageToken
	if page.NextPageToken == "" {
		cursor.V = page.HistoryID
	} else {
		read.nextPoll = time.Minute
	}
	read.cursor = cursor
	return read, nil
}

// Outlook: Graph messages/delta. Bootstrap pages through the initial full
// sync to the deltaLink without emitting events; incremental polls report
// messages created after the listener was created.
func fetchOutlook(ctx context.Context, provider *composio.Client, ca string, spec ListenerSpec, cursor pollCursor) (pollRead, error) {
	channels := maps.Clone(cursor.Channels)
	if channels == nil {
		channels = map[string]string{}
	}
	cursor.Channels = channels
	if cursor.Channels["since"] == "" {
		cursor.Channels["since"] = time.Now().UTC().Format(time.RFC3339Nano)
		// Commit the boundary before any remote request can fail.
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	link := cursor.V
	if cursor.PageToken != "" {
		link = cursor.PageToken
	}
	messages, nextLink, deltaLink, err := provider.ListOutlookMessageDelta(ctx, ca, link)
	if errors.Is(err, composio.ErrOutlookDeltaExpired) {
		// Retry a lost continuation from the committed delta; if that expires too,
		// resync from the original observation boundary. Delivery receipts dedup it.
		if cursor.PageToken != "" {
			cursor.PageToken = ""
		} else {
			cursor.V = ""
		}
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	if err != nil {
		return pollRead{}, err
	}
	read := pollRead{cursor: cursor}
	since, err := time.Parse(time.RFC3339Nano, cursor.Channels["since"])
	if err != nil {
		return pollRead{}, err
	}
	for _, m := range messages {
		if !m.CreatedAt.After(since) {
			continue
		}
		body, found, err := provider.ReadOutlookMessageBody(ctx, ca, m.ID)
		if err != nil {
			return pollRead{}, err
		}
		if !found {
			continue
		}
		read.events = append(read.events, ListenerEvent{
			Source: ListenerOutlook, EventID: m.ID, EventKind: "message",
			From: m.From, FromAddress: m.FromAddress, FromName: m.FromName, FromStructured: true,
			To: m.To, Subject: m.Subject, Snippet: body,
			MessageID: m.ID, ThreadID: m.ConversationID,
		})
	}
	cursor.PageToken = nextLink
	if deltaLink != "" {
		cursor.V = deltaLink
	} else {
		read.nextPoll = time.Minute
	}
	read.cursor = cursor
	return read, nil
}

// GCal: events.list with updatedMin+showDeleted. Kind is derived per change:
// cancelled status wins; created==updated means a creation. Cursor advances
// to the max Updated seen so boundary events reappear once and dedup absorbs
// the repeat.
func fetchGCal(ctx context.Context, provider *composio.Client, ca string, spec ListenerSpec, cursor pollCursor) (pollRead, error) {
	calendarID := spec.CalendarID
	if calendarID == "" {
		calendarID = "primary"
	}
	if cursor.V == "" {
		cursor.V = time.Now().UTC().Format(time.RFC3339Nano)
		return pollRead{cursor: cursor}, nil
	}
	updatedMin, err := time.Parse(time.RFC3339Nano, cursor.V)
	if err != nil {
		return pollRead{}, err
	}
	changes, next, err := provider.ListGoogleCalendarChanges(ctx, ca, calendarID, updatedMin, cursor.PageToken)
	if errors.Is(err, composio.ErrCalendarPageTokenInvalid) {
		cursor.PageToken, cursor.Newest = "", ""
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	if err != nil {
		return pollRead{}, err
	}
	read := pollRead{cursor: cursor}
	newest := updatedMin
	if cursor.Newest != "" {
		newest, err = time.Parse(time.RFC3339Nano, cursor.Newest)
		if err != nil {
			return pollRead{}, err
		}
	}
	for _, ch := range changes {
		if ch.ID == "" || (ch.Updated.IsZero() && !strings.EqualFold(ch.Status, "cancelled")) {
			return pollRead{}, errors.New("calendar change missing identity or revision")
		}
		if ch.Updated.After(newest) {
			newest = ch.Updated
		}
		kind := "updated"
		if strings.EqualFold(ch.Status, "cancelled") {
			kind = "cancelled"
		} else if !ch.Created.IsZero() && !ch.Created.Before(ch.Updated) {
			kind = "created"
		}
		revision := ch.Updated.UTC().Format(time.RFC3339Nano)
		if ch.Updated.IsZero() {
			revision = "cancelled"
		}
		read.events = append(read.events, ListenerEvent{
			Source: ListenerGCal, EventID: ch.ID + ":" + revision, EventKind: kind,
			Summary: ch.Summary, Start: ch.Start, End: ch.End,
			Description: ch.Description, Location: ch.Location, Organizer: ch.Organizer,
			MessageID: ch.ID,
		})
	}
	cursor.PageToken = next
	if next == "" {
		cursor.V = newest.UTC().Format(time.RFC3339Nano)
		cursor.Newest = ""
	} else {
		cursor.Newest = newest.UTC().Format(time.RFC3339Nano)
		read.nextPoll = time.Minute
	}
	read.cursor = cursor
	return read, nil
}

const (
	// Microsoft Graph calendarView/delta binds its token to the initial time
	// window. Start one day back and cover six months ahead, rolling forward once
	// less than 30 days of future coverage remain.
	outlookCalendarWindowPast    = 24 * time.Hour
	outlookCalendarWindowFuture  = 180 * 24 * time.Hour
	outlookCalendarWindowRefresh = 30 * 24 * time.Hour
	// Exchange may stamp lastModifiedDateTime slightly after createdDateTime on a
	// newly created event.
	outlookCalendarCreateSkew = 2 * time.Second
)

// Outlook Calendar: Graph calendarView/delta. Bootstrap persists the
// observation boundary and bounded window first, then pages to a deltaLink
// emitting only events changed after the boundary; incremental polls emit
// created, updated, and cancelled events.
func fetchOutlookCalendar(ctx context.Context, provider *composio.Client, ca string, spec ListenerSpec, cursor pollCursor) (pollRead, error) {
	calendarID := spec.CalendarID
	if calendarID == "" {
		calendarID = "primary"
	}
	channels := maps.Clone(cursor.Channels)
	if channels == nil {
		channels = map[string]string{}
	}
	cursor.Channels = channels
	now := time.Now().UTC()
	if cursor.Channels["since"] == "" {
		cursor.Channels["since"] = now.Format(time.RFC3339Nano)
		cursor.Channels["window_start"] = now.Add(-outlookCalendarWindowPast).Format(time.RFC3339)
		cursor.Channels["window_end"] = now.Add(outlookCalendarWindowFuture).Format(time.RFC3339)
		// Commit the boundary before any remote request can fail.
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	since, err := time.Parse(time.RFC3339Nano, cursor.Channels["since"])
	if err != nil {
		return pollRead{}, err
	}
	windowStart, hasStart := parseRFC3339OK(cursor.Channels["window_start"])
	windowEnd, hasEnd := parseRFC3339OK(cursor.Channels["window_end"])
	needsWindowRoll := !hasStart || !hasEnd || now.Add(outlookCalendarWindowRefresh).After(windowEnd)
	if !hasStart || !hasEnd {
		windowStart = now.Add(-outlookCalendarWindowPast)
		windowEnd = now.Add(outlookCalendarWindowFuture)
		cursor.Channels["window_start"] = windowStart.Format(time.RFC3339)
		cursor.Channels["window_end"] = windowEnd.Format(time.RFC3339)
	}

	isInitialSync := cursor.V == ""
	link := cursor.V
	if cursor.PageToken != "" {
		link = cursor.PageToken
	}
	changes, nextLink, deltaLink, err := provider.ListOutlookCalendarDelta(ctx, ca, calendarID, windowStart, windowEnd, link)
	if errors.Is(err, composio.ErrOutlookDeltaExpired) {
		// Retry a lost continuation from the committed delta; if that expires too,
		// resync from the original observation boundary. Delivery receipts dedup it.
		if cursor.PageToken != "" {
			cursor.PageToken = ""
		} else {
			cursor.V = ""
			cursor.Channels["window_start"] = now.Add(-outlookCalendarWindowPast).Format(time.RFC3339)
			cursor.Channels["window_end"] = now.Add(outlookCalendarWindowFuture).Format(time.RFC3339)
		}
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	if err != nil {
		return pollRead{}, err
	}

	read := pollRead{cursor: cursor}
	for _, ch := range changes {
		if ch.ID == "" {
			return pollRead{}, errors.New("calendar change missing identity")
		}
		if ch.Removed {
			// Graph emits @removed with reason "changed" when an event moves
			// outside the view window; only deletions represent cancellations.
			if ch.RemovedReason != "" && !strings.EqualFold(ch.RemovedReason, "deleted") {
				continue
			}
			if isInitialSync {
				continue
			}
			read.events = append(read.events, ListenerEvent{
				Source:    ListenerOutlookCalendar,
				EventID:   ch.ID + ":cancelled",
				EventKind: "cancelled",
				MessageID: ch.ID,
			})
			continue
		}
		if isInitialSync && !ch.LastModified.After(since) && !ch.CreatedAt.After(since) {
			continue
		}
		kind := "updated"
		if ch.IsCancelled {
			kind = "cancelled"
		} else if !ch.CreatedAt.IsZero() && (ch.LastModified.IsZero() || ch.LastModified.Sub(ch.CreatedAt) <= outlookCalendarCreateSkew) {
			kind = "created"
		}
		revision := ch.LastModified.UTC().Format(time.RFC3339Nano)
		if ch.LastModified.IsZero() {
			if kind == "cancelled" {
				revision = "cancelled"
			} else if !ch.CreatedAt.IsZero() {
				revision = ch.CreatedAt.UTC().Format(time.RFC3339Nano)
			} else {
				revision = kind
			}
		}
		read.events = append(read.events, ListenerEvent{
			Source:      ListenerOutlookCalendar,
			EventID:     ch.ID + ":" + revision,
			EventKind:   kind,
			Summary:     ch.Subject,
			Start:       ch.Start,
			End:         ch.End,
			Description: ch.Description,
			Location:    ch.Location,
			Organizer:   ch.Organizer,
			MessageID:   ch.ID,
		})
	}
	cursor.PageToken = nextLink
	if deltaLink != "" {
		if !isInitialSync && needsWindowRoll {
			// Roll the bounded delta window only after draining pending changes
			// from the expiring delta so nothing in the last poll interval is lost.
			cursor.V = ""
			cursor.Channels["since"] = now.Format(time.RFC3339Nano)
			cursor.Channels["window_start"] = now.Add(-outlookCalendarWindowPast).Format(time.RFC3339)
			cursor.Channels["window_end"] = now.Add(outlookCalendarWindowFuture).Format(time.RFC3339)
			read.nextPoll = time.Minute
		} else {
			cursor.V = deltaLink
		}
	} else {
		read.nextPoll = time.Minute
	}
	read.cursor = cursor
	return read, nil
}

func parseRFC3339OK(raw string) (time.Time, bool) {
	parsed, err := time.Parse(time.RFC3339, raw)
	return parsed, err == nil
}

func (s *Service) fetchListenerPoll(ctx context.Context, provider *composio.Client, ca string, spec ListenerSpec, cursor pollCursor) (pollRead, error) {
	if len(cursor.Pending) > 0 {
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	if spec.Type == ListenerFeishuMail {
		feishuFeed := s.getFeishuMail()
		if feishuFeed == nil {
			return pollRead{}, errors.New("Feishu Mail listeners are not configured")
		}
		return fetchFeishuMail(ctx, feishuFeed, ca, cursor)
	}
	fetch := pollFetchers[spec.Type]
	if fetch == nil {
		return pollRead{}, fmt.Errorf("no poller for kind %q", spec.Type)
	}
	return fetch(ctx, provider, ca, spec, cursor)
}

func pollFailureDelay(interval time.Duration, cause error) time.Duration {
	var limited *composio.RateLimitError
	if errors.As(cause, &limited) {
		return min(maxRateLimitBackoff, max(time.Minute, limited.RetryAfter))
	}
	return interval + listenerErrorBackoff*time.Second
}

// FeishuInboxMessage is one inbox message a Feishu Mail listener reports.
// Body is cleaned and bounded like other listener mail bodies.
type FeishuInboxMessage struct {
	ID, ThreadID, From, To, Subject, Body string
	FromAddress, FromName                 string
	FromStructured                        bool
	Received                              time.Time
}

// FeishuMailFeed reads a Feishu inbox for its listener. TeamHub runs Feishu
// itself, so the feed comes from the connection service, not Composio.
type FeishuMailFeed interface {
	// FeishuInboxSince returns inbox mail received at or after since, newest
	// first, from pageToken as far as a bounded number of pages reach. next
	// is where to read on when mail newer than since remains unread.
	FeishuInboxSince(ctx context.Context, upstreamID string, since time.Time, pageToken string) (messages []FeishuInboxMessage, next string, err error)
}

// SetFeishuMailFeed lets Feishu Mail listeners read their inboxes.
func (s *Service) SetFeishuMailFeed(feed FeishuMailFeed) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.feishuMail = feed
	s.mu.Unlock()
}

// Feishu Mail: the inbox has no delta API, so each poll reads the newest
// inbox mail since a received-time watermark. The first poll only records the
// watermark, so mail from before the listener is not news. Mail received in
// the watermark's own millisecond is read again; delivery receipts dedup it.
// A backlog larger than one read is read on from its page over the next
// polls, and the watermark moves to the backlog's newest mail only once all
// of it is read, so no mail newer than the old watermark is skipped.
func fetchFeishuMail(ctx context.Context, feed FeishuMailFeed, ca string, cursor pollCursor) (pollRead, error) {
	channels := maps.Clone(cursor.Channels)
	if channels == nil {
		channels = map[string]string{}
	}
	cursor.Channels = channels
	if cursor.Channels["since"] == "" {
		cursor.Channels["since"] = time.Now().UTC().Format(time.RFC3339Nano)
		return pollRead{cursor: cursor, nextPoll: time.Minute}, nil
	}
	since, err := time.Parse(time.RFC3339Nano, cursor.Channels["since"])
	if err != nil {
		return pollRead{}, err
	}
	// newest is the newest mail this backlog has shown, across its polls.
	newest := since
	if seen := cursor.Channels["backlog_newest"]; seen != "" {
		if newest, err = time.Parse(time.RFC3339Nano, seen); err != nil {
			return pollRead{}, err
		}
	}
	messages, next, err := feed.FeishuInboxSince(ctx, ca, since, cursor.Channels["backlog_page"])
	if err != nil {
		return pollRead{}, err
	}
	read := pollRead{cursor: cursor}
	for _, m := range messages {
		if m.Received.Before(since) {
			continue
		}
		newest = maxTime(newest, m.Received)
		read.events = append(read.events, ListenerEvent{
			Source: ListenerFeishuMail, EventID: m.ID, EventKind: "message",
			From: m.From, FromAddress: m.FromAddress, FromName: m.FromName,
			FromStructured: m.FromStructured || strings.TrimSpace(m.FromAddress) != "" || strings.TrimSpace(m.FromName) != "",
			To:             m.To, Subject: m.Subject, Snippet: m.Body,
			MessageID: m.ID, ThreadID: m.ThreadID,
		})
	}
	if next != "" {
		read.cursor.Channels["backlog_page"] = next
		read.cursor.Channels["backlog_newest"] = newest.UTC().Format(time.RFC3339Nano)
		read.nextPoll = time.Minute
		return read, nil
	}
	delete(read.cursor.Channels, "backlog_page")
	delete(read.cursor.Channels, "backlog_newest")
	read.cursor.Channels["since"] = newest.UTC().Format(time.RFC3339Nano)
	return read, nil
}
