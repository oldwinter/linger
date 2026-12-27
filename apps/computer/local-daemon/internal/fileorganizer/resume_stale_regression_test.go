package fileorganizer

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestFailedResumeDuringDirectoryRecoveryRetiresCreatingAndKeepsRootUsable(t *testing.T) {
	r := fixture(t, "notes.txt")

	storageRoot, stateRoot, err := openPinnedStorage(r.Root, r.RootID, r.Storage)
	must(t, err)
	defer storageRoot.Close()
	defer stateRoot.Close()

	created := time.Now().UnixMilli()
	token := strings.Repeat("a", 32)
	interrupted := batch{
		ID:            fmt.Sprintf("%d-%s", created, uuid.NewString()),
		Created:       created,
		RootID:        r.RootID,
		Creating:      "Documents",
		CreatingToken: token,
		Items:         r.Plan.Items,
	}
	must(t, writeToRoot(stateRoot, interrupted.ID, interrupted))

	// External foreign directory occupies "Documents" without this batch's ownership marker.
	must(t, os.Mkdir(filepath.Join(r.Root, "Documents"), 0o700))

	// 1. Initial history succeeds and exposes the interrupted batch.
	histReq := request{Action: "history", Root: r.Root, RootID: r.RootID, Storage: r.Storage}
	histRes, err := dispatch(histReq)
	must(t, err)
	if len(histRes.Batches) != 1 {
		t.Fatalf("expected 1 batch in history, got %d", len(histRes.Batches))
	}

	// 2. Resume fails with errChanged during directory recovery because "Documents" is foreign.
	resumeReq := request{
		Action:   "resume",
		Root:     r.Root,
		RootID:   r.RootID,
		Storage:  r.Storage,
		Expected: &histRes.Batches[0],
	}
	_, resumeErr := dispatch(resumeReq)
	if !errors.Is(resumeErr, errChanged) {
		t.Fatalf("dispatch(resume) err = %v, want errChanged", resumeErr)
	}

	// 3. Persisted batch must have Stale=true with Creating and CreatingToken retired.
	var persisted batch
	must(t, loadFromRoot(stateRoot, interrupted.ID, &persisted))
	if !persisted.Stale {
		t.Fatalf("expected persisted batch to be Stale=true, got %+v", persisted)
	}
	if persisted.Creating != "" || persisted.CreatingToken != "" {
		t.Fatalf("failed resume left Stale=true with Creating=%q CreatingToken=%q", persisted.Creating, persisted.CreatingToken)
	}
	if persisted.CleanupToken != token {
		t.Fatalf("expected CleanupToken=%q preserved from CreatingToken, got %q", token, persisted.CleanupToken)
	}

	// 4. Subsequent history, pick, and preview MUST NOT be permanently bricked with errInvalid.
	histAfter, err := dispatch(histReq)
	if err != nil {
		t.Fatalf("dispatch(history) after failed resume failed: %v", err)
	}
	if len(histAfter.Batches) != 1 || !histAfter.Batches[0].Stale {
		t.Fatalf("unexpected history after failed resume: %+v", histAfter.Batches)
	}

	pickAfter, err := dispatch(request{Action: "pick", Root: r.Root, Storage: r.Storage})
	if err != nil {
		t.Fatalf("dispatch(pick) after failed resume failed: %v", err)
	}
	if pickAfter.Plan == nil {
		t.Fatal("expected non-nil plan from pick after failed resume")
	}

	previewAfter, err := dispatch(request{
		Action:  "preview",
		Root:    r.Root,
		RootID:  r.RootID,
		Storage: r.Storage,
		Rules:   r.Rules,
	})
	if err != nil {
		t.Fatalf("dispatch(preview) after failed resume failed: %v", err)
	}
	if previewAfter.Plan == nil {
		t.Fatal("expected non-nil plan from preview after failed resume")
	}
}
