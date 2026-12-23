//go:build !windows

package localskills

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"golang.org/x/sys/unix"
)

func TestCatalogHandleWriteLessFIFOSkillRootsNeverBlock(t *testing.T) {
	t.Parallel()

	home := t.TempDir()
	agentsParent := filepath.Join(home, ".agents")
	claudeParent := filepath.Join(home, ".claude")
	if err := os.MkdirAll(agentsParent, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(claudeParent, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(filepath.Join(agentsParent, "skills"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mkfifo(filepath.Join(claudeParent, "skills"), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	catalog := openTestCatalog(t, home, now)

	type handleResult struct {
		raw []byte
		err error
	}
	for _, runtimeType := range []string{"codex", "claude"} {
		cmd := testCommand(now)
		cmd.CommandID = "cmd-fifo-" + runtimeType
		cmd.ScanID = "scan-fifo-" + runtimeType
		cmd.RuntimeType = runtimeType
		encoded, err := json.Marshal(cmd)
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan handleResult, 1)
		go func() {
			raw, handleErr := catalog.Handle(context.Background(), encoded)
			done <- handleResult{raw: raw, err: handleErr}
		}()
		select {
		case res := <-done:
			if res.err != nil {
				t.Fatalf("Catalog.Handle(%s, FIFO root) err = %v", runtimeType, res.err)
			}
			var out scannedOutcome
			if err := json.Unmarshal(res.raw, &out); err != nil {
				t.Fatal(err)
			}
			if out.Outcome != wire.OutcomeSucceeded || len(out.Items) != 0 {
				t.Fatalf("Catalog.Handle(%s, FIFO root) = %+v, want succeeded with 0 items", runtimeType, out)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("Catalog.Handle(%s) blocked on write-less FIFO at skills root", runtimeType)
		}
	}
}
