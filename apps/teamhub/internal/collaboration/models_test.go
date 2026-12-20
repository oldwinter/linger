package collaboration

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestMessageModelCarriesRoomSequence(t *testing.T) {
	model, err := messageModel(
		"message_1", "tenant_1", "room_1", pgtype.Int8{Int64: 7, Valid: true},
		"hello", []byte(`[{"type":"text","content":"hello"}]`), "conversation", "queue",
		pgtype.Text{}, pgtype.Text{}, pgtype.Text{}, pgtype.Text{}, false,
		pgtype.Timestamptz{Time: time.Date(2026, 10, 22, 10, 0, 0, 0, time.UTC), Valid: true},
		store.Actor{ID: "actor_1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if model.RoomSeq == nil || *model.RoomSeq != 7 {
		t.Fatalf("room_seq=%v want=7", model.RoomSeq)
	}
	if model.DeliveryMode == nil || *model.DeliveryMode != httpapi.MessageDeliveryModeQueue {
		t.Fatalf("delivery_mode=%v want=queue", model.DeliveryMode)
	}
}

func TestMessageModelOmitsAnUnknownRoomSequence(t *testing.T) {
	model, err := messageModel(
		"message_1", "tenant_1", "room_1", pgtype.Int8{},
		"hello", []byte(`[{"type":"text","content":"hello"}]`), "conversation", "steer",
		pgtype.Text{}, pgtype.Text{}, pgtype.Text{}, pgtype.Text{}, true,
		pgtype.Timestamptz{Time: time.Date(2026, 10, 22, 10, 0, 0, 0, time.UTC), Valid: true},
		store.Actor{ID: "actor_1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if model.MentionEveryone == nil || !*model.MentionEveryone {
		t.Fatalf("mention_everyone=%v want=true", model.MentionEveryone)
	}
	if model.RoomSeq != nil {
		t.Fatalf("room_seq=%v want nil", model.RoomSeq)
	}
	if model.DeliveryMode == nil || *model.DeliveryMode != httpapi.MessageDeliveryModeSteer {
		t.Fatalf("delivery_mode=%v want=steer", model.DeliveryMode)
	}
}

func TestNormalizeMessageCreateRequestDeliveryMode(t *testing.T) {
	segment := httpapi.MessageSegment{}
	if err := segment.FromTextSegment(httpapi.TextSegment{Type: "text", Content: "hi"}); err != nil {
		t.Fatal(err)
	}
	content, err := NormalizeMessageCreateRequest(httpapi.MessageCreateRequest{
		RawMessage: "hi", Segments: []httpapi.MessageSegment{segment},
	})
	if err != nil {
		t.Fatalf("default delivery_mode failed: %v", err)
	}
	if content.deliveryMode != "queue" {
		t.Fatalf("default delivery_mode=%q want queue", content.deliveryMode)
	}
	steer := httpapi.MessageDeliveryModeSteer
	content, err = NormalizeMessageCreateRequest(httpapi.MessageCreateRequest{
		RawMessage: "hi", Segments: []httpapi.MessageSegment{segment}, DeliveryMode: &steer,
	})
	if err != nil {
		t.Fatalf("steer delivery_mode failed: %v", err)
	}
	if content.deliveryMode != "steer" {
		t.Fatalf("steer delivery_mode=%q want steer", content.deliveryMode)
	}
	invalid := httpapi.MessageDeliveryMode("urgent")
	if _, err := NormalizeMessageCreateRequest(httpapi.MessageCreateRequest{
		RawMessage: "hi", Segments: []httpapi.MessageSegment{segment}, DeliveryMode: &invalid,
	}); err == nil {
		t.Fatal("expected invalid delivery_mode to be rejected")
	}
}
