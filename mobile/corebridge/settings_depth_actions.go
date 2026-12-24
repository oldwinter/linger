package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
)

// --- Settings Depth DTOs ---

// SettingsRulesDTO is returned by settings.rules.{list,promote,pin,edit,mandate,delete}.
type SettingsRulesDTO struct {
	Version     int                             `json:"version"`
	Rules       []api.ProactiveRule             `json:"rules"`
	Divergences []api.ProactiveShadowDivergence `json:"divergences"`
	Demo        bool                            `json:"demo,omitempty"`
}

// SettingsProfileErrorsDTO reports partial endpoint failures during settings.profile.get.
type SettingsProfileErrorsDTO struct {
	Account  string `json:"account,omitempty"`
	Personal string `json:"personal,omitempty"`
	Insights string `json:"insights,omitempty"`
}

// SettingsProfileDTO is returned by settings.profile.get.
type SettingsProfileDTO struct {
	Account  *api.AccountProfile      `json:"account,omitempty"`
	Personal *api.PersonalProfileC2   `json:"personal,omitempty"`
	Insights []api.PersonalInsight    `json:"insights"`
	Errors   SettingsProfileErrorsDTO `json:"errors,omitempty"`
	Demo     bool                     `json:"demo,omitempty"`
}

// SettingsProfileAccountResultDTO is returned by settings.profile.saveAccount.
type SettingsProfileAccountResultDTO struct {
	Account api.AccountProfile `json:"account"`
	Demo    bool               `json:"demo,omitempty"`
}

// SettingsProfilePersonalResultDTO is returned by settings.profile.savePersonal.
type SettingsProfilePersonalResultDTO struct {
	Revision api.PersonalProfileRevisionC2 `json:"revision"`
	Personal *api.PersonalProfileC2        `json:"personal,omitempty"`
	Demo     bool                          `json:"demo,omitempty"`
}

// SettingsProfileInsightDeleteDTO is returned by settings.profile.deleteInsight.
type SettingsProfileInsightDeleteDTO struct {
	Deleted   bool   `json:"deleted"`
	InsightID string `json:"insight_id"`
	Demo      bool   `json:"demo,omitempty"`
}

// SettingsIntegrationsErrorsDTO reports partial endpoint failures during settings.integrations.get.
type SettingsIntegrationsErrorsDTO struct {
	Apps        string `json:"apps,omitempty"`
	Connections string `json:"connections,omitempty"`
	WebSearch   string `json:"web_search,omitempty"`
	VoicePolicy string `json:"voice_policy,omitempty"`
}

// SettingsIntegrationsDTO is returned by settings.integrations.get.
type SettingsIntegrationsDTO struct {
	ExternalApps api.ExternalAppList           `json:"external_apps"`
	Connections  []api.ExternalConnectionC2    `json:"connections"`
	WebSearch    api.WebSearchBackendList      `json:"web_search"`
	VoicePolicy  *api.VoiceMediaPolicyC2       `json:"voice_policy,omitempty"`
	Errors       SettingsIntegrationsErrorsDTO `json:"errors,omitempty"`
	Demo         bool                          `json:"demo,omitempty"`
}

// SettingsConnectionResultDTO is returned by checkConnection, toggleAutoReminders, and disconnectConnection.
type SettingsConnectionResultDTO struct {
	Connection api.ExternalConnectionC2 `json:"connection"`
	Demo       bool                     `json:"demo,omitempty"`
}

// SettingsConnectionGrantsDTO is returned by settings.integrations.grants.list.
type SettingsConnectionGrantsDTO struct {
	ConnectionID string                              `json:"connection_id"`
	Agents       []api.ExternalConnectionAgentAccess `json:"agents"`
	Demo         bool                                `json:"demo,omitempty"`
}

// SettingsConnectionGrantSetDTO is returned by settings.integrations.grants.set.
type SettingsConnectionGrantSetDTO struct {
	ConnectionID string                            `json:"connection_id"`
	Agent        api.ExternalConnectionAgentAccess `json:"agent"`
	Demo         bool                              `json:"demo,omitempty"`
}

// SettingsWebSearchMutationDTO is returned by settings.integrations.search.{saveKey,deleteKey,setDefault}.
// API keys are never echoed back.
type SettingsWebSearchMutationDTO struct {
	WebSearch     api.WebSearchBackendList `json:"web_search"`
	BackendID     string                   `json:"backend_id,omitempty"`
	DefaultSearch string                   `json:"default_search,omitempty"`
	Demo          bool                     `json:"demo,omitempty"`
}

// SettingsVoiceKeyMutationDTO is returned by settings.integrations.voice.saveKey.
// API keys are never echoed back.
type SettingsVoiceKeyMutationDTO struct {
	Provider  string                       `json:"provider"`
	KeyStatus api.VoiceProviderKeyStatusC2 `json:"key_status"`
	Demo      bool                         `json:"demo,omitempty"`
}

// SettingsEdgeCacheSummaryDTO projects vector-index counts with snake_case JSON tags.
type SettingsEdgeCacheSummaryDTO struct {
	Embeddings    int64 `json:"embeddings"`
	MemoryEntries int64 `json:"memory_entries"`
	WikiNodes     int64 `json:"wiki_nodes"`
}

// SettingsEdgeDTO is returned by settings.edge.{get,setEnabled,setPrefs,loadModel,unloadModel,probeBridge}.
type SettingsEdgeDTO struct {
	Prefs              config.EdgeAIPreferences    `json:"prefs"`
	Status             edgemodel.EngineStatus      `json:"status"`
	ActiveBackendLabel string                      `json:"active_backend_label"`
	DefaultBridgeURL   string                      `json:"default_bridge_url"`
	CacheStats         SettingsEdgeCacheSummaryDTO `json:"cache_stats"`
	UsageSummary       *api.TenantUsageSummary     `json:"usage_summary,omitempty"`
	Demo               bool                        `json:"demo,omitempty"`
}

// SettingsEdgeReindexDTO is returned by settings.edge.reindex.
type SettingsEdgeReindexDTO struct {
	ReindexedCount int             `json:"reindexed_count"`
	Edge           SettingsEdgeDTO `json:"edge"`
	Demo           bool            `json:"demo,omitempty"`
}

// SettingsPrivacyComputerDTO identifies an enrolled computer available for Privacy Router inspection.
type SettingsPrivacyComputerDTO struct {
	ComputerID  string `json:"computer_id"`
	DisplayName string `json:"display_name"`
	Status      string `json:"status"`
	Online      bool   `json:"online"`
}

// SettingsPrivacyOverviewDTO is returned by settings.privacy.overview.
// Strictly RAM-only; raw glossary entries are never exposed, only GlossaryCount.
type SettingsPrivacyOverviewDTO struct {
	ComputerID    string                       `json:"computer_id,omitempty"`
	ComputerName  string                       `json:"computer_name,omitempty"`
	Computers     []SettingsPrivacyComputerDTO `json:"computers"`
	Overview      *api.PrivacyRouterOverview   `json:"overview,omitempty"`
	GlossaryCount int                          `json:"glossary_count"`
	Demo          bool                         `json:"demo,omitempty"`
}

// SettingsPrivacyPolicyResultDTO is returned by settings.privacy.updatePolicy.
type SettingsPrivacyPolicyResultDTO struct {
	ComputerID string                 `json:"computer_id"`
	Policy     api.PrivacyPolicyState `json:"policy"`
	Demo       bool                   `json:"demo,omitempty"`
}

// SettingsPrivacyDecisionResultDTO is returned by settings.privacy.decide.
type SettingsPrivacyDecisionResultDTO struct {
	ComputerID string `json:"computer_id"`
	DecisionID string `json:"decision_id"`
	Choice     string `json:"choice"`
	Submitted  bool   `json:"submitted"`
	Demo       bool   `json:"demo,omitempty"`
}

// SettingsPushStatusDTO is a snake_case projection of pushbridge.Status (never contains raw tokens or grants).
type SettingsPushStatusDTO struct {
	Enabled                 bool   `json:"enabled"`
	Supported               bool   `json:"supported"`
	GrantActive             bool   `json:"grant_active"`
	LiveActivityGrantActive bool   `json:"live_activity_grant_active"`
	TokenKind               string `json:"token_kind"`
	Transport               string `json:"transport"`
	EffectiveTransport      string `json:"effective_transport"`
	TokenPreview            string `json:"token_preview,omitempty"`
	ServiceURL              string `json:"service_url,omitempty"`
	GrantExpiresAt          string `json:"grant_expires_at,omitempty"`
	LastError               string `json:"last_error,omitempty"`
	LastErrorCode           string `json:"last_error_code,omitempty"`
	StatusHint              string `json:"status_hint,omitempty"`
}

// SettingsPushStateDTO is returned by settings.push.get and push.configure.
type SettingsPushStateDTO struct {
	HostID                string                `json:"host_id,omitempty"`
	HostName              string                `json:"host_name,omitempty"`
	HostMode              string                `json:"host_mode,omitempty"`
	HasActiveHost         bool                  `json:"has_active_host"`
	HasRelayConfig        bool                  `json:"has_relay_config"`
	ActiveRouteTier       string                `json:"active_route_tier,omitempty"`
	PreferredRoute        string                `json:"preferred_route"`
	RouteOptions          []string              `json:"route_options"`
	PushEnabled           bool                  `json:"push_enabled"`
	PushReplies           bool                  `json:"push_replies"`
	PushDecisions         bool                  `json:"push_decisions"`
	PushWhenActive        bool                  `json:"push_when_active"`
	PushServiceURL        string                `json:"push_service_url"`
	DefaultPushServiceURL string                `json:"default_push_service_url"`
	Status                SettingsPushStatusDTO `json:"status"`
	Demo                  bool                  `json:"demo,omitempty"`
}

// --- Dispatch Router ---

func (r *Runtime) dispatchSettingsDepthAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	// 1. Proactive Rules
	case "settings.rules.list":
		data, code, err := r.handleSettingsRulesList(ctx)
		return data, code, true, err
	case "settings.rules.promote":
		data, code, err := r.handleSettingsRulesPromote(ctx, payload)
		return data, code, true, err
	case "settings.rules.pin":
		data, code, err := r.handleSettingsRulesPin(ctx, payload)
		return data, code, true, err
	case "settings.rules.edit":
		data, code, err := r.handleSettingsRulesEdit(ctx, payload)
		return data, code, true, err
	case "settings.rules.mandate":
		data, code, err := r.handleSettingsRulesMandate(ctx, payload)
		return data, code, true, err
	case "settings.rules.delete":
		data, code, err := r.handleSettingsRulesDelete(ctx, payload)
		return data, code, true, err

	// 2. Account Profile, Personal Profile & Insights
	case "settings.profile.get":
		data, code, err := r.handleSettingsProfileGet(ctx)
		return data, code, true, err
	case "settings.profile.saveAccount":
		data, code, err := r.handleSettingsProfileSaveAccount(ctx, payload)
		return data, code, true, err
	case "settings.profile.savePersonal":
		data, code, err := r.handleSettingsProfileSavePersonal(ctx, payload)
		return data, code, true, err
	case "settings.profile.deleteInsight":
		data, code, err := r.handleSettingsProfileDeleteInsight(ctx, payload)
		return data, code, true, err

	// 3. Integrations (Connectors, Agent Grants, Web Search Keys, Voice Keys)
	case "settings.integrations.get":
		data, code, err := r.handleSettingsIntegrationsGet(ctx)
		return data, code, true, err
	case "settings.integrations.checkConnection":
		data, code, err := r.handleSettingsIntegrationsCheckConnection(ctx, payload)
		return data, code, true, err
	case "settings.integrations.toggleAutoReminders":
		data, code, err := r.handleSettingsIntegrationsToggleAutoReminders(ctx, payload)
		return data, code, true, err
	case "settings.integrations.disconnectConnection":
		data, code, err := r.handleSettingsIntegrationsDisconnectConnection(ctx, payload)
		return data, code, true, err
	case "settings.integrations.grants.list":
		data, code, err := r.handleSettingsIntegrationsGrantsList(ctx, payload)
		return data, code, true, err
	case "settings.integrations.grants.set":
		data, code, err := r.handleSettingsIntegrationsGrantsSet(ctx, payload)
		return data, code, true, err
	case "settings.integrations.search.saveKey":
		data, code, err := r.handleSettingsIntegrationsSearchSaveKey(ctx, payload)
		return data, code, true, err
	case "settings.integrations.search.deleteKey":
		data, code, err := r.handleSettingsIntegrationsSearchDeleteKey(ctx, payload)
		return data, code, true, err
	case "settings.integrations.search.setDefault":
		data, code, err := r.handleSettingsIntegrationsSearchSetDefault(ctx, payload)
		return data, code, true, err
	case "settings.integrations.voice.saveKey":
		data, code, err := r.handleSettingsIntegrationsVoiceSaveKey(ctx, payload)
		return data, code, true, err

	// 4. Edge AI (On-Device Small Models)
	case "settings.edge.get":
		data, code, err := r.handleSettingsEdgeGet(ctx)
		return data, code, true, err
	case "settings.edge.setEnabled":
		data, code, err := r.handleSettingsEdgeSetEnabled(payload)
		return data, code, true, err
	case "settings.edge.setPrefs":
		data, code, err := r.handleSettingsEdgeSetPrefs(payload)
		return data, code, true, err
	case "settings.edge.loadModel":
		data, code, err := r.handleSettingsEdgeLoadModel(payload)
		return data, code, true, err
	case "settings.edge.unloadModel":
		data, code, err := r.handleSettingsEdgeUnloadModel(payload)
		return data, code, true, err
	case "settings.edge.probeBridge":
		data, code, err := r.handleSettingsEdgeProbeBridge(ctx, payload)
		return data, code, true, err
	case "settings.edge.reindex":
		data, code, err := r.handleSettingsEdgeReindex(ctx)
		return data, code, true, err

	// 5. Privacy Router
	case "settings.privacy.overview":
		data, code, err := r.handleSettingsPrivacyOverview(ctx, payload)
		return data, code, true, err
	case "settings.privacy.updatePolicy":
		data, code, err := r.handleSettingsPrivacyUpdatePolicy(ctx, payload)
		return data, code, true, err
	case "settings.privacy.decide":
		data, code, err := r.handleSettingsPrivacyDecide(ctx, payload)
		return data, code, true, err

	// 6. Push Notifications & iOS Live Activity Grants
	case "settings.push.get":
		data, code, err := r.handleSettingsPushGet()
		return data, code, true, err
	case "push.configure":
		data, code, err := r.handlePushConfigure(ctx, payload)
		return data, code, true, err
	case "push.syncLiveActivityGrant":
		data, code, err := r.handlePushSyncLiveActivityGrant(ctx, payload)
		return data, code, true, err
	case "push.clearLiveActivityGrant":
		data, code, err := r.handlePushClearLiveActivityGrant(ctx, payload)
		return data, code, true, err

	// 7. Companion Sync, Entitlement & Transparent Relay Diagnostics (read-only)
	case "settings.companion.status":
		data, code, err := r.handleSettingsCompanionStatus(ctx)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) requireConnectedTenant(ctx context.Context, action string) (*api.Client, string, string, error) {
	client := r.store.SessionFor(ctx).Client
	snap := r.store.Snapshot()
	tid := strings.TrimSpace(snap.TenantID)
	if client == nil || tid == "" {
		return nil, "", "NOT_CONNECTED", fmt.Errorf("corebridge: connect to a host before %s", action)
	}
	return client, tid, "", nil
}

func (r *Runtime) requireConnectedClient(ctx context.Context, action string) (*api.Client, string, error) {
	client := r.store.SessionFor(ctx).Client
	if client == nil {
		return nil, "NOT_CONNECTED", fmt.Errorf("corebridge: connect to a host before %s", action)
	}
	return client, "", nil
}

// --- 1. My Rules Handlers ---

func toSettingsRulesDTO(book api.ProactiveRuleBookC2, demo bool) SettingsRulesDTO {
	return SettingsRulesDTO{
		Version:     book.Version,
		Rules:       nonNilSlice(book.Rules),
		Divergences: nonNilSlice(book.Divergences),
		Demo:        demo,
	}
}

func (r *Runtime) handleSettingsRulesList(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).listRules(), "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "listing rules")
	if err != nil {
		return nil, code, err
	}
	book, err := client.ListProactiveRulesC2(ctx, tid)
	if err != nil {
		return nil, "", err
	}
	return toSettingsRulesDTO(book, false), "", nil
}

func (r *Runtime) handleSettingsRulesPromote(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RuleID string `json:"rule_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	ruleID := strings.TrimSpace(p.RuleID)
	if ruleID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.rules.promote requires rule_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).promoteRule(ruleID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "promoting a rule")
	if err != nil {
		return nil, code, err
	}
	book, err := client.PromoteProactiveRuleBook(ctx, tid, ruleID)
	if err != nil {
		return nil, "", err
	}
	return toSettingsRulesDTO(book, false), "", nil
}

func (r *Runtime) handleSettingsRulesPin(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RuleID string `json:"rule_id"`
		Pinned bool   `json:"pinned"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	ruleID := strings.TrimSpace(p.RuleID)
	if ruleID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.rules.pin requires rule_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).pinRule(ruleID, p.Pinned)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "pinning a rule")
	if err != nil {
		return nil, code, err
	}
	book, err := client.SetProactiveRulePinBook(ctx, tid, ruleID, p.Pinned)
	if err != nil {
		return nil, "", err
	}
	return toSettingsRulesDTO(book, false), "", nil
}

func (r *Runtime) handleSettingsRulesEdit(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RuleID string `json:"rule_id"`
		Text   string `json:"text"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	ruleID := strings.TrimSpace(p.RuleID)
	text := strings.TrimSpace(p.Text)
	if ruleID == "" || text == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.rules.edit requires rule_id and non-empty text")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).editRule(ruleID, text)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "editing a rule")
	if err != nil {
		return nil, code, err
	}
	book, err := client.EditProactiveRuleBook(ctx, tid, ruleID, text)
	if err != nil {
		return nil, "", err
	}
	return toSettingsRulesDTO(book, false), "", nil
}

func (r *Runtime) handleSettingsRulesMandate(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RuleID  string `json:"rule_id"`
		Mandate string `json:"mandate"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	ruleID := strings.TrimSpace(p.RuleID)
	mandate := strings.TrimSpace(p.Mandate)
	if ruleID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.rules.mandate requires rule_id")
	}
	switch mandate {
	case "none", "create", "create_and_delegate":
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid rule mandate %q", mandate)
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).setRuleMandate(ruleID, mandate)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "updating rule mandate")
	if err != nil {
		return nil, code, err
	}
	book, err := client.SetProactiveRuleMandateBook(ctx, tid, ruleID, mandate)
	if err != nil {
		return nil, "", err
	}
	return toSettingsRulesDTO(book, false), "", nil
}

func (r *Runtime) handleSettingsRulesDelete(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		RuleID string `json:"rule_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	ruleID := strings.TrimSpace(p.RuleID)
	if ruleID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.rules.delete requires rule_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).deleteRule(ruleID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "deleting a rule")
	if err != nil {
		return nil, code, err
	}
	book, err := client.DeleteProactiveRuleBook(ctx, tid, ruleID)
	if err != nil {
		return nil, "", err
	}
	return toSettingsRulesDTO(book, false), "", nil
}

// --- 2. Account Profile, Personal Profile & Insights Handlers ---

func (r *Runtime) handleSettingsProfileGet(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).getProfile(), "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "loading profile")
	if err != nil {
		return nil, code, err
	}

	var (
		wg          sync.WaitGroup
		mu          sync.Mutex
		account     *api.AccountProfile
		personal    *api.PersonalProfileC2
		insights    []api.PersonalInsight
		errs        SettingsProfileErrorsDTO
		accountErr  error
		personalErr error
		insightsErr error
	)

	wg.Add(3)
	go func() {
		defer wg.Done()
		acct, err := client.GetAccountProfile(ctx, tid)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			accountErr = err
			errs.Account = api.PresentError(err)
			return
		}
		cp := acct
		account = &cp
	}()
	go func() {
		defer wg.Done()
		pp, err := client.GetPersonalProfileC2(ctx, tid)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			personalErr = err
			errs.Personal = api.PresentError(err)
			return
		}
		pp.History = nonNilSlice(pp.History)
		cp := pp
		personal = &cp
	}()
	go func() {
		defer wg.Done()
		items, err := client.ListPersonalInsights(ctx, tid)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			insightsErr = err
			errs.Insights = api.PresentError(err)
			return
		}
		insights = items
	}()
	wg.Wait()

	if accountErr != nil && personalErr != nil && insightsErr != nil {
		return nil, "", accountErr
	}
	return SettingsProfileDTO{
		Account:  account,
		Personal: personal,
		Insights: nonNilSlice(insights),
		Errors:   errs,
	}, "", nil
}

func (r *Runtime) handleSettingsProfileSaveAccount(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Name         *string `json:"name,omitempty"`
		Bio          *string `json:"bio,omitempty"`
		Organization *string `json:"organization,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	patch := api.AccountProfilePatch{}
	if p.Name != nil {
		v := strings.TrimSpace(*p.Name)
		patch.Name = &v
	}
	if p.Bio != nil {
		v := strings.TrimSpace(*p.Bio)
		patch.Bio = &v
	}
	if p.Organization != nil {
		v := strings.TrimSpace(*p.Organization)
		patch.Organization = &v
	}
	if patch.Name == nil && patch.Bio == nil && patch.Organization == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.profile.saveAccount requires at least one field")
	}
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).saveAccount(patch), "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "saving account profile")
	if err != nil {
		return nil, code, err
	}
	updated, err := client.PatchAccountProfile(ctx, tid, patch)
	if err != nil {
		return nil, "", err
	}
	return SettingsProfileAccountResultDTO{Account: updated}, "", nil
}

func (r *Runtime) handleSettingsProfileSavePersonal(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		BaseRevisionID string `json:"base_revision_id"`
		Markdown       string `json:"markdown"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	md := strings.TrimSpace(p.Markdown)
	if md == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.profile.savePersonal requires non-empty markdown")
	}
	baseRevID := strings.TrimSpace(p.BaseRevisionID)
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).savePersonal(baseRevID, md), "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "saving personal profile")
	if err != nil {
		return nil, code, err
	}
	rev, err := client.ReplacePersonalProfile(ctx, tid, baseRevID, md)
	if err != nil {
		return nil, "", err
	}
	var refreshed *api.PersonalProfileC2
	if pp, gErr := client.GetPersonalProfileC2(ctx, tid); gErr == nil {
		pp.History = nonNilSlice(pp.History)
		refreshed = &pp
	}
	return SettingsProfilePersonalResultDTO{
		Revision: rev,
		Personal: refreshed,
	}, "", nil
}

func (r *Runtime) handleSettingsProfileDeleteInsight(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		InsightID string `json:"insight_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	insightID := strings.TrimSpace(p.InsightID)
	if insightID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.profile.deleteInsight requires insight_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).deleteInsight(insightID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "deleting insight")
	if err != nil {
		return nil, code, err
	}
	if err := client.DeletePersonalInsight(ctx, tid, insightID); err != nil {
		return nil, "", err
	}
	return SettingsProfileInsightDeleteDTO{
		Deleted:   true,
		InsightID: insightID,
	}, "", nil
}

// --- 3. Integrations Handlers ---

func (r *Runtime) handleSettingsIntegrationsGet(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).getIntegrations(), "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "loading integrations")
	if err != nil {
		return nil, code, err
	}

	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		apps     api.ExternalAppList
		conns    []api.ExternalConnectionC2
		ws       api.WebSearchBackendList
		vp       *api.VoiceMediaPolicyC2
		errs     SettingsIntegrationsErrorsDTO
		appsErr  error
		connsErr error
		wsErr    error
		vpErr    error
	)

	wg.Add(4)
	go func() {
		defer wg.Done()
		out, err := client.ListExternalApps(ctx)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			appsErr = err
			errs.Apps = api.PresentError(err)
			return
		}
		out.Apps = nonNilSlice(out.Apps)
		apps = out
	}()
	go func() {
		defer wg.Done()
		out, err := client.ListExternalConnectionsC2(ctx)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			connsErr = err
			errs.Connections = api.PresentError(err)
			return
		}
		conns = out
	}()
	go func() {
		defer wg.Done()
		out, err := client.ListWebSearchBackends(ctx)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			wsErr = err
			errs.WebSearch = api.PresentError(err)
			return
		}
		out.Backends = nonNilSlice(out.Backends)
		ws = out
	}()
	go func() {
		defer wg.Done()
		out, err := client.GetVoiceMediaPolicyC2(ctx, tid)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			vpErr = err
			errs.VoicePolicy = api.PresentError(err)
			return
		}
		cp := out
		vp = &cp
	}()
	wg.Wait()

	if appsErr != nil && connsErr != nil && wsErr != nil && vpErr != nil {
		return nil, "", connsErr
	}
	apps.Apps = nonNilSlice(apps.Apps)
	ws.Backends = nonNilSlice(ws.Backends)
	return SettingsIntegrationsDTO{
		ExternalApps: apps,
		Connections:  nonNilSlice(conns),
		WebSearch:    ws,
		VoicePolicy:  vp,
		Errors:       errs,
	}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsCheckConnection(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ConnectionID string `json:"connection_id"`
		Revision     int64  `json:"revision"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	connID := strings.TrimSpace(p.ConnectionID)
	if connID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.integrations.checkConnection requires connection_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).checkConnection(connID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "checking connection status")
	if err != nil {
		return nil, code, err
	}
	updated, err := client.CheckExternalConnectionStatus(ctx, connID, p.Revision)
	if err != nil {
		return nil, "", err
	}
	return SettingsConnectionResultDTO{Connection: updated}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsToggleAutoReminders(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ConnectionID string `json:"connection_id"`
		Enabled      bool   `json:"enabled"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	connID := strings.TrimSpace(p.ConnectionID)
	if connID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.integrations.toggleAutoReminders requires connection_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).toggleAutoReminders(connID, p.Enabled)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "updating auto reminders")
	if err != nil {
		return nil, code, err
	}
	updated, err := client.SetExternalConnectionAutoRemindersC2(ctx, connID, p.Enabled)
	if err != nil {
		return nil, "", err
	}
	return SettingsConnectionResultDTO{Connection: updated}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsDisconnectConnection(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ConnectionID string `json:"connection_id"`
		Revision     int64  `json:"revision"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	connID := strings.TrimSpace(p.ConnectionID)
	if connID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.integrations.disconnectConnection requires connection_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).disconnectConnection(connID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "disconnecting external connection")
	if err != nil {
		return nil, code, err
	}
	updated, err := client.DisconnectExternalConnectionC2(ctx, connID, p.Revision)
	if err != nil {
		return nil, "", err
	}
	return SettingsConnectionResultDTO{Connection: updated}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsGrantsList(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ConnectionID string `json:"connection_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	connID := strings.TrimSpace(p.ConnectionID)
	if connID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.integrations.grants.list requires connection_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).listGrants(connID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "listing connection agent grants")
	if err != nil {
		return nil, code, err
	}
	agents, err := client.ListExternalConnectionAgentGrants(ctx, connID)
	if err != nil {
		return nil, "", err
	}
	return SettingsConnectionGrantsDTO{
		ConnectionID: connID,
		Agents:       nonNilSlice(agents),
	}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsGrantsSet(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ConnectionID string `json:"connection_id"`
		AgentActorID string `json:"agent_actor_id"`
		Granted      bool   `json:"granted"`
		WritePolicy  string `json:"write_policy,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	connID := strings.TrimSpace(p.ConnectionID)
	agentID := strings.TrimSpace(p.AgentActorID)
	policy := strings.TrimSpace(p.WritePolicy)
	if connID == "" || agentID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.integrations.grants.set requires connection_id and agent_actor_id")
	}
	switch policy {
	case "", "auto", "always_allow", "always_ask":
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid write_policy %q", policy)
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).setGrant(connID, agentID, p.Granted, policy)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "updating connection agent grant")
	if err != nil {
		return nil, code, err
	}
	updated, err := client.SetExternalConnectionAgentGrantWithPolicy(ctx, connID, agentID, p.Granted, policy)
	if err != nil {
		return nil, "", err
	}
	return SettingsConnectionGrantSetDTO{
		ConnectionID: connID,
		Agent:        updated,
	}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsSearchSaveKey(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		BackendID string `json:"backend_id"`
		APIKey    string `json:"api_key"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	backendID := strings.TrimSpace(p.BackendID)
	apiKey := strings.TrimSpace(p.APIKey)
	if backendID == "" || apiKey == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.integrations.search.saveKey requires backend_id and non-empty api_key")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).saveSearchKey(backendID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "saving web search key")
	if err != nil {
		return nil, code, err
	}
	if err := client.SaveWebSearchKey(ctx, backendID, apiKey); err != nil {
		return nil, "", err
	}
	ws, err := client.ListWebSearchBackends(ctx)
	if err != nil {
		return nil, "", err
	}
	ws.Backends = nonNilSlice(ws.Backends)
	return SettingsWebSearchMutationDTO{
		WebSearch:     ws,
		BackendID:     backendID,
		DefaultSearch: ws.DefaultSearch,
	}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsSearchDeleteKey(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		BackendID string `json:"backend_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	backendID := strings.TrimSpace(p.BackendID)
	if backendID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.integrations.search.deleteKey requires backend_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).deleteSearchKey(backendID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "removing web search key")
	if err != nil {
		return nil, code, err
	}
	if err := client.DeleteWebSearchKey(ctx, backendID); err != nil {
		return nil, "", err
	}
	ws, err := client.ListWebSearchBackends(ctx)
	if err != nil {
		return nil, "", err
	}
	ws.Backends = nonNilSlice(ws.Backends)
	return SettingsWebSearchMutationDTO{
		WebSearch:     ws,
		BackendID:     backendID,
		DefaultSearch: ws.DefaultSearch,
	}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsSearchSetDefault(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		BackendID string `json:"backend_id"`
	}
	if len(payload) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	backendID := strings.TrimSpace(p.BackendID)
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).setSearchDefault(backendID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "updating default web search backend")
	if err != nil {
		return nil, code, err
	}
	if backendID == "" {
		if err := client.ClearWebSearchDefault(ctx); err != nil {
			return nil, "", err
		}
	} else {
		if err := client.SetWebSearchDefault(ctx, backendID); err != nil {
			return nil, "", err
		}
	}
	ws, err := client.ListWebSearchBackends(ctx)
	if err != nil {
		return nil, "", err
	}
	ws.Backends = nonNilSlice(ws.Backends)
	return SettingsWebSearchMutationDTO{
		WebSearch:     ws,
		BackendID:     backendID,
		DefaultSearch: ws.DefaultSearch,
	}, "", nil
}

func (r *Runtime) handleSettingsIntegrationsVoiceSaveKey(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		Provider string `json:"provider"`
		APIKey   string `json:"api_key"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	provider := strings.ToLower(strings.TrimSpace(p.Provider))
	apiKey := strings.TrimSpace(p.APIKey)
	if (provider != "soniox" && provider != "xai") || apiKey == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.integrations.voice.saveKey requires provider (soniox|xai) and non-empty api_key")
	}
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).saveVoiceKey(provider), "", nil
	}
	client, code, err := r.requireConnectedClient(ctx, "saving voice provider key")
	if err != nil {
		return nil, code, err
	}
	st, err := client.SaveVoiceProviderKeyC2(ctx, provider, apiKey)
	if err != nil {
		return nil, "", err
	}
	return SettingsVoiceKeyMutationDTO{
		Provider:  provider,
		KeyStatus: st,
	}, "", nil
}

// --- 4. Edge AI Handlers ---

func (r *Runtime) buildSettingsEdgeDTO() SettingsEdgeDTO {
	snap := r.store.Snapshot()
	edgePrefs := config.NormalizeEdgeAIPreferences(snap.Prefs.EdgeAI)
	st := snap.EdgeStatus
	st.Models = nonNilSlice(st.Models)
	st.BridgeModels = nonNilSlice(st.BridgeModels)
	st.BridgeModelDetails = nonNilSlice(st.BridgeModelDetails)
	return SettingsEdgeDTO{
		Prefs:              edgePrefs,
		Status:             st,
		ActiveBackendLabel: edgemodel.BackendDisplayName(st.ActiveBackend),
		DefaultBridgeURL:   edgemodel.DefaultLocalBridgeURL,
		CacheStats: SettingsEdgeCacheSummaryDTO{
			Embeddings:    snap.CacheStats.Embeddings,
			MemoryEntries: snap.CacheStats.MemoryEntries,
			WikiNodes:     snap.CacheStats.WikiNodes,
		},
	}
}

func (r *Runtime) handleSettingsEdgeSetEnabled(payload json.RawMessage) (any, string, error) {
	var p struct {
		Enabled bool `json:"enabled"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).setEdgeEnabled(p.Enabled), "", nil
	}
	if err := r.store.SetEdgeAIEnabled(p.Enabled); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("core", "settings")
	return r.buildSettingsEdgeDTO(), "", nil
}

func (r *Runtime) handleSettingsEdgeSetPrefs(payload json.RawMessage) (any, string, error) {
	var p struct {
		Enabled                 *bool   `json:"enabled,omitempty"`
		Backend                 *string `json:"backend,omitempty"`
		BridgeURL               *string `json:"bridge_url,omitempty"`
		MaxMemoryMB             *int    `json:"max_memory_mb,omitempty"`
		MinBatteryPercent       *int    `json:"min_battery_percent,omitempty"`
		ThermalGuard            *string `json:"thermal_guard,omitempty"`
		SecretGuardMode         *string `json:"secret_guard_mode,omitempty"`
		VoiceStructureDisabled  *bool   `json:"voice_structure_disabled,omitempty"`
		HybridSearchDisabled    *bool   `json:"hybrid_search_disabled,omitempty"`
		DecisionTriageDisabled  *bool   `json:"decision_triage_disabled,omitempty"`
		DraftGuardDisabled      *bool   `json:"draft_guard_disabled,omitempty"`
		EmergencyAssistDisabled *bool   `json:"emergency_assist_disabled,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	applyPatch := func(cur config.EdgeAIPreferences) config.EdgeAIPreferences {
		next := config.NormalizeEdgeAIPreferences(cur)
		if p.Enabled != nil {
			next.Enabled = *p.Enabled
		}
		if p.Backend != nil {
			next.Backend = *p.Backend
		}
		if p.BridgeURL != nil {
			next.BridgeURL = *p.BridgeURL
		}
		if p.MaxMemoryMB != nil {
			next.MaxMemoryMB = *p.MaxMemoryMB
		}
		if p.MinBatteryPercent != nil {
			next.MinBatteryPercent = *p.MinBatteryPercent
		}
		if p.ThermalGuard != nil {
			next.ThermalGuard = *p.ThermalGuard
		}
		if p.SecretGuardMode != nil {
			next.SecretGuardMode = *p.SecretGuardMode
		}
		if p.VoiceStructureDisabled != nil {
			next.VoiceStructureDisabled = *p.VoiceStructureDisabled
		}
		if p.HybridSearchDisabled != nil {
			next.HybridSearchDisabled = *p.HybridSearchDisabled
		}
		if p.DecisionTriageDisabled != nil {
			next.DecisionTriageDisabled = *p.DecisionTriageDisabled
		}
		if p.DraftGuardDisabled != nil {
			next.DraftGuardDisabled = *p.DraftGuardDisabled
		}
		if p.EmergencyAssistDisabled != nil {
			next.EmergencyAssistDisabled = *p.EmergencyAssistDisabled
		}
		return config.NormalizeEdgeAIPreferences(next)
	}
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).updateEdgePrefs(applyPatch), "", nil
	}
	next := applyPatch(r.store.Snapshot().Prefs.EdgeAI)
	if err := r.store.SetEdgeAIPreferences(next); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("core", "settings")
	return r.buildSettingsEdgeDTO(), "", nil
}

func (r *Runtime) handleSettingsEdgeLoadModel(payload json.RawMessage) (any, string, error) {
	var p struct {
		ModelID string `json:"model_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	modelID := edgemodel.ModelID(strings.TrimSpace(p.ModelID))
	if modelID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.edge.loadModel requires model_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).loadEdgeModel(modelID)
		if err != nil {
			return nil, "EDGE_BUDGET", err
		}
		return res, "", nil
	}
	if err := r.store.LoadEdgeModel(modelID); err != nil {
		return nil, "EDGE_BUDGET", err
	}
	r.coalescer.MarkDirty("settings")
	return r.buildSettingsEdgeDTO(), "", nil
}

func (r *Runtime) handleSettingsEdgeUnloadModel(payload json.RawMessage) (any, string, error) {
	var p struct {
		ModelID string `json:"model_id"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	modelID := edgemodel.ModelID(strings.TrimSpace(p.ModelID))
	if modelID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.edge.unloadModel requires model_id")
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).unloadEdgeModel(modelID)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	if err := r.store.UnloadEdgeModel(modelID); err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("settings")
	return r.buildSettingsEdgeDTO(), "", nil
}

func (r *Runtime) handleSettingsEdgeProbeBridge(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		BridgeURL *string `json:"bridge_url,omitempty"`
	}
	if len(payload) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	if d := r.demoRef(); d != nil {
		urlVal := ""
		if p.BridgeURL != nil {
			urlVal = strings.TrimSpace(*p.BridgeURL)
		}
		return settingsDepthDemoFor(d).probeEdgeBridge(urlVal), "", nil
	}
	if p.BridgeURL != nil {
		next := config.NormalizeEdgeAIPreferences(r.store.Snapshot().Prefs.EdgeAI)
		next.BridgeURL = strings.TrimSpace(*p.BridgeURL)
		if err := r.store.SetEdgeAIPreferences(next); err != nil {
			return nil, "", err
		}
	}
	_ = r.store.ProbeEdgeBridge(ctx)
	r.coalescer.MarkDirty("settings")
	return r.buildSettingsEdgeDTO(), "", nil
}

func (r *Runtime) handleSettingsEdgeReindex(ctx context.Context) (any, string, error) {
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).reindexEdge(), "", nil
	}
	count, err := r.store.ReindexCacheEmbeddings(ctx)
	if err != nil {
		return nil, "", err
	}
	r.coalescer.MarkDirty("settings")
	return SettingsEdgeReindexDTO{
		ReindexedCount: count,
		Edge:           r.buildSettingsEdgeDTO(),
	}, "", nil
}

// --- 5. Privacy Router Handlers ---

func pickPrimaryPrivacyComputer(comps []api.LocalComputer, requestedID string) (string, string) {
	req := strings.TrimSpace(requestedID)
	if req != "" {
		for _, c := range comps {
			if c.ComputerID == req {
				return c.ComputerID, c.DisplayName
			}
		}
	}
	for _, c := range comps {
		if strings.EqualFold(strings.TrimSpace(c.Status), "online") && strings.TrimSpace(c.ComputerID) != "" {
			return c.ComputerID, c.DisplayName
		}
	}
	if len(comps) > 0 {
		return comps[0].ComputerID, comps[0].DisplayName
	}
	return "", ""
}

func (r *Runtime) handleSettingsPrivacyOverview(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id,omitempty"`
	}
	if len(payload) > 0 {
		if err := decodePayload(payload, &p); err != nil {
			return nil, "INVALID_PAYLOAD", err
		}
	}
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).getPrivacyOverview(strings.TrimSpace(p.ComputerID)), "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "loading privacy router")
	if err != nil {
		return nil, code, err
	}
	comps, err := client.ListLocalComputers(ctx, tid)
	if err != nil {
		return nil, "", err
	}
	compDTOs := make([]SettingsPrivacyComputerDTO, 0, len(comps))
	for _, c := range comps {
		compDTOs = append(compDTOs, SettingsPrivacyComputerDTO{
			ComputerID:  c.ComputerID,
			DisplayName: c.DisplayName,
			Status:      c.Status,
			Online:      strings.EqualFold(strings.TrimSpace(c.Status), "online"),
		})
	}
	compID, compName := pickPrimaryPrivacyComputer(comps, p.ComputerID)
	if compID == "" {
		return SettingsPrivacyOverviewDTO{
			Computers: compDTOs,
		}, "", nil
	}
	ov, err := client.GetPrivacyRouterOverview(ctx, tid, compID)
	if err != nil {
		return nil, "", err
	}
	ov.PendingDecisions = nonNilSlice(ov.PendingDecisions)
	ov.Policy.BlockCategories = nonNilSlice(ov.Policy.BlockCategories)
	ov.Savings.PerTask = nonNilSlice(ov.Savings.PerTask)
	cp := ov
	return SettingsPrivacyOverviewDTO{
		ComputerID:    compID,
		ComputerName:  compName,
		Computers:     compDTOs,
		Overview:      &cp,
		GlossaryCount: ov.GlossaryCount,
	}, "", nil
}

func (r *Runtime) handleSettingsPrivacyUpdatePolicy(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID             string  `json:"computer_id"`
		Mode                   *string `json:"mode,omitempty"`
		LocalClassifierEnabled *bool   `json:"local_classifier_enabled,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	compID := strings.TrimSpace(p.ComputerID)
	if compID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.privacy.updatePolicy requires computer_id")
	}
	patch := api.PrivacyPolicyPatch{
		LocalClassifierEnabled: p.LocalClassifierEnabled,
	}
	if p.Mode != nil {
		mode := api.PrivacyPolicyMode(strings.ToLower(strings.TrimSpace(*p.Mode)))
		if !api.IsValidPrivacyPolicyMode(mode) {
			return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid privacy policy mode %q", *p.Mode)
		}
		patch.Mode = &mode
	}
	if patch.Mode == nil && patch.LocalClassifierEnabled == nil {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.privacy.updatePolicy requires mode or local_classifier_enabled")
	}
	if d := r.demoRef(); d != nil {
		return settingsDepthDemoFor(d).updatePrivacyPolicy(compID, patch), "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "updating privacy policy")
	if err != nil {
		return nil, code, err
	}
	pol, err := client.UpdatePrivacyRouterPolicy(ctx, tid, compID, patch)
	if err != nil {
		return nil, "", err
	}
	pol.BlockCategories = nonNilSlice(pol.BlockCategories)
	return SettingsPrivacyPolicyResultDTO{
		ComputerID: compID,
		Policy:     pol,
	}, "", nil
}

func (r *Runtime) handleSettingsPrivacyDecide(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		ComputerID string `json:"computer_id"`
		DecisionID string `json:"decision_id"`
		Choice     string `json:"choice"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	compID := strings.TrimSpace(p.ComputerID)
	decID := strings.TrimSpace(p.DecisionID)
	choice := api.PrivacyDecisionChoice(strings.ToLower(strings.TrimSpace(p.Choice)))
	if compID == "" || decID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: settings.privacy.decide requires computer_id and decision_id")
	}
	switch choice {
	case api.PrivacyDecisionPseudonymize, api.PrivacyDecisionFallback, api.PrivacyDecisionAbort:
	default:
		return nil, "INVALID_PAYLOAD", fmt.Errorf("corebridge: invalid privacy decision choice %q", p.Choice)
	}
	if d := r.demoRef(); d != nil {
		res, err := settingsDepthDemoFor(d).submitPrivacyDecision(compID, decID, choice)
		if err != nil {
			return nil, "NOT_FOUND", err
		}
		return res, "", nil
	}
	client, tid, code, err := r.requireConnectedTenant(ctx, "submitting privacy decision")
	if err != nil {
		return nil, code, err
	}
	if err := client.SubmitPrivacyRouterDecision(ctx, tid, compID, decID, choice); err != nil {
		return nil, "", err
	}
	return SettingsPrivacyDecisionResultDTO{
		ComputerID: compID,
		DecisionID: decID,
		Choice:     string(choice),
		Submitted:  true,
	}, "", nil
}

// --- 6. Push Notifications Handlers ---

func toSettingsPushStatusDTO(st pushbridge.Status) SettingsPushStatusDTO {
	return SettingsPushStatusDTO{
		Enabled:                 st.Enabled,
		Supported:               st.Supported,
		GrantActive:             st.GrantActive,
		LiveActivityGrantActive: st.LiveActivityGrantActive,
		TokenKind:               string(st.TokenKind),
		Transport:               string(st.Transport),
		EffectiveTransport:      string(st.EffectiveTransport()),
		TokenPreview:            st.TokenPreview,
		ServiceURL:              st.ServiceURL,
		GrantExpiresAt:          st.GrantExpiresAt,
		LastError:               st.LastError,
		LastErrorCode:           st.LastErrorCode,
		StatusHint:              pushbridge.PresentStatusHint(st),
	}
}

func hostRouteOptions(host config.HostProfile) []string {
	hasTailscale := strings.TrimSpace(host.TailscaleURL) != ""
	hasRelay := host.HasRelayConfig()
	if !hasTailscale && !hasRelay {
		return []string{}
	}
	opts := []string{config.RoutePreferenceAuto, config.RoutePreferenceLAN}
	if hasTailscale {
		opts = append(opts, config.RoutePreferenceTailscale)
	}
	if hasRelay {
		opts = append(opts, config.RoutePreferenceRelay)
	}
	return opts
}

func (r *Runtime) buildSettingsPushStateDTO() SettingsPushStateDTO {
	snap := r.store.Snapshot()
	dto := SettingsPushStateDTO{
		ActiveRouteTier:       snap.ActiveRouteTier,
		PreferredRoute:        config.RoutePreferenceAuto,
		RouteOptions:          []string{},
		PushReplies:           true,
		PushDecisions:         true,
		PushServiceURL:        api.DefaultPushServiceURL,
		DefaultPushServiceURL: api.DefaultPushServiceURL,
		Status:                toSettingsPushStatusDTO(snap.PushStatus),
	}
	if snap.ActiveHost != nil {
		ah := *snap.ActiveHost
		dto.HasActiveHost = true
		dto.HostID = ah.ID
		dto.HostName = ah.Name
		dto.HostMode = string(ah.Mode)
		dto.HasRelayConfig = ah.HasRelayConfig()
		dto.PreferredRoute = ah.EffectivePreferredRoute()
		dto.RouteOptions = hostRouteOptions(ah)
		dto.PushEnabled = ah.PushEnabled
		dto.PushReplies = ah.PushRepliesEnabled()
		dto.PushDecisions = ah.PushDecisionsEnabled()
		dto.PushWhenActive = ah.PushWhenActive
		if svc := strings.TrimSpace(ah.PushServiceURL); svc != "" {
			dto.PushServiceURL = svc
		}
	}
	return dto
}

// --- Self-contained Demo Mode state (zero edits to demo.go) ---

var (
	settingsDepthDemoMu       sync.Mutex
	settingsDepthDemoRegistry = map[*demoState]*settingsDepthDemoState{}
)

type settingsDepthDemoState struct {
	mu sync.Mutex

	ruleBook           api.ProactiveRuleBookC2
	account            api.AccountProfile
	personal           api.PersonalProfileC2
	insights           []api.PersonalInsight
	externalApps       api.ExternalAppList
	connections        []api.ExternalConnectionC2
	grantsByConn       map[string][]api.ExternalConnectionAgentAccess
	webSearch          api.WebSearchBackendList
	voicePolicy        api.VoiceMediaPolicyC2
	edgeEngine         *edgemodel.EdgeModel
	edgePrefs          config.EdgeAIPreferences
	edgeCache          SettingsEdgeCacheSummaryDTO
	privacyComps       []SettingsPrivacyComputerDTO
	privacyOverview    map[string]*api.PrivacyRouterOverview
	pushState          SettingsPushStateDTO
	liveActivityGrants map[string]string
	revSeq             int
}

func settingsDepthDemoFor(d *demoState) *settingsDepthDemoState {
	settingsDepthDemoMu.Lock()
	defer settingsDepthDemoMu.Unlock()
	if existing, ok := settingsDepthDemoRegistry[d]; ok {
		return existing
	}
	created := newSettingsDepthDemoState()
	settingsDepthDemoRegistry[d] = created
	return created
}

func settingsBoolPtr(v bool) *bool { return &v }

func newSettingsDepthDemoState() *settingsDepthDemoState {
	now := time.Now().UTC().Truncate(time.Minute)
	promotedAt := now.Add(-48 * time.Hour)
	checkedAt := now.Add(-12 * time.Minute)

	edgePrefs := config.NormalizeEdgeAIPreferences(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		BridgeURL:         edgemodel.DefaultLocalBridgeURL,
		MaxMemoryMB:       1024,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
		SecretGuardMode:   "block",
	})
	edgeEngine := edgemodel.New(edgePrefs)

	studioOverview := &api.PrivacyRouterOverview{
		ComputerID: "comp_studio_mac",
		Policy: api.PrivacyPolicyState{
			Mode:                   api.PrivacyPolicyModeStandard,
			BlockCategories:        []string{"credentials", "private_keys"},
			MaxHighRiskBeforeBlock: 2,
			LocalClassifierEnabled: true,
		},
		GlossaryCount: 14,
		SessionAudit: api.PrivacySessionAudit{
			SessionID:       "sess_demo_airlock",
			TotalRequests:   62,
			Pseudonymized:   19,
			BlockedCount:    2,
			AllowedCount:    41,
			TotalMasked:     37,
			TotalRehydrated: 35,
			EntityCounts: map[string]int{
				"EMAIL":   14,
				"API_KEY": 6,
				"PERSON":  17,
			},
			LastActivity: now.Add(-4 * time.Minute).Format(time.RFC3339),
		},
		PendingDecisions: []api.PendingAirlockDecision{
			{
				DecisionID: "dec_airlock_1",
				SessionID:  "sess_demo_airlock",
				Endpoint:   "anthropic/claude-sonnet",
				Reason:     "Detected customer contract reference and internal staging host before cloud escalation.",
				EntityCounts: map[string]int{
					"ORG":       2,
					"HOST_ADDR": 1,
				},
				Choices: []api.PrivacyDecisionChoice{
					api.PrivacyDecisionPseudonymize,
					api.PrivacyDecisionFallback,
					api.PrivacyDecisionAbort,
				},
				CreatedAt: now.Add(-3 * time.Minute).Format(time.RFC3339),
			},
		},
		Savings: api.SavingsCockpitSnapshot{
			MonthKey:             now.Format("2006-01"),
			ReferenceModelID:     "claude-sonnet-4",
			MonthSavedUSD:        18.42,
			TotalSavedTokens:     1_420_000,
			LocalOffloadRatioPct: 74.0,
			MonthCloudSpentUSD:   6.35,
			TotalLocalCalls:      148,
			TotalCloudCalls:      52,
			TotalEscalatedCalls:  9,
			PerTask: []api.TaskSavingsBreakdown{
				{
					TaskKind:          "background_memory",
					LocalCalls:        64,
					CloudCalls:        4,
					LocalInputTokens:  480_000,
					LocalOutputTokens: 92_000,
					SavedUSD:          7.85,
					CloudSpentUSD:     0.42,
				},
				{
					TaskKind:          "meeting_notes",
					LocalCalls:        46,
					CloudCalls:        14,
					LocalInputTokens:  360_000,
					LocalOutputTokens: 78_000,
					SavedUSD:          6.12,
					CloudSpentUSD:     2.18,
				},
				{
					TaskKind:          "tool_review",
					LocalCalls:        38,
					CloudCalls:        34,
					LocalInputTokens:  310_000,
					LocalOutputTokens: 100_000,
					SavedUSD:          4.45,
					CloudSpentUSD:     3.75,
				},
			},
			UpdatedAt: now.Format(time.RFC3339),
		},
	}

	return &settingsDepthDemoState{
		ruleBook: api.ProactiveRuleBookC2{
			Version: 4,
			Rules: []api.ProactiveRule{
				{
					ID:      "rule_shadow_1",
					Text:    "Draft a concise release checklist whenever a milestone PR enters review.",
					Status:  "shadow",
					Source:  "learned",
					Mandate: "create",
					Pinned:  false,
				},
				{
					ID:         "rule_active_1",
					Text:       "Summarize blocking CI failures in #mobile-release before morning standup.",
					Status:     "active",
					Source:     "user",
					Mandate:    "create_and_delegate",
					Pinned:     true,
					PromotedAt: &promotedAt,
				},
				{
					ID:         "rule_active_2",
					Text:       "Flag calendar conflicts 30 minutes ahead when an external design review overlaps focus time.",
					Status:     "active",
					Source:     "learned",
					Mandate:    "none",
					Pinned:     false,
					PromotedAt: &promotedAt,
				},
			},
			Divergences: []api.ProactiveShadowDivergence{
				{
					ID:               "div_1",
					RuleID:           "rule_shadow_1",
					GuidelineVersion: 4,
					Matter:           "PR #624 ready for review",
					TakenAction:      "Posted brief status message only",
					ShadowAction:     "Drafted 5-step release verification checklist",
					CreatedAt:        now.Add(-2 * time.Hour),
				},
			},
		},
		account: api.AccountProfile{
			Name:                    "Alex Chen",
			NameUserManaged:         true,
			Email:                   "alex@linger.dev",
			Bio:                     "Building calm local-first personal workspaces and mobile companions.",
			BioUserManaged:          true,
			Organization:            "Linger Studio",
			OrganizationUserManaged: true,
			UpdatedAt:               &now,
		},
		personal: api.PersonalProfileC2{
			Current: &api.PersonalProfileRevisionC2{
				ID:            "pprof_rev_3",
				TenantID:      demoTenantID,
				PromptVersion: "v2",
				Markdown:      "## Working Style\n\n- Prefers concise summaries with concrete file paths and test commands.\n- Protects 09:00-11:30 for deep architecture work.\n\n## Communication\n\n- Keep approvals brief; expand diffs only when risky.",
				SourceApps:    []string{"github", "calendar"},
				CreatedAt:     now.Add(-6 * time.Hour),
			},
			History: []api.PersonalProfileRevisionC2{
				{
					ID:            "pprof_rev_2",
					TenantID:      demoTenantID,
					PromptVersion: "v2",
					Markdown:      "## Working Style\n\n- Prefers concise summaries.",
					CreatedAt:     now.Add(-72 * time.Hour),
				},
			},
		},
		insights: []api.PersonalInsight{
			{
				ID:        "ins_1",
				Dimension: "communication",
				Statement: "Responds fastest when action items include a single recommended option first.",
				CreatedAt: now.Add(-36 * time.Hour),
			},
			{
				ID:        "ins_2",
				Dimension: "schedule",
				Statement: "Avoids scheduling back-to-back design reviews on Friday afternoons.",
				CreatedAt: now.Add(-12 * time.Hour),
			},
		},
		externalApps: api.ExternalAppList{
			ProviderConfigured: true,
			Apps: []api.ExternalApp{
				{
					Key:          "github",
					DisplayName:  "GitHub",
					Description:  "Issues, pull requests, and release checks",
					Availability: "available",
					Capabilities: []string{"read", "write"},
				},
				{
					Key:          "google_calendar",
					DisplayName:  "Google Calendar",
					Description:  "Schedule briefings and meeting reminders",
					Availability: "available",
					Capabilities: []string{"read", "reminders"},
				},
			},
		},
		connections: []api.ExternalConnectionC2{
			{
				ID:              "conn_github_1",
				Provider:        "github",
				Status:          "connected",
				IdentityLabel:   strPtr("@alex-studio"),
				AutoReminders:   true,
				Revision:        3,
				StatusCheckedAt: &checkedAt,
				CreatedAt:       now.Add(-10 * 24 * time.Hour),
				UpdatedAt:       checkedAt,
			},
			{
				ID:              "conn_gcal_1",
				Provider:        "google_calendar",
				Status:          "connected",
				IdentityLabel:   strPtr("alex@linger.dev"),
				AutoReminders:   false,
				Revision:        2,
				StatusCheckedAt: &checkedAt,
				CreatedAt:       now.Add(-8 * 24 * time.Hour),
				UpdatedAt:       checkedAt,
			},
		},
		grantsByConn: map[string][]api.ExternalConnectionAgentAccess{
			"conn_github_1": {
				{
					AgentActorID:      "act_scout",
					AgentManagementID: "ag_scout",
					AgentDisplayName:  "Scout",
					TenantID:          demoTenantID,
					Granted:           true,
					WritePolicy:       "always_ask",
					Revision:          1,
				},
				{
					AgentActorID:      "act_editor",
					AgentManagementID: "ag_editor",
					AgentDisplayName:  "Editor",
					TenantID:          demoTenantID,
					Granted:           false,
					WritePolicy:       "auto",
					Revision:          1,
				},
			},
			"conn_gcal_1": {
				{
					AgentActorID:      "act_scout",
					AgentManagementID: "ag_scout",
					AgentDisplayName:  "Scout",
					TenantID:          demoTenantID,
					Granted:           true,
					WritePolicy:       "auto",
					Revision:          1,
				},
			},
		},
		webSearch: api.WebSearchBackendList{
			CanSaveKeys:   true,
			DefaultSearch: "brave",
			Backends: []api.WebSearchBackend{
				{
					ID:          "duckduckgo",
					Name:        "DuckDuckGo",
					Description: "Zero-key quick web search fallback.",
					Status:      "ready",
					KeyState:    "keyless",
					Keyless:     true,
				},
				{
					ID:          "brave",
					Name:        "Brave Search",
					Description: "Independent web index with clean snippets.",
					Status:      "ready",
					KeyState:    "saved",
					Keyless:     false,
				},
				{
					ID:          "exa",
					Name:        "Exa",
					Description: "Semantic neural search for technical docs and papers.",
					Status:      "unconfigured",
					KeyState:    "missing",
					Keyless:     false,
				},
			},
		},
		voicePolicy: api.VoiceMediaPolicyC2{
			VoiceAvailable:      settingsBoolPtr(true),
			VoiceMediaSupported: true,
			LiveEnabled:         settingsBoolPtr(true),
			LiveSupported:       settingsBoolPtr(true),
			SonioxKey: &api.VoiceProviderKeyStatusC2{
				Source:     "saved",
				CanSave:    true,
				Configured: true,
			},
			XaiKey: &api.VoiceProviderKeyStatusC2{
				Source:     "none",
				CanSave:    true,
				Configured: false,
			},
		},
		edgeEngine: edgeEngine,
		edgePrefs:  edgePrefs,
		edgeCache: SettingsEdgeCacheSummaryDTO{
			Embeddings:    42,
			MemoryEntries: 18,
			WikiNodes:     24,
		},
		privacyComps: []SettingsPrivacyComputerDTO{
			{
				ComputerID:  "comp_studio_mac",
				DisplayName: "Studio Mac",
				Status:      "online",
				Online:      true,
			},
		},
		privacyOverview: map[string]*api.PrivacyRouterOverview{
			"comp_studio_mac": studioOverview,
		},
		pushState: SettingsPushStateDTO{
			HostID:                demoHostID,
			HostName:              "Studio Mac (Demo)",
			HostMode:              "companion",
			HasActiveHost:         true,
			HasRelayConfig:        true,
			ActiveRouteTier:       "lan",
			PreferredRoute:        config.RoutePreferenceAuto,
			RouteOptions:          []string{config.RoutePreferenceAuto, config.RoutePreferenceLAN, config.RoutePreferenceTailscale, config.RoutePreferenceRelay},
			PushEnabled:           false,
			PushReplies:           true,
			PushDecisions:         true,
			PushWhenActive:        false,
			PushServiceURL:        api.DefaultPushServiceURL,
			DefaultPushServiceURL: api.DefaultPushServiceURL,
			Status: SettingsPushStatusDTO{
				Enabled:            false,
				Supported:          true,
				GrantActive:        false,
				TokenKind:          string(pushbridge.TokenKindUnknown),
				Transport:          string(pushbridge.TransportModeUnknown),
				EffectiveTransport: string(pushbridge.TransportModeUnknown),
				ServiceURL:         api.DefaultPushServiceURL,
			},
			Demo: true,
		},
		revSeq: 3,
	}
}

func (s *settingsDepthDemoState) listRules() SettingsRulesDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return SettingsRulesDTO{
		Version:     s.ruleBook.Version,
		Rules:       append([]api.ProactiveRule(nil), s.ruleBook.Rules...),
		Divergences: append([]api.ProactiveShadowDivergence(nil), s.ruleBook.Divergences...),
		Demo:        true,
	}
}

func (s *settingsDepthDemoState) promoteRule(ruleID string) (SettingsRulesDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	now := time.Now().UTC()
	for i := range s.ruleBook.Rules {
		if s.ruleBook.Rules[i].ID == ruleID {
			s.ruleBook.Rules[i].Status = "active"
			s.ruleBook.Rules[i].PromotedAt = &now
			found = true
			break
		}
	}
	if !found {
		return SettingsRulesDTO{}, fmt.Errorf("rule %q not found", ruleID)
	}
	filteredDivs := s.ruleBook.Divergences[:0]
	for _, div := range s.ruleBook.Divergences {
		if div.RuleID != ruleID {
			filteredDivs = append(filteredDivs, div)
		}
	}
	s.ruleBook.Divergences = filteredDivs
	s.ruleBook.Version++
	return SettingsRulesDTO{
		Version:     s.ruleBook.Version,
		Rules:       append([]api.ProactiveRule(nil), s.ruleBook.Rules...),
		Divergences: append([]api.ProactiveShadowDivergence(nil), s.ruleBook.Divergences...),
		Demo:        true,
	}, nil
}

func (s *settingsDepthDemoState) pinRule(ruleID string, pinned bool) (SettingsRulesDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for i := range s.ruleBook.Rules {
		if s.ruleBook.Rules[i].ID == ruleID {
			s.ruleBook.Rules[i].Pinned = pinned
			found = true
			break
		}
	}
	if !found {
		return SettingsRulesDTO{}, fmt.Errorf("rule %q not found", ruleID)
	}
	s.ruleBook.Version++
	return SettingsRulesDTO{
		Version:     s.ruleBook.Version,
		Rules:       append([]api.ProactiveRule(nil), s.ruleBook.Rules...),
		Divergences: append([]api.ProactiveShadowDivergence(nil), s.ruleBook.Divergences...),
		Demo:        true,
	}, nil
}

func (s *settingsDepthDemoState) editRule(ruleID, text string) (SettingsRulesDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for i := range s.ruleBook.Rules {
		if s.ruleBook.Rules[i].ID == ruleID {
			s.ruleBook.Rules[i].Text = text
			found = true
			break
		}
	}
	if !found {
		return SettingsRulesDTO{}, fmt.Errorf("rule %q not found", ruleID)
	}
	s.ruleBook.Version++
	return SettingsRulesDTO{
		Version:     s.ruleBook.Version,
		Rules:       append([]api.ProactiveRule(nil), s.ruleBook.Rules...),
		Divergences: append([]api.ProactiveShadowDivergence(nil), s.ruleBook.Divergences...),
		Demo:        true,
	}, nil
}

func (s *settingsDepthDemoState) setRuleMandate(ruleID, mandate string) (SettingsRulesDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for i := range s.ruleBook.Rules {
		if s.ruleBook.Rules[i].ID == ruleID {
			s.ruleBook.Rules[i].Mandate = mandate
			found = true
			break
		}
	}
	if !found {
		return SettingsRulesDTO{}, fmt.Errorf("rule %q not found", ruleID)
	}
	s.ruleBook.Version++
	return SettingsRulesDTO{
		Version:     s.ruleBook.Version,
		Rules:       append([]api.ProactiveRule(nil), s.ruleBook.Rules...),
		Divergences: append([]api.ProactiveShadowDivergence(nil), s.ruleBook.Divergences...),
		Demo:        true,
	}, nil
}

func (s *settingsDepthDemoState) deleteRule(ruleID string) (SettingsRulesDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make([]api.ProactiveRule, 0, len(s.ruleBook.Rules))
	found := false
	for _, r := range s.ruleBook.Rules {
		if r.ID == ruleID {
			found = true
			continue
		}
		next = append(next, r)
	}
	if !found {
		return SettingsRulesDTO{}, fmt.Errorf("rule %q not found", ruleID)
	}
	s.ruleBook.Rules = next
	nextDivs := make([]api.ProactiveShadowDivergence, 0, len(s.ruleBook.Divergences))
	for _, d := range s.ruleBook.Divergences {
		if d.RuleID != ruleID {
			nextDivs = append(nextDivs, d)
		}
	}
	s.ruleBook.Divergences = nextDivs
	s.ruleBook.Version++
	return SettingsRulesDTO{
		Version:     s.ruleBook.Version,
		Rules:       append([]api.ProactiveRule(nil), s.ruleBook.Rules...),
		Divergences: append([]api.ProactiveShadowDivergence(nil), s.ruleBook.Divergences...),
		Demo:        true,
	}, nil
}

func (s *settingsDepthDemoState) getProfile() SettingsProfileDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	acct := s.account
	pp := s.personal
	if pp.Current != nil {
		cur := *pp.Current
		pp.Current = &cur
	}
	pp.History = append([]api.PersonalProfileRevisionC2(nil), s.personal.History...)
	return SettingsProfileDTO{
		Account:  &acct,
		Personal: &pp,
		Insights: append([]api.PersonalInsight(nil), s.insights...),
		Demo:     true,
	}
}

func (s *settingsDepthDemoState) saveAccount(patch api.AccountProfilePatch) SettingsProfileAccountResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	if patch.Name != nil {
		s.account.Name = *patch.Name
	}
	if patch.Bio != nil {
		s.account.Bio = *patch.Bio
	}
	if patch.Organization != nil {
		s.account.Organization = *patch.Organization
	}
	now := time.Now().UTC()
	s.account.UpdatedAt = &now
	return SettingsProfileAccountResultDTO{
		Account: s.account,
		Demo:    true,
	}
}

func (s *settingsDepthDemoState) savePersonal(_ string, md string) SettingsProfilePersonalResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.personal.Current != nil {
		s.personal.History = append([]api.PersonalProfileRevisionC2{*s.personal.Current}, s.personal.History...)
	}
	s.revSeq++
	rev := api.PersonalProfileRevisionC2{
		ID:            fmt.Sprintf("pprof_rev_%d", s.revSeq),
		TenantID:      demoTenantID,
		PromptVersion: "v2",
		Markdown:      md,
		CreatedAt:     time.Now().UTC(),
	}
	s.personal.Current = &rev
	pp := s.personal
	cur := *s.personal.Current
	pp.Current = &cur
	pp.History = append([]api.PersonalProfileRevisionC2(nil), s.personal.History...)
	return SettingsProfilePersonalResultDTO{
		Revision: rev,
		Personal: &pp,
		Demo:     true,
	}
}

func (s *settingsDepthDemoState) deleteInsight(insightID string) (SettingsProfileInsightDeleteDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	next := make([]api.PersonalInsight, 0, len(s.insights))
	for _, ins := range s.insights {
		if ins.ID == insightID {
			found = true
			continue
		}
		next = append(next, ins)
	}
	if !found {
		return SettingsProfileInsightDeleteDTO{}, fmt.Errorf("insight %q not found", insightID)
	}
	s.insights = next
	return SettingsProfileInsightDeleteDTO{
		Deleted:   true,
		InsightID: insightID,
		Demo:      true,
	}, nil
}

func (s *settingsDepthDemoState) getIntegrations() SettingsIntegrationsDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	vp := s.voicePolicy
	return SettingsIntegrationsDTO{
		ExternalApps: api.ExternalAppList{
			Apps:               append([]api.ExternalApp(nil), s.externalApps.Apps...),
			ProviderConfigured: s.externalApps.ProviderConfigured,
		},
		Connections: append([]api.ExternalConnectionC2(nil), s.connections...),
		WebSearch: api.WebSearchBackendList{
			Backends:            append([]api.WebSearchBackend(nil), s.webSearch.Backends...),
			CanSaveKeys:         s.webSearch.CanSaveKeys,
			DefaultSearch:       s.webSearch.DefaultSearch,
			ChosenDefaultSearch: s.webSearch.ChosenDefaultSearch,
			DefaultOpen:         s.webSearch.DefaultOpen,
		},
		VoicePolicy: &vp,
		Demo:        true,
	}
}

func (s *settingsDepthDemoState) checkConnection(connID string) (SettingsConnectionResultDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	for i := range s.connections {
		if s.connections[i].ID == connID {
			if s.connections[i].Status == "" {
				s.connections[i].Status = "connected"
			}
			s.connections[i].StatusCheckedAt = &now
			s.connections[i].UpdatedAt = now
			s.connections[i].Revision++
			return SettingsConnectionResultDTO{Connection: s.connections[i], Demo: true}, nil
		}
	}
	return SettingsConnectionResultDTO{}, fmt.Errorf("connection %q not found", connID)
}

func (s *settingsDepthDemoState) toggleAutoReminders(connID string, enabled bool) (SettingsConnectionResultDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	for i := range s.connections {
		if s.connections[i].ID == connID {
			s.connections[i].AutoReminders = enabled
			s.connections[i].UpdatedAt = now
			s.connections[i].Revision++
			return SettingsConnectionResultDTO{Connection: s.connections[i], Demo: true}, nil
		}
	}
	return SettingsConnectionResultDTO{}, fmt.Errorf("connection %q not found", connID)
}

func (s *settingsDepthDemoState) disconnectConnection(connID string) (SettingsConnectionResultDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UTC()
	for i := range s.connections {
		if s.connections[i].ID == connID {
			s.connections[i].Status = "disconnected"
			s.connections[i].AutoReminders = false
			s.connections[i].UpdatedAt = now
			s.connections[i].Revision++
			return SettingsConnectionResultDTO{Connection: s.connections[i], Demo: true}, nil
		}
	}
	return SettingsConnectionResultDTO{}, fmt.Errorf("connection %q not found", connID)
}

func (s *settingsDepthDemoState) listGrants(connID string) (SettingsConnectionGrantsDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	grants, ok := s.grantsByConn[connID]
	if !ok {
		return SettingsConnectionGrantsDTO{}, fmt.Errorf("connection %q not found", connID)
	}
	return SettingsConnectionGrantsDTO{
		ConnectionID: connID,
		Agents:       append([]api.ExternalConnectionAgentAccess(nil), grants...),
		Demo:         true,
	}, nil
}

func (s *settingsDepthDemoState) setGrant(connID, agentID string, granted bool, writePolicy string) (SettingsConnectionGrantSetDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	grants, ok := s.grantsByConn[connID]
	if !ok {
		return SettingsConnectionGrantSetDTO{}, fmt.Errorf("connection %q not found", connID)
	}
	for i := range grants {
		if grants[i].AgentActorID == agentID {
			grants[i].Granted = granted
			if writePolicy != "" {
				grants[i].WritePolicy = writePolicy
			} else if grants[i].WritePolicy == "" {
				grants[i].WritePolicy = "auto"
			}
			grants[i].Revision++
			s.grantsByConn[connID] = grants
			return SettingsConnectionGrantSetDTO{
				ConnectionID: connID,
				Agent:        grants[i],
				Demo:         true,
			}, nil
		}
	}
	return SettingsConnectionGrantSetDTO{}, fmt.Errorf("agent %q not found for connection %q", agentID, connID)
}

func (s *settingsDepthDemoState) saveSearchKey(backendID string) (SettingsWebSearchMutationDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for i := range s.webSearch.Backends {
		if s.webSearch.Backends[i].ID == backendID {
			s.webSearch.Backends[i].KeyState = "saved"
			s.webSearch.Backends[i].Status = "ready"
			found = true
			break
		}
	}
	if !found {
		return SettingsWebSearchMutationDTO{}, fmt.Errorf("web search backend %q not found", backendID)
	}
	return SettingsWebSearchMutationDTO{
		WebSearch: api.WebSearchBackendList{
			Backends:      append([]api.WebSearchBackend(nil), s.webSearch.Backends...),
			CanSaveKeys:   s.webSearch.CanSaveKeys,
			DefaultSearch: s.webSearch.DefaultSearch,
			DefaultOpen:   s.webSearch.DefaultOpen,
		},
		BackendID:     backendID,
		DefaultSearch: s.webSearch.DefaultSearch,
		Demo:          true,
	}, nil
}

func (s *settingsDepthDemoState) deleteSearchKey(backendID string) (SettingsWebSearchMutationDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	for i := range s.webSearch.Backends {
		if s.webSearch.Backends[i].ID == backendID {
			s.webSearch.Backends[i].KeyState = "missing"
			s.webSearch.Backends[i].Status = "unconfigured"
			found = true
			break
		}
	}
	if !found {
		return SettingsWebSearchMutationDTO{}, fmt.Errorf("web search backend %q not found", backendID)
	}
	if s.webSearch.DefaultSearch == backendID {
		s.webSearch.DefaultSearch = "duckduckgo"
	}
	return SettingsWebSearchMutationDTO{
		WebSearch: api.WebSearchBackendList{
			Backends:      append([]api.WebSearchBackend(nil), s.webSearch.Backends...),
			CanSaveKeys:   s.webSearch.CanSaveKeys,
			DefaultSearch: s.webSearch.DefaultSearch,
			DefaultOpen:   s.webSearch.DefaultOpen,
		},
		BackendID:     backendID,
		DefaultSearch: s.webSearch.DefaultSearch,
		Demo:          true,
	}, nil
}

func (s *settingsDepthDemoState) setSearchDefault(backendID string) (SettingsWebSearchMutationDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if backendID == "" {
		s.webSearch.DefaultSearch = ""
	} else {
		found := false
		for _, b := range s.webSearch.Backends {
			if b.ID == backendID {
				found = true
				break
			}
		}
		if !found {
			return SettingsWebSearchMutationDTO{}, fmt.Errorf("web search backend %q not found", backendID)
		}
		s.webSearch.DefaultSearch = backendID
	}
	return SettingsWebSearchMutationDTO{
		WebSearch: api.WebSearchBackendList{
			Backends:      append([]api.WebSearchBackend(nil), s.webSearch.Backends...),
			CanSaveKeys:   s.webSearch.CanSaveKeys,
			DefaultSearch: s.webSearch.DefaultSearch,
			DefaultOpen:   s.webSearch.DefaultOpen,
		},
		BackendID:     backendID,
		DefaultSearch: s.webSearch.DefaultSearch,
		Demo:          true,
	}, nil
}

func (s *settingsDepthDemoState) saveVoiceKey(provider string) SettingsVoiceKeyMutationDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := api.VoiceProviderKeyStatusC2{
		Source:     "saved",
		CanSave:    true,
		Configured: true,
	}
	switch provider {
	case "soniox":
		cp := st
		s.voicePolicy.SonioxKey = &cp
	case "xai":
		cp := st
		s.voicePolicy.XaiKey = &cp
	}
	return SettingsVoiceKeyMutationDTO{
		Provider:  provider,
		KeyStatus: st,
		Demo:      true,
	}
}

func (s *settingsDepthDemoState) edgeDTOLocked() SettingsEdgeDTO {
	st := s.edgeEngine.Status()
	st.Models = nonNilSlice(st.Models)
	st.BridgeModels = nonNilSlice(st.BridgeModels)
	st.BridgeModelDetails = nonNilSlice(st.BridgeModelDetails)
	return SettingsEdgeDTO{
		Prefs:              config.NormalizeEdgeAIPreferences(s.edgePrefs),
		Status:             st,
		ActiveBackendLabel: edgemodel.BackendDisplayName(st.ActiveBackend),
		DefaultBridgeURL:   edgemodel.DefaultLocalBridgeURL,
		CacheStats:         s.edgeCache,
		UsageSummary:       demoUsageSummary("7d"),
		Demo:               true,
	}
}

func (s *settingsDepthDemoState) getEdge() SettingsEdgeDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.edgeDTOLocked()
}

func (s *settingsDepthDemoState) setEdgeEnabled(enabled bool) SettingsEdgeDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.edgePrefs.Enabled = enabled
	s.edgePrefs = config.NormalizeEdgeAIPreferences(s.edgePrefs)
	s.edgeEngine.Configure(s.edgePrefs)
	return s.edgeDTOLocked()
}

func (s *settingsDepthDemoState) updateEdgePrefs(fn func(config.EdgeAIPreferences) config.EdgeAIPreferences) SettingsEdgeDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.edgePrefs = config.NormalizeEdgeAIPreferences(fn(s.edgePrefs))
	s.edgeEngine.Configure(s.edgePrefs)
	return s.edgeDTOLocked()
}

func (s *settingsDepthDemoState) loadEdgeModel(id edgemodel.ModelID) (SettingsEdgeDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.edgeEngine.LoadModel(id); err != nil {
		return SettingsEdgeDTO{}, err
	}
	return s.edgeDTOLocked(), nil
}

func (s *settingsDepthDemoState) unloadEdgeModel(id edgemodel.ModelID) (SettingsEdgeDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.edgeEngine.UnloadModel(id); err != nil {
		return SettingsEdgeDTO{}, err
	}
	return s.edgeDTOLocked(), nil
}

func (s *settingsDepthDemoState) probeEdgeBridge(bridgeURL string) SettingsEdgeDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	if bridgeURL != "" {
		s.edgePrefs.BridgeURL = bridgeURL
		s.edgePrefs = config.NormalizeEdgeAIPreferences(s.edgePrefs)
		s.edgeEngine.Configure(s.edgePrefs)
	}
	dto := s.edgeDTOLocked()
	dto.Status.LastProbeAt = time.Now().UTC()
	dto.Status.BridgeReachable = false
	dto.Status.LastProbeErr = "Demo mode: no local loopback bridge running; using instant built-in engine."
	return dto
}

func (s *settingsDepthDemoState) reindexEdge() SettingsEdgeReindexDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.edgeCache.Embeddings = s.edgeCache.MemoryEntries + s.edgeCache.WikiNodes
	dto := s.edgeDTOLocked()
	return SettingsEdgeReindexDTO{
		ReindexedCount: int(s.edgeCache.Embeddings),
		Edge:           dto,
		Demo:           true,
	}
}

func (s *settingsDepthDemoState) getPrivacyOverview(computerID string) SettingsPrivacyOverviewDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	cid := computerID
	cname := ""
	if cid == "" && len(s.privacyComps) > 0 {
		cid = s.privacyComps[0].ComputerID
	}
	for _, c := range s.privacyComps {
		if c.ComputerID == cid {
			cname = c.DisplayName
			break
		}
	}
	var ovCopy *api.PrivacyRouterOverview
	glossaryCount := 0
	if ov, ok := s.privacyOverview[cid]; ok && ov != nil {
		cp := *ov
		cp.Policy.BlockCategories = append([]string(nil), ov.Policy.BlockCategories...)
		cp.PendingDecisions = append([]api.PendingAirlockDecision(nil), ov.PendingDecisions...)
		cp.Savings.PerTask = append([]api.TaskSavingsBreakdown(nil), ov.Savings.PerTask...)
		ovCopy = &cp
		glossaryCount = ov.GlossaryCount
	}
	return SettingsPrivacyOverviewDTO{
		ComputerID:    cid,
		ComputerName:  cname,
		Computers:     append([]SettingsPrivacyComputerDTO(nil), s.privacyComps...),
		Overview:      ovCopy,
		GlossaryCount: glossaryCount,
		Demo:          true,
	}
}

func (s *settingsDepthDemoState) updatePrivacyPolicy(computerID string, patch api.PrivacyPolicyPatch) SettingsPrivacyPolicyResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	ov := s.privacyOverview[computerID]
	if ov == nil && len(s.privacyComps) > 0 {
		computerID = s.privacyComps[0].ComputerID
		ov = s.privacyOverview[computerID]
	}
	if ov == nil {
		return SettingsPrivacyPolicyResultDTO{ComputerID: computerID, Demo: true}
	}
	if patch.Mode != nil {
		ov.Policy.Mode = *patch.Mode
	}
	if patch.LocalClassifierEnabled != nil {
		ov.Policy.LocalClassifierEnabled = *patch.LocalClassifierEnabled
	}
	pol := ov.Policy
	pol.BlockCategories = append([]string(nil), ov.Policy.BlockCategories...)
	return SettingsPrivacyPolicyResultDTO{
		ComputerID: computerID,
		Policy:     pol,
		Demo:       true,
	}
}

func (s *settingsDepthDemoState) submitPrivacyDecision(computerID, decisionID string, choice api.PrivacyDecisionChoice) (SettingsPrivacyDecisionResultDTO, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	ov := s.privacyOverview[computerID]
	if ov == nil && len(s.privacyComps) > 0 {
		computerID = s.privacyComps[0].ComputerID
		ov = s.privacyOverview[computerID]
	}
	if ov == nil {
		return SettingsPrivacyDecisionResultDTO{}, fmt.Errorf("computer %q not found", computerID)
	}
	found := false
	next := make([]api.PendingAirlockDecision, 0, len(ov.PendingDecisions))
	for _, d := range ov.PendingDecisions {
		if d.DecisionID == decisionID {
			found = true
			continue
		}
		next = append(next, d)
	}
	if !found {
		return SettingsPrivacyDecisionResultDTO{}, fmt.Errorf("decision %q not found", decisionID)
	}
	ov.PendingDecisions = next
	switch choice {
	case api.PrivacyDecisionPseudonymize:
		ov.SessionAudit.Pseudonymized++
		ov.SessionAudit.TotalMasked += 3
	case api.PrivacyDecisionFallback:
		ov.Savings.TotalLocalCalls++
	case api.PrivacyDecisionAbort:
		ov.SessionAudit.BlockedCount++
	}
	return SettingsPrivacyDecisionResultDTO{
		ComputerID: computerID,
		DecisionID: decisionID,
		Choice:     string(choice),
		Submitted:  true,
		Demo:       true,
	}, nil
}

func (s *settingsDepthDemoState) getPushState() SettingsPushStateDTO {
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := s.pushState
	cp.RouteOptions = append([]string(nil), s.pushState.RouteOptions...)
	return cp
}

func (s *settingsDepthDemoState) configurePush(
	enabled, replies, decisions, whenActive bool,
	serviceURL, manualToken string,
) (SettingsPushStateDTO, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if serviceURL == "" {
		serviceURL = s.pushState.PushServiceURL
		if serviceURL == "" {
			serviceURL = api.DefaultPushServiceURL
		}
	}
	if manualToken != "" {
		parsed, ok := pushbridge.ParseToken(manualToken)
		if !ok {
			return SettingsPushStateDTO{}, "INVALID_PAYLOAD", pushbridge.ErrInvalidToken
		}
		s.pushState.Status.TokenKind = string(parsed.Kind)
		s.pushState.Status.TokenPreview = pushbridge.MaskToken(manualToken)
		switch parsed.Kind {
		case pushbridge.TokenKindFCM:
			s.pushState.Status.Transport = string(pushbridge.TransportModeDirectFCM)
		case pushbridge.TokenKindAPNs:
			s.pushState.Status.Transport = string(pushbridge.TransportModeDirectAPNs)
		case pushbridge.TokenKindExpo:
			s.pushState.Status.Transport = string(pushbridge.TransportModeExpo)
		}
		s.pushState.Status.EffectiveTransport = s.pushState.Status.Transport
	}

	s.pushState.PushEnabled = enabled
	s.pushState.PushReplies = replies
	s.pushState.PushDecisions = decisions
	s.pushState.PushWhenActive = whenActive
	s.pushState.PushServiceURL = serviceURL
	s.pushState.Status.Enabled = enabled
	s.pushState.Status.ServiceURL = serviceURL
	if !enabled {
		s.pushState.Status.GrantActive = false
		s.pushState.Status.GrantExpiresAt = ""
		s.pushState.Status.LastError = ""
		s.pushState.Status.LastErrorCode = ""
		s.pushState.Status.StatusHint = ""
	} else if s.pushState.Status.TokenPreview != "" {
		s.pushState.Status.GrantActive = true
		s.pushState.Status.GrantExpiresAt = time.Now().UTC().Add(30 * 24 * time.Hour).Format(time.RFC3339)
		s.pushState.Status.LastError = ""
		s.pushState.Status.LastErrorCode = ""
		s.pushState.Status.StatusHint = ""
	} else {
		s.pushState.Status.GrantActive = false
		s.pushState.Status.GrantExpiresAt = ""
	}

	cp := s.pushState
	cp.RouteOptions = append([]string(nil), s.pushState.RouteOptions...)
	return cp, "", nil
}

func (s *settingsDepthDemoState) syncLiveActivityGrant(
	tokenKind, rawToken, activityID string,
	handoffEnabled *bool,
) (SettingsLiveActivityGrantResultDTO, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.liveActivityGrants == nil {
		s.liveActivityGrants = map[string]string{}
	}
	preview := pushbridge.MaskToken(rawToken)
	s.liveActivityGrants[tokenKind] = preview
	if handoffEnabled != nil && !*handoffEnabled {
		s.pushState.Status.LiveActivityGrantActive = false
	} else {
		s.pushState.Status.LiveActivityGrantActive = len(s.liveActivityGrants) > 0
	}
	expiresAt := time.Now().UTC().Add(30 * 24 * time.Hour).Format(time.RFC3339)

	cp := s.pushState
	cp.RouteOptions = append([]string(nil), s.pushState.RouteOptions...)
	return SettingsLiveActivityGrantResultDTO{
		Synced:                  true,
		TokenKind:               tokenKind,
		ActivityID:              activityID,
		TokenPreview:            preview,
		ExpiresAt:               expiresAt,
		LiveActivityGrantActive: cp.Status.LiveActivityGrantActive,
		State:                   cp,
		Demo:                    true,
	}, "", nil
}

func (s *settingsDepthDemoState) clearLiveActivityGrant(tokenKind string) SettingsLiveActivityGrantResultDTO {
	s.mu.Lock()
	defer s.mu.Unlock()

	if tokenKind == "" {
		s.liveActivityGrants = map[string]string{}
	} else if s.liveActivityGrants != nil {
		delete(s.liveActivityGrants, tokenKind)
	}
	s.pushState.Status.LiveActivityGrantActive = len(s.liveActivityGrants) > 0

	cp := s.pushState
	cp.RouteOptions = append([]string(nil), s.pushState.RouteOptions...)
	return SettingsLiveActivityGrantResultDTO{
		Cleared:                 true,
		TokenKind:               tokenKind,
		LiveActivityGrantActive: cp.Status.LiveActivityGrantActive,
		State:                   cp,
		Demo:                    true,
	}
}
