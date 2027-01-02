package provider

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCloseDiagnosticBlocksInFlightHandleAndRefusesLaterWrites(t *testing.T) {
	directory := t.TempDir()
	logger := localDiagnosticLogger(directory, OperationSpec{Provider: "codex"}, nil)
	handler, ok := logger.Handler().(*localDiagnosticHandler)
	if !ok {
		t.Fatalf("handler = %T, want *localDiagnosticHandler", logger.Handler())
	}
	handler.mu.Lock()
	started := make(chan struct{})
	release := make(chan struct{})
	go func() {
		close(started)
		<-release
		handler.mu.Unlock()
	}()
	<-started
	done := make(chan struct{})
	go func() {
		handler.CloseDiagnostic()
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("CloseDiagnostic returned while Handle still held the log mutex")
	case <-time.After(40 * time.Millisecond):
	}
	close(release)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("CloseDiagnostic did not return after the in-flight Handle released the mutex")
	}
	record := slog.NewRecord(time.Now(), slog.LevelInfo, "after seal", 0)
	if err := handler.Handle(context.Background(), record); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(directory, "runner-diagnostics.log")); !os.IsNotExist(err) {
		t.Fatalf("sealed handler created runner-diagnostics.log: %v", err)
	}
}
