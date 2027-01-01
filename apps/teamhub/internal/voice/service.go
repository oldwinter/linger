// Package voice owns the voice features' business: the Live voice's tool
// calls, Captures and their transcript Documents, recording tasks, Capture
// questions, voice events and Pocket notes.
package voice

import (
	"context"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicecaptureqa"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicequicknotes"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// Deps are the services the voice features call.
type Deps struct {
	Pool               *pgxpool.Pool
	Artifacts          artifactstore.ObjectStore
	Documents          *document.Service
	DocumentComments   *document.CommentService
	Collaboration      *collaboration.Service
	Canvas             *agentconnectedapps.Canvas
	AgentConnectedApps *agentconnectedapps.Service
	Agents             *agentregistry.Service
	Reminders          *reminder.Service
	WorkItems          *workitem.Service
	// TypedCards answers the approval cards the user decides by voice.
	TypedCards     *typedcard.Service
	Memory         *memoryclient.Client
	LocalComputers roomagent.LocalComputerManagement
	// Answerer answers recording questions; nil when no model is configured.
	Answerer voicecaptureqa.Answerer
	// QuickNotes writes a finished recording's quick notes; nil when no model
	// is configured.
	QuickNotes voicequicknotes.Writer
	// MeetingWorkspace supplies owner-private memo fusion, summary templates,
	// and auto_summarize_meetings preferences when configured.
	MeetingWorkspace *meetingworkspace.Service
	// VoiceMedia is nil when no voice media provider is configured.
	VoiceMedia voicemedia.Plane
	// MaxRunningTasks overrides the per-Agent cap on concurrent delegated Tasks
	// started by voice tools; non-positive values default to taskdelegation.DefaultMaxRunningTasks.
	MaxRunningTasks int
	Logger          *slog.Logger
}

const (
	voiceCacheMaxEntries     = 512
	voiceSlackSelfDMTTL      = 24 * time.Hour
	voiceCanvasDraftCacheTTL = 6 * time.Hour
)

// Service runs the voice features' commands and reads.
type Service struct {
	pool               *pgxpool.Pool
	queries            *store.Queries
	artifacts          artifactstore.ObjectStore
	documents          *document.Service
	documentComments   *document.CommentService
	collaboration      *collaboration.Service
	canvas             *agentconnectedapps.Canvas
	agentConnectedApps *agentconnectedapps.Service
	agents             *agentregistry.Service
	reminders          *reminder.Service
	workItems          *workitem.Service
	typedCards         *typedcard.Service
	memory             *memoryclient.Client
	localComputers     roomagent.LocalComputerManagement
	answerer           voicecaptureqa.Answerer
	quickNotes         voicequicknotes.Writer
	meetingWorkspace   *meetingworkspace.Service
	voiceMedia         voicemedia.Plane
	maxRunningTasks    int64
	logger             *slog.Logger
	hideMeetingTx      func(ctx context.Context, fn func(pgx.Tx) error) error
	// lifecycleMu guards closed, baseCtx, and baseCancel, and serializes
	// bgWG.Add(1) against Close's bgWG.Wait().
	// Lock order when nested: canvasDraftJobsMu -> lifecycleMu -> canvasDraftSyncsMu.
	lifecycleMu sync.Mutex
	closed      bool
	baseCtx     context.Context
	baseCancel  context.CancelFunc
	bgWG        sync.WaitGroup
	// lifecycleMu also protects in-session drafts and their expiry timers.
	calendarDrafts    map[calendarScope]*calendarDraft
	calendarConnector *liveCalendarConnector
	// slackSelfDMsMu guards slackSelfDMs, a bounded TTL cache of each Slack
	// connection's DM with its own user.
	slackSelfDMsMu sync.Mutex
	slackSelfDMs   map[string]cachedSlackSelfDM
	// savedCanvasDraftsMu guards savedCanvasDrafts, a bounded TTL cache of
	// the last saved draft per canvas and mail connection so a subsequent save
	// (including after a failed job) updates the existing draft in place.
	savedCanvasDraftsMu sync.Mutex
	savedCanvasDrafts   map[string]savedCanvasDraft
	// canvasDraftJobsMu guards canvasDraftJobs and canvasDraftRunners so
	// concurrent synchronous and background saves share one active runner and
	// coalesce dirty snapshots per canvas and connection.
	canvasDraftJobsMu  sync.Mutex
	canvasDraftJobs    map[string]*canvasDraftJob
	canvasDraftRunners map[string]*canvasDraftRunner
	// canvasDraftSyncsMu guards canvasDraftSyncs, the bounded map of pending
	// pre-save timers per Document.
	canvasDraftSyncsMu sync.Mutex
	canvasDraftSyncs   map[string]*canvasDraftSync
	// documentLocksMu guards documentLocks for serializing concurrent live tool
	// calls that target the same Document without holding a database connection.
	documentLocksMu sync.Mutex
	documentLocks   map[string]*voiceLiveDocumentLock
	// saveMailCanvasDraft overrides s.agentConnectedApps.SaveMailCanvasDraft in unit tests.
	saveMailCanvasDraft func(ctx context.Context, token, connectionID, target, draftID string, built agentconnectedapps.CanvasDraft) (composio.GmailDraft, error)
	// syncCanvasDraft overrides s.syncVoiceLiveCanvasDraft in unit tests.
	syncCanvasDraft func(ctx context.Context, session voicelive.Session, request teamhubinternal.VoiceLiveToolCall, documentID string)
	// memoryRejectsOutputBudgetUntil holds the UnixNano deadline until which
	// live recall omits output_budget_chars after an older Memory service
	// rejected it with HTTP 400. Expiring after a TTL lets rolling upgrades
	// resume sending the budget automatically once Memory is upgraded.
	memoryRejectsOutputBudgetUntil atomic.Int64
}

type voiceLiveDocumentLock struct {
	ch   chan struct{}
	refs int
}

// canvasDraftJob is one claimed draft save for a canvas and mail connection.
// Its results are read only after done closes.
type canvasDraftJob struct {
	digest       string
	namedDraftID string
	done         chan struct{}
	saved        savedCanvasDraft
	output       string
	err          error
	completedAt  time.Time
}

type canvasDraftRequest struct {
	job        *canvasDraftJob
	session    voicelive.Session
	request    teamhubinternal.VoiceLiveToolCall
	app        voiceLiveAppSession
	canvas     voiceLiveCanvasState
	built      agentconnectedapps.CanvasDraft
	step       string
	record     bool
	logFailure bool
	deadline   time.Time
}

type canvasDraftRunner struct {
	running bool
	pending *canvasDraftRequest
}

// canvasDraftSync is a pending save ahead of one canvas's draft.
type canvasDraftSync struct {
	timer       *time.Timer
	scheduledAt time.Time
}

type cachedSlackSelfDM struct {
	channel   string
	expiresAt time.Time
}

// savedCanvasDraft is one mail draft saved from a canvas.
type savedCanvasDraft struct {
	draftID string
	// attachments names the files the draft carries.
	attachments []string
	expiresAt   time.Time
}

// New builds the Service.
func New(deps Deps) *Service {
	baseCtx, baseCancel := context.WithCancel(context.Background())
	limit := int64(taskdelegation.DefaultMaxRunningTasks)
	if deps.MaxRunningTasks > 0 {
		limit = int64(deps.MaxRunningTasks)
	}
	return &Service{
		pool: deps.Pool, queries: store.New(deps.Pool), artifacts: deps.Artifacts,
		documents: deps.Documents, documentComments: deps.DocumentComments, collaboration: deps.Collaboration, canvas: deps.Canvas,
		agentConnectedApps: deps.AgentConnectedApps, agents: deps.Agents, reminders: deps.Reminders, workItems: deps.WorkItems, typedCards: deps.TypedCards,
		memory: deps.Memory, localComputers: deps.LocalComputers, answerer: deps.Answerer, quickNotes: deps.QuickNotes, meetingWorkspace: deps.MeetingWorkspace, voiceMedia: deps.VoiceMedia,
		maxRunningTasks: limit, logger: deps.Logger,
		baseCtx: baseCtx, baseCancel: baseCancel,
	}
}

// MaxRunningTasks returns the effective per-Agent cap on concurrent delegated Tasks.
func (s *Service) MaxRunningTasks() int {
	return int(s.effectiveMaxRunningTasks())
}

func (s *Service) effectiveMaxRunningTasks() int64 {
	if s == nil || s.maxRunningTasks <= 0 {
		return taskdelegation.DefaultMaxRunningTasks
	}
	return s.maxRunningTasks
}

// Close cancels pending draft-sync timers and waits for all background voice
// goroutines to finish before returning. It is safe to call repeatedly and on
// a nil receiver.
func (s *Service) Close() {
	if s == nil {
		return
	}
	s.lifecycleMu.Lock()
	s.closed = true
	for scope := range s.calendarDrafts {
		s.removeCalendarDraftLocked(scope)
	}
	cancel := s.baseCancel
	s.canvasDraftSyncsMu.Lock()
	for id, entry := range s.canvasDraftSyncs {
		if entry != nil && entry.timer != nil {
			entry.timer.Stop()
		}
		delete(s.canvasDraftSyncs, id)
	}
	s.canvasDraftSyncsMu.Unlock()
	s.lifecycleMu.Unlock()

	if cancel != nil {
		cancel()
	}
	s.bgWG.Wait()
}

func (s *Service) startBackground() (context.Context, bool) {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	if s.closed {
		return nil, false
	}
	if s.baseCtx == nil {
		s.baseCtx, s.baseCancel = context.WithCancel(context.Background())
	}
	s.bgWG.Add(1)
	return s.baseCtx, true
}

var internal = collaboration.Internal

func textValue(value string) pgtype.Text {
	return pgtype.Text{String: value, Valid: value != ""}
}

func documentVersionModel(value document.Version) httpapi.DocumentVersion {
	model := httpapi.DocumentVersion{
		Id: value.ID, DocumentId: value.DocumentID, VersionNumber: value.VersionNumber,
		Filename: value.Filename, RepresentationFormat: value.RepresentationFormat,
		MediaType: value.MediaType, SizeBytes: value.SizeBytes, Sha256: value.SHA256,
		CreatedBy: httpapi.ActorRef{
			Id: value.CreatedBy.ID, TenantId: value.CreatedBy.TenantID,
			Kind: httpapi.ActorKind(value.CreatedBy.Kind), DisplayName: value.CreatedBy.DisplayName,
		},
		Source:    httpapi.DocumentVersionSource(value.Source),
		CreatedAt: value.CreatedAt,
	}
	model.SourceRevisionId = value.SourceRevisionID
	model.BaseVersionId = value.BaseVersionID
	model.SourceInvocationId = value.SourceInvocationID
	if value.ExporterSchemaVersion > 0 {
		model.ExporterSchemaVersion = &value.ExporterSchemaVersion
	}
	return model
}
