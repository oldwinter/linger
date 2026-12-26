package clitools

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestStatusOverlappingSuccessfulJob(t *testing.T) {
	dir := t.TempDir()
	executable(t, dir, "brew", `printf '#!/bin/sh\nexit 0\n' > "$PATH/rg" && /bin/chmod 700 "$PATH/rg"`)
	executable(t, dir, "just", "exit 0")
	m := testManager(t, dir)
	entered, release := make(chan struct{}), make(chan struct{})
	var first sync.Once
	m.probe = func(ctx context.Context, c command) (string, error) {
		// Version probes for installed tools run after the catalog has been enumerated.
		if filepath.Base(c.path) == "just" {
			first.Do(func() {
				close(entered)
				select {
				case <-release:
				case <-ctx.Done():
				}
			})
		}
		return "1.2.3", nil
	}
	type scan struct {
		data Status
		err  error
	}
	ready := make(chan scan, 1)
	go func() {
		s, err := m.Status(t.Context(), true)
		ready <- scan{s, err}
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("scan did not start")
	}
	job, err := m.Start(Request{ToolID: "rg", Action: "install"})
	if err != nil {
		t.Fatal(err)
	}
	if result := waitJob(t, m, job.JobID, func(j Job) bool { return j.Status != "running" }); result.Status != "succeeded" {
		t.Fatal(result.Status)
	}
	close(release)
	result := <-ready
	if result.err != nil {
		t.Fatal(result.err)
	}
	for _, entry := range result.data.Tools {
		if entry.ID == "rg" {
			if !entry.Installed || entry.ActiveJobID != "" {
				t.Fatalf("status after success: installed=%v active=%q", entry.Installed, entry.ActiveJobID)
			}
			return
		}
	}
	t.Fatal("missing rg entry")
}
