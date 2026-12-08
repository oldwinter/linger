package deeplink

import "testing"

func TestWidgetDeepLinkParseAndBuild(t *testing.T) {
	cases := []struct {
		name     string
		uri      string
		wantID   string
		wantRoom string
		wantHost string
		wantErr  bool
	}{
		{name: "wall root", uri: "lingerx://widget", wantID: ""},
		{name: "path id with room and host", uri: "lingerx://widget/pw_release?room_id=room_eng&host_id=host_1", wantID: "pw_release", wantRoom: "room_eng", wantHost: "host_1"},
		{name: "legacy scheme", uri: "linger://widget/pw_savings", wantID: "pw_savings"},
		{name: "query widget_id", uri: "lingerx://widget?widget_id=pw_queue&room_id=room_ops", wantID: "pw_queue", wantRoom: "room_ops"},
		{name: "matching path and query id", uri: "lingerx://widget/pw_1?widget_id=pw_1", wantID: "pw_1"},
		{name: "conflicting path and query id", uri: "lingerx://widget/pw_1?widget_id=pw_2", wantErr: true},
		{name: "unknown query param rejected", uri: "lingerx://widget/pw_1?foo=bar", wantErr: true},
		{name: "traversal rejected", uri: "lingerx://widget/../etc", wantErr: true},
		{name: "nested path rejected", uri: "lingerx://widget/pw_1/extra", wantErr: true},
		{name: "invalid id chars rejected", uri: "lingerx://widget/pw$bad", wantErr: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			link, err := Parse(tc.uri)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("Parse(%q) succeeded with %+v, want error", tc.uri, link)
				}
				return
			}
			if err != nil {
				t.Fatalf("Parse(%q): %v", tc.uri, err)
			}
			if link.Kind != KindWidget || link.WidgetID != tc.wantID || link.RoomID != tc.wantRoom || link.HostID != tc.wantHost {
				t.Fatalf("Parse(%q) = %+v, want id=%q room=%q host=%q", tc.uri, link, tc.wantID, tc.wantRoom, tc.wantHost)
			}
		})
	}

	built := BuildWidgetURI("pw_release", "room_eng", "host_studio")
	if built == "" {
		t.Fatal("BuildWidgetURI returned empty string")
	}
	roundTrip, err := Parse(built)
	if err != nil {
		t.Fatalf("round-trip Parse(%q): %v", built, err)
	}
	if roundTrip.Kind != KindWidget || roundTrip.WidgetID != "pw_release" || roundTrip.RoomID != "room_eng" || roundTrip.HostID != "host_studio" {
		t.Fatalf("unexpected round-trip link: %+v", roundTrip)
	}
	if bad := BuildWidgetURI("../evil", "", ""); bad != "" {
		t.Fatalf("BuildWidgetURI accepted traversal id: %q", bad)
	}
}
