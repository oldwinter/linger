package proactive

import (
	"context"
	"errors"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/notificationprefs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// herdr-core events: a coding agent or terminal managed by herdr-core (hc) on
// the Human's Local Computer or one of its remote machines.
const (
	SourceHerdrCore          = "herdr_core"
	HerdrCoreAgentBlocked    = "agent_blocked"
	HerdrCoreAgentFinished   = "agent_finished"
	HerdrCoreAgentError      = "agent_error"
	HerdrCoreTerminalChanged = "terminal_changed"
)

// Standard Linger and Herdr terminal label keys.
const (
	HerdrCoreLabelRoom     = "linger.room"
	HerdrCoreLabelWorkItem = "linger.work_item"
	HerdrCoreLabelAgent    = "linger.agent"
	HerdrCoreLabelOrigin   = "linger.origin"
	HerdrCoreLabelSpace    = "herdr.space"
	HerdrCoreLabelTab      = "herdr.tab"
)

// HerdrCoreStatus mirrors the OSC 7501 status attached to a herdr-core terminal.
type HerdrCoreStatus struct {
	State    string   `json:"state"`
	Kind     string   `json:"kind,omitempty"`
	App      string   `json:"app,omitempty"`
	Msg      string   `json:"msg,omitempty"`
	Progress *float64 `json:"progress,omitempty"`
	Title    string   `json:"title,omitempty"`
}

// HerdrCoreTerminalRef identifies one herdr-core terminal state and its
// matchable My Rules attributes (machine, cwd, app, labels), plus the optional
// structured OSC 7501 block kind, reason, and parent lineage.
type HerdrCoreTerminalRef struct {
	Address     string            `json:"address"`
	Machine     string            `json:"machine,omitempty"`
	Turn        int64             `json:"turn"`
	StatusMs    int64             `json:"status_ms"`
	App         string            `json:"app,omitempty"`
	Cwd         string            `json:"cwd,omitempty"`
	Parent      string            `json:"parent,omitempty"`
	Labels      map[string]string `json:"labels,omitempty"`
	BlockKind   string            `json:"block_kind,omitempty"`
	BlockReason string            `json:"block_reason,omitempty"`
}

// EvaluateHerdrCoreSubsessionPolicy evaluates whether a herdr-core proactive
// event should notify the user or stay quiet in history under the account's
// sub-session notification setting. Blocked/approval events always bypass.
func EvaluateHerdrCoreSubsessionPolicy(event Event, subsessionCompletionNotifications bool) notificationprefs.DispatchDecision {
	var labels map[string]string
	parent := ""
	if event.HerdrCore != nil {
		labels = event.HerdrCore.Labels
		parent = event.HerdrCore.Parent
	}
	origin := notificationprefs.ClassifyHerdrCoreOrigin(labels, parent)
	eventKind := herdrCoreNotificationEventKind(event.Kind)
	return notificationprefs.EvaluateSubsessionNotification(origin, eventKind, subsessionCompletionNotifications)
}

func herdrCoreNotificationEventKind(kind string) notificationprefs.EventKind {
	switch kind {
	case HerdrCoreAgentBlocked:
		return notificationprefs.EventApproval
	case HerdrCoreAgentFinished:
		return notificationprefs.EventCompletion
	case HerdrCoreAgentError:
		return notificationprefs.EventFailure
	default:
		return notificationprefs.EventNeedsYou
	}
}

// HerdrCoreReport is what a Local Computer reported about one of its herdr-core
// terminals via runner.herdr_core_event.
type HerdrCoreReport struct {
	ComputerID        string
	Kind              string
	Address           string
	Machine           string
	Turn              int64
	StatusMs          int64
	Status            *HerdrCoreStatus
	Name              string
	Cwd               string
	Title             string
	Template          string
	Parent            string
	Labels            map[string]string
	Tail              string
	SuppressPhonePush bool
}

// App returns the OSC 7501 app name when present, falling back to template.
func (r HerdrCoreReport) App() string {
	if r.Status != nil && strings.TrimSpace(r.Status.App) != "" {
		return strings.TrimSpace(r.Status.App)
	}
	return strings.TrimSpace(r.Template)
}

// HerdrCoreRuleCondition filters when a My Rules entry applies to a herdr-core
// proactive event. Empty fields match any value.
type HerdrCoreRuleCondition struct {
	Machine string            `json:"machine,omitempty"`
	Cwd     string            `json:"cwd,omitempty"`
	App     string            `json:"app,omitempty"`
	Labels  map[string]string `json:"labels,omitempty"`
}

// Empty reports whether the condition constrains no herdr-core attributes.
func (c *HerdrCoreRuleCondition) Empty() bool {
	if c == nil {
		return true
	}
	return strings.TrimSpace(c.Machine) == "" &&
		strings.TrimSpace(c.Cwd) == "" &&
		strings.TrimSpace(c.App) == "" &&
		len(c.Labels) == 0
}

// Normalize trims and validates a HerdrCoreRuleCondition. It returns nil when
// all fields are empty.
func (c *HerdrCoreRuleCondition) Normalize() (*HerdrCoreRuleCondition, error) {
	if c == nil {
		return nil, nil
	}
	if !utf8.ValidString(c.Machine) || strings.ContainsRune(c.Machine, 0) ||
		!utf8.ValidString(c.Cwd) || strings.ContainsRune(c.Cwd, 0) ||
		!utf8.ValidString(c.App) || strings.ContainsRune(c.App, 0) {
		return nil, ErrInvalidRule
	}
	const maxHerdrCoreWildcards = 16
	machine := collapseWildcards(strings.TrimSpace(c.Machine))
	cwd := collapseWildcards(strings.TrimSpace(c.Cwd))
	app := collapseWildcards(strings.TrimSpace(c.App))
	if utf8.RuneCountInString(machine) > 128 ||
		utf8.RuneCountInString(cwd) > 4096 ||
		utf8.RuneCountInString(app) > 120 ||
		strings.Count(machine, "*") > maxHerdrCoreWildcards ||
		strings.Count(cwd, "*") > maxHerdrCoreWildcards ||
		strings.Count(app, "*") > maxHerdrCoreWildcards ||
		len(c.Labels) > 32 {
		return nil, ErrInvalidRule
	}
	var labels map[string]string
	if len(c.Labels) > 0 {
		labels = make(map[string]string, len(c.Labels))
		for rawKey, rawValue := range c.Labels {
			if !utf8.ValidString(rawKey) || strings.ContainsRune(rawKey, 0) ||
				!utf8.ValidString(rawValue) || strings.ContainsRune(rawValue, 0) {
				return nil, ErrInvalidRule
			}
			key := strings.TrimSpace(rawKey)
			value := collapseWildcards(strings.TrimSpace(rawValue))
			if key == "" || utf8.RuneCountInString(key) > 128 || value == "" || utf8.RuneCountInString(value) > 256 ||
				strings.Count(value, "*") > maxHerdrCoreWildcards {
				return nil, ErrInvalidRule
			}
			labels[key] = value
		}
	}
	normalized := &HerdrCoreRuleCondition{
		Machine: machine,
		Cwd:     cwd,
		App:     app,
		Labels:  labels,
	}
	if normalized.Empty() {
		return nil, nil
	}
	return normalized, nil
}

// MatchHerdrCoreCondition reports whether a herdr-core terminal state matches
// every non-empty attribute constraint in cond.
func MatchHerdrCoreCondition(cond *HerdrCoreRuleCondition, ref HerdrCoreTerminalRef) bool {
	if cond == nil || cond.Empty() {
		return true
	}
	if machine := strings.TrimSpace(cond.Machine); machine != "" {
		actual := strings.TrimSpace(ref.Machine)
		if strings.EqualFold(machine, "local") {
			if actual != "" && !strings.EqualFold(actual, "local") {
				return false
			}
		} else if !matchWildcard(strings.ToLower(machine), strings.ToLower(actual)) {
			return false
		}
	}
	if cwd := strings.TrimSpace(cond.Cwd); cwd != "" {
		actualCwd := strings.TrimSpace(ref.Cwd)
		if actualCwd == "" {
			return false
		}
		if strings.Contains(cwd, "*") {
			if !matchWildcard(cwd, actualCwd) {
				return false
			}
		} else {
			cleanCond := path.Clean(cwd)
			cleanActual := path.Clean(actualCwd)
			if cleanCond == "/" {
				if !strings.HasPrefix(cleanActual, "/") {
					return false
				}
			} else if cleanActual != cleanCond && !strings.HasPrefix(cleanActual, cleanCond+"/") {
				return false
			}
		}
	}
	if app := strings.TrimSpace(cond.App); app != "" {
		actualApp := strings.TrimSpace(ref.App)
		if actualApp == "" || !matchWildcard(strings.ToLower(app), strings.ToLower(actualApp)) {
			return false
		}
	}
	for key, want := range cond.Labels {
		got, exists := ref.Labels[key]
		if !exists || strings.TrimSpace(got) == "" {
			return false
		}
		if want != "*" && !matchWildcard(want, got) {
			return false
		}
	}
	return true
}

func collapseWildcards(pattern string) string {
	if !strings.Contains(pattern, "**") {
		return pattern
	}
	var b strings.Builder
	b.Grow(len(pattern))
	prevStar := false
	for i := 0; i < len(pattern); i++ {
		if pattern[i] == '*' {
			if prevStar {
				continue
			}
			prevStar = true
		} else {
			prevStar = false
		}
		b.WriteByte(pattern[i])
	}
	return b.String()
}

// matchWildcard performs simple '*' wildcard matching across arbitrary strings
// (including paths containing '/').
func matchWildcard(pattern, value string) bool {
	pattern = collapseWildcards(pattern)
	if pattern == "*" {
		return true
	}
	if !strings.Contains(pattern, "*") {
		return pattern == value
	}
	parts := strings.Split(pattern, "*")
	if !strings.HasPrefix(value, parts[0]) {
		return false
	}
	rest := value[len(parts[0]):]
	last := parts[len(parts)-1]
	if !strings.HasSuffix(rest, last) {
		return false
	}
	rest = rest[:len(rest)-len(last)]
	for _, middle := range parts[1 : len(parts)-1] {
		if middle == "" {
			continue
		}
		idx := strings.Index(rest, middle)
		if idx < 0 {
			return false
		}
		rest = rest[idx+len(middle):]
	}
	return true
}

// BlockedTerminalPushEnqueuer enqueues a mobile push notification inside the
// active database transaction when a herdr-core terminal transitions into
// blocked state.
type BlockedTerminalPushEnqueuer func(ctx context.Context, tx pgx.Tx, args mobilepush.TerminalBlockedArgs) error

// SetBlockedTerminalPushEnqueuer connects the transactional mobile push
// enqueuer used when a herdr-core terminal transitions into blocked state.
// Leaving it nil disables blocked-terminal mobile push notifications.
func (s *Service) SetBlockedTerminalPushEnqueuer(enqueuer BlockedTerminalPushEnqueuer) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.blockedTerminalPushEnqueuer = enqueuer
	s.mu.Unlock()
}

func (s *Service) blockedPushEnqueuer() BlockedTerminalPushEnqueuer {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	enqueuer := s.blockedTerminalPushEnqueuer
	s.mu.RUnlock()
	return enqueuer
}

// HasBlockedTerminalPushEnqueuer reports whether blocked-terminal mobile push
// notifications are enabled on this Service.
func (s *Service) HasBlockedTerminalPushEnqueuer() bool {
	return s.blockedPushEnqueuer() != nil
}

// HerdrCoreBlockedPushArgs builds the mobilepush.TerminalBlockedArgs payload
// for a blocked herdr-core terminal report.
func HerdrCoreBlockedPushArgs(tenantID string, report HerdrCoreReport) mobilepush.TerminalBlockedArgs {
	address := truncateRunes(strings.TrimSpace(report.Address), 256)
	roomID := ""
	if report.Labels != nil {
		roomID = truncateRunes(strings.TrimSpace(report.Labels[HerdrCoreLabelRoom]), 128)
	}
	return mobilepush.TerminalBlockedArgs{
		TenantID:   strings.TrimSpace(tenantID),
		RoomID:     roomID,
		TerminalID: report.ComputerID + "/" + address,
		EventID:    herdrCoreExternalID(report.ComputerID, address, report.Turn, report.StatusMs),
		Turn:       "blocked",
	}
}

// EnqueueBlockedTerminalPushTx enqueues one mobilepush.TerminalBlockedArgs
// River job inside tx when at least one approved paired phone in args.TenantID
// has an active push grant. Deployments without a push-enabled phone skip
// insertion cleanly without failing the caller's transaction.
func EnqueueBlockedTerminalPushTx(ctx context.Context, tx pgx.Tx, args mobilepush.TerminalBlockedArgs) error {
	if strings.TrimSpace(args.TenantID) == "" || strings.TrimSpace(args.TerminalID) == "" {
		return nil
	}
	var hasPushTarget bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1
		FROM paired_phones p
		JOIN actors human ON human.account_id = p.account_id AND human.kind = 'human'
		WHERE human.tenant_id = $1
		  AND p.removed_at IS NULL
		  AND p.approved_at IS NOT NULL
		  AND p.push_grant IS NOT NULL
	)`, args.TenantID).Scan(&hasPushTarget); err != nil {
		return err
	}
	if !hasPushTarget {
		return nil
	}
	opts := args.InsertOpts()
	opts.UniqueOpts = jobs.UniqueUnfinished
	return jobs.InsertTx(ctx, tx, args, &opts)
}

// EnqueueHerdrCoreEvent records a herdr-core report from an enrolled Local
// Computer. Every valid event broadcasts a real-time herdr-core SSE
// invalidation hint for the owner's Tenant; agent_blocked, agent_finished, and
// agent_error transitions are also queued for proactive judgment, and fresh
// transitions into blocked state enqueue a mobile push job when configured.
func (s *Service) EnqueueHerdrCoreEvent(ctx context.Context, report HerdrCoreReport) error {
	address, validAddress := validHerdrTargetToken(report.Address)
	if !validHerdrCoreEventKind(report.Kind) || !validAddress || report.Turn < 0 || report.StatusMs < 0 {
		return ErrInvalidEvent
	}
	report.Address = address
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	queries := store.New(tx)
	computer, err := queries.GetAgentRuntimeLocalComputer(ctx, report.ComputerID)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && computer.RemovedAt.Valid {
		return ErrUnknownComputer
	}
	if err != nil {
		return err
	}
	enteredBlocked, err := syncHerdrCoreTerminalAlert(ctx, tx, queries, computer.OwnerTenantID, computer.OwnerActorID, report)
	if err != nil {
		return err
	}
	if enqueuer := s.blockedPushEnqueuer(); enteredBlocked && !report.SuppressPhonePush && enqueuer != nil {
		if err := enqueuer(ctx, tx, HerdrCoreBlockedPushArgs(computer.OwnerTenantID, report)); err != nil {
			return err
		}
	}
	if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: computer.OwnerTenantID,
		Resource: realtime.InvalidateHerdrCore,
		ID:       report.ComputerID,
	}); err != nil {
		return err
	}
	if report.Kind != HerdrCoreTerminalChanged {
		if err := EnqueueEventTx(ctx, tx, HerdrCoreEvent(computer.OwnerTenantID, computer.OwnerActorID, report)); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func validHerdrCoreEventKind(kind string) bool {
	return kind == HerdrCoreAgentBlocked ||
		kind == HerdrCoreAgentFinished ||
		kind == HerdrCoreAgentError ||
		kind == HerdrCoreTerminalChanged
}

func herdrCoreReportIsBlocked(report HerdrCoreReport) bool {
	return report.Kind == HerdrCoreAgentBlocked ||
		(report.Status != nil && strings.EqualFold(strings.TrimSpace(report.Status.State), "blocked"))
}

func syncHerdrCoreTerminalAlert(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	tenantID, ownerActorID string,
	report HerdrCoreReport,
) (bool, error) {
	address := truncateRunes(strings.TrimSpace(report.Address), 256)
	if !herdrCoreReportIsBlocked(report) {
		return false, queries.DeleteHerdrCoreTerminalAlert(ctx, store.DeleteHerdrCoreTerminalAlertParams{
			ComputerID: report.ComputerID,
			Address:    address,
		})
	}
	blockKind := ""
	blockReason := ""
	if report.Status != nil {
		blockKind = strings.TrimSpace(report.Status.Kind)
		blockReason = strings.TrimSpace(report.Status.Msg)
	}
	roomID := ""
	workItemID := ""
	if report.Labels != nil {
		roomID = strings.TrimSpace(report.Labels[HerdrCoreLabelRoom])
		workItemID = strings.TrimSpace(report.Labels[HerdrCoreLabelWorkItem])
	}
	var enteredBlocked bool
	err := tx.QueryRow(ctx, `INSERT INTO herdr_core_terminal_alerts (
		computer_id, address, tenant_id, owner_actor_id, machine, turn, status_ms,
		app, name, cwd, title, room_id, work_item_id, block_kind, block_reason, tail, updated_at
	)
	VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, clock_timestamp())
	ON CONFLICT (computer_id, address) DO UPDATE
	SET tenant_id = EXCLUDED.tenant_id,
		owner_actor_id = EXCLUDED.owner_actor_id,
		machine = EXCLUDED.machine,
		turn = EXCLUDED.turn,
		status_ms = EXCLUDED.status_ms,
		app = EXCLUDED.app,
		name = EXCLUDED.name,
		cwd = EXCLUDED.cwd,
		title = EXCLUDED.title,
		room_id = EXCLUDED.room_id,
		work_item_id = EXCLUDED.work_item_id,
		block_kind = EXCLUDED.block_kind,
		block_reason = EXCLUDED.block_reason,
		tail = EXCLUDED.tail,
		updated_at = clock_timestamp()
	RETURNING (xmax = 0)`,
		report.ComputerID,
		address,
		tenantID,
		ownerActorID,
		truncateRunes(strings.TrimSpace(report.Machine), 128),
		report.Turn,
		report.StatusMs,
		truncateRunes(report.App(), 120),
		truncateRunes(strings.TrimSpace(report.Name), 200),
		truncateRunes(strings.TrimSpace(report.Cwd), 4096),
		truncateRunes(strings.TrimSpace(report.Title), 500),
		truncateRunes(roomID, 128),
		truncateRunes(workItemID, 128),
		truncateRunes(blockKind, 120),
		truncateRunes(blockReason, 2000),
		truncateTailRunes(report.Tail, 16000),
	).Scan(&enteredBlocked)
	return enteredBlocked, err
}

func truncateRunes(value string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(value) <= limit {
		return value
	}
	runes := []rune(value)
	return string(runes[:limit])
}

func truncateTailRunes(value string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(value) <= limit {
		return value
	}
	runes := []rune(value)
	return string(runes[len(runes)-limit:])
}

const maxHerdrCoreEventLabels = 64

func boundHerdrCoreLabels(labels map[string]string) map[string]string {
	if len(labels) == 0 {
		return nil
	}
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	limit := min(len(keys), maxHerdrCoreEventLabels)
	out := make(map[string]string, limit)
	for _, rawKey := range keys {
		if len(out) >= maxHerdrCoreEventLabels {
			break
		}
		key := truncateRunes(strings.TrimSpace(rawKey), 128)
		if key == "" {
			continue
		}
		out[key] = truncateRunes(strings.TrimSpace(labels[rawKey]), 256)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// HerdrCoreEvent builds the proactive Event for a herdr-core report. Each
// (address, turn, status_ms) tuple names one terminal state so repeated reports
// are deduplicated while subsequent turns or status transitions are judged
// independently.
func HerdrCoreEvent(tenantID, ownerActorID string, report HerdrCoreReport) Event {
	address := truncateRunes(strings.TrimSpace(report.Address), 256)
	what := "A coding agent is waiting for an answer"
	switch report.Kind {
	case HerdrCoreAgentFinished:
		what = "A coding agent finished its work"
	case HerdrCoreAgentError:
		what = "A coding agent reported an error"
	}
	machine := truncateRunes(strings.TrimSpace(report.Machine), 128)
	machineLabel := machine
	if machineLabel == "" {
		machineLabel = "local"
	}
	app := truncateRunes(report.App(), 120)
	statusLine := ""
	blockKind := ""
	blockReason := ""
	if report.Status != nil {
		statusLine = truncateRunes(strings.TrimSpace(report.Status.State), 120)
		msg := truncateRunes(strings.TrimSpace(report.Status.Msg), 2000)
		if report.Kind == HerdrCoreAgentBlocked {
			blockKind = truncateRunes(strings.TrimSpace(report.Status.Kind), 120)
			blockReason = msg
		} else if msg != "" {
			if statusLine != "" {
				statusLine += ": " + msg
			} else {
				statusLine = msg
			}
		}
	}
	copiedLabels := boundHerdrCoreLabels(report.Labels)
	labelSummary := truncateRunes(formatHerdrCoreLabels(copiedLabels), 1500)
	cwd := truncateRunes(strings.TrimSpace(report.Cwd), 2048)
	summary := summaryLines(
		[2]string{"What", what},
		[2]string{"Machine", machineLabel},
		[2]string{"Terminal", address},
		[2]string{"App", app},
		[2]string{"Agent name", truncateRunes(strings.TrimSpace(report.Name), 200)},
		[2]string{"Template", truncateRunes(strings.TrimSpace(report.Template), 120)},
		[2]string{"Parent", truncateRunes(strings.TrimSpace(report.Parent), 256)},
		[2]string{"Directory", cwd},
		[2]string{"Title", truncateRunes(strings.TrimSpace(report.Title), 500)},
		[2]string{"Status", statusLine},
		[2]string{"Block kind", blockKind},
		[2]string{"Block reason", blockReason},
		[2]string{"Labels", labelSummary},
		[2]string{"Last lines of the terminal", truncateTailRunes(report.Tail, 6000)},
	)
	state := herdrCoreStateKey(report.Turn, report.StatusMs)
	return Event{
		ComputerID:   report.ComputerID,
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
		Source:       SourceHerdrCore,
		Kind:         report.Kind,
		ExternalID:   herdrCoreExternalID(report.ComputerID, address, report.Turn, report.StatusMs),
		State:        state,
		Summary:      summary,
		Actor:        &EventActor{Kind: EventActorSystem, DisplayName: app},
		HerdrCore: &HerdrCoreTerminalRef{
			Address:     address,
			Machine:     machine,
			Turn:        report.Turn,
			StatusMs:    report.StatusMs,
			App:         app,
			Cwd:         cwd,
			Parent:      truncateRunes(strings.TrimSpace(report.Parent), 256),
			Labels:      copiedLabels,
			BlockKind:   blockKind,
			BlockReason: blockReason,
		},
	}
}

func herdrCoreExternalID(computerID, address string, turn, statusMs int64) string {
	return computerID + "/" + address + "/" + strconv.FormatInt(turn, 10) + "/" + strconv.FormatInt(statusMs, 10)
}

func herdrCoreStateKey(turn, statusMs int64) string {
	return strconv.FormatInt(turn, 10) + ":" + strconv.FormatInt(statusMs, 10)
}

func formatHerdrCoreLabels(labels map[string]string) string {
	if len(labels) == 0 {
		return ""
	}
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+"="+labels[k])
	}
	return strings.Join(parts, ", ")
}

// HerdrCoreAskable reports whether a question card may be bound to this
// herdr-core terminal state (address, turn, status_ms) now.
func (s *Service) HerdrCoreAskable(ctx context.Context, owner Owner, computerID, address string, turn, statusMs int64) (HerdrAsk, error) {
	state := herdrCoreStateKey(turn, statusMs)
	matter := eventMatter(SourceHerdrCore, herdrCoreExternalID(computerID, address, turn, statusMs), state)
	queries := store.New(s.pool)
	now := s.clockNow()
	for _, day := range []time.Time{Day(now), Day(now.Add(-24 * time.Hour))} {
		reminded, err := queries.GetProactiveSignalReminded(ctx, store.GetProactiveSignalRemindedParams{
			TenantID: owner.TenantID, OwnerActorID: owner.ActorID, Source: "event", SourceKey: SourceKey("event", matter, day),
		})
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			return HerdrAskUnreported, err
		}
		if reminded {
			return HerdrAskAllowed, nil
		}
		if quietHour(now) {
			return HerdrAskGated, nil
		}
		return HerdrAskAllowed, nil
	}
	return HerdrAskUnreported, nil
}
