package collaboration

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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
}
