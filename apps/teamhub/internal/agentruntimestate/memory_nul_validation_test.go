package agentruntimestate

import (
	"context"
	"errors"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestMemoryForgetAndTidyRejectNULBytes(t *testing.T) {
	t.Parallel()

	var svc Service
	if _, err := svc.ForgetMemory(context.Background(), ForgetMemoryInput{
		TenantID:     "t1",
		OwnerActorID: "a1",
		Fact:         "bad\x00fact",
		Scope:        httpapi.MemoryForgetScopeAll,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ForgetMemory NUL fact err=%v, want ErrInvalid", err)
	}
	if _, err := svc.ForgetMemory(context.Background(), ForgetMemoryInput{
		TenantID:     "t1",
		OwnerActorID: "a1",
		Fact:         "clean fact",
		Reason:       "bad\x00reason",
		Scope:        httpapi.MemoryForgetScopeAll,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ForgetMemory NUL reason err=%v, want ErrInvalid", err)
	}
	if _, err := svc.ForgetMemory(context.Background(), ForgetMemoryInput{
		TenantID:      "t1",
		OwnerActorID:  "a1",
		Fact:          "clean fact",
		TargetAgentID: "agent_\x00bad",
		Scope:         httpapi.MemoryForgetScopeAgent,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ForgetMemory NUL target agent err=%v, want ErrInvalid", err)
	}
	if _, err := svc.ResolveMemoryTidyTarget(context.Background(), "t1", "agent_caller", "human_sponsor", "room_1", "agent_\x00target"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ResolveMemoryTidyTarget NUL target err=%v, want ErrInvalid", err)
	}
	if _, err := svc.ResolveMemoryTidyTarget(context.Background(), "t1", "agent_caller", "human_sponsor", "room_\x00bad", "agent_target"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("ResolveMemoryTidyTarget NUL roomID err=%v, want ErrInvalid", err)
	}
}
