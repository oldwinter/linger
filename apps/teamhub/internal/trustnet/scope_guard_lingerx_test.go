package trustnet_test

import (
	"context"
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
)

type roomReviewRepository struct {
	*trustnet.MemoryRepository
	participating bool
}

func (r *roomReviewRepository) CanReviewRoom(_ context.Context, tenant, owner, room string) (bool, error) {
	return r.participating && tenant == "team" && owner == "owner" && room == "trip", nil
}

func TestRoomParticipationRequiredAtProposalAndApproval(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	repo := &roomReviewRepository{MemoryRepository: trustnet.NewMemoryRepository(), participating: true}
	if err := repo.UpsertPeer(ctx, trustnet.PeerRecord{ID: "peer", TenantID: "team", AccountID: "owner", Status: trustnet.PeerStatusActive}); err != nil {
		t.Fatal(err)
	}
	room := "trip"
	svc := trustnet.NewService(repo, testBox(t), trustnet.Options{}).FromRoom(&room)
	propose := func() (trustnet.ExchangeRecord, error) {
		return svc.ProposeTaskSync(ctx, "team", "owner", "peer", "", trustnet.TaskSyncPayload{CollabItemID: "itinerary", Title: "Check tickets", Status: "todo", OwnerSide: "shared", Revision: 1})
	}
	pending, err := propose()
	if err != nil {
		t.Fatal(err)
	}
	repo.participating = false
	if ex, err := propose(); !errors.Is(err, trustnet.ErrNotFound) || ex.ID != "" {
		t.Fatalf("propose after leaving: %v", err)
	}
	if ex, err := svc.ApproveExchange(ctx, "team", "owner", pending.ID, pending.PayloadSHA256); !errors.Is(err, trustnet.ErrNotFound) || ex.WireEnvelopeB64 != "" {
		t.Fatalf("approve after leaving: %v", err)
	}
	stored, ok, err := repo.GetExchange(ctx, "team", "owner", pending.ID)
	if err != nil || !ok || stored.WireEnvelopeB64 != "" || stored.ApprovedAt != nil || stored.Status != trustnet.ExchangeStatusPendingOwnerApproval {
		t.Fatalf("unexpected disclosure: %v", err)
	}
}
