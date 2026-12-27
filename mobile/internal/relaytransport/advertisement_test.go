package relaytransport

import (
	"slices"
	"testing"
)

func TestRetiredRelayAdvertisements(t *testing.T) {
	t.Parallel()
	const legacy = "ws://120.26.232.218:7787"
	const own = "wss://companion.example"
	for _, tc := range []struct {
		name string
		w    WelcomePayload
		want []string
	}{
		{"missing", WelcomePayload{}, nil},
		{"empty", WelcomePayload{Relays: []RelayEndpoint{}, Relay: own}, []string{}},
		{"legacy", WelcomePayload{Relay: legacy}, []string{}},
		{"companion downgrade", WelcomePayload{Relays: []RelayEndpoint{{ID: "relay_companion", URL: "ws://companion.example"}}}, []string{}},
		{"legacy custom", WelcomePayload{Relay: own}, []string{own}},
		{"old mirror", WelcomePayload{Relay: legacy, Relays: []RelayEndpoint{{ID: "relay_official_mainland", URL: legacy}, {ID: "relay_official_global", URL: "wss://relay.heylinger.com"}, {ID: "relay_companion", URL: own}}}, []string{own}},
		{"tagged custom", WelcomePayload{Relays: []RelayEndpoint{{ID: "relay_custom", URL: legacy}}}, []string{legacy}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.w.RelayURLs()
			if !slices.Equal(got, tc.want) || (got == nil) != (tc.want == nil) {
				t.Fatalf("routes %#v want %#v", got, tc.want)
			}
		})
	}
}
