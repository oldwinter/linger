package pinnedwidget

import (
	"context"
	"errors"
	"testing"
)

func TestPinnedWidgetRejectsNULAndControlRunes(t *testing.T) {
	t.Parallel()

	svc := NewServiceWithRunner(nil, nil, nil, nil)
	if _, err := svc.Get(context.Background(), "t1", "a1", "pw_\x00bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Get NUL widgetID err=%v, want ErrInvalidInput", err)
	}
	title := "valid"
	if _, err := svc.Update(context.Background(), "t1", "a1", "pw_\x00bad", UpdateInput{Title: &title}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Update NUL widgetID err=%v, want ErrInvalidInput", err)
	}
	if err := svc.Delete(context.Background(), "t1", "a1", "pw_\x00bad", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Delete NUL widgetID err=%v, want ErrInvalidInput", err)
	}

	if err := ValidateCreateInput(CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "bad\x00title",
		HTMLFragment:    "<div>ok</div>",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ValidateCreateInput NUL title err=%v, want ErrInvalidInput", err)
	}
	if err := ValidateCreateInput(CreateInput{
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "ok title",
		HTMLFragment:    "<div>bad\x00html</div>",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ValidateCreateInput NUL html err=%v, want ErrInvalidInput", err)
	}
	if err := ValidateCreateInput(CreateInput{
		SourceRoomID:    "room_\x001",
		SourceMessageID: "msg_1",
		Title:           "ok title",
		HTMLFragment:    "<div>ok</div>",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ValidateCreateInput NUL source_room_id err=%v, want ErrInvalidInput", err)
	}
}
