package airgap

import (
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestDefaultTransportGuardedFromInitAndDynamicLedgerSwap(t *testing.T) {
	resetAirgapForTest(t)
	prevCfg := defaultGuardConfig.Load()
	t.Cleanup(func() {
		defaultGuardConfig.Store(prevCfg)
	})

	// Clone before InstallDefaultTransportGuard is called to prove the init-time
	// guard already protects clones and dynamically routes telemetry when the
	// active ledger is updated later.
	clonedBeforeInstall := http.DefaultTransport.(*http.Transport).Clone()
	client := &http.Client{
		Transport: clonedBeforeInstall,
		Timeout:   2 * time.Second,
	}

	if _, err := SetEnabled(true, "test-init-guard", false); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}

	start := time.Now()
	resp, err := client.Get("http://192.0.2.1:18080/before-install")
	elapsed := time.Since(start)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(err, ErrBlocked) {
		t.Fatalf("pre-install clone err = %v, want ErrBlocked", err)
	}
	if elapsed >= 100*time.Millisecond {
		t.Fatalf("pre-install airgap block took %s, want < 100ms", elapsed)
	}

	var appLedger networkactivity.Ledger
	InstallDefaultTransportGuard(&appLedger, "sync", "unknown")

	resp, err = client.Get("http://192.0.2.1:18080/after-install")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(err, ErrBlocked) {
		t.Fatalf("post-install clone err = %v, want ErrBlocked", err)
	}
	if got := appLedger.BlockedCount("", networkactivity.ReasonBlockedByAirgap); got < 1 {
		t.Fatalf("appLedger blocked count = %d, want >= 1", got)
	}
}

func TestCloneDefaultTransportBlocksExternalSuppressesProxyAndHandlesFallbacks(t *testing.T) {
	resetAirgapForTest(t)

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

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer localSrv.Close()

	tr := CloneDefaultTransport()
	client := &http.Client{Transport: tr, Timeout: 2 * time.Second}

	if _, err := SetEnabled(true, "test-clone", false); err != nil {
		t.Fatalf("SetEnabled(true): %v", err)
	}

	start := time.Now()
	resp, reqErr := client.Get("http://192.0.2.1:18080/blocked")
	elapsed := time.Since(start)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(reqErr, ErrBlocked) {
		t.Fatalf("CloneDefaultTransport external err = %v, want ErrBlocked", reqErr)
	}
	if elapsed >= 100*time.Millisecond {
		t.Fatalf("CloneDefaultTransport external block took %s, want < 100ms", elapsed)
	}

	okResp, okErr := client.Get(localSrv.URL)
	if okErr != nil {
		t.Fatalf("CloneDefaultTransport loopback failed: %v", okErr)
	}
	body, _ := io.ReadAll(okResp.Body)
	_ = okResp.Body.Close()
	if string(body) != "ok" {
		t.Fatalf("loopback body = %q, want ok", string(body))
	}
	if got := proxyConns.Load(); got != 0 {
		t.Fatalf("hostile proxy trap received %d connections, want 0", got)
	}

	// Verify CloneDefaultTransport safely falls back when http.DefaultTransport
	// is temporarily replaced with an unguarded transport or a custom RoundTripper.
	origDefault := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = origDefault })

	http.DefaultTransport = &http.Transport{
		Proxy: http.ProxyFromEnvironment,
	}
	swappedClient := &http.Client{Transport: CloneDefaultTransport(), Timeout: 2 * time.Second}
	resp, reqErr = swappedClient.Get("http://192.0.2.1:18080/swapped")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(reqErr, ErrBlocked) {
		t.Fatalf("swapped DefaultTransport clone err = %v, want ErrBlocked", reqErr)
	}

	http.DefaultTransport = roundTripFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("unexpected custom default transport call")
	})
	fallbackClient := &http.Client{Transport: CloneDefaultTransport(), Timeout: 2 * time.Second}
	resp, reqErr = fallbackClient.Get("http://192.0.2.1:18080/fallback")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(reqErr, ErrBlocked) {
		t.Fatalf("non-*http.Transport fallback clone err = %v, want ErrBlocked", reqErr)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return fn(req)
}

func TestInstallDefaultTransportGuardConcurrentCloneRaceFree(t *testing.T) {
	resetAirgapForTest(t)
	prevCfg := defaultGuardConfig.Load()
	t.Cleanup(func() {
		defaultGuardConfig.Store(prevCfg)
	})

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer localSrv.Close()

	const workers = 16
	const iterations = 40
	startCh := make(chan struct{})
	var wg sync.WaitGroup

	for i := range workers {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			var ledger networkactivity.Ledger
			<-startCh
			for j := range iterations {
				switch (id + j) % 4 {
				case 0:
					InstallDefaultTransportGuard(&ledger, "sync", "unknown")
				case 1:
					tr := http.DefaultTransport.(*http.Transport).Clone()
					tr.CloseIdleConnections()
				case 2:
					tr := CloneDefaultTransport()
					tr.CloseIdleConnections()
				case 3:
					resp, err := http.DefaultClient.Get(localSrv.URL)
					if err != nil {
						t.Errorf("worker %d iter %d loopback GET failed: %v", id, j, err)
						return
					}
					_, _ = io.Copy(io.Discard, resp.Body)
					_ = resp.Body.Close()
				}
			}
		}(i)
	}

	close(startCh)
	wg.Wait()
}

func TestGuardTransportInPlaceConcurrentCloneAndRequestsRaceFree(t *testing.T) {
	resetAirgapForTest(t)
	prevCfg := defaultGuardConfig.Load()
	t.Cleanup(func() {
		defaultGuardConfig.Store(prevCfg)
	})

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer localSrv.Close()

	// Pre-guard sharedCustomTransport once before publishing it to concurrent
	// workers; repeated GuardTransportInPlace calls must only swap its atomic
	// telemetry config without rewriting any *http.Transport fields.
	var initialLedger networkactivity.Ledger
	sharedCustomTransport := GuardTransportInPlace(&http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		MaxIdleConns:        16,
		IdleConnTimeout:     30 * time.Second,
		TLSHandshakeTimeout: 5 * time.Second,
	}, &initialLedger, "custom", "probe")
	defer sharedCustomTransport.CloseIdleConnections()

	runConcurrentPhase := func(airgapOn bool) {
		if _, err := SetEnabled(airgapOn, "test-guard-in-place-race", false); err != nil {
			t.Fatalf("SetEnabled(%v): %v", airgapOn, err)
		}
		const workers = 18
		const iterations = 35
		startCh := make(chan struct{})
		var wg sync.WaitGroup

		for i := range workers {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				var ledger networkactivity.Ledger
				<-startCh
				for j := range iterations {
					switch (id + j) % 7 {
					case 0:
						InstallDefaultTransportGuard(&ledger, "sync", "unknown")
					case 1:
						GuardTransportInPlace(http.DefaultTransport.(*http.Transport), &ledger, "sync", "unknown")
					case 2:
						GuardTransportInPlace(sharedCustomTransport, &ledger, "custom", "probe")
					case 3:
						tr := CloneDefaultTransport()
						tr.CloseIdleConnections()
					case 4:
						tr := http.DefaultTransport.(*http.Transport).Clone()
						tr.CloseIdleConnections()
					case 5:
						tr := sharedCustomTransport.Clone()
						tr.CloseIdleConnections()
					case 6:
						client := &http.Client{Transport: sharedCustomTransport, Timeout: 2 * time.Second}
						if airgapOn {
							resp, err := client.Get("http://192.0.2.1:18080/blocked")
							if resp != nil {
								_ = resp.Body.Close()
							}
							if !errors.Is(err, ErrBlocked) {
								t.Errorf("airgapOn external GET err = %v, want ErrBlocked", err)
								return
							}
						}
						resp, err := client.Get(localSrv.URL)
						if err != nil {
							t.Errorf("airgapOn=%v loopback GET failed: %v", airgapOn, err)
							return
						}
						_, _ = io.Copy(io.Discard, resp.Body)
						_ = resp.Body.Close()
					}
				}
			}(i)
		}

		close(startCh)
		wg.Wait()
	}

	// Verify both Airgap-disabled (allowed loopback) and Airgap-enabled
	// (external blocked with ErrBlocked + loopback allowed) phases under -race.
	runConcurrentPhase(false)
	runConcurrentPhase(true)

	// Verify repeated GuardTransportInPlace atomically redirects telemetry for
	// sharedCustomTransport without rewriting struct fields.
	var updatedLedger networkactivity.Ledger
	GuardTransportInPlace(sharedCustomTransport, &updatedLedger, "custom", "updated")
	client := &http.Client{Transport: sharedCustomTransport, Timeout: 2 * time.Second}
	resp, err := client.Get("http://192.0.2.1:18080/verify-ledger")
	if resp != nil {
		_ = resp.Body.Close()
	}
	if !errors.Is(err, ErrBlocked) {
		t.Fatalf("post-swap external GET err = %v, want ErrBlocked", err)
	}
	if got := updatedLedger.BlockedCount("", networkactivity.ReasonBlockedByAirgap); got < 1 {
		t.Fatalf("updatedLedger blocked count = %d, want >= 1", got)
	}

	// Verify transient CloneDefaultTransport calls do not grow guardedTransports.
	guardedTransportsMu.RLock()
	beforeGuarded := len(guardedTransports)
	guardedTransportsMu.RUnlock()
	for range 20 {
		tr := CloneDefaultTransport()
		tr.CloseIdleConnections()
	}
	guardedTransportsMu.RLock()
	afterGuarded := len(guardedTransports)
	guardedTransportsMu.RUnlock()
	if afterGuarded > beforeGuarded {
		t.Fatalf("CloneDefaultTransport grew guardedTransports from %d to %d", beforeGuarded, afterGuarded)
	}
}
