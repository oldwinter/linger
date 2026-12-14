package reminder

import (
	"context"
	"errors"
	"testing"
)

func TestRoutineAndWatchPRRejectsNULBytes(t *testing.T) {
	t.Parallel()

	if _, err := normalizeName("bad\x00routine"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeName NUL err=%v, want ErrInvalid", err)
	}
	if _, err := normalizePrompt("bad\x00instruction"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizePrompt NUL err=%v, want ErrInvalid", err)
	}
	if _, err := EncodeWatchPRInstruction("watch\x00pr", WatchPRState{PRSubject: "org/repo#1"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("EncodeWatchPRInstruction NUL err=%v, want ErrInvalid", err)
	}

	svc := New(nil)
	if _, err := svc.normalizeWatchPRUpsertInput(WatchPRUpsertInput{
		PR:   "org/repo#42",
		Name: "watch\x00name",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeWatchPRUpsertInput NUL name err=%v, want ErrInvalid", err)
	}
	if _, err := svc.normalizeWatchPRUpsertInput(WatchPRUpsertInput{
		PR:          "org/repo#42",
		Instruction: "watch\x00instruction",
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("normalizeWatchPRUpsertInput NUL instruction err=%v, want ErrInvalid", err)
	}
	if _, err := svc.Get(context.Background(), Authority{TenantID: "t1", RoomID: "r1"}, "rt_\x00bad"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("Service.Get NUL routineID err=%v, want ErrInvalid", err)
	}
}

func TestTrackingItemsRejectNULBytes(t *testing.T) {
	t.Parallel()

	valid := TrackingFields{
		Kind:           "todo",
		Content:        "Follow up with Alice",
		SourceRef:      "room_1/msg_1",
		SourceDate:     "2026-12-15",
		SourceTimezone: "UTC",
	}
	if err := validateTrackingFields(valid); err != nil {
		t.Fatalf("valid tracking fields rejected: %v", err)
	}

	badContent := valid
	badContent.Content = "bad\x00content"
	if err := validateTrackingFields(badContent); !errors.Is(err, ErrTrackingInvalid) {
		t.Fatalf("NUL content err=%v, want ErrTrackingInvalid", err)
	}

	badSourceRef := valid
	badSourceRef.SourceRef = "room_\x001"
	if err := validateTrackingFields(badSourceRef); !errors.Is(err, ErrTrackingInvalid) {
		t.Fatalf("NUL source_ref err=%v, want ErrTrackingInvalid", err)
	}

	badDueText := "next\x00week"
	withBadDue := valid
	withBadDue.DueText = &badDueText
	if err := validateTrackingFields(withBadDue); !errors.Is(err, ErrTrackingInvalid) {
		t.Fatalf("NUL due_text err=%v, want ErrTrackingInvalid", err)
	}

	svc := NewTrackingService(nil)
	owner := TrackingOwner{TenantID: "t1", ActorID: "a1"}
	if _, err := svc.List(context.Background(), owner, "ti_\x00cursor", 10, false); !errors.Is(err, ErrTrackingInvalid) {
		t.Fatalf("TrackingService.List NUL cursor err=%v, want ErrTrackingInvalid", err)
	}
	if _, err := svc.Apply(context.Background(), owner, TrackingChanges{
		Create: []TrackingCreate{{TrackingFields: badContent, IdempotencyKey: "k1"}},
	}); !errors.Is(err, ErrTrackingInvalid) {
		t.Fatalf("TrackingService.Apply NUL content err=%v, want ErrTrackingInvalid", err)
	}
	if _, err := svc.Done(context.Background(), owner, TrackingVersion{ID: "ti_\x00id", ExpectedRevision: 1}); !errors.Is(err, ErrTrackingInvalid) {
		t.Fatalf("TrackingService.Done NUL id err=%v, want ErrTrackingInvalid", err)
	}
}
