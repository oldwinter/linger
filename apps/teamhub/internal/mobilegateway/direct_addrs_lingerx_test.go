// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

package mobilegateway

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"golang.org/x/crypto/curve25519"
)

type directAddrGoldenVectors struct {
	ClassificationCases []struct {
		Name       string `json:"name"`
		Interfaces []struct {
			Name       string `json:"name"`
			Address    string `json:"address"`
			PrefixBits int    `json:"prefix_bits"`
			Internal   bool   `json:"internal"`
		} `json:"interfaces"`
		Expected struct {
			LAN       []string `json:"lan"`
			Tailscale []string `json:"tailscale"`
			VPN       []string `json:"vpn"`
			Excluded  []string `json:"excluded"`
		} `json:"expected"`
	} `json:"classification_cases"`
	ManualHostCases []struct {
		Name                    string   `json:"name"`
		RawInput                string   `json:"raw_input"`
		AutoLAN                 []string `json:"auto_lan"`
		AutoTailscale           []string `json:"auto_tailscale"`
		AutoVPN                 []string `json:"auto_vpn"`
		ExpectedValid           bool     `json:"expected_valid"`
		ExpectedParsed          []string `json:"expected_parsed"`
		ExpectedMergedTailscale []string `json:"expected_merged_tailscale"`
		ExpectedMergedVPN       []string `json:"expected_merged_vpn"`
		InvalidInputs           []string `json:"invalid_inputs"`
		InvalidSingleHosts      []string `json:"invalid_single_hosts"`
	} `json:"manual_host_cases"`
}

func loadDirectAddrGoldenVectors(t *testing.T) directAddrGoldenVectors {
	t.Helper()
	vectorsFile := filepath.Join("..", "..", "..", "..", "contracts", "fixtures", "direct-addrs-virtual-lan-vectors.json")
	raw, err := os.ReadFile(vectorsFile)
	if err != nil {
		t.Fatalf("read shared golden vectors %s: %v", vectorsFile, err)
	}
	var parsed directAddrGoldenVectors
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("parse shared golden vectors: %v", err)
	}
	return parsed
}

func TestClassifyInterfaceEntriesGoldenVectors(t *testing.T) {
	t.Parallel()

	vectors := loadDirectAddrGoldenVectors(t)
	if len(vectors.ClassificationCases) == 0 {
		t.Fatal("expected non-empty classification_cases in golden vectors")
	}

	for _, tc := range vectors.ClassificationCases {
		t.Run(tc.Name, func(t *testing.T) {
			entries := make([]InterfaceAddrEntry, 0, len(tc.Interfaces))
			for _, iface := range tc.Interfaces {
				entries = append(entries, InterfaceAddrEntry{
					Name:       iface.Name,
					Address:    iface.Address,
					PrefixBits: iface.PrefixBits,
					Internal:   iface.Internal,
				})
			}
			got := ClassifyInterfaceEntries(entries)
			if !slices.Equal(got.LAN, tc.Expected.LAN) {
				t.Errorf("LAN = %v, want %v", got.LAN, tc.Expected.LAN)
			}
			if !slices.Equal(got.Tailscale, tc.Expected.Tailscale) {
				t.Errorf("Tailscale = %v, want %v", got.Tailscale, tc.Expected.Tailscale)
			}
			if !slices.Equal(got.VPN, tc.Expected.VPN) {
				t.Errorf("VPN = %v, want %v", got.VPN, tc.Expected.VPN)
			}
			if !slices.Equal(got.Excluded, tc.Expected.Excluded) {
				t.Errorf("Excluded = %v, want %v", got.Excluded, tc.Expected.Excluded)
			}
		})
	}
}

func TestManualVirtualNetHostsGoldenVectorsAndPersistence(t *testing.T) {
	t.Parallel()

	vectors := loadDirectAddrGoldenVectors(t)
	for _, tc := range vectors.ManualHostCases {
		t.Run(tc.Name, func(t *testing.T) {
			if tc.ExpectedValid {
				parsed, err := ParseManualVirtualNetHosts(tc.RawInput)
				if err != nil {
					t.Fatalf("ParseManualVirtualNetHosts(%q) unexpected error: %v", tc.RawInput, err)
				}
				if !slices.Equal(parsed, tc.ExpectedParsed) {
					t.Fatalf("parsed = %v, want %v", parsed, tc.ExpectedParsed)
				}
				merged := MergeManualVirtualNetHosts(DirectAddressBuckets{
					LAN:       tc.AutoLAN,
					Tailscale: tc.AutoTailscale,
					VPN:       tc.AutoVPN,
					Excluded:  []string{},
				}, parsed)
				if !slices.Equal(merged.Tailscale, tc.ExpectedMergedTailscale) {
					t.Errorf("merged Tailscale = %v, want %v", merged.Tailscale, tc.ExpectedMergedTailscale)
				}
				if !slices.Equal(merged.VPN, tc.ExpectedMergedVPN) {
					t.Errorf("merged VPN = %v, want %v", merged.VPN, tc.ExpectedMergedVPN)
				}
			}
			for _, bad := range tc.InvalidInputs {
				if parsed, err := ParseManualVirtualNetHosts(bad); err == nil {
					t.Errorf("ParseManualVirtualNetHosts(%q) succeeded with %v, want error", bad, parsed)
				}
			}
			for _, badSingle := range tc.InvalidSingleHosts {
				if host, err := ValidateManualVirtualNetHost(badSingle); err == nil {
					t.Errorf("ValidateManualVirtualNetHost(%q) succeeded with %q, want error", badSingle, host)
				}
				if hosts, err := ValidateManualVirtualNetHosts([]string{badSingle}); err == nil {
					t.Errorf("ValidateManualVirtualNetHosts([%q]) succeeded with %v, want error", badSingle, hosts)
				}
			}
		})
	}

	// Verify persistence round-trip and Gateway bucket merging.
	persistPath := filepath.Join(t.TempDir(), "mobile-virtual-net-hosts.json")
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	key, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	fakeIfaces := func() []InterfaceAddrEntry {
		return []InterfaceAddrEntry{
			{Name: "en0", Address: "192.168.1.42", PrefixBits: 24},
			{Name: "utun4", Address: "100.88.1.2", PrefixBits: 32},
			{Name: "utun6", Address: "10.126.126.2", PrefixBits: 24},
			{Name: "utun5", Address: "172.19.0.1", PrefixBits: 30},
		}
	}

	gw := New(Config{
		Key:                       key,
		ComputerName:              "StudioMac",
		ManualVirtualNetHostsPath: persistPath,
		InterfaceAddrsFunc:        fakeIfaces,
	}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	gw.setLANPort(39081)

	saved, err := gw.SetManualVirtualNetHosts([]string{"10.126.126.9", "easytier.home.arpa", "mac.tail123.ts.net"})
	if err != nil {
		t.Fatalf("SetManualVirtualNetHosts: %v", err)
	}
	if !slices.Equal(saved, []string{"10.126.126.9", "easytier.home.arpa", "mac.tail123.ts.net"}) {
		t.Fatalf("saved = %v", saved)
	}
	if _, err := gw.SetManualVirtualNetHosts([]string{"http://10.126.126.9:39081/path"}); !errors.Is(err, ErrInvalidManualVirtualNetHost) {
		t.Fatalf("invalid host err = %v, want ErrInvalidManualVirtualNetHost", err)
	}
	// Failed validation must leave previous hosts intact.
	if got := gw.ManualVirtualNetHosts(); len(got) != 3 {
		t.Fatalf("ManualVirtualNetHosts mutated on invalid write: %v", got)
	}

	// Reload a fresh Gateway from the same persistence path.
	reloaded := New(Config{
		Key:                       key,
		ComputerName:              "StudioMac",
		ManualVirtualNetHostsPath: persistPath,
		InterfaceAddrsFunc:        fakeIfaces,
	}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	reloaded.setLANPort(39081)

	buckets := reloaded.DirectAddressBuckets()
	if !slices.Equal(buckets.LAN, []string{"192.168.1.42"}) {
		t.Fatalf("LAN = %v", buckets.LAN)
	}
	if !slices.Equal(buckets.Tailscale, []string{"mac.tail123.ts.net", "100.88.1.2"}) {
		t.Fatalf("Tailscale = %v", buckets.Tailscale)
	}
	if !slices.Equal(buckets.VPN, []string{"10.126.126.9", "easytier.home.arpa", "10.126.126.2"}) {
		t.Fatalf("VPN = %v", buckets.VPN)
	}
	if got := reloaded.VPNEndpoints(); !slices.Equal(got, []string{
		"ws://10.126.126.9:39081",
		"ws://easytier.home.arpa:39081",
		"ws://10.126.126.2:39081",
	}) {
		t.Fatalf("VPNEndpoints = %v", got)
	}
	if got := reloaded.LANEndpoints(); !slices.Equal(got, []string{
		"ws://192.168.1.42:39081",
		"ws://mac.tail123.ts.net:39081",
		"ws://100.88.1.2:39081",
	}) {
		t.Fatalf("LANEndpoints = %v", got)
	}
}

type stubApprovedPhones struct{}

func (stubApprovedPhones) Resume(_ context.Context, _ []byte) (Phone, error) {
	return Phone{ID: "phone_vpn_1", SessionDigest: []byte("digest_vpn_1")}, nil
}

func (stubApprovedPhones) Pair(_ context.Context, _ PairRequest) (Phone, error) {
	return Phone{ID: "phone_vpn_1", SessionDigest: []byte("digest_vpn_1")}, nil
}

func TestGatewayVPNRouteEnforcesNoiseXKAndAdvertisesVPNInEncryptedWelcome(t *testing.T) {
	t.Parallel()

	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	key, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{
		Key:          key,
		ComputerName: "VPNHost",
		InterfaceAddrsFunc: func() []InterfaceAddrEntry {
			return []InterfaceAddrEntry{
				{Name: "en0", Address: "192.168.1.42", PrefixBits: 24},
				{Name: "et_0", Address: "10.126.126.5", PrefixBits: 32},
				{Name: "wg0", Address: "10.200.0.2", PrefixBits: 24},
			}
		},
	}, http.NotFoundHandler(), stubApprovedPhones{}, slog.New(slog.NewTextHandler(io.Discard, nil)))

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	gw.setLANPort(port)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		gw.ServeLAN(ctx, listener)
	}()
	defer func() {
		cancel()
		<-serveDone
	}()

	endpoint := "ws://" + listener.Addr().String() + "/v1/connect/" + gw.HostID()

	// 1. Plaintext non-Noise frame must be refused (no encryption downgrade).
	plainConn, resp, err := websocket.DefaultDialer.Dial(endpoint, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial plaintext test: %v", err)
	}
	_ = plainConn.WriteMessage(websocket.BinaryMessage, []byte(`{"type":"resume"}`))
	_ = plainConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, readErr := plainConn.ReadMessage(); readErr == nil {
		_ = plainConn.Close()
		t.Fatal("expected plaintext handshake attempt to be closed")
	}
	_ = plainConn.Close()

	// 2. Valid Noise_XK handshake succeeds and encrypted Welcome carries vpn[].
	conn, resp, err := websocket.DefaultDialer.Dial(endpoint, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial Noise_XK: %v", err)
	}
	defer conn.Close()

	phonePriv := make([]byte, 32)
	_, _ = rand.Read(phonePriv)
	phonePub, err := curve25519.X25519(phonePriv, curve25519.Basepoint)
	if err != nil {
		t.Fatal(err)
	}
	initState, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   cipherSuite,
		Pattern:       noise.HandshakeXK,
		Initiator:     true,
		Prologue:      prologue(gw.PublicKey()),
		StaticKeypair: noise.DHKey{Private: phonePriv, Public: phonePub},
		PeerStatic:    gw.PublicKey(),
	})
	if err != nil {
		t.Fatal(err)
	}
	msg1, _, _, err := initState.WriteMessage(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, msg1); err != nil {
		t.Fatal(err)
	}
	_, msg2, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := initState.ReadMessage(nil, msg2); err != nil {
		t.Fatal(err)
	}
	helloBytes, _ := json.Marshal(helloPayload{Type: "resume"})
	msg3, _, recvCipher, err := initState.WriteMessage(nil, helloBytes)
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, msg3); err != nil {
		t.Fatal(err)
	}
	_, welcomeCiphertext, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(welcomeCiphertext), "10.126.126.5") {
		t.Fatal("welcome payload appeared in plaintext on the wire")
	}
	welcomePlain, err := recvCipher.Decrypt(nil, nil, welcomeCiphertext)
	if err != nil {
		t.Fatalf("decrypt welcome: %v", err)
	}
	var welcome welcomePayload
	if err := json.Unmarshal(welcomePlain, &welcome); err != nil {
		t.Fatal(err)
	}
	if welcome.Type != "welcome" {
		t.Fatalf("welcome.Type = %q, want welcome", welcome.Type)
	}
	if welcome.VPN == nil || len(*welcome.VPN) != 2 || !strings.Contains((*welcome.VPN)[0], "10.126.126.5:") || !strings.Contains((*welcome.VPN)[1], "10.200.0.2:") {
		t.Fatalf("welcome.VPN = %v, want et_0 + wg0 endpoints", welcome.VPN)
	}
}

func TestGatewayWelcomeExplicitlySerializesEmptyVPNArrayWhenCleared(t *testing.T) {
	t.Parallel()

	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	key, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{
		Key:          key,
		ComputerName: "EmptyVPNHost",
		InterfaceAddrsFunc: func() []InterfaceAddrEntry {
			return []InterfaceAddrEntry{
				{Name: "en0", Address: "192.168.1.42", PrefixBits: 24},
			}
		},
	}, http.NotFoundHandler(), stubApprovedPhones{}, slog.New(slog.NewTextHandler(io.Discard, nil)))

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	gw.setLANPort(listener.Addr().(*net.TCPAddr).Port)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		gw.ServeLAN(ctx, listener)
	}()
	defer func() {
		cancel()
		<-serveDone
	}()

	endpoint := "ws://" + listener.Addr().String() + "/v1/connect/" + gw.HostID()
	conn, resp, err := websocket.DefaultDialer.Dial(endpoint, nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	phonePriv := make([]byte, 32)
	_, _ = rand.Read(phonePriv)
	phonePub, err := curve25519.X25519(phonePriv, curve25519.Basepoint)
	if err != nil {
		t.Fatal(err)
	}
	initState, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   cipherSuite,
		Pattern:       noise.HandshakeXK,
		Initiator:     true,
		Prologue:      prologue(gw.PublicKey()),
		StaticKeypair: noise.DHKey{Private: phonePriv, Public: phonePub},
		PeerStatic:    gw.PublicKey(),
	})
	if err != nil {
		t.Fatal(err)
	}
	msg1, _, _, err := initState.WriteMessage(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, msg1); err != nil {
		t.Fatal(err)
	}
	_, msg2, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := initState.ReadMessage(nil, msg2); err != nil {
		t.Fatal(err)
	}
	helloBytes, _ := json.Marshal(helloPayload{Type: "resume"})
	msg3, _, recvCipher, err := initState.WriteMessage(nil, helloBytes)
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, msg3); err != nil {
		t.Fatal(err)
	}
	_, welcomeCiphertext, err := conn.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	welcomePlain, err := recvCipher.Decrypt(nil, nil, welcomeCiphertext)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(welcomePlain), `"vpn":[]`) {
		t.Fatalf("expected explicit empty vpn array in welcome JSON, got %s", string(welcomePlain))
	}
}
