package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// PersonalMomentCategory enumerates Personal Pulse Moments filter categories.
type PersonalMomentCategory string

const (
	PersonalMomentCategoryAll         PersonalMomentCategory = "all"
	PersonalMomentCategoryAgentWork   PersonalMomentCategory = "agent_work"
	PersonalMomentCategoryGoalProof   PersonalMomentCategory = "goal_proof"
	PersonalMomentCategoryNeedsYou    PersonalMomentCategory = "needs_you"
	PersonalMomentCategoryReflections PersonalMomentCategory = "reflections"
)

// PersonalMomentFeedbackAction enumerates Personal Pulse Moment card feedback actions.
type PersonalMomentFeedbackAction string

const (
	PersonalMomentFeedbackTellSooner    PersonalMomentFeedbackAction = "tell_sooner"
	PersonalMomentFeedbackFollowUpLater PersonalMomentFeedbackAction = "follow_up_later"
	PersonalMomentFeedbackStaySilent    PersonalMomentFeedbackAction = "stay_silent"
	PersonalMomentFeedbackKeepNote      PersonalMomentFeedbackAction = "keep_note"
	PersonalMomentFeedbackAcknowledge   PersonalMomentFeedbackAction = "acknowledge"
)

// Personal Pulse v2 contract limits aligned with contracts/openapi/components/personal-pulse.yaml.
const (
	PersonalPulseFocusPromptMaxRunes    = 400
	PersonalPulseMutedTopicsMax         = 32
	PersonalPulseMutedTopicMaxRunes     = 120
	PersonalPulseMomentKeyMaxRunes      = 160
	PersonalPulseSubjectTitleMaxRunes   = 160
	PersonalPulseMomentKindMaxRunes     = 48
	PersonalPulseNoteMaxRunes           = 240
	PersonalPulseRuleTextMaxRunes       = 200
	PersonalPulseTopicSignatureMaxRunes = 160
	PersonalPulseEntityAnchorsMax       = 12
	PersonalPulseEntityAnchorMaxRunes   = 120
	PersonalPulseLocaleMaxRunes         = 32
	PersonalPulseTimezoneMaxRunes       = 64
	PersonalPulseIdeaTitleMaxRunes      = 140
	PersonalPulseIdeaSummaryMaxRunes    = 600
	PersonalPulseIdeaWhyNowMaxRunes     = 400
	PersonalPulseIdeaFirstStepMaxRunes  = 320
	PersonalPulseIdeaTagsMax            = 8
	PersonalPulseIdeaTagMaxRunes        = 32
	PersonalPulseIdeaRunPromptMaxRunes  = 1200
	PersonalPulseDefaultSnoozeHours     = 8
	PersonalPulseMinSnoozeHours         = 1
	PersonalPulseMaxSnoozeHours         = 168
	PersonalPulseMinTZOffsetMinutes     = -720
	PersonalPulseMaxTZOffsetMinutes     = 840
	PersonalPulseMinMorningHour         = 0
	PersonalPulseMaxMorningHour         = 23
)

var personalPulseDayRe = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)

// PersonalIdeaEvidenceItem is one scrubbed local source citation backing a Moment or Idea.
type PersonalIdeaEvidenceItem struct {
	Label string `json:"label"`
	Kind  string `json:"kind"`
	Ref   string `json:"ref,omitempty"`
	Date  string `json:"date,omitempty"`
}

// PersonalMomentProof attaches auditable status and digest evidence to a Moment card.
type PersonalMomentProof struct {
	Label  string `json:"label"`
	Status string `json:"status"`
	Digest string `json:"digest,omitempty"`
	Detail string `json:"detail,omitempty"`
}

// PersonalMomentRecommendedAction describes one next-step action on a Moment card.
type PersonalMomentRecommendedAction struct {
	Label      string `json:"label"`
	ActionKind string `json:"action_kind"`
	RoutePath  string `json:"route_path,omitempty"`
	RunPrompt  string `json:"run_prompt,omitempty"`
}

// PersonalMomentItem is one editorial entry in the private Moments feed.
type PersonalMomentItem struct {
	Key               string                           `json:"key"`
	Category          string                           `json:"category"`
	Kind              string                           `json:"kind"`
	Title             string                           `json:"title"`
	Summary           string                           `json:"summary"`
	Timestamp         string                           `json:"timestamp"`
	SourceLabel       string                           `json:"source_label"`
	SourceRef         string                           `json:"source_ref,omitempty"`
	RoutePath         string                           `json:"route_path,omitempty"`
	Proof             *PersonalMomentProof             `json:"proof,omitempty"`
	FeedbackAction    string                           `json:"feedback_action,omitempty"`
	FeedbackRuleID    string                           `json:"feedback_rule_id,omitempty"`
	IsNew             bool                             `json:"is_new,omitempty"`
	SnoozedUntil      string                           `json:"snoozed_until,omitempty"`
	Muted             bool                             `json:"muted,omitempty"`
	PriorityScore     int                              `json:"priority_score,omitempty"`
	GoalID            string                           `json:"goal_id,omitempty"`
	EvidenceRefs      []PersonalIdeaEvidenceItem       `json:"evidence_refs,omitempty"`
	RecommendedAction *PersonalMomentRecommendedAction `json:"recommended_action,omitempty"`
	TopicSignature    string                           `json:"topic_signature,omitempty"`
}

// PersonalMomentsFocusPriority is one of the top daily anchors on the Moments masthead.
type PersonalMomentsFocusPriority struct {
	Rank        int    `json:"rank"`
	Kind        string `json:"kind"`
	Title       string `json:"title"`
	Subtitle    string `json:"subtitle"`
	StatusLabel string `json:"status_label"`
	RoutePath   string `json:"route_path,omitempty"`
}

// PersonalMomentsDreamingRule summarizes one active or shadow Proactive Rule in Moments.
type PersonalMomentsDreamingRule struct {
	ID        string `json:"id"`
	Text      string `json:"text"`
	Status    string `json:"status"`
	Source    string `json:"source"`
	CreatedAt string `json:"created_at,omitempty"`
}

// PersonalMomentsMetrics summarizes live owner telemetry across Goals, Ideas, and rules.
type PersonalMomentsMetrics struct {
	ActiveGoals          int `json:"active_goals"`
	LockedContracts      int `json:"locked_contracts"`
	VerifiedCheckpoints  int `json:"verified_checkpoints"`
	FreshIdeas           int `json:"fresh_ideas"`
	CompletedWorkItems   int `json:"completed_work_items"`
	ActiveProactiveRules int `json:"active_proactive_rules"`
}

// PersonalMomentsEditionResponse matches PersonalMomentsEditionResponse in OpenAPI.
type PersonalMomentsEditionResponse struct {
	EditionSlot      string                         `json:"edition_slot"`
	ReferenceDay     string                         `json:"reference_day"`
	GeneratedAt      string                         `json:"generated_at"`
	Headline         string                         `json:"headline"`
	SummaryNarration string                         `json:"summary_narration"`
	Metrics          PersonalMomentsMetrics         `json:"metrics"`
	FocusPriorities  []PersonalMomentsFocusPriority `json:"focus_priorities"`
	Moments          []PersonalMomentItem           `json:"moments"`
	DreamingRules    []PersonalMomentsDreamingRule  `json:"dreaming_rules"`
	LastSeenAt       string                         `json:"last_seen_at,omitempty"`
	HiddenCount      int                            `json:"hidden_count,omitempty"`
	NewCount         int                            `json:"new_count,omitempty"`
	CluesCount       int                            `json:"clues_count,omitempty"`
	Locale           string                         `json:"locale,omitempty"`
	SynthesisMode    string                         `json:"synthesis_mode,omitempty"`
	Highlights       []string                       `json:"highlights,omitempty"`
	GenerationSource string                         `json:"generation_source,omitempty"`
	Generating       bool                           `json:"generating,omitempty"`
	ModelName        string                         `json:"model_name,omitempty"`
	CuratedCount     int                            `json:"curated_count,omitempty"`
	OverflowMoments  []PersonalMomentItem           `json:"overflow_moments,omitempty"`
}

// Normalize replaces nil slices with empty slices for stable JSON encoding.
func (r *PersonalMomentsEditionResponse) Normalize() {
	if r == nil {
		return
	}
	if r.FocusPriorities == nil {
		r.FocusPriorities = []PersonalMomentsFocusPriority{}
	}
	if r.Moments == nil {
		r.Moments = []PersonalMomentItem{}
	}
	if r.DreamingRules == nil {
		r.DreamingRules = []PersonalMomentsDreamingRule{}
	}
	if r.Highlights == nil {
		r.Highlights = []string{}
	}
	if r.OverflowMoments == nil {
		r.OverflowMoments = []PersonalMomentItem{}
	}
}

// PersonalMomentsEditionOptions configures GET /v0/tenants/{tenantId}/personal-pulse/moments.
type PersonalMomentsEditionOptions struct {
	Category        PersonalMomentCategory
	Day             string
	IncludeHidden   bool
	Locale          string
	Refresh         bool
	TZOffsetMinutes *int
}

// PersonalMomentFeedbackRequest matches PersonalMomentFeedbackRequest in OpenAPI.
type PersonalMomentFeedbackRequest struct {
	MomentKey      string                       `json:"moment_key"`
	Action         PersonalMomentFeedbackAction `json:"action"`
	SubjectTitle   string                       `json:"subject_title,omitempty"`
	MomentKind     string                       `json:"moment_kind,omitempty"`
	Note           string                       `json:"note,omitempty"`
	PromoteToRule  bool                         `json:"promote_to_rule,omitempty"`
	RuleText       string                       `json:"rule_text,omitempty"`
	SnoozeHours    int                          `json:"snooze_hours,omitempty"`
	Locale         string                       `json:"locale,omitempty"`
	TopicSignature string                       `json:"topic_signature,omitempty"`
	EntityAnchors  []string                     `json:"entity_anchors,omitempty"`
}

// PersonalMomentFeedbackResponse matches PersonalMomentFeedbackResponse in OpenAPI.
type PersonalMomentFeedbackResponse struct {
	MomentKey         string                       `json:"moment_key"`
	Action            PersonalMomentFeedbackAction `json:"action"`
	AppliedRuleID     string                       `json:"applied_rule_id,omitempty"`
	AppliedRuleText   string                       `json:"applied_rule_text,omitempty"`
	RecordedClue      bool                         `json:"recorded_clue,omitempty"`
	SnoozedUntil      string                       `json:"snoozed_until,omitempty"`
	Muted             bool                         `json:"muted,omitempty"`
	SavedToPocketNote bool                         `json:"saved_to_pocket_note"`
	UpdatedAt         string                       `json:"updated_at"`
}

// MarkPersonalMomentsSeenResponse matches MarkPersonalMomentsSeenResponse in OpenAPI.
type MarkPersonalMomentsSeenResponse struct {
	LastSeenAt string `json:"last_seen_at"`
}

// PersonalPulseCuration matches PersonalPulseCuration in OpenAPI.
type PersonalPulseCuration struct {
	FocusPrompt        string   `json:"focus_prompt"`
	MutedTopics        []string `json:"muted_topics"`
	AutoNightlyEnabled bool     `json:"auto_nightly_enabled"`
	LocalMorningHour   int      `json:"local_morning_hour"`
	Timezone           string   `json:"timezone"`
	UpdatedAt          string   `json:"updated_at,omitempty"`
}

// Normalize replaces nil slices with empty slices.
func (c *PersonalPulseCuration) Normalize() {
	if c == nil {
		return
	}
	if c.MutedTopics == nil {
		c.MutedTopics = []string{}
	}
}

// UpdatePersonalPulseCurationRequest matches UpdatePersonalPulseCurationRequest in OpenAPI.
type UpdatePersonalPulseCurationRequest struct {
	FocusPrompt        *string   `json:"focus_prompt,omitempty"`
	MutedTopics        *[]string `json:"muted_topics,omitempty"`
	AutoNightlyEnabled *bool     `json:"auto_nightly_enabled,omitempty"`
	LocalMorningHour   *int      `json:"local_morning_hour,omitempty"`
	Timezone           *string   `json:"timezone,omitempty"`
}

// CreatePersonalIdeaRequest matches CreatePersonalIdeaRequest in OpenAPI.
type CreatePersonalIdeaRequest struct {
	Title              string                     `json:"title"`
	Summary            string                     `json:"summary,omitempty"`
	WhyNow             string                     `json:"why_now,omitempty"`
	SuggestedFirstStep string                     `json:"suggested_first_step,omitempty"`
	OriginKind         string                     `json:"origin_kind,omitempty"`
	Tags               []string                   `json:"tags,omitempty"`
	Evidence           []PersonalIdeaEvidenceItem `json:"evidence,omitempty"`
	SuggestionCategory string                     `json:"suggestion_category,omitempty"`
	RunPrompt          string                     `json:"run_prompt,omitempty"`
}

// PersonalIdea matches PersonalIdea in OpenAPI.
type PersonalIdea struct {
	ID                 string                     `json:"id"`
	TenantID           string                     `json:"tenant_id"`
	OwnerActorID       string                     `json:"owner_actor_id"`
	SourceKey          string                     `json:"source_key,omitempty"`
	OriginKind         string                     `json:"origin_kind"`
	Status             string                     `json:"status"`
	Title              string                     `json:"title"`
	Summary            string                     `json:"summary"`
	WhyNow             string                     `json:"why_now"`
	SuggestedFirstStep string                     `json:"suggested_first_step"`
	Evidence           []PersonalIdeaEvidenceItem `json:"evidence"`
	Tags               []string                   `json:"tags"`
	Confidence         int                        `json:"confidence"`
	PromotedGoalID     string                     `json:"promoted_goal_id,omitempty"`
	LastRunRoomID      string                     `json:"last_run_room_id,omitempty"`
	Locale             string                     `json:"locale,omitempty"`
	SuggestionCategory string                     `json:"suggestion_category,omitempty"`
	RunPrompt          string                     `json:"run_prompt,omitempty"`
	TopicSignature     string                     `json:"topic_signature,omitempty"`
	CreatedAt          string                     `json:"created_at"`
	UpdatedAt          string                     `json:"updated_at"`
}

// Normalize replaces nil slices with empty slices.
func (i *PersonalIdea) Normalize() {
	if i == nil {
		return
	}
	if i.Evidence == nil {
		i.Evidence = []PersonalIdeaEvidenceItem{}
	}
	if i.Tags == nil {
		i.Tags = []string{}
	}
}

// IsValidPersonalMomentCategory checks whether category is a valid OpenAPI PersonalMomentCategory.
func IsValidPersonalMomentCategory(cat PersonalMomentCategory) bool {
	switch cat {
	case PersonalMomentCategoryAll,
		PersonalMomentCategoryAgentWork,
		PersonalMomentCategoryGoalProof,
		PersonalMomentCategoryNeedsYou,
		PersonalMomentCategoryReflections:
		return true
	default:
		return false
	}
}

// IsValidPersonalMomentFeedbackAction checks whether action is a valid OpenAPI PersonalMomentFeedbackAction.
func IsValidPersonalMomentFeedbackAction(action PersonalMomentFeedbackAction) bool {
	switch action {
	case PersonalMomentFeedbackTellSooner,
		PersonalMomentFeedbackFollowUpLater,
		PersonalMomentFeedbackStaySilent,
		PersonalMomentFeedbackKeepNote,
		PersonalMomentFeedbackAcknowledge:
		return true
	default:
		return false
	}
}

func hasControlRune(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func truncatePulseRunes(s string, maxRunes int) string {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" || maxRunes <= 0 {
		return ""
	}
	if utf8.RuneCountInString(trimmed) <= maxRunes {
		return trimmed
	}
	runes := []rune(trimmed)
	return strings.TrimSpace(string(runes[:maxRunes]))
}

// GetPersonalMomentsEdition calls GET /v0/tenants/{tenantId}/personal-pulse/moments.
func (c *Client) GetPersonalMomentsEdition(
	ctx context.Context,
	tenantID string,
	opts PersonalMomentsEditionOptions,
) (PersonalMomentsEditionResponse, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return PersonalMomentsEditionResponse{}, err
	}

	q := url.Values{}
	category := PersonalMomentCategory(strings.TrimSpace(string(opts.Category)))
	if category != "" {
		if !IsValidPersonalMomentCategory(category) {
			return PersonalMomentsEditionResponse{}, fmt.Errorf("api: invalid personal pulse category %q", category)
		}
		q.Set("category", string(category))
	}
	if day := strings.TrimSpace(opts.Day); day != "" {
		if !personalPulseDayRe.MatchString(day) {
			return PersonalMomentsEditionResponse{}, fmt.Errorf("api: invalid personal pulse day %q", day)
		}
		q.Set("day", day)
	}
	if opts.IncludeHidden {
		q.Set("include_hidden", "true")
	}
	if loc := strings.TrimSpace(opts.Locale); loc != "" {
		if utf8.RuneCountInString(loc) > PersonalPulseLocaleMaxRunes || hasControlRune(loc) {
			return PersonalMomentsEditionResponse{}, errors.New("api: invalid personal pulse locale")
		}
		q.Set("locale", loc)
	}
	if opts.Refresh {
		q.Set("refresh", "true")
	}
	if opts.TZOffsetMinutes != nil {
		off := *opts.TZOffsetMinutes
		if off < PersonalPulseMinTZOffsetMinutes || off > PersonalPulseMaxTZOffsetMinutes {
			return PersonalMomentsEditionResponse{}, fmt.Errorf("api: tz_offset_minutes %d out of range", off)
		}
		q.Set("tz_offset_minutes", strconv.Itoa(off))
	}

	endpoint := fmt.Sprintf("/v0/tenants/%s/personal-pulse/moments", url.PathEscape(tid))
	if encoded := q.Encode(); encoded != "" {
		endpoint += "?" + encoded
	}
	var out PersonalMomentsEditionResponse
	if err := c.DoJSON(ctx, http.MethodGet, endpoint, nil, &out); err != nil {
		return PersonalMomentsEditionResponse{}, err
	}
	out.Normalize()
	return out, nil
}

// MarkPersonalMomentsSeen calls POST /v0/tenants/{tenantId}/personal-pulse/moments/seen.
func (c *Client) MarkPersonalMomentsSeen(ctx context.Context, tenantID string) (MarkPersonalMomentsSeenResponse, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return MarkPersonalMomentsSeenResponse{}, err
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/personal-pulse/moments/seen", url.PathEscape(tid))
	var out MarkPersonalMomentsSeenResponse
	if err := c.DoJSON(ctx, http.MethodPost, endpoint, nil, &out); err != nil {
		return MarkPersonalMomentsSeenResponse{}, err
	}
	return out, nil
}

// RecordPersonalMomentFeedback calls POST /v0/tenants/{tenantId}/personal-pulse/moments/feedback.
func (c *Client) RecordPersonalMomentFeedback(
	ctx context.Context,
	tenantID string,
	req PersonalMomentFeedbackRequest,
) (PersonalMomentFeedbackResponse, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return PersonalMomentFeedbackResponse{}, err
	}
	key := strings.TrimSpace(req.MomentKey)
	if key == "" || utf8.RuneCountInString(key) > PersonalPulseMomentKeyMaxRunes || hasControlRune(key) {
		return PersonalMomentFeedbackResponse{}, errors.New("api: moment_key is required and must be within 160 characters")
	}
	action := PersonalMomentFeedbackAction(strings.TrimSpace(string(req.Action)))
	if !IsValidPersonalMomentFeedbackAction(action) {
		return PersonalMomentFeedbackResponse{}, fmt.Errorf("api: invalid personal moment feedback action %q", req.Action)
	}
	if req.SnoozeHours != 0 && (req.SnoozeHours < PersonalPulseMinSnoozeHours || req.SnoozeHours > PersonalPulseMaxSnoozeHours) {
		return PersonalMomentFeedbackResponse{}, fmt.Errorf("api: snooze_hours %d out of range", req.SnoozeHours)
	}
	if len(req.EntityAnchors) > PersonalPulseEntityAnchorsMax {
		return PersonalMomentFeedbackResponse{}, fmt.Errorf("api: at most %d entity_anchors allowed", PersonalPulseEntityAnchorsMax)
	}

	payload := PersonalMomentFeedbackRequest{
		MomentKey:      key,
		Action:         action,
		SubjectTitle:   truncatePulseRunes(req.SubjectTitle, PersonalPulseSubjectTitleMaxRunes),
		MomentKind:     truncatePulseRunes(req.MomentKind, PersonalPulseMomentKindMaxRunes),
		Note:           truncatePulseRunes(req.Note, PersonalPulseNoteMaxRunes),
		PromoteToRule:  req.PromoteToRule,
		RuleText:       truncatePulseRunes(req.RuleText, PersonalPulseRuleTextMaxRunes),
		SnoozeHours:    req.SnoozeHours,
		TopicSignature: truncatePulseRunes(req.TopicSignature, PersonalPulseTopicSignatureMaxRunes),
	}
	if loc := strings.TrimSpace(req.Locale); loc != "" {
		if utf8.RuneCountInString(loc) > PersonalPulseLocaleMaxRunes || hasControlRune(loc) {
			return PersonalMomentFeedbackResponse{}, errors.New("api: invalid personal pulse locale")
		}
		payload.Locale = loc
	}
	if len(req.EntityAnchors) > 0 {
		anchors := make([]string, 0, len(req.EntityAnchors))
		for _, raw := range req.EntityAnchors {
			clean := truncatePulseRunes(raw, PersonalPulseEntityAnchorMaxRunes)
			if clean != "" {
				anchors = append(anchors, clean)
			}
		}
		if len(anchors) > 0 {
			payload.EntityAnchors = anchors
		}
	}

	endpoint := fmt.Sprintf("/v0/tenants/%s/personal-pulse/moments/feedback", url.PathEscape(tid))
	var out PersonalMomentFeedbackResponse
	if err := c.DoJSON(ctx, http.MethodPost, endpoint, payload, &out); err != nil {
		return PersonalMomentFeedbackResponse{}, err
	}
	return out, nil
}

// GetPersonalPulseCuration calls GET /v0/tenants/{tenantId}/personal-pulse/curation.
func (c *Client) GetPersonalPulseCuration(ctx context.Context, tenantID string) (PersonalPulseCuration, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return PersonalPulseCuration{}, err
	}
	endpoint := fmt.Sprintf("/v0/tenants/%s/personal-pulse/curation", url.PathEscape(tid))
	var out PersonalPulseCuration
	if err := c.DoJSON(ctx, http.MethodGet, endpoint, nil, &out); err != nil {
		return PersonalPulseCuration{}, err
	}
	out.Normalize()
	return out, nil
}

// UpdatePersonalPulseCuration calls PUT /v0/tenants/{tenantId}/personal-pulse/curation.
func (c *Client) UpdatePersonalPulseCuration(
	ctx context.Context,
	tenantID string,
	req UpdatePersonalPulseCurationRequest,
) (PersonalPulseCuration, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return PersonalPulseCuration{}, err
	}

	payload := UpdatePersonalPulseCurationRequest{
		AutoNightlyEnabled: req.AutoNightlyEnabled,
	}
	if req.FocusPrompt != nil {
		fp := strings.TrimSpace(*req.FocusPrompt)
		if utf8.RuneCountInString(fp) > PersonalPulseFocusPromptMaxRunes {
			return PersonalPulseCuration{}, fmt.Errorf("api: focus_prompt exceeds %d characters", PersonalPulseFocusPromptMaxRunes)
		}
		payload.FocusPrompt = &fp
	}
	if req.MutedTopics != nil {
		if len(*req.MutedTopics) > PersonalPulseMutedTopicsMax {
			return PersonalPulseCuration{}, fmt.Errorf("api: at most %d muted_topics allowed", PersonalPulseMutedTopicsMax)
		}
		cleaned := make([]string, 0, len(*req.MutedTopics))
		seen := make(map[string]struct{}, len(*req.MutedTopics))
		for _, raw := range *req.MutedTopics {
			item := strings.TrimSpace(raw)
			if item == "" {
				continue
			}
			if utf8.RuneCountInString(item) > PersonalPulseMutedTopicMaxRunes {
				return PersonalPulseCuration{}, fmt.Errorf("api: muted topic exceeds %d characters", PersonalPulseMutedTopicMaxRunes)
			}
			key := strings.ToLower(item)
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			cleaned = append(cleaned, item)
		}
		payload.MutedTopics = &cleaned
	}
	if req.LocalMorningHour != nil {
		hr := *req.LocalMorningHour
		if hr < PersonalPulseMinMorningHour || hr > PersonalPulseMaxMorningHour {
			return PersonalPulseCuration{}, fmt.Errorf("api: local_morning_hour %d out of range", hr)
		}
		payload.LocalMorningHour = &hr
	}
	if req.Timezone != nil {
		tz := strings.TrimSpace(*req.Timezone)
		if tz == "" || utf8.RuneCountInString(tz) > PersonalPulseTimezoneMaxRunes || hasControlRune(tz) {
			return PersonalPulseCuration{}, errors.New("api: timezone must be a valid non-empty IANA name")
		}
		payload.Timezone = &tz
	}

	endpoint := fmt.Sprintf("/v0/tenants/%s/personal-pulse/curation", url.PathEscape(tid))
	var out PersonalPulseCuration
	if err := c.DoJSON(ctx, http.MethodPut, endpoint, payload, &out); err != nil {
		return PersonalPulseCuration{}, err
	}
	out.Normalize()
	return out, nil
}

// CreatePersonalIdea calls POST /v0/tenants/{tenantId}/personal-pulse/ideas.
func (c *Client) CreatePersonalIdea(
	ctx context.Context,
	tenantID string,
	req CreatePersonalIdeaRequest,
) (PersonalIdea, error) {
	tid, err := validatePathSegmentID("tenant_id", tenantID)
	if err != nil {
		return PersonalIdea{}, err
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		return PersonalIdea{}, errors.New("api: idea title is required")
	}
	if utf8.RuneCountInString(title) > PersonalPulseIdeaTitleMaxRunes {
		return PersonalIdea{}, fmt.Errorf("api: idea title exceeds %d characters", PersonalPulseIdeaTitleMaxRunes)
	}
	summary := strings.TrimSpace(req.Summary)
	if utf8.RuneCountInString(summary) > PersonalPulseIdeaSummaryMaxRunes {
		return PersonalIdea{}, fmt.Errorf("api: idea summary exceeds %d characters", PersonalPulseIdeaSummaryMaxRunes)
	}
	whyNow := strings.TrimSpace(req.WhyNow)
	if utf8.RuneCountInString(whyNow) > PersonalPulseIdeaWhyNowMaxRunes {
		return PersonalIdea{}, fmt.Errorf("api: idea why_now exceeds %d characters", PersonalPulseIdeaWhyNowMaxRunes)
	}
	firstStep := strings.TrimSpace(req.SuggestedFirstStep)
	if utf8.RuneCountInString(firstStep) > PersonalPulseIdeaFirstStepMaxRunes {
		return PersonalIdea{}, fmt.Errorf("api: idea suggested_first_step exceeds %d characters", PersonalPulseIdeaFirstStepMaxRunes)
	}
	runPrompt := strings.TrimSpace(req.RunPrompt)
	if utf8.RuneCountInString(runPrompt) > PersonalPulseIdeaRunPromptMaxRunes {
		return PersonalIdea{}, fmt.Errorf("api: idea run_prompt exceeds %d characters", PersonalPulseIdeaRunPromptMaxRunes)
	}
	if len(req.Tags) > PersonalPulseIdeaTagsMax {
		return PersonalIdea{}, fmt.Errorf("api: at most %d tags allowed", PersonalPulseIdeaTagsMax)
	}

	var tags []string
	if len(req.Tags) > 0 {
		seen := make(map[string]struct{}, len(req.Tags))
		for _, raw := range req.Tags {
			tag := truncatePulseRunes(raw, PersonalPulseIdeaTagMaxRunes)
			if tag == "" {
				continue
			}
			key := strings.ToLower(tag)
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			tags = append(tags, tag)
		}
	}

	originKind := strings.TrimSpace(req.OriginKind)
	if originKind == "" {
		originKind = "manual"
	}
	sugCat := strings.TrimSpace(req.SuggestionCategory)
	if sugCat == "" {
		sugCat = "manual"
	}

	payload := CreatePersonalIdeaRequest{
		Title:              title,
		Summary:            summary,
		WhyNow:             whyNow,
		SuggestedFirstStep: firstStep,
		OriginKind:         originKind,
		Tags:               tags,
		Evidence:           req.Evidence,
		SuggestionCategory: sugCat,
		RunPrompt:          runPrompt,
	}

	endpoint := fmt.Sprintf("/v0/tenants/%s/personal-pulse/ideas", url.PathEscape(tid))
	var out PersonalIdea
	if err := c.DoJSON(ctx, http.MethodPost, endpoint, payload, &out); err != nil {
		return PersonalIdea{}, err
	}
	out.Normalize()
	return out, nil
}
