package collaboration

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestDeriveSideChatTitle(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{name: "blank", raw: "   \n\t ", want: ""},
		{name: "heading_stripped", raw: "# Compare Q3 pricing tiers\nMore details", want: "Compare Q3 pricing tiers"},
		{name: "bullet_stripped", raw: "\n- Check CI logs for PR 488", want: "Check CI logs for PR 488"},
		{
			name: "long_line_truncated",
			raw:  "Investigate why websocket reconnection drops messages after laptop wake on macOS",
			want: "Investigate why websocket reconnection…",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := deriveSideChatTitle(tc.raw)
			if got != tc.want {
				t.Fatalf("deriveSideChatTitle(%q) = %q, want %q", tc.raw, got, tc.want)
			}
			if utf8.RuneCountInString(got) > sideChatAutoTitleMaxRunes {
				t.Fatalf("derived title rune count %d exceeds %d", utf8.RuneCountInString(got), sideChatAutoTitleMaxRunes)
			}
		})
	}
}

func TestFormatRecapCardTitleBounds(t *testing.T) {
	t.Parallel()
	longTitle := strings.Repeat("a", 200)
	got := formatRecapCardTitle(longTitle)
	if utf8.RuneCountInString(got) > roomcreation.MaxNameRunes {
		t.Fatalf("recap card title exceeds max runes: %d", utf8.RuneCountInString(got))
	}
	if strings.ContainsAny(got, "\r\n") {
		t.Fatalf("recap card title must be single-line: %q", got)
	}
}

func TestBuildSideChatRecapBody(t *testing.T) {
	t.Parallel()
	sideChat := store.Room{ID: "room_sc1", TenantID: "tenant_1", Name: "Pricing audit"}

	t.Run("custom summary wins", func(t *testing.T) {
		body, err := buildSideChatRecapBody(sideChat, "  Keep annual discount at 15%.  ", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !strings.Contains(body, "Keep annual discount at 15%.") {
			t.Fatalf("missing custom summary in %q", body)
		}
		if !strings.Contains(body, "[Pricing audit](/t/tenant_1/rooms/room_sc1/chat)") {
			t.Fatalf("missing side chat link in %q", body)
		}
	})

	t.Run("ignores fork context card and picks latest agent reply", func(t *testing.T) {
		recentDesc := []store.ListRecentSideChatMessagesForRecapRow{
			{Body: "Agreed, let's ship option B.", AuthorKind: "agent", AuthorDisplayName: "Linger"},
			{Body: "Should we pick A or B?", AuthorKind: "human", AuthorDisplayName: "Alice"},
			{Body: "Original quote", CardTitle: pgtype.Text{String: sideChatForkedCardTitle, Valid: true}, AuthorKind: "agent"},
		}
		body, err := buildSideChatRecapBody(sideChat, "", recentDesc)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !strings.HasPrefix(body, "Agreed, let's ship option B.") {
			t.Fatalf("expected latest agent reply, got %q", body)
		}
	})

	t.Run("empty side chat returns ErrSideChatEmpty", func(t *testing.T) {
		recentDesc := []store.ListRecentSideChatMessagesForRecapRow{
			{Body: "Original quote", CardTitle: pgtype.Text{String: sideChatForkedCardTitle, Valid: true}, AuthorKind: "agent"},
		}
		_, err := buildSideChatRecapBody(sideChat, "", recentDesc)
		if !errors.Is(err, ErrSideChatEmpty) {
			t.Fatalf("err = %v, want ErrSideChatEmpty", err)
		}
	})

	t.Run("btw side cabin never leaks private title or deep link", func(t *testing.T) {
		btwCabin := store.Room{
			ID:           "room_btw_secret",
			TenantID:     "tenant_1",
			Name:         "Secret salary question",
			SideChatKind: "btw",
		}
		body, err := buildSideChatRecapBody(btwCabin, "  Focus on the executive summary first.  ", nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if body != "Focus on the executive summary first." {
			t.Fatalf("btw recap body = %q, want exact summary without link", body)
		}
		for _, forbidden := range []string{"room_btw_secret", "Secret salary question", "/rooms/", "](", "Recap from"} {
			if strings.Contains(body, forbidden) {
				t.Fatalf("btw recap body leaked %q: %q", forbidden, body)
			}
		}

		recentDesc := []store.ListRecentSideChatMessagesForRecapRow{
			{Body: "Lead with the top three risks.", AuthorKind: "agent", AuthorDisplayName: "Linger"},
			{Body: "Private draft prompt", AuthorKind: "human", AuthorDisplayName: "Alice"},
		}
		autoBody, err := buildSideChatRecapBody(btwCabin, "", recentDesc)
		if err != nil {
			t.Fatalf("unexpected auto btw recap error: %v", err)
		}
		if autoBody != "Lead with the top three risks." {
			t.Fatalf("auto btw recap body = %q, want plain agent reply", autoBody)
		}
		if strings.Contains(autoBody, "room_btw_secret") || strings.Contains(autoBody, "Secret salary question") || strings.Contains(autoBody, "/rooms/") {
			t.Fatalf("auto btw recap body leaked private cabin link: %q", autoBody)
		}
	})
}

func TestSideChatSummaryModelZeroesUnreadWhenMuted(t *testing.T) {
	t.Parallel()
	summary := sideChatSummaryModel(sideChatSummaryRow{
		ID:                 "room_btw_1",
		TenantID:           "tenant_1",
		SideChatOfRoomID:   "room_group_1",
		SideChatKind:       "btw",
		MemoryExcluded:     true,
		MuteNotifications:  true,
		Title:              defaultBtwSideCabinTitle,
		UnreadMessageCount: 7,
	})
	if summary.UnreadMessageCount != 0 {
		t.Fatalf("muted /btw summary unread_message_count = %d, want 0", summary.UnreadMessageCount)
	}
	if summary.SideChatKind == nil || string(*summary.SideChatKind) != "btw" {
		t.Fatalf("unexpected side_chat_kind: %+v", summary.SideChatKind)
	}
	if summary.MemoryExcluded == nil || !*summary.MemoryExcluded {
		t.Fatalf("expected memory_excluded=true")
	}
	if summary.MuteNotifications == nil || !*summary.MuteNotifications {
		t.Fatalf("expected mute_notifications=true")
	}
}

func TestIsValidReasoningEffortOverride(t *testing.T) {
	t.Parallel()
	valid := []string{"none", "minimal", "low", "medium", "high", "xhigh", "max", "custom_1-2"}
	for _, value := range valid {
		if !isValidReasoningEffortOverride(value) {
			t.Fatalf("isValidReasoningEffortOverride(%q) = false, want true", value)
		}
	}
	invalid := []string{"", " low", "low ", "-low", "_low", "bad effort", "too_long_effort_token_123"}
	for _, value := range invalid {
		if isValidReasoningEffortOverride(value) {
			t.Fatalf("isValidReasoningEffortOverride(%q) = true, want false", value)
		}
	}
}

func TestNormalizeSideChatEphemeralFilter(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw     string
		want    string
		wantErr bool
	}{
		{raw: "", want: "exclude"},
		{raw: "exclude", want: "exclude"},
		{raw: "only", want: "only"},
		{raw: "include", want: "include"},
		{raw: "all", wantErr: true},
	}
	for _, tc := range cases {
		got, err := normalizeSideChatEphemeralFilter(tc.raw)
		if tc.wantErr {
			if !errors.Is(err, ErrSideChatInvalidInput) {
				t.Fatalf("normalizeSideChatEphemeralFilter(%q) err = %v, want ErrSideChatInvalidInput", tc.raw, err)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Fatalf("normalizeSideChatEphemeralFilter(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}
}

func TestSideChatSummaryModelIncludesQuickAskMetadata(t *testing.T) {
	t.Parallel()
	model := sideChatSummaryModel(sideChatSummaryRow{
		ID:                      "room_sc_quick",
		TenantID:                "tenant_1",
		SideChatOfRoomID:        "room_am",
		Title:                   "Quick check",
		QuickAskEphemeral:       true,
		ReasoningEffortOverride: "low",
	})
	if model.Ephemeral == nil || !*model.Ephemeral {
		t.Fatalf("expected Ephemeral=true, got %v", model.Ephemeral)
	}
	if model.ReasoningEffortOverride == nil || *model.ReasoningEffortOverride != "low" {
		t.Fatalf("expected ReasoningEffortOverride=low, got %v", model.ReasoningEffortOverride)
	}

	regular := sideChatSummaryModel(sideChatSummaryRow{
		ID:               "room_sc_regular",
		TenantID:         "tenant_1",
		SideChatOfRoomID: "room_am",
		Title:            "Normal side chat",
	})
	if regular.Ephemeral != nil {
		t.Fatalf("expected nil Ephemeral for regular side chat, got %v", *regular.Ephemeral)
	}
	if regular.ReasoningEffortOverride != nil {
		t.Fatalf("expected nil ReasoningEffortOverride for regular side chat, got %v", *regular.ReasoningEffortOverride)
	}
}

func TestCreateSideChatWithOperationIDRejectsOverlongOperationID(t *testing.T) {
	t.Parallel()
	svc := &Service{}
	_, err := svc.CreateSideChatWithOperationID(t.Context(), "acct_1", "room_1", httpapi.SideChatCreateRequest{}, strings.Repeat("a", 129))
	if !errors.Is(err, ErrSideChatInvalidInput) {
		t.Fatalf("overlong operation_id err = %v, want ErrSideChatInvalidInput", err)
	}
}
