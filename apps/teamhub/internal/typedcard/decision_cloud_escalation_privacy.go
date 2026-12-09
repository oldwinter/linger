package typedcard

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	cloudEscalationPrivacyTTL        = 10 * time.Minute
	maxCloudEscalationItems          = 64
	maxCloudEscalationPreviewRunes   = 4000
	maxCloudEscalationReasonRunes    = 160
	maxCloudEscalationIDLen          = 128
	maxCloudEscalationRedactedRunes  = 64
	cloudEscalationChoiceMask        = "mask_and_escalate"
	cloudEscalationChoiceFallback    = "fallback_local"
	cloudEscalationChoiceSendRawOnce = "send_original_once"
)

// CloudEscalationPrivacyDecision opens a Sponsor-locked Level 2 privacy review
// card in a Room before a Mode A local-to-cloud escalation brief is dispatched.
// Raw secrets remain strictly in volatile Local Computer Daemon RAM.
type CloudEscalationPrivacyDecision struct {
	Request CloudEscalationPrivacyRequest
	View    CloudEscalationPrivacyView
}

// CloudEscalationPrivacyRequest freezes the non-secret escalation identifier
// and owner binding stored on the decision row.
type CloudEscalationPrivacyRequest struct {
	EscalationID   string `json:"escalation_id"`
	ComputerID     string `json:"computer_id"`
	SponsorActorID string `json:"sponsor_actor_id"`
	TargetRuntime  string `json:"target_runtime"`
	TargetModel    string `json:"target_model,omitempty"`
}

// CloudEscalationPrivacyFindingItem is the secret-free item shown on the Room
// inline card so the human can review or uncheck false positives.
type CloudEscalationPrivacyFindingItem struct {
	Index           int     `json:"index"`
	Category        string  `json:"category"`
	Label           string  `json:"label"`
	Placeholder     string  `json:"placeholder"`
	Risk            string  `json:"risk"`
	Source          string  `json:"source"`
	Confidence      float64 `json:"confidence,omitempty"`
	RedactedPreview string  `json:"redacted_preview"`
	MaskedByDefault bool    `json:"masked_by_default"`
	SnippetIndex    int     `json:"snippet_index,omitempty"`
}

// CloudEscalationPrivacyView is the secret-free view serialized onto a
// cloud_escalation_privacy Typed Card. CanRemember is always false.
type CloudEscalationPrivacyView struct {
	EscalationID          string                              `json:"escalation_id"`
	ComputerID            string                              `json:"computer_id"`
	RouteFrom             string                              `json:"route_from"`
	RouteTo               string                              `json:"route_to"`
	TargetModel           string                              `json:"target_model,omitempty"`
	Reason                string                              `json:"reason,omitempty"`
	ChannelKind           string                              `json:"channel_kind"`
	WorkspaceRiskWarning  bool                                `json:"workspace_risk_warning"`
	EngineUsed            string                              `json:"engine_used"`
	BlockReason           string                              `json:"block_reason,omitempty"`
	SanitizedBriefPreview string                              `json:"sanitized_brief_preview"`
	TotalMasked           int                                 `json:"total_masked"`
	EntityCounts          map[string]int                      `json:"entity_counts,omitempty"`
	Items                 []CloudEscalationPrivacyFindingItem `json:"items"`
	CanRemember           bool                                `json:"can_remember"`
}

func validCloudEscalationEngine(raw string) bool {
	switch strings.TrimSpace(raw) {
	case "l1_only", "hot_llm", "dedicated_ner", "cascade":
		return true
	default:
		return false
	}
}

func validCloudEscalationRisk(raw string) bool {
	switch strings.TrimSpace(raw) {
	case "low", "medium", "high", "critical":
		return true
	default:
		return false
	}
}

func (c CloudEscalationPrivacyDecision) draft() (decisionDraft, error) {
	req := c.Request
	req.EscalationID = strings.TrimSpace(req.EscalationID)
	req.ComputerID = strings.TrimSpace(req.ComputerID)
	req.SponsorActorID = strings.TrimSpace(req.SponsorActorID)
	req.TargetRuntime = strings.TrimSpace(req.TargetRuntime)
	req.TargetModel = strings.TrimSpace(req.TargetModel)

	if req.EscalationID == "" || len(req.EscalationID) > maxCloudEscalationIDLen ||
		req.ComputerID == "" || len(req.ComputerID) > maxCloudEscalationIDLen ||
		req.SponsorActorID == "" || req.TargetRuntime == "" || len(req.TargetRuntime) > 64 {
		return decisionDraft{}, ErrInvalid
	}

	view := c.View
	if view.CanRemember {
		return decisionDraft{}, ErrInvalid
	}
	view.EscalationID = strings.TrimSpace(view.EscalationID)
	view.ComputerID = strings.TrimSpace(view.ComputerID)
	view.RouteFrom = strings.TrimSpace(view.RouteFrom)
	if view.RouteFrom == "" {
		view.RouteFrom = "local"
	}
	view.RouteTo = strings.TrimSpace(view.RouteTo)
	if view.RouteTo == "" {
		view.RouteTo = req.TargetRuntime
	}
	view.TargetModel = strings.TrimSpace(view.TargetModel)
	view.Reason = strings.TrimSpace(view.Reason)
	view.ChannelKind = strings.TrimSpace(view.ChannelKind)
	view.EngineUsed = strings.TrimSpace(view.EngineUsed)
	view.BlockReason = strings.TrimSpace(view.BlockReason)
	view.SanitizedBriefPreview = strings.TrimSpace(view.SanitizedBriefPreview)

	if view.EscalationID != req.EscalationID || view.ComputerID != req.ComputerID {
		return decisionDraft{}, ErrInvalid
	}
	if view.ChannelKind != "protected" && view.ChannelKind != "direct" {
		return decisionDraft{}, ErrInvalid
	}
	if !validCloudEscalationEngine(view.EngineUsed) {
		return decisionDraft{}, ErrInvalid
	}
	if view.TotalMasked < 0 || len(view.Items) > maxCloudEscalationItems {
		return decisionDraft{}, ErrInvalid
	}
	if utf8.RuneCountInString(view.SanitizedBriefPreview) > maxCloudEscalationPreviewRunes {
		return decisionDraft{}, ErrInvalid
	}
	if utf8.RuneCountInString(view.Reason) > maxCloudEscalationReasonRunes ||
		utf8.RuneCountInString(view.BlockReason) > maxCloudEscalationReasonRunes {
		return decisionDraft{}, ErrInvalid
	}

	cleanedItems := make([]CloudEscalationPrivacyFindingItem, 0, len(view.Items))
	for _, item := range view.Items {
		item.Category = strings.TrimSpace(item.Category)
		item.Label = strings.TrimSpace(item.Label)
		item.Placeholder = strings.TrimSpace(item.Placeholder)
		item.Risk = strings.TrimSpace(item.Risk)
		item.Source = strings.TrimSpace(item.Source)
		item.RedactedPreview = strings.TrimSpace(item.RedactedPreview)
		if item.Index < 0 || item.Category == "" || len(item.Category) > 64 ||
			item.Label == "" || len(item.Label) > 128 ||
			item.Placeholder == "" || len(item.Placeholder) > 64 ||
			!validCloudEscalationRisk(item.Risk) ||
			item.RedactedPreview == "" || utf8.RuneCountInString(item.RedactedPreview) > maxCloudEscalationRedactedRunes {
			return decisionDraft{}, ErrInvalid
		}
		cleanedItems = append(cleanedItems, item)
	}
	view.Items = cleanedItems

	return decisionDraft{
		kind:     DecisionKindCloudEscalationPrivacy,
		text:     cloudEscalationPrivacyTitle(view),
		request:  req,
		view:     view,
		lifetime: cloudEscalationPrivacyTTL,
	}, nil
}

func cloudEscalationPrivacyTitle(view CloudEscalationPrivacyView) string {
	target := strings.TrimSpace(view.RouteTo)
	if target == "" {
		target = "cloud"
	}
	if view.TotalMasked > 0 {
		return fmt.Sprintf("Privacy check before escalating to %s (%d items)", target, view.TotalMasked)
	}
	return fmt.Sprintf("Privacy check before escalating to %s", target)
}

func normalizeCloudEscalationPrivacyAnswer(viewBytes json.RawMessage, command DecisionAnswerCommand) (decisionAnswer, string, error) {
	if command.Remember || command.ApprovalScope != "" || command.ConnectionID != "" ||
		len(command.Links) > 0 || len(command.AttachmentUploadIDs) > 0 {
		return decisionAnswer{}, "", ErrInvalid
	}
	var view CloudEscalationPrivacyView
	if len(viewBytes) > 0 {
		if err := json.Unmarshal(viewBytes, &view); err != nil {
			return decisionAnswer{}, "", ErrInvalid
		}
	}

	switch command.Decision {
	case "deny":
		if len(command.Answers) > 0 {
			return decisionAnswer{}, "", ErrInvalid
		}
		return decisionAnswer{
			Decision: "deny",
			Comment:  command.Comment,
			Answers:  map[string]any{"choice": cloudEscalationChoiceFallback},
		}, "denied", nil

	case "approve":
		if command.Comment != "" {
			return decisionAnswer{}, "", ErrInvalid
		}
		choice := cloudEscalationChoiceMask
		var unmasked []string
		for k, v := range command.Answers {
			switch k {
			case "choice":
				s, ok := v.(string)
				if !ok {
					return decisionAnswer{}, "", ErrInvalid
				}
				trimmed := strings.TrimSpace(s)
				if trimmed != cloudEscalationChoiceMask && trimmed != cloudEscalationChoiceSendRawOnce {
					return decisionAnswer{}, "", ErrInvalid
				}
				choice = trimmed
			case "unmasked_indices":
				arr, ok := v.([]any)
				if !ok {
					strArr, okStr := v.([]string)
					if !okStr {
						return decisionAnswer{}, "", ErrInvalid
					}
					for _, s := range strArr {
						arr = append(arr, s)
					}
				}
				if len(arr) > maxCloudEscalationItems {
					return decisionAnswer{}, "", ErrInvalid
				}
				seen := make(map[string]struct{}, len(arr))
				for _, elem := range arr {
					s, ok := elem.(string)
					if !ok {
						return decisionAnswer{}, "", ErrInvalid
					}
					idx, err := strconv.Atoi(strings.TrimSpace(s))
					if err != nil || idx < 0 || (len(view.Items) > 0 && idx >= len(view.Items)) {
						return decisionAnswer{}, "", ErrInvalid
					}
					canon := strconv.Itoa(idx)
					if _, dup := seen[canon]; dup {
						continue
					}
					seen[canon] = struct{}{}
					unmasked = append(unmasked, canon)
				}
			default:
				return decisionAnswer{}, "", ErrInvalid
			}
		}
		ansMap := map[string]any{"choice": choice}
		if len(unmasked) > 0 {
			ansMap["unmasked_indices"] = unmasked
		}
		return decisionAnswer{
			Decision: "approve",
			Answers:  ansMap,
		}, "answered", nil

	default:
		return decisionAnswer{}, "", ErrInvalid
	}
}

func cloudEscalationPrivacyNoticeText(
	decisionID string,
	view CloudEscalationPrivacyView,
	status string,
	answer decisionAnswer,
) string {
	switch status {
	case "answered":
		choice, _ := answer.Answers["choice"].(string)
		if choice == "" {
			choice = cloudEscalationChoiceMask
		}
		return fmt.Sprintf("Cloud escalation privacy decision %s approved (%s) for %s.", decisionID, choice, view.RouteTo)
	case "denied":
		return deniedNotice(fmt.Sprintf("Cloud escalation privacy decision %s declined — stay local.", decisionID), answer.Comment)
	case "expired":
		return fmt.Sprintf("Cloud escalation privacy decision %s expired without confirmation — stay local.", decisionID)
	default:
		return ""
	}
}
