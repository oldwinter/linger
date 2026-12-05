package deeplink_test

import (
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/deeplink"
)

func TestParseSupportedDeepLinks(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  string
		want deeplink.Link
	}{
		{
			name: "pair_lingerx",
			raw:  "lingerx://pair?code=ABC123&host=192.168.1.10",
			want: deeplink.Link{
				Kind:   deeplink.KindPair,
				RawURI: "lingerx://pair?code=ABC123&host=192.168.1.10",
			},
		},
		{
			name: "pair_legacy_linger",
			raw:  "linger://pair?code=XYZ789",
			want: deeplink.Link{
				Kind:   deeplink.KindPair,
				RawURI: "linger://pair?code=XYZ789",
			},
		},
		{
			name: "approval_with_path_and_query",
			raw:  "lingerx://approval/dec_42?room_id=room_general&host_id=host_mac_1&event_id=evt_9",
			want: deeplink.Link{
				Kind:       deeplink.KindApproval,
				RawURI:     "lingerx://approval/dec_42?room_id=room_general&host_id=host_mac_1&event_id=evt_9",
				DecisionID: "dec_42",
				RoomID:     "room_general",
				HostID:     "host_mac_1",
				EventID:    "evt_9",
			},
		},
		{
			name: "approval_list_root",
			raw:  "linger://approval?room_id=room_alpha",
			want: deeplink.Link{
				Kind:   deeplink.KindApproval,
				RawURI: "linger://approval?room_id=room_alpha",
				RoomID: "room_alpha",
			},
		},
		{
			name: "approval_query_decision_id",
			raw:  "lingerx://approval?decision_id=dec_99&room_id=room_general",
			want: deeplink.Link{
				Kind:       deeplink.KindApproval,
				RawURI:     "lingerx://approval?decision_id=dec_99&room_id=room_general",
				DecisionID: "dec_99",
				RoomID:     "room_general",
			},
		},
		{
			name: "talk_with_utterance_and_source",
			raw:  "lingerx://talk?host_id=host_mac_1&source=action_button&utterance=Check+CI+status",
			want: deeplink.Link{
				Kind:      deeplink.KindTalk,
				RawURI:    "lingerx://talk?host_id=host_mac_1&source=action_button&utterance=Check+CI+status",
				HostID:    "host_mac_1",
				Source:    "action_button",
				Utterance: "Check CI status",
			},
		},
		{
			name: "briefing",
			raw:  "LINGERX://Briefing?host_id=host_mac_1",
			want: deeplink.Link{
				Kind:   deeplink.KindBriefing,
				RawURI: "LINGERX://Briefing?host_id=host_mac_1",
				HostID: "host_mac_1",
			},
		},
		{
			name: "room_with_event",
			raw:  "lingerx://room/room_prod?host_id=host_mac_1&event_id=evt_100",
			want: deeplink.Link{
				Kind:    deeplink.KindRoom,
				RawURI:  "lingerx://room/room_prod?host_id=host_mac_1&event_id=evt_100",
				RoomID:  "room_prod",
				HostID:  "host_mac_1",
				EventID: "evt_100",
			},
		},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if !deeplink.IsSupportedScheme(tc.raw) {
				t.Fatalf("IsSupportedScheme(%q) = false, want true", tc.raw)
			}
			got, err := deeplink.Parse(tc.raw)
			if err != nil {
				t.Fatalf("Parse(%q) unexpected error: %v", tc.raw, err)
			}
			if got != tc.want {
				t.Fatalf("Parse(%q) = %+v, want %+v", tc.raw, got, tc.want)
			}
		})
	}
}

func TestParseRejectsUnsafeAndMalformedURIs(t *testing.T) {
	t.Parallel()

	invalid := []struct {
		name string
		raw  string
	}{
		{"empty", ""},
		{"https_scheme", "https://example.com/approval/dec_1"},
		{"unknown_route", "lingerx://settings/secrets"},
		{"userinfo", "lingerx://user:pass@approval/dec_1"},
		{"port", "lingerx://approval:8080/dec_1"},
		{"traversal_dotdot", "lingerx://approval/../secrets"},
		{"encoded_traversal", "lingerx://room/%2e%2e"},
		{"backslash", `lingerx://room/room_1\evil`},
		{"extra_segments", "lingerx://approval/dec_1/extra"},
		{"mismatched_decision_ids", "lingerx://approval/dec_1?decision_id=dec_2"},
		{"room_missing_id", "lingerx://room"},
		{"bad_id_chars", "lingerx://room/room$bad"},
		{"control_char", "lingerx://talk?utterance=hello\nworld"},
		{"bidi_override", "lingerx://talk?utterance=safe\u202eevil"},
		{"bad_source", "lingerx://talk?source=bad!source"},
		{"oversized_uri", "lingerx://talk?utterance=" + strings.Repeat("a", deeplink.MaxURILength+10)},
	}

	for _, tc := range invalid {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got, err := deeplink.Parse(tc.raw); err == nil {
				t.Fatalf("Parse(%q) succeeded with %+v, expected error", tc.raw, got)
			}
		})
	}
}

func TestBuildersRoundTrip(t *testing.T) {
	t.Parallel()

	appURI := deeplink.BuildApprovalURI("dec_77", "room_1", "host_1", "evt_2")
	gotApp, err := deeplink.Parse(appURI)
	if err != nil {
		t.Fatalf("Parse(BuildApprovalURI): %v", err)
	}
	if gotApp.Kind != deeplink.KindApproval || gotApp.DecisionID != "dec_77" || gotApp.RoomID != "room_1" || gotApp.HostID != "host_1" || gotApp.EventID != "evt_2" {
		t.Fatalf("unexpected approval round-trip: %+v", gotApp)
	}

	roomURI := deeplink.BuildRoomURI("room_ops", "host_1", "evt_3")
	gotRoom, err := deeplink.Parse(roomURI)
	if err != nil {
		t.Fatalf("Parse(BuildRoomURI): %v", err)
	}
	if gotRoom.Kind != deeplink.KindRoom || gotRoom.RoomID != "room_ops" || gotRoom.HostID != "host_1" || gotRoom.EventID != "evt_3" {
		t.Fatalf("unexpected room round-trip: %+v", gotRoom)
	}
	if bad := deeplink.BuildRoomURI("../bad", "host_1", ""); bad != "" {
		t.Fatalf("expected invalid room ID to return empty URI, got %q", bad)
	}

	talkURI := deeplink.BuildTalkURI("host_1", "How is the build?", "action_button")
	gotTalk, err := deeplink.Parse(talkURI)
	if err != nil {
		t.Fatalf("Parse(BuildTalkURI): %v", err)
	}
	if gotTalk.Kind != deeplink.KindTalk || gotTalk.HostID != "host_1" || gotTalk.Utterance != "How is the build?" || gotTalk.Source != "action_button" {
		t.Fatalf("unexpected talk round-trip: %+v", gotTalk)
	}

	briefURI := deeplink.BuildBriefingURI("host_1")
	gotBrief, err := deeplink.Parse(briefURI)
	if err != nil {
		t.Fatalf("Parse(BuildBriefingURI): %v", err)
	}
	if gotBrief.Kind != deeplink.KindBriefing || gotBrief.HostID != "host_1" {
		t.Fatalf("unexpected briefing round-trip: %+v", gotBrief)
	}
}
