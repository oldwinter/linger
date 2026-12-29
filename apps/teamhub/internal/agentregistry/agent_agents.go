package agentregistry

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"golang.org/x/text/unicode/norm"
)

const (
	// AgentRequestMaxBytes bounds an Agent command body.
	AgentRequestMaxBytes = 256 << 10
	// MaxSponsorGeneralAgents caps the General Agents of one Sponsor.
	MaxSponsorGeneralAgents = 500
)

var (
	// ErrAgentLimitReached reports a Sponsor that already has MaxSponsorGeneralAgents Agents.
	ErrAgentLimitReached = errors.New("Sponsor already has the maximum number of Agents")
	// ErrSponsorNotRoomMember reports a caller's Room its Sponsor is not in,
	// so nobody can admit a member on the Sponsor's behalf.
	ErrSponsorNotRoomMember = errors.New("Sponsor is not a member of the Room")
	// AgentInvocationPattern matches an Agent command invocation ID.
	AgentInvocationPattern = regexp.MustCompile(`^agent-invocation-sha256:[a-f0-9]{64}$`)
)

// sponsorAgent is a target the caller may read or change: an active General
// Agent of the caller's Sponsor, locked for the transaction.
type sponsorAgent struct {
	registration store.GetAgentRegistrationForUpdateRow
	name         string
}

func lockSponsorAgent(ctx context.Context, queries *store.Queries, tenantID, sponsorActorID, actorID string) (sponsorAgent, error) {
	row, err := queries.GetAgentRegistrationForUpdate(ctx, store.GetAgentRegistrationForUpdateParams{
		ActorID: actorID, TenantID: tenantID,
	})
	if err != nil {
		return sponsorAgent{}, err
	}
	if row.Status != "active" || row.AgentType != "general" ||
		EffectiveRegistrationOwner(row.UserArtifactOwnerActorID, row.RepresentedHumanActorID, row.CreatedByActorID) != sponsorActorID {
		return sponsorAgent{}, collaboration.ErrAgentSponsorRequired
	}
	actor, err := queries.GetActor(ctx, store.GetActorParams{ID: actorID, TenantID: tenantID})
	if err != nil {
		return sponsorAgent{}, err
	}
	return sponsorAgent{registration: row, name: actor.DisplayName}, nil
}

func sponsorAccountID(ctx context.Context, queries *store.Queries, auth agentauth.Authorization) (string, error) {
	sponsor, err := queries.GetActor(ctx, store.GetActorParams{ID: auth.SponsorActorID, TenantID: auth.TenantID})
	if err != nil {
		return "", err
	}
	if sponsor.Kind != "human" || !sponsor.AccountID.Valid || sponsor.AccountID.String == "" {
		return "", collaboration.ErrAgentSponsorRequired
	}
	return sponsor.AccountID.String, nil
}

// lockAgentProfileTarget serializes profile changes of one Agent. Take it
// before authorization share-locks the caller's registration: two concurrent
// changes of the same Agent would otherwise deadlock upgrading those locks.
func lockAgentProfileTarget(ctx context.Context, queries *store.Queries, tenantID, actorID string) error {
	return queries.AcquireAdvisoryTransactionLock(ctx, "agent-profile:"+tenantID+":"+actorID)
}

// NormalizedAgentText trims and NFC-normalizes an optional profile field.
func NormalizedAgentText(value *string) *string {
	if value == nil {
		return nil
	}
	normalized := norm.NFC.String(strings.TrimSpace(*value))
	return &normalized
}

// MaxNameRunes is the contract's Agent name bound in characters.
const MaxNameRunes = 120

// MaxDescriptionRunes is the contract's Agent description bound in characters.
const MaxDescriptionRunes = 1000

// MaxInstructionsRunes is the contract's Agent instructions bound in characters.
const MaxInstructionsRunes = 50000

// ValidAgentProfileChange enforces the contract limits on provided fields.
func ValidAgentProfileChange(change AgentProfileChange) bool {
	if change.Name != nil && (*change.Name == "" || utf8.RuneCountInString(*change.Name) > MaxNameRunes || !utf8.ValidString(*change.Name)) {
		return false
	}
	if change.Description != nil && (utf8.RuneCountInString(*change.Description) > MaxDescriptionRunes || !utf8.ValidString(*change.Description)) {
		return false
	}
	if change.Instructions != nil && (*change.Instructions == "" || utf8.RuneCountInString(*change.Instructions) > MaxInstructionsRunes ||
		!utf8.ValidString(*change.Instructions) || collaboration.IsUninitializedAgentProfile(*change.Instructions)) {
		return false
	}
	return true
}

// CreatedSponsorAgent is the Actor ID and effective runtime configuration of a
// newly registered General Agent.
type CreatedSponsorAgent struct {
	ActorID string
	Runtime httpapi.AgentRuntimeConfig
}

// CreateSponsorAgent registers a General Agent of the Sponsor inheriting the
// initiating Agent's effective runtime, falling back to the Sponsor's Another
// Me (Linger) and then the Computer default. key makes it idempotent.
func (s *Service) CreateSponsorAgent(ctx context.Context, accountID, tenantID, callerActorID string, change AgentProfileChange, key string) (string, error) {
	created, err := s.CreateSponsorAgentWithRuntime(ctx, accountID, tenantID, callerActorID, change, RuntimeOverride{}, key)
	if err != nil {
		return "", err
	}
	return created.ActorID, nil
}

// CreateSponsorAgentWithRuntime registers a General Agent of the Sponsor in a
// single transaction, honoring optional explicit runtime overrides and
// otherwise inheriting from callerActorID -> Sponsor's Another Me -> Computer
// default. key makes it idempotent without conflating runtime drift on retries.
func (s *Service) CreateSponsorAgentWithRuntime(
	ctx context.Context,
	accountID, tenantID, callerActorID string,
	change AgentProfileChange,
	override RuntimeOverride,
	key string,
) (CreatedSponsorAgent, error) {
	if err := override.Validate(); err != nil {
		return CreatedSponsorAgent{}, err
	}
	override = override.Normalized()
	agentType, visibility := httpapi.CreatableAgentTypeGeneral, httpapi.AgentVisibilityScopeSponsor
	createReq := httpapi.TenantAgentCreateRequest{
		Name:            *change.Name,
		Description:     change.Description,
		Instructions:    *change.Instructions,
		AgentType:       &agentType,
		VisibilityScope: &visibility,
	}
	if !override.Empty() {
		createReq.Runtime = runtimeCreateConfigFromOverride(override)
	}
	result, err := s.executeTenantAgentRegistration(ctx, accountID, tenantID, createReq, key, false, callerActorID)
	if err != nil {
		return CreatedSponsorAgent{}, err
	}
	return decodeCreatedSponsorAgent(result.Body)
}

func runtimeCreateConfigFromOverride(override RuntimeOverride) *httpapi.AgentRuntimeCreateConfig {
	n := override.Normalized()
	if n.Empty() {
		return nil
	}
	cfg := &httpapi.AgentRuntimeCreateConfig{}
	if n.Model != "" {
		m := n.Model
		cfg.Model = &m
	}
	if n.ReasoningEffort != nil {
		eff := *n.ReasoningEffort
		cfg.ReasoningEffort = &eff
	}
	if n.ComputerID != "" || n.WorkspaceGrantID != "" || n.RuntimeType != "" {
		localType := httpapi.AgentRuntimeCreatePlacementTypeLocal
		placement := &httpapi.AgentRuntimeCreatePlacement{Type: &localType}
		if n.ComputerID != "" {
			cid := n.ComputerID
			placement.ComputerId = &cid
		}
		if n.WorkspaceGrantID != "" {
			gid := n.WorkspaceGrantID
			placement.WorkspaceGrantId = &gid
		}
		if n.RuntimeType != "" {
			rt := httpapi.LocalRuntimeType(n.RuntimeType)
			placement.RuntimeType = &rt
		}
		cfg.Placement = placement
	}
	return cfg
}

func decodeCreatedSponsorAgent(body []byte) (CreatedSponsorAgent, error) {
	var created httpapi.TenantAgent
	if err := json.Unmarshal(body, &created); err != nil {
		return CreatedSponsorAgent{}, err
	}
	if created.Actor.Id == "" {
		return CreatedSponsorAgent{}, errors.New("created Agent has no Actor")
	}
	return CreatedSponsorAgent{
		ActorID: created.Actor.Id,
		Runtime: created.Runtime,
	}, nil
}

// AgentChangeRequest is the stored change a decision runs.
type AgentChangeRequest struct {
	Name            *string `json:"name,omitempty"`
	Description     *string `json:"description,omitempty"`
	Prompt          *string `json:"prompt,omitempty"`
	RuntimeType     *string `json:"runtime_type,omitempty"`
	Model           *string `json:"model,omitempty"`
	ReasoningEffort *string `json:"reasoning_effort,omitempty"`
}

func agentChangeRequestOf(change AgentProfileChange, override RuntimeOverride) AgentChangeRequest {
	req := AgentChangeRequest{Name: change.Name, Description: change.Description, Prompt: change.Instructions}
	n := override.Normalized()
	if n.RuntimeType != "" {
		v := n.RuntimeType
		req.RuntimeType = &v
	}
	if n.Model != "" {
		v := n.Model
		req.Model = &v
	}
	if n.ReasoningEffort != nil {
		v := *n.ReasoningEffort
		req.ReasoningEffort = &v
	}
	return req
}

// Change is the profile change the stored request names.
func (request AgentChangeRequest) Change() AgentProfileChange {
	return AgentProfileChange{Name: request.Name, Description: request.Description, Instructions: request.Prompt}
}

// RuntimeOverride returns any explicit runtime overrides captured when the
// Agent creation decision card was requested.
func (request AgentChangeRequest) RuntimeOverride() RuntimeOverride {
	var out RuntimeOverride
	if request.RuntimeType != nil {
		out.RuntimeType = strings.TrimSpace(*request.RuntimeType)
	}
	if request.Model != nil {
		out.Model = strings.TrimSpace(*request.Model)
	}
	if request.ReasoningEffort != nil {
		v := strings.TrimSpace(*request.ReasoningEffort)
		out.ReasoningEffort = &v
	}
	return out
}

func agentCreateCard(change AgentProfileChange) typedcard.AgentChangeView {
	card := typedcard.AgentChangeView{Action: "create", AgentName: *change.Name}
	card.Changes = append(card.Changes, typedcard.AgentChange{Field: "name", After: *change.Name})
	if *change.Description != "" {
		card.Changes = append(card.Changes, typedcard.AgentChange{Field: "description", After: *change.Description})
	}
	card.Changes = append(card.Changes, typedcard.AgentChange{Field: "prompt", After: *change.Instructions})
	return card
}

func agentUpdateCard(target sponsorAgent, change AgentProfileChange) typedcard.AgentChangeView {
	card := typedcard.AgentChangeView{
		Action: "update", TargetActorID: target.registration.ActorID, AgentName: target.name,
	}
	add := func(field string, before string, after *string) {
		if after != nil {
			card.Changes = append(card.Changes, typedcard.AgentChange{Field: field, Before: &before, After: *after})
		}
	}
	add("name", target.name, change.Name)
	add("description", target.registration.Description, change.Description)
	add("prompt", target.registration.Instructions, change.Instructions)
	return card
}

func mustJSON(value any) []byte {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return encoded
}
