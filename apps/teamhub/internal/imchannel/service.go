// Package imchannel manages encrypted network IM channel bindings, stateless
// pairing tokens, Room-scoped inbound/outbound proxying, and wake dispatch.
package imchannel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	// ErrUnavailable reports that secret storage or Node Services supervision is not configured.
	ErrUnavailable = errors.New("im channels unavailable")
	// ErrUnsupported reports a provider name that is not implemented in this build.
	ErrUnsupported = errors.New("im channel provider unsupported")
	// ErrNotFound reports a missing binding, Room, Document, Decision, or pairing session.
	ErrNotFound = errors.New("im channel not found")
	// ErrInvalid reports malformed or out-of-range request input.
	ErrInvalid = errors.New("im channel input invalid")
	// ErrForbidden reports an unauthorized external sender or forbidden decision action.
	ErrForbidden = errors.New("im channel access forbidden")
	// ErrConflict reports a conflicting state (stale decision, reused idempotency key, or inactive peer).
	ErrConflict = errors.New("im channel conflict")
	// ErrBotAlreadyBound wraps ErrConflict when another active binding already owns the same verified bot_id.
	ErrBotAlreadyBound = fmt.Errorf("%w: bot is already connected to another active channel", ErrConflict)
	// ErrDecisionConflict wraps ErrConflict when a decision card is no longer pending.
	ErrDecisionConflict = fmt.Errorf("%w: decision is no longer pending", ErrConflict)
	// ErrStaleCardState wraps ErrConflict when a pending card or active_card_ref update
	// attempts to regress behind a newer persisted version, question step, or closed decision.
	ErrStaleCardState = fmt.Errorf("%w: pending card state is stale or already superseded", ErrConflict)
	// ErrRoomDeleting wraps ErrConflict when the Channel Room is currently being deleted.
	ErrRoomDeleting = fmt.Errorf("%w: channel room is being deleted", ErrConflict)
	// ErrNodeServicesError reports an upstream error talking to the Node Services channels role.
	ErrNodeServicesError = errors.New("node services channels error")
	// ErrRevokeSyncPending wraps ErrNodeServicesError when a binding was irreversibly
	// disabled, deleted, or rotated in PostgreSQL, but Node Services could not confirm
	// synchronous runner termination yet (background retry continues).
	ErrRevokeSyncPending = fmt.Errorf("%w: binding revoked in database; runner stop pending confirmation", ErrNodeServicesError)
)

const (
	pairingTTL              = 10 * time.Minute
	maxEmptyOutboundPages   = 20
	wakePerRoomTimeout      = 2 * time.Second
	revokeSyncTimeout       = 3 * time.Second
	reconcileBestEffortTTL  = 10 * time.Second
	maxWakeConcurrency      = 8
	watchedRoomsCacheTTL    = 5 * time.Second
	revokedBindingRetention = 24 * time.Hour
	maxRevokedBindings      = 10_000
)

var defaultRevokeRetryDelays = []time.Duration{
	200 * time.Millisecond,
	500 * time.Millisecond,
	1 * time.Second,
	2 * time.Second,
}

// SupportedProviders lists the network IM providers currently implemented in this build.
var SupportedProviders = RegisteredProviderIDs()

// IsSupportedProvider reports whether provider is a built-in provider
// implemented in this build or a valid namespaced local plugin channel ID.
func IsSupportedProvider(provider string) bool {
	if collaboration.IsPluginChannel(provider) {
		return true
	}
	for _, p := range SupportedProviders {
		if p == provider {
			return true
		}
	}
	return false
}

// Plugin exposes only server-installed channel metadata to the product client.
type Plugin = httpapi.IMChannelPlugin

// inboundStateStore holds the shared store operations used both by Store and by
// transactional binding guards in inbound.go.
type inboundStateStore interface {
	GetIMChannelDecisionState(ctx context.Context, decisionID string) (store.GetIMChannelDecisionStateRow, error)
	MergeIMChannelAdapterState(ctx context.Context, arg store.MergeIMChannelAdapterStateParams) error
}

// Store is the minimal persistence contract required by Service.
type Store interface {
	inboundStateStore
	GetAgentRuntimeLocalComputer(ctx context.Context, computerID string) (store.RuntimeLocalComputer, error)
	ListIMChannelBindingsForActor(ctx context.Context, arg store.ListIMChannelBindingsForActorParams) ([]store.ImChannelBinding, error)
	GetIMChannelBindingForActor(ctx context.Context, arg store.GetIMChannelBindingForActorParams) (store.ImChannelBinding, error)
	GetIMChannelBindingByID(ctx context.Context, id string) (store.ImChannelBinding, error)
	ListEnabledIMChannelBindings(ctx context.Context) ([]store.ListEnabledIMChannelBindingsRow, error)
	ListEnabledIMChannelWakeRoomIDs(ctx context.Context) ([]string, error)
	HasEnabledIMChannelBindingForRoom(ctx context.Context, roomID string) (bool, error)
	GetChannelRoomForActor(ctx context.Context, arg store.GetChannelRoomForActorParams) (store.GetChannelRoomForActorRow, error)
	ListDecisionsByMessages(ctx context.Context, messageIds []string) ([]store.ListDecisionsByMessagesRow, error)
	IsDocumentBoundToRoom(ctx context.Context, arg store.IsDocumentBoundToRoomParams) (bool, error)
	MarkIMChannelPairingStarted(ctx context.Context, id string) error
	BeginIMChannelPairing(ctx context.Context, arg store.BeginIMChannelPairingParams) (int64, error)
	CompleteIMChannelSessionCleanup(ctx context.Context, id string) error
	UpsertIMChannelBinding(ctx context.Context, arg store.UpsertIMChannelBindingParams) (store.ImChannelBinding, error)
	SetIMChannelBindingEnabled(ctx context.Context, arg store.SetIMChannelBindingEnabledParams) (store.ImChannelBinding, error)
	DeleteIMChannelBindingAndRecordPendingRevoke(ctx context.Context, arg store.DeleteIMChannelBindingAndRecordPendingRevokeParams) (string, error)
	ListIMChannelPendingRevokesForActor(ctx context.Context, arg store.ListIMChannelPendingRevokesForActorParams) ([]store.ImChannelPendingRevoke, error)
	DeleteIMChannelPendingRevoke(ctx context.Context, bindingID string) error
	UpdateIMChannelRuntimeState(ctx context.Context, arg store.UpdateIMChannelRuntimeStateParams) (store.UpdateIMChannelRuntimeStateRow, error)
	ClearIMChannelPendingCardByDecision(ctx context.Context, arg store.ClearIMChannelPendingCardByDecisionParams) error
	UpsertConfiguredIMChannelBinding(ctx context.Context, arg store.UpsertConfiguredIMChannelBindingParams) (store.ImChannelBinding, error)
	IssueIMChannelPairingChallenge(ctx context.Context, arg store.IssueIMChannelPairingChallengeParams) (store.ImChannelBinding, error)
	ClaimIMChannelPairingChallenge(ctx context.Context, arg store.ClaimIMChannelPairingChallengeParams) (store.ImChannelBinding, error)
	RecordIMChannelPairingFailedAttempt(ctx context.Context, arg store.RecordIMChannelPairingFailedAttemptParams) (store.RecordIMChannelPairingFailedAttemptRow, error)
	HasActiveIMChannelBindingForBot(ctx context.Context, arg store.HasActiveIMChannelBindingForBotParams) (bool, error)
	GetAnotherMeChat(ctx context.Context, arg store.GetAnotherMeChatParams) (store.GetAnotherMeChatRow, error)
}

// Collaboration is the TeamHub Room/Message service surface used by Service.
type Collaboration interface {
	OpenAnotherMeChannel(ctx context.Context, accountID, tenantID string, channel httpapi.RoomChannel, label string) (collaboration.DirectRoom, error)
	CreateMessage(ctx context.Context, accountID, roomID string, request httpapi.MessageCreateRequest, content collaboration.MessageContent, key string) (idempotency.Result, error)
	ListMessages(ctx context.Context, accountID, roomID string, page collaboration.Page, stages collaboration.MessageReadStages) (httpapi.MessagePage, error)
	ListRoomEvents(ctx context.Context, accountID, roomID string, after int64, limit int32) (collaboration.RoomEventPage, error)
}

// Decisions is the TeamHub Decision Card service surface used to submit IM answers.
type Decisions interface {
	DecideDecision(ctx context.Context, accountID, decisionID string, command typedcard.DecisionAnswerCommand) (typedcard.CreateResult, error)
}

// NodePairingResult mirrors a pairing response returned by Node Services.
type NodePairingResult struct {
	PairingID   string
	Provider    string
	Status      string
	Challenge   *httpapi.IMChannelAuthChallenge
	QRCodeURL   string
	ErrorCode   string
	Credentials map[string]any
	Config      map[string]any
}

// NodeClient talks to the Node Services channels role over the internal HTTP API.
type NodeClient interface {
	Plugins(ctx context.Context) ([]Plugin, error)
	Reconcile(ctx context.Context) (int, error)
	RevokeBinding(ctx context.Context, bindingID, reason string) error
	WakeRoom(ctx context.Context, roomID string) error
	StartPairing(ctx context.Context, provider string, target *ChannelTarget) (NodePairingResult, error)
	PollPairing(ctx context.Context, pairingID string) (NodePairingResult, error)
	SubmitPairingVerifyCode(ctx context.Context, pairingID, verifyCode string) (NodePairingResult, error)
	TestChannel(ctx context.Context, provider string, credentials, cfg map[string]any) (NodeTestResult, error)
}

// Binding is the public safe view of one IM channel binding (never exposes credentials).
type Binding struct {
	ComputerID               string
	Fingerprint              string
	ID                       string
	Provider                 string
	Region                   string
	Enabled                  bool
	DisplayLabel             string
	BotUsername              string
	LinkedAccountID          string
	RemoteUserID             string
	RemoteDisplayName        string
	PairingActive            bool
	PairingExpiresAt         *time.Time
	PairingLocked            bool
	PairingAttemptsRemaining *int
	RuntimeStatus            string
	RuntimeErrorCode         string
	CooldownUntil            *time.Time
	LastInboundAt            *time.Time
	LastOutboundAt           *time.Time
	CreatedAt                time.Time
	UpdatedAt                time.Time
}

// ListResult is returned to the Web Settings UI.
type ListResult struct {
	Available          bool
	SupportedProviders []string
	Plugins            []Plugin
	Bindings           []Binding
}

// PairingSession is the public view of an interactive pairing flow.
type PairingSession struct {
	PairingID string
	Provider  string
	Status    string
	Challenge *httpapi.IMChannelAuthChallenge
	QRCodeURL string
	ErrorCode string
	Binding   *Binding
}

// InternalBinding carries decrypted credentials and live cursors for Node Services.
type InternalBinding struct {
	CleanupPending    bool
	ID                string
	TenantID          string
	AccountID         string
	HumanActorID      string
	Provider          string
	Enabled           bool
	Credentials       map[string]any
	Config            map[string]any
	AdapterState      map[string]any
	AnotherMeActorID  string
	AnotherMeRoomID   string
	OutboundRoomID    string
	OutboundRoomSeq   int64
	OutboundRoomEpoch int64
	PendingCard       map[string]any
	RuntimeStatus     string
	RuntimeErrorCode  string
	CooldownUntil     *time.Time
	PairingActive     bool
	PairingLocked     bool
}

// StatusUpdate describes one runtime status/cursor update from Node Services.
type StatusUpdate struct {
	CleanupComplete                     bool
	RuntimeStatus                       *string
	RuntimeErrorCode                    *string
	ClearErrorCode                      bool
	CooldownUntil                       *time.Time
	ClearCooldown                       bool
	ConditionalRuntimeClear             bool
	MonotonicCooldownRestore            bool
	ExpectedRuntimeStatus               *string
	ExpectedRuntimeErrorCode            *string
	ExpectedCooldownUntil               *time.Time
	ExpectedCooldownAbsent              bool
	ExpectedQuestionWalDecisionID       *string
	ExpectedQuestionWalSourceExternalID *string
	ExpectedQuestionWalStepIndex        *int64
	ExpectedOutboundIntentID            *string
	AdapterStatePatch                   map[string]any
	OutboundRoomID                      *string
	ExpectedOutboundRoomID              *string
	OutboundRoomSeq                     *int64
	ExpectedOutboundRoomEpoch           *int64
	PendingCard                         map[string]any
	ClearPendingCard                    bool
	ClearPendingCardDecisionID          *string
	TouchInbound                        bool
	TouchOutbound                       bool
}

// StatusReportResult carries the authoritative post-update runtime snapshot
// returned by ReportStatusWithResult.
type StatusReportResult struct {
	RuntimeCleared         bool
	RuntimeStatus          string
	RuntimeErrorCode       string
	CooldownUntil          *time.Time
	PendingCard            map[string]any
	ActiveCardRef          map[string]any
	CardStateAuthoritative bool
}

// InboundInput carries one inbound IM message from Node Services.
type InboundInput struct {
	ExternalID          string
	SenderExternalID    string
	Text                string
	AttachmentUploadIDs []string
	ContextMessageIDs   []string
	AdapterStatePatch   map[string]any
}

// InboundResult reports how an inbound IM message was handled.
type InboundResult struct {
	Accepted  bool
	Kind      string
	RoomID    string
	MessageID string
}

// RecentMessage is a minimal chronological message projection for quote matching.
type RecentMessage struct {
	ID                  string
	RawMessage          string
	AttachmentFilenames []string
}

// OutboundDocument identifies one document attached to an outbound Room event.
type OutboundDocument struct {
	DocumentID string
	Filename   string
	MediaType  string
}

// OutboundEvent is a projected Room event ready for external IM delivery.
type OutboundEvent struct {
	RoomSeq         int64
	EventType       string
	MessageID       string
	AuthorActorID   string
	AuthorKind      string
	MessageKind     string
	RawMessage      string
	Card            map[string]any
	Documents       []OutboundDocument
	HasHTMLFragment bool
}

// OutboundPage is one page of projected Room events for a bound Human's Channel Room.
type OutboundPage struct {
	RoomID           string
	AnotherMeActorID string
	HumanActorID     string
	LatestRoomSeq    int64
	HasMore          bool
	Items            []OutboundEvent
}

// Service coordinates IM channel bindings, stateless pairing tokens, Room-scoped
// inbound/outbound proxying, and wake dispatch.
type Service struct {
	pluginMu sync.RWMutex
	plugins  []Plugin

	store     Store
	collab    Collaboration
	decisions Decisions
	box       *secretbox.Box
	node      NodeClient
	logger    *slog.Logger
	now       func() time.Time

	watchMu             sync.Mutex
	watchGen            uint64
	watchedRooms        map[string]struct{}
	watchedRoomsExpires time.Time

	instanceID          string
	bindingEpoch        atomic.Uint64
	revokedMu           sync.RWMutex
	revokedBindings     map[string]time.Time
	pendingRevokes      map[string]struct{}
	revokeRetryInFlight map[string]struct{}
	revokeRetryDelays   []time.Duration

	lifecycleMu   sync.Mutex
	lifecycleCtx  context.Context
	lifecycleStop context.CancelFunc
	closing       bool
	inFlight      int
	closeOnce     sync.Once
	closeDone     chan struct{}
	bgWG          sync.WaitGroup
}

// New builds an IM channel service. A nil box or node client keeps channels unavailable.
func New(s Store, collab Collaboration, decisions Decisions, box *secretbox.Box, node NodeClient, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.Default()
	}
	lifecycleCtx, lifecycleStop := context.WithCancel(context.Background())
	svc := &Service{
		store:               s,
		collab:              collab,
		decisions:           decisions,
		box:                 box,
		node:                node,
		logger:              logger,
		now:                 time.Now,
		instanceID:          idgen.New("imci"),
		revokedBindings:     make(map[string]time.Time),
		pendingRevokes:      make(map[string]struct{}),
		revokeRetryInFlight: make(map[string]struct{}),
		lifecycleCtx:        lifecycleCtx,
		lifecycleStop:       lifecycleStop,
		closeDone:           make(chan struct{}),
	}
	svc.bindingEpoch.Store(1)
	return svc
}

func (s *Service) ensureLifecycleLocked() {
	if s.lifecycleCtx == nil {
		s.lifecycleCtx, s.lifecycleStop = context.WithCancel(context.Background())
	}
	if s.closeDone == nil {
		s.closeDone = make(chan struct{})
	}
}

func (s *Service) tryStartBackground() (context.Context, bool) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closing {
		return nil, false
	}
	s.ensureLifecycleLocked()
	s.inFlight++
	s.bgWG.Add(1)
	return s.lifecycleCtx, true
}

func (s *Service) finishBackground() {
	s.lifecycleMu.Lock()
	s.inFlight--
	s.lifecycleMu.Unlock()
	s.bgWG.Done()
}

// BeginClose stops accepting new background revoke-retry or reconcile tasks and
// cancels the service lifecycle context without blocking on in-flight work.
func (s *Service) BeginClose() {
	if s == nil {
		return
	}
	s.closeOnce.Do(func() {
		s.lifecycleMu.Lock()
		s.ensureLifecycleLocked()
		s.closing = true
		cancel := s.lifecycleStop
		hasInFlight := s.inFlight > 0
		closeDone := s.closeDone
		s.lifecycleMu.Unlock()

		if cancel != nil {
			cancel()
		}
		if !hasInFlight {
			s.bgWG.Wait()
			close(closeDone)
			return
		}
		go func() {
			s.bgWG.Wait()
			close(closeDone)
		}()
	})
}

// CloseContext cancels all background tasks owned by Service and waits until
// every tracked goroutine exits or ctx expires.
func (s *Service) CloseContext(ctx context.Context) error {
	if s == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	s.BeginClose()
	select {
	case <-s.closeDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close cancels all background tasks owned by Service and waits until they exit.
func (s *Service) Close() {
	_ = s.CloseContext(context.Background())
}

// InstanceID returns the unique boot identifier for this Service instance so
// Node Services can distinguish a TeamHub restart from a stale out-of-order epoch.
func (s *Service) InstanceID() string {
	return s.instanceID
}

// BindingEpoch returns the monotonically increasing binding lifecycle epoch.
func (s *Service) BindingEpoch() uint64 {
	if v := s.bindingEpoch.Load(); v > 0 {
		return v
	}
	return 1
}

// CheckBindingActive verifies that bindingID has not been revoked and is currently enabled.
func (s *Service) CheckBindingActive(ctx context.Context, bindingID string) (uint64, error) {
	if strings.TrimSpace(bindingID) == "" {
		return 0, ErrInvalid
	}
	if _, err := s.loadEnabledBinding(ctx, bindingID); err != nil {
		return 0, err
	}
	return s.BindingEpoch(), nil
}

// Available reports whether secret encryption and Node Services channel supervision are configured.
func (s *Service) Available() bool {
	return s.box != nil && s.node != nil
}

// Refresh from the channels role on Settings reads. Polls use the last successful
// snapshot so they do not make another request on each authorization step.
func (s *Service) loadPlugins(ctx context.Context, refresh bool) ([]Plugin, error) {
	s.pluginMu.RLock()
	cached := s.plugins
	s.pluginMu.RUnlock()
	if s.node == nil || (!refresh && cached != nil) {
		return cached, nil
	}
	list, err := s.node.Plugins(ctx)
	if err != nil {
		return cached, err
	}
	s.pluginMu.Lock()
	s.plugins = list
	s.pluginMu.Unlock()
	return list, nil
}

// PluginName resolves an installed server plugin for a Channel Room.
func (s *Service) PluginName(ctx context.Context, id string) (string, error) {
	plugins, err := s.loadPlugins(ctx, false)
	if err != nil || s.node == nil {
		return "", ErrUnavailable
	}
	for _, p := range plugins {
		if p.Id == id {
			return p.Name, nil
		}
	}
	return "", ErrUnsupported
}

func (s *Service) checkProvider(ctx context.Context, id string) error {
	if collaboration.IsPluginChannel(id) {
		return nil
	}
	_, err := s.PluginName(ctx, id)
	return err
}

// ListForActor returns supported providers and the Human Actor's current bindings.
func (s *Service) ListForActor(ctx context.Context, tenantID, humanActorID string) (ListResult, error) {
	rows, err := s.store.ListIMChannelBindingsForActor(ctx, store.ListIMChannelBindingsForActorParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
	})
	if err != nil {
		return ListResult{}, err
	}
	bindings := make([]Binding, 0, len(rows))
	for _, row := range rows {
		bindings = append(bindings, s.bindingFromRow(row))
	}
	plugins, loadErr := s.loadPlugins(ctx, true)
	if plugins == nil {
		plugins = []Plugin{}
	}
	providers := append([]string(nil), SupportedProviders...)
	for _, p := range plugins {
		if !slices.Contains(providers, p.Id) {
			providers = append(providers, p.Id)
		}
	}
	return ListResult{
		Available: s.Available() && loadErr == nil, Plugins: plugins, SupportedProviders: providers,
		Bindings: bindings,
	}, nil
}

func (s *Service) getBindingForActor(ctx context.Context, tenantID, humanActorID, provider string) (store.ImChannelBinding, error) {
	row, err := s.store.GetIMChannelBindingForActor(ctx, store.GetIMChannelBindingForActorParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
		Provider:     provider,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return store.ImChannelBinding{}, ErrNotFound
	}
	if err != nil {
		return store.ImChannelBinding{}, err
	}
	return row, nil
}

func (s *Service) ensureBotNotActiveElsewhere(
	ctx context.Context,
	provider, botID, excludeTenantID, excludeHumanActorID string,
) error {
	trimmedBotID := strings.TrimSpace(botID)
	if trimmedBotID == "" {
		return nil
	}
	conflict, err := s.store.HasActiveIMChannelBindingForBot(ctx, store.HasActiveIMChannelBindingForBotParams{
		Provider:            provider,
		BotID:               trimmedBotID,
		ExcludeTenantID:     excludeTenantID,
		ExcludeHumanActorID: excludeHumanActorID,
	})
	if err != nil {
		return err
	}
	if conflict {
		return ErrBotAlreadyBound
	}
	return nil
}

func (s *Service) ensureBindingBotNotActiveElsewhere(ctx context.Context, binding store.ImChannelBinding) error {
	botID := stringField(decodeObjectJSON(binding.ConfigJson), "bot_id")
	return s.ensureBotNotActiveElsewhere(ctx, binding.Provider, botID, binding.TenantID, binding.HumanActorID)
}

type txCapableStore interface {
	BeginIMChannelTx(ctx context.Context) (pgx.Tx, bool, error)
	WithTx(tx pgx.Tx) *store.Queries
}

type actorProviderScope struct {
	tenantID     string
	humanActorID string
	provider     string
}

func actorScope(tenantID, humanActorID, provider string) actorProviderScope {
	return actorProviderScope{
		tenantID:     tenantID,
		humanActorID: humanActorID,
		provider:     provider,
	}
}

// withActorProviderTx serializes binding lifecycle mutations for a given
// (tenant, humanActor, provider) inside a real PostgreSQL transaction guarded
// by pg_advisory_xact_lock so concurrent rebind/rotate/disable/disconnect
// operations always observe and record the actual replaced binding_id atomically.
func (s *Service) withActorProviderTx(
	ctx context.Context,
	scope actorProviderScope,
	fn func(q Store) error,
) error {
	ts, ok := s.store.(txCapableStore)
	if !ok {
		return fn(s.store)
	}
	tx, started, err := ts.BeginIMChannelTx(ctx)
	if err != nil {
		return err
	}
	if !started {
		return fn(s.store)
	}
	defer func() {
		_ = tx.Rollback(ctx)
	}()
	txq := ts.WithTx(tx)
	if err := txq.AcquireIMChannelActorProviderLock(ctx, store.AcquireIMChannelActorProviderLockParams{
		TenantID:     scope.tenantID,
		HumanActorID: scope.humanActorID,
		Provider:     scope.provider,
	}); err != nil {
		return err
	}
	if err := fn(txq); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// SetEnabled enables or disables an existing binding and resets the outbound watermark on re-enable.
func (s *Service) SetEnabled(ctx context.Context, tenantID, accountID, humanActorID, provider string, enabled bool) (Binding, error) {
	// The persisted binding authorizes this toggle even during a catalog outage.
	existing, err := s.getBindingForActor(ctx, tenantID, humanActorID, provider)
	if err != nil {
		return Binding{}, err
	}
	if existing.Enabled == enabled {
		if !enabled {
			// Even when DB is already disabled, drain durable pending revokes and
			// confirm synchronous Node revocation before returning 200 so retries
			// after 503 CHANNEL_REVOKE_PENDING (including across restarts/replicas)
			// never bypass revoke confirmation.
			pendingCount, revokeErr := s.drainPendingRevokes(ctx, tenantID, humanActorID, provider, "")
			if revokeErr == nil && pendingCount == 0 {
				revokeErr = s.revokeBindingSync(ctx, existing.ID, "disabled")
			}
			s.reconcileBestEffort()
			if revokeErr != nil {
				return s.bindingFromRow(existing), revokeErr
			}
		}
		return s.bindingFromRow(existing), nil
	}
	var roomID string
	var latestSeq int64
	var newID string
	if enabled {
		if err := s.ensureBindingBotNotActiveElsewhere(ctx, existing); err != nil {
			return Binding{}, err
		}
		binding := s.bindingFromRow(existing)
		if collaboration.IsPluginChannel(provider) {
			// Check before creating a Room. The conditional UPDATE also guards concurrent removal.
			computer, err := s.store.GetAgentRuntimeLocalComputer(ctx, binding.ComputerID)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return Binding{}, err
			}
			if err != nil || computer.RemovedAt.Valid || computer.OwnerTenantID != tenantID || computer.OwnerActorID != humanActorID {
				return Binding{}, ErrConflict
			}
		}
		newID = idgen.New("imc")
		roomID, latestSeq, err = s.resolveOutboundWatermark(ctx, tenantID, accountID, provider, binding.DisplayLabel)
		if err != nil {
			return Binding{}, err
		}
	}
	var row store.ImChannelBinding
	scope := actorScope(tenantID, humanActorID, provider)
	err = s.withActorProviderTx(ctx, scope, func(q Store) error {
		var txErr error
		row, txErr = q.SetIMChannelBindingEnabled(ctx, store.SetIMChannelBindingEnabledParams{
			NewID:           nullableText(newID),
			Enabled:         enabled,
			OutboundRoomID:  nullableText(roomID),
			OutboundRoomSeq: latestSeq,
			TenantID:        tenantID,
			HumanActorID:    humanActorID,
			Provider:        provider,
			ExpectedID:      existing.ID,
		})
		return txErr
	})
	if errors.Is(err, pgx.ErrNoRows) {
		// A concurrent toggle or re-pair won; report the current row instead.
		current, getErr := s.store.GetIMChannelBindingForActor(ctx, store.GetIMChannelBindingForActorParams{
			TenantID:     tenantID,
			HumanActorID: humanActorID,
			Provider:     provider,
		})
		if errors.Is(getErr, pgx.ErrNoRows) {
			return Binding{}, ErrNotFound
		}
		if getErr != nil {
			return Binding{}, getErr
		}
		if current.ID == existing.ID && current.Enabled != enabled {
			return Binding{}, ErrConflict
		}
		if !enabled && !current.Enabled {
			pendingCount, revokeErr := s.drainPendingRevokes(ctx, tenantID, humanActorID, provider, "")
			if revokeErr == nil && pendingCount == 0 {
				if existing.ID != "" && existing.ID != current.ID {
					revokeErr = s.revokeBindingSync(ctx, existing.ID, "disabled")
				}
				if revokeErr == nil {
					revokeErr = s.revokeBindingSync(ctx, current.ID, "disabled")
				}
			}
			s.reconcileBestEffort()
			if revokeErr != nil {
				return s.bindingFromRow(current), revokeErr
			}
		}
		return s.bindingFromRow(current), nil
	}
	if err != nil {
		if isActiveBotUniqueViolation(err) {
			return Binding{}, ErrBotAlreadyBound
		}
		return Binding{}, err
	}
	if enabled && roomID != "" {
		s.watchRoom(roomID)
	} else {
		s.invalidateWatchedRooms()
	}
	var revokeErr error
	if !enabled {
		var pendingCount int
		pendingCount, revokeErr = s.drainPendingRevokes(ctx, tenantID, humanActorID, provider, "")
		if revokeErr == nil && pendingCount == 0 {
			revokeErr = s.revokeBindingSync(ctx, existing.ID, "disabled")
		}
	} else if row.ID != existing.ID {
		_, revokeErr = s.drainPendingRevokes(ctx, tenantID, humanActorID, provider, row.ID)
	}
	s.reconcileBestEffort()
	if revokeErr != nil {
		return s.bindingFromRow(row), revokeErr
	}
	return s.bindingFromRow(row), nil
}

// Disconnect atomically deletes an IM channel binding and persists a durable pending-revoke
// record in the same PostgreSQL transaction, then synchronously revokes the runner in Node
// Services and removes the pending-revoke record only after confirmation.
func (s *Service) Disconnect(ctx context.Context, tenantID, humanActorID, provider string) error {
	var deletedID string
	scope := actorScope(tenantID, humanActorID, provider)
	err := s.withActorProviderTx(ctx, scope, func(q Store) error {
		var txErr error
		deletedID, txErr = q.DeleteIMChannelBindingAndRecordPendingRevoke(ctx, store.DeleteIMChannelBindingAndRecordPendingRevokeParams{
			TenantID:     tenantID,
			HumanActorID: humanActorID,
			Provider:     provider,
			Reason:       "disconnected",
		})
		return txErr
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	deletedBinding := err == nil && strings.TrimSpace(deletedID) != ""
	if deletedBinding {
		s.invalidateWatchedRooms()
	}
	pendingCount, revokeErr := s.drainPendingRevokes(ctx, tenantID, humanActorID, provider, "")
	if !deletedBinding && pendingCount == 0 && revokeErr == nil {
		return ErrNotFound
	}
	if deletedBinding && pendingCount == 0 && revokeErr == nil {
		revokeErr = s.revokeBindingSync(ctx, deletedID, "disconnected")
		if revokeErr == nil {
			if delErr := s.store.DeleteIMChannelPendingRevoke(ctx, deletedID); delErr != nil {
				revokeErr = delErr
			}
		}
	}
	s.reconcileBestEffort()
	return revokeErr
}

// ListEnabledInternal decrypts all enabled bindings for Node Services channel supervision.
func (s *Service) ListEnabledInternal(ctx context.Context) ([]InternalBinding, error) {
	if s.box == nil {
		return []InternalBinding{}, nil
	}
	rows, err := s.store.ListEnabledIMChannelBindings(ctx)
	if err != nil {
		return nil, err
	}
	items := make([]InternalBinding, 0, len(rows))
	for _, row := range rows {
		if !row.CleanupPending && s.isBindingRevoked(row.ID) {
			continue
		}
		plaintext, err := s.box.Open(row.SealedCredentials)
		if err != nil {
			s.logger.Warn("imchannel.credentials_unreadable", "binding_id", row.ID, "provider", row.Provider)
			continue
		}
		var creds map[string]any
		if err := json.Unmarshal(plaintext, &creds); err != nil {
			s.logger.Warn("imchannel.credentials_malformed", "binding_id", row.ID, "provider", row.Provider)
			continue
		}
		if row.CleanupPending {
			if pending, ok := creds["pending_session"].(string); ok {
				creds = map[string]any{"session": pending}
			}
		}
		cfg := decodeObjectJSON(row.ConfigJson)
		state := decodeObjectJSON(row.AdapterStateJson)
		hasRemote := strings.TrimSpace(stringField(cfg, "remote_user_id")) != "" || strings.TrimSpace(stringField(state, "remote_user_id")) != ""
		pairingActive, _, pairingLocked, _ := pairingObservability(store.ImChannelBinding{
			PairingCodeHash:       row.PairingCodeHash,
			PairingExpiresAt:      row.PairingExpiresAt,
			PairingFailedAttempts: row.PairingFailedAttempts,
			PairingLockedAt:       row.PairingLockedAt,
		}, s.now(), hasRemote)
		items = append(items, InternalBinding{
			CleanupPending:    row.CleanupPending,
			ID:                row.ID,
			TenantID:          row.TenantID,
			AccountID:         row.AccountID,
			HumanActorID:      row.HumanActorID,
			Provider:          row.Provider,
			Enabled:           row.Enabled,
			Credentials:       creds,
			Config:            cfg,
			AdapterState:      state,
			AnotherMeActorID:  row.AnotherMeActorID.String,
			AnotherMeRoomID:   row.AnotherMeRoomID.String,
			OutboundRoomID:    row.OutboundRoomID.String,
			OutboundRoomSeq:   row.OutboundRoomSeq,
			OutboundRoomEpoch: row.OutboundRoomEpoch,
			PendingCard:       decodeOptionalObjectJSON(row.PendingCardJson),
			RuntimeStatus:     row.RuntimeStatus,
			RuntimeErrorCode:  row.RuntimeErrorCode.String,
			CooldownUntil:     nullableTime(row.CooldownUntil),
			PairingActive:     pairingActive,
			PairingLocked:     pairingLocked,
		})
	}
	return items, nil
}

// ReportStatus updates runtime observability, adapter state, pending card, and outbound progress for one binding.
func (s *Service) ReportStatus(ctx context.Context, bindingID string, update StatusUpdate) error {
	_, err := s.ReportStatusWithResult(ctx, bindingID, update)
	return err
}

// ReportStatusWithResult updates runtime observability, adapter state, pending card,
// and outbound progress for one binding and returns the authoritative post-update
// runtime snapshot together with whether a conditional_runtime_clear matched.
func (s *Service) ReportStatusWithResult(ctx context.Context, bindingID string, update StatusUpdate) (StatusReportResult, error) {
	if update.CleanupComplete {
		if err := s.store.CompleteIMChannelSessionCleanup(ctx, bindingID); err != nil {
			return StatusReportResult{}, err
		}
		return StatusReportResult{RuntimeStatus: "disconnected"}, nil
	}
	if s.isBindingRevoked(bindingID) {
		return StatusReportResult{}, ErrNotFound
	}
	var patchBytes []byte
	if sanitized := sanitizeAdapterStatePatch(update.AdapterStatePatch, false); len(sanitized) > 0 {
		encoded, err := json.Marshal(sanitized)
		if err != nil {
			return StatusReportResult{}, ErrInvalid
		}
		patchBytes = encoded
	}
	var pendingCardBytes []byte
	if len(update.PendingCard) > 0 {
		encoded, err := json.Marshal(update.PendingCard)
		if err != nil {
			return StatusReportResult{}, ErrInvalid
		}
		pendingCardBytes = encoded
	}
	params := store.UpdateIMChannelRuntimeStateParams{
		ID:                       bindingID,
		ClearCooldown:            update.ClearCooldown,
		ConditionalRuntimeClear:  update.ConditionalRuntimeClear,
		MonotonicCooldownRestore: update.MonotonicCooldownRestore,
		ExpectedCooldownAbsent:   update.ExpectedCooldownAbsent,
		ClearPendingCard:         update.ClearPendingCard,
		TouchInbound:             update.TouchInbound,
		TouchOutbound:            update.TouchOutbound,
		AdapterStatePatch:        patchBytes,
		PendingCardJson:          pendingCardBytes,
	}
	if update.ConditionalRuntimeClear && update.MonotonicCooldownRestore {
		return StatusReportResult{}, ErrInvalid
	}
	if update.ExpectedCooldownAbsent && update.ExpectedCooldownUntil != nil {
		return StatusReportResult{}, ErrInvalid
	}
	if update.ConditionalRuntimeClear &&
		update.ExpectedRuntimeStatus == nil &&
		update.ExpectedRuntimeErrorCode == nil &&
		update.ExpectedCooldownUntil == nil &&
		!update.ExpectedCooldownAbsent {
		return StatusReportResult{}, ErrInvalid
	}
	if update.ExpectedRuntimeStatus != nil {
		if !isValidRuntimeStatus(*update.ExpectedRuntimeStatus) {
			return StatusReportResult{}, ErrInvalid
		}
		params.ExpectedRuntimeStatus = pgtype.Text{String: *update.ExpectedRuntimeStatus, Valid: true}
	}
	if update.ExpectedRuntimeErrorCode != nil {
		params.ExpectedRuntimeErrorCode = pgtype.Text{String: strings.TrimSpace(*update.ExpectedRuntimeErrorCode), Valid: true}
	}
	if update.ExpectedCooldownUntil != nil {
		params.ExpectedCooldownUntil = pgtype.Timestamptz{Time: update.ExpectedCooldownUntil.UTC().Truncate(time.Microsecond), Valid: true}
	}
	if update.ExpectedQuestionWalDecisionID != nil {
		trimmed := strings.TrimSpace(*update.ExpectedQuestionWalDecisionID)
		if trimmed == "" {
			return StatusReportResult{}, ErrInvalid
		}
		params.ExpectedQuestionWalDecisionID = pgtype.Text{String: trimmed, Valid: true}
	}
	if update.ExpectedQuestionWalSourceExternalID != nil {
		trimmed := strings.TrimSpace(*update.ExpectedQuestionWalSourceExternalID)
		if trimmed == "" {
			return StatusReportResult{}, ErrInvalid
		}
		params.ExpectedQuestionWalSourceExternalID = pgtype.Text{String: trimmed, Valid: true}
	}
	if update.ExpectedQuestionWalStepIndex != nil {
		if *update.ExpectedQuestionWalStepIndex < 0 {
			return StatusReportResult{}, ErrInvalid
		}
		params.ExpectedQuestionWalStepIndex = pgtype.Int8{Int64: *update.ExpectedQuestionWalStepIndex, Valid: true}
	}
	if update.ExpectedOutboundIntentID != nil {
		trimmed := strings.TrimSpace(*update.ExpectedOutboundIntentID)
		if trimmed == "" {
			return StatusReportResult{}, ErrInvalid
		}
		params.ExpectedOutboundIntentID = pgtype.Text{String: trimmed, Valid: true}
	}
	if update.ClearPendingCardDecisionID != nil && strings.TrimSpace(*update.ClearPendingCardDecisionID) != "" {
		params.ClearPendingCardDecisionID = pgtype.Text{String: strings.TrimSpace(*update.ClearPendingCardDecisionID), Valid: true}
	}
	if update.RuntimeStatus != nil {
		if !isValidRuntimeStatus(*update.RuntimeStatus) {
			return StatusReportResult{}, ErrInvalid
		}
		params.RuntimeStatus = pgtype.Text{String: *update.RuntimeStatus, Valid: true}
	}
	if update.ClearErrorCode {
		params.SetRuntimeErrorCode = true
	} else if update.RuntimeErrorCode != nil {
		params.SetRuntimeErrorCode = true
		params.RuntimeErrorCode = pgtype.Text{String: *update.RuntimeErrorCode, Valid: true}
	}
	if update.CooldownUntil != nil {
		params.CooldownUntil = pgtype.Timestamptz{Time: update.CooldownUntil.UTC().Truncate(time.Microsecond), Valid: true}
	}
	if update.OutboundRoomID != nil {
		trimmed := strings.TrimSpace(*update.OutboundRoomID)
		if trimmed == "" {
			return StatusReportResult{}, ErrInvalid
		}
		params.OutboundRoomID = pgtype.Text{String: trimmed, Valid: true}
	}
	if update.ExpectedOutboundRoomID != nil {
		params.ExpectedOutboundRoomID = pgtype.Text{String: strings.TrimSpace(*update.ExpectedOutboundRoomID), Valid: true}
	}
	if update.OutboundRoomSeq != nil {
		if *update.OutboundRoomSeq < 0 {
			return StatusReportResult{}, ErrInvalid
		}
		params.OutboundRoomSeq = pgtype.Int8{Int64: *update.OutboundRoomSeq, Valid: true}
	}
	if update.ExpectedOutboundRoomEpoch != nil {
		if *update.ExpectedOutboundRoomEpoch < 0 {
			return StatusReportResult{}, ErrInvalid
		}
		params.ExpectedOutboundRoomEpoch = pgtype.Int8{Int64: *update.ExpectedOutboundRoomEpoch, Valid: true}
	}
	row, err := s.store.UpdateIMChannelRuntimeState(ctx, params)
	if errors.Is(err, pgx.ErrNoRows) {
		current, getErr := s.store.GetIMChannelBindingByID(ctx, bindingID)
		if errors.Is(getErr, pgx.ErrNoRows) || (getErr == nil && !current.Enabled) {
			return StatusReportResult{}, ErrNotFound
		}
		if getErr != nil {
			return StatusReportResult{}, getErr
		}
		return StatusReportResult{}, ErrStaleCardState
	}
	if err != nil {
		return StatusReportResult{}, err
	}
	if params.OutboundRoomID.Valid {
		s.watchRoom(params.OutboundRoomID.String)
	}
	return StatusReportResult{
		RuntimeCleared:         row.RuntimeCleared,
		RuntimeStatus:          row.RuntimeStatus,
		RuntimeErrorCode:       row.RuntimeErrorCode.String,
		CooldownUntil:          nullableTime(row.CooldownUntil),
		PendingCard:            decodeOptionalObjectJSON(row.PendingCardJson),
		ActiveCardRef:          decodeOptionalObjectJSON(row.ActiveCardRefJson),
		CardStateAuthoritative: true,
	}, nil
}

func isValidRuntimeStatus(status string) bool {
	switch status {
	case "starting", "connected", "cooldown", "conflict", "auth_expired", "disconnected", "error":
		return true
	default:
		return false
	}
}

func (s *Service) loadEnabledBinding(ctx context.Context, bindingID string) (store.ImChannelBinding, error) {
	if s.isBindingRevoked(bindingID) {
		return store.ImChannelBinding{}, ErrNotFound
	}
	binding, err := s.store.GetIMChannelBindingByID(ctx, bindingID)
	if errors.Is(err, pgx.ErrNoRows) {
		return store.ImChannelBinding{}, ErrNotFound
	}
	if err != nil {
		return store.ImChannelBinding{}, err
	}
	if !binding.Enabled {
		return store.ImChannelBinding{}, ErrNotFound
	}
	return binding, nil
}

// resolveChannelRoom looks up the isolated Channel Room via a read-only query
// first, only opening/creating it when createIfMissing is true.
func (s *Service) resolveChannelRoom(ctx context.Context, binding store.ImChannelBinding, createIfMissing bool) (string, string, error) {
	row, err := s.store.GetChannelRoomForActor(ctx, store.GetChannelRoomForActorParams{
		TenantID:     binding.TenantID,
		HumanActorID: binding.HumanActorID,
		ChannelKind:  binding.Provider,
	})
	if err == nil && row.RoomID != "" && row.AgentActorID.Valid && row.AgentActorID.String != "" {
		s.watchRoom(row.RoomID)
		return row.RoomID, row.AgentActorID.String, nil
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", "", err
	}
	if !createIfMissing {
		return "", "", ErrNotFound
	}
	opened, err := s.collab.OpenAnotherMeChannel(ctx, binding.AccountID, binding.TenantID, binding.Provider, bindingFromRow(binding).DisplayLabel)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", ErrNotFound
	}
	if errors.Is(err, roomcreation.ErrChannelRoomDeleting) {
		return "", "", ErrRoomDeleting
	}
	if err != nil {
		return "", "", err
	}
	chat, err := s.store.GetAnotherMeChat(ctx, store.GetAnotherMeChatParams{
		TenantID:     binding.TenantID,
		HumanActorID: binding.HumanActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) || chat.AgentActorID == "" {
		return "", "", ErrNotFound
	}
	if err != nil {
		return "", "", err
	}
	s.watchRoom(opened.Room.Id)
	return opened.Room.Id, chat.AgentActorID, nil
}

func (s *Service) resolveOutboundWatermark(ctx context.Context, tenantID, accountID, provider, label string) (string, int64, error) {
	opened, err := s.collab.OpenAnotherMeChannel(ctx, accountID, tenantID, provider, label)
	if errors.Is(err, pgx.ErrNoRows) {
		// Another Me has not been set up yet; the binding is allowed to save
		// without a Room and will pick up the Room once Another Me exists.
		return "", 0, nil
	}
	if errors.Is(err, roomcreation.ErrChannelRoomDeleting) {
		return "", 0, ErrRoomDeleting
	}
	if err != nil {
		return "", 0, err
	}
	if opened.Room.Id == "" {
		return "", 0, nil
	}
	page, err := s.collab.ListRoomEvents(ctx, accountID, opened.Room.Id, 0, 1)
	if err != nil {
		return "", 0, err
	}
	return opened.Room.Id, page.LatestRoomSeq, nil
}

func sanitizeAdapterStatePatch(patch map[string]any, dropRemoteUserID bool) map[string]any {
	if len(patch) == 0 {
		return nil
	}
	raw, hasRemote := patch["remote_user_id"]
	if !hasRemote {
		return patch
	}
	str, ok := raw.(string)
	trimmed := strings.TrimSpace(str)
	if !dropRemoteUserID && ok && trimmed != "" && trimmed == str {
		return patch
	}
	cloned := make(map[string]any, len(patch))
	for k, v := range patch {
		if k == "remote_user_id" {
			if !dropRemoteUserID && ok && trimmed != "" {
				cloned[k] = trimmed
			}
			continue
		}
		cloned[k] = v
	}
	return cloned
}

func (s *Service) recordRevokedBinding(bindingID string) {
	clean := strings.TrimSpace(bindingID)
	if clean == "" {
		return
	}
	now := s.now().UTC()
	s.revokedMu.Lock()
	if s.revokedBindings == nil {
		s.revokedBindings = make(map[string]time.Time)
	}
	if len(s.revokedBindings) >= maxRevokedBindings {
		cutoff := now.Add(-revokedBindingRetention)
		for id, ts := range s.revokedBindings {
			if ts.Before(cutoff) {
				delete(s.revokedBindings, id)
			}
		}
	}
	s.revokedBindings[clean] = now
	s.bindingEpoch.Add(1)
	s.revokedMu.Unlock()
}

func (s *Service) isBindingRevoked(bindingID string) bool {
	clean := strings.TrimSpace(bindingID)
	if clean == "" {
		return false
	}
	s.revokedMu.RLock()
	_, revoked := s.revokedBindings[clean]
	s.revokedMu.RUnlock()
	return revoked
}

func (s *Service) drainPendingRevokes(ctx context.Context, tenantID, humanActorID, provider, excludeBindingID string) (int, error) {
	rows, err := s.store.ListIMChannelPendingRevokesForActor(ctx, store.ListIMChannelPendingRevokesForActorParams{
		TenantID:     tenantID,
		HumanActorID: humanActorID,
		Provider:     provider,
	})
	if err != nil {
		return 0, err
	}
	count := 0
	var firstErr error
	for _, row := range rows {
		cleanID := strings.TrimSpace(row.BindingID)
		if cleanID == "" || (excludeBindingID != "" && cleanID == excludeBindingID) {
			continue
		}
		count++
		reason := strings.TrimSpace(row.Reason)
		if reason == "" {
			reason = "disconnected"
		}
		if revokeErr := s.revokeBindingSync(ctx, cleanID, reason); revokeErr != nil {
			if firstErr == nil {
				firstErr = revokeErr
			}
			continue
		}
		if delErr := s.store.DeleteIMChannelPendingRevoke(ctx, cleanID); delErr != nil {
			if firstErr == nil {
				firstErr = delErr
			}
		}
	}
	return count, firstErr
}

func (s *Service) markRevokePending(bindingID string) {
	s.revokedMu.Lock()
	if s.pendingRevokes == nil {
		s.pendingRevokes = make(map[string]struct{})
	}
	s.pendingRevokes[bindingID] = struct{}{}
	s.revokedMu.Unlock()
}

func (s *Service) markRevokeConfirmed(bindingID string) {
	s.revokedMu.Lock()
	delete(s.pendingRevokes, bindingID)
	s.revokedMu.Unlock()
}

func (s *Service) revokeBindingSync(ctx context.Context, bindingID, reason string) error {
	clean := strings.TrimSpace(bindingID)
	if clean == "" {
		return nil
	}
	s.recordRevokedBinding(clean)
	s.markRevokePending(clean)
	if s.node == nil {
		s.logger.Warn("imchannel.revoke_sync_unavailable", "binding_id", clean, "reason", reason)
		return fmt.Errorf("%w: node services revoke client unavailable", ErrRevokeSyncPending)
	}
	revokeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), revokeSyncTimeout)
	defer cancel()
	if err := s.node.RevokeBinding(revokeCtx, clean, reason); err != nil {
		s.logger.Warn("imchannel.revoke_sync_failed", "binding_id", clean, "reason", reason, "error", err)
		s.retryRevokeBindingAsync(clean, reason)
		return fmt.Errorf("%w: %w", ErrRevokeSyncPending, err)
	}
	s.markRevokeConfirmed(clean)
	return nil
}

func (s *Service) retryRevokeBindingAsync(bindingID, reason string) {
	if s.node == nil {
		return
	}
	baseCtx, ok := s.tryStartBackground()
	if !ok {
		return
	}
	s.revokedMu.Lock()
	if s.revokeRetryInFlight == nil {
		s.revokeRetryInFlight = make(map[string]struct{})
	}
	if _, active := s.revokeRetryInFlight[bindingID]; active {
		s.revokedMu.Unlock()
		s.finishBackground()
		return
	}
	s.revokeRetryInFlight[bindingID] = struct{}{}
	s.revokedMu.Unlock()

	delays := s.revokeRetryDelays
	if len(delays) == 0 {
		delays = defaultRevokeRetryDelays
	}
	go func() {
		defer s.finishBackground()
		defer func() {
			s.revokedMu.Lock()
			delete(s.revokeRetryInFlight, bindingID)
			s.revokedMu.Unlock()
		}()
		for _, wait := range delays {
			if wait > 0 {
				timer := time.NewTimer(wait)
				select {
				case <-baseCtx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
			} else if baseCtx.Err() != nil {
				return
			}
			s.revokedMu.RLock()
			_, stillPending := s.pendingRevokes[bindingID]
			s.revokedMu.RUnlock()
			if !stillPending || baseCtx.Err() != nil {
				return
			}
			retryCtx, cancel := context.WithTimeout(baseCtx, revokeSyncTimeout)
			err := s.node.RevokeBinding(retryCtx, bindingID, reason)
			cancel()
			if err == nil {
				s.markRevokeConfirmed(bindingID)
				if baseCtx.Err() != nil || s.store == nil {
					return
				}
				delCtx, delCancel := context.WithTimeout(baseCtx, revokeSyncTimeout)
				_ = s.store.DeleteIMChannelPendingRevoke(delCtx, bindingID)
				delCancel()
				return
			}
			if baseCtx.Err() != nil {
				return
			}
		}
	}()
}

func (s *Service) reconcileBestEffort() {
	if s.node == nil {
		return
	}
	baseCtx, ok := s.tryStartBackground()
	if !ok {
		return
	}
	reconcileCtx, cancel := context.WithTimeout(baseCtx, reconcileBestEffortTTL)
	go func() {
		defer s.finishBackground()
		defer cancel()
		if _, err := s.node.Reconcile(reconcileCtx); err != nil {
			if baseCtx.Err() != nil {
				return
			}
			if s.logger != nil {
				s.logger.Warn("imchannel.reconcile_failed", "error", err)
			}
		}
	}()
}

func (s *Service) bindingFromRow(row store.ImChannelBinding) Binding {
	return bindingFromRowAt(row, s.now())
}

func bindingFromRow(row store.ImChannelBinding) Binding {
	return bindingFromRowAt(row, time.Now())
}

func bindingFromRowAt(row store.ImChannelBinding, now time.Time) Binding {
	cfg := decodeObjectJSON(row.ConfigJson)
	computerID := stringField(cfg, "computer_id")
	fingerprint := stringField(cfg, "fingerprint")
	label := stringField(cfg, "display_label")
	botUsername := stringField(cfg, "bot_username")
	linkedAccount := stringField(cfg, "bot_id")
	remoteDisplayName := stringField(cfg, "remote_display_name")
	remoteUser := stringField(cfg, "remote_user_id")
	region := ""
	if row.Provider == "feishu" {
		region = stringField(cfg, "region")
		if region != "lark" {
			region = "feishu"
		}
	}
	if remoteUser == "" {
		state := decodeObjectJSON(row.AdapterStateJson)
		remoteUser = stringField(state, "remote_user_id")
	}
	pairingActive, pairingExpiresAt, pairingLocked, attemptsRemaining := pairingObservability(row, now, remoteUser != "")
	return Binding{
		ComputerID:               computerID,
		Fingerprint:              fingerprint,
		ID:                       row.ID,
		Provider:                 row.Provider,
		Region:                   region,
		Enabled:                  row.Enabled,
		DisplayLabel:             label,
		BotUsername:              botUsername,
		LinkedAccountID:          linkedAccount,
		RemoteUserID:             remoteUser,
		RemoteDisplayName:        remoteDisplayName,
		PairingActive:            pairingActive,
		PairingExpiresAt:         pairingExpiresAt,
		PairingLocked:            pairingLocked,
		PairingAttemptsRemaining: attemptsRemaining,
		RuntimeStatus:            row.RuntimeStatus,
		RuntimeErrorCode:         row.RuntimeErrorCode.String,
		CooldownUntil:            nullableTime(row.CooldownUntil),
		LastInboundAt:            nullableTime(row.LastInboundAt),
		LastOutboundAt:           nullableTime(row.LastOutboundAt),
		CreatedAt:                row.CreatedAt.Time,
		UpdatedAt:                row.UpdatedAt.Time,
	}
}

func stringField(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return strings.TrimSpace(v)
}

func decodeObjectJSON(raw []byte) map[string]any {
	out := map[string]any{}
	if len(raw) == 0 {
		return out
	}
	if json.Unmarshal(raw, &out) != nil || out == nil {
		return map[string]any{}
	}
	return out
}

func decodeOptionalObjectJSON(raw []byte) map[string]any {
	if len(raw) == 0 {
		return nil
	}
	var out map[string]any
	if json.Unmarshal(raw, &out) != nil || len(out) == 0 {
		return nil
	}
	return out
}

func nullableText(value string) pgtype.Text {
	if value == "" {
		return pgtype.Text{}
	}
	return pgtype.Text{String: value, Valid: true}
}

func nullableTime(ts pgtype.Timestamptz) *time.Time {
	if !ts.Valid {
		return nil
	}
	t := ts.Time.UTC()
	return &t
}
