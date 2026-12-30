package computemesh

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func healthyOffloadTelemetry(freeGiB, totalGiB uint64, activeReqs, queuedReqs uint64) wire.SystemTelemetrySnapshot {
	total := totalGiB << 30
	free := freeGiB << 30
	var used uint64
	if total > free {
		used = total - free
	}
	return wire.SystemTelemetrySnapshot{
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:          total,
				UsedBytes:           used,
				FreeHeadroomBytes:   free,
				SystemRamTotalBytes: total,
				MemoryPressure:      "normal",
			},
			Thermal: wire.SystemTelemetryThermal{
				State: "nominal",
			},
		},
		Inference: wire.SystemTelemetryInference{
			ActiveRequestsCount: activeReqs,
			QueuedRequestsCount: queuedReqs,
		},
	}
}

func TestValidateOffloadEndpointURL_StrictLANAndMeshBoundary(t *testing.T) {
	t.Parallel()

	allowed := []struct {
		name string
		raw  string
	}{
		{name: "rfc1918_192_168", raw: "http://192.168.1.42:23333/v1"},
		{name: "rfc1918_10", raw: "http://10.12.34.56:23333"},
		{name: "rfc1918_172_16", raw: "https://172.24.0.9:23333/v1"},
		{name: "ipv6_ula", raw: "http://[fd12:3456:789a::10]:23333/v1"},
		{name: "tailscale_cgnat", raw: "http://100.64.25.8:23333/v1"},
		{name: "tailscale_magicdns", raw: "https://mac-studio.tail99aa.ts.net:23333/v1"},
		{name: "mdns_single_label_local", raw: "http://mac-studio.local:23333/v1"},
	}
	for _, tc := range allowed {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			canon, hp, isLoop, err := ValidateOffloadEndpointURL(tc.raw)
			if err != nil {
				t.Fatalf("ValidateOffloadEndpointURL(%q) unexpected error: %v", tc.raw, err)
			}
			if canon == "" || hp == "" {
				t.Fatalf("ValidateOffloadEndpointURL(%q) returned empty canon=%q hp=%q", tc.raw, canon, hp)
			}
			if isLoop {
				t.Fatalf("ValidateOffloadEndpointURL(%q) isLoop=true, want false", tc.raw)
			}
		})
	}

	rejected := []struct {
		name string
		raw  string
	}{
		{name: "empty", raw: ""},
		{name: "ipv4_loopback", raw: "http://127.0.0.1:23333/v1/"},
		{name: "ipv6_loopback", raw: "http://[::1]:23333/v1"},
		{name: "localhost", raw: "http://localhost:23333/v1"},
		{name: "localhost_trailing_dot", raw: "http://localhost.:23333/v1"},
		{name: "unspecified_v4", raw: "http://0.0.0.0:23333/v1"},
		{name: "unspecified_v6", raw: "http://[::]:23333/v1"},
		{name: "ipv4_mapped_ipv6_loopback", raw: "http://[::ffff:127.0.0.1]:23333/v1"},
		{name: "public_ipv4_dns", raw: "http://8.8.8.8:8000/v1"},
		{name: "public_ipv4_web", raw: "https://93.184.216.34/v1"},
		{name: "public_ipv6", raw: "http://[2606:4700:4700::1111]:8000/v1"},
		{name: "ipv4_mapped_ipv6_public", raw: "http://[::ffff:8.8.8.8]:8000/v1"},
		{name: "ipv4_mapped_ipv6_private", raw: "http://[::ffff:192.168.1.2]:8000/v1"},
		{name: "public_hostname", raw: "https://api.openai.com/v1"},
		{name: "nip_io_rebind", raw: "http://127.0.0.1.nip.io:23333/v1"},
		{name: "subdomain_localhost", raw: "http://evil.localhost:23333/v1"},
		{name: "multilabel_local", raw: "http://a.b.local:23333/v1"},
		{name: "bare_ts_net", raw: "https://ts.net/v1"},
		{name: "two_label_ts_net", raw: "https://evil.ts.net/v1"},
		{name: "aws_imds_v4", raw: "http://169.254.169.254/latest/meta-data"},
		{name: "alibaba_imds_cgnat", raw: "http://100.100.100.200:80/v1"},
		{name: "aws_imds_v6_ula", raw: "http://[fd00:ec2::254]:80/v1"},
		{name: "gcp_metadata_host", raw: "http://metadata.google.internal/v1"},
		{name: "proxy_tun_fake_ip", raw: "http://198.18.0.10:23333/v1"},
		{name: "link_local_v4", raw: "http://169.254.10.20:23333/v1"},
		{name: "link_local_v6", raw: "http://[fe80::1]:23333/v1"},
		{name: "zoned_v6_raw", raw: "http://[fe80::1%en0]:23333/v1"},
		{name: "zoned_v6_escaped", raw: "http://[::1%25lo0]:23333/v1"},
		{name: "decimal_numeric_ip", raw: "http://2130706433:23333/v1"},
		{name: "hex_numeric_ip", raw: "http://0x7f000001:23333/v1"},
		{name: "userinfo_present", raw: "http://token@192.168.1.10:23333/v1"},
		{name: "query_present", raw: "http://192.168.1.10:23333/v1?redirect=http://8.8.8.8"},
		{name: "fragment_present", raw: "http://192.168.1.10:23333/v1#frag"},
		{name: "path_traversal", raw: "http://192.168.1.10:23333/v1/../admin"},
		{name: "encoded_slash_in_path", raw: "http://192.168.1.10:23333/v1%2f..%2fadmin"},
		{name: "non_http_scheme", raw: "ws://192.168.1.10:23333/v1"},
	}
	for _, tc := range rejected {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			if canon, _, _, err := ValidateOffloadEndpointURL(tc.raw); err == nil {
				t.Fatalf("ValidateOffloadEndpointURL(%q) = %q, expected rejection", tc.raw, canon)
			}
		})
	}
}

func TestParseOffloadHopHeader_FailClosed(t *testing.T) {
	t.Parallel()

	if hop, ok := ParseOffloadHopHeader(nil); !ok || hop != 0 {
		t.Fatalf("nil header = (%d, %t), want (0, true)", hop, ok)
	}
	hZero := make(http.Header)
	hZero.Set(HeaderMeshOffloadHop, "0")
	if hop, ok := ParseOffloadHopHeader(hZero); !ok || hop != 0 {
		t.Fatalf("hop 0 = (%d, %t), want (0, true)", hop, ok)
	}

	badCases := []struct {
		name string
		hdr  http.Header
	}{
		{name: "hop_1", hdr: http.Header{HeaderMeshOffloadHop: []string{"1"}}},
		{name: "hop_2", hdr: http.Header{HeaderMeshOffloadHop: []string{"2"}}},
		{name: "lowercase_map_key", hdr: http.Header{"x-linger-mesh-offload-hop": []string{"1"}}},
		{name: "duplicate_headers_0_and_1", hdr: http.Header{HeaderMeshOffloadHop: []string{"0", "1"}}},
		{name: "duplicate_headers_0_and_0", hdr: http.Header{HeaderMeshOffloadHop: []string{"0", "0"}}},
		{name: "negative", hdr: http.Header{HeaderMeshOffloadHop: []string{"-1"}}},
		{name: "plus_prefix", hdr: http.Header{HeaderMeshOffloadHop: []string{"+0"}}},
		{name: "empty_value", hdr: http.Header{HeaderMeshOffloadHop: []string{""}}},
		{name: "non_numeric", hdr: http.Header{HeaderMeshOffloadHop: []string{"zero"}}},
		{name: "overflow_digits", hdr: http.Header{HeaderMeshOffloadHop: []string{"99999"}}},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, ok := ParseOffloadHopHeader(tc.hdr); ok {
				t.Fatalf("ParseOffloadHopHeader(%v) unexpectedly allowed offload", tc.hdr)
			}
		})
	}
}

func TestSelectOffloadPeer_RankingHopLoopSelfFilterAndTokenIsolation(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 30, 3, 0, 0, 0, time.UTC)
	clockMu := sync.Mutex{}
	router := NewMeshRouter(RouterConfig{
		PeerStaleTTL:     60 * time.Second,
		FailureThreshold: 2,
		OpenCooldown:     30 * time.Second,
		Now: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		},
	})

	// 1. Local peer must NEVER be selected for offload.
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "local-self",
		DisplayName:     "Local Mac mini",
		IsLocal:         true,
		Online:          true,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyOffloadTelemetry(20, 24, 0, 0),
		DiscoverySource: DiscoverySourceLocal,
	}); err != nil {
		t.Fatalf("UpsertPeer local: %v", err)
	}

	// 2. Public IP peer must be rejected fail-closed.
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-public",
		DisplayName:     "Public Cloud Spoof",
		Online:          true,
		DiscoverySource: DiscoverySourceManual,
		EndpointURL:     "http://8.8.8.8:23333/v1",
		RTTMs:           2.0,
		LastSeenAt:      now,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyOffloadTelemetry(60, 64, 0, 0),
	}); err != nil {
		t.Fatalf("UpsertPeer public: %v", err)
	}

	// 3. Loopback alias AND self LAN endpoint matching local gateway must both be skipped.
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-self-port",
		DisplayName:     "Self Loopback Alias",
		Online:          true,
		DiscoverySource: DiscoverySourceManual,
		EndpointURL:     "http://localhost:23333/v1",
		RTTMs:           0.5,
		LastSeenAt:      now,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyOffloadTelemetry(20, 24, 0, 0),
	}); err != nil {
		t.Fatalf("UpsertPeer self-port: %v", err)
	}
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-self-lan",
		DisplayName:     "Self LAN Endpoint",
		Online:          true,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.99:23333/v1",
		RTTMs:           0.4,
		LastSeenAt:      now,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyOffloadTelemetry(120, 128, 0, 0),
	}); err != nil {
		t.Fatalf("UpsertPeer self-lan: %v", err)
	}

	// 4. Busy cold-load LAN peer (lower score).
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-lan-busy",
		DisplayName:     "MacBook Pro LAN",
		Online:          true,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.30:23333/v1",
		RTTMs:           14.0,
		LastSeenAt:      now,
		AvailableModels: []string{"qwen3-8b"},
		Telemetry:       healthyOffloadTelemetry(12, 32, 3, 1),
	}); err != nil {
		t.Fatalf("UpsertPeer busy: %v", err)
	}
	router.SetPeerAuthToken("peer-lan-busy", "sk-lx-peer-busy-secret")

	// 5. Healthy warm LAN peer (higher headroom, zero active load, low latency -> must win!).
	if err := router.UpsertPeer(PeerNode{
		PeerID:          "peer-lan-studio",
		DisplayName:     "Mac Studio M3 Ultra",
		Online:          true,
		DiscoverySource: DiscoverySourceMDNS,
		EndpointURL:     "http://192.168.1.50:23333/v1",
		RTTMs:           3.2,
		LastSeenAt:      now,
		LoadedModels:    []string{"Qwen/Qwen3-8B-MLX-4bit"},
		Telemetry:       healthyOffloadTelemetry(96, 128, 0, 0),
	}); err != nil {
		t.Fatalf("UpsertPeer studio: %v", err)
	}
	router.SetPeerAuthToken("peer-lan-studio", "sk-lx-peer-studio-secret")

	// Hop-loop rejection check via IncomingHop and InboundHeaders.
	if _, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:     "qwen3-8b",
		IncomingHop: 1,
	}); ok || !errors.Is(err, ErrOffloadHopLimitExceeded) {
		t.Fatalf("IncomingHop=1 got ok=%t err=%v, want ErrOffloadHopLimitExceeded", ok, err)
	}
	if _, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:        "qwen3-8b",
		InboundHeaders: http.Header{HeaderMeshOffloadHop: []string{"1"}},
	}); ok || !errors.Is(err, ErrOffloadHopLimitExceeded) {
		t.Fatalf("InboundHeaders hop=1 got ok=%t err=%v, want ErrOffloadHopLimitExceeded", ok, err)
	}

	target, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:             "qwen3-8b",
		ServedModel:         "Qwen/Qwen3-8B-MLX-4bit",
		RequiredMemoryBytes: 6 << 30,
		AllowColdLoad:       true,
		SelfEndpoints:       []string{"127.0.0.1:23333", "192.168.1.99:23333"},
	})
	if err != nil || !ok {
		t.Fatalf("SelectOffloadPeer failed: ok=%t err=%v", ok, err)
	}
	if target.PeerID != "peer-lan-studio" {
		t.Fatalf("selected peer = %q, want peer-lan-studio", target.PeerID)
	}
	if !target.ModelWarm || target.ModelID != "Qwen/Qwen3-8B-MLX-4bit" {
		t.Fatalf("selected model = (%q, warm=%t), want (Qwen/Qwen3-8B-MLX-4bit, true)", target.ModelID, target.ModelWarm)
	}
	if target.NextHop != 1 {
		t.Fatalf("NextHop = %d, want 1", target.NextHop)
	}
	if target.AuthToken != "sk-lx-peer-studio-secret" {
		t.Fatalf("AuthToken = %q, want scoped peer token", target.AuthToken)
	}

	// Ensure AuthToken never leaks in JSON or fmt.Stringer or SnapshotPeers.
	marshaled, err := json.Marshal(target)
	if err != nil {
		t.Fatalf("json.Marshal(target): %v", err)
	}
	if strings.Contains(string(marshaled), "sk-lx-peer-studio-secret") || strings.Contains(target.String(), "sk-lx-peer-studio-secret") {
		t.Fatalf("OffloadTarget leaked AuthToken: json=%s str=%s", string(marshaled), target.String())
	}
	peersJSON, _ := json.Marshal(router.SnapshotPeers())
	if strings.Contains(string(peersJSON), "sk-lx-peer") {
		t.Fatalf("SnapshotPeers leaked peer auth token: %s", string(peersJSON))
	}

	// Trip circuit breaker on peer-lan-studio -> next selection fails over to peer-lan-busy.
	router.RecordOffloadFailure("peer-lan-studio", 0)
	if st := router.RecordOffloadFailure("peer-lan-studio", 0); st != CircuitOpen {
		t.Fatalf("expected CircuitOpen after 2 failures, got %s", st)
	}

	fallbackTarget, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:             "qwen3-8b",
		RequiredMemoryBytes: 6 << 30,
		AllowColdLoad:       true,
		SelfEndpoints:       []string{"127.0.0.1:23333", "192.168.1.99:23333"},
	})
	if err != nil || !ok {
		t.Fatalf("SelectOffloadPeer failover failed: ok=%t err=%v", ok, err)
	}
	if fallbackTarget.PeerID != "peer-lan-busy" {
		t.Fatalf("failover peer = %q, want peer-lan-busy", fallbackTarget.PeerID)
	}

	// Advance past cooldown -> peer-lan-studio becomes HalfOpen; reserve single probe, release unused, then recover.
	router.RecordOffloadFailure("peer-lan-busy", 0)
	router.RecordOffloadFailure("peer-lan-busy", 0)
	clockMu.Lock()
	now = now.Add(31 * time.Second)
	clockMu.Unlock()
	router.UpdateTelemetry("peer-lan-studio", healthyOffloadTelemetry(96, 128, 0, 0), 3.0)

	probeTarget, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:       "Qwen/Qwen3-8B-MLX-4bit",
		AllowColdLoad: true,
		SelfEndpoints: []string{"127.0.0.1:23333", "192.168.1.99:23333"},
	})
	if err != nil || !ok || probeTarget.PeerID != "peer-lan-studio" || probeTarget.ProbeGeneration == 0 {
		t.Fatalf("expected half-open probe reservation on peer-lan-studio, got %+v ok=%t err=%v", probeTarget, ok, err)
	}
	// While half-open probe is in flight (and busy peer is still HalfOpen too, test single-peer isolation by excluding busy):
	if _, ok2, _ := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:        "Qwen/Qwen3-8B-MLX-4bit",
		ExcludePeerIDs: []string{"peer-lan-busy"},
		SelfEndpoints:  []string{"127.0.0.1:23333", "192.168.1.99:23333"},
	}); ok2 {
		t.Fatal("expected second concurrent half-open probe on peer-lan-studio to be blocked while first is in flight")
	}

	// Release unused probe -> immediately re-selectable, then settle success to close circuit.
	router.ReleaseOffloadProbe("peer-lan-studio", probeTarget.ProbeGeneration)
	probeTarget2, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
		ModelID:        "Qwen/Qwen3-8B-MLX-4bit",
		ExcludePeerIDs: []string{"peer-lan-busy"},
		SelfEndpoints:  []string{"127.0.0.1:23333", "192.168.1.99:23333"},
	})
	if err != nil || !ok || probeTarget2.ProbeGeneration == 0 {
		t.Fatalf("expected re-selectable half-open probe after ReleaseOffloadProbe, got ok=%t err=%v", ok, err)
	}
	router.RecordOffloadSuccess("peer-lan-studio", probeTarget2.ProbeGeneration, 2.8)

	stats := router.OffloadStats()
	if stats.Selected == 0 || stats.Succeeded == 0 || stats.Failed == 0 || stats.LoopPrevented < 2 || stats.RejectedNonLAN == 0 {
		t.Fatalf("unexpected OffloadStats: %+v", stats)
	}
}

func TestMeshRouterSelectOffloadPeer_ConcurrentStorm(t *testing.T) {
	t.Parallel()

	router := NewMeshRouter(RouterConfig{
		PeerStaleTTL:     60 * time.Second,
		FailureThreshold: 3,
		OpenCooldown:     50 * time.Millisecond,
	})
	router.SetPeerTokenResolver(func(peerID string) string {
		return "dyn-tok-" + peerID
	})

	for i := range 6 {
		id := fmt.Sprintf("lan-peer-%d", i)
		if err := router.UpsertPeer(PeerNode{
			PeerID:          id,
			DisplayName:     id,
			Online:          true,
			DiscoverySource: DiscoverySourceMDNS,
			EndpointURL:     fmt.Sprintf("http://192.168.10.%d:23333/v1", 20+i),
			RTTMs:           float64(2 + i),
			LoadedModels:    []string{"qwen3-8b"},
			Telemetry:       healthyOffloadTelemetry(16, 32, uint64(i%2), 0),
		}); err != nil {
			t.Fatalf("UpsertPeer %s: %v", id, err)
		}
	}

	var wg sync.WaitGroup
	for worker := range 24 {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for iter := range 40 {
				id := fmt.Sprintf("lan-peer-%d", (w+iter)%6)
				switch iter % 5 {
				case 0, 1:
					tgt, ok, err := router.SelectOffloadPeer(context.Background(), OffloadRequest{
						ModelID:       "qwen3-8b",
						AllowColdLoad: true,
						SelfEndpoints: []string{"127.0.0.1:23333"},
					})
					if err != nil {
						t.Errorf("SelectOffloadPeer unexpected err: %v", err)
						return
					}
					if ok {
						if iter%3 == 0 {
							router.RecordOffloadFailure(tgt.PeerID, tgt.ProbeGeneration)
						} else {
							router.RecordOffloadSuccess(tgt.PeerID, tgt.ProbeGeneration, 3.5)
						}
					}
				case 2:
					router.UpdateTelemetry(id, healthyOffloadTelemetry(18, 32, uint64(iter%3), 0), 4.0)
				case 3:
					router.SetPeerAuthToken(id, fmt.Sprintf("tok-%d-%d", w, iter))
				case 4:
					_ = router.SnapshotPeers()
				}
			}
		}(worker)
	}
	wg.Wait()
}
