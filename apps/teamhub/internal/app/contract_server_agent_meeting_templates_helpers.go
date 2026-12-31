package app

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	agentMeetingPreferencesMaxBytes = 64 << 10
	agentMeetingTemplateMaxBytes    = 64 << 10
	agentMeetingTemplateDelMaxBytes = 32 << 10
	agentMeetingSeriesDefMaxBytes   = 16 << 10
)

type agentMeetingTemplatesService interface {
	GetPreferencesAgent(ctx context.Context, tenantID, ownerActorID string) (meetingworkspace.WorkspacePreferences, error)
	UpdatePreferencesAgent(ctx context.Context, input meetingworkspace.UpdatePreferencesAgentInput) (meetingworkspace.WorkspacePreferences, error)
	ValidateSpeakerContactReferences(ctx context.Context, tenantID, ownerActorID, wikiContactID, contactDocID string) error
	ListTemplatesAgent(ctx context.Context, tenantID, ownerActorID string) ([]meetingworkspace.Template, []meetingworkspace.SeriesTemplateDefault, error)
	ResolveTemplateAgent(ctx context.Context, tenantID, ownerActorID, templateID string) (meetingworkspace.Template, error)
	InspectTemplateAgent(ctx context.Context, tenantID, ownerActorID, templateID string) (meetingworkspace.TemplateInspection, error)
	InspectTemplateSlugAgent(ctx context.Context, tenantID, ownerActorID, slug string) (*meetingworkspace.Template, error)
	CreateTemplateAgent(ctx context.Context, input meetingworkspace.CreateTemplateAgentInput) (meetingworkspace.Template, error)
	UpdateTemplateAgent(ctx context.Context, input meetingworkspace.UpdateTemplateAgentInput) (meetingworkspace.Template, error)
	DeleteTemplateAgent(ctx context.Context, tenantID, ownerActorID, templateID, expectedStateVersion, expectedCascadeDigest string) (meetingworkspace.TemplateDeleteResult, error)
	SetTemplateFavoriteAgent(ctx context.Context, input meetingworkspace.SetTemplateFavoriteAgentInput) (meetingworkspace.Template, error)
	InspectSeriesDefaultAgent(ctx context.Context, tenantID, ownerActorID, seriesID string) (*meetingworkspace.SeriesTemplateDefault, error)
	PutSeriesDefaultAgent(ctx context.Context, input meetingworkspace.PutSeriesDefaultAgentInput) (meetingworkspace.SeriesTemplateDefault, error)
	DeleteSeriesDefaultAgent(ctx context.Context, input meetingworkspace.DeleteSeriesDefaultAgentInput) (bool, error)
}

var _ agentMeetingTemplatesService = (*meetingworkspace.Service)(nil)

func (a *App) meetingTemplatesAgentService() agentMeetingTemplatesService {
	if a.agentMeetingTemplates != nil {
		return a.agentMeetingTemplates
	}
	if a.meetingWorkspace != nil {
		return a.meetingWorkspace
	}
	return nil
}

func (a *App) requireMeetingTemplatesAgentService(c *gin.Context) (agentMeetingTemplatesService, bool) {
	svc := a.meetingTemplatesAgentService()
	if svc == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Meeting workspace service is unavailable")
		return nil, false
	}
	return svc, true
}

type strictJSONObjectSpec struct {
	allowedKeys   map[string]struct{}
	requiredKeys  []string
	nestedObjects map[string]strictJSONObjectSpec
	objectArrays  map[string]strictJSONObjectSpec
	stringArrays  map[string]struct{}
}

func (a *App) rejectAgentMeetingNoQueryParams(c *gin.Context, endpointLabel string) bool {
	if c.Request == nil || c.Request.URL == nil {
		return true
	}
	if c.Request.URL.RawQuery == "" && !c.Request.URL.ForceQuery {
		return true
	}
	queryValues, err := url.ParseQuery(c.Request.URL.RawQuery)
	if err == nil {
		for key := range queryValues {
			folded := strings.ToLower(key)
			if folded == "tenant_id" || folded == "account_id" {
				a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Caller-supplied "+folded+" is not allowed")
				return false
			}
		}
	}
	a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, endpointLabel+" does not accept query parameters")
	return false
}

func hasUnsafeMeetingPathEncoding(c *gin.Context) bool {
	if c.Request == nil || c.Request.URL == nil {
		return false
	}
	for _, raw := range []string{c.Request.URL.RawPath, c.Request.URL.EscapedPath()} {
		if raw == "" {
			continue
		}
		lower := strings.ToLower(raw)
		if strings.Contains(lower, "%2e") ||
			strings.Contains(lower, "%2f") ||
			strings.Contains(lower, "%5c") ||
			strings.Contains(lower, "%00") ||
			strings.Contains(raw, "..") ||
			strings.ContainsRune(raw, '\\') {
			return true
		}
	}
	return false
}

func (a *App) parseAgentMeetingTemplateIDParam(c *gin.Context) (string, bool) {
	if hasUnsafeMeetingPathEncoding(c) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "templateId path parameter contains invalid characters")
		return "", false
	}
	templateID := c.Param("templateId")
	if !meetingworkspace.ValidTemplateID(templateID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "templateId must be 1 to 128 ASCII letters, digits, underscores, or hyphens starting with a letter or digit")
		return "", false
	}
	return templateID, true
}

func (a *App) parseAgentMeetingCalendarSeriesIDParam(c *gin.Context) (string, bool) {
	if hasUnsafeMeetingPathEncoding(c) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "calendarSeriesId path parameter contains invalid characters")
		return "", false
	}
	seriesID := c.Param("calendarSeriesId")
	if !meetingworkspace.ValidCalendarSeriesID(seriesID) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "calendarSeriesId must be 1 to 256 safe identifier characters without path traversal")
		return "", false
	}
	return seriesID, true
}

// decodeAgentMeetingStrictJSON enforces strict token-level JSON object parsing
// recursively across nested objects and arrays: rejects non-objects, trailing
// tokens, duplicate or case-folded-duplicate keys, unknown or wrong-case keys,
// explicit null at any depth, forbidden execution-authority claims, caller
// tenant_id/account_id overrides, NUL bytes, invalid UTF-8, and oversized
// bodies. When allowEmpty is true (for DELETE routes), an empty body succeeds
// with target untouched.
func (a *App) decodeAgentMeetingStrictJSON(
	c *gin.Context,
	maxBytes int64,
	allowEmpty bool,
	spec strictJSONObjectSpec,
	target any,
) bool {
	if c.Request == nil || c.Request.Body == nil {
		if allowEmpty {
			return true
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	body := http.MaxBytesReader(c.Writer, c.Request.Body, maxBytes)
	data, err := io.ReadAll(body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			a.writeAgentAPIError(c, http.StatusRequestEntityTooLarge, teamhubagentapi.AgentApiErrorCodePayloadTooLarge, "Request body exceeds maximum allowed size")
			return false
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body could not be read")
		return false
	}
	if len(bytes.TrimSpace(data)) == 0 {
		if allowEmpty {
			return true
		}
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must be a JSON object")
		return false
	}
	if !utf8.Valid(data) || jsonContainsNUL(data) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body contains invalid characters")
		return false
	}
	if errMsg := validateStrictJSONObject(data, spec); errMsg != "" {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, errMsg)
		return false
	}

	typedDec := json.NewDecoder(bytes.NewReader(data))
	typedDec.DisallowUnknownFields()
	if err := typedDec.Decode(target); err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Meeting workspace request body is invalid")
		return false
	}
	if err := typedDec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request body must contain one JSON object")
		return false
	}
	return true
}

func validateStrictJSONObject(data []byte, spec strictJSONObjectSpec) string {
	tokDec := json.NewDecoder(bytes.NewReader(data))
	openTok, err := tokDec.Token()
	if err != nil {
		return "Request body must be a JSON object"
	}
	if delim, ok := openTok.(json.Delim); !ok || delim != '{' {
		return "Request body must be a JSON object"
	}
	seenKeys := make(map[string]struct{}, len(spec.allowedKeys))
	seenFolded := make(map[string]struct{}, len(spec.allowedKeys))
	for tokDec.More() {
		keyTok, err := tokDec.Token()
		if err != nil {
			return "Meeting workspace request body is invalid"
		}
		key, ok := keyTok.(string)
		if !ok {
			return "Meeting workspace request body is invalid"
		}
		folded := strings.ToLower(key)
		for _, forbidden := range agentExecutionClaimKeys {
			if folded == forbidden {
				return "Agent commands cannot supply execution authority: " + forbidden
			}
		}
		if folded == "tenant_id" || folded == "account_id" {
			return "Caller-supplied " + folded + " is not allowed"
		}
		if _, allowed := spec.allowedKeys[key]; !allowed {
			return "Meeting workspace request contains an unknown or improperly cased field"
		}
		if _, dup := seenKeys[key]; dup {
			return "Meeting workspace request contains duplicate fields"
		}
		if _, dupFold := seenFolded[folded]; dupFold {
			return "Meeting workspace request contains duplicate fields"
		}
		seenKeys[key] = struct{}{}
		seenFolded[folded] = struct{}{}

		var rawVal json.RawMessage
		if err := tokDec.Decode(&rawVal); err != nil {
			return "Meeting workspace request body is invalid"
		}
		if jsonValueContainsNull(rawVal) {
			return "Meeting workspace request fields must not be null"
		}
		if nestedSpec, hasNested := spec.nestedObjects[key]; hasNested {
			if errMsg := validateStrictJSONObject(rawVal, nestedSpec); errMsg != "" {
				return errMsg
			}
		}
		if arrSpec, hasObjArr := spec.objectArrays[key]; hasObjArr {
			var rawElems []json.RawMessage
			if err := json.Unmarshal(rawVal, &rawElems); err != nil {
				return key + " must be an array of objects"
			}
			for _, elem := range rawElems {
				if errMsg := validateStrictJSONObject(elem, arrSpec); errMsg != "" {
					return errMsg
				}
			}
		}
		if _, isStrArr := spec.stringArrays[key]; isStrArr {
			var rawElems []json.RawMessage
			if err := json.Unmarshal(rawVal, &rawElems); err != nil {
				return key + " must be an array of strings"
			}
			for _, elem := range rawElems {
				trimmed := bytes.TrimSpace(elem)
				if len(trimmed) == 0 || trimmed[0] != '"' {
					return key + " entries must be non-null strings"
				}
			}
		}
	}
	closeTok, err := tokDec.Token()
	if err != nil {
		return "Meeting workspace request body is invalid"
	}
	if delim, ok := closeTok.(json.Delim); !ok || delim != '}' {
		return "Meeting workspace request body is invalid"
	}
	if _, err := tokDec.Token(); !errors.Is(err, io.EOF) {
		return "Request body must contain one JSON object"
	}
	for _, reqKey := range spec.requiredKeys {
		if _, present := seenKeys[reqKey]; !present {
			return "Missing required field: " + reqKey
		}
	}
	return ""
}

func (a *App) verifyAgentMeetingStateVersion(c *gin.Context, expected, current, resourceLabel string) bool {
	if expected == "" {
		return true
	}
	if current != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(current)) == 1 {
		return true
	}
	a.writeAgentMeetingVersionConflict(c, resourceLabel, current)
	return false
}

func (a *App) writeAgentMeetingVersionConflict(c *gin.Context, resourceLabel, currentVersion string) {
	a.log().WarnContext(
		c.Request.Context(),
		"agent_api.version_conflict",
		"request_id", requestIDOrNew(c),
		"resource", resourceLabel,
	)
	var details *teamhubagentapi.AgentApiErrorDetails
	if currentVersion != "" {
		cv := currentVersion
		details = &teamhubagentapi.AgentApiErrorDetails{CurrentStateVersion: &cv}
	}
	a.writeAgentAPIErrorWithDetails(
		c,
		http.StatusConflict,
		teamhubagentapi.AgentApiErrorCodeVersionConflict,
		resourceLabel+" state changed on the server; refresh or rerun with --dry-run before retrying",
		details,
	)
}

func (a *App) writeAgentMeetingTemplatesError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	var vcErr *meetingworkspace.VersionConflictError
	switch {
	case errors.Is(err, meetingworkspace.ErrOwnerUnavailable):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Meeting workspace owner membership is unavailable or suspended")
	case errors.Is(err, meetingworkspace.ErrBuiltinTemplateImmutable):
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Built-in summary templates cannot be modified or deleted")
	case errors.Is(err, meetingworkspace.ErrNotFound), errors.Is(err, pgx.ErrNoRows):
		a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Meeting workspace resource was not found")
	case errors.Is(err, meetingworkspace.ErrIdempotencyConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "Operation ID was already used with different input")
	case errors.Is(err, meetingworkspace.ErrTemplateSlugConflict):
		a.writeAgentAPIError(c, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeConflict, "A summary template with this slug already exists")
	case errors.As(err, &vcErr):
		a.writeAgentMeetingVersionConflict(c, "Meeting workspace", vcErr.CurrentStateVersion)
	case errors.Is(err, meetingworkspace.ErrVersionConflict):
		a.writeAgentMeetingVersionConflict(c, "Meeting workspace", "")
	case errors.Is(err, meetingworkspace.ErrInvalidTemplateVariable),
		errors.Is(err, meetingworkspace.ErrInvalidInput):
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, sanitizeAgentMeetingSingleLineText(err.Error(), 320))
	default:
		if a.logger != nil {
			a.logger.Error(action, "request_id", requestIDOrNew(c), "error", err)
		}
		a.writeAgentAPIError(c, http.StatusInternalServerError, teamhubagentapi.AgentApiErrorCodeInternalError, "Meeting workspace operation could not complete")
	}
	return true
}

func sanitizeAgentMeetingSingleLineText(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	cleaned := typedcard.StripControlAndBidi(strings.ToValidUTF8(raw, ""))
	cleaned = SanitizeAgentSensitiveText(cleaned)
	cleaned = typedcard.StripControlAndBidi(cleaned)
	collapsed := strings.Join(strings.Fields(cleaned), " ")
	return truncateRunesStr(collapsed, maxRunes)
}

func sanitizeAgentMeetingMultilineText(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	valid := strings.ReplaceAll(strings.ToValidUTF8(raw, ""), "\r\n", "\n")
	valid = strings.ReplaceAll(valid, "\r", "\n")
	lines := strings.Split(valid, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		cleaned := strings.Map(func(r rune) rune {
			if isBidiControlRune(r) || r == '\x00' {
				return -1
			}
			if r == '\t' {
				return ' '
			}
			if unicode.IsControl(r) {
				return -1
			}
			return r
		}, line)
		cleaned = SanitizeAgentSensitiveText(cleaned)
		out = append(out, cleaned)
	}
	return truncateRunesStr(strings.Join(out, "\n"), maxRunes)
}

func projectAgentMeetingWorkspacePreferences(prefs meetingworkspace.WorkspacePreferences) teamhubagentapi.AgentMeetingWorkspacePreferences {
	vars := make([]string, 0, len(prefs.AutoFormatVariables))
	for _, v := range prefs.AutoFormatVariables {
		if s := sanitizeAgentMeetingSingleLineText(v, 64); s != "" {
			vars = append(vars, s)
		}
	}
	var selfProfile *teamhubagentapi.AgentMeetingSelfSpeakerProfile
	if prefs.SelfSpeakerProfile != nil {
		p := &teamhubagentapi.AgentMeetingSelfSpeakerProfile{}
		if v := sanitizeAgentMeetingSingleLineText(prefs.SelfSpeakerProfile.DisplayName, meetingworkspace.MaxSpeakerDisplayNameRunes); v != "" {
			p.DisplayName = &v
		}
		if v := sanitizeAgentMeetingSingleLineText(prefs.SelfSpeakerProfile.DefaultSpeakerID, 64); v != "" {
			p.DefaultSpeakerId = &v
		}
		if v := sanitizeAgentMeetingSingleLineText(prefs.SelfSpeakerProfile.WikiContactID, meetingworkspace.MaxWikiContactIDRunes); v != "" {
			p.WikiContactId = &v
		}
		if p.DisplayName != nil || p.DefaultSpeakerId != nil || p.WikiContactId != nil {
			selfProfile = p
		}
	}
	return teamhubagentapi.AgentMeetingWorkspacePreferences{
		AutoSummarizeMeetings: prefs.AutoSummarizeMeetings,
		DefaultTemplateId:     sanitizeAgentMeetingSingleLineText(prefs.DefaultTemplateID, 128),
		DefaultLengthMode:     teamhubagentapi.AgentMeetingSummaryLengthMode(prefs.DefaultLengthMode),
		AutoFormatPreference: teamhubagentapi.AgentMeetingAutoFormatPreference{
			Instructions: sanitizeAgentMeetingMultilineText(prefs.AutoFormatInstructions, meetingworkspace.MaxAutoFormatInstructionRunes),
			Variables:    vars,
		},
		SelfSpeakerProfile:       selfProfile,
		AllowedTemplateVariables: append([]string(nil), meetingworkspace.AllowedTemplateVariables...),
		UpdatedAt:                prefs.UpdatedAt,
		StateVersion:             meetingworkspace.PreferencesStateVersion(prefs),
	}
}

func projectAgentMeetingSeriesDefault(d meetingworkspace.SeriesTemplateDefault) teamhubagentapi.AgentMeetingSeriesTemplateDefault {
	return teamhubagentapi.AgentMeetingSeriesTemplateDefault{
		CalendarSeriesId: sanitizeAgentMeetingSingleLineText(d.CalendarSeriesID, meetingworkspace.MaxCalendarSeriesIDRunes),
		TemplateId:       sanitizeAgentMeetingSingleLineText(d.TemplateID, 128),
		LengthMode:       teamhubagentapi.AgentMeetingSummaryLengthMode(d.LengthMode),
		UpdatedAt:        d.UpdatedAt.UTC(),
		StateVersion:     meetingworkspace.SeriesDefaultStateVersion(d.CalendarSeriesID, &d),
	}
}

func projectAgentMeetingTemplate(tpl meetingworkspace.Template) teamhubagentapi.AgentMeetingSummaryTemplate {
	sections := make([]teamhubagentapi.AgentMeetingSummaryTemplateSection, 0, len(tpl.Sections))
	for _, s := range tpl.Sections {
		sec := teamhubagentapi.AgentMeetingSummaryTemplateSection{
			Key:       sanitizeAgentMeetingSingleLineText(s.Key, meetingworkspace.MaxSectionKeyRunes),
			HeadingEn: sanitizeAgentMeetingSingleLineText(s.HeadingEn, meetingworkspace.MaxSectionHeadingRunes),
		}
		if v := sanitizeAgentMeetingSingleLineText(s.HeadingZhCN, meetingworkspace.MaxSectionHeadingRunes); v != "" {
			sec.HeadingZhCn = &v
		}
		if v := sanitizeAgentMeetingSingleLineText(s.Guidance, meetingworkspace.MaxSectionGuidanceRunes); v != "" {
			sec.Guidance = &v
		}
		sections = append(sections, sec)
	}
	vars := make([]string, 0, len(tpl.AllowedVariables))
	for _, v := range tpl.AllowedVariables {
		if s := sanitizeAgentMeetingSingleLineText(v, 64); s != "" {
			vars = append(vars, s)
		}
	}
	return teamhubagentapi.AgentMeetingSummaryTemplate{
		Id:         sanitizeAgentMeetingSingleLineText(tpl.ID, 128),
		Slug:       sanitizeAgentMeetingSingleLineText(tpl.Slug, 64),
		IsBuiltin:  tpl.IsBuiltin,
		IsFavorite: tpl.IsFavorite,
		Name: teamhubagentapi.AgentMeetingLocalizedText{
			En:   sanitizeAgentMeetingSingleLineText(tpl.Name.En, meetingworkspace.MaxTemplateNameRunes),
			ZhCn: sanitizeAgentMeetingSingleLineText(tpl.Name.ZhCN, meetingworkspace.MaxTemplateNameRunes),
		},
		Description: teamhubagentapi.AgentMeetingLocalizedText{
			En:   sanitizeAgentMeetingSingleLineText(tpl.Description.En, meetingworkspace.MaxTemplateDescriptionRunes),
			ZhCn: sanitizeAgentMeetingSingleLineText(tpl.Description.ZhCN, meetingworkspace.MaxTemplateDescriptionRunes),
		},
		Sections:           sections,
		PromptInstructions: sanitizeAgentMeetingMultilineText(tpl.PromptInstructions, meetingworkspace.MaxTemplatePromptRunes),
		AllowedVariables:   vars,
		DefaultLengthMode:  teamhubagentapi.AgentMeetingSummaryLengthMode(tpl.DefaultLengthMode),
		CreatedAt:          tpl.CreatedAt,
		UpdatedAt:          tpl.UpdatedAt,
		StateVersion:       meetingworkspace.TemplateStateVersion(tpl),
	}
}
