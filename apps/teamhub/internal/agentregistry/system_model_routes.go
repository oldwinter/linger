package agentregistry

import (
	"context"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	// ErrInvalidSystemModelRoute reports malformed workload kind, mode, runtime, model, or effort input.
	ErrInvalidSystemModelRoute = errors.New("system model route is invalid")
	// ErrSystemModelRouteComputerNotFound reports a custom route targeting an unknown, unowned, or removed Local Computer.
	ErrSystemModelRouteComputerNotFound = errors.New("local computer for system model route was not found")
)

const maxSystemModelNameRunes = 160

var allSystemWorkloadKinds = []httpapi.SystemWorkloadKind{
	httpapi.Wiki,
	httpapi.WikiLint,
	httpapi.Memory,
	httpapi.ProfileInsight,
	httpapi.Voice,
	httpapi.Approval,
}

// ListSystemModelRoutes returns all built-in system and background workloads
// for the signed-in Human along with each workload's configured override and
// resolved effective Local Computer Runtime and model.
func (s *Service) ListSystemModelRoutes(
	ctx context.Context,
	accountID, tenantID string,
) (httpapi.SystemModelRouteList, error) {
	human, err := s.queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.SystemModelRouteList{}, err
	}
	anotherMe, computersByID, savedByKind, err := s.loadOwnerSystemModelRouteContext(ctx, tenantID, human.ID)
	if err != nil {
		return httpapi.SystemModelRouteList{}, err
	}
	items := make([]httpapi.SystemModelRouteItem, 0, len(allSystemWorkloadKinds))
	for _, kind := range allSystemWorkloadKinds {
		saved, hasSaved := savedByKind[kind]
		items = append(items, projectSystemModelRouteItem(kind, saved, hasSaved, anotherMe, computersByID))
	}
	return httpapi.SystemModelRouteList{
		AnotherMe: anotherMe,
		Items:     items,
	}, nil
}

// UpdateSystemModelRoute switches one built-in workload between following
// Another Me and targeting a specific Local Computer, Runtime, model, and
// optional reasoning effort owned by the signed-in Human.
func (s *Service) UpdateSystemModelRoute(
	ctx context.Context,
	accountID, tenantID string,
	workloadKind httpapi.SystemWorkloadKind,
	request httpapi.UpdateSystemModelRouteRequest,
) (httpapi.SystemModelRouteItem, error) {
	if !workloadKind.Valid() || !request.Mode.Valid() {
		return httpapi.SystemModelRouteItem{}, ErrInvalidSystemModelRoute
	}
	human, err := s.queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.SystemModelRouteItem{}, err
	}

	params := store.UpsertSystemModelRouteParams{
		TenantID:     tenantID,
		OwnerActorID: human.ID,
		WorkloadKind: string(workloadKind),
		Mode:         string(request.Mode),
	}

	if request.Mode == httpapi.SystemModelRouteModeCustom {
		if request.ComputerId == nil || request.LocalRuntimeType == nil {
			return httpapi.SystemModelRouteItem{}, ErrInvalidSystemModelRoute
		}
		computerID := strings.TrimSpace(*request.ComputerId)
		runtimeType := *request.LocalRuntimeType
		if computerID == "" || !runtimeType.Valid() {
			return httpapi.SystemModelRouteItem{}, ErrInvalidSystemModelRoute
		}
		computer, err := s.queries.GetAgentRuntimeLocalComputer(ctx, computerID)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.SystemModelRouteItem{}, ErrSystemModelRouteComputerNotFound
		}
		if err != nil {
			return httpapi.SystemModelRouteItem{}, err
		}
		if computer.OwnerTenantID != tenantID || computer.OwnerActorID != human.ID ||
			computer.Status == "removed" || computer.RemovedAt.Valid {
			return httpapi.SystemModelRouteItem{}, ErrSystemModelRouteComputerNotFound
		}
		var model string
		if request.RuntimeModel != nil {
			model = strings.TrimSpace(*request.RuntimeModel)
			if utf8.RuneCountInString(model) > maxSystemModelNameRunes || hasControlRunes(model) {
				return httpapi.SystemModelRouteItem{}, ErrInvalidSystemModelRoute
			}
		}
		var effort pgtype.Text
		if request.RuntimeReasoningEffort != nil {
			if !request.RuntimeReasoningEffort.Valid() {
				return httpapi.SystemModelRouteItem{}, ErrInvalidSystemModelRoute
			}
			requestedEffort := httpapi.AgentReasoningEffort(*request.RuntimeReasoningEffort)
			if resolved := resolveRegistrationReasoningEffort(
				computer.RuntimeDiagnostics,
				string(runtimeType),
				model,
				&requestedEffort,
			); resolved != nil {
				if normalized, ok := toSystemModelReasoningEffort(*resolved); ok {
					effort = textValue(string(normalized))
				}
			} else {
				effort = textValue(string(*request.RuntimeReasoningEffort))
			}
		}
		params.ComputerID = textValue(computerID)
		params.LocalRuntimeType = textValue(string(runtimeType))
		if model != "" {
			params.RuntimeModel = textValue(model)
		}
		params.RuntimeReasoningEffort = effort
	}

	saved, err := s.queries.UpsertSystemModelRoute(ctx, params)
	if err != nil {
		return httpapi.SystemModelRouteItem{}, err
	}
	anotherMe, computersByID, _, err := s.loadOwnerSystemModelRouteContext(ctx, tenantID, human.ID)
	if err != nil {
		return httpapi.SystemModelRouteItem{}, err
	}
	row := store.ListOwnerSystemModelRoutesRow(saved)
	return projectSystemModelRouteItem(workloadKind, row, true, anotherMe, computersByID), nil
}

func (s *Service) loadOwnerSystemModelRouteContext(
	ctx context.Context,
	tenantID, humanActorID string,
) (
	*httpapi.SystemModelRouteAnotherMeSummary,
	map[string]store.RuntimeLocalComputer,
	map[httpapi.SystemWorkloadKind]store.ListOwnerSystemModelRoutesRow,
	error,
) {
	computers, err := s.queries.ListOwnedLocalComputers(ctx, store.ListOwnedLocalComputersParams{
		TenantID:     tenantID,
		OwnerActorID: humanActorID,
	})
	if err != nil {
		return nil, nil, nil, err
	}
	computersByID := make(map[string]store.RuntimeLocalComputer, len(computers))
	for _, computer := range computers {
		computersByID[computer.ComputerID] = computer
	}

	var anotherMe *httpapi.SystemModelRouteAnotherMeSummary
	reg, err := s.queries.GetAnotherMeRegistration(ctx, store.GetAnotherMeRegistrationParams{
		TenantID:                tenantID,
		RepresentedHumanActorID: humanActorID,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, nil, err
	}
	if err == nil && reg.ComputerID.Valid && reg.LocalRuntimeType.Valid {
		summary := httpapi.SystemModelRouteAnotherMeSummary{
			ComputerId:       reg.ComputerID.String,
			LocalRuntimeType: httpapi.LocalRuntimeType(reg.LocalRuntimeType.String),
		}
		if reg.ActorID != "" {
			actorID := reg.ActorID
			summary.AgentActorId = &actorID
		}
		if computer, ok := computersByID[reg.ComputerID.String]; ok && strings.TrimSpace(computer.DisplayName) != "" {
			name := strings.TrimSpace(computer.DisplayName)
			summary.ComputerName = &name
		}
		if model := strings.TrimSpace(reg.RuntimeModel); model != "" {
			summary.RuntimeModel = &model
		}
		if reg.RuntimeReasoningEffort.Valid {
			if effort, ok := toSystemModelReasoningEffort(reg.RuntimeReasoningEffort.String); ok {
				summary.RuntimeReasoningEffort = &effort
			}
		}
		anotherMe = &summary
	}

	rows, err := s.queries.ListOwnerSystemModelRoutes(ctx, store.ListOwnerSystemModelRoutesParams{
		TenantID:     tenantID,
		OwnerActorID: humanActorID,
	})
	if err != nil {
		return nil, nil, nil, err
	}
	savedByKind := make(map[httpapi.SystemWorkloadKind]store.ListOwnerSystemModelRoutesRow, len(rows))
	for _, row := range rows {
		savedByKind[httpapi.SystemWorkloadKind(row.WorkloadKind)] = row
	}
	return anotherMe, computersByID, savedByKind, nil
}

func projectSystemModelRouteItem(
	kind httpapi.SystemWorkloadKind,
	saved store.ListOwnerSystemModelRoutesRow,
	hasSaved bool,
	anotherMe *httpapi.SystemModelRouteAnotherMeSummary,
	computersByID map[string]store.RuntimeLocalComputer,
) httpapi.SystemModelRouteItem {
	item := httpapi.SystemModelRouteItem{
		WorkloadKind: kind,
		Mode:         httpapi.SystemModelRouteModeFollowAnotherMe,
	}
	if hasSaved {
		item.Mode = httpapi.SystemModelRouteMode(saved.Mode)
		if saved.UpdatedAt.Valid {
			ts := saved.UpdatedAt.Time.UTC()
			item.UpdatedAt = &ts
		}
	}

	if item.Mode == httpapi.SystemModelRouteModeCustom && saved.ComputerID != "" && saved.LocalRuntimeType != "" {
		configured := httpapi.SystemModelRouteOverride{
			ComputerId:       saved.ComputerID,
			LocalRuntimeType: httpapi.LocalRuntimeType(saved.LocalRuntimeType),
		}
		if model := strings.TrimSpace(saved.RuntimeModel); model != "" {
			configured.RuntimeModel = &model
		}
		if effort, ok := toSystemModelReasoningEffort(saved.RuntimeReasoningEffort); ok {
			configured.RuntimeReasoningEffort = &effort
		}
		item.Configured = &configured

		if computer, ok := computersByID[saved.ComputerID]; ok {
			effective := httpapi.SystemModelRouteEffective{
				ComputerId:             configured.ComputerId,
				LocalRuntimeType:       configured.LocalRuntimeType,
				RuntimeModel:           configured.RuntimeModel,
				RuntimeReasoningEffort: configured.RuntimeReasoningEffort,
				Source:                 httpapi.SystemModelRouteSourceCustom,
			}
			if name := strings.TrimSpace(computer.DisplayName); name != "" {
				effective.ComputerName = &name
			}
			item.Effective = &effective
			return item
		}

		if anotherMe != nil {
			reason := httpapi.ComputerRemoved
			item.Effective = effectiveFromAnotherMe(anotherMe, httpapi.SystemModelRouteSourceAnotherMeFallback, &reason)
		}
		return item
	}

	if anotherMe != nil {
		item.Effective = effectiveFromAnotherMe(anotherMe, httpapi.SystemModelRouteSourceAnotherMe, nil)
	}
	return item
}

func effectiveFromAnotherMe(
	anotherMe *httpapi.SystemModelRouteAnotherMeSummary,
	source httpapi.SystemModelRouteSource,
	fallbackReason *httpapi.SystemModelRouteFallbackReason,
) *httpapi.SystemModelRouteEffective {
	effective := &httpapi.SystemModelRouteEffective{
		ComputerId:             anotherMe.ComputerId,
		ComputerName:           anotherMe.ComputerName,
		LocalRuntimeType:       anotherMe.LocalRuntimeType,
		RuntimeModel:           anotherMe.RuntimeModel,
		RuntimeReasoningEffort: anotherMe.RuntimeReasoningEffort,
		Source:                 source,
		FallbackReason:         fallbackReason,
	}
	return effective
}

func toSystemModelReasoningEffort(raw string) (httpapi.SystemModelReasoningEffort, bool) {
	effort := httpapi.SystemModelReasoningEffort(strings.TrimSpace(raw))
	return effort, effort.Valid()
}

func hasControlRunes(value string) bool {
	for _, r := range value {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}
