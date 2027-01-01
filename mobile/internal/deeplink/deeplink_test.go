package deeplink_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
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
			name: "rooms_home",
			raw:  "lingerx://rooms",
			want: deeplink.Link{
				Kind:   deeplink.KindRooms,
				RawURI: "lingerx://rooms",
			},
		},
		{
			name: "rooms_home_with_host",
			raw:  "linger://rooms?host_id=host_mac_1",
			want: deeplink.Link{
				Kind:   deeplink.KindRooms,
				RawURI: "linger://rooms?host_id=host_mac_1",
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
		{
			name: "room_with_desktop_pinned_card_message",
			raw:  "lingerx://room/room_1?message=msg_1",
			want: deeplink.Link{
				Kind:      deeplink.KindRoom,
				RawURI:    "lingerx://room/room_1?message=msg_1",
				RoomID:    "room_1",
				MessageID: "msg_1",
			},
		},
		{
			name: "room_with_host_and_message",
			raw:  "lingerx://room/room_abc-123?host_id=host_mac_1&message=msg_99",
			want: deeplink.Link{
				Kind:      deeplink.KindRoom,
				RawURI:    "lingerx://room/room_abc-123?host_id=host_mac_1&message=msg_99",
				RoomID:    "room_abc-123",
				HostID:    "host_mac_1",
				MessageID: "msg_99",
			},
		},
		{
			name: "helpers_home",
			raw:  "lingerx://helpers?host_id=host_mac_1",
			want: deeplink.Link{
				Kind:   deeplink.KindHelpers,
				RawURI: "lingerx://helpers?host_id=host_mac_1",
				HostID: "host_mac_1",
			},
		},
		{
			name: "helper_detail",
			raw:  "lingerx://helper/hlp_123?host_id=host_mac_1",
			want: deeplink.Link{
				Kind:     deeplink.KindHelper,
				RawURI:   "lingerx://helper/hlp_123?host_id=host_mac_1",
				HelperID: "hlp_123",
				HostID:   "host_mac_1",
			},
		},
		{
			name: "room_with_matching_event_and_message",
			raw:  "lingerx://room/room_1?event_id=msg_7&message=msg_7",
			want: deeplink.Link{
				Kind:      deeplink.KindRoom,
				RawURI:    "lingerx://room/room_1?event_id=msg_7&message=msg_7",
				RoomID:    "room_1",
				EventID:   "msg_7",
				MessageID: "msg_7",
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
		{"rooms_unexpected_segment", "lingerx://rooms/room_1"},
		{"rooms_unknown_param", "lingerx://rooms?room_id=room_1"},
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

	// Plural "approvals" alias parity (#1323).
	for _, raw := range []string{
		"lingerx://approvals",
		"linger://approvals",
		"lingerx://approvals/dec_77?room_id=room_1&host_id=host_1&event_id=evt_2",
	} {
		parsed, pErr := deeplink.Parse(raw)
		if pErr != nil {
			t.Fatalf("Parse(%q) failed: %v", raw, pErr)
		}
		if parsed.Kind != deeplink.KindApproval {
			t.Fatalf("Parse(%q).Kind = %q, want %q", raw, parsed.Kind, deeplink.KindApproval)
		}
	}
	if !deeplink.IsValidID("room_123-abc") || deeplink.IsValidID("../escape") || deeplink.IsValidID("room/bad") || deeplink.IsValidID("") {
		t.Fatal("IsValidID failed boundary check")
	}

	roomsURI := deeplink.BuildRoomsURI("host_1")
	gotRooms, err := deeplink.Parse(roomsURI)
	if err != nil {
		t.Fatalf("Parse(BuildRoomsURI): %v", err)
	}
	if gotRooms.Kind != deeplink.KindRooms || gotRooms.HostID != "host_1" {
		t.Fatalf("unexpected rooms round-trip: %+v", gotRooms)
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

	roomMsgURI := deeplink.BuildRoomMessageURI("room_ops", "msg_42", "host_1")
	gotRoomMsg, err := deeplink.Parse(roomMsgURI)
	if err != nil {
		t.Fatalf("Parse(BuildRoomMessageURI): %v", err)
	}
	if gotRoomMsg.Kind != deeplink.KindRoom || gotRoomMsg.RoomID != "room_ops" || gotRoomMsg.MessageID != "msg_42" || gotRoomMsg.HostID != "host_1" {
		t.Fatalf("unexpected room message round-trip: %+v", gotRoomMsg)
	}
	if bad := deeplink.BuildRoomMessageURI("room_ops", "bad$msg", "host_1"); bad != "" {
		t.Fatalf("expected invalid message ID to return empty URI, got %q", bad)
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
	if gotBrief.Kind != deeplink.KindBriefing || gotBrief.HostID != "host_1" || gotBrief.BriefingID != "" {
		t.Fatalf("unexpected briefing round-trip: %+v", gotBrief)
	}

	briefSessURI := deeplink.BuildBriefingSessionURI("brf_2026_am", "host_1")
	gotBriefSess, err := deeplink.Parse(briefSessURI)
	if err != nil {
		t.Fatalf("Parse(BuildBriefingSessionURI): %v", err)
	}
	if gotBriefSess.Kind != deeplink.KindBriefing || gotBriefSess.BriefingID != "brf_2026_am" || gotBriefSess.HostID != "host_1" {
		t.Fatalf("unexpected briefing session round-trip: %+v", gotBriefSess)
	}

	// BuildTalkURI with a long multi-byte UTF-8 utterance must stay within MaxURILength and round-trip cleanly.
	longUTF8 := strings.Repeat("\u68c0\u67e5\u53d1\u5e03\u6d41\u6c34\u7ebf\u72b6\u6001", 250)
	longTalkURI := deeplink.BuildTalkURI("host_1", longUTF8, "action_button")
	if len(longTalkURI) > deeplink.MaxURILength {
		t.Fatalf("BuildTalkURI exceeded MaxURILength: %d > %d", len(longTalkURI), deeplink.MaxURILength)
	}
	gotLongTalk, err := deeplink.Parse(longTalkURI)
	if err != nil {
		t.Fatalf("Parse(BuildTalkURI long CJK): %v", err)
	}
	if gotLongTalk.Kind != deeplink.KindTalk || gotLongTalk.HostID != "host_1" || gotLongTalk.Utterance == "" {
		t.Fatalf("unexpected long CJK talk round-trip: %+v", gotLongTalk)
	}
}

func TestParseBriefingIDVariants(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  string
		want deeplink.Link
	}{
		{
			name: "briefing_path_id",
			raw:  "lingerx://briefing/brf_42?host_id=host_mac_1",
			want: deeplink.Link{
				Kind:       deeplink.KindBriefing,
				RawURI:     "lingerx://briefing/brf_42?host_id=host_mac_1",
				HostID:     "host_mac_1",
				BriefingID: "brf_42",
			},
		},
		{
			name: "briefing_query_id",
			raw:  "lingerx://briefing?briefing_id=brf_99&host_id=host_mac_1",
			want: deeplink.Link{
				Kind:       deeplink.KindBriefing,
				RawURI:     "lingerx://briefing?briefing_id=brf_99&host_id=host_mac_1",
				HostID:     "host_mac_1",
				BriefingID: "brf_99",
			},
		},
		{
			name: "briefing_matching_path_and_query_id",
			raw:  "lingerx://briefing/brf_7?briefing_id=brf_7",
			want: deeplink.Link{
				Kind:       deeplink.KindBriefing,
				RawURI:     "lingerx://briefing/brf_7?briefing_id=brf_7",
				BriefingID: "brf_7",
			},
		},
		{
			name: "talk_empty_utterance_allowed",
			raw:  "lingerx://talk?source=action_button&utterance=",
			want: deeplink.Link{
				Kind:      deeplink.KindTalk,
				RawURI:    "lingerx://talk?source=action_button&utterance=",
				Source:    "action_button",
				Utterance: "",
			},
		},
	}
	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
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

func TestParseFailClosedEdgeCasesAndErrorReasons(t *testing.T) {
	t.Parallel()

	manyParams := make([]string, 0, deeplink.MaxQueryParams+1)
	for i := range deeplink.MaxQueryParams + 1 {
		manyParams = append(manyParams, fmt.Sprintf("k%d=v%d", i, i))
	}

	cases := []struct {
		name       string
		raw        string
		wantReason deeplink.Reason
		wantKey    string
	}{
		{"fragment_disallowed", "lingerx://approval/dec_1#frag", deeplink.ReasonMalformed, "handoff.deeplink.invalid"},
		{"opaque_uri", "lingerx:approval/dec_1", deeplink.ReasonMalformed, "handoff.deeplink.invalid"},
		{"double_slash_path", "lingerx://room//room_1", deeplink.ReasonMalformed, "handoff.deeplink.invalid"},
		{"malformed_percent_query", "lingerx://pair?code=%ZZ", deeplink.ReasonMalformed, "handoff.deeplink.invalid"},
		{"semicolon_query_separator", "lingerx://approval/dec_1?room_id=r1;host_id=h1", deeplink.ReasonMalformed, "handoff.deeplink.invalid"},
		{"too_many_query_params", "lingerx://pair?" + strings.Join(manyParams, "&"), deeplink.ReasonOversized, "handoff.deeplink.invalid"},
		{"oversized_query_key", "lingerx://pair?" + strings.Repeat("k", deeplink.MaxQueryKeyLength+1) + "=1", deeplink.ReasonOversized, "handoff.deeplink.invalid"},
		{"oversized_query_value", "lingerx://talk?utterance=" + strings.Repeat("a", deeplink.MaxQueryValueLength+1), deeplink.ReasonOversized, "handoff.deeplink.invalid"},
		{"encoded_nul_in_pair", "lingerx://pair?code=ABC%00DEF", deeplink.ReasonUnsafeChars, "handoff.deeplink.invalid"},
		{"encoded_crlf_in_pair", "lingerx://pair?code=ABC%0D%0ADEF", deeplink.ReasonUnsafeChars, "handoff.deeplink.invalid"},
		{"encoded_bidi_in_talk", "lingerx://talk?utterance=safe%E2%80%AEevil", deeplink.ReasonUnsafeChars, "handoff.deeplink.invalid"},
		{"encoded_c1_control", "lingerx://talk?utterance=safe%C2%85evil", deeplink.ReasonUnsafeChars, "handoff.deeplink.invalid"},
		{"encoded_invalid_utf8", "lingerx://talk?utterance=%FF%FE", deeplink.ReasonUnsafeChars, "handoff.deeplink.invalid"},
		{"bom_in_utterance", "lingerx://talk?utterance=\uFEFFhello", deeplink.ReasonUnsafeChars, "handoff.deeplink.invalid"},
		{"encoded_control_in_key", "lingerx://pair?bad%00key=1", deeplink.ReasonUnsafeChars, "handoff.deeplink.invalid"},
		{"pair_missing_params", "lingerx://pair", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"room_trailing_slash_missing_id", "lingerx://room/", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"empty_host_id", "lingerx://approval/dec_1?host_id=", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"empty_room_id", "lingerx://approval/dec_1?room_id=%20", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"empty_decision_id_query", "lingerx://approval?decision_id=", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"empty_briefing_id_query", "lingerx://briefing?briefing_id=", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"bad_briefing_id_path", "lingerx://briefing/bad$briefing", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"bad_host_id_too_long", "lingerx://briefing?host_id=" + strings.Repeat("h", 130), deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"empty_source", "lingerx://talk?source=", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"duplicate_host_id", "lingerx://approval/dec_1?host_id=h1&host_id=h2", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"duplicate_case_variant_key", "lingerx://approval/dec_1?host_id=h1&HOST_ID=h1", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"duplicate_decision_id_query", "lingerx://approval?decision_id=d1&decision_id=d2", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"conflicting_briefing_ids", "lingerx://briefing/brf_1?briefing_id=brf_2", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"duplicate_pair_param", "lingerx://pair?code=A&code=B", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"duplicate_utterance", "lingerx://talk?utterance=hi&utterance=bye", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"unknown_route", "lingerx://autopilot/run", deeplink.ReasonUnknownRoute, "handoff.deeplink.unknown_action"},
		{"unknown_action_param_approval", "lingerx://approval/dec_1?action=auto_approve", deeplink.ReasonUnknownRoute, "handoff.deeplink.unknown_action"},
		{"unknown_action_param_briefing", "lingerx://briefing?action=delete", deeplink.ReasonUnknownRoute, "handoff.deeplink.unknown_action"},
		{"unknown_param_talk", "lingerx://talk?auto_send=true", deeplink.ReasonUnknownParam, "handoff.deeplink.invalid_target"},
		{"unknown_param_room", "lingerx://room/room_1?extra=1", deeplink.ReasonUnknownParam, "handoff.deeplink.invalid_target"},
		{"unknown_param_room_with_message", "lingerx://room/room_1?message=msg_1&extra=1", deeplink.ReasonUnknownParam, "handoff.deeplink.invalid_target"},
		{"unknown_action_param_room", "lingerx://room/room_1?message=msg_1&action=delete", deeplink.ReasonUnknownRoute, "handoff.deeplink.unknown_action"},
		{"empty_room_message", "lingerx://room/room_1?message=", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"invalid_room_message_chars", "lingerx://room/room_1?message=bad$msg", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"invalid_room_message_space", "lingerx://room/room_1?message=bad%20id", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"duplicate_room_message", "lingerx://room/room_1?message=msg_1&message=msg_2", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"duplicate_room_message_case", "lingerx://room/room_1?message=msg_1&MESSAGE=msg_1", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"conflicting_room_event_and_message", "lingerx://room/room_1?event_id=evt_1&message=msg_2", deeplink.ReasonDuplicateParam, "handoff.deeplink.invalid_target"},
		{"room_extra_segments_with_message", "lingerx://room/room_1/extra?message=msg_1", deeplink.ReasonInvalidID, "handoff.deeplink.invalid_target"},
		{"room_message_with_fragment", "lingerx://room/room_1?message=msg_1#frag", deeplink.ReasonMalformed, "handoff.deeplink.invalid"},
		{"briefing_extra_segments", "lingerx://briefing/brf_1/extra", deeplink.ReasonMalformed, "handoff.deeplink.invalid"},
	}

	for _, tc := range cases {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := deeplink.Parse(tc.raw)
			if err == nil {
				t.Fatalf("Parse(%q) succeeded with %+v, expected fail-closed error", tc.raw, got)
			}
			if !errors.Is(err, deeplink.ErrInvalidURI) {
				t.Fatalf("Parse(%q) error %v does not wrap ErrInvalidURI", tc.raw, err)
			}
			if reason := deeplink.ErrorReason(err); reason != tc.wantReason {
				t.Fatalf("Parse(%q) reason = %q, want %q (err=%v)", tc.raw, reason, tc.wantReason, err)
			}
			if key := deeplink.ErrorI18nKey(err); key != tc.wantKey {
				t.Fatalf("Parse(%q) i18n key = %q, want %q", tc.raw, key, tc.wantKey)
			}
		})
	}
}

func TestParsePairDataQueryValueBudget(t *testing.T) {
	t.Parallel()

	// Verify exact 2,121-byte 4-relay corpus URI (d=2,104 bytes) is accepted.
	rawCorpus, err := os.ReadFile(filepath.Join("..", "..", "testdata", "pair_uri_parity_corpus.json"))
	if err != nil {
		t.Fatalf("read parity corpus: %v", err)
	}
	var corpus struct {
		Cases []struct {
			ID  string `json:"id"`
			URI string `json:"uri"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(rawCorpus, &corpus); err != nil {
		t.Fatalf("unmarshal parity corpus: %v", err)
	}
	corpusByID := make(map[string]string, len(corpus.Cases))
	for _, c := range corpus.Cases {
		corpusByID[c.ID] = c.URI
	}
	fourRelayURI := corpusByID["relay_accept_four_relays_pinned_d_gt_2048_le_4096"]
	if fourRelayURI == "" {
		t.Fatal("missing relay_accept_four_relays_pinned_d_gt_2048_le_4096 in parity corpus")
	}
	if len(fourRelayURI) != 2121 || len(strings.TrimPrefix(fourRelayURI, "lingerx://pair?d=")) != 2104 {
		t.Fatalf("unexpected corpus 4-relay URI length=%d d=%d", len(fourRelayURI), len(strings.TrimPrefix(fourRelayURI, "lingerx://pair?d=")))
	}
	corpusRow144 := corpusByID["relay_reject_pretrim_space_padded_gt_4096_bytes"]
	if corpusRow144 == "" || len(corpusRow144) <= deeplink.MaxURILength {
		t.Fatalf("unexpected corpus row 144 URI length=%d", len(corpusRow144))
	}
	corpusRow150 := corpusByID["relay_reject_pretrim_crlf_suffix"]
	if corpusRow150 == "" {
		t.Fatal("missing relay_reject_pretrim_crlf_suffix in parity corpus")
	}
	corpusRow240 := corpusByID["companion_reject_pretrim_crlf_suffix"]
	if corpusRow240 == "" {
		t.Fatal("missing companion_reject_pretrim_crlf_suffix in parity corpus")
	}

	padTo4096 := deeplink.MaxURILength - len(fourRelayURI)
	padded4096FourRelayURI := strings.Repeat(" ", padTo4096/2) + fourRelayURI + strings.Repeat(" ", padTo4096-padTo4096/2)
	if len(padded4096FourRelayURI) != deeplink.MaxURILength {
		t.Fatalf("padded4096FourRelayURI len = %d, want %d", len(padded4096FourRelayURI), deeplink.MaxURILength)
	}
	padded4097FourRelayURI := " " + padded4096FourRelayURI
	if len(padded4097FourRelayURI) != deeplink.MaxURILength+1 {
		t.Fatalf("padded4097FourRelayURI len = %d, want %d", len(padded4097FourRelayURI), deeplink.MaxURILength+1)
	}

	accepted := []struct {
		name    string
		raw     string
		wantRaw string
	}{
		{
			name:    "pair_d_2104_synthetic",
			raw:     "lingerx://pair?d=" + strings.Repeat("a", 2104),
			wantRaw: "lingerx://pair?d=" + strings.Repeat("a", 2104),
		},
		{
			name:    "pair_d_2104_corpus_four_relays",
			raw:     fourRelayURI,
			wantRaw: fourRelayURI,
		},
		{
			name:    "pair_d_4079_exact_max_uri_len",
			raw:     "lingerx://pair?d=" + strings.Repeat("b", deeplink.MaxURILength-len("lingerx://pair?d=")),
			wantRaw: "lingerx://pair?d=" + strings.Repeat("b", deeplink.MaxURILength-len("lingerx://pair?d=")),
		},
		{
			name:    "pair_padded_4096_four_relays_accepted",
			raw:     padded4096FourRelayURI,
			wantRaw: fourRelayURI,
		},
	}
	for _, tc := range accepted {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, parseErr := deeplink.Parse(tc.raw)
			if parseErr != nil {
				t.Fatalf("Parse(%s, len=%d) unexpected error: %v", tc.name, len(tc.raw), parseErr)
			}
			if got.Kind != deeplink.KindPair || got.RawURI != tc.wantRaw {
				t.Fatalf("Parse(%s) = %+v, want KindPair and RawURI %q", tc.name, got, tc.wantRaw)
			}
		})
	}

	rejected := []struct {
		name       string
		raw        string
		wantReason deeplink.Reason
	}{
		{
			name:       "pair_d_4080_exceeds_max_uri_len",
			raw:        "lingerx://pair?d=" + strings.Repeat("a", 4080),
			wantReason: deeplink.ReasonOversized,
		},
		{
			name:       "pair_padded_4097_four_relays_rejected",
			raw:        padded4097FourRelayURI,
			wantReason: deeplink.ReasonOversized,
		},
		{
			name:       "pair_corpus_row_144_pretrim_space_padded_gt_4096_rejected",
			raw:        corpusRow144,
			wantReason: deeplink.ReasonOversized,
		},
		{
			name:       "pair_corpus_row_150_pretrim_crlf_suffix_rejected",
			raw:        corpusRow150,
			wantReason: deeplink.ReasonUnsafeChars,
		},
		{
			name:       "pair_corpus_row_240_pretrim_crlf_suffix_rejected",
			raw:        corpusRow240,
			wantReason: deeplink.ReasonUnsafeChars,
		},
		{
			name:       "pair_uppercase_D_over_2048_rejected",
			raw:        "lingerx://pair?D=" + strings.Repeat("a", deeplink.MaxQueryValueLength+1),
			wantReason: deeplink.ReasonOversized,
		},
		{
			name:       "pair_non_d_param_over_2048_rejected",
			raw:        "lingerx://pair?code=123456&name=" + strings.Repeat("a", deeplink.MaxQueryValueLength+1),
			wantReason: deeplink.ReasonOversized,
		},
		{
			name:       "non_pair_route_utterance_over_2048_rejected",
			raw:        "lingerx://talk?utterance=" + strings.Repeat("a", deeplink.MaxQueryValueLength+1),
			wantReason: deeplink.ReasonOversized,
		},
		{
			name:       "non_pair_route_d_param_over_2048_rejected",
			raw:        "lingerx://talk?d=" + strings.Repeat("a", deeplink.MaxQueryValueLength+1),
			wantReason: deeplink.ReasonOversized,
		},
	}
	for _, tc := range rejected {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, parseErr := deeplink.Parse(tc.raw)
			if parseErr == nil {
				t.Fatalf("Parse(%s, len=%d) succeeded with %+v, want error", tc.name, len(tc.raw), got)
			}
			if reason := deeplink.ErrorReason(parseErr); reason != tc.wantReason {
				t.Fatalf("Parse(%s) reason = %q, want %q (err=%v)", tc.name, reason, tc.wantReason, parseErr)
			}
		})
	}
}
