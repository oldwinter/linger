package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/state"
)

// --- Agents & Compute DTOs ---

// OpsAgentsErrorsDTO reports per-endpoint partial errors during ops.agents.list.
type OpsAgentsErrorsDTO struct {
	Agents       string `json:"agents,omitempty"`
	Availability string `json:"availability,omitempty"`
	Skills       string `json:"skills,omitempty"`
}

// OpsAgentsListDTO is returned by ops.agents.list.
type OpsAgentsListDTO struct {
	Agents            []api.TenantAgent                              `json:"agents"`
	AgentAvailability map[string]api.TenantAgentAvailabilitySnapshot `json:"agent_availability"`
	SkillManifests    []api.SkillManifest                            `json:"skill_manifests"`
	ActorAvatars      map[string]ResolvedAvatar                      `json:"actor_avatars"`
	Errors            OpsAgentsErrorsDTO                             `json:"errors,omitempty"`
	Offline           bool                                           `json:"offline,omitempty"`
	Demo              bool                                           `json:"demo,omitempty"`
}

// OpsAgentMutationDTO is returned by ops.agents.create and ops.agents.update.
type OpsAgentMutationDTO struct {
	Agent        api.TenantAgent           `json:"agent"`
	ActorAvatars map[string]ResolvedAvatar `json:"actor_avatars"`
	Demo         bool                      `json:"demo,omitempty"`
}

// OpsAgentDeleteDTO is returned by ops.agents.delete.
type OpsAgentDeleteDTO struct {
	Deleted bool   `json:"deleted"`
	AgentID string `json:"agent_id"`
	Demo    bool   `json:"demo,omitempty"`
}

// OpsAgentSkillBindingsDTO is returned by ops.agents.skills.list.
type OpsAgentSkillBindingsDTO struct {
	AgentID  string                  `json:"agent_id"`
	Bindings []api.AgentSkillBinding `json:"bindings"`
	Demo     bool                    `json:"demo,omitempty"`
}

// OpsAgentSkillSetDTO is returned by ops.agents.skills.set.
type OpsAgentSkillSetDTO struct {
	AgentID  string                  `json:"agent_id"`
	SkillID  string                  `json:"skill_id"`
	Enabled  bool                    `json:"enabled"`
	Bindings []api.AgentSkillBinding `json:"bindings"`
	Agent    *api.TenantAgent        `json:"agent,omitempty"`
	Demo     bool                    `json:"demo,omitempty"`
}

// OpsComputeErrorsDTO reports per-endpoint partial errors during ops.compute.refresh.
type OpsComputeErrorsDTO struct {
	Computers       string `json:"computers,omitempty"`
	LocalModels     string `json:"local_models,omitempty"`
	ModelSource     string `json:"model_source,omitempty"`
	CompanionStatus string `json:"companion_status,omitempty"`
	CompanionHealth string `json:"companion_health,omitempty"`
}

// OpsComputeSnapshotDTO is returned by ops.compute.refresh.
type OpsComputeSnapshotDTO struct {
	Computers          []api.LocalComputer      `json:"computers"`
	SelectedComputerID string                   `json:"selected_computer_id,omitempty"`
	LocalModels        *api.LocalModelsView     `json:"local_models,omitempty"`
	ModelSource        *api.ModelSourceView     `json:"model_source,omitempty"`
	SystemTelemetry    *api.SystemTelemetryView `json:"system_telemetry,omitempty"`
	UsageSummary       *api.TenantUsageSummary  `json:"usage_summary,omitempty"`
	CompanionStatus    *api.CompanionStatus     `json:"companion_status,omitempty"`
	CompanionHealth    *api.CompanionHealth     `json:"companion_health,omitempty"`
	RTTMs              int                      `json:"rtt_ms"`
	Errors             OpsComputeErrorsDTO      `json:"errors,omitempty"`
	Offline            bool                     `json:"offline,omitempty"`
	Demo               bool                     `json:"demo,omitempty"`
}

// OpsPermissionsDTO is returned by ops.computer.permissions.{get,act}.
type OpsPermissionsDTO struct {
	ComputerID string                       `json:"computer_id"`
	Status     api.ComputerPermissionStatus `json:"status"`
	Demo       bool                         `json:"demo,omitempty"`
}

// OpsAppGrantsDTO is returned by ops.computer.grants.{list,revoke}.
type OpsAppGrantsDTO struct {
	ComputerID     string                      `json:"computer_id"`
	Grants         []api.LocalComputerAppGrant `json:"grants"`
	RevokedGrantID string                      `json:"revoked_grant_id,omitempty"`
	Demo           bool                        `json:"demo,omitempty"`
}

// OpsBrowserDTO is returned by ops.computer.browser.{get,startPairing,cancelPairing,connect,disconnect}.
type OpsBrowserDTO struct {
	ComputerID   string                      `json:"computer_id"`
	Status       api.BrowserConnectionStatus `json:"status"`
	Disconnected bool                        `json:"disconnected,omitempty"`
	Demo         bool                        `json:"demo,omitempty"`
}

// OpsSkillScanDTO is returned by ops.computer.skills.scan.
type OpsSkillScanDTO struct {
	ComputerID string          `json:"computer_id"`
	Scanned    int             `json:"scanned"`
	Raw        json.RawMessage `json:"raw,omitempty"`
	Demo       bool            `json:"demo,omitempty"`
}

// OpsComputerRemoveDTO is returned by ops.computer.remove.
type OpsComputerRemoveDTO struct {
	Removed    bool   `json:"removed"`
	ComputerID string `json:"computer_id"`
	Demo       bool   `json:"demo,omitempty"`
}

// OpsLocalModelConflictDTO carries structured admission conflict details (LOCAL_MODEL_NO_ROOM)
// so Compose can offer Make Room & Load or Force Load confirmations without prose parsing.
type OpsLocalModelConflictDTO struct {
	Code             string   `json:"code"`
	Message          string   `json:"message,omitempty"`
	Pool             string   `json:"pool,omitempty"`
	NeedBytes        int64    `json:"need_bytes,omitempty"`
	FreeBytes        int64    `json:"free_bytes,omitempty"`
	ShortfallBytes   int64    `json:"shortfall_bytes,omitempty"`
	CanForce         bool     `json:"can_force"`
	LoadedModelIDs   []string `json:"loaded_model_ids"`
	LoadedModelNames []string `json:"loaded_model_names"`
}

// OpsLocalModelActionResultDTO is returned by ops.models.act.
type OpsLocalModelActionResultDTO struct {
	Accepted    bool                      `json:"accepted"`
	ComputerID  string                    `json:"computer_id"`
	ModelID     string                    `json:"model_id"`
	Action      string                    `json:"action"`
	LocalModels *api.LocalModelsView      `json:"local_models,omitempty"`
	Conflict    *OpsLocalModelConflictDTO `json:"conflict,omitempty"`
	Demo        bool                      `json:"demo,omitempty"`
}

// OpsLocalModelsRecheckDTO is returned by ops.models.recheck.
type OpsLocalModelsRecheckDTO struct {
	ComputerID  string               `json:"computer_id"`
	LocalModels *api.LocalModelsView `json:"local_models,omitempty"`
	Demo        bool                 `json:"demo,omitempty"`
}

// OpsModelSourceDTO is returned by ops.modelSource.switch.
type OpsModelSourceDTO struct {
	ComputerID  string              `json:"computer_id"`
	ModelSource api.ModelSourceView `json:"model_source"`
	Demo        bool                `json:"demo,omitempty"`
}

// OpsByokTestDTO is returned by ops.modelSource.test.
type OpsByokTestDTO struct {
	ComputerID string             `json:"computer_id"`
	Result     api.ByokTestResult `json:"result"`
	Demo       bool               `json:"demo,omitempty"`
}

// OpsByokModelsDTO is returned by ops.modelSource.byokModels.
type OpsByokModelsDTO struct {
	ComputerID      string          `json:"computer_id"`
	Models          []api.ByokModel `json:"models"`
	URL             string          `json:"url,omitempty"`
	DetectedBackend *string         `json:"detected_backend,omitempty"`
	Demo            bool            `json:"demo,omitempty"`
}

// --- Dispatch Router ---

func (r *Runtime) dispatchOpsAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "ops.agents.list":
		data, code, err := r.handleOpsAgentsList(ctx)
		return data, code, true, err
	case "ops.agents.create":
		data, code, err := r.handleOpsAgentsCreate(ctx, payload)
		return data, code, true, err
	case "ops.agents.update":
		data, code, err := r.handleOpsAgentsUpdate(ctx, payload)
		return data, code, true, err
	case "ops.agents.updateAvatar":
		data, code, err := r.handleOpsAgentsUpdateAvatar(ctx, payload)
		return data, code, true, err
	case "ops.agents.delete":
		data, code, err := r.handleOpsAgentsDelete(ctx, payload)
		return data, code, true, err
	case "ops.agents.skills.list":
		data, code, err := r.handleOpsAgentsSkillsList(ctx, payload)
		return data, code, true, err
	case "ops.agents.skills.set":
		data, code, err := r.handleOpsAgentsSkillsSet(ctx, payload)
		return data, code, true, err
	case "ops.compute.refresh":
		data, code, err := r.handleOpsComputeRefresh(ctx, payload)
		return data, code, true, err
	case "ops.computer.permissions.get":
		data, code, err := r.handleOpsComputerPermissionsGet(ctx, payload)
		return data, code, true, err
	case "ops.computer.permissions.act":
		data, code, err := r.handleOpsComputerPermissionsAct(ctx, payload)
		return data, code, true, err
	case "ops.computer.grants.list":
		data, code, err := r.handleOpsComputerGrantsList(ctx, payload)
		return data, code, true, err
	case "ops.computer.grants.revoke":
		data, code, err := r.handleOpsComputerGrantsRevoke(ctx, payload)
		return data, code, true, err
	case "ops.computer.browser.get":
		data, code, err := r.handleOpsComputerBrowserGet(ctx, payload)
		return data, code, true, err
	case "ops.computer.browser.startPairing":
		data, code, err := r.handleOpsComputerBrowserStartPairing(ctx, payload)
		return data, code, true, err
	case "ops.computer.browser.cancelPairing":
		data, code, err := r.handleOpsComputerBrowserCancelPairing(ctx, payload)
		return data, code, true, err
	case "ops.computer.browser.connect":
		data, code, err := r.handleOpsComputerBrowserConnect(ctx, payload)
		return data, code, true, err
	case "ops.computer.browser.disconnect":
		data, code, err := r.handleOpsComputerBrowserDisconnect(ctx, payload)
		return data, code, true, err
	case "ops.computer.skills.scan":
		data, code, err := r.handleOpsComputerSkillsScan(ctx, payload)
		return data, code, true, err
	case "ops.computer.remove":
		data, code, err := r.handleOpsComputerRemove(ctx, payload)
		return data, code, true, err
	case "ops.models.act":
		data, code, err := r.handleOpsModelsAct(ctx, payload)
		return data, code, true, err
	case "ops.models.recheck":
		data, code, err := r.handleOpsModelsRecheck(ctx, payload)
		return data, code, true, err
	case "ops.modelSource.switch":
		data, code, err := r.handleOpsModelSourceSwitch(ctx, payload)
		return data, code, true, err
	case "ops.modelSource.test":
		data, code, err := r.handleOpsModelSourceTest(ctx, payload)
		return data, code, true, err
	case "ops.modelSource.byokModels":
		data, code, err := r.handleOpsModelSourceByokModels(ctx, payload)
		return data, code, true, err
	default:
		return nil, "", false, nil
	}
}

// --- Agents Handlers ---

func (r *Runtime) handleOpsAgentsList(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return opsDemoFor(d).listAgents(), "", nil
	}
	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		if len(snap.Agents) > 0 || len(snap.SkillManifests) > 0 {
			return OpsAgentsListDTO{
				Agents:            nonNilSlice(snap.Agents),
				AgentAvailability: nonNilAvailabilityMap(snap.AgentAvailability),
				SkillManifests:    nonNilSlice(snap.SkillManifests),
				ActorAvatars:      BuildActorAvatarMap(snap.Agents, snap.Actors, nil, nil),
				Offline:           true,
			}, "", nil
		}
		return nil, "NOT_CONNECTED", errors.New("corebridge: connect to a host before listing agents")
	}

	tenantID := snap.TenantID
	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		agents   []api.TenantAgent
		availMap map[string]api.TenantAgentAvailabilitySnapshot
		skills   []api.SkillManifest
		errs     OpsAgentsErrorsDTO
		agentErr error
	)

	wg.Add(3)
	go func() {
		defer wg.Done()
		page, err := client.ListTenantAgents(ctx, tenantID)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			agentErr = err
			errs.Agents = api.PresentError(err)
			return
		}
		agents = page.Items
	}()
	go func() {
		defer wg.Done()
		items, err := client.ListTenantAgentAvailability(ctx, tenantID)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			errs.Availability = api.PresentError(err)
			return
		}
		availMap = make(map[string]api.TenantAgentAvailabilitySnapshot, len(items))
		for _, it := range items {
			availMap[it.ActorID] = it
		}
	}()
	go func() {
		defer wg.Done()
		page, err := client.ListSkillManifests(ctx, tenantID)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			errs.Skills = api.PresentError(err)
			return
		}
		skills = page.Items
	}()
	wg.Wait()

	if agentErr != nil {
		if len(snap.Agents) == 0 {
			return nil, "", agentErr
		}
		agents = snap.Agents
	}
	if availMap == nil {
		availMap = nonNilAvailabilityMap(snap.AgentAvailability)
	}
	if skills == nil {
		skills = snap.SkillManifests
	}

	return OpsAgentsListDTO{
		Agents:            nonNilSlice(agents),
		AgentAvailability: availMap,
		SkillManifests:    nonNilSlice(skills),
		ActorAvatars:      BuildActorAvatarMap(agents, snap.Actors, nil, nil),
		Errors:            errs,
	}, "", nil
}

func (r *Runtime) handleOpsAgentsCreate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Name            string `json:"name"`
		Description     string `json:"description,omitempty"`
		Instructions    string `json:"instructions"`
		Model           string `json:"model,omitempty"`
		ReasoningEffort string `json:"reasoning_effort,omitempty"`
		AgentType       string `json:"agent_type,omitempty"`
		AvatarKey       string `json:"avatar_key,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	name := strings.TrimSpace(p.Name)
	desc := strings.TrimSpace(p.Description)
	instr := strings.TrimSpace(p.Instructions)
	model := strings.TrimSpace(p.Model)
	effort := strings.TrimSpace(p.ReasoningEffort)
	if name == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: agent name is required")
	}
	if instr == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: agent instructions are required")
	}

	if d := r.demoRef(); d != nil {
		ag := opsDemoFor(d).createAgent(name, desc, instr, model, effort, strings.TrimSpace(p.AgentType), strings.TrimSpace(p.AvatarKey))
		r.coalescer.MarkDirty("library", "rooms")
		return OpsAgentMutationDTO{
			Agent:        ag,
			ActorAvatars: BuildActorAvatarMap([]api.TenantAgent{ag}, nil, nil, nil),
			Demo:         true,
		}, "", nil
	}

	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	body := map[string]any{
		"name":         name,
		"description":  desc,
		"instructions": instr,
	}
	if model != "" || effort != "" {
		rt := map[string]any{}
		if model != "" {
			rt["model"] = model
		}
		if effort != "" {
			rt["reasoning_effort"] = effort
		}
		body["runtime"] = rt
	}
	if agentType := strings.TrimSpace(p.AgentType); agentType != "" {
		body["agent_type"] = agentType
	}
	if avatarKey := strings.TrimSpace(p.AvatarKey); avatarKey != "" {
		body["avatar_key"] = avatarKey
	}

	created, err := client.CreateTenantAgent(ctx, tenantID, body)
	if err != nil {
		return nil, "", err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("library", "rooms")
	return OpsAgentMutationDTO{
		Agent:        created,
		ActorAvatars: BuildActorAvatarMap([]api.TenantAgent{created}, nil, nil, nil),
	}, "", nil
}

func (r *Runtime) handleOpsAgentsUpdate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		AgentID                       string  `json:"agent_id"`
		ExpectedConfigurationRevision int64   `json:"expected_configuration_revision"`
		Name                          string  `json:"name"`
		Description                   string  `json:"description"`
		Instructions                  string  `json:"instructions"`
		Model                         *string `json:"model,omitempty"`
		ReasoningEffort               *string `json:"reasoning_effort,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	agentID := strings.TrimSpace(p.AgentID)
	name := strings.TrimSpace(p.Name)
	desc := strings.TrimSpace(p.Description)
	if agentID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: agent_id is required")
	}
	if name == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: agent name is required")
	}
	model := ""
	if p.Model != nil {
		model = strings.TrimSpace(*p.Model)
	}
	effort := ""
	if p.ReasoningEffort != nil {
		effort = strings.TrimSpace(*p.ReasoningEffort)
	}

	if d := r.demoRef(); d != nil {
		ag, err := opsDemoFor(d).updateAgent(agentID, name, desc, p.Instructions, model, effort)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("library", "rooms")
		return OpsAgentMutationDTO{
			Agent:        ag,
			ActorAvatars: BuildActorAvatarMap([]api.TenantAgent{ag}, nil, nil, nil),
			Demo:         true,
		}, "", nil
	}

	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	body := map[string]any{
		"expected_configuration_revision": p.ExpectedConfigurationRevision,
		"name":                            name,
		"description":                     desc,
		"instructions":                    p.Instructions,
	}
	if model != "" || effort != "" {
		rt := map[string]any{}
		if model != "" {
			rt["model"] = model
		}
		if effort != "" {
			rt["reasoning_effort"] = effort
		}
		body["runtime"] = rt
	}
	updated, err := client.UpdateTenantAgent(ctx, tenantID, agentID, body)
	if err != nil {
		return nil, "", err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("library", "rooms")
	return OpsAgentMutationDTO{
		Agent:        updated,
		ActorAvatars: BuildActorAvatarMap([]api.TenantAgent{updated}, nil, nil, nil),
	}, "", nil
}

func (r *Runtime) handleOpsAgentsUpdateAvatar(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		AgentID     string  `json:"agent_id"`
		AvatarKey   string  `json:"avatar_key"`
		AvatarImage *string `json:"avatar_image,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	agentID := strings.TrimSpace(p.AgentID)
	avatarKey := strings.TrimSpace(p.AvatarKey)
	if agentID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: agent_id is required")
	}
	if !IsValidAgentAvatarKey(avatarKey) {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: avatar_key must be figure:<name>:RRGGBB or image:RRGGBB")
	}

	if d := r.demoRef(); d != nil {
		ag, err := opsDemoFor(d).updateAgentAvatar(agentID, avatarKey, p.AvatarImage)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("library", "rooms", "roomDetail", "live")
		return OpsAgentMutationDTO{
			Agent:        ag,
			ActorAvatars: BuildActorAvatarMap([]api.TenantAgent{ag}, nil, nil, nil),
			Demo:         true,
		}, "", nil
	}

	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	updated, err := client.UpdateTenantAgentAvatar(ctx, tenantID, agentID, avatarKey, p.AvatarImage)
	if err != nil {
		return nil, "", err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("library", "rooms", "roomDetail", "live")
	return OpsAgentMutationDTO{
		Agent:        updated,
		ActorAvatars: BuildActorAvatarMap([]api.TenantAgent{updated}, nil, nil, nil),
	}, "", nil
}

func (r *Runtime) handleOpsAgentsDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		AgentID string `json:"agent_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	agentID := strings.TrimSpace(p.AgentID)
	if agentID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: agent_id is required")
	}

	if d := r.demoRef(); d != nil {
		if err := opsDemoFor(d).deleteAgent(agentID); err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("library", "rooms")
		return OpsAgentDeleteDTO{Deleted: true, AgentID: agentID, Demo: true}, "", nil
	}

	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	if err := client.DeleteTenantAgent(ctx, tenantID, agentID); err != nil {
		return nil, "", err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("library", "rooms")
	return OpsAgentDeleteDTO{Deleted: true, AgentID: agentID}, "", nil
}

func (r *Runtime) handleOpsAgentsSkillsList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		AgentID string `json:"agent_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	agentID := strings.TrimSpace(p.AgentID)
	if agentID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: agent_id is required")
	}

	if d := r.demoRef(); d != nil {
		bindings, err := opsDemoFor(d).listAgentSkills(agentID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return OpsAgentSkillBindingsDTO{
			AgentID:  agentID,
			Bindings: nonNilSlice(bindings),
			Demo:     true,
		}, "", nil
	}

	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	bindings, err := client.ListAgentSkillBindings(ctx, tenantID, agentID)
	if err != nil {
		return nil, "", err
	}
	return OpsAgentSkillBindingsDTO{
		AgentID:  agentID,
		Bindings: nonNilSlice(bindings),
	}, "", nil
}

func (r *Runtime) handleOpsAgentsSkillsSet(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		AgentID                string         `json:"agent_id"`
		SkillID                string         `json:"skill_id"`
		Enabled                bool           `json:"enabled"`
		ManifestVersion        string         `json:"manifest_version,omitempty"`
		ExpectedBindingVersion int64          `json:"expected_binding_version,omitempty"`
		Config                 map[string]any `json:"config,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	agentID := strings.TrimSpace(p.AgentID)
	skillID := strings.TrimSpace(p.SkillID)
	if agentID == "" || skillID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: agent_id and skill_id are required")
	}
	bindingVer := p.ExpectedBindingVersion
	if bindingVer < 1 {
		bindingVer = 1
	}
	manifestVer := strings.TrimSpace(p.ManifestVersion)

	if d := r.demoRef(); d != nil {
		bindings, ag, err := opsDemoFor(d).setAgentSkill(agentID, skillID, p.Enabled, manifestVer, bindingVer, p.Config)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("library")
		return OpsAgentSkillSetDTO{
			AgentID:  agentID,
			SkillID:  skillID,
			Enabled:  p.Enabled,
			Bindings: nonNilSlice(bindings),
			Agent:    ag,
			Demo:     true,
		}, "", nil
	}

	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	if p.Enabled {
		if manifestVer == "" {
			snap := r.store.Snapshot()
			for _, sk := range snap.SkillManifests {
				if sk.SkillID == skillID {
					manifestVer = sk.ManifestVersion
					break
				}
			}
			if manifestVer == "" {
				if page, mErr := client.ListSkillManifests(ctx, tenantID); mErr == nil {
					for _, sk := range page.Items {
						if sk.SkillID == skillID {
							manifestVer = sk.ManifestVersion
							break
						}
					}
				}
			}
		}
		if manifestVer == "" {
			manifestVer = "1.0.0"
		}
		cfg := p.Config
		if cfg == nil {
			cfg = map[string]any{}
		}
		_, err = client.PutAgentSkillBinding(ctx, tenantID, agentID, skillID, api.AgentSkillBindingPutRequest{
			Config:                 cfg,
			Enabled:                true,
			ExpectedBindingVersion: bindingVer,
			ManifestVersion:        manifestVer,
		})
	} else {
		err = client.DeleteAgentSkillBinding(ctx, tenantID, agentID, skillID, bindingVer)
	}
	if err != nil {
		return nil, "", err
	}

	bindings, bErr := client.ListAgentSkillBindings(ctx, tenantID, agentID)
	if bErr != nil {
		bindings = []api.AgentSkillBinding{}
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("library")
	return OpsAgentSkillSetDTO{
		AgentID:  agentID,
		SkillID:  skillID,
		Enabled:  p.Enabled,
		Bindings: nonNilSlice(bindings),
	}, "", nil
}

// --- Compute Handlers ---

func (r *Runtime) handleOpsComputeRefresh(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id,omitempty"`
	}
	if len(payload) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	requestedID := strings.TrimSpace(p.ComputerID)

	if d := r.demoRef(); d != nil {
		return opsDemoFor(d).computeSnapshot(requestedID), "", nil
	}

	client := r.store.Client()
	snap := r.store.Snapshot()
	if client == nil || strings.TrimSpace(snap.TenantID) == "" {
		if len(snap.Computers) > 0 || snap.CompanionStatus != nil || snap.LocalModels != nil {
			selected := resolveSelectedComputerID(requestedID, snap.Computers, snap.LocalModels)
			return OpsComputeSnapshotDTO{
				Computers:          nonNilSlice(snap.Computers),
				SelectedComputerID: selected,
				LocalModels:        snap.LocalModels,
				ModelSource:        snap.ModelSource,
				CompanionStatus:    snap.CompanionStatus,
				CompanionHealth:    snap.CompanionHealth,
				RTTMs:              snap.RTTMs,
				Offline:            true,
			}, "", nil
		}
		return nil, "NOT_CONNECTED", errors.New("corebridge: connect to a host before loading compute")
	}

	tenantID := snap.TenantID
	var (
		wg           sync.WaitGroup
		mu           sync.Mutex
		computers    []api.LocalComputer
		compStatus   *api.CompanionStatus
		compHealth   *api.CompanionHealth
		usageSummary *api.TenantUsageSummary
		errs         OpsComputeErrorsDTO
	)

	wg.Add(4)
	go func() {
		defer wg.Done()
		items, err := client.ListLocalComputers(ctx, tenantID)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			errs.Computers = api.PresentError(err)
			computers = snap.Computers
			return
		}
		computers = items
	}()
	go func() {
		defer wg.Done()
		st, err := client.GetCompanionStatus(ctx)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			if !isIgnorableCompanionError(err) {
				errs.CompanionStatus = api.PresentError(err)
			}
			compStatus = snap.CompanionStatus
			return
		}
		cp := st
		compStatus = &cp
	}()
	go func() {
		defer wg.Done()
		h, err := client.GetCompanionHealth(ctx)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			if !isIgnorableCompanionError(err) {
				errs.CompanionHealth = api.PresentError(err)
			}
			compHealth = snap.CompanionHealth
			return
		}
		cp := h
		compHealth = &cp
	}()
	go func() {
		defer wg.Done()
		u, err := client.GetTenantUsageSummary(ctx, tenantID, "7d", "", "")
		if err != nil {
			// Best-effort: older servers or restricted gateway proxies omit usage-summary.
			return
		}
		cp := u
		mu.Lock()
		usageSummary = &cp
		mu.Unlock()
	}()
	wg.Wait()

	selectedID := resolveSelectedComputerID(requestedID, computers, snap.LocalModels)
	var (
		localModels     *api.LocalModelsView
		modelSource     *api.ModelSourceView
		systemTelemetry *api.SystemTelemetryView
	)

	if selectedID != "" {
		wg.Add(3)
		go func() {
			defer wg.Done()
			lm, err := client.GetLocalComputerModels(ctx, tenantID, selectedID)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs.LocalModels = api.PresentError(err)
				if snap.LocalModels != nil && snap.LocalModels.Computer.ComputerID == selectedID {
					localModels = snap.LocalModels
				}
				return
			}
			cp := lm
			localModels = &cp
		}()
		go func() {
			defer wg.Done()
			ms, err := client.GetLocalComputerModelSource(ctx, tenantID, selectedID)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs.ModelSource = api.PresentError(err)
				if snap.ModelSource != nil && snap.ModelSource.ComputerID == selectedID {
					modelSource = snap.ModelSource
				}
				return
			}
			cp := ms
			modelSource = &cp
		}()
		go func() {
			defer wg.Done()
			st, err := client.GetLocalComputerSystemTelemetry(ctx, tenantID, selectedID)
			if err != nil {
				// Best-effort: older servers or unsupported platforms omit system-telemetry.
				return
			}
			cp := st
			mu.Lock()
			systemTelemetry = &cp
			mu.Unlock()
		}()
		wg.Wait()
	}

	return OpsComputeSnapshotDTO{
		Computers:          nonNilSlice(computers),
		SelectedComputerID: selectedID,
		LocalModels:        localModels,
		ModelSource:        modelSource,
		SystemTelemetry:    systemTelemetry,
		UsageSummary:       usageSummary,
		CompanionStatus:    compStatus,
		CompanionHealth:    compHealth,
		RTTMs:              snap.RTTMs,
		Errors:             errs,
	}, "", nil
}

func (r *Runtime) handleOpsComputerPermissionsGet(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		st, err := opsDemoFor(d).getPermissions(computerID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return OpsPermissionsDTO{ComputerID: computerID, Status: st, Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	st, err := client.GetLocalComputerPermissionsTyped(ctx, tenantID, computerID)
	if err != nil {
		return nil, "", err
	}
	return OpsPermissionsDTO{ComputerID: computerID, Status: st}, "", nil
}

func (r *Runtime) handleOpsComputerPermissionsAct(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id"`
		Subject    string `json:"subject"`
		Permission string `json:"permission,omitempty"`
		Action     string `json:"action"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	subject := strings.TrimSpace(p.Subject)
	perm := strings.TrimSpace(p.Permission)
	action := strings.TrimSpace(p.Action)
	if computerID == "" || subject == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id and subject are required")
	}
	switch action {
	case "prompt", "open_settings", "relaunch":
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported permission action %q", action)
	}

	if d := r.demoRef(); d != nil {
		st, err := opsDemoFor(d).actOnPermission(computerID, subject, perm, action)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return OpsPermissionsDTO{ComputerID: computerID, Status: st, Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	st, err := client.ActOnLocalComputerPermissionTyped(ctx, tenantID, computerID, subject, perm, action)
	if err != nil {
		return nil, "", err
	}
	return OpsPermissionsDTO{ComputerID: computerID, Status: st}, "", nil
}

func (r *Runtime) handleOpsComputerGrantsList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		grants := opsDemoFor(d).listAppGrants(computerID)
		return OpsAppGrantsDTO{ComputerID: computerID, Grants: nonNilSlice(grants), Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	grants, err := client.ListLocalComputerAppGrants(ctx, tenantID, computerID)
	if err != nil {
		return nil, "", err
	}
	return OpsAppGrantsDTO{ComputerID: computerID, Grants: nonNilSlice(grants)}, "", nil
}

func (r *Runtime) handleOpsComputerGrantsRevoke(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id"`
		GrantID    string `json:"grant_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	grantID := strings.TrimSpace(p.GrantID)
	if computerID == "" || grantID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id and grant_id are required")
	}

	if d := r.demoRef(); d != nil {
		grants := opsDemoFor(d).revokeAppGrant(computerID, grantID)
		return OpsAppGrantsDTO{
			ComputerID:     computerID,
			Grants:         nonNilSlice(grants),
			RevokedGrantID: grantID,
			Demo:           true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	if err := client.RevokeLocalComputerAppGrant(ctx, tenantID, computerID, grantID); err != nil {
		return nil, "", err
	}
	grants, lErr := client.ListLocalComputerAppGrants(ctx, tenantID, computerID)
	if lErr != nil {
		grants = []api.LocalComputerAppGrant{}
	}
	return OpsAppGrantsDTO{
		ComputerID:     computerID,
		Grants:         nonNilSlice(grants),
		RevokedGrantID: grantID,
	}, "", nil
}

func (r *Runtime) handleOpsComputerBrowserGet(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		st := opsDemoFor(d).getBrowser(computerID)
		return OpsBrowserDTO{ComputerID: computerID, Status: st, Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	st, err := client.GetLocalComputerBrowserConnectionTyped(ctx, tenantID, computerID)
	if err != nil {
		return nil, "", err
	}
	return OpsBrowserDTO{ComputerID: computerID, Status: st}, "", nil
}

func (r *Runtime) handleOpsComputerBrowserStartPairing(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id"`
		Profile    string `json:"profile,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	profile := strings.TrimSpace(p.Profile)
	if computerID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id is required")
	}

	if d := r.demoRef(); d != nil {
		st := opsDemoFor(d).startBrowserPairing(computerID, profile)
		return OpsBrowserDTO{ComputerID: computerID, Status: st, Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	st, err := client.StartLocalComputerBrowserPairing(ctx, tenantID, computerID, profile)
	if err != nil {
		return nil, "", err
	}
	return OpsBrowserDTO{ComputerID: computerID, Status: st}, "", nil
}

func (r *Runtime) handleOpsComputerBrowserCancelPairing(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		st := opsDemoFor(d).cancelBrowserPairing(computerID)
		return OpsBrowserDTO{ComputerID: computerID, Status: st, Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	st, err := client.CancelLocalComputerBrowserPairing(ctx, tenantID, computerID)
	if err != nil {
		return nil, "", err
	}
	return OpsBrowserDTO{ComputerID: computerID, Status: st}, "", nil
}

func (r *Runtime) handleOpsComputerBrowserConnect(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID     string `json:"computer_id"`
		ExtensionToken string `json:"extension_token"`
		Profile        string `json:"profile,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	token := strings.TrimSpace(p.ExtensionToken)
	profile := strings.TrimSpace(p.Profile)
	if computerID == "" || token == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id and extension_token are required")
	}

	if d := r.demoRef(); d != nil {
		st := opsDemoFor(d).connectBrowser(computerID, profile)
		return OpsBrowserDTO{ComputerID: computerID, Status: st, Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	st, err := client.PutLocalComputerBrowserConnectionTyped(ctx, tenantID, computerID, token, profile)
	if err != nil {
		return nil, "", err
	}
	return OpsBrowserDTO{ComputerID: computerID, Status: st}, "", nil
}

func (r *Runtime) handleOpsComputerBrowserDisconnect(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		st := opsDemoFor(d).disconnectBrowser(computerID)
		return OpsBrowserDTO{ComputerID: computerID, Status: st, Disconnected: true, Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	if err := client.DeleteLocalComputerBrowserConnection(ctx, tenantID, computerID); err != nil {
		return nil, "", err
	}
	st, gErr := client.GetLocalComputerBrowserConnectionTyped(ctx, tenantID, computerID)
	if gErr != nil {
		st = api.BrowserConnectionStatus{
			Mode:  "extension",
			State: "not_connected",
		}
	}
	return OpsBrowserDTO{ComputerID: computerID, Status: st, Disconnected: true}, "", nil
}

func (r *Runtime) handleOpsComputerSkillsScan(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		scanned := opsDemoFor(d).scanSkills(computerID)
		r.coalescer.MarkDirty("library", "live")
		return OpsSkillScanDTO{
			ComputerID: computerID,
			Scanned:    scanned,
			Demo:       true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	raw, err := client.ScanLocalComputerSkills(ctx, tenantID, computerID)
	if err != nil {
		return nil, "", err
	}
	scanned := parseScannedCount(raw)
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("library", "live")
	return OpsSkillScanDTO{
		ComputerID: computerID,
		Scanned:    scanned,
		Raw:        raw,
	}, "", nil
}

func (r *Runtime) handleOpsComputerRemove(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		if err := opsDemoFor(d).removeComputer(computerID); err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("live")
		return OpsComputerRemoveDTO{Removed: true, ComputerID: computerID, Demo: true}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	if err := client.RemoveLocalComputer(ctx, tenantID, computerID); err != nil {
		return nil, "", err
	}
	_ = r.store.RefreshActiveHost(ctx)
	r.coalescer.MarkDirty("live")
	return OpsComputerRemoveDTO{Removed: true, ComputerID: computerID}, "", nil
}

// --- Local Models & Model Source / BYOK Handlers ---

func (r *Runtime) handleOpsModelsAct(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID  string   `json:"computer_id"`
		ModelID     string   `json:"model_id"`
		Action      string   `json:"action"`
		UnloadFirst []string `json:"unload_first,omitempty"`
		Force       bool     `json:"force,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	modelID := strings.TrimSpace(p.ModelID)
	action := strings.TrimSpace(p.Action)
	if computerID == "" || modelID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id and model_id are required")
	}
	switch action {
	case "download", "cancel", "load", "unload", "remove":
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported local model action %q", action)
	}
	var unloadFirst []string
	for _, id := range p.UnloadFirst {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			unloadFirst = append(unloadFirst, trimmed)
		}
	}

	if d := r.demoRef(); d != nil {
		res, err := opsDemoFor(d).actOnModel(computerID, modelID, action, unloadFirst, p.Force)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		r.coalescer.MarkDirty("live")
		return res, "", nil
	}

	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	req := api.LocalModelActionRequest{
		Action:      action,
		UnloadFirst: unloadFirst,
	}
	if p.Force {
		f := true
		req.Force = &f
	}

	actErr := r.store.ActOnLocalModelWithOptions(ctx, computerID, modelID, req)
	if actErr != nil {
		var apiErr *api.APIError
		if errors.As(actErr, &apiErr) && apiErr.IsCode("LOCAL_MODEL_NO_ROOM") {
			lm := r.latestLocalModelsView(ctx, client, tenantID, computerID)
			conflict := buildLocalModelConflict(apiErr, lm)
			return OpsLocalModelActionResultDTO{
				Accepted:    false,
				ComputerID:  computerID,
				ModelID:     modelID,
				Action:      action,
				LocalModels: lm,
				Conflict:    &conflict,
			}, "", nil
		}
		return nil, "", actErr
	}

	lm := r.latestLocalModelsView(ctx, client, tenantID, computerID)
	r.coalescer.MarkDirty("live")
	return OpsLocalModelActionResultDTO{
		Accepted:    true,
		ComputerID:  computerID,
		ModelID:     modelID,
		Action:      action,
		LocalModels: lm,
	}, "", nil
}

func (r *Runtime) handleOpsModelsRecheck(ctx context.Context, payload json.RawMessage) (any, string, error) {
	computerID, code, err := decodeComputerID(payload)
	if err != nil {
		return nil, code, err
	}
	if d := r.demoRef(); d != nil {
		lm := opsDemoFor(d).recheckModels(computerID)
		r.coalescer.MarkDirty("live")
		return OpsLocalModelsRecheckDTO{
			ComputerID:  computerID,
			LocalModels: lm,
			Demo:        true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	if err := r.store.RecheckLocalModels(ctx, computerID); err != nil {
		return nil, "", err
	}
	lm := r.latestLocalModelsView(ctx, client, tenantID, computerID)
	r.coalescer.MarkDirty("live")
	return OpsLocalModelsRecheckDTO{
		ComputerID:  computerID,
		LocalModels: lm,
	}, "", nil
}

func (r *Runtime) handleOpsModelSourceSwitch(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID     string         `json:"computer_id"`
		Mode           string         `json:"mode"`
		Runtime        *string        `json:"runtime,omitempty"`
		LocalModelID   *string        `json:"local_model_id,omitempty"`
		ForceTerminate *bool          `json:"force_terminate,omitempty"`
		Byok           *api.ByokInput `json:"byok,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	mode := strings.TrimSpace(strings.ToLower(p.Mode))
	if computerID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id is required")
	}
	switch mode {
	case "local", "subscription", "byok":
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported model source mode %q", p.Mode)
	}
	var rtPtr *string
	if p.Runtime != nil && strings.TrimSpace(*p.Runtime) != "" {
		rt := strings.TrimSpace(*p.Runtime)
		if !validOpsModelSourceRuntime(rt) {
			return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: unsupported runtime %q", rt)
		}
		rtPtr = &rt
	}
	var byokPtr *api.ByokInput
	if p.Byok != nil {
		sanitized, err := sanitizeByokInput(*p.Byok, true)
		if err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
		byokPtr = &sanitized
	}
	if mode == "byok" && byokPtr == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: byok configuration is required when switching to byok mode")
	}

	req := api.ModelSourceSwitchRequest{
		Mode:           mode,
		Runtime:        rtPtr,
		LocalModelID:   trimOptionalPtr(p.LocalModelID),
		ForceTerminate: p.ForceTerminate,
		Byok:           byokPtr,
	}

	if d := r.demoRef(); d != nil {
		view := opsDemoFor(d).switchModelSource(computerID, req)
		r.coalescer.MarkDirty("live")
		return OpsModelSourceDTO{
			ComputerID:  computerID,
			ModelSource: view,
			Demo:        true,
		}, "", nil
	}

	if _, _, err := r.requireOpsClient(); err != nil {
		return nil, "NOT_CONNECTED", err
	}
	view, err := r.store.SwitchModelSource(ctx, computerID, req)
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("live")
	return OpsModelSourceDTO{
		ComputerID:  computerID,
		ModelSource: view,
	}, "", nil
}

func (r *Runtime) handleOpsModelSourceTest(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string        `json:"computer_id"`
		Byok       api.ByokInput `json:"byok"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	if computerID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id is required")
	}
	byok, err := sanitizeByokInput(p.Byok, true)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	if d := r.demoRef(); d != nil {
		res := opsDemoFor(d).testModelSource(byok)
		return OpsByokTestDTO{
			ComputerID: computerID,
			Result:     res,
			Demo:       true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	res, err := client.TestLocalComputerModelSourceTyped(ctx, tenantID, computerID, byok)
	if err != nil {
		return nil, "", err
	}
	return OpsByokTestDTO{
		ComputerID: computerID,
		Result:     res,
	}, "", nil
}

func (r *Runtime) handleOpsModelSourceByokModels(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string        `json:"computer_id"`
		Byok       api.ByokInput `json:"byok"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	computerID := strings.TrimSpace(p.ComputerID)
	if computerID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: computer_id is required")
	}
	byok, err := sanitizeByokInput(p.Byok, false)
	if err != nil {
		return nil, "INVALID_PAYLOAD", err
	}

	if d := r.demoRef(); d != nil {
		list := opsDemoFor(d).listByokModels(byok)
		return OpsByokModelsDTO{
			ComputerID:      computerID,
			Models:          nonNilSlice(list.Models),
			URL:             list.URL,
			DetectedBackend: list.DetectedBackend,
			Demo:            true,
		}, "", nil
	}
	client, tenantID, err := r.requireOpsClient()
	if err != nil {
		return nil, "NOT_CONNECTED", err
	}
	list, err := client.ListLocalComputerByokModelsTyped(ctx, tenantID, computerID, byok)
	if err != nil {
		return nil, "", err
	}
	return OpsByokModelsDTO{
		ComputerID:      computerID,
		Models:          nonNilSlice(list.Models),
		URL:             list.URL,
		DetectedBackend: list.DetectedBackend,
	}, "", nil
}

// --- Shared Helpers ---

func (r *Runtime) requireOpsClient() (*api.Client, string, error) {
	client := r.store.Client()
	tenantID := strings.TrimSpace(r.store.Snapshot().TenantID)
	if client == nil || tenantID == "" {
		return nil, "", errors.New("corebridge: connect to a host before performing operations")
	}
	return client, tenantID, nil
}

func (r *Runtime) latestLocalModelsView(ctx context.Context, client *api.Client, tenantID, computerID string) *api.LocalModelsView {
	snap := r.store.Snapshot()
	if snap.LocalModels != nil && snap.LocalModels.Computer.ComputerID == computerID {
		return snap.LocalModels
	}
	if client != nil && tenantID != "" && computerID != "" {
		if lm, err := client.GetLocalComputerModels(ctx, tenantID, computerID); err == nil {
			cp := lm
			return &cp
		}
	}
	return snap.LocalModels
}

func decodeComputerID(payload json.RawMessage) (string, string, error) {
	var p struct {
		ComputerID string `json:"computer_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return "", "INVALID_PAYLOAD", err
	}
	cid := strings.TrimSpace(p.ComputerID)
	if cid == "" {
		return "", "INVALID_PAYLOAD", errors.New("corebridge: computer_id is required")
	}
	return cid, "", nil
}

func resolveSelectedComputerID(requested string, computers []api.LocalComputer, lm *api.LocalModelsView) string {
	if requested != "" {
		if len(computers) == 0 {
			return requested
		}
		for _, c := range computers {
			if c.ComputerID == requested {
				return requested
			}
		}
	}
	if len(computers) > 0 {
		return computers[0].ComputerID
	}
	if lm != nil && lm.Computer.ComputerID != "" {
		return lm.Computer.ComputerID
	}
	return requested
}

func isIgnorableCompanionError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, errors.ErrUnsupported) {
		return true
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		return apiErr.StatusCode == http.StatusNotFound || apiErr.StatusCode == http.StatusMethodNotAllowed
	}
	return false
}

func validOpsModelSourceRuntime(rt string) bool {
	switch rt {
	case "pi", "claude", "codex", "antigravity", "gemini", "cursor", "opencode", "hermes":
		return true
	default:
		return false
	}
}

func validOpsByokProtocol(protocol string) bool {
	return protocol == "openai-chat" || protocol == "openai-responses" || protocol == "anthropic"
}

func sanitizeByokInput(in api.ByokInput, requireModel bool) (api.ByokInput, error) {
	baseURL := strings.TrimSpace(in.BaseURL)
	path := strings.TrimSpace(in.Path)
	endpoint := strings.TrimSpace(in.Endpoint)
	protocol := strings.TrimSpace(in.Protocol)
	modelID := strings.TrimSpace(in.ModelID)

	if protocol == "" {
		protocol = "openai-chat"
	}
	if !validOpsByokProtocol(protocol) {
		return api.ByokInput{}, fmt.Errorf("corebridge: unsupported BYOK protocol %q", protocol)
	}
	if baseURL == "" {
		return api.ByokInput{}, errors.New("corebridge: BYOK base_url is required")
	}
	if requireModel && modelID == "" {
		return api.ByokInput{}, errors.New("corebridge: BYOK model_id is required")
	}

	var apiKeyPtr *string
	if in.APIKey != nil {
		if trimmed := strings.TrimSpace(*in.APIKey); trimmed != "" {
			k := trimmed
			apiKeyPtr = &k
		}
	}

	return api.ByokInput{
		BaseURL:       baseURL,
		Path:          path,
		Endpoint:      endpoint,
		Protocol:      protocol,
		ModelID:       modelID,
		APIKey:        apiKeyPtr,
		ReuseSavedKey: in.ReuseSavedKey,
		ContextWindow: in.ContextWindow,
	}, nil
}

func trimOptionalPtr(in *string) *string {
	if in == nil {
		return nil
	}
	trimmed := strings.TrimSpace(*in)
	if trimmed == "" {
		return nil
	}
	return &trimmed
}

func parseScannedCount(raw json.RawMessage) int {
	if len(raw) == 0 {
		return 0
	}
	var obj struct {
		Scanned int `json:"scanned"`
		Count   int `json:"count"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil {
		return 0
	}
	if obj.Scanned > 0 {
		return obj.Scanned
	}
	return obj.Count
}

func nonNilAvailabilityMap(in map[string]api.TenantAgentAvailabilitySnapshot) map[string]api.TenantAgentAvailabilitySnapshot {
	if len(in) == 0 {
		return map[string]api.TenantAgentAvailabilitySnapshot{}
	}
	out := make(map[string]api.TenantAgentAvailabilitySnapshot, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func buildLocalModelConflict(apiErr *api.APIError, lm *api.LocalModelsView) OpsLocalModelConflictDTO {
	conflict := OpsLocalModelConflictDTO{
		Code:             "LOCAL_MODEL_NO_ROOM",
		Message:          api.PresentError(apiErr),
		Pool:             apiErr.DetailField("pool"),
		CanForce:         strings.EqualFold(apiErr.DetailField("can_force"), "true"),
		LoadedModelIDs:   []string{},
		LoadedModelNames: []string{},
	}
	if raw := apiErr.DetailField("shortfall_bytes"); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed > 0 {
			conflict.ShortfallBytes = parsed
		}
	}
	if raw := apiErr.DetailField("need_bytes"); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed > 0 {
			conflict.NeedBytes = parsed
		}
	}
	if raw := apiErr.DetailField("free_bytes"); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed >= 0 {
			conflict.FreeBytes = parsed
		}
	}
	if lm != nil {
		for _, mv := range lm.Models {
			if mv.Model.State == "loaded" {
				conflict.LoadedModelIDs = append(conflict.LoadedModelIDs, mv.Model.ID)
				name := strings.TrimSpace(mv.Model.Name)
				if name == "" {
					name = mv.Model.ID
				}
				conflict.LoadedModelNames = append(conflict.LoadedModelNames, name)
			}
		}
	}
	return conflict
}

// --- Interactive Demo Mode State (scoped per *demoState, zero edits to demo.go) ---

var (
	opsDemoRegistryMu sync.Mutex
	opsDemoRegistry   = map[*demoState]*opsDemoState{}
)

type opsDemoState struct {
	mu              sync.Mutex
	seq             int64
	agents          []api.TenantAgent
	availability    map[string]api.TenantAgentAvailabilitySnapshot
	skillManifests  []api.SkillManifest
	skillBindings   map[string][]api.AgentSkillBinding
	computers       []api.LocalComputer
	companionStatus api.CompanionStatus
	companionHealth api.CompanionHealth
	permissions     map[string]api.ComputerPermissionStatus
	appGrants       map[string][]api.LocalComputerAppGrant
	browsers        map[string]api.BrowserConnectionStatus
	localModels     map[string]api.LocalModelsView
	modelSources    map[string]api.ModelSourceView
}

func opsDemoFor(d *demoState) *opsDemoState {
	opsDemoRegistryMu.Lock()
	defer opsDemoRegistryMu.Unlock()
	if existing, ok := opsDemoRegistry[d]; ok {
		return existing
	}
	created := newOpsDemoState(d)
	opsDemoRegistry[d] = created
	return created
}

func newOpsDemoState(d *demoState) *opsDemoState {
	now := time.Now().UTC().Truncate(time.Minute)
	baseAgents := d.agents()
	agents := make([]api.TenantAgent, 0, len(baseAgents))
	for i, ag := range baseAgents {
		ag.ConfigurationRevision = 1
		if ag.Runtime.Model == "" {
			if i%2 == 0 {
				ag.Runtime.Model = "localmodels/qwen3-4b:Q4_K_M"
			} else {
				ag.Runtime.Model = "claude-3-7-sonnet"
			}
		}
		if ag.Instructions == "" {
			ag.Instructions = fmt.Sprintf("Act as %s. %s. Keep replies concise and cite concrete evidence.", ag.Actor.DisplayName, ag.Description)
		}
		agents = append(agents, ag)
	}

	manifests := []api.SkillManifest{
		{
			SkillID:         "skill.git-review",
			TenantID:        demoTenantID,
			Name:            "git-review",
			PackageName:     "@linger/git-review",
			Description:     "Review branches, diffs, and pre-merge invariants",
			ManifestVersion: "1.2.0",
			AccessScope:     "workspace",
			Availability:    "enabled",
			FileCount:       4,
			SizeBytes:       18432,
			CreatedAt:       now.Add(-72 * time.Hour),
			UpdatedAt:       now.Add(-4 * time.Hour),
		},
		{
			SkillID:         "skill.web-research",
			TenantID:        demoTenantID,
			Name:            "web-research",
			PackageName:     "@linger/web-research",
			Description:     "Gather primary documentation and summarize findings",
			ManifestVersion: "1.0.4",
			AccessScope:     "tenant",
			Availability:    "enabled",
			FileCount:       3,
			SizeBytes:       12288,
			CreatedAt:       now.Add(-96 * time.Hour),
			UpdatedAt:       now.Add(-12 * time.Hour),
		},
		{
			SkillID:         "skill.android-qa",
			TenantID:        demoTenantID,
			Name:            "android-qa",
			PackageName:     "@linger/android-qa",
			Description:     "Verify Compose layouts, APK alignment, and unit test gates",
			ManifestVersion: "2.1.0",
			AccessScope:     "workspace",
			Availability:    "enabled",
			FileCount:       6,
			SizeBytes:       24576,
			CreatedAt:       now.Add(-48 * time.Hour),
			UpdatedAt:       now.Add(-2 * time.Hour),
		},
	}

	bindings := map[string][]api.AgentSkillBinding{}
	availability := map[string]api.TenantAgentAvailabilitySnapshot{}
	for i := range agents {
		ag := &agents[i]
		status := "ready"
		label := "Ready"
		var activeCount int64
		switch i {
		case 0:
			status = "working"
			label = "Triaging approvals"
			activeCount = 1
			ag.SkillBindings = []api.AgentSkillRegistration{
				{SkillID: manifests[0].SkillID, ManifestVersion: manifests[0].ManifestVersion, Enabled: true},
				{SkillID: manifests[1].SkillID, ManifestVersion: manifests[1].ManifestVersion, Enabled: true},
			}
		case 3:
			status = "busy"
			label = "Running Gradle build"
			activeCount = 1
			ag.SkillBindings = []api.AgentSkillRegistration{
				{SkillID: manifests[0].SkillID, ManifestVersion: manifests[0].ManifestVersion, Enabled: true},
				{SkillID: manifests[2].SkillID, ManifestVersion: manifests[2].ManifestVersion, Enabled: true},
			}
		default:
			ag.SkillBindings = []api.AgentSkillRegistration{}
		}

		for _, reg := range ag.SkillBindings {
			var skName string
			for _, m := range manifests {
				if m.SkillID == reg.SkillID {
					skName = m.Name
					break
				}
			}
			b := api.AgentSkillBinding{
				ID:             "bind_" + ag.Actor.ID + "_" + reg.SkillID,
				TenantID:       demoTenantID,
				AgentActorID:   ag.Actor.ID,
				BindingVersion: 1,
				Enabled:        reg.Enabled,
				Config:         map[string]any{},
				UpdatedAt:      now,
			}
			b.Skill.SkillID = reg.SkillID
			b.Skill.Name = skName
			b.Skill.ManifestVersion = reg.ManifestVersion
			bindings[ag.Actor.ID] = append(bindings[ag.Actor.ID], b)
		}

		availability[ag.Actor.ID] = api.TenantAgentAvailabilitySnapshot{
			ActorID: ag.Actor.ID,
			Availability: api.TenantAgentAvailability{
				Status:          status,
				Label:           label,
				ActiveTaskCount: activeCount,
			},
		}
	}

	const giB = int64(1024 * 1024 * 1024)
	macPlatform := "darwin-arm64"
	linuxPlatform := "linux-amd64"
	daemonVer := "0.4.2"
	capFour := 4
	availThree := 3
	capTwo := 2
	availTwo := 2
	lastSeen := now.Add(-15 * time.Second)
	rtVer := "1.4.0"

	computers := []api.LocalComputer{
		{
			ComputerID:        "comp_studio_mac",
			DisplayName:       "Studio Mac",
			Status:            "online",
			Platform:          &macPlatform,
			DaemonVersion:     &daemonVer,
			ActiveOperations:  1,
			Capacity:          &capFour,
			AvailableCapacity: &availThree,
			LastSeenAt:        &lastSeen,
			Runtimes: []api.LocalComputerRuntime{
				{Type: "pi", Status: "ready", Version: &rtVer, Models: []api.AgentModel{{ID: "localmodels/qwen3-4b:Q4_K_M", Label: "Qwen3 4B"}}},
				{Type: "claude", Status: "ready", Version: &rtVer, Models: []api.AgentModel{{ID: "claude-3-7-sonnet", Label: "Claude 3.7 Sonnet"}}},
				{Type: "codex", Status: "ready", Version: &rtVer, Models: []api.AgentModel{{ID: "gpt-5-codex", Label: "GPT-5 Codex"}}},
			},
			WorkspaceGrants: []api.LocalComputerWorkspaceGrant{
				{Path: "~/workspace/linger", Mode: "rw"},
			},
		},
		{
			ComputerID:        "comp_linux_box",
			DisplayName:       "Linux Build Box",
			Status:            "online",
			Platform:          &linuxPlatform,
			DaemonVersion:     &daemonVer,
			ActiveOperations:  0,
			Capacity:          &capTwo,
			AvailableCapacity: &availTwo,
			LastSeenAt:        &lastSeen,
			Runtimes: []api.LocalComputerRuntime{
				{Type: "pi", Status: "ready", Version: &rtVer, Models: []api.AgentModel{{ID: "localmodels/qwen3-4b:Q4_K_M", Label: "Qwen3 4B"}}},
			},
			WorkspaceGrants: []api.LocalComputerWorkspaceGrant{
				{Path: "/srv/builds/linger", Mode: "ro"},
			},
		},
	}

	compStatus := api.CompanionStatus{
		HostID:              demoHostID,
		HostName:            "Studio Mac",
		DesktopVersion:      "0.4.2",
		ComputerID:          "comp_studio_mac",
		DaemonConnection:    "connected",
		RuntimeState:        "running",
		ActiveOperations:    1,
		PreventSleep:        true,
		LocalServerPhase:    "ready",
		LocalModelsDegraded: false,
		ServerURLMode:       "local",
		DeviceID:            "dev_demo_pixel",
		PairedDevicesCount:  2,
	}

	compHealth := api.CompanionHealth{
		OK:             true,
		HostID:         demoHostID,
		HostName:       "Studio Mac",
		DesktopVersion: "0.4.2",
		DeviceID:       "dev_demo_pixel",
		ServerTimeMs:   now.UnixMilli(),
		UptimeSec:      14820,
		ActiveConnections: api.CompanionConnectionCounts{
			Total: 3,
			SSE:   2,
			WS:    1,
		},
		HerdrCoreAvailable:  true,
		WorkspacesAvailable: 2,
		HostTelemetry: api.CompanionHostTelemetry{
			Platform:         "darwin",
			Arch:             "arm64",
			Hostname:         "studio-mac.local",
			CPUCount:         12,
			LoadAvg1m:        1.84,
			LoadAvg5m:        1.62,
			LoadAvg15m:       1.45,
			MemoryTotalBytes: 36 * giB,
			MemoryUsedBytes:  18 * giB,
			MemoryFreeBytes:  18 * giB,
			UptimeSec:        86400,
		},
	}

	permissions := map[string]api.ComputerPermissionStatus{
		"comp_studio_mac": {
			Host:     "Studio Mac",
			Platform: "darwin",
			Subjects: []api.ComputerPermissionSubjectStatus{
				{
					Subject: "Linger Desktop",
					Permissions: []api.ComputerPermissionEntry{
						{ID: "screen_recording", State: "granted", Prompt: "available"},
						{ID: "accessibility", State: "denied", Prompt: "settings_only"},
						{ID: "automation", State: "denied", Prompt: "available"},
						{ID: "microphone", State: "granted", Prompt: "available"},
					},
				},
			},
		},
		"comp_linux_box": {
			Host:     "Linux Build Box",
			Platform: "linux",
			Subjects: []api.ComputerPermissionSubjectStatus{
				{
					Subject: "linger-daemon",
					Permissions: []api.ComputerPermissionEntry{
						{ID: "automation", State: "granted", Prompt: "available"},
					},
				},
			},
		},
	}

	appGrants := map[string][]api.LocalComputerAppGrant{
		"comp_studio_mac": {
			{
				ID:               "grant_xcode_1",
				ComputerID:       "comp_studio_mac",
				AgentActorID:     "act_ops",
				AgentDisplayName: "Release Ops",
				BundleID:         "com.apple.Terminal",
				AppName:          "Terminal",
				CreatedAt:        now.Add(-6 * time.Hour),
			},
			{
				ID:               "grant_figma_2",
				ComputerID:       "comp_studio_mac",
				AgentActorID:     "act_axolotl",
				AgentDisplayName: "Design Critic",
				BundleID:         "com.figma.Desktop",
				AppName:          "Figma",
				CreatedAt:        now.Add(-24 * time.Hour),
			},
		},
		"comp_linux_box": {},
	}

	chrome := "chrome"
	extName := "linger-extension"
	defaultProfile := "Default"
	browserMsg := "Connected to Chrome on Studio Mac"
	browsers := map[string]api.BrowserConnectionStatus{
		"comp_studio_mac": {
			Mode:               "extension",
			Platform:           "darwin",
			State:              "connected",
			Browser:            &chrome,
			Extension:          &extName,
			Profile:            &defaultProfile,
			Message:            &browserMsg,
			ConfiguredAt:       timePtr(now.Add(-2 * time.Hour)),
			VerifiedAt:         timePtr(now.Add(-5 * time.Minute)),
			PairingSupported:   true,
			ExtensionInstalled: true,
		},
		"comp_linux_box": {
			Mode:             "extension",
			Platform:         "linux",
			State:            "not_connected",
			Browser:          &chrome,
			Profile:          &defaultProfile,
			PairingSupported: true,
		},
	}

	poolID := "unified"
	canForceTrue := true
	shortfall2GiB := 2 * giB
	errDetail := "Insufficient free unified memory to load alongside Qwen3 4B."
	bpw45 := 4.5
	bpw48 := 4.8
	quality82 := 82
	quality89 := 89
	quality93 := 93
	prefill612 := float32(612.0)
	decode74 := float32(74.5)
	prefill310 := float32(310.0)
	decode34 := float32(34.2)
	estDecode21 := 21.8
	params4B := "4B"
	params14B := "14B"
	params30B := "30B"
	active3B := "3B"
	archDense := "dense"
	archMoE := "moe"
	quantK := "k-quant"
	quantFidelityHigh := "high"
	quantFidelityRef := "near_lossless"
	engineOmlx := "omlx"
	degradedTrue := true
	kvQ8 := "q8_0"
	kvQ4 := "q4_0"
	degradeReason := "stepped_down_context_for_headroom"

	macModels := api.LocalModelsView{
		Available: true,
		Computer: api.LocalModelsComputer{
			ComputerID:  "comp_studio_mac",
			DisplayName: "Studio Mac",
			Status:      "online",
			LastSeenAt:  &lastSeen,
		},
		Pools: []api.LocalModelPool{
			{
				ID:         poolID,
				Kind:       "unified",
				Label:      "Apple Unified Memory",
				TotalBytes: 24 * giB,
				UsedBytes:  14 * giB,
			},
		},
		Models: []api.LocalModelView{
			{
				Model: api.LocalModel{
					ID:                    "qwen3-4b:Q4_K_M",
					Name:                  "Qwen3 4B",
					Description:           "Fast general local assistant with low memory footprint.",
					Quant:                 "Q4_K_M",
					Fit:                   "comfortable",
					State:                 "loaded",
					Pool:                  &poolID,
					ContextTokens:         32768,
					DownloadBytes:         2_800_000_000,
					MemoryBytes:           4 * giB,
					Recommended:           true,
					Engine:                &engineOmlx,
					Architecture:          &archDense,
					Parameters:            &params4B,
					BitsPerWeight:         &bpw45,
					QuantMethod:           &quantK,
					QuantFidelity:         &quantFidelityHigh,
					Capabilities:          []string{"tool_use", "reasoning", "coding", "multilingual"},
					PromptTokensPerSecond: &prefill612,
					TokensPerSecond:       &decode74,
					QualityScore:          &quality82,
					Availability:          api.LocalModelAvailability{Downloadable: true},
					Storage: &api.LocalModelStorage{
						Dir:          "~/Library/Application Support/Linger/models/qwen3-4b",
						PrimaryPath:  "qwen3-4b-q4_k_m.gguf",
						DiskBytes:    2_800_000_000,
						FilesPresent: true,
					},
				},
				UsedBy: []api.LocalModelUser{
					{AgentID: "act_scout", Name: "Scout"},
				},
			},
			{
				Model: api.LocalModel{
					ID:                    "qwen3-14b:Q4_K_M",
					Name:                  "Qwen3 14B",
					Description:           "Balanced coding and reasoning model; fits when Qwen3 4B is unloaded.",
					Quant:                 "Q4_K_M",
					Fit:                   "tight",
					State:                 "idle",
					Pool:                  &poolID,
					ContextTokens:         32768,
					DownloadBytes:         9_100_000_000,
					MemoryBytes:           12 * giB,
					Engine:                &engineOmlx,
					Architecture:          &archDense,
					Parameters:            &params14B,
					BitsPerWeight:         &bpw48,
					QuantMethod:           &quantK,
					QuantFidelity:         &quantFidelityRef,
					Capabilities:          []string{"vision", "tool_use", "reasoning", "coding", "multilingual"},
					PromptTokensPerSecond: &prefill310,
					TokensPerSecond:       &decode34,
					QualityScore:          &quality89,
					Degraded:              &degradedTrue,
					RequestedPosture: &api.LocalModelPosture{
						ContextTokens: 65536,
						Slots:         4,
						KvCacheQuant:  &kvQ8,
					},
					EffectivePosture: &api.LocalModelPosture{
						ContextTokens: 32768,
						Slots:         2,
						KvCacheQuant:  &kvQ4,
					},
					DegradationReason: &degradeReason,
					Availability:      api.LocalModelAvailability{Downloadable: true},
					Storage: &api.LocalModelStorage{
						Dir:          "~/Library/Application Support/Linger/models/qwen3-14b",
						PrimaryPath:  "qwen3-14b-q4_k_m.gguf",
						DiskBytes:    9_100_000_000,
						FilesPresent: true,
					},
				},
			},
			{
				Model: api.LocalModel{
					ID:                       "qwen3-32b:Q4_K_M",
					Name:                     "Qwen3 32B",
					Description:              "High-capacity local reasoning model.",
					Quant:                    "Q4_K_M",
					Fit:                      "tight",
					State:                    "absent",
					Pool:                     &poolID,
					ContextTokens:            32768,
					DownloadBytes:            19_800_000_000,
					MemoryBytes:              22 * giB,
					Architecture:             &archMoE,
					Parameters:               &params30B,
					ActiveParameters:         &active3B,
					BitsPerWeight:            &bpw45,
					Capabilities:             []string{"tool_use", "reasoning", "coding", "multilingual"},
					EstimatedTokensPerSecond: &estDecode21,
					QualityScore:             &quality93,
					Availability:             api.LocalModelAvailability{Downloadable: true},
				},
			},
			{
				Model: api.LocalModel{
					ID:            "deepseek-r1-8b:Q4_K_M",
					Name:          "DeepSeek R1 8B",
					Description:   "Compact chain-of-thought local model.",
					Quant:         "Q4_K_M",
					Fit:           "tight",
					State:         "failed",
					Pool:          &poolID,
					ContextTokens: 16384,
					DownloadBytes: 5_200_000_000,
					MemoryBytes:   12 * giB,
					Availability:  api.LocalModelAvailability{Downloadable: true},
					Storage: &api.LocalModelStorage{
						Dir:          "~/Library/Application Support/Linger/models/deepseek-r1-8b",
						PrimaryPath:  "deepseek-r1-8b-q4_k_m.gguf",
						DiskBytes:    5_200_000_000,
						FilesPresent: true,
					},
					Error: &api.LocalModelError{
						Code:           "LOCAL_MODEL_NO_ROOM",
						Detail:         &errDetail,
						Pool:           &poolID,
						ShortfallBytes: &shortfall2GiB,
						CanForce:       &canForceTrue,
					},
				},
			},
		},
		ObservedAt:    &now,
		ViewerIsOwner: true,
	}

	linuxPoolID := "system_ram"
	linuxModels := api.LocalModelsView{
		Available: true,
		Computer: api.LocalModelsComputer{
			ComputerID:  "comp_linux_box",
			DisplayName: "Linux Build Box",
			Status:      "online",
			LastSeenAt:  &lastSeen,
		},
		Pools: []api.LocalModelPool{
			{
				ID:         linuxPoolID,
				Kind:       "ram",
				Label:      "System RAM",
				TotalBytes: 32 * giB,
				UsedBytes:  8 * giB,
			},
		},
		Models: []api.LocalModelView{
			{
				Model: api.LocalModel{
					ID:            "qwen3-4b:Q4_K_M",
					Name:          "Qwen3 4B",
					Description:   "Fast local model for headless CI verification.",
					Quant:         "Q4_K_M",
					Fit:           "comfortable",
					State:         "idle",
					Pool:          &linuxPoolID,
					ContextTokens: 32768,
					DownloadBytes: 2_800_000_000,
					MemoryBytes:   4 * giB,
					Availability:  api.LocalModelAvailability{Downloadable: true},
					Storage: &api.LocalModelStorage{
						Dir:          "/var/lib/linger/models/qwen3-4b",
						PrimaryPath:  "qwen3-4b-q4_k_m.gguf",
						DiskBytes:    2_800_000_000,
						FilesPresent: true,
					},
				},
			},
		},
		ObservedAt:    &now,
		ViewerIsOwner: true,
	}

	defaultByokBase := "https://api.openai.com"
	defaultByokPath := "/v1"
	defaultByokEp := "/chat/completions"
	defaultByokProto := "openai-chat"
	defaultByokModel := "gpt-4o-mini"

	modelSources := map[string]api.ModelSourceView{
		"comp_studio_mac": {
			ComputerID:    "comp_studio_mac",
			Online:        true,
			ViewerIsOwner: true,
			Status: &api.ModelSourceStatus{
				Mode:         "local",
				Runtime:      "pi",
				RuntimeModel: "localmodels/qwen3-4b:Q4_K_M",
				Byok: api.ByokSummary{
					Configured: false,
					KeySaved:   false,
					BaseURL:    &defaultByokBase,
					Path:       &defaultByokPath,
					Endpoint:   &defaultByokEp,
					Protocol:   &defaultByokProto,
					ModelID:    &defaultByokModel,
				},
			},
		},
		"comp_linux_box": {
			ComputerID:    "comp_linux_box",
			Online:        true,
			ViewerIsOwner: true,
			Status: &api.ModelSourceStatus{
				Mode:         "subscription",
				Runtime:      "claude",
				RuntimeModel: "claude-3-7-sonnet",
				Byok: api.ByokSummary{
					Configured: false,
					KeySaved:   false,
					BaseURL:    &defaultByokBase,
					Path:       &defaultByokPath,
					Endpoint:   &defaultByokEp,
					Protocol:   &defaultByokProto,
					ModelID:    &defaultByokModel,
				},
			},
		},
	}

	return &opsDemoState{
		seq:             100,
		agents:          agents,
		availability:    availability,
		skillManifests:  manifests,
		skillBindings:   bindings,
		computers:       computers,
		companionStatus: compStatus,
		companionHealth: compHealth,
		permissions:     permissions,
		appGrants:       appGrants,
		browsers:        browsers,
		localModels: map[string]api.LocalModelsView{
			"comp_studio_mac": macModels,
			"comp_linux_box":  linuxModels,
		},
		modelSources: modelSources,
	}
}

func (s *opsDemoState) listAgents() OpsAgentsListDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	agents := cloneTenantAgents(s.agents)
	avail := make(map[string]api.TenantAgentAvailabilitySnapshot, len(s.availability))
	for k, v := range s.availability {
		avail[k] = v
	}
	manifests := slices.Clone(s.skillManifests)
	return OpsAgentsListDTO{
		Agents:            agents,
		AgentAvailability: avail,
		SkillManifests:    manifests,
		ActorAvatars:      BuildActorAvatarMap(agents, nil, nil, nil),
		Demo:              true,
	}
}

func (s *opsDemoState) createAgent(name, desc, instr, model, effort, agentType, avatarKey string) api.TenantAgent {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	now := time.Now().UTC()
	id := fmt.Sprintf("act_demo_%d", s.seq)
	if agentType == "" {
		agentType = "specialist"
	}
	var avatarPtr *string
	if avatarKey != "" {
		k := avatarKey
		avatarPtr = &k
	}
	var effortPtr *string
	if effort != "" {
		e := effort
		effortPtr = &e
	}
	ag := api.TenantAgent{
		Actor: api.Actor{
			ID:          id,
			TenantID:    demoTenantID,
			Kind:        "agent",
			DisplayName: name,
			CreatedAt:   now,
		},
		AgentManagementID:     "mgmt_" + id,
		AgentType:             agentType,
		AvatarKey:             avatarPtr,
		ConfigurationRevision: 1,
		Description:           desc,
		Instructions:          instr,
		Runtime: api.AgentRuntimeConfig{
			Model:           model,
			ReasoningEffort: effortPtr,
		},
		SkillBindings: []api.AgentSkillRegistration{},
		CreatedBy:     api.ActorRef{ID: "act_alex", TenantID: demoTenantID, Kind: "human", DisplayName: "Alex"},
		CreatedAt:     now,
		UpdatedAt:     now,
	}
	s.agents = append(s.agents, ag)
	s.availability[id] = api.TenantAgentAvailabilitySnapshot{
		ActorID: id,
		Availability: api.TenantAgentAvailability{
			Status: "ready",
			Label:  "Ready",
		},
	}
	return cloneTenantAgent(ag)
}

func (s *opsDemoState) updateAgent(agentID, name, desc, instr, model, effort string) (api.TenantAgent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.agents {
		if s.agents[i].Actor.ID == agentID || s.agents[i].AgentManagementID == agentID {
			s.agents[i].Actor.DisplayName = name
			s.agents[i].Description = desc
			s.agents[i].Instructions = instr
			if model != "" {
				s.agents[i].Runtime.Model = model
			}
			if effort != "" {
				e := effort
				s.agents[i].Runtime.ReasoningEffort = &e
			}
			s.agents[i].ConfigurationRevision++
			s.agents[i].UpdatedAt = time.Now().UTC()
			return cloneTenantAgent(s.agents[i]), nil
		}
	}
	return api.TenantAgent{}, fmt.Errorf("corebridge: demo agent %q not found", agentID)
}

func (s *opsDemoState) updateAgentAvatar(agentID, avatarKey string, avatarImage *string) (api.TenantAgent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.agents {
		if s.agents[i].Actor.ID == agentID || s.agents[i].AgentManagementID == agentID {
			k := avatarKey
			s.agents[i].AvatarKey = &k
			if avatarImage != nil {
				if *avatarImage == "" {
					s.agents[i].AvatarImageURL = nil
				} else {
					img := *avatarImage
					s.agents[i].AvatarImageURL = &img
				}
			}
			s.agents[i].UpdatedAt = time.Now().UTC()
			return cloneTenantAgent(s.agents[i]), nil
		}
	}
	return api.TenantAgent{}, fmt.Errorf("corebridge: demo agent %q not found", agentID)
}

func (s *opsDemoState) deleteAgent(agentID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	next := make([]api.TenantAgent, 0, len(s.agents))
	for _, ag := range s.agents {
		if ag.Actor.ID == agentID || ag.AgentManagementID == agentID {
			found = true
			delete(s.availability, ag.Actor.ID)
			delete(s.skillBindings, ag.Actor.ID)
			continue
		}
		next = append(next, ag)
	}
	if !found {
		return fmt.Errorf("corebridge: demo agent %q not found", agentID)
	}
	s.agents = next
	return nil
}

func (s *opsDemoState) listAgentSkills(agentID string) ([]api.AgentSkillBinding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for _, ag := range s.agents {
		if ag.Actor.ID == agentID {
			found = true
			break
		}
	}
	if !found {
		return nil, fmt.Errorf("corebridge: demo agent %q not found", agentID)
	}
	return slices.Clone(s.skillBindings[agentID]), nil
}

func (s *opsDemoState) setAgentSkill(agentID, skillID string, enabled bool, manifestVer string, expectedVer int64, cfg map[string]any) ([]api.AgentSkillBinding, *api.TenantAgent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	agIdx := -1
	for i := range s.agents {
		if s.agents[i].Actor.ID == agentID {
			agIdx = i
			break
		}
	}
	if agIdx < 0 {
		return nil, nil, fmt.Errorf("corebridge: demo agent %q not found", agentID)
	}

	var skName string
	for _, m := range s.skillManifests {
		if m.SkillID == skillID {
			skName = m.Name
			if manifestVer == "" {
				manifestVer = m.ManifestVersion
			}
			break
		}
	}
	if manifestVer == "" {
		manifestVer = "1.0.0"
	}

	cur := s.skillBindings[agentID]
	if enabled {
		updated := false
		for i := range cur {
			if cur[i].Skill.SkillID == skillID {
				cur[i].Enabled = true
				cur[i].BindingVersion = max(cur[i].BindingVersion, expectedVer) + 1
				cur[i].Skill.ManifestVersion = manifestVer
				if cfg != nil {
					cur[i].Config = cfg
				}
				cur[i].UpdatedAt = time.Now().UTC()
				updated = true
				break
			}
		}
		if !updated {
			b := api.AgentSkillBinding{
				ID:             "bind_" + agentID + "_" + skillID,
				TenantID:       demoTenantID,
				AgentActorID:   agentID,
				BindingVersion: expectedVer + 1,
				Enabled:        true,
				Config:         cfg,
				UpdatedAt:      time.Now().UTC(),
			}
			if b.Config == nil {
				b.Config = map[string]any{}
			}
			b.Skill.SkillID = skillID
			b.Skill.Name = skName
			b.Skill.ManifestVersion = manifestVer
			cur = append(cur, b)
		}
	} else {
		filtered := make([]api.AgentSkillBinding, 0, len(cur))
		for _, b := range cur {
			if b.Skill.SkillID != skillID {
				filtered = append(filtered, b)
			}
		}
		cur = filtered
	}
	s.skillBindings[agentID] = cur

	regs := make([]api.AgentSkillRegistration, 0, len(cur))
	for _, b := range cur {
		if b.Enabled {
			regs = append(regs, api.AgentSkillRegistration{
				SkillID:         b.Skill.SkillID,
				ManifestVersion: b.Skill.ManifestVersion,
				Enabled:         true,
			})
		}
	}
	s.agents[agIdx].SkillBindings = regs
	agCopy := cloneTenantAgent(s.agents[agIdx])
	return slices.Clone(cur), &agCopy, nil
}

func (s *opsDemoState) computeSnapshot(requestedID string) OpsComputeSnapshotDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	comps := slices.Clone(s.computers)
	selected := resolveSelectedComputerID(requestedID, comps, nil)
	var lmPtr *api.LocalModelsView
	if lm, ok := s.localModels[selected]; ok {
		cp := cloneLocalModelsView(lm)
		lmPtr = &cp
	}
	var msPtr *api.ModelSourceView
	if ms, ok := s.modelSources[selected]; ok {
		cp := cloneModelSourceView(ms)
		msPtr = &cp
	}
	cs := s.companionStatus
	ch := s.companionHealth
	return OpsComputeSnapshotDTO{
		Computers:          comps,
		SelectedComputerID: selected,
		LocalModels:        lmPtr,
		ModelSource:        msPtr,
		SystemTelemetry:    demoSystemTelemetry(selected),
		UsageSummary:       demoUsageSummary("7d"),
		CompanionStatus:    &cs,
		CompanionHealth:    &ch,
		RTTMs:              12,
		Demo:               true,
	}
}

func (s *opsDemoState) getPermissions(computerID string) (api.ComputerPermissionStatus, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, ok := s.permissions[computerID]
	if !ok {
		return api.ComputerPermissionStatus{}, fmt.Errorf("corebridge: demo computer %q not found", computerID)
	}
	return clonePermissionStatus(st), nil
}

func (s *opsDemoState) actOnPermission(computerID, subject, permission, action string) (api.ComputerPermissionStatus, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st, ok := s.permissions[computerID]
	if !ok {
		return api.ComputerPermissionStatus{}, fmt.Errorf("corebridge: demo computer %q not found", computerID)
	}
	for i := range st.Subjects {
		if st.Subjects[i].Subject != subject {
			continue
		}
		for j := range st.Subjects[i].Permissions {
			p := &st.Subjects[i].Permissions[j]
			if permission != "" && p.ID != permission {
				continue
			}
			switch action {
			case "prompt", "open_settings":
				p.State = "granted"
			case "relaunch":
				p.RelaunchRequired = false
			}
		}
	}
	s.permissions[computerID] = st
	return clonePermissionStatus(st), nil
}

func (s *opsDemoState) listAppGrants(computerID string) []api.LocalComputerAppGrant {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.appGrants[computerID])
}

func (s *opsDemoState) revokeAppGrant(computerID, grantID string) []api.LocalComputerAppGrant {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.appGrants[computerID]
	next := make([]api.LocalComputerAppGrant, 0, len(cur))
	for _, g := range cur {
		if g.ID != grantID {
			next = append(next, g)
		}
	}
	s.appGrants[computerID] = next
	return slices.Clone(next)
}

func (s *opsDemoState) getBrowser(computerID string) api.BrowserConnectionStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st, ok := s.browsers[computerID]; ok {
		return cloneBrowserStatus(st)
	}
	return api.BrowserConnectionStatus{Mode: "extension", State: "not_connected", PairingSupported: true}
}

func (s *opsDemoState) startBrowserPairing(computerID, profile string) api.BrowserConnectionStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.browsers[computerID]
	if st.Mode == "" {
		st.Mode = "extension"
		st.Platform = "darwin"
		st.PairingSupported = true
	}
	if profile != "" {
		st.Profile = strPtr(profile)
	}
	code := "4829"
	reqID := fmt.Sprintf("pair_%d", time.Now().Unix())
	exp := time.Now().UTC().Add(5 * time.Minute)
	st.State = "not_connected"
	st.Pairing = &api.BrowserPairingState{
		State:     "pending",
		RequestID: &reqID,
		Code:      &code,
		ExpiresAt: &exp,
	}
	st.Message = strPtr("Enter pairing code 4829 in Chrome to finish linking.")
	s.browsers[computerID] = st
	return cloneBrowserStatus(st)
}

func (s *opsDemoState) cancelBrowserPairing(computerID string) api.BrowserConnectionStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.browsers[computerID]
	st.Pairing = nil
	st.Message = strPtr("Browser pairing canceled.")
	s.browsers[computerID] = st
	return cloneBrowserStatus(st)
}

func (s *opsDemoState) connectBrowser(computerID, profile string) api.BrowserConnectionStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.browsers[computerID]
	if st.Mode == "" {
		st.Mode = "extension"
		st.Platform = "darwin"
		st.PairingSupported = true
	}
	if profile != "" {
		st.Profile = strPtr(profile)
	}
	now := time.Now().UTC()
	st.State = "connected"
	st.Extension = strPtr("playwright")
	st.ExtensionInstalled = true
	st.Pairing = nil
	st.ConfiguredAt = &now
	st.VerifiedAt = &now
	st.Message = strPtr("Connected via Playwright extension token.")
	s.browsers[computerID] = st
	return cloneBrowserStatus(st)
}

func (s *opsDemoState) disconnectBrowser(computerID string) api.BrowserConnectionStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.browsers[computerID]
	st.State = "not_connected"
	st.Pairing = nil
	st.VerifiedAt = nil
	st.Message = strPtr("Browser connection disconnected.")
	s.browsers[computerID] = st
	return cloneBrowserStatus(st)
}

func (s *opsDemoState) scanSkills(computerID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	const localSkillID = "skill.local-terminal-audit"
	exists := false
	for _, m := range s.skillManifests {
		if m.SkillID == localSkillID {
			exists = true
			break
		}
	}
	if !exists {
		now := time.Now().UTC()
		s.skillManifests = append(s.skillManifests, api.SkillManifest{
			SkillID:         localSkillID,
			TenantID:        demoTenantID,
			Name:            "local-terminal-audit",
			PackageName:     "@local/terminal-audit",
			Description:     "Discovered on " + computerID + ": inspect local build logs",
			ManifestVersion: "0.9.0",
			AccessScope:     "computer",
			Availability:    "enabled",
			FileCount:       2,
			SizeBytes:       6144,
			CreatedAt:       now,
			UpdatedAt:       now,
		})
	}
	return len(s.skillManifests)
}

func (s *opsDemoState) removeComputer(computerID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	next := make([]api.LocalComputer, 0, len(s.computers))
	for _, c := range s.computers {
		if c.ComputerID == computerID {
			found = true
			continue
		}
		next = append(next, c)
	}
	if !found {
		return fmt.Errorf("corebridge: demo computer %q not found", computerID)
	}
	s.computers = next
	delete(s.localModels, computerID)
	delete(s.modelSources, computerID)
	delete(s.permissions, computerID)
	delete(s.appGrants, computerID)
	delete(s.browsers, computerID)
	return nil
}

func (s *opsDemoState) actOnModel(computerID, modelID, action string, unloadFirst []string, force bool) (OpsLocalModelActionResultDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	lm, ok := s.localModels[computerID]
	if !ok {
		return OpsLocalModelActionResultDTO{}, fmt.Errorf("corebridge: demo computer %q not found", computerID)
	}

	targetIdx := -1
	for i := range lm.Models {
		if lm.Models[i].Model.ID == modelID {
			targetIdx = i
			break
		}
	}
	if targetIdx < 0 {
		return OpsLocalModelActionResultDTO{}, fmt.Errorf("corebridge: demo model %q not found", modelID)
	}

	// Calculate freed bytes if unloadFirst models are unloaded first.
	var pendingFreeBytes int64
	unloadSet := make(map[string]bool, len(unloadFirst))
	for _, u := range unloadFirst {
		unloadSet[u] = true
	}
	for _, mv := range lm.Models {
		if unloadSet[mv.Model.ID] && mv.Model.State == "loaded" {
			pendingFreeBytes += mv.Model.MemoryBytes
		}
	}

	if action == "load" && !force && len(lm.Pools) > 0 {
		pool := lm.Pools[0]
		freeBytes := max(int64(0), pool.TotalBytes-pool.UsedBytes) + pendingFreeBytes
		needBytes := lm.Models[targetIdx].Model.MemoryBytes
		if needBytes > freeBytes {
			loadedIDs := []string{}
			loadedNames := []string{}
			for _, mv := range lm.Models {
				if mv.Model.State == "loaded" {
					loadedIDs = append(loadedIDs, mv.Model.ID)
					loadedNames = append(loadedNames, mv.Model.Name)
				}
			}
			shortfall := needBytes - freeBytes
			lmCopy := cloneLocalModelsView(lm)
			return OpsLocalModelActionResultDTO{
				Accepted:    false,
				ComputerID:  computerID,
				ModelID:     modelID,
				Action:      action,
				LocalModels: &lmCopy,
				Conflict: &OpsLocalModelConflictDTO{
					Code:             "LOCAL_MODEL_NO_ROOM",
					Message:          "Not enough free memory to load model without unloading or forcing.",
					Pool:             pool.ID,
					NeedBytes:        needBytes,
					FreeBytes:        freeBytes,
					ShortfallBytes:   shortfall,
					CanForce:         true,
					LoadedModelIDs:   loadedIDs,
					LoadedModelNames: loadedNames,
				},
				Demo: true,
			}, nil
		}
	}

	// Perform requested unloads first.
	for i := range lm.Models {
		m := &lm.Models[i].Model
		if unloadSet[m.ID] && m.State == "loaded" {
			m.State = "idle"
			fFalse := false
			m.Forced = &fFalse
			if len(lm.Pools) > 0 {
				lm.Pools[0].UsedBytes = max(int64(0), lm.Pools[0].UsedBytes-m.MemoryBytes)
			}
		}
	}

	target := &lm.Models[targetIdx].Model
	switch action {
	case "download":
		target.State = "downloading"
		target.Error = nil
		target.Download = &api.LocalModelDownloadProgress{
			DoneBytes:  target.DownloadBytes / 2,
			TotalBytes: target.DownloadBytes,
			Step:       "downloading",
		}
	case "cancel":
		target.State = "absent"
		target.Download = nil
		target.Error = nil
	case "load":
		wasLoaded := target.State == "loaded"
		target.State = "loaded"
		target.Error = nil
		target.Download = nil
		fVal := force
		target.Forced = &fVal
		if !wasLoaded && len(lm.Pools) > 0 {
			lm.Pools[0].UsedBytes = min(lm.Pools[0].TotalBytes, lm.Pools[0].UsedBytes+target.MemoryBytes)
		}
	case "unload":
		if target.State == "loaded" && len(lm.Pools) > 0 {
			lm.Pools[0].UsedBytes = max(int64(0), lm.Pools[0].UsedBytes-target.MemoryBytes)
		}
		target.State = "idle"
		fFalse := false
		target.Forced = &fFalse
	case "remove":
		if target.State == "loaded" && len(lm.Pools) > 0 {
			lm.Pools[0].UsedBytes = max(int64(0), lm.Pools[0].UsedBytes-target.MemoryBytes)
		}
		target.State = "absent"
		target.Download = nil
		target.Storage = nil
		target.Error = nil
		target.Forced = nil
	}

	now := time.Now().UTC()
	lm.ObservedAt = &now
	s.localModels[computerID] = lm
	lmCopy := cloneLocalModelsView(lm)
	return OpsLocalModelActionResultDTO{
		Accepted:    true,
		ComputerID:  computerID,
		ModelID:     modelID,
		Action:      action,
		LocalModels: &lmCopy,
		Demo:        true,
	}, nil
}

func (s *opsDemoState) recheckModels(computerID string) *api.LocalModelsView {
	s.mu.Lock()
	defer s.mu.Unlock()
	lm, ok := s.localModels[computerID]
	if !ok {
		return nil
	}
	now := time.Now().UTC()
	lm.ObservedAt = &now
	s.localModels[computerID] = lm
	cp := cloneLocalModelsView(lm)
	return &cp
}

func (s *opsDemoState) switchModelSource(computerID string, req api.ModelSourceSwitchRequest) api.ModelSourceView {
	s.mu.Lock()
	defer s.mu.Unlock()
	ms, ok := s.modelSources[computerID]
	if !ok {
		ms = api.ModelSourceView{
			ComputerID:    computerID,
			Online:        true,
			ViewerIsOwner: true,
			Status:        &api.ModelSourceStatus{},
		}
	}
	if ms.Status == nil {
		ms.Status = &api.ModelSourceStatus{}
	}
	ms.Status.Mode = req.Mode
	if req.Runtime != nil {
		ms.Status.Runtime = *req.Runtime
	} else if ms.Status.Runtime == "" {
		ms.Status.Runtime = "pi"
	}
	switch req.Mode {
	case "local":
		if req.LocalModelID != nil && *req.LocalModelID != "" {
			ms.Status.RuntimeModel = *req.LocalModelID
		} else {
			ms.Status.RuntimeModel = "localmodels/qwen3-4b:Q4_K_M"
		}
	case "subscription":
		if ms.Status.Runtime == "codex" {
			ms.Status.RuntimeModel = "gpt-5-codex"
		} else {
			ms.Status.Runtime = "claude"
			ms.Status.RuntimeModel = "claude-3-7-sonnet"
		}
	case "byok":
		if req.Byok != nil {
			ms.Status.RuntimeModel = req.Byok.ModelID
			keySaved := ms.Status.Byok.KeySaved
			if req.Byok.APIKey != nil && *req.Byok.APIKey != "" {
				keySaved = true
			}
			ms.Status.Byok = api.ByokSummary{
				Configured:    true,
				KeySaved:      keySaved,
				BaseURL:       strPtr(req.Byok.BaseURL),
				Path:          strPtr(req.Byok.Path),
				Endpoint:      strPtr(req.Byok.Endpoint),
				Protocol:      strPtr(req.Byok.Protocol),
				ModelID:       strPtr(req.Byok.ModelID),
				ContextWindow: req.Byok.ContextWindow,
			}
		}
	}
	s.modelSources[computerID] = ms
	return cloneModelSourceView(ms)
}

func (s *opsDemoState) testModelSource(byok api.ByokInput) api.ByokTestResult {
	return api.ByokTestResult{
		Ok:            true,
		ModelID:       byok.ModelID,
		Protocol:      byok.Protocol,
		URL:           strings.TrimRight(byok.BaseURL, "/") + byok.Path + byok.Endpoint,
		ContextWindow: 128000,
	}
}

func (s *opsDemoState) listByokModels(byok api.ByokInput) api.ByokModelList {
	ctx128 := 128000
	ctx200 := 200000
	ctx64 := 64000
	return api.ByokModelList{
		URL: strings.TrimRight(byok.BaseURL, "/") + byok.Path + "/models",
		Models: []api.ByokModel{
			{ID: "gpt-4o-mini", Name: strPtr("GPT-4o Mini"), ContextWindow: &ctx128},
			{ID: "claude-3-7-sonnet", Name: strPtr("Claude 3.7 Sonnet"), ContextWindow: &ctx200},
			{ID: "deepseek-reasoner", Name: strPtr("DeepSeek Reasoner"), ContextWindow: &ctx64},
			{ID: "qwen-max", Name: strPtr("Qwen Max"), ContextWindow: &ctx128},
		},
	}
}

// --- Deep Clone Helpers for Race-Free Demo Snapshots ---

func cloneTenantAgent(ag api.TenantAgent) api.TenantAgent {
	ag.SkillBindings = slices.Clone(ag.SkillBindings)
	return ag
}

func cloneTenantAgents(in []api.TenantAgent) []api.TenantAgent {
	out := make([]api.TenantAgent, len(in))
	for i := range in {
		out[i] = cloneTenantAgent(in[i])
	}
	return out
}

func clonePermissionStatus(st api.ComputerPermissionStatus) api.ComputerPermissionStatus {
	out := st
	out.Subjects = make([]api.ComputerPermissionSubjectStatus, len(st.Subjects))
	for i, subj := range st.Subjects {
		out.Subjects[i] = api.ComputerPermissionSubjectStatus{
			Subject:     subj.Subject,
			Permissions: slices.Clone(subj.Permissions),
		}
	}
	return out
}

func cloneBrowserStatus(st api.BrowserConnectionStatus) api.BrowserConnectionStatus {
	out := st
	if st.Pairing != nil {
		p := *st.Pairing
		out.Pairing = &p
	}
	return out
}

func cloneLocalModelsView(in api.LocalModelsView) api.LocalModelsView {
	out := in
	out.Pools = slices.Clone(in.Pools)
	out.Models = make([]api.LocalModelView, len(in.Models))
	for i, mv := range in.Models {
		cp := mv
		cp.UsedBy = slices.Clone(mv.UsedBy)
		cp.Model.Capabilities = slices.Clone(mv.Model.Capabilities)
		if mv.Model.Download != nil {
			dl := *mv.Model.Download
			cp.Model.Download = &dl
		}
		if mv.Model.Error != nil {
			e := *mv.Model.Error
			cp.Model.Error = &e
		}
		if mv.Model.Storage != nil {
			st := *mv.Model.Storage
			st.Files = slices.Clone(mv.Model.Storage.Files)
			cp.Model.Storage = &st
		}
		out.Models[i] = cp
	}
	return out
}

func cloneModelSourceView(in api.ModelSourceView) api.ModelSourceView {
	out := in
	if in.Status != nil {
		st := *in.Status
		out.Status = &st
	}
	return out
}

// Compile-time check that state.Snapshot stays imported cleanly when needed.
var _ state.Snapshot
