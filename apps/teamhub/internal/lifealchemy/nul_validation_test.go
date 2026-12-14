package lifealchemy

import (
	"context"
	"errors"
	"testing"
)

func TestLifeAlchemyRejectsNULIDs(t *testing.T) {
	t.Parallel()

	var svc Service
	note := "clean reflection"
	if _, err := svc.UpdateTicket(context.Background(), "t1", "a1", "ticket_\x00bad", UpdateTicketInput{
		FlippedNote: &note,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("UpdateTicket NUL ticketID err=%v, want ErrInvalidInput", err)
	}
	if _, err := svc.ApplyUndercurrentAction(context.Background(), "t1", "a1", "exp_\x00bad", UndercurrentActionInput{
		Action: "mute",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ApplyUndercurrentAction NUL experimentID err=%v, want ErrInvalidInput", err)
	}
	if _, err := svc.RecordFlashbackAction(context.Background(), "t1", "a1", FlashbackActionInput{
		SourceRef: "pocket\x00ref",
		Action:    FlashbackActionSkip,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RecordFlashbackAction NUL sourceRef err=%v, want ErrInvalidInput", err)
	}
}
