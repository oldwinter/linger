package agentregistry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pgutil"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

// RuntimeConfigSnapshot projects an Agent's registration for Agent Service
// at the requested configuration revision, or the current one for 0. A
// serialization failure retries the whole snapshot.
func (s *Service) RuntimeConfigSnapshot(ctx context.Context, agentID string, requestedRevision int64, permissionReview bool) (teamhubinternal.AgentRuntimeConfigSnapshot, error) {
	if agentID == "" {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, agentruntimestate.ErrInvalid
	}
	for attempt := 0; ; attempt++ {
		response, err := s.runtimeConfigSnapshotOnce(ctx, agentID, requestedRevision, permissionReview)
		if err == nil || attempt == 2 || ctx.Err() != nil || !pgutil.IsSerializationFailure(err) {
			return response, err
		}
		// Retry the entire snapshot, including Context reconciliation and COMMIT,
		// after the failed transaction has rolled back and released its locks.
		timer := time.NewTimer(time.Duration(attempt+1) * 10 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return teamhubinternal.AgentRuntimeConfigSnapshot{}, ctx.Err()
		case <-timer.C:
		}
	}
}

func (s *Service) runtimeConfigSnapshotOnce(ctx context.Context, agentID string, requestedRevision int64, permissionReview bool) (teamhubinternal.AgentRuntimeConfigSnapshot, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	registration, err := queries.GetMaterializableAgentRuntimeRegistrationByManagementID(ctx, agentID)
	if errors.Is(err, pgx.ErrNoRows) {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, agentruntimestate.ErrNotFound
	}
	if err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	if !registration.AgentManagementID.Valid || registration.AgentManagementID.String != agentID {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, agentruntimestate.ErrConflict
	}
	if requestedRevision != 0 && requestedRevision != registration.ConfigurationRevision {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, agentruntimestate.ErrConflict
	}
	if err := agentruntimestate.EnsurePerRoomMetaContexts(ctx, queries, registration.ActorID); err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	mcpRows, err := queries.ListEffectiveAgentMCPServers(ctx, registration.ActorID)
	if err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	response, err := ProjectAgentRuntimeConfigSnapshotWithMCPServers(registration, mcpRows)
	if err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	response.PermissionReview = permissionReview
	if err := tx.Commit(ctx); err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	return response, nil
}

// ProjectAgentRuntimeConfigSnapshot projects an Agent registration for Agent
// Service. Skills resolve per Context generation through effective-resources,
// so the configuration carries no resources of its own.
func ProjectAgentRuntimeConfigSnapshot(
	registration store.GetMaterializableAgentRuntimeRegistrationByManagementIDRow,
) (teamhubinternal.AgentRuntimeConfigSnapshot, error) {
	return ProjectAgentRuntimeConfigSnapshotWithMCPServers(registration, nil)
}

// ProjectAgentRuntimeConfigSnapshotWithMCPServers projects an Agent
// registration together with its effective external MCP server metadata
// (never plaintext secrets).
func ProjectAgentRuntimeConfigSnapshotWithMCPServers(
	registration store.GetMaterializableAgentRuntimeRegistrationByManagementIDRow,
	mcpRows []store.AgentMcpServer,
) (teamhubinternal.AgentRuntimeConfigSnapshot, error) {
	response := teamhubinternal.AgentRuntimeConfigSnapshot{
		AgentId: registration.AgentManagementID.String, ActorId: registration.ActorID,
		TenantId: registration.TenantID, ConfigurationRevision: strconv.FormatInt(registration.ConfigurationRevision, 10),
		RuntimeConfigurationRevision: strconv.FormatInt(registration.RuntimeConfigurationRevision, 10),
	}
	response.Agent.Name = registration.DisplayName
	response.Agent.Instructions = registration.Instructions
	var effort *teamhubinternal.AgentReasoningEffort
	if registration.RuntimeReasoningEffort.Valid {
		value := registration.RuntimeReasoningEffort.String
		if !isValidReasoningEffortToken(value) {
			return teamhubinternal.AgentRuntimeConfigSnapshot{}, agentruntimestate.ErrConflict
		}
		effort = &value
	}

	if !registration.ComputerID.Valid || !registration.LocalRuntimeType.Valid || !registration.WorkspaceGrantID.Valid {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, agentruntimestate.ErrDependency
	}
	runtime := &response.Runtime
	runtime.Type, runtime.Model, runtime.ReasoningEffort = "local", registration.RuntimeModel, effort
	runtime.Placement.TenantId = registration.TenantID
	runtime.Placement.OwnerActorId = EffectiveRegistrationOwner(
		registration.UserArtifactOwnerActorID,
		registration.RepresentedHumanActorID,
		registration.CreatedByActorID,
	)
	runtime.Placement.ComputerId = registration.ComputerID.String
	runtime.Placement.RuntimeType = teamhubinternal.LocalRuntimeType(registration.LocalRuntimeType.String)
	runtime.Placement.WorkspaceGrantId = registration.WorkspaceGrantID.String
	runtime.Placement.AssignmentRevision = strconv.FormatInt(registration.AssignmentRevision, 10)
	if !runtime.Placement.RuntimeType.Valid() {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, agentruntimestate.ErrConflict
	}

	response.Resources.Skills = make([]struct {
		Config          map[string]interface{} `json:"config"`
		ManifestVersion string                 `json:"manifest_version"`
		Name            string                 `json:"name"`
		PackageName     string                 `json:"package_name"`
		PackageSha256   string                 `json:"package_sha256"`
		SkillId         teamhubinternal.Id     `json:"skill_id"`
	}, 0)
	response.Resources.McpServers = make([]struct {
		AllowedTools    []string                                                        `json:"allowed_tools"`
		Args            *[]string                                                       `json:"args,omitempty"`
		Command         *string                                                         `json:"command,omitempty"`
		HasCredentials  *bool                                                           `json:"has_credentials,omitempty"`
		ManifestVersion string                                                          `json:"manifest_version"`
		McpId           teamhubinternal.Id                                              `json:"mcp_id"`
		Name            string                                                          `json:"name"`
		Transport       teamhubinternal.AgentRuntimeResourceSnapshotMcpServersTransport `json:"transport"`
		Url             string                                                          `json:"url"`
	}, 0, len(mcpRows))

	seenNames := make(map[string]bool, len(mcpRows))
	for _, row := range mcpRows {
		lowerName := strings.ToLower(row.Name)
		if seenNames[lowerName] {
			continue
		}
		seenNames[lowerName] = true
		var allowedTools []string
		if len(row.AllowedToolsJson) > 0 {
			_ = json.Unmarshal(row.AllowedToolsJson, &allowedTools)
		}
		if allowedTools == nil {
			allowedTools = []string{}
		}
		var args []string
		if len(row.ArgsJson) > 0 {
			_ = json.Unmarshal(row.ArgsJson, &args)
		}
		var argsPtr *[]string
		if len(args) > 0 {
			argsPtr = &args
		}
		var cmdPtr *string
		if row.Command.Valid && row.Command.String != "" {
			c := row.Command.String
			cmdPtr = &c
		}
		hasCreds := len(row.HeadersCiphertext) > 0 || len(row.EnvCiphertext) > 0
		entry := struct {
			AllowedTools    []string                                                        `json:"allowed_tools"`
			Args            *[]string                                                       `json:"args,omitempty"`
			Command         *string                                                         `json:"command,omitempty"`
			HasCredentials  *bool                                                           `json:"has_credentials,omitempty"`
			ManifestVersion string                                                          `json:"manifest_version"`
			McpId           teamhubinternal.Id                                              `json:"mcp_id"`
			Name            string                                                          `json:"name"`
			Transport       teamhubinternal.AgentRuntimeResourceSnapshotMcpServersTransport `json:"transport"`
			Url             string                                                          `json:"url"`
		}{
			AllowedTools:    allowedTools,
			Args:            argsPtr,
			Command:         cmdPtr,
			HasCredentials:  &hasCreds,
			ManifestVersion: "1.0.0",
			McpId:           row.McpServerID,
			Name:            row.Name,
			Transport:       teamhubinternal.AgentRuntimeResourceSnapshotMcpServersTransport(row.Transport),
			Url:             row.Url.String,
		}
		response.Resources.McpServers = append(response.Resources.McpServers, entry)
	}

	encoded, err := json.Marshal(response)
	if err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	var hashInput map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &hashInput); err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	delete(hashInput, "content_hash")
	delete(hashInput, "permission_review")
	canonical, err := json.Marshal(hashInput)
	if err != nil {
		return teamhubinternal.AgentRuntimeConfigSnapshot{}, err
	}
	digest := sha256.Sum256(canonical)
	response.ContentHash = hex.EncodeToString(digest[:])
	return response, nil
}

// AnotherMePlacements lists where each Human's Another Me runs, so Agent
// Service can run a Human's background model calls on that Computer, along with
// any active per-workload routing overrides configured by the Human.
func (s *Service) AnotherMePlacements(ctx context.Context, filter store.ListAnotherMePlacementsParams) (teamhubinternal.AnotherMePlacementList, error) {
	rows, err := s.queries.ListAnotherMePlacements(ctx, filter)
	if err != nil {
		return teamhubinternal.AnotherMePlacementList{}, err
	}
	overrideRows, err := s.queries.ListActiveSystemModelRouteOverrides(ctx, store.ListActiveSystemModelRouteOverridesParams(filter))
	if err != nil {
		return teamhubinternal.AnotherMePlacementList{}, err
	}
	overridesByOwner := make(map[string]map[string]teamhubinternal.SystemModelRouteOverride)
	for _, row := range overrideRows {
		ownerKey := anotherMeOwnerKey(row.TenantID, row.OwnerActorID)
		byKind := overridesByOwner[ownerKey]
		if byKind == nil {
			byKind = make(map[string]teamhubinternal.SystemModelRouteOverride)
			overridesByOwner[ownerKey] = byKind
		}
		override := teamhubinternal.SystemModelRouteOverride{
			ComputerId:       row.ComputerID,
			LocalRuntimeType: teamhubinternal.LocalRuntimeType(row.LocalRuntimeType),
		}
		if model := strings.TrimSpace(row.RuntimeModel); model != "" {
			override.RuntimeModel = &model
		}
		if effort := teamhubinternal.SystemModelReasoningEffort(strings.TrimSpace(row.RuntimeReasoningEffort)); effort.Valid() {
			override.RuntimeReasoningEffort = &effort
		}
		if row.RuntimeTemperature.Valid &&
			!math.IsNaN(row.RuntimeTemperature.Float64) &&
			!math.IsInf(row.RuntimeTemperature.Float64, 0) &&
			row.RuntimeTemperature.Float64 >= 0 &&
			row.RuntimeTemperature.Float64 <= 2 {
			temp := math.Round(row.RuntimeTemperature.Float64*100) / 100
			override.RuntimeTemperature = &temp
		}
		byKind[row.WorkloadKind] = override
	}

	response := teamhubinternal.AnotherMePlacementList{Items: make([]teamhubinternal.AnotherMePlacement, 0, len(rows))}
	for _, row := range rows {
		var runtimeModel *string
		if model := strings.TrimSpace(row.RuntimeModel); model != "" {
			runtimeModel = &model
		}
		var workloadOverrides *map[string]teamhubinternal.SystemModelRouteOverride
		if byKind := overridesByOwner[anotherMeOwnerKey(row.TenantID, row.OwnerActorID)]; len(byKind) > 0 {
			copyMap := byKind
			workloadOverrides = &copyMap
		}
		response.Items = append(response.Items, teamhubinternal.AnotherMePlacement{
			TenantId: row.TenantID, OwnerActorId: row.OwnerActorID, AgentId: row.AgentID,
			AgentActorId: row.AgentActorID, ComputerId: row.ComputerID,
			LocalRuntimeType:  teamhubinternal.LocalRuntimeType(row.LocalRuntimeType),
			RuntimeModel:      runtimeModel,
			Status:            teamhubinternal.AnotherMePlacementStatus(row.Status),
			WorkloadOverrides: workloadOverrides,
		})
	}
	return response, nil
}
