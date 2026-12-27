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
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	preBriefLocalTimeout   = 12 * time.Second
	preBriefRuntimeTimeout = 25 * time.Second
)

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
func (s *Service) GeneratePreMeetingBrief(ctx context.Context, input GeneratePreBriefInput) (PreMeetingBriefResult, error) {
	seriesID := strings.TrimSpace(input.CalendarSeriesID)
	if seriesID == "" || utf8.RuneCountInString(seriesID) > MaxCalendarSeriesIDRunes {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: calendar_series_id is required and must be <= %d characters", ErrInvalidInput, MaxCalendarSeriesIDRunes)
	}
	meetingTitle := strings.TrimSpace(input.MeetingTitle)
	if utf8.RuneCountInString(meetingTitle) > MaxShareTitleRunes {
		return PreMeetingBriefResult{}, fmt.Errorf("%w: meeting_title exceeds max length", ErrInvalidInput)
	}
	targetMeetingID := strings.TrimSpace(input.TargetMeetingID)
	if targetMeetingID != "" {
		if _, err := s.authorizeCapture(ctx, input.TenantID, input.OwnerActorID, targetMeetingID); err != nil {
			return PreMeetingBriefResult{}, err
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
		return PreMeetingBriefResult{}, fmt.Errorf("%w: invalid idempotency_key", ErrInvalidInput)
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
			return ensureNonNilPreBriefSlices(cached), nil
		}
		reservedKey = acq.Reserved
	}
	committedIdem := false
	defer func() {
		if reservedKey && !committedIdem {
			s.releaseIdempotencyReservationDetached(ctx, idemKey)
		}
	}()

	offlineEnforced := s.offlineRequired(ctx, input.TenantID, input.LocalOnly)
	prefs, err := s.readPreferencesTx(ctx, s.queries, input.TenantID, input.OwnerActorID)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}

	// Scheduled skip path: persist and serve from cache so repeated scheduled
	// triggers hit cache cleanly instead of repeating work or bypassing idempotency.
	if triggerKind == "scheduled" && !prefs.AutoPrepareMeetingBriefs {
		if !input.ForceRegenerate {
			if cachedRow, cacheErr := s.queries.GetCachedMeetingPreBriefByHash(ctx, store.GetCachedMeetingPreBriefByHashParams{
				TenantID:         input.TenantID,
				OwnerActorID:     input.OwnerActorID,
				CalendarSeriesID: seriesID,
				RequestHash:      cacheHashHex,
			}); cacheErr == nil && cachedRow.Skipped && cachedRow.SkipReason == "auto_prepare_disabled" {
				cachedRes := preBriefResultFromRow(cachedRow, offlineEnforced)
				if reservedKey {
					encoded, encErr := json.Marshal(cachedRes)
					if encErr != nil {
						return PreMeetingBriefResult{}, encErr
					}
					if compErr := s.completeIdempotencyDetached(ctx, idemKey, idempotency.Record{
						ResourceID: cachedRes.ID,
						Status:     http.StatusOK,
						Body:       encoded,
					}); compErr != nil {
						return PreMeetingBriefResult{}, compErr
					}
					committedIdem = true
				}
				return cachedRes, nil
			} else if cacheErr != nil && !errors.Is(cacheErr, pgx.ErrNoRows) {
				return PreMeetingBriefResult{}, fmt.Errorf("lookup cached skipped pre-brief: %w", cacheErr)
			}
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
		persisted, persistErr := s.persistPreBriefResult(ctx, input.TenantID, input.OwnerActorID, cacheHashHex, skippedResult, reservedKey, idemKey)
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
		ctx, input.TenantID, input.OwnerActorID, seriesID, targetMeetingID, maxPrior,
	)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}

	// 2. Collect open / incomplete action items for the requesting owner.
	openActions, err := s.collectSeriesOpenActionItems(ctx, input.TenantID, input.OwnerActorID, sourceCaptureIDs, summaryActions)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}

	// 3. Collect read-only Personal Wiki attendee entity context strictly scoped
	// to (tenant_id, owner_actor_id).
	attendeeCtx, err := s.collectPersonalWikiAttendeeContext(ctx, input.TenantID, input.OwnerActorID, sourceCaptureIDs, attendees)
	if err != nil {
		return PreMeetingBriefResult{}, err
	}

	noHistory := len(priorSummaries) == 0 && len(openActions) == 0 && len(attendeeCtx) == 0
	if noHistory && !input.ForceRegenerate {
		if cachedRow, cacheErr := s.queries.GetCachedMeetingPreBriefByHash(ctx, store.GetCachedMeetingPreBriefByHashParams{
			TenantID:         input.TenantID,
			OwnerActorID:     input.OwnerActorID,
			CalendarSeriesID: seriesID,
			RequestHash:      cacheHashHex,
		}); cacheErr == nil && !cachedRow.Skipped {
			cachedRes := preBriefResultFromRow(cachedRow, offlineEnforced)
			if len(cachedRes.SourceMeetingIDs) == 0 && len(cachedRes.OpenActionItems) == 0 && len(cachedRes.AttendeeContext) == 0 {
				if reservedKey {
					encoded, encErr := json.Marshal(cachedRes)
					if encErr != nil {
						return PreMeetingBriefResult{}, encErr
					}
					if compErr := s.completeIdempotencyDetached(ctx, idemKey, idempotency.Record{
						ResourceID: cachedRes.ID,
						Status:     http.StatusOK,
						Body:       encoded,
					}); compErr != nil {
						return PreMeetingBriefResult{}, compErr
					}
					committedIdem = true
				}
				return cachedRes, nil
			}
		} else if cacheErr != nil && !errors.Is(cacheErr, pgx.ErrNoRows) {
			return PreMeetingBriefResult{}, fmt.Errorf("lookup cached no-history pre-brief: %w", cacheErr)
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
		if s.preBriefLocalSynthesizer != nil {
			if res, localErr := s.preBriefLocalSynthesizer.SynthesizePreBrief(ctx, synthReq); localErr == nil && res.Headline != "" {
				output = res
				generationMode = "local_llm"
				synthesized = true
			} else if localErr != nil && s.logger != nil {
				s.logger.Info("meeting_pre_brief.local_synthesizer_fallback", "calendar_series_id", seriesID, "error", localErr)
			}
		}

		// Cloud/runtime LLM is strictly forbidden when Air-Gap, enterprise cloud
		// block, or local_only is active.
		if !synthesized && !offlineEnforced && s.preBriefRuntimeSynthesizer != nil {
			if res, rtErr := s.preBriefRuntimeSynthesizer.SynthesizePreBrief(ctx, synthReq); rtErr == nil && res.Headline != "" {
				output = res
				generationMode = "runtime_llm"
				synthesized = true
			} else if rtErr != nil && s.logger != nil {
				s.logger.Info("meeting_pre_brief.runtime_synthesizer_fallback", "calendar_series_id", seriesID, "error", rtErr)
			}
		}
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

	persisted, persistErr := s.persistPreBriefResult(ctx, input.TenantID, input.OwnerActorID, cacheHashHex, result, reservedKey, idemKey)
	if persistErr != nil {
		return PreMeetingBriefResult{}, persistErr
	}
	committedIdem = true
	return persisted, nil
}

func (s *Service) persistPreBriefResult(
	ctx context.Context,
	tenantID, ownerActorID, requestHashHex string,
	result PreMeetingBriefResult,
	completeReserved bool,
	idemKey idempotency.Key,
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
		row, insErr := s.queries.WithTx(tx).InsertMeetingPreBrief(ctx, store.InsertMeetingPreBriefParams{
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
			if compErr := idempotency.Complete(ctx, tx, idemKey, idempotency.Record{
				ResourceID: result.ID,
				Status:     http.StatusOK,
				Body:       encodedResp,
			}); compErr != nil {
				return compErr
			}
		}
		return nil
	})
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
	if s.isAirgapped != nil && s.isAirgapped() {
		return true
	}
	if s.isCloudBlocked != nil && s.isCloudBlocked(ctx, tenantID) {
		return true
	}
	return false
}

func parsePreBriefJSON(raw []byte) (PreBriefSynthesisOutput, error) {
	var parsed PreBriefSynthesisOutput
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return PreBriefSynthesisOutput{}, fmt.Errorf("decode pre-brief json: %w", err)
	}
	parsed.Headline = clipMeetingRunes(strings.TrimSpace(parsed.Headline), 160)
	if parsed.Headline == "" {
		return PreBriefSynthesisOutput{}, errors.New("pre-brief headline is empty")
	}
	cleanSections := make([]PreBriefSection, 0, min(len(parsed.Sections), 4))
	for _, sec := range parsed.Sections {
		if len(cleanSections) >= 4 {
			break
		}
		h := clipMeetingRunes(strings.TrimSpace(sec.Heading), 100)
		bullets := make([]string, 0, min(len(sec.Bullets), 6))
		for _, b := range sec.Bullets {
			if len(bullets) >= 6 {
				break
			}
			if trimmed := clipMeetingRunes(strings.TrimSpace(b), 280); trimmed != "" {
				bullets = append(bullets, trimmed)
			}
		}
		if h != "" && len(bullets) > 0 {
			cleanSections = append(cleanSections, PreBriefSection{Heading: h, Bullets: bullets})
		}
	}
	parsed.Sections = cleanSections
	cleanAgenda := make([]string, 0, min(len(parsed.SuggestedAgenda), 6))
	for _, item := range parsed.SuggestedAgenda {
		if len(cleanAgenda) >= 6 {
			break
		}
		if trimmed := clipMeetingRunes(strings.TrimSpace(item), 200); trimmed != "" {
			cleanAgenda = append(cleanAgenda, trimmed)
		}
	}
	parsed.SuggestedAgenda = cleanAgenda
	return parsed, nil
}

func buildDeterministicPreBrief(
	seriesID, meetingTitle string,
	priorSummaries []PreBriefPriorSummary,
	openActions []PreBriefActionItem,
	attendeeCtx []PreBriefAttendeeContext,
) PreBriefSynthesisOutput {
	headline := "Pre-Meeting Brief"
	if strings.TrimSpace(meetingTitle) != "" {
		headline = "Pre-Meeting Brief: " + strings.TrimSpace(meetingTitle)
	} else if len(priorSummaries) > 0 && strings.TrimSpace(priorSummaries[0].Title) != "" {
		headline = "Pre-Meeting Brief: " + strings.TrimSpace(priorSummaries[0].Title)
	} else if seriesID != "" {
		headline = "Pre-Meeting Brief: " + seriesID
	}

	sections := make([]PreBriefSection, 0, 4)
	if len(priorSummaries) > 0 {
		bullets := make([]string, 0, len(priorSummaries))
		for _, ps := range priorSummaries {
			firstLine := firstConciseLine(ps.SummaryMarkdown)
			bullets = append(bullets, fmt.Sprintf("%s (%s): %s", ps.Title, ps.MeetingDate, clipMeetingRunes(firstLine, 200)))
		}
		sections = append(sections, PreBriefSection{
			Heading: "Recent Series Context",
			Bullets: bullets,
		})
	}
	if len(openActions) > 0 {
		bullets := make([]string, 0, min(len(openActions), 6))
		for i := range min(len(openActions), 6) {
			line := openActions[i].Content
			if openActions[i].DueText != "" {
				line += " (Due: " + openActions[i].DueText + ")"
			}
			bullets = append(bullets, line)
		}
		sections = append(sections, PreBriefSection{
			Heading: "Open Action Items",
			Bullets: bullets,
		})
	}
	if len(attendeeCtx) > 0 {
		bullets := make([]string, 0, min(len(attendeeCtx), 6))
		for i := range min(len(attendeeCtx), 6) {
			bullets = append(bullets, fmt.Sprintf("%s: %s", attendeeCtx[i].DisplayName, clipMeetingRunes(attendeeCtx[i].Excerpt, 180)))
		}
		sections = append(sections, PreBriefSection{
			Heading: "Attendee Context (Personal Wiki)",
			Bullets: bullets,
		})
	}
	if len(sections) == 0 {
		sections = append(sections, PreBriefSection{
			Heading: "Preparation Status",
			Bullets: []string{"No prior published series summaries or open action items were found yet."},
		})
	}

	agenda := make([]string, 0, 4)
	if len(openActions) > 0 {
		agenda = append(agenda, "Review status of "+fmt.Sprintf("%d", len(openActions))+" open action item(s) carried from prior sessions")
	}
	if len(priorSummaries) > 0 {
		agenda = append(agenda, "Follow up on decisions and open questions from "+priorSummaries[0].Title)
	}
	agenda = append(agenda, "Align on priorities, owners, and target dates for the upcoming cycle")

	return PreBriefSynthesisOutput{
		Headline:        headline,
		Sections:        sections,
		SuggestedAgenda: agenda,
	}
}

func renderPreBriefMarkdown(output PreBriefSynthesisOutput, openActions []PreBriefActionItem, attendeeCtx []PreBriefAttendeeContext) string {
	var out strings.Builder
	out.WriteString("# ")
	out.WriteString(strings.ReplaceAll(strings.ReplaceAll(output.Headline, "\r", " "), "\n", " "))
	for _, sec := range output.Sections {
		if strings.TrimSpace(sec.Heading) == "" || len(sec.Bullets) == 0 {
			continue
		}
		out.WriteString("\n\n## ")
		out.WriteString(strings.TrimSpace(sec.Heading))
		out.WriteString("\n")
		for _, b := range sec.Bullets {
			if trimmed := strings.TrimSpace(b); trimmed != "" {
				out.WriteString("- ")
				out.WriteString(trimmed)
				out.WriteString("\n")
			}
		}
	}
	if len(output.SuggestedAgenda) > 0 {
		out.WriteString("\n\n## Suggested Agenda\n")
		for i, item := range output.SuggestedAgenda {
			fmt.Fprintf(&out, "%d. %s\n", i+1, strings.TrimSpace(item))
		}
	}
	if len(openActions) == 0 && len(attendeeCtx) == 0 && len(output.Sections) == 0 {
		out.WriteString("\n\nNo prior series context available yet.\n")
	}
	return strings.TrimSpace(out.String())
}

func extractFirstJSONObject(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "```") {
		if nl := strings.IndexByte(trimmed, '\n'); nl >= 0 {
			trimmed = trimmed[nl+1:]
		}
		if end := strings.LastIndex(trimmed, "```"); end >= 0 {
			trimmed = trimmed[:end]
		}
		trimmed = strings.TrimSpace(trimmed)
	}
	start := strings.IndexByte(trimmed, '{')
	end := strings.LastIndexByte(trimmed, '}')
	if start < 0 || end <= start {
		return ""
	}
	return trimmed[start : end+1]
}

func firstConciseLine(md string) string {
	fallback := ""
	for _, line := range strings.Split(strings.ReplaceAll(md, "\r\n", "\n"), "\n") {
		raw := strings.TrimSpace(line)
		if raw == "" {
			continue
		}
		trimmed := strings.TrimSpace(strings.TrimLeft(raw, "#-* "))
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(raw, "#") {
			if fallback == "" {
				fallback = trimmed
			}
			continue
		}
		return trimmed
	}
	if fallback != "" {
		return fallback
	}
	return strings.TrimSpace(md)
}

func clipMeetingRunes(text string, limit int) string {
	if limit <= 0 || utf8.RuneCountInString(text) <= limit {
		return text
	}
	runes := []rune(text)
	return string(runes[:limit])
}

func nonNilSections(in []PreBriefSection) []PreBriefSection {
	if in == nil {
		return []PreBriefSection{}
	}
	return in
}

func nonNilStrings(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}

func nonNilActionItems(in []PreBriefActionItem) []PreBriefActionItem {
	if in == nil {
		return []PreBriefActionItem{}
	}
	return in
}

func nonNilAttendeeContext(in []PreBriefAttendeeContext) []PreBriefAttendeeContext {
	if in == nil {
		return []PreBriefAttendeeContext{}
	}
	return in
}
