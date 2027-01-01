package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type fakeOwnerMeetingTemplatesState struct {
	prefs          meetingworkspace.WorkspacePreferences
	templates      map[string]*meetingworkspace.Template
	seriesDefaults map[string]*meetingworkspace.SeriesTemplateDefault
	summaryConfigs map[string]string // captureSessionID -> templateID
	unavailable    bool
}

type fakeAgentMeetingTemplatesService struct {
	mu           sync.Mutex
	owners       map[string]*fakeOwnerMeetingTemplatesState
	replays      map[string]fakeMeetingReplay
	wikiContacts map[string]bool
	now          time.Time
	nextID       int
	mutations    int
}

func newFakeAgentMeetingTemplatesService() *fakeAgentMeetingTemplatesService {
	ts := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	aliceTpl := &meetingworkspace.Template{
		ID:                 "mstpl_alice_1",
		Slug:               "weekly_sync",
		IsBuiltin:          false,
		IsFavorite:         false,
		Name:               meetingworkspace.LocalizedText{En: "Weekly Sync", ZhCN: "\u5468\u4f1a"},
		Description:        meetingworkspace.LocalizedText{En: "Team sync", ZhCN: "\u56e2\u961f\u540c\u6b65"},
		Sections:           []meetingworkspace.TemplateSection{{Key: "decisions", HeadingEn: "Decisions", Guidance: "Capture calls"}},
		PromptInstructions: "Focus on {{meeting_title}}.",
		AllowedVariables:   []string{"meeting_title"},
		DefaultLengthMode:  meetingworkspace.LengthModeStandard,
		CreatedAt:          &ts,
		UpdatedAt:          &ts,
	}
	bobTpl := &meetingworkspace.Template{
		ID:                "mstpl_bob_secret",
		Slug:              "bob_private",
		Name:              meetingworkspace.LocalizedText{En: "Bob Private"},
		DefaultLengthMode: meetingworkspace.LengthModeStandard,
		CreatedAt:         &ts,
		UpdatedAt:         &ts,
	}
	return &fakeAgentMeetingTemplatesService{
		owners: map[string]*fakeOwnerMeetingTemplatesState{
			"ten_1|act_alice": {
				prefs: meetingworkspace.WorkspacePreferences{
					AutoSummarizeMeetings:  true,
					DefaultTemplateID:      "auto",
					DefaultLengthMode:      meetingworkspace.LengthModeStandard,
					AutoFormatInstructions: "",
					AutoFormatVariables:    []string{},
					FavoriteTemplateIDs:    []string{},
					UpdatedAt:              &ts,
				},
				templates: map[string]*meetingworkspace.Template{
					aliceTpl.ID: aliceTpl,
				},
				seriesDefaults: map[string]*meetingworkspace.SeriesTemplateDefault{
					"cal_weekly_eng": {
						CalendarSeriesID: "cal_weekly_eng",
						TemplateID:       "mstpl_alice_1",
						LengthMode:       meetingworkspace.LengthModeConcise,
						UpdatedAt:        ts,
					},
				},
				summaryConfigs: map[string]string{
					"cap_alice_1": "mstpl_alice_1",
				},
			},
			"ten_2|act_bob": {
				prefs: meetingworkspace.WorkspacePreferences{
					AutoSummarizeMeetings: true,
					DefaultTemplateID:     "auto",
					DefaultLengthMode:     meetingworkspace.LengthModeStandard,
					UpdatedAt:             &ts,
				},
				templates: map[string]*meetingworkspace.Template{
					bobTpl.ID: bobTpl,
				},
				seriesDefaults: map[string]*meetingworkspace.SeriesTemplateDefault{},
				summaryConfigs: map[string]string{},
			},
		},
		replays:      map[string]fakeMeetingReplay{},
		wikiContacts: map[string]bool{"people/alice": true},
		now:          ts,
	}
}

func (f *fakeAgentMeetingTemplatesService) ownerLocked(tenantID, ownerActorID string) (*fakeOwnerMeetingTemplatesState, error) {
	st, ok := f.owners[tenantID+"|"+ownerActorID]
	if !ok || st.unavailable {
		return nil, meetingworkspace.ErrOwnerUnavailable
	}
	return st, nil
}

func (f *fakeAgentMeetingTemplatesService) hashPayload(v any) string {
	raw, _ := json.Marshal(v)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (f *fakeAgentMeetingTemplatesService) GetPreferencesAgent(_ context.Context, tenantID, ownerActorID string) (meetingworkspace.WorkspacePreferences, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st, err := f.ownerLocked(tenantID, ownerActorID)
	if err != nil {
		return meetingworkspace.WorkspacePreferences{}, err
	}
	return st.prefs, nil
}

func (f *fakeAgentMeetingTemplatesService) ValidateSpeakerContactReferences(_ context.Context, _, _, wikiContactID, _ string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if wikiContactID != "" && !f.wikiContacts[wikiContactID] {
		return meetingworkspace.ErrNotFound
	}
	return nil
}

func (f *fakeAgentMeetingTemplatesService) resolveLocked(st *fakeOwnerMeetingTemplatesState, templateID string) (meetingworkspace.Template, error) {
	for _, b := range meetingworkspace.BuiltinTemplates() {
		if b.ID == templateID {
			for _, fav := range st.prefs.FavoriteTemplateIDs {
				if fav == b.ID {
					b.IsFavorite = true
				}
			}
			return b, nil
		}
	}
	tpl, ok := st.templates[templateID]
	if !ok {
		return meetingworkspace.Template{}, meetingworkspace.ErrNotFound
	}
	return *tpl, nil
}

func (f *fakeAgentMeetingTemplatesService) UpdatePreferencesAgent(_ context.Context, input meetingworkspace.UpdatePreferencesAgentInput) (meetingworkspace.WorkspacePreferences, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rk := input.OwnerAccountID + "|" + input.TenantID + "|" + input.OperationID
	rh := f.hashPayload(input)
	if input.OperationID != "" {
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return meetingworkspace.WorkspacePreferences{}, meetingworkspace.ErrIdempotencyConflict
			}
			var saved meetingworkspace.WorkspacePreferences
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	st, err := f.ownerLocked(input.TenantID, input.OwnerActorID)
	if err != nil {
		return meetingworkspace.WorkspacePreferences{}, err
	}
	live := meetingworkspace.PreferencesStateVersion(st.prefs)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != live {
		return meetingworkspace.WorkspacePreferences{}, &meetingworkspace.VersionConflictError{CurrentStateVersion: live}
	}
	if input.Update.DefaultTemplateID != nil {
		if _, err := f.resolveLocked(st, *input.Update.DefaultTemplateID); err != nil {
			return meetingworkspace.WorkspacePreferences{}, fmt.Errorf("%w: default_template_id not accessible", meetingworkspace.ErrInvalidInput)
		}
		st.prefs.DefaultTemplateID = *input.Update.DefaultTemplateID
	}
	if input.Update.AutoSummarizeMeetings != nil {
		st.prefs.AutoSummarizeMeetings = *input.Update.AutoSummarizeMeetings
	}
	if input.Update.DefaultLengthMode != nil {
		st.prefs.DefaultLengthMode = meetingworkspace.LengthMode(*input.Update.DefaultLengthMode)
	}
	if input.Update.AutoFormatSet {
		st.prefs.AutoFormatInstructions = strings.TrimSpace(input.Update.AutoFormatInstruction)
		st.prefs.AutoFormatVariables = append([]string(nil), input.Update.AutoFormatVariables...)
	}
	if input.Update.SelfSpeakerProfileSet {
		st.prefs.SelfSpeakerProfile = input.Update.SelfSpeakerProfile
	}
	f.mutations++
	f.now = f.now.Add(time.Second)
	ts := f.now
	st.prefs.UpdatedAt = &ts
	if input.OperationID != "" {
		body, _ := json.Marshal(st.prefs)
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: body}
	}
	return st.prefs, nil
}

func (f *fakeAgentMeetingTemplatesService) ListTemplatesAgent(_ context.Context, tenantID, ownerActorID string) ([]meetingworkspace.Template, []meetingworkspace.SeriesTemplateDefault, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st, err := f.ownerLocked(tenantID, ownerActorID)
	if err != nil {
		return nil, nil, err
	}
	builtins := meetingworkspace.BuiltinTemplates()
	items := make([]meetingworkspace.Template, 0, len(builtins)+len(st.templates))
	for _, b := range builtins {
		for _, fav := range st.prefs.FavoriteTemplateIDs {
			if fav == b.ID {
				b.IsFavorite = true
			}
		}
		items = append(items, b)
	}
	for _, tpl := range st.templates {
		items = append(items, *tpl)
	}
	defs := make([]meetingworkspace.SeriesTemplateDefault, 0, len(st.seriesDefaults))
	for _, d := range st.seriesDefaults {
		defs = append(defs, *d)
	}
	return items, defs, nil
}

func (f *fakeAgentMeetingTemplatesService) ResolveTemplateAgent(_ context.Context, tenantID, ownerActorID, templateID string) (meetingworkspace.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st, err := f.ownerLocked(tenantID, ownerActorID)
	if err != nil {
		return meetingworkspace.Template{}, err
	}
	return f.resolveLocked(st, templateID)
}

func (f *fakeAgentMeetingTemplatesService) inspectLocked(st *fakeOwnerMeetingTemplatesState, tpl meetingworkspace.Template) meetingworkspace.TemplateInspection {
	seriesRefs := make([]meetingworkspace.TemplateDeleteSeriesRef, 0)
	for _, d := range st.seriesDefaults {
		if d.TemplateID == tpl.ID {
			seriesRefs = append(seriesRefs, meetingworkspace.TemplateDeleteSeriesRef{
				CalendarSeriesID: d.CalendarSeriesID,
				LengthMode:       d.LengthMode,
			})
		}
	}
	summaryIDs := make([]string, 0)
	for capID, tID := range st.summaryConfigs {
		if tID == tpl.ID {
			summaryIDs = append(summaryIDs, capID)
		}
	}
	isDefault := st.prefs.DefaultTemplateID == tpl.ID
	return meetingworkspace.TemplateInspection{
		Template:               tpl,
		StateVersion:           meetingworkspace.TemplateStateVersion(tpl),
		IsDefaultInPreferences: isDefault,
		SeriesDefaultCount:     len(seriesRefs),
		SeriesDefaultRefs:      seriesRefs,
		SummaryConfigCount:     len(summaryIDs),
		SummaryConfigIDs:       summaryIDs,
		CascadeDigest:          meetingworkspace.TemplateDeleteCascadeDigest(tpl.ID, isDefault, seriesRefs, summaryIDs),
	}
}

func (f *fakeAgentMeetingTemplatesService) InspectTemplateAgent(_ context.Context, tenantID, ownerActorID, templateID string) (meetingworkspace.TemplateInspection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st, err := f.ownerLocked(tenantID, ownerActorID)
	if err != nil {
		return meetingworkspace.TemplateInspection{}, err
	}
	tpl, ok := st.templates[templateID]
	if !ok {
		return meetingworkspace.TemplateInspection{}, meetingworkspace.ErrNotFound
	}
	return f.inspectLocked(st, *tpl), nil
}

func (f *fakeAgentMeetingTemplatesService) InspectTemplateSlugAgent(_ context.Context, tenantID, ownerActorID, slug string) (*meetingworkspace.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st, err := f.ownerLocked(tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	for _, tpl := range st.templates {
		if tpl.Slug == slug {
			cp := *tpl
			return &cp, nil
		}
	}
	return nil, nil
}

func (f *fakeAgentMeetingTemplatesService) CreateTemplateAgent(_ context.Context, input meetingworkspace.CreateTemplateAgentInput) (meetingworkspace.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rk := input.OwnerAccountID + "|" + input.TenantID + "|" + input.OperationID
	rh := f.hashPayload(input)
	if input.OperationID != "" {
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return meetingworkspace.Template{}, meetingworkspace.ErrIdempotencyConflict
			}
			var saved meetingworkspace.Template
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	st, err := f.ownerLocked(input.TenantID, input.OwnerActorID)
	if err != nil {
		return meetingworkspace.Template{}, err
	}
	var existing *meetingworkspace.Template
	for _, tpl := range st.templates {
		if tpl.Slug == input.Template.Slug {
			existing = tpl
			break
		}
	}
	live := meetingworkspace.TemplateSlugStateVersion(input.Template.Slug, existing)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != live {
		return meetingworkspace.Template{}, &meetingworkspace.VersionConflictError{CurrentStateVersion: live}
	}
	if existing != nil {
		return meetingworkspace.Template{}, meetingworkspace.ErrTemplateSlugConflict
	}
	f.nextID++
	f.mutations++
	f.now = f.now.Add(time.Second)
	ts := f.now
	mode := meetingworkspace.LengthMode(input.Template.DefaultLengthMode)
	if mode == "" {
		mode = meetingworkspace.LengthModeStandard
	}
	tpl := &meetingworkspace.Template{
		ID:                 fmt.Sprintf("mstpl_new_%d", f.nextID),
		Slug:               input.Template.Slug,
		IsBuiltin:          false,
		IsFavorite:         input.Template.IsFavorite,
		Name:               meetingworkspace.LocalizedText{En: input.Template.NameEn, ZhCN: input.Template.NameZhCN},
		Description:        meetingworkspace.LocalizedText{En: input.Template.DescriptionEn, ZhCN: input.Template.DescriptionZhCN},
		Sections:           append([]meetingworkspace.TemplateSection(nil), input.Template.Sections...),
		PromptInstructions: input.Template.PromptInstructions,
		AllowedVariables:   append([]string(nil), input.Template.AllowedVariables...),
		DefaultLengthMode:  mode,
		CreatedAt:          &ts,
		UpdatedAt:          &ts,
	}
	st.templates[tpl.ID] = tpl
	if input.OperationID != "" {
		body, _ := json.Marshal(*tpl)
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: body}
	}
	return *tpl, nil
}

func (f *fakeAgentMeetingTemplatesService) UpdateTemplateAgent(_ context.Context, input meetingworkspace.UpdateTemplateAgentInput) (meetingworkspace.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rk := input.OwnerAccountID + "|" + input.TenantID + "|" + input.OperationID
	rh := f.hashPayload(input)
	if input.OperationID != "" {
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return meetingworkspace.Template{}, meetingworkspace.ErrIdempotencyConflict
			}
			var saved meetingworkspace.Template
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	st, err := f.ownerLocked(input.TenantID, input.OwnerActorID)
	if err != nil {
		return meetingworkspace.Template{}, err
	}
	if meetingworkspace.IsBuiltinTemplate(input.TemplateID) {
		return meetingworkspace.Template{}, meetingworkspace.ErrBuiltinTemplateImmutable
	}
	tpl, ok := st.templates[input.TemplateID]
	if !ok {
		return meetingworkspace.Template{}, meetingworkspace.ErrNotFound
	}
	live := meetingworkspace.TemplateStateVersion(*tpl)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != live {
		return meetingworkspace.Template{}, &meetingworkspace.VersionConflictError{CurrentStateVersion: live}
	}
	updated, err := meetingworkspace.ApplyTemplatePatchPure(*tpl, input.Patch)
	if err != nil {
		return meetingworkspace.Template{}, err
	}
	f.mutations++
	f.now = f.now.Add(time.Second)
	ts := f.now
	updated.UpdatedAt = &ts
	st.templates[tpl.ID] = &updated
	if input.OperationID != "" {
		body, _ := json.Marshal(updated)
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: body}
	}
	return updated, nil
}

func (f *fakeAgentMeetingTemplatesService) DeleteTemplateAgent(_ context.Context, tenantID, ownerActorID, templateID, expectedStateVersion, expectedCascadeDigest string) (meetingworkspace.TemplateDeleteResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st, err := f.ownerLocked(tenantID, ownerActorID)
	if err != nil {
		return meetingworkspace.TemplateDeleteResult{}, err
	}
	if meetingworkspace.IsBuiltinTemplate(templateID) {
		return meetingworkspace.TemplateDeleteResult{}, meetingworkspace.ErrBuiltinTemplateImmutable
	}
	tpl, ok := st.templates[templateID]
	if !ok {
		return meetingworkspace.TemplateDeleteResult{}, meetingworkspace.ErrNotFound
	}
	insp := f.inspectLocked(st, *tpl)
	if expectedStateVersion != "" && expectedStateVersion != insp.StateVersion {
		return meetingworkspace.TemplateDeleteResult{}, &meetingworkspace.VersionConflictError{CurrentStateVersion: insp.StateVersion}
	}
	if !meetingworkspace.ValidTemplateDeleteCascadeDigest(expectedCascadeDigest) || expectedCascadeDigest != insp.CascadeDigest {
		return meetingworkspace.TemplateDeleteResult{}, &meetingworkspace.VersionConflictError{CurrentStateVersion: insp.StateVersion}
	}
	f.mutations++
	delete(st.templates, templateID)
	if st.prefs.DefaultTemplateID == templateID {
		st.prefs.DefaultTemplateID = "auto"
	}
	for sid, d := range st.seriesDefaults {
		if d.TemplateID == templateID {
			delete(st.seriesDefaults, sid)
		}
	}
	for capID, tID := range st.summaryConfigs {
		if tID == templateID {
			delete(st.summaryConfigs, capID)
		}
	}
	return meetingworkspace.TemplateDeleteResult{
		DefaultReset:          insp.IsDefaultInPreferences,
		SeriesDefaultsRemoved: insp.SeriesDefaultCount,
		SummaryConfigsReset:   insp.SummaryConfigCount,
	}, nil
}

func (f *fakeAgentMeetingTemplatesService) SetTemplateFavoriteAgent(_ context.Context, input meetingworkspace.SetTemplateFavoriteAgentInput) (meetingworkspace.Template, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rk := input.OwnerAccountID + "|" + input.TenantID + "|" + input.OperationID
	rh := f.hashPayload(input)
	if input.OperationID != "" {
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return meetingworkspace.Template{}, meetingworkspace.ErrIdempotencyConflict
			}
			var saved meetingworkspace.Template
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	st, err := f.ownerLocked(input.TenantID, input.OwnerActorID)
	if err != nil {
		return meetingworkspace.Template{}, err
	}
	tpl, err := f.resolveLocked(st, input.TemplateID)
	if err != nil {
		return meetingworkspace.Template{}, err
	}
	live := meetingworkspace.TemplateStateVersion(tpl)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != live {
		return meetingworkspace.Template{}, &meetingworkspace.VersionConflictError{CurrentStateVersion: live}
	}
	f.mutations++
	f.now = f.now.Add(time.Second)
	ts := f.now
	if tpl.IsBuiltin {
		filtered := make([]string, 0, len(st.prefs.FavoriteTemplateIDs)+1)
		for _, id := range st.prefs.FavoriteTemplateIDs {
			if id != tpl.ID {
				filtered = append(filtered, id)
			}
		}
		if input.IsFavorite {
			filtered = append(filtered, tpl.ID)
		}
		st.prefs.FavoriteTemplateIDs = filtered
		tpl.IsFavorite = input.IsFavorite
	} else {
		st.templates[tpl.ID].IsFavorite = input.IsFavorite
		st.templates[tpl.ID].UpdatedAt = &ts
		tpl = *st.templates[tpl.ID]
	}
	if input.OperationID != "" {
		body, _ := json.Marshal(tpl)
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: body}
	}
	return tpl, nil
}

func (f *fakeAgentMeetingTemplatesService) InspectSeriesDefaultAgent(_ context.Context, tenantID, ownerActorID, seriesID string) (*meetingworkspace.SeriesTemplateDefault, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st, err := f.ownerLocked(tenantID, ownerActorID)
	if err != nil {
		return nil, err
	}
	d, ok := st.seriesDefaults[seriesID]
	if !ok {
		return nil, nil
	}
	cp := *d
	return &cp, nil
}

func (f *fakeAgentMeetingTemplatesService) PutSeriesDefaultAgent(_ context.Context, input meetingworkspace.PutSeriesDefaultAgentInput) (meetingworkspace.SeriesTemplateDefault, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rk := input.OwnerAccountID + "|" + input.TenantID + "|" + input.OperationID
	rh := f.hashPayload(input)
	if input.OperationID != "" {
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return meetingworkspace.SeriesTemplateDefault{}, meetingworkspace.ErrIdempotencyConflict
			}
			var saved meetingworkspace.SeriesTemplateDefault
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	st, err := f.ownerLocked(input.TenantID, input.OwnerActorID)
	if err != nil {
		return meetingworkspace.SeriesTemplateDefault{}, err
	}
	tpl, err := f.resolveLocked(st, input.TemplateID)
	if err != nil {
		return meetingworkspace.SeriesTemplateDefault{}, err
	}
	existing := st.seriesDefaults[input.CalendarSeriesID]
	live := meetingworkspace.SeriesDefaultStateVersion(input.CalendarSeriesID, existing)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != live {
		return meetingworkspace.SeriesTemplateDefault{}, &meetingworkspace.VersionConflictError{CurrentStateVersion: live}
	}
	mode := meetingworkspace.LengthMode(input.LengthMode)
	if mode == "" {
		mode = tpl.DefaultLengthMode
	}
	f.mutations++
	f.now = f.now.Add(time.Second)
	saved := &meetingworkspace.SeriesTemplateDefault{
		CalendarSeriesID: input.CalendarSeriesID,
		TemplateID:       tpl.ID,
		LengthMode:       mode,
		UpdatedAt:        f.now,
	}
	st.seriesDefaults[input.CalendarSeriesID] = saved
	if input.OperationID != "" {
		body, _ := json.Marshal(*saved)
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: body}
	}
	return *saved, nil
}

func (f *fakeAgentMeetingTemplatesService) DeleteSeriesDefaultAgent(_ context.Context, input meetingworkspace.DeleteSeriesDefaultAgentInput) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rk := input.OwnerAccountID + "|" + input.TenantID + "|" + input.OperationID
	rh := f.hashPayload(input)
	if input.OperationID != "" {
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return false, meetingworkspace.ErrIdempotencyConflict
			}
			return true, nil
		}
	}
	st, err := f.ownerLocked(input.TenantID, input.OwnerActorID)
	if err != nil {
		return false, err
	}
	existing := st.seriesDefaults[input.CalendarSeriesID]
	live := meetingworkspace.SeriesDefaultStateVersion(input.CalendarSeriesID, existing)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != live {
		return false, &meetingworkspace.VersionConflictError{CurrentStateVersion: live}
	}
	if existing == nil {
		return false, meetingworkspace.ErrNotFound
	}
	f.mutations++
	delete(st.seriesDefaults, input.CalendarSeriesID)
	if input.OperationID != "" {
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: []byte(`{"deleted":true}`)}
	}
	return true, nil
}

func newAgentMeetingTemplatesTestApp(t *testing.T, svc *fakeAgentMeetingTemplatesService) (*App, http.Handler) {
	t.Helper()
	aliceAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			CredentialID:             "cred_alice",
			TenantID:                 "ten_1",
			AgentID:                  "agm_alice",
			AgentActorID:             "act_agent_alice",
			AgentType:                "anotherme",
			SponsorActorID:           "act_alice",
			UserArtifactOwnerActorID: "act_alice",
		},
		RoomID:                     "room_alice",
		SponsorAccountID:           "acc_alice",
		UserArtifactOwnerAccountID: "acc_alice",
	}
	aliceSweep := aliceAuth
	aliceSweep.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	aliceMismatchSponsor := aliceAuth
	aliceMismatchSponsor.SponsorAccountID = "acc_other"
	generalAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			CredentialID: "cred_gen",
			TenantID:     "ten_1",
			AgentID:      "agm_gen",
			AgentActorID: "act_gen",
			AgentType:    "general",
		},
		RoomID: "room_alice",
	}
	taskAuth := aliceAuth
	taskAuth.ParticipantTaskID = "task_1"
	externalAuth := aliceAuth
	externalAuth.ExternalAttribution = agentauth.ExternalAttribution{ExternalNonOwner: true}

	app := &App{
		cfg: config.Config{
			CORSAllowedOrigins: []string{"https://app.example.com"},
			CookieName:         "teamhub_session",
		},
		logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		cliActions:            NewCliActionRegistry(),
		agentMeetingTemplates: svc,
		agentAuth: fakeMeetingWorkspaceAuthorizer{
			fn: func(_ context.Context, token, action string) (agentauth.Authorization, error) {
				var auth agentauth.Authorization
				switch token {
				case "th_agent_alice":
					auth = aliceAuth
				case "th_agent_sweep":
					auth = aliceSweep
				case "th_agent_mismatch":
					auth = aliceMismatchSponsor
				case "th_agent_general":
					auth = generalAuth
				case "th_agent_task":
					auth = taskAuth
				case "th_agent_external":
					auth = externalAuth
				default:
					return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
				}
				pol, ok := agentauth.LookupActionPolicy(action)
				if !ok {
					return agentauth.Authorization{}, agentauth.ErrForbidden
				}
				if auth.AgentType != "anotherme" && !pol.GeneralAgentAllowed {
					return agentauth.Authorization{}, agentauth.ErrForbidden
				}
				if auth.ParticipantTaskID != "" && !pol.TaskContextAllowed {
					return agentauth.Authorization{}, agentauth.ErrForbidden
				}
				if auth.ExternalAttribution.ExternalNonOwner && !pol.ExternalNonOwnerAllowed {
					return agentauth.Authorization{}, agentauth.ErrForbidden
				}
				if auth.IsReadOnlySweep() && !pol.ReadOnlySweepAllowed {
					return agentauth.Authorization{}, agentauth.ErrForbidden
				}
				return auth, nil
			},
		},
	}
	app.registerMeetingTemplateCliActionHandlers()
	return app, app.routes()
}

func TestAgentMeetingTemplatesAuthAndIsolationMatrix(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentMeetingTemplatesService()
	_, handler := newAgentMeetingTemplatesTestApp(t, svc)

	routes := []struct {
		name    string
		method  string
		path    string
		body    string
		isTierA bool
	}{
		{"prefs_get", http.MethodGet, "/api/agent/v1/meetings/preferences", "", true},
		{"prefs_set", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"auto_summarize_meetings":false}`, false},
		{"tpl_list", http.MethodGet, "/api/agent/v1/meetings/templates", "", true},
		{"tpl_create", http.MethodPost, "/api/agent/v1/meetings/templates", `{"slug":"new_one","name_en":"New One"}`, false},
		{"tpl_update", http.MethodPatch, "/api/agent/v1/meetings/templates/mstpl_alice_1", `{"name_en":"Renamed"}`, false},
		{"tpl_delete", http.MethodDelete, "/api/agent/v1/meetings/templates/mstpl_alice_1", `{"dry_run":true}`, false},
		{"tpl_fav", http.MethodPut, "/api/agent/v1/meetings/templates/one_on_one/favorite", `{"is_favorite":true}`, false},
		{"series_set", http.MethodPut, "/api/agent/v1/meetings/series-defaults/cal_new", `{"template_id":"auto"}`, false},
		{"series_del", http.MethodDelete, "/api/agent/v1/meetings/series-defaults/cal_weekly_eng", `{}`, false},
	}

	for _, r := range routes {
		t.Run(r.name, func(t *testing.T) {
			// Unauthenticated -> 401
			wUnauth := doAgentMeetingRequest(handler, r.method, r.path, "", r.body, nil)
			if wUnauth.Code != http.StatusUnauthorized {
				t.Fatalf("unauth = %d, want 401 body=%s", wUnauth.Code, wUnauth.Body.String())
			}
			// General, Task, External -> 403
			for _, tok := range []string{"th_agent_general", "th_agent_task", "th_agent_external"} {
				w := doAgentMeetingRequest(handler, r.method, r.path, tok, r.body, nil)
				if w.Code != http.StatusForbidden {
					t.Fatalf("%s = %d, want 403 body=%s", tok, w.Code, w.Body.String())
				}
				if got := w.Header().Get("Cache-Control"); got != "no-store" {
					t.Fatalf("%s Cache-Control = %q, want no-store", tok, got)
				}
			}
			// read_only_sweep: Tier A -> 200, writes -> 403
			wSweep := doAgentMeetingRequest(handler, r.method, r.path, "th_agent_sweep", r.body, nil)
			wantSweep := http.StatusForbidden
			if r.isTierA {
				wantSweep = http.StatusOK
			}
			if wSweep.Code != wantSweep {
				t.Fatalf("sweep = %d, want %d body=%s", wSweep.Code, wantSweep, wSweep.Body.String())
			}
			if got := wSweep.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("sweep Cache-Control = %q, want no-store", got)
			}
		})
	}
	if svc.mutations != 0 {
		t.Fatalf("auth/sweep matrix unexpectedly mutated service (%d times)", svc.mutations)
	}

	// Tier C delete requires SponsorAccountID == OwnerAccountID.
	wMismatch := doAgentMeetingRequest(handler, http.MethodDelete, "/api/agent/v1/meetings/templates/mstpl_alice_1", "th_agent_mismatch", `{"dry_run":true}`, nil)
	if wMismatch.Code != http.StatusForbidden {
		t.Fatalf("sponsor mismatch = %d, want 403 body=%s", wMismatch.Code, wMismatch.Body.String())
	}
}

func TestAgentMeetingTemplatesStrictInputAndPathGuards(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentMeetingTemplatesService()
	_, handler := newAgentMeetingTemplatesTestApp(t, svc)

	// Query params rejected on all 9 routes (including tenant_id/account_id).
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/agent/v1/meetings/preferences?tenant_id=ten_2"},
		{http.MethodGet, "/api/agent/v1/meetings/preferences?foo=1"},
		{http.MethodPut, "/api/agent/v1/meetings/preferences?account_id=acc_2"},
		{http.MethodGet, "/api/agent/v1/meetings/templates?limit=10"},
		{http.MethodPost, "/api/agent/v1/meetings/templates?tenant_id=ten_2"},
		{http.MethodPatch, "/api/agent/v1/meetings/templates/mstpl_alice_1?x=1"},
		{http.MethodDelete, "/api/agent/v1/meetings/templates/mstpl_alice_1?x=1"},
		{http.MethodPut, "/api/agent/v1/meetings/templates/one_on_one/favorite?x=1"},
		{http.MethodPut, "/api/agent/v1/meetings/series-defaults/cal_1?x=1"},
		{http.MethodDelete, "/api/agent/v1/meetings/series-defaults/cal_1?x=1"},
	} {
		w := doAgentMeetingRequest(handler, tc.method, tc.path, "th_agent_alice", `{}`, nil)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s %s = %d, want 400 body=%s", tc.method, tc.path, w.Code, w.Body.String())
		}
	}

	// Path traversal / encoded slashes / NUL rejected (encoded slash %2f is rejected by router with 404 or handler with 400).
	for _, tc := range []struct {
		path     string
		allow404 bool
	}{
		{"/api/agent/v1/meetings/templates/a%2e%2eb", false},
		{"/api/agent/v1/meetings/templates/a%2fb", true},
		{"/api/agent/v1/meetings/templates/a%5cb", false},
		{"/api/agent/v1/meetings/series-defaults/a..b", false},
		{"/api/agent/v1/meetings/series-defaults/a%2e%2eb", false},
		{"/api/agent/v1/meetings/series-defaults/a%00b", false},
	} {
		w := doAgentMeetingRequest(handler, http.MethodDelete, tc.path, "th_agent_alice", `{}`, nil)
		if w.Code != http.StatusBadRequest && !(tc.allow404 && w.Code == http.StatusNotFound) {
			t.Fatalf("bad path %s = %d, want 400 body=%s", tc.path, w.Code, w.Body.String())
		}
	}

	// Strict JSON decoding cases on POST /templates and PUT /preferences.
	badBodies := []struct {
		name   string
		method string
		path   string
		body   string
		want   int
	}{
		{"non_object", http.MethodPut, "/api/agent/v1/meetings/preferences", `[]`, http.StatusBadRequest},
		{"trailing_token", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"auto_summarize_meetings":false}{}`, http.StatusBadRequest},
		{"duplicate_key", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"auto_summarize_meetings":true,"auto_summarize_meetings":false}`, http.StatusBadRequest},
		{"folded_duplicate", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"auto_summarize_meetings":true,"Auto_Summarize_Meetings":false}`, http.StatusBadRequest},
		{"unknown_key", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"unknown_field":1}`, http.StatusBadRequest},
		{"caller_tenant_id", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"tenant_id":"ten_2","auto_summarize_meetings":false}`, http.StatusBadRequest},
		{"caller_account_id", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"account_id":"acc_2","auto_summarize_meetings":false}`, http.StatusBadRequest},
		{"exec_claim_key", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"confirmed":true,"auto_summarize_meetings":false}`, http.StatusBadRequest},
		{"top_level_null", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"default_template_id":null}`, http.StatusBadRequest},
		{"nested_null", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"self_speaker_profile":{"display_name":null}}`, http.StatusBadRequest},
		{"array_null", http.MethodPost, "/api/agent/v1/meetings/templates", `{"slug":"s1","name_en":"S1","allowed_variables":[null]}`, http.StatusBadRequest},
		{"section_unknown_key", http.MethodPost, "/api/agent/v1/meetings/templates", `{"slug":"s1","name_en":"S1","sections":[{"key":"k","heading_en":"H","extra":"x"}]}`, http.StatusBadRequest},
		{"section_null", http.MethodPost, "/api/agent/v1/meetings/templates", `{"slug":"s1","name_en":"S1","sections":[{"key":"k","heading_en":"H","guidance":null}]}`, http.StatusBadRequest},
		{"clear_self_false", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"clear_self_speaker_profile":false}`, http.StatusBadRequest},
		{"clear_self_conflict", http.MethodPut, "/api/agent/v1/meetings/preferences", `{"clear_self_speaker_profile":true,"self_speaker_profile":{"display_name":"A"}}`, http.StatusBadRequest},
		{"nul_byte", http.MethodPut, "/api/agent/v1/meetings/preferences", "{\"default_template_id\":\"auto\\u0000\"}", http.StatusBadRequest},
		{"invalid_utf8", http.MethodPut, "/api/agent/v1/meetings/preferences", "{\"default_template_id\":\"\xff\"}", http.StatusBadRequest},
		{"oversized_body", http.MethodPut, "/api/agent/v1/meetings/series-defaults/cal_1", `{"template_id":"` + strings.Repeat("a", 20<<10) + `"}`, http.StatusRequestEntityTooLarge},
	}
	for _, tc := range badBodies {
		t.Run(tc.name, func(t *testing.T) {
			w := doAgentMeetingRequest(handler, tc.method, tc.path, "th_agent_alice", tc.body, nil)
			if w.Code != tc.want {
				t.Fatalf("%s = %d, want %d body=%s", tc.name, w.Code, tc.want, w.Body.String())
			}
		})
	}

	// Header vs body operation_id mismatch -> 400.
	wMismatch := doAgentMeetingRequest(handler, http.MethodPut, "/api/agent/v1/meetings/preferences", "th_agent_alice",
		`{"auto_summarize_meetings":false,"operation_id":"op_body_1"}`,
		map[string]string{"X-TeamHub-Operation-Id": "op_header_2"})
	if wMismatch.Code != http.StatusBadRequest {
		t.Fatalf("op_id mismatch = %d, want 400 body=%s", wMismatch.Code, wMismatch.Body.String())
	}
	if svc.mutations != 0 {
		t.Fatalf("strict input checks mutated service %d times", svc.mutations)
	}
}

func TestAgentMeetingTemplatesBuiltinImmutabilityZeroOracleAndSanitization(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentMeetingTemplatesService()
	// Inject sensitive text (host path + signed URL + bidi control) into Alice's custom template & preferences.
	aliceState := svc.owners["ten_1|act_alice"]
	aliceState.templates["mstpl_alice_1"].Name.En = "Sync \u202e /Users/alice/private.pem"
	aliceState.templates["mstpl_alice_1"].PromptInstructions = "Check https://dl.example.com/a?token=supersecret123\nKeep clean."
	aliceState.prefs.AutoFormatInstructions = "See /Users/alice/.ssh/id_rsa and https://x.test/f?api_key=leak999"

	_, handler := newAgentMeetingTemplatesTestApp(t, svc)

	// 1. Built-in immutability: update & delete fail closed 403; create builtin slug -> 409; favorite -> 200.
	wPatchBuiltin := doAgentMeetingRequest(handler, http.MethodPatch, "/api/agent/v1/meetings/templates/one_on_one", "th_agent_alice", `{"name_en":"Hijacked"}`, nil)
	if wPatchBuiltin.Code != http.StatusForbidden {
		t.Fatalf("patch builtin = %d, want 403 body=%s", wPatchBuiltin.Code, wPatchBuiltin.Body.String())
	}
	wDelBuiltin := doAgentMeetingRequest(handler, http.MethodDelete, "/api/agent/v1/meetings/templates/one_on_one", "th_agent_alice", `{"dry_run":true}`, nil)
	if wDelBuiltin.Code != http.StatusForbidden {
		t.Fatalf("delete builtin = %d, want 403 body=%s", wDelBuiltin.Code, wDelBuiltin.Body.String())
	}
	wCreateBuiltin := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_alice", `{"slug":"one_on_one","name_en":"Clone"}`, nil)
	if wCreateBuiltin.Code != http.StatusConflict {
		t.Fatalf("create builtin slug = %d, want 409 body=%s", wCreateBuiltin.Code, wCreateBuiltin.Body.String())
	}
	wFavBuiltin := doAgentMeetingRequest(handler, http.MethodPut, "/api/agent/v1/meetings/templates/one_on_one/favorite", "th_agent_alice", `{"is_favorite":true}`, nil)
	if wFavBuiltin.Code != http.StatusOK {
		t.Fatalf("favorite builtin = %d, want 200 body=%s", wFavBuiltin.Code, wFavBuiltin.Body.String())
	}

	// 2. Zero cross-tenant existence oracle: Bob's template ID behaves identically to nonexistent ID.
	for _, targetID := range []string{"mstpl_bob_secret", "mstpl_does_not_exist"} {
		wUpd := doAgentMeetingRequest(handler, http.MethodPatch, "/api/agent/v1/meetings/templates/"+targetID, "th_agent_alice", `{"name_en":"X"}`, nil)
		wFav := doAgentMeetingRequest(handler, http.MethodPut, "/api/agent/v1/meetings/templates/"+targetID+"/favorite", "th_agent_alice", `{"is_favorite":true}`, nil)
		wDel := doAgentMeetingRequest(handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+targetID, "th_agent_alice", `{"dry_run":true}`, nil)
		wSer := doAgentMeetingRequest(handler, http.MethodPut, "/api/agent/v1/meetings/series-defaults/cal_x", "th_agent_alice", `{"template_id":"`+targetID+`"}`, nil)
		for label, rec := range map[string]*httptest.ResponseRecorder{"upd": wUpd, "fav": wFav, "del": wDel, "ser": wSer} {
			if rec.Code != http.StatusNotFound {
				t.Fatalf("%s(%s) = %d, want 404 body=%s", label, targetID, rec.Code, rec.Body.String())
			}
		}
		// Preferences default_template_id dry-run & apply return uniform 400 invalid_request.
		wPrefDry := doAgentMeetingRequest(handler, http.MethodPut, "/api/agent/v1/meetings/preferences", "th_agent_alice", `{"default_template_id":"`+targetID+`","dry_run":true}`, nil)
		wPrefApply := doAgentMeetingRequest(handler, http.MethodPut, "/api/agent/v1/meetings/preferences", "th_agent_alice", `{"default_template_id":"`+targetID+`"}`, nil)
		if wPrefDry.Code != http.StatusBadRequest || wPrefApply.Code != http.StatusBadRequest {
			t.Fatalf("prefs(%s) dry=%d apply=%d, want 400/400", targetID, wPrefDry.Code, wPrefApply.Code)
		}
	}

	// 3. Output sanitization redacts secrets, signed URL params, host paths, and bidi characters.
	wList := doAgentMeetingRequest(handler, http.MethodGet, "/api/agent/v1/meetings/templates", "th_agent_alice", "", nil)
	if wList.Code != http.StatusOK {
		t.Fatalf("list = %d body=%s", wList.Code, wList.Body.String())
	}
	listRaw := wList.Body.String()
	for _, leaked := range []string{"supersecret123", "/Users/alice/private.pem", "\u202e", "mstpl_bob_secret"} {
		if strings.Contains(listRaw, leaked) {
			t.Fatalf("templates list leaked %q: %s", leaked, listRaw)
		}
	}

	wPrefs := doAgentMeetingRequest(handler, http.MethodGet, "/api/agent/v1/meetings/preferences", "th_agent_alice", "", nil)
	if wPrefs.Code != http.StatusOK {
		t.Fatalf("prefs get = %d body=%s", wPrefs.Code, wPrefs.Body.String())
	}
	prefsRaw := wPrefs.Body.String()
	for _, leaked := range []string{"leak999", "/Users/alice/.ssh/id_rsa"} {
		if strings.Contains(prefsRaw, leaked) {
			t.Fatalf("preferences get leaked %q: %s", leaked, prefsRaw)
		}
	}
}

func TestAgentMeetingTemplatesDryRunAndTierCExecutorTOCTOU(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentMeetingTemplatesService()
	app, handler := newAgentMeetingTemplatesTestApp(t, svc)

	// Dry-run on Tier C delete returns cascading counts & expected_state_version without mutating.
	wDryDel := doAgentMeetingRequest(handler, http.MethodDelete, "/api/agent/v1/meetings/templates/mstpl_alice_1", "th_agent_alice", `{"dry_run":true}`, nil)
	if wDryDel.Code != http.StatusOK {
		t.Fatalf("dry-run delete = %d body=%s", wDryDel.Code, wDryDel.Body.String())
	}
	var plan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(wDryDel.Body.Bytes(), &plan); err != nil {
		t.Fatalf("decode dry-run plan: %v", err)
	}
	if !plan.DryRun || !plan.RequiresConfirmation || plan.Action != "meetings_templates_delete" || plan.AffectedCount != 3 {
		t.Fatalf("unexpected delete dry-run plan: %+v", plan)
	}
	if !strings.Contains(plan.FrozenDiff.Summary, "resets 1 summary config(s)") {
		t.Fatalf("delete dry-run summary missing summary config impact: %q", plan.FrozenDiff.Summary)
	}
	if !meetingworkspace.ValidTemplateStateVersion("mstpl_alice_1", plan.ExpectedStateVersion) {
		t.Fatalf("invalid expected_state_version: %q", plan.ExpectedStateVersion)
	}
	if svc.mutations != 0 {
		t.Fatalf("dry-run mutated service %d times", svc.mutations)
	}

	// Stale expected_state_version returns 409 version_conflict with current_state_version.
	staleVer := "mtpl1:mstpl_alice_1:0000000000000000"
	wStale := doAgentMeetingRequest(handler, http.MethodDelete, "/api/agent/v1/meetings/templates/mstpl_alice_1", "th_agent_alice",
		`{"dry_run":true,"expected_state_version":"`+staleVer+`"}`, nil)
	if wStale.Code != http.StatusConflict || !strings.Contains(wStale.Body.String(), `"version_conflict"`) || !strings.Contains(wStale.Body.String(), plan.ExpectedStateVersion) {
		t.Fatalf("stale delete dry-run = %d body=%s", wStale.Code, wStale.Body.String())
	}

	insp0, err := svc.InspectTemplateAgent(t.Context(), "ten_1", "act_alice", "mstpl_alice_1")
	if err != nil {
		t.Fatal(err)
	}

	// Tier C executor TOCTOU checks (state version + cascade digest).
	paramsBytes, _ := json.Marshal(meetingTemplateDeleteConfirmParams{
		TenantID:              "ten_1",
		TemplateID:            "mstpl_alice_1",
		ExpectedCascadeDigest: insp0.CascadeDigest,
		DefaultInPreferences:  insp0.IsDefaultInPreferences,
		SeriesDefaultsRemoved: insp0.SeriesDefaultCount,
		SummaryConfigsReset:   insp0.SummaryConfigCount,
	})
	req := typedcard.CliActionConfirmationRequest{
		ActionCode:           cliActionCodeMeetingsTemplatesDelete,
		SponsorActorID:       "act_alice",
		Params:               paramsBytes,
		ExpectedStateVersion: plan.ExpectedStateVersion,
	}
	if err := app.checkMeetingTemplateDeleteTOCTOU(t.Context(), req); err != nil {
		t.Fatalf("TOCTOU check should pass before drift: %v", err)
	}
	// Missing cascade digest fails closed with ErrCliActionStateConflict.
	missingCascadeParams, _ := json.Marshal(meetingTemplateDeleteIdempotencyParams{TenantID: "ten_1", TemplateID: "mstpl_alice_1"})
	missingCascadeReq := req
	missingCascadeReq.Params = missingCascadeParams
	if err := app.checkMeetingTemplateDeleteTOCTOU(t.Context(), missingCascadeReq); !errors.Is(err, ErrCliActionStateConflict) {
		t.Fatalf("missing cascade digest err = %v, want ErrCliActionStateConflict", err)
	}
	// Drifted cascade digest (even with identical mtpl1 template version!) fails closed in BOTH checkTOCTOU and execute.
	staleCascadeParams, _ := json.Marshal(meetingTemplateDeleteConfirmParams{
		TenantID:              "ten_1",
		TemplateID:            "mstpl_alice_1",
		ExpectedCascadeDigest: "mtplcas1:" + strings.Repeat("0", 64),
	})
	staleCascadeReq := req
	staleCascadeReq.Params = staleCascadeParams
	if err := app.checkMeetingTemplateDeleteTOCTOU(t.Context(), staleCascadeReq); !errors.Is(err, ErrCliActionStateConflict) {
		t.Fatalf("drifted cascade digest check err = %v, want ErrCliActionStateConflict", err)
	}
	resDriftExec, err := app.executeMeetingTemplateDelete(t.Context(), typedcard.ClaimedDecision{TenantID: "ten_1"}, staleCascadeReq)
	if err != nil || resDriftExec.Status != "failed" || !strings.Contains(resDriftExec.Outcome, "state_conflict") {
		t.Fatalf("drifted cascade execute = (%+v, %v), want failed state_conflict", resDriftExec, err)
	}
	// Drifted template version fails closed with ErrCliActionStateConflict.
	driftedReq := req
	driftedReq.ExpectedStateVersion = staleVer
	if err := app.checkMeetingTemplateDeleteTOCTOU(t.Context(), driftedReq); !errors.Is(err, ErrCliActionStateConflict) {
		t.Fatalf("drifted TOCTOU err = %v, want ErrCliActionStateConflict", err)
	}
	// Built-in target refused even if forged into params.
	builtinParams, _ := json.Marshal(meetingTemplateDeleteConfirmParams{TenantID: "ten_1", TemplateID: "one_on_one", ExpectedCascadeDigest: insp0.CascadeDigest})
	builtinReq := req
	builtinReq.Params = builtinParams
	if err := app.checkMeetingTemplateDeleteTOCTOU(t.Context(), builtinReq); !errors.Is(err, ErrCliActionStateConflict) {
		t.Fatalf("builtin TOCTOU err = %v, want ErrCliActionStateConflict", err)
	}
	// Tenant mismatch in execution fails closed without deleting.
	resBadTenant, err := app.executeMeetingTemplateDelete(t.Context(), typedcard.ClaimedDecision{TenantID: "ten_other"}, req)
	if err != nil || resBadTenant.Status != "failed" {
		t.Fatalf("tenant mismatch execute = (%+v, %v), want failed", resBadTenant, err)
	}
	// Valid execution deletes template and cascades series defaults & summary configs.
	resOK, err := app.executeMeetingTemplateDelete(t.Context(), typedcard.ClaimedDecision{TenantID: "ten_1"}, req)
	if err != nil || resOK.Status != "succeeded" {
		t.Fatalf("valid execute = (%+v, %v), want succeeded", resOK, err)
	}
	resData, ok := resOK.Data.(map[string]any)
	if !ok || resData["series_defaults_removed"] != 1 || resData["summary_configs_reset"] != 1 || resData["default_reset"] != false {
		t.Fatalf("unexpected execute cascade counts: %+v", resOK.Data)
	}
	if _, stillExists := svc.owners["ten_1|act_alice"].templates["mstpl_alice_1"]; stillExists {
		t.Fatal("template still present after successful Tier C execution")
	}
	if len(svc.owners["ten_1|act_alice"].seriesDefaults) != 0 || len(svc.owners["ten_1|act_alice"].summaryConfigs) != 0 {
		t.Fatal("series default or summary config referencing deleted template was not cleaned up")
	}
}
