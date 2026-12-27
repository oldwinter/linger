package daemon

import (
	"context"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

func TestLocalMediaServiceRegistersONNXAdapterWithMemoryArbiter(t *testing.T) {
	t.Run("DefaultONNXRegisteredAutomaticallyAndUnregistersOnClose", func(t *testing.T) {
		arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
		})
		svc, err := NewLocalMediaService(LocalMediaOptions{
			Arbiter:        arb,
			StateDirectory: t.TempDir(),
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		if svc.Arbiter() != arb {
			t.Fatalf("svc.Arbiter() = %p, want %p", svc.Arbiter(), arb)
		}
		if svc.onnx == nil || svc.onnx.Arbiter() != arb {
			t.Fatalf("expected default ONNXAdapter attached to arbiter %p, got %v", arb, svc.onnx)
		}

		// Close must unregister ONNXAdapter cleanly without racing with arbiter close.
		if err := svc.Close(context.Background()); err != nil {
			t.Fatalf("svc.Close: %v", err)
		}
		if svc.onnx.Arbiter() != nil {
			t.Fatal("expected ONNXAdapter detached from arbiter after Close")
		}
	})

	t.Run("ExplicitONNXAdapterAttachedToSharedArbiter", func(t *testing.T) {
		arb := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes: 24 << 30,
			PinnedBytes:          multimodal.DefaultPinnedReserveBytes,
		})
		customONNX, err := multimodal.NewONNXAdapter(multimodal.ONNXConfig{
			StateDirectory: t.TempDir(),
		})
		if err != nil {
			t.Fatalf("NewONNXAdapter: %v", err)
		}
		svc, err := NewLocalMediaService(LocalMediaOptions{
			Arbiter:        arb,
			ONNX:           customONNX,
			StateDirectory: t.TempDir(),
		})
		if err != nil {
			t.Fatalf("NewLocalMediaService: %v", err)
		}
		defer func() { _ = svc.Close(context.Background()) }()

		if customONNX.Arbiter() != arb {
			t.Fatalf("expected injected ONNXAdapter attached to arbiter %p, got %p", arb, customONNX.Arbiter())
		}
		// Idle ONNX adds zero overhead and zero resident bytes.
		st, ok := svc.ArbiterStatus()
		if !ok {
			t.Fatal("expected ArbiterStatus ok=true")
		}
		if st.ONNXResidentBytes != 0 {
			t.Fatalf("expected idle ONNXResidentBytes=0, got %d", st.ONNXResidentBytes)
		}
	})

	t.Run("ResolveDefaultLocalMediaWiresSharedArbiterAndONNXWithoutMain", func(t *testing.T) {
		svc := resolveDefaultLocalMedia(nil, t.TempDir(), nil)
		if svc == nil {
			t.Fatal("expected resolveDefaultLocalMedia to build LocalMediaService")
		}
		defer func() { _ = svc.Close(context.Background()) }()

		if svc.Arbiter() == nil {
			t.Fatal("expected non-nil arbiter on default LocalMediaService")
		}
		if svc.onnx == nil || svc.onnx.Arbiter() != svc.Arbiter() {
			t.Fatalf("expected default LocalMediaService ONNXAdapter attached to its arbiter %p", svc.Arbiter())
		}
	})
}
