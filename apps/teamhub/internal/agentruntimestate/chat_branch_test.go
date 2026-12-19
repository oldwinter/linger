package agentruntimestate

import (
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestChatBranchText(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, segments, want string
		card                 bool
	}{
		{"plain", `[{"type":"text","content":"Option A"},{"type":"file","content":"handle"},{"type":"skill","content":"run"},{"type":"html_fragment","content":"markup"},{"type":"reference","content":"mention"}]`, "Option A", false},
		{"card", `[{"type":"text","content":"approval"}]`, "", true},
		{"credential", `[{"type":"text","content":"ghp_"},{"type":"text","content":"synthetic12345"}]`, "", false},
		{"assignment", `[{"type":"text","content":"API_KEY=synthetic"}]`, "", false},
		{"malformed", `[invalid]`, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := ChatBranchText(store.ReadChatBranchRow{Segments: []byte(tc.segments), IsCard: tc.card}); got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}
