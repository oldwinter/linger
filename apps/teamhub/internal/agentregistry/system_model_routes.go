package agentregistry

import (
	"context"
	"errors"
	"math"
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
	httpapi.AgentMemory,
	httpapi.ProfileInsight,
	httpapi.Voice,
	httpapi.Approval,
	httpapi.LookAround,
	httpapi.Triage,
	httpapi.RoutineDefault,
}

// TokenSavingBackgroundWorkloads is the canonical set of non-interactive
// background workloads routed onto a lower-cost or local Runtime target by
// the opt-in token_saving preset.
var TokenSavingBackgroundWorkloads = []httpapi.SystemWorkloadKind{
	httpapi.AgentMemory,
	httpapi.Memory,
	httpapi.Wiki,
	httpapi.WikiLint,
	httpapi.ProfileInsight,
	httpapi.Approval,
	httpapi.LookAround,
	httpapi.Triage,
	httpapi.RoutineDefault,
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

func isSystemModelInvokeRuntime(runtimeType httpapi.LocalRuntimeType) bool {
	switch runtimeType {
	case httpapi.LocalRuntimeTypeClaude,
		httpapi.LocalRuntimeTypeCodex,
		httpapi.LocalRuntimeTypeAntigravity,
		httpapi.LocalRuntimeTypePi:
		return true
	default:
		return false
	}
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
		if computerID == "" || !runtimeType.Valid() || !isSystemModelInvokeRuntime(runtimeType) {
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
		temp, err := normalizeSystemModelTemperature(request.RuntimeTemperature)
		if err != nil {
			return httpapi.SystemModelRouteItem{}, err
		}
		params.RuntimeTemperature = temp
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

// ApplySystemModelRoutePreset atomically applies a bulk routing preset across
// background workloads for the signed-in Human. When preset is token_saving
// without an explicit target, it auto-selects a ready local Pi runtime if one
// is online and otherwise preserves follow_another_me as a backward-compatible
// no-op.
func (s *Service) ApplySystemModelRoutePreset(
	ctx context.Context,
	accountID, tenantID string,
	request httpapi.ApplySystemModelRoutePresetRequest,
) (httpapi.ApplySystemModelRoutePresetResponse, error) {
	if !request.Preset.Valid() {
		return httpapi.ApplySystemModelRoutePresetResponse{}, ErrInvalidSystemModelRoute
	}
	human, err := s.queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID:  tenantID,
		AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.ApplySystemModelRoutePresetResponse{}, err
	}

	workloads, err := resolvePresetWorkloads(request.Preset, request.Workloads)
	if err != nil {
		return httpapi.ApplySystemModelRoutePresetResponse{}, err
	}
	resetWorkloads, err := resolveResetWorkloads(request.ResetWorkloads, workloads)
	if err != nil {
		return httpapi.ApplySystemModelRoutePresetResponse{}, err
	}

	var (
		mode                = string(httpapi.SystemModelRouteModeFollowAnotherMe)
		targetComputerID    pgtype.Text
		targetRuntime       pgtype.Text
		targetModel         pgtype.Text
		targetEffort        pgtype.Text
		targetTemperature   pgtype.Float8
		perWorkloadEfforts  map[httpapi.SystemWorkloadKind]pgtype.Text
		resolvedComputerRaw []byte
	)

	if request.Preset == httpapi.TokenSaving {
		hasComputer := request.ComputerId != nil && strings.TrimSpace(*request.ComputerId) != ""
		hasRuntime := request.LocalRuntimeType != nil && strings.TrimSpace(string(*request.LocalRuntimeType)) != ""
		if hasComputer != hasRuntime {
			return httpapi.ApplySystemModelRoutePresetResponse{}, ErrInvalidSystemModelRoute
		}
		if hasComputer {
			computerID := strings.TrimSpace(*request.ComputerId)
			runtimeType := *request.LocalRuntimeType
			if !runtimeType.Valid() || !isSystemModelInvokeRuntime(runtimeType) {
				return httpapi.ApplySystemModelRoutePresetResponse{}, ErrInvalidSystemModelRoute
			}
			computer, err := s.queries.GetAgentRuntimeLocalComputer(ctx, computerID)
			if errors.Is(err, pgx.ErrNoRows) {
				return httpapi.ApplySystemModelRoutePresetResponse{}, ErrSystemModelRouteComputerNotFound
			}
			if err != nil {
				return httpapi.ApplySystemModelRoutePresetResponse{}, err
			}
			if computer.OwnerTenantID != tenantID || computer.OwnerActorID != human.ID ||
				computer.Status == "removed" || computer.RemovedAt.Valid {
				return httpapi.ApplySystemModelRoutePresetResponse{}, ErrSystemModelRouteComputerNotFound
			}
			resolvedComputerRaw = computer.RuntimeDiagnostics
			var model string
			if request.RuntimeModel != nil {
				model = strings.TrimSpace(*request.RuntimeModel)
				if utf8.RuneCountInString(model) > maxSystemModelNameRunes || hasControlRunes(model) {
					return httpapi.ApplySystemModelRoutePresetResponse{}, ErrInvalidSystemModelRoute
				}
			}
			var effort pgtype.Text
			if request.RuntimeReasoningEffort != nil {
				resolvedEffort, effortErr := normalizeSystemModelEffort(
					computer.RuntimeDiagnostics,
					string(runtimeType),
					model,
					*request.RuntimeReasoningEffort,
				)
				if effortErr != nil {
					return httpapi.ApplySystemModelRoutePresetResponse{}, effortErr
				}
				effort = resolvedEffort
			}
			temp, tempErr := normalizeSystemModelTemperature(request.RuntimeTemperature)
			if tempErr != nil {
				return httpapi.ApplySystemModelRoutePresetResponse{}, tempErr
			}
			var effortErr error
			perWorkloadEfforts, effortErr = resolvePresetWorkloadEfforts(
				resolvedComputerRaw,
				string(runtimeType),
				model,
				request.WorkloadEfforts,
			)
			if effortErr != nil {
				return httpapi.ApplySystemModelRoutePresetResponse{}, effortErr
			}
			mode = string(httpapi.SystemModelRouteModeCustom)
			targetComputerID = textValue(computerID)
			targetRuntime = textValue(string(runtimeType))
			if model != "" {
				targetModel = textValue(model)
			}
			targetEffort = effort
			targetTemperature = temp
		} else {
			computers, err := s.queries.ListOwnedLocalComputers(ctx, store.ListOwnedLocalComputersParams{
				TenantID:     tenantID,
				OwnerActorID: human.ID,
			})
			if err != nil {
				return httpapi.ApplySystemModelRoutePresetResponse{}, err
			}
			autoComputer, autoRuntime, autoModel, ok := pickDefaultTokenSavingComputer(computers)
			if !ok {
				routes, err := s.ListSystemModelRoutes(ctx, accountID, tenantID)
				if err != nil {
					return httpapi.ApplySystemModelRoutePresetResponse{}, err
				}
				return httpapi.ApplySystemModelRoutePresetResponse{
					Preset:           request.Preset,
					UpdatedWorkloads: []httpapi.SystemWorkloadKind{},
					Routes:           routes,
				}, nil
			}
			var effort pgtype.Text
			if request.RuntimeReasoningEffort != nil {
				resolvedEffort, effortErr := normalizeSystemModelEffort(
					autoComputer.RuntimeDiagnostics,
					string(autoRuntime),
					autoModel,
					*request.RuntimeReasoningEffort,
				)
				if effortErr != nil {
					return httpapi.ApplySystemModelRoutePresetResponse{}, effortErr
				}
				effort = resolvedEffort
			}
			temp, tempErr := normalizeSystemModelTemperature(request.RuntimeTemperature)
			if tempErr != nil {
				return httpapi.ApplySystemModelRoutePresetResponse{}, tempErr
			}
			autoPerWorkloadEfforts, effortErr := resolvePresetWorkloadEfforts(
				autoComputer.RuntimeDiagnostics,
				string(autoRuntime),
				autoModel,
				request.WorkloadEfforts,
			)
			if effortErr != nil {
				return httpapi.ApplySystemModelRoutePresetResponse{}, effortErr
			}
			perWorkloadEfforts = autoPerWorkloadEfforts
			mode = string(httpapi.SystemModelRouteModeCustom)
			targetComputerID = textValue(autoComputer.ComputerID)
			targetRuntime = textValue(string(autoRuntime))
			if autoModel != "" {
				targetModel = textValue(autoModel)
			}
			targetEffort = effort
			targetTemperature = temp
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.ApplySystemModelRoutePresetResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	txQueries := s.queries.WithTx(tx)

	for _, kind := range workloads {
		effortForKind := targetEffort
		if specific, ok := perWorkloadEfforts[kind]; ok {
			effortForKind = specific
		}
		if _, err := txQueries.UpsertSystemModelRoute(ctx, store.UpsertSystemModelRouteParams{
			TenantID:               tenantID,
			OwnerActorID:           human.ID,
			WorkloadKind:           string(kind),
			Mode:                   mode,
			ComputerID:             targetComputerID,
			LocalRuntimeType:       targetRuntime,
			RuntimeModel:           targetModel,
			RuntimeReasoningEffort: effortForKind,
			RuntimeTemperature:     targetTemperature,
		}); err != nil {
			return httpapi.ApplySystemModelRoutePresetResponse{}, err
		}
	}
	for _, kind := range resetWorkloads {
		if _, err := txQueries.UpsertSystemModelRoute(ctx, store.UpsertSystemModelRouteParams{
			TenantID:     tenantID,
			OwnerActorID: human.ID,
			WorkloadKind: string(kind),
			Mode:         string(httpapi.SystemModelRouteModeFollowAnotherMe),
		}); err != nil {
			return httpapi.ApplySystemModelRoutePresetResponse{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.ApplySystemModelRoutePresetResponse{}, err
	}

	routes, err := s.ListSystemModelRoutes(ctx, accountID, tenantID)
	if err != nil {
		return httpapi.ApplySystemModelRoutePresetResponse{}, err
	}
	return httpapi.ApplySystemModelRoutePresetResponse{
		Preset:           request.Preset,
		UpdatedWorkloads: workloads,
		Routes:           routes,
	}, nil
}

func resolvePresetWorkloads(
	preset httpapi.SystemModelRoutePresetKind,
	requested *[]httpapi.SystemWorkloadKind,
) ([]httpapi.SystemWorkloadKind, error) {
	if requested == nil || len(*requested) == 0 {
		if preset == httpapi.FollowAnotherMe {
			out := make([]httpapi.SystemWorkloadKind, len(allSystemWorkloadKinds))
			copy(out, allSystemWorkloadKinds)
			return out, nil
		}
		out := make([]httpapi.SystemWorkloadKind, len(TokenSavingBackgroundWorkloads))
		copy(out, TokenSavingBackgroundWorkloads)
		return out, nil
	}
	seen := make(map[httpapi.SystemWorkloadKind]struct{}, len(*requested))
	out := make([]httpapi.SystemWorkloadKind, 0, len(*requested))
	for _, kind := range *requested {
		if !kind.Valid() {
			return nil, ErrInvalidSystemModelRoute
		}
		if _, exists := seen[kind]; exists {
			continue
		}
		seen[kind] = struct{}{}
		out = append(out, kind)
	}
	return out, nil
}

func pickDefaultTokenSavingTarget(
	computers []store.RuntimeLocalComputer,
) (string, httpapi.LocalRuntimeType, string, bool) {
	computer, runtimeType, model, ok := pickDefaultTokenSavingComputer(computers)
	if !ok {
		return "", "", "", false
	}
	return computer.ComputerID, runtimeType, model, true
}

func pickDefaultTokenSavingComputer(
	computers []store.RuntimeLocalComputer,
) (store.RuntimeLocalComputer, httpapi.LocalRuntimeType, string, bool) {
	for _, computer := range computers {
		if computer.Status != "online" || computer.RemovedAt.Valid {
			continue
		}
		runtimes, err := projectStoredRuntimes(computer.RuntimeDiagnostics)
		if err != nil {
			continue
		}
		for _, runtime := range runtimes {
			if runtime.Type != httpapi.LocalRuntimeTypePi || runtime.Status != httpapi.LocalRuntimeDiagnosticStatusReady {
				continue
			}
			for _, model := range runtime.Models {
				if model.IsDefault != nil && *model.IsDefault && strings.TrimSpace(model.Id) != "" {
					return computer, httpapi.LocalRuntimeTypePi, strings.TrimSpace(model.Id), true
				}
			}
			if len(runtime.Models) > 0 && strings.TrimSpace(runtime.Models[0].Id) != "" {
				return computer, httpapi.LocalRuntimeTypePi, strings.TrimSpace(runtime.Models[0].Id), true
			}
			return computer, httpapi.LocalRuntimeTypePi, "", true
		}
	}
	return store.RuntimeLocalComputer{}, "", "", false
}

func resolvePresetWorkloadEfforts(
	diagnostics []byte,
	runtimeType, model string,
	requested *map[string]httpapi.SystemModelReasoningEffort,
) (map[httpapi.SystemWorkloadKind]pgtype.Text, error) {
	if requested == nil || len(*requested) == 0 {
		return nil, nil
	}
	out := make(map[httpapi.SystemWorkloadKind]pgtype.Text, len(*requested))
	for rawKind, requestedEffort := range *requested {
		kind := httpapi.SystemWorkloadKind(rawKind)
		if !kind.Valid() {
			return nil, ErrInvalidSystemModelRoute
		}
		resolvedEffort, err := normalizeSystemModelEffort(
			diagnostics,
			runtimeType,
			model,
			requestedEffort,
		)
		if err != nil {
			return nil, err
		}
		out[kind] = resolvedEffort
	}
	return out, nil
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
		if saved.RuntimeTemperature.Valid &&
			!math.IsNaN(saved.RuntimeTemperature.Float64) &&
			!math.IsInf(saved.RuntimeTemperature.Float64, 0) &&
			saved.RuntimeTemperature.Float64 >= 0 &&
			saved.RuntimeTemperature.Float64 <= 2 {
			temp := math.Round(saved.RuntimeTemperature.Float64*100) / 100
			configured.RuntimeTemperature = &temp
		}
		item.Configured = &configured

		if computer, ok := computersByID[saved.ComputerID]; ok {
			effective := httpapi.SystemModelRouteEffective{
				ComputerId:             configured.ComputerId,
				LocalRuntimeType:       configured.LocalRuntimeType,
				RuntimeModel:           configured.RuntimeModel,
				RuntimeReasoningEffort: configured.RuntimeReasoningEffort,
				RuntimeTemperature:     configured.RuntimeTemperature,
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

func normalizeSystemModelEffort(
	diagnostics []byte,
	runtimeType, model string,
	requested httpapi.SystemModelReasoningEffort,
) (pgtype.Text, error) {
	if !requested.Valid() {
		return pgtype.Text{}, ErrInvalidSystemModelRoute
	}
	requestedEffort := httpapi.AgentReasoningEffort(requested)
	if resolved := resolveRegistrationReasoningEffort(
		diagnostics,
		runtimeType,
		model,
		&requestedEffort,
	); resolved != nil {
		if normalized, ok := toSystemModelReasoningEffort(*resolved); ok {
			return textValue(string(normalized)), nil
		}
	}
	return textValue(string(requested)), nil
}

func normalizeSystemModelTemperature(value *float64) (pgtype.Float8, error) {
	if value == nil {
		return pgtype.Float8{}, nil
	}
	v := *value
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || v > 2 {
		return pgtype.Float8{}, ErrInvalidSystemModelRoute
	}
	rounded := math.Round(v*100) / 100
	return pgtype.Float8{Float64: rounded, Valid: true}, nil
}

func resolveResetWorkloads(
	requested *[]httpapi.SystemWorkloadKind,
	routed []httpapi.SystemWorkloadKind,
) ([]httpapi.SystemWorkloadKind, error) {
	if requested == nil || len(*requested) == 0 {
		return nil, nil
	}
	routedSet := make(map[httpapi.SystemWorkloadKind]struct{}, len(routed))
	for _, kind := range routed {
		routedSet[kind] = struct{}{}
	}
	seen := make(map[httpapi.SystemWorkloadKind]struct{}, len(*requested))
	out := make([]httpapi.SystemWorkloadKind, 0, len(*requested))
	for _, kind := range *requested {
		if !kind.Valid() {
			return nil, ErrInvalidSystemModelRoute
		}
		if _, inRouted := routedSet[kind]; inRouted {
			continue
		}
		if _, dup := seen[kind]; dup {
			continue
		}
		seen[kind] = struct{}{}
		out = append(out, kind)
	}
	return out, nil
}

func hasControlRunes(value string) bool {
	for _, r := range value {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}
