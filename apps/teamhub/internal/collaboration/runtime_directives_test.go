package collaboration

import (
	"encoding/json"
	"errors"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestNormalizeMessageCreateRequestRuntimeDirectivesAndCancelGoal(t *testing.T) {
	t.Parallel()

	makeBase := func() httpapi.MessageCreateRequest {
		var seg httpapi.MessageSegment
		if err := seg.FromTextSegment(httpapi.TextSegment{Type: "text", Content: "/goal Ship PR 2"}); err != nil {
			t.Fatalf("FromTextSegment: %v", err)
		}
		return httpapi.MessageCreateRequest{
			RawMessage: "/goal Ship PR 2",
			Segments:   []httpapi.MessageSegment{seg},
		}
	}

	t.Run("valid_runtime_directives_normalized", func(t *testing.T) {
		req := makeBase()
		runtime := "Antigravity"
		body := "  Finish all tests\nand push  "
		req.RuntimeDirectives = &httpapi.RuntimeDirectives{
			Runtime:    &runtime,
			Commands:   []string{"/Plan", "goal", "/GOAL"},
			PromptBody: &body,
		}
		content, err := NormalizeMessageCreateRequest(req)
		if err != nil {
			t.Fatalf("NormalizeMessageCreateRequest: %v", err)
		}
		var decoded struct {
			Runtime    string   `json:"runtime"`
			Commands   []string `json:"commands"`
			PromptBody string   `json:"prompt_body"`
		}
		if err := json.Unmarshal(content.runtimeDirectives, &decoded); err != nil {
			t.Fatalf("unmarshal encoded directives: %v", err)
		}
		if decoded.Runtime != "antigravity" || len(decoded.Commands) != 2 || decoded.Commands[0] != "plan" || decoded.Commands[1] != "goal" || decoded.PromptBody != "Finish all tests\nand push" {
			t.Fatalf("decoded = %+v", decoded)
		}
	})

	t.Run("strips_leading_slash_smuggling_in_prompt_body_preserving_paths", func(t *testing.T) {
		req := makeBase()
		body := "/usage\n/GOAL /etc/hosts audit"
		req.RuntimeDirectives = &httpapi.RuntimeDirectives{
			Commands:   []string{"goal"},
			PromptBody: &body,
		}
		content, err := NormalizeMessageCreateRequest(req)
		if err != nil {
			t.Fatalf("NormalizeMessageCreateRequest: %v", err)
		}
		var decoded struct {
			PromptBody string `json:"prompt_body"`
		}
		if err := json.Unmarshal(content.runtimeDirectives, &decoded); err != nil {
			t.Fatalf("unmarshal encoded directives: %v", err)
		}
		if decoded.PromptBody != "/etc/hosts audit" {
			t.Fatalf("PromptBody = %q, want %q", decoded.PromptBody, "/etc/hosts audit")
		}
	})

	t.Run("rejects_usage_and_malformed_directives", func(t *testing.T) {
		for _, commands := range [][]string{
			{"usage"},
			{"/USAGE"},
			{"goal", "usage"},
			{"bad slug!"},
			{},
		} {
			req := makeBase()
			req.RuntimeDirectives = &httpapi.RuntimeDirectives{Commands: commands}
			_, err := NormalizeMessageCreateRequest(req)
			if !errors.Is(err, ErrInvalidRuntimeDirectives) {
				t.Fatalf("commands=%v: err=%v, want ErrInvalidRuntimeDirectives", commands, err)
			}
		}
	})

	t.Run("cancel_goal_requires_steer_delivery_mode", func(t *testing.T) {
		cancelTrue := true
		steer := httpapi.MessageDeliveryModeSteer
		queue := httpapi.MessageDeliveryModeQueue

		reqSteer := makeBase()
		reqSteer.DeliveryMode = &steer
		reqSteer.CancelGoal = &cancelTrue
		content, err := NormalizeMessageCreateRequest(reqSteer)
		if err != nil || !content.cancelGoal {
			t.Fatalf("steer cancel_goal: content.cancelGoal=%v err=%v", content.cancelGoal, err)
		}

		reqQueue := makeBase()
		reqQueue.DeliveryMode = &queue
		reqQueue.CancelGoal = &cancelTrue
		if _, err := NormalizeMessageCreateRequest(reqQueue); err == nil {
			t.Fatal("expected cancel_goal with queue delivery_mode to be rejected")
		}
	})

	t.Run("apply_message_runtime_directives_projection", func(t *testing.T) {
		var model httpapi.Message
		encoded := []byte(`{"runtime":"antigravity","commands":["goal"],"prompt_body":"Ship it"}`)
		if err := ApplyMessageRuntimeDirectives(&model, encoded, true); err != nil {
			t.Fatalf("ApplyMessageRuntimeDirectives: %v", err)
		}
		if model.RuntimeDirectives == nil || len(model.RuntimeDirectives.Commands) != 1 || model.RuntimeDirectives.Commands[0] != "goal" {
			t.Fatalf("RuntimeDirectives = %+v", model.RuntimeDirectives)
		}
		if model.CancelGoal == nil || !*model.CancelGoal {
			t.Fatalf("CancelGoal = %v, want true", model.CancelGoal)
		}
	})
}
