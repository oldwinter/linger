package edgemodel

import "context"

// StreamText streams incremental local text generation on EdgeModel using the
// active loopback bridge when allowed by cumulative memory, battery, and thermal
// guardrails, holding an atomic inFlightLeases reservation for the full stream
// lifetime and releasing 100% of reserved bytes on completion, error, or
// mid-stream context cancellation. When no bridge serves req.Model or guardrails
// degrade execution, StreamText falls back to the pure-Go BuiltinEngine.
func (m *EdgeModel) StreamText(ctx context.Context, req TextRequest, onDelta TextStreamCallback) (TextResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return TextResponse{}, err
	}
	if req.Model == "" {
		req.Model = ModelEdgeChat15B
	}
	req = m.prepareRequestWithTemplate(req)

	if bridge, kind, release := m.acquireBridgeForModel(ctx, req.Model); bridge != nil {
		defer release()
		if streamer, ok := bridge.(TextStreamEngine); ok {
			resp, err := streamer.StreamText(ctx, req, onDelta)
			if err != nil {
				return TextResponse{}, err
			}
			if resp.Backend == "" {
				resp.Backend = kind
			}
			return resp, nil
		}
		// Compatibility adapter for custom Engine implementations without StreamText.
		resp, err := bridge.GenerateText(ctx, req)
		if err != nil {
			return TextResponse{}, err
		}
		if resp.Backend == "" {
			resp.Backend = kind
		}
		if onDelta != nil {
			if err := onDelta(TextStreamDelta{
				Delta:        resp.Text,
				FinishReason: "stop",
				Model:        resp.Model,
				Backend:      resp.Backend,
				Done:         true,
			}); err != nil {
				return TextResponse{}, err
			}
		}
		return resp, nil
	}

	if err := ctx.Err(); err != nil {
		return TextResponse{}, err
	}
	return m.builtin.StreamText(ctx, req, onDelta)
}

// GenerateText runs non-streaming local text generation on EdgeModel with
// automatic model-family chat template preparation, atomic bridge memory lease
// reservation, and pure-Go BuiltinEngine fallback when offline or throttled.
func (m *EdgeModel) GenerateText(ctx context.Context, req TextRequest) (TextResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return TextResponse{}, err
	}
	if req.Model == "" {
		req.Model = ModelEdgeChat15B
	}
	req = m.prepareRequestWithTemplate(req)

	if bridge, kind, release := m.acquireBridgeForModel(ctx, req.Model); bridge != nil {
		defer release()
		resp, err := bridge.GenerateText(ctx, req)
		if err != nil {
			return TextResponse{}, err
		}
		if resp.Backend == "" {
			resp.Backend = kind
		}
		return resp, nil
	}

	if err := ctx.Err(); err != nil {
		return TextResponse{}, err
	}
	return m.builtin.GenerateText(ctx, req)
}
