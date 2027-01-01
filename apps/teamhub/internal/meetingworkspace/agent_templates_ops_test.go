package meetingworkspace

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestAgentMeetingTemplateIdentifiersValidation(t *testing.T) {
	t.Parallel()

	for _, id := range []string{"auto", "one_on_one", "mstpl_01abc", "A-1_b"} {
		if !ValidTemplateID(id) {
			t.Errorf("ValidTemplateID(%q) = false, want true", id)
		}
	}
	for _, bad := range []string{"", "-lead", "_lead", "../etc", "a/b", "a\\b", "a%2eb", "a b", "a\x00b", strings.Repeat("a", 129)} {
		if ValidTemplateID(bad) {
			t.Errorf("ValidTemplateID(%q) = true, want false", bad)
		}
	}

	for _, slug := range []string{"weekly_sync", "a", "standup-2026", "0_alpha"} {
		if !ValidTemplateSlug(slug) {
			t.Errorf("ValidTemplateSlug(%q) = false, want true", slug)
		}
	}
	for _, bad := range []string{"", "UpperCase", "-bad", "a.b", "a/b", "a b", strings.Repeat("a", 65)} {
		if ValidTemplateSlug(bad) {
			t.Errorf("ValidTemplateSlug(%q) = true, want false", bad)
		}
	}

	for _, sid := range []string{"cal_weekly_eng", "google:evt_1@calendar.google.com", "series+1=2.3-4", strings.Repeat("x", 256)} {
		if !ValidCalendarSeriesID(sid) {
			t.Errorf("ValidCalendarSeriesID(%q) = false, want true", sid)
		}
	}
	for _, bad := range []string{"", "../escape", "a..b", "a/b", "a\\b", "a%20b", "a b", "a\x00b", "-lead", strings.Repeat("x", 257)} {
		if ValidCalendarSeriesID(bad) {
			t.Errorf("ValidCalendarSeriesID(%q) = true, want false", bad)
		}
	}
}

func TestAgentMeetingStateVersionsDeterminismAndValidation(t *testing.T) {
	t.Parallel()

	ts1 := time.Date(2026, 12, 30, 10, 0, 0, 123, time.UTC)
	ts2 := ts1.Add(time.Second)

	prefsA := WorkspacePreferences{
		AutoSummarizeMeetings:  true,
		DefaultTemplateID:      "auto",
		DefaultLengthMode:      LengthModeStandard,
		AutoFormatInstructions: "Use bullets.",
		AutoFormatVariables:    []string{"attendees", "meeting_title"},
		FavoriteTemplateIDs:    []string{"one_on_one", "auto"},
		SelfSpeakerProfile:     &SelfSpeakerProfile{DisplayName: "Alice", DefaultSpeakerID: "speaker_0"},
		UpdatedAt:              &ts1,
	}
	// Reordered variable/favorite slices produce identical digest.
	prefsSame := prefsA
	prefsSame.AutoFormatVariables = []string{"meeting_title", "attendees"}
	prefsSame.FavoriteTemplateIDs = []string{"auto", "one_on_one"}

	vA := PreferencesStateVersion(prefsA)
	vSame := PreferencesStateVersion(prefsSame)
	if !ValidPreferencesStateVersion(vA) {
		t.Fatalf("ValidPreferencesStateVersion(%q) = false", vA)
	}
	if vA != vSame {
		t.Fatalf("preferences state version should be slice-order invariant: %q != %q", vA, vSame)
	}

	prefsChanged := prefsA
	prefsChanged.AutoSummarizeMeetings = false
	if PreferencesStateVersion(prefsChanged) == vA {
		t.Fatal("preferences state version must change when auto_summarize_meetings changes")
	}
	prefsTime := prefsA
	prefsTime.UpdatedAt = &ts2
	if PreferencesStateVersion(prefsTime) == vA {
		t.Fatal("preferences state version must change when updated_at changes")
	}
	if ValidPreferencesStateVersion("mpref1:short") || ValidPreferencesStateVersion("mtpl1:auto:0123456789abcdef") {
		t.Fatal("ValidPreferencesStateVersion accepted malformed token")
	}

	// Series defaults state version handles arbitrary safe characters and scopes by seriesID.
	seriesA := "google:weekly@calendar.example.com+1=2"
	seriesB := "google:other@calendar.example.com+1=2"
	absentA := SeriesDefaultStateVersion(seriesA, nil)
	if !ValidSeriesDefaultStateVersion(seriesA, absentA) {
		t.Fatalf("ValidSeriesDefaultStateVersion(absent=%q) = false", absentA)
	}
	if ValidSeriesDefaultStateVersion(seriesB, absentA) {
		t.Fatal("series state version must be rejected for a different calendarSeriesId")
	}
	defA := &SeriesTemplateDefault{
		CalendarSeriesID: seriesA,
		TemplateID:       "decisions_actions",
		LengthMode:       LengthModeConcise,
		UpdatedAt:        ts1,
	}
	setA := SeriesDefaultStateVersion(seriesA, defA)
	if !ValidSeriesDefaultStateVersion(seriesA, setA) || setA == absentA {
		t.Fatalf("set series state version invalid or equal to absent: %q", setA)
	}
	defA2 := *defA
	defA2.LengthMode = LengthModeDetailed
	if SeriesDefaultStateVersion(seriesA, &defA2) == setA {
		t.Fatal("series state version must change when length_mode changes")
	}

	// Template state versions & slug versions.
	tpl := Template{
		ID:                "mstpl_01",
		Slug:              "weekly_sync",
		Name:              LocalizedText{En: "Weekly Sync", ZhCN: "\u5468\u4f1a"},
		Description:       LocalizedText{En: "Desc"},
		Sections:          []TemplateSection{{Key: "decisions", HeadingEn: "Decisions"}},
		AllowedVariables:  []string{"meeting_title"},
		DefaultLengthMode: LengthModeStandard,
		UpdatedAt:         &ts1,
	}
	vTpl := TemplateStateVersion(tpl)
	if !ValidTemplateStateVersion(tpl.ID, vTpl) {
		t.Fatalf("ValidTemplateStateVersion(%q) = false", vTpl)
	}
	if ValidTemplateStateVersion("mstpl_other", vTpl) {
		t.Fatal("template state version must not validate for a different templateId")
	}
	tplMut := tpl
	tplMut.IsFavorite = true
	if TemplateStateVersion(tplMut) == vTpl {
		t.Fatal("template state version must change when is_favorite changes")
	}

	slugAbsent := TemplateSlugStateVersion("weekly_sync", nil)
	slugPresent := TemplateSlugStateVersion("weekly_sync", &tpl)
	if !ValidTemplateSlugStateVersion("weekly_sync", slugAbsent) || !ValidTemplateSlugStateVersion("weekly_sync", slugPresent) {
		t.Fatalf("slug versions should validate: absent=%q present=%q", slugAbsent, slugPresent)
	}
	if slugAbsent == slugPresent || ValidTemplateSlugStateVersion("other_slug", slugAbsent) {
		t.Fatal("slug versions must distinguish absent vs present and reject other slugs")
	}

	listV1 := TemplateListStateVersion([]Template{tpl}, []SeriesTemplateDefault{*defA})
	listV2 := TemplateListStateVersion([]Template{tplMut}, []SeriesTemplateDefault{*defA})
	if !strings.HasPrefix(listV1, "mtpls1:") || listV1 == listV2 {
		t.Fatalf("list state version should start with mtpls1: and reflect mutations: %q vs %q", listV1, listV2)
	}
}

func TestValidateCreateAndPatchTemplateAgent(t *testing.T) {
	t.Parallel()

	valid := CreateTemplateInput{
		Slug:               "weekly_sync",
		NameEn:             "Weekly Sync",
		Sections:           []TemplateSection{{Key: "summary", HeadingEn: "Summary", Guidance: "Reference {{meeting_title}}."}},
		PromptInstructions: "Focus on {{attendees}}.",
		AllowedVariables:   []string{"meeting_title", "attendees"},
		DefaultLengthMode:  "concise",
	}
	if err := ValidateCreateTemplateAgent(valid); err != nil {
		t.Fatalf("ValidateCreateTemplateAgent(valid) = %v", err)
	}

	builtinSlug := valid
	builtinSlug.Slug = "one_on_one"
	if err := ValidateCreateTemplateAgent(builtinSlug); !errors.Is(err, ErrTemplateSlugConflict) {
		t.Fatalf("builtin slug err = %v, want ErrTemplateSlugConflict", err)
	}

	badVar := valid
	badVar.AllowedVariables = []string{"meeting_title"}
	if err := ValidateCreateTemplateAgent(badVar); !errors.Is(err, ErrInvalidTemplateVariable) {
		t.Fatalf("unallowed placeholder err = %v, want ErrInvalidTemplateVariable", err)
	}

	unbalanced := valid
	unbalanced.PromptInstructions = "Broken {{meeting_title"
	if err := ValidateCreateTemplateAgent(unbalanced); !errors.Is(err, ErrInvalidTemplateVariable) {
		t.Fatalf("unbalanced brace err = %v, want ErrInvalidTemplateVariable", err)
	}

	tooManySections := valid
	tooManySections.Sections = make([]TemplateSection, MaxTemplateSections+1)
	for i := range tooManySections.Sections {
		tooManySections.Sections[i] = TemplateSection{Key: "sec", HeadingEn: "H"}
	}
	if err := ValidateCreateTemplateAgent(tooManySections); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("too many sections err = %v, want ErrInvalidInput", err)
	}

	// Patch pure validation.
	base := Template{
		ID:                 "mstpl_01",
		Slug:               "weekly_sync",
		Name:               LocalizedText{En: "Weekly Sync"},
		Sections:           valid.Sections,
		PromptInstructions: valid.PromptInstructions,
		AllowedVariables:   valid.AllowedVariables,
		DefaultLengthMode:  LengthModeConcise,
	}
	newName := "Updated Sync"
	newMode := "detailed"
	patched, err := ApplyTemplatePatchPure(base, UpdateTemplateInput{
		NameEn:            &newName,
		DefaultLengthMode: &newMode,
	})
	if err != nil {
		t.Fatalf("ApplyTemplatePatchPure valid: %v", err)
	}
	if patched.Name.En != "Updated Sync" || patched.DefaultLengthMode != LengthModeDetailed {
		t.Fatalf("patched = %+v", patched)
	}

	// Removing attendees from allowed_variables while prompt still references {{attendees}} must fail.
	shrunkVars := []string{"meeting_title"}
	if _, err := ApplyTemplatePatchPure(base, UpdateTemplateInput{AllowedVariables: &shrunkVars}); !errors.Is(err, ErrInvalidTemplateVariable) {
		t.Fatalf("shrunk vars err = %v, want ErrInvalidTemplateVariable", err)
	}

	emptyName := "   "
	if _, err := ApplyTemplatePatchPure(base, UpdateTemplateInput{NameEn: &emptyName}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty name err = %v, want ErrInvalidInput", err)
	}
}

func TestTemplateDeleteCascadeDigestDeterminismAndSensitivity(t *testing.T) {
	t.Parallel()

	d0 := TemplateDeleteCascadeDigest(
		"mstpl_01",
		false,
		[]TemplateDeleteSeriesRef{
			{CalendarSeriesID: "cal_b", LengthMode: LengthModeDetailed},
			{CalendarSeriesID: "cal_a", LengthMode: LengthModeConcise},
		},
		[]string{"cap_2", "cap_1"},
	)
	if !ValidTemplateDeleteCascadeDigest(d0) {
		t.Fatalf("ValidTemplateDeleteCascadeDigest(%q) = false", d0)
	}

	// Order-invariant across both series defaults and summary config IDs.
	dReordered := TemplateDeleteCascadeDigest(
		"mstpl_01",
		false,
		[]TemplateDeleteSeriesRef{
			{CalendarSeriesID: "cal_a", LengthMode: LengthModeConcise},
			{CalendarSeriesID: "cal_b", LengthMode: LengthModeDetailed},
		},
		[]string{"cap_1", "cap_2"},
	)
	if dReordered != d0 {
		t.Fatalf("cascade digest must be slice-order invariant: %q != %q", dReordered, d0)
	}

	// Sensitive to templateID, defaultInPreferences, series defaults, series length mode, and summary configs.
	for name, other := range map[string]string{
		"diff_template": TemplateDeleteCascadeDigest("mstpl_02", false, []TemplateDeleteSeriesRef{
			{CalendarSeriesID: "cal_a", LengthMode: LengthModeConcise},
			{CalendarSeriesID: "cal_b", LengthMode: LengthModeDetailed},
		}, []string{"cap_1", "cap_2"}),
		"default_true": TemplateDeleteCascadeDigest("mstpl_01", true, []TemplateDeleteSeriesRef{
			{CalendarSeriesID: "cal_a", LengthMode: LengthModeConcise},
			{CalendarSeriesID: "cal_b", LengthMode: LengthModeDetailed},
		}, []string{"cap_1", "cap_2"}),
		"series_added": TemplateDeleteCascadeDigest("mstpl_01", false, []TemplateDeleteSeriesRef{
			{CalendarSeriesID: "cal_a", LengthMode: LengthModeConcise},
			{CalendarSeriesID: "cal_b", LengthMode: LengthModeDetailed},
			{CalendarSeriesID: "cal_c", LengthMode: LengthModeStandard},
		}, []string{"cap_1", "cap_2"}),
		"series_mode_changed": TemplateDeleteCascadeDigest("mstpl_01", false, []TemplateDeleteSeriesRef{
			{CalendarSeriesID: "cal_a", LengthMode: LengthModeStandard},
			{CalendarSeriesID: "cal_b", LengthMode: LengthModeDetailed},
		}, []string{"cap_1", "cap_2"}),
		"summary_added": TemplateDeleteCascadeDigest("mstpl_01", false, []TemplateDeleteSeriesRef{
			{CalendarSeriesID: "cal_a", LengthMode: LengthModeConcise},
			{CalendarSeriesID: "cal_b", LengthMode: LengthModeDetailed},
		}, []string{"cap_1", "cap_2", "cap_3"}),
		"summary_removed": TemplateDeleteCascadeDigest("mstpl_01", false, []TemplateDeleteSeriesRef{
			{CalendarSeriesID: "cal_a", LengthMode: LengthModeConcise},
			{CalendarSeriesID: "cal_b", LengthMode: LengthModeDetailed},
		}, []string{"cap_1"}),
	} {
		if other == d0 {
			t.Errorf("%s produced identical cascade digest %q", name, d0)
		}
	}

	for _, bad := range []string{"", "mtplcas1:", "mtplcas1:short", "mtpl1:mstpl_01:0123456789abcdef", "mtplcas1:" + strings.Repeat("Z", 64)} {
		if ValidTemplateDeleteCascadeDigest(bad) {
			t.Errorf("ValidTemplateDeleteCascadeDigest(%q) = true, want false", bad)
		}
	}
}
