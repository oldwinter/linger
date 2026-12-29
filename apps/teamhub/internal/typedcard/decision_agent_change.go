package typedcard

import (
	"encoding/json"
	"fmt"
	"strings"
)

// AgentChange action values stored on AgentChangeView.Action.
const (
	AgentChangeActionCreate       = "create"
	AgentChangeActionUpdate       = "update"
	AgentChangeActionSkillPublish = "skill_publish"
	AgentChangeActionSkillInstall = "skill_install"
)

// AgentSkillReviewView presents the security review details for an Agent-triggered
// Skill publish or install confirmation card.
type AgentSkillReviewView struct {
	Action             string   `json:"action"`
	SkillName          string   `json:"skill_name"`
	Description        string   `json:"description,omitempty"`
	ManifestVersion    string   `json:"manifest_version,omitempty"`
	Source             string   `json:"source"`
	AllowedTools       []string `json:"allowed_tools"`
	AllowedToolsStatus string   `json:"allowed_tools_status"`
	ElevatedTools      []string `json:"elevated_tools,omitempty"`
	PackageSHA256      string   `json:"package_sha256"`
	FileCount          int      `json:"file_count"`
}

// StagedSkillFileRef identifies one immutable object staged for a pending Skill
// publish or install decision. Nothing is bound until the Sponsor approves.
type StagedSkillFileRef struct {
	Path      string `json:"path"`
	MediaType string `json:"media_type"`
	SizeBytes int64  `json:"size_bytes"`
	SHA256Hex string `json:"sha256_hex"`
	ObjectKey string `json:"object_key"`
}

// AgentSkillPublishRequest stores the verified staged Skill package bound to a
// pending confirmation decision so approval executes idempotently once.
type AgentSkillPublishRequest struct {
	AgentManagementID string               `json:"agent_management_id"`
	OperationID       string               `json:"operation_id"`
	Action            string               `json:"action"`
	Source            string               `json:"source"`
	PackageSHA256     string               `json:"package_sha256"`
	StagedFiles       []StagedSkillFileRef `json:"staged_files"`
}

// AgentChangeView is what the sponsor reads on an Agent change decision.
type AgentChangeView struct {
	// Action is "create", "update", "skill_publish", or "skill_install".
	Action        string                `json:"action"`
	TargetActorID string                `json:"target_actor_id,omitempty"`
	AgentName     string                `json:"agent_name"`
	Changes       []AgentChange         `json:"changes"`
	SkillReview   *AgentSkillReviewView `json:"skill_review,omitempty"`
}

// AgentChange is one field's current and new value.
type AgentChange struct {
	// Field is "name", "description", or "prompt".
	Field  string  `json:"field"`
	Before *string `json:"before,omitempty"`
	After  string  `json:"after"`
}

// AgentChangeRequest is the exact change an Agent change decision runs. An
// update names its target and the configuration revision the card showed.
type AgentChangeRequest struct {
	TargetActorID    string `json:"target_actor_id,omitempty"`
	ExpectedRevision int64  `json:"expected_revision,omitempty"`
	// Change is the stored profile change, in the shape the app reads.
	Change       any                       `json:"change,omitempty"`
	SkillPublish *AgentSkillPublishRequest `json:"skill_publish,omitempty"`
}

// AgentChangeDecision binds a decision card to the exact change it runs.
type AgentChangeDecision struct {
	Request AgentChangeRequest
	View    AgentChangeView
}

// IsSkillAction reports whether an AgentChangeView represents a Skill publish
// or install confirmation rather than an Agent profile mutation.
func (v AgentChangeView) IsSkillAction() bool {
	return v.Action == AgentChangeActionSkillPublish || v.Action == AgentChangeActionSkillInstall
}

// agentChangeTitle is the card's title, the same in the Room and in the
// Agent's notice.
func agentChangeTitle(view AgentChangeView) string {
	switch view.Action {
	case AgentChangeActionCreate:
		return "Create Agent “" + view.AgentName + "”"
	case AgentChangeActionSkillInstall:
		name := view.AgentName
		if view.SkillReview != nil && strings.TrimSpace(view.SkillReview.SkillName) != "" {
			name = view.SkillReview.SkillName
		}
		return "Install Skill “" + name + "”"
	case AgentChangeActionSkillPublish:
		name := view.AgentName
		if view.SkillReview != nil && strings.TrimSpace(view.SkillReview.SkillName) != "" {
			name = view.SkillReview.SkillName
		}
		return "Publish Skill “" + name + "”"
	default:
		return "Change Agent “" + view.AgentName + "”"
	}
}

func agentChangeNoticeText(decisionID string, view AgentChangeView, status, comment string, result decisionStoredResult) string {
	if view.IsSkillAction() {
		return skillChangeNoticeText(decisionID, view, status, comment, result)
	}
	prefix := fmt.Sprintf("Agent change confirmation %s (%s): ", decisionID, agentChangeTitle(view))
	switch status {
	case "succeeded":
		if view.Action == "create" {
			var created struct {
				ActorID string `json:"actor_id"`
			}
			_ = json.Unmarshal(result.Data, &created)
			return prefix + fmt.Sprintf("the sponsor approved it and TeamHub created the Agent (actor_id %s). It joined no Room; the sponsor can talk to it in its direct chat.", created.ActorID)
		}
		return prefix + "the sponsor approved it and TeamHub applied the change."
	case "failed":
		return prefix + "the sponsor approved it, but it was not applied: " + result.Outcome
	case "denied":
		return deniedNotice(prefix+"the sponsor denied it, so nothing changed.", comment)
	default:
		return prefix + "nobody approved it within 24 hours, so nothing changed."
	}
}

func skillChangeNoticeText(decisionID string, view AgentChangeView, status, comment string, result decisionStoredResult) string {
	verb := "published"
	if view.Action == AgentChangeActionSkillInstall {
		verb = "installed"
	}
	prefix := fmt.Sprintf("Skill confirmation %s (%s): ", decisionID, agentChangeTitle(view))
	switch status {
	case "succeeded":
		var published struct {
			SkillID         string `json:"skill_id"`
			Name            string `json:"name"`
			ManifestVersion string `json:"manifest_version"`
			BindingVersion  int64  `json:"binding_version"`
		}
		_ = json.Unmarshal(result.Data, &published)
		return prefix + fmt.Sprintf(
			"the sponsor approved it and TeamHub %s the Skill (skill_id %s, version %s, binding_version %d). It becomes available on the next Run.",
			verb, published.SkillID, published.ManifestVersion, published.BindingVersion,
		)
	case "failed":
		if result.FenceStatus == "pending" {
			return prefix + "the sponsor approved it, and this attempt did not apply (" + result.Outcome + "); final confirmation is pending while TeamHub verifies whether a concurrent publish succeeded."
		}
		return prefix + "the sponsor approved it, but it was not applied: " + result.Outcome
	case "denied":
		return deniedNotice(prefix+"the sponsor denied it, so the Skill was not "+verb+".", comment)
	default:
		return prefix + "nobody approved it within 24 hours, so the Skill was not " + verb + "."
	}
}
