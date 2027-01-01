package agentregistry

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var (
	// ErrInvalidModelTarget reports a requested Runtime model that is invalid or
	// absent from the Computer's advertised model catalog for that Runtime.
	ErrInvalidModelTarget = errors.New("model is not available for the selected Runtime")
	// ErrInvalidReasoningEffort reports a requested thinking effort that is
	// malformed or unsupported by the selected model.
	ErrInvalidReasoningEffort = errors.New("reasoning_effort is not supported for the selected model")
)

// defaultLocalRuntimeModels stands in for a Runtime diagnostic that reported
// no model catalog of its own; the Runtime then uses its host default model.
var defaultLocalRuntimeModels = map[string]httpapi.AgentModel{
	"claude":      {Id: "claude-default", Label: "Claude default"},
	"codex":       {Id: "codex-default", Label: "Codex default"},
	"pi":          {Id: "pi-default", Label: "Pi default"},
	"antigravity": {Id: "antigravity-default", Label: "Antigravity default"},
	"gemini":      {Id: "gemini-default", Label: "Gemini default"},
	"cursor":      {Id: "cursor-default", Label: "Cursor default"},
	"opencode":    {Id: "opencode-default", Label: "OpenCode default"},
	"hermes":      {Id: "hermes-default", Label: "Hermes default"},
	"dsh":         {Id: "dsh-default", Label: "DeepSeek Harness default"},
	"acp":         {Id: "acp-default", Label: "ACP default"},
}

type storedRuntimeDiagnostic struct {
	Type                     string `json:"type"`
	Status                   string `json:"status"`
	Version                  string `json:"version"`
	AvailableVersion         string `json:"available_version"`
	AccountEmail             string `json:"account_email"`
	ExecutableOverride       string `json:"executable_override"`
	ExecutableOverrideSource string `json:"executable_override_source"`
	Error                    *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
	Models *[]struct {
		ID                     string   `json:"id"`
		Label                  string   `json:"label"`
		AllowedReasoningEffort []string `json:"allowed_reasoning_effort"`
		DefaultReasoningEffort string   `json:"default_reasoning_effort"`
		IsDefault              bool     `json:"is_default"`
		ContextWindow          int64    `json:"context_window"`
		Link                   string   `json:"link"`
	} `json:"models"`
	ModelCatalogError json.RawMessage                    `json:"model_catalog_error"`
	Preferred         bool                               `json:"preferred"`
	Health            *storedRuntimeHealth               `json:"health"`
	AvailableCommands []agentruntimestate.RuntimeCommand `json:"available_commands"`
}

type storedRuntimeHealth struct {
	OverallState    string                         `json:"overall_state"`
	Trigger         string                         `json:"trigger"`
	Model           storedRuntimeHealthObservation `json:"model"`
	Communication   storedRuntimeHealthObservation `json:"communication"`
	Execution       storedRuntimeHealthObservation `json:"execution"`
	Files           storedRuntimeHealthObservation `json:"files"`
	Permissions     storedRuntimeHealthObservation `json:"permissions"`
	SandboxPassport json.RawMessage                `json:"sandbox_passport,omitempty"`
}

type storedSandboxPassport struct {
	Backend             string   `json:"backend"`
	Enforced            bool     `json:"enforced"`
	ReadOnlySweep       bool     `json:"read_only_sweep"`
	NetworkMode         string   `json:"network_mode"`
	WritableScopeLabels []string `json:"writable_scope_labels"`
	DeniedCategories    []string `json:"denied_categories"`
	GitGatewayRepos     []string `json:"git_gateway_repos"`
	DegradedReason      string   `json:"degraded_reason"`
}

type storedRuntimeHealthObservation struct {
	State         string `json:"state"`
	Evidence      string `json:"evidence"`
	FailureReason string `json:"failure_reason"`
	Next          string `json:"next"`
}

type storedWorkspaceGrant struct {
	GrantID  string  `json:"grant_id"`
	TenantID string  `json:"tenant_id"`
	Scope    string  `json:"scope"`
	Label    *string `json:"label"`
	Mode     string  `json:"mode"`
}

const localComputerModelSnapshotBatchSize = 500

func loadLocalComputerModelSnapshots(ctx context.Context, queries *store.Queries, computerIDs []string) (map[string][]byte, error) {
	if len(computerIDs) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(computerIDs))
	unique := make([]string, 0, len(computerIDs))
	for _, id := range computerIDs {
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return nil, nil
	}
	snapshots := make(map[string][]byte, len(unique))
	for start := 0; start < len(unique); start += localComputerModelSnapshotBatchSize {
		end := min(start+localComputerModelSnapshotBatchSize, len(unique))
		rows, err := queries.ListLocalComputerModelSnapshotsByComputerIDs(ctx, unique[start:end])
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			snapshots[row.ComputerID] = row.Snapshot
		}
	}
	return snapshots, nil
}

// listOwnedLocalComputers projects the owner's Computers from what the Runner
// Gateway recorded at hello and heartbeat. An offline Computer keeps its last
// reported Runtimes and models so an Agent can be placed on it. A Computer
// without an owner-scoped workspace grant in this Tenant is not listed.
func listOwnedLocalComputers(ctx context.Context, queries *store.Queries, tenantID, ownerActorID string, now time.Time) ([]httpapi.LocalComputer, error) {
	rows, err := queries.ListOwnedLocalComputers(ctx, store.ListOwnedLocalComputersParams{TenantID: tenantID, OwnerActorID: ownerActorID})
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return []httpapi.LocalComputer{}, nil
	}
	computerIDs := make([]string, 0, len(rows))
	for _, row := range rows {
		computerIDs = append(computerIDs, row.ComputerID)
	}
	snapshotsByComputer, err := loadLocalComputerModelSnapshots(ctx, queries, computerIDs)
	if err != nil {
		return nil, err
	}
	items := make([]httpapi.LocalComputer, 0, len(rows))
	for _, row := range rows {
		item, listed, err := projectStoredLocalComputerWithGrantsAndSnapshot(row, tenantID, now, true, snapshotsByComputer[row.ComputerID])
		if err != nil {
			return nil, err
		}
		if listed {
			items = append(items, item)
		}
	}
	return items, nil
}

func projectStoredLocalComputer(row store.RuntimeLocalComputer, tenantID string, now time.Time) (httpapi.LocalComputer, bool, error) {
	item, listed, err := projectStoredLocalComputerWithGrantsAndSnapshot(row, tenantID, now, true, nil)
	if err != nil || !listed {
		return httpapi.LocalComputer{}, false, err
	}
	return item, true, nil
}

// projectStoredLocalComputerForPlacement projects a Computer even when it has
// no owner-scoped workspace grant in tenantID yet, so Another Me placement
// diagnostics can distinguish a missing writable grant from an offline or
// unlisted Computer.
func projectStoredLocalComputerForPlacement(row store.RuntimeLocalComputer, tenantID string, now time.Time) (httpapi.LocalComputer, error) {
	item, _, err := projectStoredLocalComputerWithGrantsAndSnapshot(row, tenantID, now, false, nil)
	return item, err
}

func projectStoredLocalComputerWithGrantsAndSnapshot(row store.RuntimeLocalComputer, tenantID string, now time.Time, requireGrant bool, localSnapshot []byte) (httpapi.LocalComputer, bool, error) {
	var storedGrants []storedWorkspaceGrant
	if err := json.Unmarshal(row.WorkspaceGrants, &storedGrants); err != nil {
		return httpapi.LocalComputer{}, false, err
	}
	grants := make([]httpapi.LocalComputerWorkspaceGrant, 0, len(storedGrants))
	for _, grant := range storedGrants {
		mode := httpapi.LocalComputerWorkspaceGrantMode(grant.Mode)
		if grant.TenantID != tenantID || grant.Scope != "owner" || !mode.Valid() {
			continue
		}
		label := grant.GrantID
		if grant.Label != nil {
			label = *grant.Label
		}
		grants = append(grants, httpapi.LocalComputerWorkspaceGrant{GrantId: grant.GrantID, Label: label, Mode: mode})
	}
	if requireGrant && len(grants) == 0 {
		return httpapi.LocalComputer{}, false, nil
	}
	slices.SortFunc(grants, func(left, right httpapi.LocalComputerWorkspaceGrant) int {
		return strings.Compare(left.GrantId, right.GrantId)
	})
	// A Gateway that stops without disconnecting leaves the row online; its
	// 20s heartbeat keeps a connected Computer inside the freshness window.
	online := row.Status == "online" && row.LastSeenAt.Valid &&
		!row.LastSeenAt.Time.After(now) && now.Sub(row.LastSeenAt.Time) <= LocalComputerObservationFreshness
	runtimes, err := projectStoredRuntimesWithLocalSnapshot(row.RuntimeDiagnostics, localSnapshot)
	if err != nil {
		return httpapi.LocalComputer{}, false, err
	}
	item := httpapi.LocalComputer{
		ComputerId: row.ComputerID, DisplayName: row.DisplayName,
		Status:          httpapi.LocalComputerStatusOffline,
		UpgradeRequired: row.Status == "upgrade_required",
		Runtimes:        runtimes, WorkspaceGrants: grants,
	}
	if len(row.PluginInventory) != 0 {
		var inventory struct {
			Plugins         []httpapi.LocalComputerPlugin `json:"plugins"`
			AllowUnverified bool                          `json:"allow_unverified"`
		}
		if err := json.Unmarshal(row.PluginInventory, &inventory); err != nil {
			return httpapi.LocalComputer{}, false, err
		}
		plugins := projectPlugins(inventory.Plugins)
		item.LocalPlugins = &plugins
		item.AllowUnverifiedPlugins = &inventory.AllowUnverified
	}
	if online {
		item.Status, item.ActiveOperations = httpapi.LocalComputerStatusOnline, int(row.ActiveOperations)
	}
	if row.Platform.Valid {
		platform := httpapi.LocalComputerPlatform(row.Platform.String)
		item.Platform = &platform
	}
	if row.DaemonVersion.Valid {
		item.DaemonVersion = &row.DaemonVersion.String
	}
	if row.RecommendedVersion.Valid {
		item.RecommendedVersion = &row.RecommendedVersion.String
	}
	if row.LastSeenAt.Valid {
		item.LastSeenAt = &row.LastSeenAt.Time
	}
	return item, len(grants) > 0, nil
}

func projectStoredRuntimes(raw []byte) ([]httpapi.LocalComputerRuntime, error) {
	return projectStoredRuntimesWithLocalSnapshot(raw, nil)
}

func projectStoredRuntimesWithLocalSnapshot(raw, localSnapshot []byte) ([]httpapi.LocalComputerRuntime, error) {
	active, err := agentruntimestate.ActiveLocalRuntimeDiagnostics(raw)
	if err != nil {
		return nil, err
	}
	var diagnostics []storedRuntimeDiagnostic
	if err := json.Unmarshal(active, &diagnostics); err != nil {
		return nil, err
	}
	localModels := agentruntimestate.ParseLocalModelContextWindows(localSnapshot)
	runtimes := make([]httpapi.LocalComputerRuntime, 0, len(diagnostics))
	for _, diagnostic := range diagnostics {
		status := httpapi.LocalRuntimeDiagnosticStatus(diagnostic.Status)
		if !agentruntimestate.IsSupportedLocalRuntimeType(diagnostic.Type) || !status.Valid() {
			continue
		}
		if diagnostic.Type == "acp" && diagnostic.Status == "not_installed" && (diagnostic.Models == nil || len(*diagnostic.Models) == 0) {
			continue
		}
		runtime := httpapi.LocalComputerRuntime{
			Type: httpapi.LocalRuntimeType(diagnostic.Type), Status: status, Models: storedRuntimeModelsWithLocalModels(diagnostic, localModels),
		}
		if diagnostic.Version != "" {
			runtime.Version = &diagnostic.Version
		}
		if diagnostic.AvailableVersion != "" {
			runtime.AvailableVersion = &diagnostic.AvailableVersion
		}
		if email := strings.TrimSpace(diagnostic.AccountEmail); isValidStoredRuntimeEmail(email) {
			runtime.AccountEmail = &email
		}
		if override := strings.TrimSpace(diagnostic.ExecutableOverride); override != "" && utf8.RuneCountInString(override) <= 240 && !hasStoredControlChar(override) {
			runtime.ExecutableOverride = &override
			src := httpapi.ExecutableOverrideSource(strings.TrimSpace(diagnostic.ExecutableOverrideSource))
			if src.Valid() {
				runtime.ExecutableOverrideSource = &src
			}
		}
		if diagnostic.Health != nil {
			runtime.Health = projectStoredRuntimeHealth(diagnostic.Health)
		}
		if commands := projectStoredRuntimeCommands(diagnostic.AvailableCommands); len(commands) > 0 {
			runtime.AvailableCommands = &commands
		}
		if diagnostic.Error != nil {
			code := httpapi.LocalRuntimeDiagnosticErrorCode(diagnostic.Error.Code)
			if code.Valid() {
				runtime.ErrorCode = &code
			}
			if diagnostic.Error.Message != "" {
				runtime.Message = &diagnostic.Error.Message
			}
		}
		runtimes = append(runtimes, runtime)
	}
	slices.SortFunc(runtimes, func(left, right httpapi.LocalComputerRuntime) int {
		return strings.Compare(string(left.Type), string(right.Type))
	})
	return runtimes, nil
}

func projectStoredRuntimeCommands(raw []agentruntimestate.RuntimeCommand) []httpapi.RuntimeCommand {
	normalized := agentruntimestate.NormalizeRuntimeCommands(raw)
	if len(normalized) == 0 {
		return nil
	}
	result := make([]httpapi.RuntimeCommand, 0, len(normalized))
	for _, cmd := range normalized {
		item := httpapi.RuntimeCommand{
			Name: cmd.Name,
		}
		if cmd.Description != "" {
			desc := cmd.Description
			item.Description = &desc
		}
		if cmd.Input != nil && cmd.Input.Hint != "" {
			hint := cmd.Input.Hint
			item.Input = &httpapi.RuntimeCommandInput{Hint: &hint}
		}
		result = append(result, item)
	}
	return result
}

func projectStoredRuntimeHealth(value *storedRuntimeHealth) *httpapi.LocalRuntimeHealth {
	if value == nil {
		return nil
	}
	observation := func(value storedRuntimeHealthObservation) (httpapi.LocalRuntimeHealthObservation, bool) {
		observation := httpapi.LocalRuntimeHealthObservation{
			State:         httpapi.LocalRuntimeHealthState(value.State),
			Evidence:      httpapi.LocalRuntimeHealthObservationEvidence(value.Evidence),
			FailureReason: httpapi.LocalRuntimeHealthObservationFailureReason(value.FailureReason),
			Next:          httpapi.LocalRuntimeHealthObservationNext(value.Next),
		}
		return observation, observation.State.Valid() && observation.Evidence.Valid() && observation.FailureReason.Valid() && observation.Next.Valid()
	}
	health := httpapi.LocalRuntimeHealth{
		OverallState: httpapi.LocalRuntimeHealthState(value.OverallState),
		Trigger:      httpapi.LocalRuntimeHealthTrigger(value.Trigger),
	}
	if !health.OverallState.Valid() || !health.Trigger.Valid() {
		return nil
	}
	var ok bool
	if health.Model, ok = observation(value.Model); !ok {
		return nil
	}
	if health.Communication, ok = observation(value.Communication); !ok {
		return nil
	}
	if health.Execution, ok = observation(value.Execution); !ok {
		return nil
	}
	if health.Files, ok = observation(value.Files); !ok {
		return nil
	}
	if health.Permissions, ok = observation(value.Permissions); !ok {
		return nil
	}
	health.SandboxPassport = projectStoredSandboxPassport(value.SandboxPassport)
	return &health
}

const (
	maxStoredPassportWritableScopeLabels = 16
	maxStoredPassportDeniedCategories    = 32
	maxStoredPassportGitGatewayRepos     = 32
)

func projectStoredSandboxPassport(raw json.RawMessage) *httpapi.LocalSandboxPassport {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || trimmed[0] != '{' {
		return nil
	}
	var value storedSandboxPassport
	if err := json.Unmarshal(trimmed, &value); err != nil {
		return nil
	}
	backend := httpapi.LocalSandboxPassportBackend(strings.TrimSpace(value.Backend))
	if !backend.Valid() {
		return nil
	}
	networkMode := httpapi.LocalSandboxPassportNetworkMode(strings.TrimSpace(value.NetworkMode))
	if !networkMode.Valid() {
		return nil
	}
	rawReason := strings.TrimSpace(value.DegradedReason)
	enforced := value.Enforced && backend != httpapi.LocalSandboxPassportBackendNone && rawReason == ""
	var degradedReason *httpapi.LocalSandboxPassportDegradedReason
	if !enforced && rawReason != "" {
		candidate := httpapi.LocalSandboxPassportDegradedReason(rawReason)
		if candidate.Valid() {
			degradedReason = &candidate
		}
	}
	return &httpapi.LocalSandboxPassport{
		Backend:             backend,
		Enforced:            enforced,
		ReadOnlySweep:       value.ReadOnlySweep,
		NetworkMode:         networkMode,
		WritableScopeLabels: sanitizeStoredPassportSlice(value.WritableScopeLabels, isValidStoredPassportSymbol, maxStoredPassportWritableScopeLabels),
		DeniedCategories:    sanitizeStoredPassportSlice(value.DeniedCategories, isValidStoredPassportSymbol, maxStoredPassportDeniedCategories),
		GitGatewayRepos:     sanitizeStoredPassportSlice(value.GitGatewayRepos, isValidStoredPassportRepo, maxStoredPassportGitGatewayRepos),
		DegradedReason:      degradedReason,
	}
}

func sanitizeStoredPassportSlice(values []string, valid func(string) bool, limit int) []string {
	out := make([]string, 0, min(len(values), limit))
	for _, raw := range values {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || !valid(trimmed) || slices.Contains(out, trimmed) {
			continue
		}
		out = append(out, trimmed)
		if len(out) >= limit {
			break
		}
	}
	return out
}

func isValidStoredPassportSymbol(value string) bool {
	if len(value) == 0 || len(value) > 48 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		isLower := c >= 'a' && c <= 'z'
		if i == 0 {
			if !isLower {
				return false
			}
			continue
		}
		isDigit := c >= '0' && c <= '9'
		if !isLower && !isDigit && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func isValidStoredPassportRepo(value string) bool {
	if len(value) < 3 || len(value) > 128 {
		return false
	}
	owner, name, ok := strings.Cut(value, "/")
	if !ok || strings.ContainsRune(name, '/') {
		return false
	}
	if owner == "." || owner == ".." || name == "." || name == ".." {
		return false
	}
	return isValidStoredPassportRepoSegment(owner) && isValidStoredPassportRepoSegment(name)
}

func isValidStoredPassportRepoSegment(segment string) bool {
	if len(segment) == 0 || len(segment) > 64 {
		return false
	}
	for i := 0; i < len(segment); i++ {
		c := segment[i]
		isAlphaNum := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '.' && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

// Reject unknown enums on reload as an older server can read a newer snapshot.
func projectPlugins(stored []httpapi.LocalComputerPlugin) []httpapi.LocalComputerPlugin {
	out := make([]httpapi.LocalComputerPlugin, 0, len(stored))
	for _, p := range stored {
		if p.Id == "" || p.Name == "" || !p.Status.Valid() || !p.Source.Valid() {
			continue
		}
		if p.IconSvg != nil && len(*p.IconSvg) > 16384 {
			p.IconSvg = nil
		}
		if p.ErrorCode != nil && !p.ErrorCode.Valid() {
			p.ErrorCode = nil
		}
		if p.SignIn != nil && !p.SignIn.Valid() {
			p.SignIn = nil
		}
		if p.Install != nil && !p.Install.State.Valid() {
			p.Install = nil
		}
		if p.AllowedEnv == nil {
			p.AllowedEnv = []httpapi.PluginEnvKeySpec{}
		}
		if p.ConfiguredEnvKeys == nil {
			p.ConfiguredEnvKeys = []string{}
		}
		if p.Models == nil {
			p.Models = []httpapi.AgentModel{}
		}
		for i := range p.Models {
			model := &p.Models[i]
			if model.AllowedReasoningEffort != nil {
				preferred := ""
				if model.DefaultReasoningEffort != nil {
					preferred = *model.DefaultReasoningEffort
				}
				setModelEfforts(model, *model.AllowedReasoningEffort, preferred)
			} else {
				model.DefaultReasoningEffort = nil
			}
		}
		if p.Capabilities != nil {
			var valid []httpapi.PluginCapability
			for _, capability := range *p.Capabilities {
				if capability.Valid() && !slices.Contains(valid, capability) {
					valid = append(valid, capability)
				}
			}
			p.Capabilities = nil
			if len(valid) > 0 {
				p.Capabilities = &valid
			}
		}
		if p.Skills != nil {
			valid := slices.DeleteFunc(*p.Skills, func(skill httpapi.PluginSkill) bool { return skill.Name == "" || skill.Description == "" })
			p.Skills = nil
			if len(valid) > 0 {
				p.Skills = &valid
			}
		}
		if p.Channels != nil {
			valid := (*p.Channels)[:0]
			for _, channel := range *p.Channels {
				if channel.Id == "" || channel.Name == "" || (channel.Status != nil && !channel.Status.Valid()) {
					continue
				}
				if channel.Capabilities != nil && slices.ContainsFunc(*channel.Capabilities, func(c httpapi.LocalComputerPluginChannelsCapabilities) bool { return !c.Valid() }) {
					continue
				}
				valid = append(valid, channel)
			}
			p.Channels = nil
			if len(valid) > 0 {
				p.Channels = &valid
			}
		}
		if p.Connectors != nil {
			valid := slices.DeleteFunc(*p.Connectors, func(c httpapi.PluginConnector) bool {
				return c.Id == "" || c.Name == "" || !c.Status.Valid() || !c.Transport.Valid() || c.ToolCount < 0 || c.ToolCount > 128 ||
					(c.Authorization != nil && !c.Authorization.Valid()) ||
					(c.AuthorizationAttempt != nil && !c.AuthorizationAttempt.Valid())
			})
			p.Connectors = nil
			if len(valid) > 0 {
				p.Connectors = &valid
			}
		}
		out = append(out, p)
	}
	return out
}

// storedPreferredRuntime is the Runtime the Computer reports as the one its
// person chose at installation, or "" when it reports none.
func storedPreferredRuntime(raw []byte) (string, error) {
	active, err := agentruntimestate.ActiveLocalRuntimeDiagnostics(raw)
	if err != nil {
		return "", err
	}
	var diagnostics []storedRuntimeDiagnostic
	if err := json.Unmarshal(active, &diagnostics); err != nil {
		return "", err
	}
	for _, diagnostic := range diagnostics {
		if diagnostic.Preferred {
			return diagnostic.Type, nil
		}
	}
	return "", nil
}

func hasStoredControlChar(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func isValidStoredRuntimeEmail(value string) bool {
	if value == "" || len(value) > 254 || hasStoredControlChar(value) || strings.ContainsAny(value, " \t\r\n") {
		return false
	}
	at := strings.IndexByte(value, '@')
	return at > 0 && at < len(value)-1 && strings.LastIndexByte(value, '@') == at
}

func isValidReasoningEffortToken(value string) bool {
	if len(value) == 0 || len(value) > 20 {
		return false
	}
	for i := 0; i < len(value); i++ {
		c := value[i]
		isAlphaNum := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if i == 0 {
			if !isAlphaNum {
				return false
			}
			continue
		}
		if !isAlphaNum && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

const maxRuntimeModelReasoningEfforts = 32

func storedRuntimeModels(diagnostic storedRuntimeDiagnostic) []httpapi.AgentModel {
	return storedRuntimeModelsWithLocalModels(diagnostic, nil)
}

func storedRuntimeModelsWithLocalModels(
	diagnostic storedRuntimeDiagnostic,
	localModels map[string]agentruntimestate.LocalModelContextEntry,
) []httpapi.AgentModel {
	if len(diagnostic.ModelCatalogError) > 0 && string(diagnostic.ModelCatalogError) != "null" {
		return []httpapi.AgentModel{}
	}
	if diagnostic.Models == nil {
		return []httpapi.AgentModel{defaultLocalRuntimeModels[diagnostic.Type]}
	}
	models := make([]httpapi.AgentModel, 0, len(*diagnostic.Models))
	for _, stored := range *diagnostic.Models {
		model := httpapi.AgentModel{Id: stored.ID, Label: stored.Label}
		setModelEfforts(&model, stored.AllowedReasoningEffort, stored.DefaultReasoningEffort)
		if stored.IsDefault {
			isDefault := true
			model.IsDefault = &isDefault
		}
		link := strings.TrimSpace(stored.Link)
		if link != "" && len(link) <= 32 {
			model.Link = &link
		}
		if cw := agentruntimestate.ResolveModelContextWindow(diagnostic.Type, stored.ID, stored.ContextWindow, link, localModels); cw > 0 {
			model.ContextWindow = &cw
		}
		models = append(models, model)
	}
	return models
}

func setModelEfforts(model *httpapi.AgentModel, values []string, preferred string) {
	model.AllowedReasoningEffort, model.DefaultReasoningEffort = nil, nil
	allowed := make([]httpapi.AgentReasoningEffort, 0, min(len(values), maxRuntimeModelReasoningEfforts))
	for _, value := range values {
		if len(allowed) >= maxRuntimeModelReasoningEfforts {
			break
		}
		if isValidReasoningEffortToken(value) && !slices.Contains(allowed, value) {
			allowed = append(allowed, value)
		}
	}
	if len(allowed) > 0 {
		model.AllowedReasoningEffort = &allowed
		if effort := resolveDefaultReasoningEffort(allowed, preferred); effort != "" {
			model.DefaultReasoningEffort = &effort
		}
	}
}

// resolveDefaultReasoningEffort picks preferred when allowed, else prefers
// medium -> low -> high -> first non-none -> first allowed.
func resolveDefaultReasoningEffort(allowed []httpapi.AgentReasoningEffort, preferred string) httpapi.AgentReasoningEffort {
	if len(allowed) == 0 {
		return ""
	}
	if preferred != "" && slices.Contains(allowed, preferred) {
		return preferred
	}
	for _, candidate := range []httpapi.AgentReasoningEffort{
		"medium",
		"low",
		"high",
	} {
		if slices.Contains(allowed, candidate) {
			return candidate
		}
	}
	for _, effort := range allowed {
		if effort != "none" {
			return effort
		}
	}
	return allowed[0]
}

var dshLegacyModelAliases = map[string]string{
	"deepseek-v4-flash": "deepseek-flash",
}

func decodeDSHModelPair(raw string) (provider, model string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "dsh-default") {
		return "", "", false
	}
	if strings.HasPrefix(trimmed, "[") {
		var pair []string
		if json.Unmarshal([]byte(trimmed), &pair) == nil && len(pair) == 2 {
			p := strings.TrimSpace(pair[0])
			m := strings.TrimSpace(pair[1])
			if p != "" && m != "" {
				return p, m, true
			}
		}
		return "", "", false
	}
	if p, m, found := strings.Cut(trimmed, "/"); found {
		p = strings.TrimSpace(p)
		m = strings.TrimSpace(m)
		if p != "" && m != "" {
			return p, m, true
		}
	}
	return "", "", false
}

func normalizeDSHModelLeaf(model string) string {
	trimmed := strings.TrimSpace(model)
	if mapped, ok := dshLegacyModelAliases[strings.ToLower(trimmed)]; ok {
		return mapped
	}
	return trimmed
}

func matchCatalogRuntimeModel(runtimeType string, catalog []httpapi.AgentModel, requestedID string) (httpapi.AgentModel, bool) {
	trimmed := strings.TrimSpace(requestedID)
	if trimmed == "" {
		return httpapi.AgentModel{}, false
	}
	for _, item := range catalog {
		if item.Id == trimmed {
			return item, true
		}
	}
	if runtimeType != "dsh" {
		return httpapi.AgentModel{}, false
	}
	reqProv, reqMod, hasPair := decodeDSHModelPair(trimmed)
	if hasPair {
		reqNorm := normalizeDSHModelLeaf(reqMod)
		for _, item := range catalog {
			itemProv, itemMod, ok := decodeDSHModelPair(item.Id)
			if !ok || !strings.EqualFold(itemProv, reqProv) {
				continue
			}
			if strings.EqualFold(normalizeDSHModelLeaf(itemMod), reqNorm) {
				return item, true
			}
		}
		return httpapi.AgentModel{}, false
	}
	// Bare leaf selector (e.g. legacy "deepseek-v4-flash"): prefer deepseek-official,
	// otherwise accept only an unambiguous single-provider catalog match.
	reqNorm := normalizeDSHModelLeaf(trimmed)
	var candidate httpapi.AgentModel
	matches := 0
	for _, item := range catalog {
		itemProv, itemMod, ok := decodeDSHModelPair(item.Id)
		if !ok {
			if strings.EqualFold(normalizeDSHModelLeaf(item.Id), reqNorm) {
				candidate = item
				matches++
			}
			continue
		}
		if strings.EqualFold(normalizeDSHModelLeaf(itemMod), reqNorm) {
			if strings.EqualFold(itemProv, "deepseek-official") {
				return item, true
			}
			candidate = item
			matches++
		}
	}
	if matches == 1 {
		return candidate, true
	}
	return httpapi.AgentModel{}, false
}

// storedRuntimeModel looks up one advertised model in a Computer's recorded
// RuntimeDiagnostics for runtimeType, falling back to the default or first
// advertised model for legacy "<runtime>-default" aliases.
func storedRuntimeModel(raw []byte, runtimeType, modelID string) (httpapi.AgentModel, bool) {
	runtimes, err := projectStoredRuntimes(raw)
	if err != nil {
		return httpapi.AgentModel{}, false
	}
	for _, runtime := range runtimes {
		if string(runtime.Type) != runtimeType {
			continue
		}
		if matched, ok := matchCatalogRuntimeModel(runtimeType, runtime.Models, modelID); ok {
			return matched, true
		}
		if modelID == runtimeType+"-default" && len(runtime.Models) > 0 {
			for _, model := range runtime.Models {
				if model.IsDefault != nil && *model.IsDefault {
					return model, true
				}
			}
			return runtime.Models[0], true
		}
	}
	return httpapi.AgentModel{}, false
}

// resolveRegistrationReasoningEffort aligns a requested effort with the target
// Computer's projected model catalog: models without effort levels clear it,
// supported values are preserved, and missing or unsupported values clamp to
// the model's default effort.
func resolveRegistrationReasoningEffort(
	diagnostics []byte,
	runtimeType, modelID string,
	requested *httpapi.AgentReasoningEffort,
) *httpapi.AgentReasoningEffort {
	model, found := storedRuntimeModel(diagnostics, runtimeType, modelID)
	if !found {
		return requested
	}
	if model.AllowedReasoningEffort == nil || len(*model.AllowedReasoningEffort) == 0 {
		return nil
	}
	allowed := *model.AllowedReasoningEffort
	if requested != nil && slices.Contains(allowed, *requested) {
		return requested
	}
	if model.DefaultReasoningEffort != nil {
		resolved := *model.DefaultReasoningEffort
		return &resolved
	}
	resolved := allowed[0]
	return &resolved
}

// ResolveSubscriptionModelTarget validates an optional explicit model and
// thinking effort against a Computer's recorded RuntimeDiagnostics for
// runtimeType. When requestedModel is empty, fallbackModel (e.g. from the
// daemon apply status) or the catalog default is used. When requestedEffort is
// empty, the model's default thinking effort from the catalog is returned (if
// any); when non-empty, it must be valid syntax and permitted by the model's
// advertised allowed_reasoning_effort list when a catalog entry exists.
func ResolveSubscriptionModelTarget(
	diagnostics []byte,
	runtimeType string,
	requestedModel string,
	fallbackModel string,
	requestedEffort *string,
) (string, string, error) {
	trimmedModel := strings.TrimSpace(requestedModel)
	if trimmedModel != "" && len(trimmedModel) > 120 {
		return "", "", ErrInvalidModelTarget
	}

	var catalog []httpapi.AgentModel
	hasAdvertisedCatalog := false
	if len(diagnostics) > 0 {
		if active, err := agentruntimestate.ActiveLocalRuntimeDiagnostics(diagnostics); err == nil {
			var entries []storedRuntimeDiagnostic
			if json.Unmarshal(active, &entries) == nil {
				for _, entry := range entries {
					if entry.Type != runtimeType {
						continue
					}
					if entry.Models != nil && len(*entry.Models) > 0 && (len(entry.ModelCatalogError) == 0 || string(entry.ModelCatalogError) == "null") {
						hasAdvertisedCatalog = true
						catalog = storedRuntimeModels(entry)
					}
					break
				}
			}
		}
	}

	effectiveModel := trimmedModel
	if effectiveModel == "" {
		effectiveModel = strings.TrimSpace(fallbackModel)
	}
	if effectiveModel == "" && hasAdvertisedCatalog {
		for _, item := range catalog {
			if item.IsDefault != nil && *item.IsDefault {
				effectiveModel = item.Id
				break
			}
		}
		if effectiveModel == "" && len(catalog) > 0 {
			effectiveModel = catalog[0].Id
		}
	}
	if effectiveModel != "" && len(effectiveModel) > 120 {
		return "", "", ErrInvalidModelTarget
	}

	if trimmedModel != "" && hasAdvertisedCatalog {
		if trimmedModel != runtimeType+"-default" {
			matched, ok := matchCatalogRuntimeModel(runtimeType, catalog, trimmedModel)
			if !ok {
				return "", "", ErrInvalidModelTarget
			}
			effectiveModel = matched.Id
			if len(effectiveModel) > 120 {
				return "", "", ErrInvalidModelTarget
			}
		}
	}

	var explicitEffort string
	if requestedEffort != nil {
		explicitEffort = strings.TrimSpace(*requestedEffort)
		if explicitEffort != "" && !isValidReasoningEffortToken(explicitEffort) {
			return "", "", ErrInvalidReasoningEffort
		}
	}

	if effectiveModel == "" {
		return "", explicitEffort, nil
	}

	if explicitEffort != "" {
		if modelEntry, found := storedRuntimeModel(diagnostics, runtimeType, effectiveModel); found {
			if modelEntry.AllowedReasoningEffort == nil || len(*modelEntry.AllowedReasoningEffort) == 0 {
				return "", "", ErrInvalidReasoningEffort
			}
			if !slices.Contains(*modelEntry.AllowedReasoningEffort, explicitEffort) {
				return "", "", ErrInvalidReasoningEffort
			}
		}
		return effectiveModel, explicitEffort, nil
	}

	resolvedEffort := resolveRegistrationReasoningEffort(diagnostics, runtimeType, effectiveModel, nil)
	if resolvedEffort != nil {
		return effectiveModel, *resolvedEffort, nil
	}
	return effectiveModel, "", nil
}

// ListOwnedLocalComputers lists the Human's Computers as the Runner Gateway
// last recorded them.
func (s *Service) ListOwnedLocalComputers(ctx context.Context, tenantID, ownerActorID string) ([]httpapi.LocalComputer, error) {
	return listOwnedLocalComputers(ctx, s.queries, tenantID, ownerActorID, time.Now())
}

// CountComputerAgents counts the Agents placed on a Computer.
func (s *Service) CountComputerAgents(ctx context.Context, tenantID, computerID string) (int64, error) {
	return s.queries.CountLocalAgentRegistrationsByComputer(ctx, store.CountLocalAgentRegistrationsByComputerParams{
		TenantID: tenantID, ComputerID: computerID,
	})
}

// IsLocalComputerOnlineFresh reports whether a Local Computer status and
// last_seen_at timestamp satisfy the online freshness window at now.
func IsLocalComputerOnlineFresh(status string, lastSeenAt *time.Time, now time.Time) bool {
	return status == "online" && lastSeenAt != nil &&
		!lastSeenAt.After(now) && now.Sub(*lastSeenAt) <= LocalComputerObservationFreshness
}

// ProjectLocalSandboxPassportForRuntime extracts and sanitizes the
// LocalSandboxPassport for runtimeType from a Computer's stored
// RuntimeDiagnostics. It fails closed to nil when runtimeType is unsupported,
// absent, not ready, or its sandbox_passport is missing or malformed.
func ProjectLocalSandboxPassportForRuntime(rawDiagnostics []byte, runtimeType string) *httpapi.LocalSandboxPassport {
	rt := strings.TrimSpace(runtimeType)
	if !agentruntimestate.IsSupportedLocalRuntimeType(rt) {
		return nil
	}
	active, err := agentruntimestate.ActiveLocalRuntimeDiagnostics(rawDiagnostics)
	if err != nil {
		return nil
	}
	var diagnostics []storedRuntimeDiagnostic
	if err := json.Unmarshal(active, &diagnostics); err != nil {
		return nil
	}
	for _, diagnostic := range diagnostics {
		if diagnostic.Type != rt {
			continue
		}
		if httpapi.LocalRuntimeDiagnosticStatus(diagnostic.Status) != httpapi.LocalRuntimeDiagnosticStatusReady {
			return nil
		}
		if diagnostic.Health == nil {
			return nil
		}
		return projectStoredSandboxPassport(diagnostic.Health.SandboxPassport)
	}
	return nil
}

// AgentLocalPlacementStatus holds the lifecycle and local runtime placement
// fields required to verify an Agent's active Local Computer binding.
type AgentLocalPlacementStatus struct {
	Status           string
	Archived         bool
	ComputerID       string
	LocalRuntimeType string
	WorkspaceGrantID string
}

// LocalPlacementStatus returns an Agent registration's lifecycle status and
// local runtime placement metadata for actorID in tenantID.
func (s *Service) LocalPlacementStatus(
	ctx context.Context,
	tenantID, agentActorID string,
) (AgentLocalPlacementStatus, error) {
	if s == nil || s.queries == nil {
		return AgentLocalPlacementStatus{}, errors.New("agent registry is unavailable")
	}
	row, err := s.queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
		ActorID:  agentActorID,
		TenantID: tenantID,
	})
	if err != nil {
		return AgentLocalPlacementStatus{}, err
	}
	return AgentLocalPlacementStatus{
		Status:           row.Status,
		Archived:         row.ArchivedAt.Valid,
		ComputerID:       strings.TrimSpace(row.ComputerID.String),
		LocalRuntimeType: strings.TrimSpace(row.LocalRuntimeType.String),
		WorkspaceGrantID: strings.TrimSpace(row.WorkspaceGrantID.String),
	}, nil
}

// LocalComputerPlacement returns the Computer an Agent runs on and its
// owner, while the Agent's Sponsor still owns it. It reports pgx.ErrNoRows
// for an Agent that does not run on a Local Computer.
func (s *Service) LocalComputerPlacement(ctx context.Context, tenantID, agentActorID string) (string, string, error) {
	row, err := s.queries.GetAgentLocalComputerPlacement(ctx, store.GetAgentLocalComputerPlacementParams{
		ActorID: agentActorID, TenantID: tenantID,
	})
	return row.ComputerID, row.OwnerActorID, err
}
