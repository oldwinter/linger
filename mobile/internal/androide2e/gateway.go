package androide2e

import (
	"fmt"
	"net/url"
	"strconv"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

// Gateway hosts a local TLS 1.3 SPKI-pinned Companion + TeamHub test server
// reachable from an Android device/emulator via `adb reverse tcp:<port> tcp:<port>`.
type Gateway struct {
	server     *testutil.FakeServer
	port       int
	pairingURI string
}

// StartGateway starts a seeded TLS 1.3 FakeServer on 127.0.0.1 and formats a
// canonical lingerx://pair?... deep-link URI pointing to 127.0.0.1:<port>.
func StartGateway() (*Gateway, error) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		return nil, fmt.Errorf("start TLS 1.3 fake companion gateway: %w", err)
	}
	srv.HostName = GatewayHostName
	srv.SeedAllFixtures()

	u, err := url.Parse(srv.URL)
	if err != nil {
		srv.Close()
		return nil, fmt.Errorf("parse fake gateway URL %q: %w", srv.URL, err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil || port <= 0 {
		srv.Close()
		return nil, fmt.Errorf("invalid fake gateway port in %q", srv.URL)
	}

	pairURI, err := discovery.FormatPairingURI(discovery.PairingPayload{
		Version:        discovery.CompanionProtocolVersion,
		Host:           "127.0.0.1",
		Port:           port,
		TLS:            true,
		TLSFingerprint: srv.Fingerprint,
		Code:           srv.PairCode,
		Name:           GatewayHostName,
	})
	if err != nil {
		srv.Close()
		return nil, fmt.Errorf("format pairing URI: %w", err)
	}
	return &Gateway{
		server:     srv,
		port:       port,
		pairingURI: pairURI,
	}, nil
}

// Port returns the host loopback TCP port for `adb reverse`.
func (g *Gateway) Port() int { return g.port }

// URL returns the gateway's https://127.0.0.1:<port> URL.
func (g *Gateway) URL() string { return g.server.URL }

// Fingerprint returns the server's 43-char base64url SHA-256 SPKI pin.
func (g *Gateway) Fingerprint() string { return g.server.Fingerprint }

// ShortFingerprint returns the human-readable XXXX-XXXX-XXXX-XXXX code.
func (g *Gateway) ShortFingerprint() string { return g.server.ShortCode }

// PairingURI returns the canonical lingerx://pair?... deep-link URI.
func (g *Gateway) PairingURI() string { return g.pairingURI }

// RequestedEndpoints returns a copy of all "METHOD /path" requests observed so far.
func (g *Gateway) RequestedEndpoints() []string {
	// FakeServer appends under its own mutex; snapshot via helper method.
	return g.server.SnapshotRequestedEndpoints()
}

// HasPaired reports whether the Android app completed POST /companion/v1/pair.
func (g *Gateway) HasPaired() bool {
	return g.hasEndpoint("POST /companion/v1/pair")
}

// HasFetchedRooms reports whether the authenticated app fetched the rooms list.
func (g *Gateway) HasFetchedRooms() bool {
	for _, ep := range g.RequestedEndpoints() {
		if strings.HasPrefix(ep, "GET /v0/tenants/") && strings.HasSuffix(ep, "/rooms") {
			return true
		}
	}
	return false
}

// HasOpenedSSE reports whether the authenticated app subscribed to /v0/events.
func (g *Gateway) HasOpenedSSE() bool {
	return g.hasEndpoint("GET /v0/events")
}

// HasFetchedRoomMessages reports whether the app fetched GET /v0/rooms/<roomID>/messages.
func (g *Gateway) HasFetchedRoomMessages(roomID string) bool {
	if g == nil || g.server == nil {
		return false
	}
	roomID = strings.TrimSpace(roomID)
	if roomID == "" {
		return false
	}
	return g.hasEndpoint("GET /v0/rooms/" + roomID + "/messages")
}

// RoomMessages returns a thread-safe snapshot of messages stored in roomID on the gateway.
func (g *Gateway) RoomMessages(roomID string) []api.Message {
	if g == nil || g.server == nil {
		return nil
	}
	return g.server.SnapshotRoomMessages(strings.TrimSpace(roomID))
}

// HasPostedRoomMessage reports whether POST /v0/rooms/<roomID>/messages was
// received AND a stored message in roomID contains wantSubstr.
func (g *Gateway) HasPostedRoomMessage(roomID, wantSubstr string) bool {
	if g == nil || g.server == nil {
		return false
	}
	roomID = strings.TrimSpace(roomID)
	wantSubstr = strings.TrimSpace(wantSubstr)
	if roomID == "" || wantSubstr == "" {
		return false
	}
	if !g.hasEndpoint("POST /v0/rooms/" + roomID + "/messages") {
		return false
	}
	for _, msg := range g.server.SnapshotRoomMessages(roomID) {
		if strings.Contains(msg.RawMessage, wantSubstr) {
			return true
		}
		for _, seg := range msg.Segments {
			if strings.Contains(seg.Content, wantSubstr) {
				return true
			}
		}
	}
	return false
}

// HasSyncedSidebarOrg reports whether PUT /v0/tenants/<tenant>/sidebar-organization
// was received and (when wantSortMode is non-empty) stored wantSortMode.
func (g *Gateway) HasSyncedSidebarOrg(wantSortMode string) bool {
	if g == nil || g.server == nil {
		return false
	}
	foundPut := false
	for _, ep := range g.RequestedEndpoints() {
		if strings.HasPrefix(ep, "PUT /v0/tenants/") && strings.HasSuffix(ep, "/sidebar-organization") {
			foundPut = true
			break
		}
	}
	if !foundPut {
		return false
	}
	wantSortMode = strings.TrimSpace(wantSortMode)
	if wantSortMode == "" {
		return true
	}
	return g.server.SidebarOrganization("").Organization.SortMode == wantSortMode
}

func (g *Gateway) hasEndpoint(want string) bool {
	for _, ep := range g.RequestedEndpoints() {
		if ep == want {
			return true
		}
	}
	return false
}

// Close shuts down the test gateway and all open SSE streams.
func (g *Gateway) Close() {
	if g != nil && g.server != nil {
		g.server.Close()
	}
}
