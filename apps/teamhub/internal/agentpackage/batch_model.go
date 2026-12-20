package agentpackage

import (
	"context"
	"errors"
	"slices"
	"strings"
)

var (
	// ErrCompletionRejected reports a definite rejection from the selected model.
	ErrCompletionRejected = errors.New("local model rejected the request")
	// ErrBatchModelMissing reports that the selected model is no longer available.
	ErrBatchModelMissing = errors.New("selected local model is unavailable")
)

// BatchModels bypasses the preview discovery cache. Defaults and routing aliases
// cannot stand for a specific model chosen by the Sponsor.
func (c *LoopbackCompleter) BatchModels(ctx context.Context) []string {
	if c == nil {
		return []string{}
	}
	endpoint, key, _ := c.resolveRuntimeTarget()
	return c.batchModels(ctx, endpoint, key)
}

func (c *LoopbackCompleter) batchModels(ctx context.Context, endpoint, key string) []string {
	models, err := c.readLoopbackModels(ctx, endpoint, key)
	if err != nil {
		return []string{}
	}
	return slices.DeleteFunc(models, func(id string) bool {
		return len(id) > 256 || strings.EqualFold(id, "auto") || strings.EqualFold(id, "default") || omlxNonChatModelPattern.MatchString(id)
	})
}

// CompleteBatchRow uses the same endpoint and wire ID for discovery and
// generation. It never enters preview's alias resolution or retry path.
func (c *LoopbackCompleter) CompleteBatchRow(ctx context.Context, model, instructions, prompt string) (string, error) {
	endpoint, key, _ := c.resolveRuntimeTarget()
	if !slices.Contains(c.batchModels(ctx, endpoint, key), model) {
		return "", ErrBatchModelMissing
	}
	req := PreviewCompletionRequest{
		SystemPrompt: "Process a single table row. Return only the requested text. No tools, external actions or conversation history are available.\n" + truncateRunes(instructions, MaxPreviewSoulRunes),
		Messages:     []PreviewMessage{{Role: "user", Content: prompt}},
	}
	return c.completeAt(ctx, req, strictTextTarget(endpoint, key, model))
}
