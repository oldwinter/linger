package meetingworkspace

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

var (
	// ErrForbidden reports an authorized-session request rejected because visibility was revoked.
	ErrForbidden = errors.New("meeting workspace resource access is forbidden")
	// ErrInvalidIdempotencyKey reports a malformed or mismatched Idempotency-Key.
	ErrInvalidIdempotencyKey = errors.New("idempotency key is invalid")
	// ErrIdempotencyInProgress reports an active in-flight idempotent request whose bounded wait expired.
	ErrIdempotencyInProgress = errors.New("idempotent request is currently in progress")
)

const (
	preBriefLocalTimeout   = 12 * time.Second
	preBriefRuntimeTimeout = 25 * time.Second
)

// preBriefRuntime holds pre-brief synthesis policies, providers, and test-tunable
// idempotency lease timings on Service.
type preBriefRuntime struct {
	isAirgapped        func() bool
	isCloudBlocked     func(ctx context.Context, tenantID string) bool
	localSynthesizer   PreBriefSynthesizer
	runtimeSynthesizer PreBriefSynthesizer
	idemWaitHook       func()
	idemWaitTimeout    time.Duration
	idemStaleTTL       time.Duration
	idemRenewInterval  time.Duration
}

func newPreBriefRuntime(cfg Config) preBriefRuntime {
	return preBriefRuntime{
		isAirgapped:        cfg.IsAirgapped,
		isCloudBlocked:     cfg.IsCloudBlocked,
		localSynthesizer:   cfg.PreBriefLocalSynthesizer,
		runtimeSynthesizer: cfg.PreBriefRuntimeSynthesizer,
	}
}

// preBriefOutputSchema strictly complies with OpenAI/Codex Strict JSON Schema
// (Guard 64 / #1747): every object with additionalProperties:false lists 100%
// of its properties in required.
var preBriefOutputSchema = json.RawMessage(`{"type":"object","additionalProperties":false,"required":["headline","sections","suggested_agenda"],"properties":{"headline":{"type":"string"},"sections":{"type":"array","maxItems":4,"items":{"type":"object","additionalProperties":false,"required":["heading","bullets"],"properties":{"heading":{"type":"string"},"bullets":{"type":"array","maxItems":6,"items":{"type":"string"}}}}},"suggested_agenda":{"type":"array","maxItems":6,"items":{"type":"string"}}}}`)

var idempotencyKeyRegexp = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`)

// PreBriefSynthesisRequest carries isolated prompt instructions and evidence
// blocks for one pre-meeting brief LLM call.
type PreBriefSynthesisRequest struct {
	TenantID     string
	OwnerActorID string
	Key          string
	Instructions string
	Input        string
	SchemaName   string
	Schema       json.RawMessage
}

// PreBriefSynthesisOutput carries the validated structured brief returned by a
// local loopback or runtime model synthesizer.
type PreBriefSynthesisOutput struct {
	Headline        string            `json:"headline"`
	Sections        []PreBriefSection `json:"sections"`
	SuggestedAgenda []string          `json:"suggested_agenda"`
	ModelName       string            `json:"-"`
}

// PreBriefSynthesizer produces structured JSON matching preBriefOutputSchema.
type PreBriefSynthesizer interface {
	SynthesizePreBrief(ctx context.Context, req PreBriefSynthesisRequest) (PreBriefSynthesisOutput, error)
}

// LocalTextCompleter executes one local-loopback completion call with zero
// external network traffic (adapted from local oMLX / OpenAI-compatible loopback).
type LocalTextCompleter func(ctx context.Context, systemPrompt, userPrompt string, maxTokens int) (string, error)

// LoopbackPreBriefSynthesizer runs pre-meeting brief synthesis strictly against
// a local loopback OpenAI-compatible server (zero cloud traffic).
type LoopbackPreBriefSynthesizer struct {
	complete LocalTextCompleter
	timeout  time.Duration
}

// NewLoopbackPreBriefSynthesizer wraps a local loopback completion function.
func NewLoopbackPreBriefSynthesizer(complete LocalTextCompleter) *LoopbackPreBriefSynthesizer {
	if complete == nil {
		return nil
	}
	return &LoopbackPreBriefSynthesizer{
		complete: complete,
		timeout:  preBriefLocalTimeout,
	}
}

// SynthesizePreBrief invokes the local loopback model and validates JSON output.
func (s *LoopbackPreBriefSynthesizer) SynthesizePreBrief(ctx context.Context, req PreBriefSynthesisRequest) (PreBriefSynthesisOutput, error) {
	if s == nil || s.complete == nil {
		return PreBriefSynthesisOutput{}, errors.New("local pre-brief synthesizer is unavailable")
	}
	callCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	raw, err := s.complete(
		callCtx,
		req.Instructions+"\nReturn strictly valid raw JSON matching the requested keys (headline, sections, suggested_agenda) with no markdown fences or commentary.",
		req.Input,
		1200,
	)
	if err != nil {
		return PreBriefSynthesisOutput{}, err
	}
	parsed, err := parsePreBriefJSON([]byte(extractFirstJSONObject(raw)))
	if err != nil {
		return PreBriefSynthesisOutput{}, err
	}
	parsed.ModelName = "local-loopback"
	return parsed, nil
}

// RuntimePreBriefSynthesizer uses TeamHub's Agent Service ModelCallClient when
// Air-Gap / local-only mode is disabled.
type RuntimePreBriefSynthesizer struct {
	models  *roomagent.ModelCallClient
	timeout time.Duration
}

// NewRuntimePreBriefSynthesizer wraps a roomagent.ModelCallClient.
func NewRuntimePreBriefSynthesizer(models *roomagent.ModelCallClient) *RuntimePreBriefSynthesizer {
	if models == nil {
		return nil
	}
	return &RuntimePreBriefSynthesizer{
		models:  models,
		timeout: preBriefRuntimeTimeout,
	}
}

// SynthesizePreBrief calls the owner's configured Agent Runtime using the
// strict Guard-64-compliant preBriefOutputSchema.
func (s *RuntimePreBriefSynthesizer) SynthesizePreBrief(ctx context.Context, req PreBriefSynthesisRequest) (PreBriefSynthesisOutput, error) {
	if s == nil || s.models == nil {
		return PreBriefSynthesisOutput{}, errors.New("runtime pre-brief synthesizer is unavailable")
	}
	callCtx, cancel := context.WithTimeout(ctx, s.timeout)
	defer cancel()
	raw, modelName, err := s.models.Structured(callCtx, roomagent.ModelCallRequest{
		Kind:         roomagent.KindMeetingNotes,
		Key:          req.Key,
		Owner:        roomagent.ModelCallOwner{TenantID: req.TenantID, OwnerActorID: req.OwnerActorID},
		Effort:       roomagent.EffortLow,
		Instructions: req.Instructions,
		Input:        req.Input,
		Timeout:      s.timeout,
	}, req.SchemaName, req.Schema)
	if err != nil {
		return PreBriefSynthesisOutput{}, err
	}
	parsed, err := parsePreBriefJSON(raw)
	if err != nil {
		return PreBriefSynthesisOutput{}, err
	}
	parsed.ModelName = strings.TrimSpace(modelName)
	return parsed, nil
}

// PreBriefSection is one structured section inside a pre-meeting brief.
type PreBriefSection struct {
	Heading string   `json:"heading"`
	Bullets []string `json:"bullets"`
}

// GeneratePreBriefInput specifies an on-demand or scheduled pre-meeting brief request.
type GeneratePreBriefInput struct {
	AccountID        string
	TenantID         string
	OwnerActorID     string
	CalendarSeriesID string
	MeetingTitle     string
	TargetMeetingID  string
	Attendees        []string
	ScheduledFor     *time.Time
	MaxPriorMeetings int
	TriggerKind      string
	ForceRegenerate  bool
	LocalOnly        bool
	OutputLanguage   string
	IdempotencyKey   string
}

// PreMeetingBriefResult is the persisted or skipped result of pre-brief synthesis.
type PreMeetingBriefResult struct {
	ID               string                    `json:"id"`
	CalendarSeriesID string                    `json:"calendar_series_id"`
	TargetMeetingID  string                    `json:"target_meeting_id,omitempty"`
	ScheduledFor     *time.Time                `json:"scheduled_for,omitempty"`
	Headline         string                    `json:"headline"`
	BriefMarkdown    string                    `json:"brief_markdown"`
	Sections         []PreBriefSection         `json:"sections"`
	SuggestedAgenda  []string                  `json:"suggested_agenda"`
	OpenActionItems  []PreBriefActionItem      `json:"open_action_items"`
	AttendeeContext  []PreBriefAttendeeContext `json:"attendee_context"`
	SourceMeetingIDs []string                  `json:"source_meeting_ids"`
	GenerationMode   string                    `json:"generation_mode"`
	ModelName        string                    `json:"model_name,omitempty"`
	TriggerKind      string                    `json:"trigger_kind"`
	OfflineEnforced  bool                      `json:"offline_enforced"`
	Skipped          bool                      `json:"skipped"`
	SkipReason       string                    `json:"skip_reason,omitempty"`
	CreatedAt        time.Time                 `json:"created_at"`
}

// GeneratePreMeetingBrief synthesizes a concise pre-meeting brief for a
// recurring calendar series from:
//  1. the latest 3-5 published summaries in the same calendar_series_id (never
//     reading any private memo_markdown),
//  2. open / incomplete action items from those prior sessions, and
//  3. read-only Personal Wiki entity context for the meeting's attendees
//     strictly scoped to (tenant_id, owner_actor_id).
//
// In Air-Gap / local-only mode, cloud LLMs and external web search are never
// invoked; synthesis runs strictly via local loopback or deterministic fallback.
// Every idempotent or cached replay re-authorizes all cached source meetings
// (and target_meeting_id when set) against the requester's current visibility
// before returning any cached payload.
func (s *Service) GeneratePreMeetingBrief(ctx context.Context, input GeneratePreBriefInput) (PreMeetingBriefResult, error) {
	seriesID := strings.TrimSpace(input.CalendarSeriesID)
	if seriesID == "" || utf8.RuneCountInString(seriesID) > MaxCalendarSeriesIDRunes {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: calendar_series_id is required and must be <= %d characters", ErrInvalidInput, MaxCalendarSeriesIDRunes)
	}
	meetingTitle := strings.TrimSpace(input.MeetingTitle)
	if utf8.RuneCountInString(meetingTitle) > MaxShareTitleRunes {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: meeting_title exceeds max length", ErrInvalidInput)
	}
	if s.queries != nil {
		active, actErr := s.queries.CheckActiveHumanActorInTenant(ctx, store.CheckActiveHumanActorInTenantParams{
			TenantID:     input.TenantID,
			OwnerActorID: input.OwnerActorID,
		})
		if actErr != nil {
			return PreMeetingBriefResult{}, fmt.Errorf("verify active human actor: %w", actErr)
		}
		if !active {
			return PreMeetingBriefResult{}, ErrForbidden
		}
	}
	targetMeetingID := strings.TrimSpace(input.TargetMeetingID)
	if targetMeetingID != "" {
		targetCap, err := s.authorizeCapture(ctx, input.TenantID, input.OwnerActorID, targetMeetingID)
		if err != nil {
			return PreMeetingBriefResult{}, err
		}
		if targetCap.IsHidden || targetCap.HiddenAt.Valid {
			return PreMeetingBriefResult{}, ErrNotFound
		}
	}
	if len(input.Attendees) > MaxPreBriefAttendees {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: attendees exceeds maximum of %d", ErrInvalidInput, MaxPreBriefAttendees)
	}
	attendees := make([]string, 0, len(input.Attendees))
	for _, raw := range input.Attendees {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if utf8.RuneCountInString(trimmed) > MaxSpeakerDisplayNameRunes {
			return PreMeetingBriefResult{}, fmt.Errorf("%w: attendee name exceeds max length", ErrInvalidInput)
		}
		attendees = append(attendees, trimmed)
	}
	triggerKind := strings.TrimSpace(input.TriggerKind)
	if triggerKind == "" {
		triggerKind = "on_demand"
	}
	if triggerKind != "on_demand" && triggerKind != "scheduled" {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: invalid trigger_kind %q", ErrInvalidInput, input.TriggerKind)
	}
	maxPrior := input.MaxPriorMeetings
	if maxPrior == 0 {
		maxPrior = MaxPreBriefPriorMeetings
	}
	if maxPrior < MinPreBriefPriorMeetings || maxPrior > MaxPreBriefPriorMeetings {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: max_prior_meetings must be between %d and %d", ErrInvalidInput, MinPreBriefPriorMeetings, MaxPreBriefPriorMeetings)
	}

	idemKeyStr := strings.TrimSpace(input.IdempotencyKey)
	if idemKeyStr != "" && !idempotencyKeyRegexp.MatchString(idemKeyStr) {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: invalid idempotency_key", ErrInvalidIdempotencyKey)
	}

	scheduledForNorm := ""
	var scheduledForUTC *time.Time
	if input.ScheduledFor != nil {
		ts := input.ScheduledFor.UTC()
		scheduledForUTC = &ts
		scheduledForNorm = ts.Format(time.RFC3339Nano)
	}
	outputLanguageNorm := strings.TrimSpace(input.OutputLanguage)

	cacheHashBytes := idempotency.HashRequest(struct {
		TenantID         string   `json:"tenant_id"`
		OwnerActorID     string   `json:"owner_actor_id"`
		CalendarSeriesID string   `json:"calendar_series_id"`
		TargetMeetingID  string   `json:"target_meeting_id"`
		MeetingTitle     string   `json:"meeting_title"`
		Attendees        []string `json:"attendees"`
		ScheduledFor     string   `json:"scheduled_for"`
		OutputLanguage   string   `json:"output_language"`
		MaxPriorMeetings int      `json:"max_prior_meetings"`
		TriggerKind      string   `json:"trigger_kind"`
		LocalOnly        bool     `json:"local_only"`
	}{
		TenantID:         input.TenantID,
		OwnerActorID:     input.OwnerActorID,
		CalendarSeriesID: seriesID,
		TargetMeetingID:  targetMeetingID,
		MeetingTitle:     meetingTitle,
		Attendees:        attendees,
		ScheduledFor:     scheduledForNorm,
		OutputLanguage:   outputLanguageNorm,
		MaxPriorMeetings: maxPrior,
		TriggerKind:      triggerKind,
		LocalOnly:        input.LocalOnly,
	})
	cacheHashHex := hex.EncodeToString(cacheHashBytes)

	var idemKey idempotency.Key
	var reqHash []byte
	var reservedKey bool
	var ownerToken string
	var acquiredAt time.Time
	if idemKeyStr != "" && s.pool != nil {
		idemKey = idempotency.ActorKey(input.OwnerActorID, "generatePreMeetingBrief:"+seriesID, idemKeyStr)
		reqHash = idempotency.HashRequest(struct {
			TenantID         string   `json:"tenant_id"`
			CalendarSeriesID string   `json:"calendar_series_id"`
			TargetMeetingID  string   `json:"target_meeting_id"`
			MeetingTitle     string   `json:"meeting_title"`
			Attendees        []string `json:"attendees"`
			ScheduledFor     string   `json:"scheduled_for"`
			OutputLanguage   string   `json:"output_language"`
			MaxPriorMeetings int      `json:"max_prior_meetings"`
			TriggerKind      string   `json:"trigger_kind"`
			ForceRegenerate  bool     `json:"force_regenerate"`
			LocalOnly        bool     `json:"local_only"`
		}{
			TenantID:         input.TenantID,
			CalendarSeriesID: seriesID,
			TargetMeetingID:  targetMeetingID,
			MeetingTitle:     meetingTitle,
			Attendees:        attendees,
			ScheduledFor:     scheduledForNorm,
			OutputLanguage:   outputLanguageNorm,
			MaxPriorMeetings: maxPrior,
			TriggerKind:      triggerKind,
			ForceRegenerate:  input.ForceRegenerate,
			LocalOnly:        input.LocalOnly,
		})
		acq, acqErr := s.acquireOrWaitIdempotency(ctx, idemKey, reqHash)
		if acqErr != nil {
			return PreMeetingBriefResult{}, acqErr
		}
		if acq.Replayed {
			var cached PreMeetingBriefResult
			if unmarshalErr := json.Unmarshal(acq.Body, &cached); unmarshalErr != nil {
				return PreMeetingBriefResult{}, fmt.Errorf("decode cached pre-brief response: %w", unmarshalErr)
			}
			cached = ensureNonNilPreBriefSlices(cached)
			if authErr := s.verifyPreBriefReplayAuthorized(ctx, input.TenantID, input.OwnerActorID, targetMeetingID, cached); authErr != nil {
				return PreMeetingBriefResult{}, authErr
			}
			return cached, nil
		}
		reservedKey = acq.Reserved
		ownerToken = acq.OwnerToken
		acquiredAt = acq.AcquiredAt
	}

	lease := s.startPreBriefLease(ctx, idemKey, ownerToken, acquiredAt)
	workCtx := lease.WorkCtx()
	committedIdem := false
	defer func() {
		lease.Close()
		if reservedKey && !committedIdem {
			s.releaseIdempotencyReservationDetached(ctx, idemKey, ownerToken)
		}
	}()

	handleWorkErr := func(err error) (PreMeetingBriefResult, error) {
		if reservedKey && (errors.Is(err, ErrIdempotencyOwnershipLost) || errors.Is(context.Cause(workCtx), ErrIdempotencyOwnershipLost)) {
			lease.Stop()
			return s.resolvePreBriefOwnershipLoss(ctx, input.TenantID, input.OwnerActorID, targetMeetingID, idemKey, reqHash)
		}
		return PreMeetingBriefResult{}, err
	}

	if err := lease.CheckAlive(); err != nil {
		return handleWorkErr(err)
	}

	offlineEnforced := s.offlineRequired(ctx, input.TenantID, input.LocalOnly)
	prefs, err := s.readPreferencesTx(workCtx, s.queries, input.TenantID, input.OwnerActorID)
	if err != nil {
		return handleWorkErr(err)
	}

	// Scheduled skip path: persist and serve from cache so repeated scheduled
	// triggers hit cache cleanly instead of repeating work or bypassing idempotency.
	if triggerKind == "scheduled" && !prefs.AutoPrepareMeetingBriefs {
		if !input.ForceRegenerate {
			if cachedRow, cacheErr := s.queries.GetCachedMeetingPreBriefByHash(workCtx, store.GetCachedMeetingPreBriefByHashParams{
				TenantID:         input.TenantID,
				OwnerActorID:     input.OwnerActorID,
				CalendarSeriesID: seriesID,
				RequestHash:      cacheHashHex,
			}); cacheErr == nil && cachedRow.Skipped && cachedRow.SkipReason == "auto_prepare_disabled" {
				cachedRes := preBriefResultFromRow(cachedRow, offlineEnforced)
				if authErr := s.verifyPreBriefReplayAuthorized(workCtx, input.TenantID, input.OwnerActorID, targetMeetingID, cachedRes); authErr != nil {
					return handleWorkErr(authErr)
				}
				if reservedKey {
					lease.Stop()
					if aliveErr := lease.CheckAlive(); aliveErr != nil {
						return handleWorkErr(aliveErr)
					}
					encoded, encErr := json.Marshal(cachedRes)
					if encErr != nil {
						return PreMeetingBriefResult{}, encErr
					}
					if compErr := s.completeIdempotencyDetached(ctx, idemKey, ownerToken, idempotency.Record{
						ResourceID: cachedRes.ID,
						Status:     http.StatusOK,
						Body:       encoded,
					}); compErr != nil {
						return handleWorkErr(compErr)
					}
					committedIdem = true
				}
				return cachedRes, nil
			} else if cacheErr != nil && !errors.Is(cacheErr, pgx.ErrNoRows) {
				return handleWorkErr(fmt.Errorf("lookup cached skipped pre-brief: %w", cacheErr))
			}
		}

		if aliveErr := lease.CheckAlive(); aliveErr != nil {
			return handleWorkErr(aliveErr)
		}
		skippedResult := ensureNonNilPreBriefSlices(PreMeetingBriefResult{
			ID:               idgen.New("mpbrief"),
			CalendarSeriesID: seriesID,
			TargetMeetingID:  targetMeetingID,
			ScheduledFor:     scheduledForUTC,
			Headline:         "",
			BriefMarkdown:    "",
			Sections:         []PreBriefSection{},
			SuggestedAgenda:  []string{},
			OpenActionItems:  []PreBriefActionItem{},
			AttendeeContext:  []PreBriefAttendeeContext{},
			SourceMeetingIDs: []string{},
			GenerationMode:   "deterministic",
			TriggerKind:      triggerKind,
			OfflineEnforced:  offlineEnforced,
			Skipped:          true,
			SkipReason:       "auto_prepare_disabled",
			CreatedAt:        time.Now().UTC(),
		})
		lease.Stop()
		if aliveErr := lease.CheckAlive(); aliveErr != nil {
			return handleWorkErr(aliveErr)
		}
		persisted, persistErr := s.persistPreBriefResult(ctx, input.TenantID, input.OwnerActorID, targetMeetingID, cacheHashHex, skippedResult, reservedKey, idemKey, ownerToken, reqHash)
		if persistErr != nil {
			return PreMeetingBriefResult{}, persistErr
		}
		committedIdem = true
		return persisted, nil
	}

	// 1. Collect latest 3-5 published summaries in calendar_series_id.
	// HARD PRIVACY INVARIANT: Never query meeting_memos, never read another
	// tenant's records, and never read memo-fused summaries from any user.
	priorSummaries, sourceCaptureIDs, summaryActions, err := s.collectPublishedSeriesSummaries(
		workCtx, input.TenantID, input.OwnerActorID, seriesID, targetMeetingID, maxPrior,
	)
	if err != nil {
		return handleWorkErr(err)
	}

	// 2. Collect open / incomplete action items for the requesting owner.
	openActions, err := s.collectSeriesOpenActionItems(workCtx, input.TenantID, input.OwnerActorID, sourceCaptureIDs, summaryActions)
	if err != nil {
		return handleWorkErr(err)
	}

	// 3. Collect read-only Personal Wiki attendee entity context strictly scoped
	// to (tenant_id, owner_actor_id).
	attendeeCtx, err := s.collectPersonalWikiAttendeeContext(workCtx, input.TenantID, input.OwnerActorID, sourceCaptureIDs, attendees)
	if err != nil {
		return handleWorkErr(err)
	}

	noHistory := len(priorSummaries) == 0 && len(openActions) == 0 && len(attendeeCtx) == 0
	if noHistory && !input.ForceRegenerate {
		if cachedRow, cacheErr := s.queries.GetCachedMeetingPreBriefByHash(workCtx, store.GetCachedMeetingPreBriefByHashParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CalendarSeriesID: seriesID,
			RequestHash:      cacheHashHex,
		}); cacheErr == nil && !cachedRow.Skipped {
			cachedRes := preBriefResultFromRow(cachedRow, offlineEnforced)
			if len(cachedRes.SourceMeetingIDs) == 0 && len(cachedRes.OpenActionItems) == 0 && len(cachedRes.AttendeeContext) == 0 {
				if authErr := s.verifyPreBriefReplayAuthorized(workCtx, input.TenantID, input.OwnerActorID, targetMeetingID, cachedRes); authErr != nil {
					return handleWorkErr(authErr)
				}
				if reservedKey {
					lease.Stop()
					if aliveErr := lease.CheckAlive(); aliveErr != nil {
						return handleWorkErr(aliveErr)
					}
					encoded, encErr := json.Marshal(cachedRes)
					if encErr != nil {
						return PreMeetingBriefResult{}, encErr
					}
					if compErr := s.completeIdempotencyDetached(ctx, idemKey, ownerToken, idempotency.Record{
						ResourceID: cachedRes.ID,
						Status:     http.StatusOK,
						Body:       encoded,
					}); compErr != nil {
						return handleWorkErr(compErr)
					}
					committedIdem = true
				}
				return cachedRes, nil
			}
		} else if cacheErr != nil && !errors.Is(cacheErr, pgx.ErrNoRows) {
			return handleWorkErr(fmt.Errorf("lookup cached no-history pre-brief: %w", cacheErr))
		}
	}

	instructions, evidencePayload := BuildPreMeetingBriefPrompt(PreBriefPromptInput{
		CalendarSeriesID: seriesID,
		MeetingTitle:     meetingTitle,
		ScheduledFor:     scheduledForNorm,
		OutputLanguage:   outputLanguageNorm,
		PriorSummaries:   priorSummaries,
		OpenActionItems:  openActions,
		AttendeeContext:  attendeeCtx,
	})

	briefID := idgen.New("mpbrief")
	synthReq := PreBriefSynthesisRequest{
		TenantID:     input.TenantID,
		OwnerActorID: input.OwnerActorID,
		Key:          "meeting-pre-brief:" + briefID,
		Instructions: instructions,
		Input:        evidencePayload,
		SchemaName:   "meeting_pre_brief",
		Schema:       preBriefOutputSchema,
	}

	var output PreBriefSynthesisOutput
	generationMode := "deterministic"
	synthesized := false

	// Skip model synthesis when no prior series evidence exists (deterministic + cacheable).
	if !noHistory {
		// Prefer local loopback model first (100% air-gap safe).
		if s.preBrief.localSynthesizer != nil {
			if revErr := lease.RevalidateBeforeProviderCall(); revErr != nil {
				return handleWorkErr(revErr)
			}
			res, localErr := s.preBrief.localSynthesizer.SynthesizePreBrief(workCtx, synthReq)
			if localErr == nil && res.Headline != "" {
				output = res
				generationMode = "local_llm"
				synthesized = true
			} else if localErr != nil {
				if workCtx.Err() != nil {
					return handleWorkErr(context.Cause(workCtx))
				}
				if s.logger != nil {
					s.logger.Info("meeting_pre_brief.local_synthesizer_fallback", "calendar_series_id", seriesID, "error", localErr)
				}
			}
		}

		// Cloud/runtime LLM is strictly forbidden when Air-Gap, enterprise cloud
		// block, or local_only is active.
		if !synthesized && !offlineEnforced && s.preBrief.runtimeSynthesizer != nil {
			if revErr := lease.RevalidateBeforeProviderCall(); revErr != nil {
				return handleWorkErr(revErr)
			}
			res, rtErr := s.preBrief.runtimeSynthesizer.SynthesizePreBrief(workCtx, synthReq)
			if rtErr == nil && res.Headline != "" {
				output = res
				generationMode = "runtime_llm"
				synthesized = true
			} else if rtErr != nil {
				if workCtx.Err() != nil {
					return handleWorkErr(context.Cause(workCtx))
				}
				if s.logger != nil {
					s.logger.Info("meeting_pre_brief.runtime_synthesizer_fallback", "calendar_series_id", seriesID, "error", rtErr)
				}
			}
		}
	}

	if aliveErr := lease.CheckAlive(); aliveErr != nil {
		return handleWorkErr(aliveErr)
	}

	if !synthesized {
		output = buildDeterministicPreBrief(seriesID, meetingTitle, priorSummaries, openActions, attendeeCtx)
		generationMode = "deterministic"
	}

	briefMarkdown := renderPreBriefMarkdown(output, openActions, attendeeCtx)
	result := ensureNonNilPreBriefSlices(PreMeetingBriefResult{
		ID:               briefID,
		CalendarSeriesID: seriesID,
		TargetMeetingID:  targetMeetingID,
		ScheduledFor:     scheduledForUTC,
		Headline:         output.Headline,
		BriefMarkdown:    briefMarkdown,
		Sections:         nonNilSections(output.Sections),
		SuggestedAgenda:  nonNilStrings(output.SuggestedAgenda),
		OpenActionItems:  nonNilActionItems(openActions),
		AttendeeContext:  nonNilAttendeeContext(attendeeCtx),
		SourceMeetingIDs: nonNilStrings(sourceCaptureIDs),
		GenerationMode:   generationMode,
		ModelName:        output.ModelName,
		TriggerKind:      triggerKind,
		OfflineEnforced:  offlineEnforced,
		Skipped:          false,
		CreatedAt:        time.Now().UTC(),
	})

	lease.Stop()
	if aliveErr := lease.CheckAlive(); aliveErr != nil {
		return handleWorkErr(aliveErr)
	}
	persisted, persistErr := s.persistPreBriefResult(ctx, input.TenantID, input.OwnerActorID, targetMeetingID, cacheHashHex, result, reservedKey, idemKey, ownerToken, reqHash)
	if persistErr != nil {
		return PreMeetingBriefResult{}, persistErr
	}
	committedIdem = true
	return persisted, nil
}

// resolvePreBriefOwnershipLoss handles a worker that lost its pre-brief
// reservation lease: if a replacement already completed and the caller remains
// authorized for every source/target meeting, it replays that completed result;
// otherwise it surfaces ErrIdempotencyInProgress without invoking any provider.
func (s *Service) resolvePreBriefOwnershipLoss(
	ctx context.Context,
	tenantID, ownerActorID, requestTargetMeetingID string,
	idemKey idempotency.Key,
	reqHash []byte,
) (PreMeetingBriefResult, error) {
	if ctx.Err() != nil {
		return PreMeetingBriefResult{}, ctx.Err()
	}
	if idemKey.Key == "" || s.pool == nil {
		return PreMeetingBriefResult{}, ErrIdempotencyInProgress
	}
	rec, found, lookErr := idempotency.Lookup(ctx, s.pool, idemKey, reqHash)
	if errors.Is(lookErr, idempotency.ErrConflict) {
		return PreMeetingBriefResult{}, ErrIdempotencyConflict
	}
	if lookErr == nil && found && !rec.Reserved && len(rec.Body) > 0 {
		var winner PreMeetingBriefResult
		if unmarshalErr := json.Unmarshal(rec.Body, &winner); unmarshalErr == nil {
			winner = ensureNonNilPreBriefSlices(winner)
			if authErr := s.verifyPreBriefReplayAuthorized(ctx, tenantID, ownerActorID, requestTargetMeetingID, winner); authErr != nil {
				return PreMeetingBriefResult{}, authErr
			}
			return winner, nil
		}
	}
	return PreMeetingBriefResult{}, ErrIdempotencyInProgress
}

// verifyPreBriefReplayAuthorized re-validates that the current requester is
// still authorized and able to see EVERY source meeting (and target meeting if
// present) referenced by a cached or replayed pre-brief response. If ANY single
// referenced meeting is no longer visible (departed room, rejoined after meeting
// timestamp, room deleted/deleting, personally hidden, hidden_at set, tenant
// mismatch, or suspended/offboarded actor), it fails closed with ErrForbidden.
func (s *Service) verifyPreBriefReplayAuthorized(
	ctx context.Context,
	tenantID, ownerActorID, requestTargetMeetingID string,
	cached PreMeetingBriefResult,
) error {
	seen := make(map[string]struct{}, len(cached.SourceMeetingIDs)+len(cached.OpenActionItems)+2)
	requiredIDs := make([]string, 0, len(cached.SourceMeetingIDs)+2)
	addID := func(raw string) {
		id := strings.TrimSpace(raw)
		if id == "" {
			return
		}
		if _, ok := seen[id]; ok {
			return
		}
		seen[id] = struct{}{}
		requiredIDs = append(requiredIDs, id)
	}
	for _, id := range cached.SourceMeetingIDs {
		addID(id)
	}
	for _, item := range cached.OpenActionItems {
		addID(item.SourceMeetingID)
	}
	addID(cached.TargetMeetingID)
	addID(requestTargetMeetingID)

	if len(requiredIDs) == 0 {
		active, err := s.queries.CheckActiveHumanActorInTenant(ctx, store.CheckActiveHumanActorInTenantParams{
			TenantID:     tenantID,
			OwnerActorID: ownerActorID,
		})
		if err != nil {
			return fmt.Errorf("verify replay actor status: %w", err)
		}
		if !active {
			return ErrForbidden
		}
		return nil
	}

	visibleIDs, err := s.queries.ListAuthorizedVisibleMeetingCaptureIDs(ctx, store.ListAuthorizedVisibleMeetingCaptureIDsParams{
		TenantID:          tenantID,
		OwnerActorID:      ownerActorID,
		CaptureSessionIds: requiredIDs,
	})
	if err != nil {
		return fmt.Errorf("re-authorize cached pre-brief source meetings: %w", err)
	}
	visibleSet := make(map[string]struct{}, len(visibleIDs))
	for _, id := range visibleIDs {
		visibleSet[id] = struct{}{}
	}
	for _, reqID := range requiredIDs {
		if _, ok := visibleSet[reqID]; !ok {
			return ErrForbidden
		}
	}
	return nil
}

func (s *Service) persistPreBriefResult(
	ctx context.Context,
	tenantID, ownerActorID, requestTargetMeetingID, requestHashHex string,
	result PreMeetingBriefResult,
	completeReserved bool,
	idemKey idempotency.Key,
	ownerToken string,
	reqHash []byte,
) (PreMeetingBriefResult, error) {
	result = ensureNonNilPreBriefSlices(result)
	sectionsJSON, err := json.Marshal(result.Sections)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	agendaJSON, err := json.Marshal(result.SuggestedAgenda)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	actionsJSON, err := json.Marshal(result.OpenActionItems)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	attendeesJSON, err := json.Marshal(result.AttendeeContext)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	sourcesJSON, err := json.Marshal(result.SourceMeetingIDs)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	var scheduledParam pgtype.Timestamptz
	if result.ScheduledFor != nil {
		scheduledParam = pgtype.Timestamptz{Time: result.ScheduledFor.UTC(), Valid: true}
	}

	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if completeReserved {
			if lockErr := idempotency.Lock(ctx, tx, idemKey); lockErr != nil {
				return lockErr
			}
		}
		q := s.queries.WithTx(tx)
		row, insErr := q.InsertMeetingPreBrief(ctx, store.InsertMeetingPreBriefParams{
			ID:               result.ID,
			TenantID:         tenantID,
			OwnerActorID:     ownerActorID,
			CalendarSeriesID: result.CalendarSeriesID,
			TargetMeetingID:  optionalText(result.TargetMeetingID),
			ScheduledFor:     scheduledParam,
			Headline:         result.Headline,
			BriefMarkdown:    result.BriefMarkdown,
			Sections:         sectionsJSON,
			SuggestedAgenda:  agendaJSON,
			OpenActionItems:  actionsJSON,
			AttendeeContext:  attendeesJSON,
			SourceCaptureIds: sourcesJSON,
			GenerationMode:   result.GenerationMode,
			ModelName:        result.ModelName,
			TriggerKind:      result.TriggerKind,
			Skipped:          result.Skipped,
			SkipReason:       result.SkipReason,
			RequestHash:      requestHashHex,
		})
		if insErr != nil {
			var pgErr *pgconn.PgError
			if errors.As(insErr, &pgErr) && pgErr.Code == "23503" && pgErr.ConstraintName == "meeting_pre_briefs_target_fkey" {
				return ErrNotFound
			}
			return fmt.Errorf("persist pre-meeting brief: %w", insErr)
		}
		if row.CreatedAt.Valid {
			result.CreatedAt = row.CreatedAt.Time.UTC()
		}
		if completeReserved {
			encodedResp, encErr := json.Marshal(result)
			if encErr != nil {
				return encErr
			}
			changed, compErr := q.CompleteOwnedPreBriefCommandReplay(ctx, store.CompleteOwnedPreBriefCommandReplayParams{
				BriefID:        result.ID,
				ResponseStatus: http.StatusOK,
				ResponseBody:   encodedResp,
				Scope:          idemKey.Scope,
				Operation:      idemKey.Operation,
				Key:            idemKey.Key,
				OwnerToken:     ownerToken,
			})
			if compErr != nil {
				return compErr
			}
			if changed != 1 {
				return ErrIdempotencyOwnershipLost
			}
		}
		return nil
	})
	if errors.Is(err, ErrIdempotencyOwnershipLost) {
		return s.resolvePreBriefOwnershipLoss(ctx, tenantID, ownerActorID, requestTargetMeetingID, idemKey, reqHash)
	}
	if err != nil {
		return PreMeetingBriefResult{}, err
	}
	return result, nil
}

func preBriefResultFromRow(row store.MeetingPreBrief, offlineEnforced bool) PreMeetingBriefResult {
	var sections []PreBriefSection
	_ = json.Unmarshal(row.Sections, &sections)
	var agenda []string
	_ = json.Unmarshal(row.SuggestedAgenda, &agenda)
	var actions []PreBriefActionItem
	_ = json.Unmarshal(row.OpenActionItems, &actions)
	var attendees []PreBriefAttendeeContext
	_ = json.Unmarshal(row.AttendeeContext, &attendees)
	var sources []string
	_ = json.Unmarshal(row.SourceCaptureIds, &sources)

	res := PreMeetingBriefResult{
		ID:               row.ID,
		CalendarSeriesID: row.CalendarSeriesID,
		TargetMeetingID:  row.TargetMeetingID.String,
		Headline:         row.Headline,
		BriefMarkdown:    row.BriefMarkdown,
		Sections:         nonNilSections(sections),
		SuggestedAgenda:  nonNilStrings(agenda),
		OpenActionItems:  nonNilActionItems(actions),
		AttendeeContext:  nonNilAttendeeContext(attendees),
		SourceMeetingIDs: nonNilStrings(sources),
		GenerationMode:   row.GenerationMode,
		ModelName:        row.ModelName,
		TriggerKind:      row.TriggerKind,
		OfflineEnforced:  offlineEnforced,
		Skipped:          row.Skipped,
		SkipReason:       row.SkipReason,
		CreatedAt:        row.CreatedAt.Time.UTC(),
	}
	if row.ScheduledFor.Valid {
		ts := row.ScheduledFor.Time.UTC()
		res.ScheduledFor = &ts
	}
	return ensureNonNilPreBriefSlices(res)
}

func ensureNonNilPreBriefSlices(in PreMeetingBriefResult) PreMeetingBriefResult {
	in.Sections = nonNilSections(in.Sections)
	for i := range in.Sections {
		in.Sections[i].Bullets = nonNilStrings(in.Sections[i].Bullets)
	}
	in.SuggestedAgenda = nonNilStrings(in.SuggestedAgenda)
	in.OpenActionItems = nonNilActionItems(in.OpenActionItems)
	in.AttendeeContext = nonNilAttendeeContext(in.AttendeeContext)
	in.SourceMeetingIDs = nonNilStrings(in.SourceMeetingIDs)
	return in
}

func (s *Service) offlineRequired(ctx context.Context, tenantID string, localOnly bool) bool {
	if localOnly {
		return true
	}
	if s.preBrief.isAirgapped != nil && s.preBrief.isAirgapped() {
		return true
	}
	if s.preBrief.isCloudBlocked != nil && s.preBrief.isCloudBlocked(ctx, tenantID) {
		return true
	}
	return false
}
