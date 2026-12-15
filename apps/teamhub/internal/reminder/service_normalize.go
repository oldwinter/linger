package reminder

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func matchesEventOwner(stored pgtype.Text, ownerActorID string) bool {
	return stored.Valid && stored.String == ownerActorID
}

func hasAuthorityNonOwnerExternalLinkTx(ctx context.Context, queries *store.Queries, authority Authority) (bool, error) {
	return hasActiveNonOwnerExternalLinkTx(ctx, queries, authority.TenantID, authority.ActorID, "", authority.RoomID)
}

func resolveRequiredEventOwnerTx(ctx context.Context, queries *store.Queries, authority Authority) (string, error) {
	if authority.ExternalNonOwner {
		return "", fmt.Errorf("%w: event-driven routines require a verified owner or sponsored Agent", ErrForbidden)
	}
	if authority.Principal != nil && authority.RoomID != "" {
		linked, err := hasAuthorityNonOwnerExternalLinkTx(ctx, queries, authority)
		if err != nil {
			return "", err
		}
		if linked {
			return "", fmt.Errorf("%w: event-driven routines are forbidden in external non-Owner contexts", ErrForbidden)
		}
	}
	ownerID, err := resolveEventListenerOwnerTx(ctx, queries, authority)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(ownerID) == "" {
		return "", ErrForbidden
	}
	return ownerID, nil
}

type normalizedCreateInput struct {
	name                    string
	instruction             string
	cadence                 Cadence
	modelOverride           *string
	reasoningEffortOverride *string
	precheckCommand         *string
	workItemID              *string
	missedRunGraceMinutes   *int
	runsInMode              string
	resultsToMode           string
	resultsToTarget         *string
	quietWhenUnchanged      bool
	failLoudOnMissingSource bool
	enabled                 bool
	trackingID              pgtype.Text
	trackingPurpose         pgtype.Text
}

func (s *Service) normalizeCreateInput(input CreateInput) (normalizedCreateInput, error) {
	name, err := normalizeName(input.Name)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	instruction, err := normalizePrompt(input.Instruction)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	if input.Cadence.Kind == "once_wait" && input.Cadence.RunAt == nil {
		deadline := s.currentTime().Add(DefaultOnceWaitTTL).Truncate(time.Second)
		input.Cadence.RunAt = &deadline
	}
	if input.Cadence.Kind == "rrule" && input.Cadence.RRuleDTStart == nil {
		dtstart := resolveDefaultRRuleDTStart(input.Cadence.RRule, input.Cadence.Timezone, s.currentTime())
		input.Cadence.RRuleDTStart = &dtstart
	}
	cadence, err := validateCadence(input.Cadence)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	modelOverride, err := normalizeModelOverride(input.ModelOverride)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	reasoningEffortOverride, err := normalizeReasoningEffortOverride(input.ReasoningEffortOverride)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	precheckCommand, err := normalizePrecheckCommand(input.PrecheckCommand)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	if cadence.Kind == "event_listener" && precheckCommand != nil {
		return normalizedCreateInput{}, fmt.Errorf("%w: precheck_command is not supported for event_listener routines", ErrPrecheckInvalid)
	}
	workItemID, err := normalizeWorkItemID(input.WorkItemID)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	missedRunGraceMinutes, err := normalizeMissedRunGraceMinutes(input.MissedRunGraceMinutes)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	runsInMode, err := normalizeRunsInMode(input.RunsInMode)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	resultsToMode, err := normalizeResultsToMode(input.ResultsToMode)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	if input.ResultsToMode == nil && runsInMode == RunsInNewThread {
		resultsToMode = ResultsToThread
	}
	resultsToMode, resultsToTarget, err := NormalizeResultsToSpec(resultsToMode, input.ResultsToTarget)
	if err != nil {
		return normalizedCreateInput{}, err
	}
	hasMention := input.MentionActorID != nil && strings.TrimSpace(*input.MentionActorID) != ""
	if hasMention && !isValidRoutineID(strings.TrimSpace(*input.MentionActorID)) {
		return normalizedCreateInput{}, ErrInvalid
	}
	if err := ValidateOrchestrationCombination(runsInMode, resultsToMode, hasMention); err != nil {
		return normalizedCreateInput{}, err
	}
	enabled := input.Enabled == nil || *input.Enabled
	quietWhenUnchanged, failLoudOnMissingSource := resolveQuietContractFlags(input.QuietWhenUnchanged, input.FailLoudOnMissingSource)
	var trackingID, trackingPurpose pgtype.Text
	if input.TrackingItemID != "" || input.TrackingPurpose != "" {
		purpose := strings.TrimSpace(input.TrackingPurpose)
		if !isValidRoutineID(strings.TrimSpace(input.TrackingItemID)) || purpose == "" || hasInvalidRoutineText(purpose) || utf8.RuneCountInString(purpose) > 500 {
			return normalizedCreateInput{}, ErrInvalid
		}
		trackingID = pgtype.Text{String: input.TrackingItemID, Valid: true}
		trackingPurpose = pgtype.Text{String: purpose, Valid: true}
	}
	return normalizedCreateInput{
		name:                    name,
		instruction:             instruction,
		cadence:                 cadence,
		modelOverride:           modelOverride,
		reasoningEffortOverride: reasoningEffortOverride,
		precheckCommand:         precheckCommand,
		workItemID:              workItemID,
		missedRunGraceMinutes:   missedRunGraceMinutes,
		runsInMode:              runsInMode,
		resultsToMode:           resultsToMode,
		resultsToTarget:         resultsToTarget,
		quietWhenUnchanged:      quietWhenUnchanged,
		failLoudOnMissingSource: failLoudOnMissingSource,
		enabled:                 enabled,
		trackingID:              trackingID,
		trackingPurpose:         trackingPurpose,
	}, nil
}

type normalizedUpdateInput struct {
	name                    string
	instruction             string
	cadence                 Cadence
	modelOverride           *string
	reasoningEffortOverride *string
	precheckCommand         *string
	workItemID              *string
	missedRunGraceMinutes   *int
	runsInMode              string
	resultsToMode           string
	resultsToTarget         *string
}

func (s *Service) normalizeUpdateInput(input UpdateInput) (normalizedUpdateInput, error) {
	if input.ExpectedRevision < 0 {
		return normalizedUpdateInput{}, ErrInvalid
	}
	var out normalizedUpdateInput
	var err error
	if input.Name != nil {
		if out.name, err = normalizeName(*input.Name); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.Instruction != nil {
		if out.instruction, err = normalizePrompt(*input.Instruction); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.Cadence != nil {
		cadenceInput := *input.Cadence
		if cadenceInput.Kind == "once_wait" && cadenceInput.RunAt == nil {
			deadline := s.currentTime().Add(DefaultOnceWaitTTL).Truncate(time.Second)
			cadenceInput.RunAt = &deadline
		}
		if cadenceInput.Kind == "rrule" && cadenceInput.RRuleDTStart == nil {
			dtstart := resolveDefaultRRuleDTStart(cadenceInput.RRule, cadenceInput.Timezone, s.currentTime())
			cadenceInput.RRuleDTStart = &dtstart
		}
		if out.cadence, err = validateCadence(cadenceInput); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.ModelOverride != nil {
		if out.modelOverride, err = normalizeModelOverride(*input.ModelOverride); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.ReasoningEffortOverride != nil {
		if out.reasoningEffortOverride, err = normalizeReasoningEffortOverride(*input.ReasoningEffortOverride); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.PrecheckCommand != nil {
		if out.precheckCommand, err = normalizePrecheckCommand(*input.PrecheckCommand); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.WorkItemID != nil {
		if out.workItemID, err = normalizeWorkItemID(*input.WorkItemID); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.MissedRunGraceMinutes != nil {
		if out.missedRunGraceMinutes, err = normalizeMissedRunGraceMinutes(*input.MissedRunGraceMinutes); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.RunsInMode != nil {
		if out.runsInMode, err = normalizeRunsInMode(input.RunsInMode); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.ResultsToMode != nil {
		if out.resultsToMode, err = normalizeResultsToMode(input.ResultsToMode); err != nil {
			return normalizedUpdateInput{}, err
		}
	}
	if input.ResultsToTarget != nil && *input.ResultsToTarget != nil {
		trimmed := strings.TrimSpace(**input.ResultsToTarget)
		if trimmed != "" {
			out.resultsToTarget = &trimmed
		}
	}
	return out, nil
}
