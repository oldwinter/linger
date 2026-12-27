package privacy

import (
	"context"
	"testing"
)

func TestRequestOriginContext(t *testing.T) {
	t.Parallel()

	if _, ok := RequestOriginFromContext(context.Background()); ok {
		t.Fatal("empty context must not return an origin")
	}

	unverified := WithRequestOrigin(context.Background(), RequestOrigin{
		RoomID:   "room-dm-codex",
		RunID:    "run-1",
		TaskID:   "op-1",
		Verified: false,
	})
	if _, ok := RequestOriginFromContext(unverified); ok {
		t.Fatal("unverified origin must be rejected fail-closed")
	}

	blankVerified := WithRequestOrigin(context.Background(), RequestOrigin{
		RoomID:   "   ",
		RunID:    "\t",
		TaskID:   "",
		Verified: true,
	})
	if _, ok := RequestOriginFromContext(blankVerified); ok {
		t.Fatal("blank verified origin must be rejected fail-closed")
	}

	valid := WithRequestOrigin(context.Background(), RequestOrigin{
		RoomID:   " room-dm-codex ",
		RunID:    " run-1 ",
		TaskID:   " op-1 ",
		Verified: true,
	})
	got, ok := RequestOriginFromContext(valid)
	if !ok {
		t.Fatal("expected valid origin from context")
	}
	if !got.Verified || got.RoomID != "room-dm-codex" || got.RunID != "run-1" || got.TaskID != "op-1" {
		t.Fatalf("unexpected origin: %+v", got)
	}
}
