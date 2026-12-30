package app

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/documenttext"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomdocument"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestAppColdStartAirgapBlocksDocumentRuntimeImport(t *testing.T) {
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

	cfg := config.ForTest()
	cfg.AirgapMode = true
	cfg.ArtifactStorageRoot = t.TempDir()
	cfg.NodeServicesURL = ""
	cfg.NodeServicesInternalToken = "cold-start-airgap-token"
	cfg.RoomDocument.RuntimeURL = "http://192.0.2.1:18080"

	// Mirror app.New's exact cold-start order: configureAirgap runs BEFORE
	// newCoreServices builds roomdocument.HTTPRuntime.
	a := &App{}
	a.configureAirgap(cfg)
	if !airgap.Enabled() {
		t.Fatal("expected configureAirgap to activate Air-Gapped Mode on cold start")
	}

	core, err := newCoreServices(cfg, Deps{}, nil)
	if err != nil {
		t.Fatalf("newCoreServices: %v", err)
	}
	if core.documentRuntime == nil {
		t.Fatal("expected core.documentRuntime to be constructed")
	}

	start := time.Now()
	_, importErr := core.documentRuntime.Import(context.Background(), document.ImportRequest{
		OperationID: "9b5be123-4fd2-4a47-a98d-548879f3fc78",
		SourceKind:  "blank",
	})
	elapsed := time.Since(start)
	if !errors.Is(importErr, airgap.ErrBlocked) {
		t.Fatalf("documentRuntime.Import err = %v, want wrapping airgap.ErrBlocked", importErr)
	}
	if !errors.Is(importErr, roomdocument.ErrRuntimeUnavailable) {
		t.Fatalf("documentRuntime.Import err = %v, want wrapping roomdocument.ErrRuntimeUnavailable", importErr)
	}
	if elapsed >= 100*time.Millisecond {
		t.Fatalf("documentRuntime.Import airgap block took %s, want < 100ms", elapsed)
	}
	if got := a.activity.ledger.BlockedCount("", networkactivity.ReasonBlockedByAirgap); got < 1 {
		t.Fatalf("app activity ledger blocked_by_airgap count = %d, want >= 1", got)
	}

	// Document text normalizer built during newCoreServices must also fail closed immediately.
	normCfg := cfg
	normCfg.NodeServicesURL = "http://192.0.2.1:18080"
	normalizer, err := newDocumentTextNormalizer(normCfg, nil)
	if err != nil {
		t.Fatalf("newDocumentTextNormalizer: %v", err)
	}
	normStart := time.Now()
	_, normErr := normalizer.Normalize(context.Background(), documenttext.NormalizationSource{
		MediaType: "text/plain",
		Filename:  "sample.txt",
		Bytes:     []byte("hello"),
	})
	normElapsed := time.Since(normStart)
	if !errors.Is(normErr, airgap.ErrBlocked) {
		t.Fatalf("documentTextNormalizer.Normalize err = %v, want wrapping airgap.ErrBlocked", normErr)
	}
	if normElapsed >= 100*time.Millisecond {
		t.Fatalf("documentTextNormalizer.Normalize airgap block took %s, want < 100ms", normElapsed)
	}
}

func TestAppNewColdStartAirgapBlocksDocumentRuntimeImportLivePG(t *testing.T) {
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}

	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	airgap.ResetBlockedCount()
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
	})

	cfg := config.ForTest()
	cfg.DatabaseURL = dbURL
	cfg.AirgapMode = true
	cfg.ArtifactStorageRoot = t.TempDir()
	cfg.NodeServicesURL = "http://192.0.2.1:18080"
	cfg.NodeServicesInternalToken = "cold-start-airgap-live-token"
	cfg.RoomDocument.RuntimeURL = "http://192.0.2.1:18080"

	application, err := New(t.Context(), cfg, Deps{})
	if err != nil {
		t.Fatalf("app.New: %v", err)
	}
	defer application.Close()

	start := time.Now()
	_, importErr := application.documentRuntime.Import(context.Background(), document.ImportRequest{
		OperationID: "9b5be123-4fd2-4a47-a98d-548879f3fc78",
		SourceKind:  "blank",
	})
	elapsed := time.Since(start)
	if !errors.Is(importErr, airgap.ErrBlocked) {
		t.Fatalf("application.documentRuntime.Import err = %v, want wrapping airgap.ErrBlocked", importErr)
	}
	if elapsed >= 100*time.Millisecond {
		t.Fatalf("application.documentRuntime.Import airgap block took %s, want < 100ms", elapsed)
	}
	if got := application.activity.ledger.BlockedCount("", networkactivity.ReasonBlockedByAirgap); got < 1 {
		t.Fatalf("application activity ledger blocked_by_airgap count = %d, want >= 1", got)
	}
}

func TestAppConcurrentAirgapInstallAndCoreServicesRaceFree(t *testing.T) {
	airgap.SetStateFilePath("")
	_, _ = airgap.SetEnabled(false, "test", false)
	t.Cleanup(func() {
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(false, "test", false)
	})

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer localSrv.Close()

	baseArtifactRoot := t.TempDir()
	const workers = 16
	const iterations = 25
	startCh := make(chan struct{})
	var wg sync.WaitGroup

	for i := range workers {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			cfg := config.ForTest()
			cfg.ArtifactStorageRoot = baseArtifactRoot
			cfg.NodeServicesURL = ""
			cfg.NodeServicesInternalToken = "concurrent-race-token"
			cfg.RoomDocument.RuntimeURL = "http://192.0.2.1:18080"
			<-startCh
			for j := range iterations {
				switch (id + j) % 4 {
				case 0:
					a := &App{}
					a.configureAirgap(cfg)
					if _, err := newCoreServices(cfg, Deps{}, nil); err != nil {
						t.Errorf("newCoreServices failed: %v", err)
						return
					}
				case 1:
					// Exercise app.New directly with an immediately-canceled context so
					// configureAirgap and linkAgentService run concurrently without needing PG.
					canceledCtx, cancel := context.WithCancel(context.Background())
					cancel()
					badCfg := cfg
					badCfg.NodeServicesURL = "http://192.0.2.1:18080"
					badCfg.DatabaseURL = "postgres://127.0.0.1:1/nonexistent?sslmode=disable"
					_, _ = New(canceledCtx, badCfg, Deps{})
				case 2:
					if _, err := roomdocument.NewHTTPRuntime("http://192.0.2.1:18080", "tok", nil); err != nil {
						t.Errorf("roomdocument.NewHTTPRuntime failed: %v", err)
						return
					}
				case 3:
					resp, err := http.DefaultClient.Get(localSrv.URL)
					if err != nil {
						t.Errorf("loopback DefaultClient.Get failed: %v", err)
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
