package roomdocument

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestNewHTTPRuntimeAirgapFailClosedColdStart(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	var proxyConns atomic.Int64
	proxyLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen proxy trap: %v", err)
	}
	defer proxyLn.Close()
	go func() {
		for {
			conn, acceptErr := proxyLn.Accept()
			if acceptErr != nil {
				return
			}
			proxyConns.Add(1)
			_ = conn.Close()
		}
	}()
	t.Setenv("HTTP_PROXY", "http://"+proxyLn.Addr().String())
	t.Setenv("HTTPS_PROXY", "http://"+proxyLn.Addr().String())

	if _, err := airgap.SetEnabled(true, "test-cold-start", false); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}

	cases := []struct {
		name   string
		client *http.Client
	}{
		{name: "nil client", client: nil},
		{name: "custom client nil transport", client: &http.Client{Timeout: 5 * time.Second}},
		{name: "custom client concrete transport", client: &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{Proxy: http.ProxyFromEnvironment}}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rt, err := NewHTTPRuntime("http://192.0.2.1:18080", "runtime-secret", tc.client)
			if err != nil {
				t.Fatalf("NewHTTPRuntime: %v", err)
			}
			start := time.Now()
			_, err = rt.Import(context.Background(), document.ImportRequest{
				OperationID: "9b5be123-4fd2-4a47-a98d-548879f3fc78",
				SourceKind:  "blank",
			})
			elapsed := time.Since(start)
			if !errors.Is(err, airgap.ErrBlocked) {
				t.Fatalf("Import err = %v, want wrapping airgap.ErrBlocked", err)
			}
			if !errors.Is(err, ErrRuntimeUnavailable) {
				t.Fatalf("Import err = %v, want wrapping ErrRuntimeUnavailable", err)
			}
			if elapsed >= 100*time.Millisecond {
				t.Fatalf("Import airgap refusal took %s, want < 100ms", elapsed)
			}
		})
	}

	if got := proxyConns.Load(); got != 0 {
		t.Fatalf("hostile proxy trap received %d connections, want 0", got)
	}

	// Loopback Document Runtime remains reachable under Air-Gapped Mode even with
	// hostile HTTP_PROXY configured.
	stateBytes := []byte{1, 2, 3, 4}
	digest := sha256.Sum256(stateBytes)
	validResponse := `{"state_bytes":"` + base64.StdEncoding.EncodeToString(stateBytes) +
		`","bytes_sha256":"` + hex.EncodeToString(digest[:]) +
		`","state_vector":"AA==","state_hash":"` + hex.EncodeToString(digest[:]) +
		`","state_hash_version":1,"complete_references":{"document_asset_ids":[],"document_thread_ids":[]},"warnings":[]}`
	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(validResponse))
	}))
	defer localSrv.Close()

	localRT, err := NewHTTPRuntime(localSrv.URL, "runtime-secret", nil)
	if err != nil {
		t.Fatalf("NewHTTPRuntime(loopback): %v", err)
	}
	imported, err := localRT.Import(context.Background(), document.ImportRequest{
		OperationID: "9b5be123-4fd2-4a47-a98d-548879f3fc78",
		SourceKind:  "blank",
	})
	if err != nil {
		t.Fatalf("loopback Import under airgap failed: %v", err)
	}
	if imported.StateBytesSHA256 != hex.EncodeToString(digest[:]) {
		t.Fatalf("unexpected loopback imported hash: %q", imported.StateBytesSHA256)
	}
	if got := proxyConns.Load(); got != 0 {
		t.Fatalf("hostile proxy trap received %d connections after loopback call, want 0", got)
	}
}

func TestNewHTTPRuntimeConcurrentWithInstallDefaultTransportGuardRaceFree(t *testing.T) {
	const workers = 16
	const iterations = 30
	startCh := make(chan struct{})
	var wg sync.WaitGroup

	for i := range workers {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			var ledger networkactivity.Ledger
			<-startCh
			for j := range iterations {
				if (id+j)%2 == 0 {
					airgap.InstallDefaultTransportGuard(&ledger, "sync", "unknown")
				} else {
					rt, err := NewHTTPRuntime("http://192.0.2.1:18080", "runtime-secret", nil)
					if err != nil {
						t.Errorf("NewHTTPRuntime failed: %v", err)
						return
					}
					_ = rt
				}
			}
		}(i)
	}

	close(startCh)
	wg.Wait()
}
