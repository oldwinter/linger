package native

import (
	"bytes"
	"encoding/json"
	"io"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
)

func tokenCountPrompt(c TokenCount) int64 {
	return max(c.Input, 0) + max(c.CacheRead, 0) + max(c.CacheWrite, 0)
}

// tokenCountExceedsContextWindow reports whether counts exceed contextWindow
// beyond normal binary/decimal window and completion-output tolerances,
// indicating a multi-step cumulative turn total rather than single-step occupancy.
func tokenCountExceedsContextWindow(c TokenCount, contextWindow int64) bool {
	if contextWindow <= 0 {
		return false
	}
	prompt := tokenCountPrompt(c)
	total := prompt + max(c.Output, 0)
	promptLimit := contextWindow + max(contextWindow/20, 4096)
	totalLimit := contextWindow + max(contextWindow/5, 16384)
	return prompt > promptLimit || total > totalLimit
}

// acpPromptUsageMatchesSingleStep reports whether an ACP session/prompt
// response's usage can safely represent latest single-step context occupancy
// rather than a multi-step cumulative sum across tool calls.
func acpPromptUsageMatchesSingleStep(promptCount TokenCount, observedUsed int64, toolCalls int, contextWindow int64) bool {
	if tokenCountExceedsContextWindow(promptCount, contextWindow) {
		return false
	}
	rpcPrompt := tokenCountPrompt(promptCount)
	if observedUsed > 0 {
		slack := max(observedUsed/5, 2048)
		if rpcPrompt > observedUsed+slack {
			return false
		}
		if toolCalls > 0 && rpcPrompt > observedUsed {
			return false
		}
		return true
	}
	return toolCalls == 0
}

type antigravityTranscriptStep struct {
	Model     string
	Usage     TokenCount
	CreatedAt time.Time
}

type antigravityTurnTranscriptScan struct {
	Checkpoints int64
	Steps       []antigravityTranscriptStep
}

func mayContainAntigravityTurnMetric(line []byte) bool {
	return bytes.Contains(line, []byte("CHECKPOINT")) || bytes.Contains(line, []byte("PLANNER_RESPONSE"))
}

// scanAntigravityTurnTranscript reads the bounded delta of an Antigravity
// session transcript since startOffset, collecting both CHECKPOINT compactions
// and per-step PLANNER_RESPONSE token counts in a single pass.
func scanAntigravityTurnTranscript(appDataDir, sessionID string, startOffset int64) (antigravityTurnTranscriptScan, int64) {
	file, info, err := runtimehistory.OpenAntigravityTranscript(appDataDir, sessionID)
	if err != nil {
		return antigravityTurnTranscriptScan{}, startOffset
	}
	defer file.Close()
	size := info.Size()
	if size <= 0 {
		return antigravityTurnTranscriptScan{}, 0
	}
	if startOffset < 0 || size < startOffset {
		startOffset = 0
	}
	remaining := size - startOffset
	if remaining <= 0 {
		return antigravityTurnTranscriptScan{}, size
	}
	skipFirstPartialLine := false
	if remaining > antigravityTranscriptMaxScanBytes {
		startOffset = size - antigravityTranscriptMaxScanBytes
		remaining = antigravityTranscriptMaxScanBytes
		skipFirstPartialLine = true
	}
	if startOffset > 0 {
		if _, err := file.Seek(startOffset, io.SeekStart); err != nil {
			return antigravityTurnTranscriptScan{}, startOffset
		}
	}
	var scan antigravityTurnTranscriptScan
	firstLine := true
	_ = forEachBoundedJSONLLine(io.LimitReader(file, remaining), maxBoundedJSONLLineBytes, func(trimmed []byte) bool {
		if skipFirstPartialLine && firstLine {
			firstLine = false
			return true
		}
		firstLine = false
		if !mayContainAntigravityTurnMetric(trimmed) {
			return true
		}
		var entry struct {
			Type             string `json:"type"`
			Status           string `json:"status"`
			Model            string `json:"model"`
			CreatedAt        string `json:"created_at"`
			InputTokens      int64  `json:"input_tokens"`
			CacheReadTokens  int64  `json:"cache_read_tokens"`
			CacheWriteTokens int64  `json:"cache_write_tokens"`
			OutputTokens     int64  `json:"output_tokens"`
			ThinkingTokens   *int64 `json:"thinking_tokens"`
			ThoughtTokens    *int64 `json:"thought_tokens"`
		}
		if json.Unmarshal(trimmed, &entry) != nil {
			return true
		}
		if entry.Status != "" && entry.Status != "DONE" && entry.Status != "CORTEX_STEP_STATUS_DONE" {
			return true
		}
		switch entry.Type {
		case "CHECKPOINT":
			scan.Checkpoints++
		case "PLANNER_RESPONSE":
			out := max(entry.OutputTokens, 0)
			var reasoning int64
			switch {
			case entry.ThinkingTokens != nil:
				reasoning = min(max(*entry.ThinkingTokens, 0), out)
			case entry.ThoughtTokens != nil:
				thought := max(*entry.ThoughtTokens, 0)
				out += thought
				reasoning = thought
			}
			count := TokenCount{
				Input:      max(entry.InputTokens, 0),
				Output:     out,
				CacheRead:  max(entry.CacheReadTokens, 0),
				CacheWrite: max(entry.CacheWriteTokens, 0),
				Reasoning:  reasoning,
			}
			if count == (TokenCount{}) {
				return true
			}
			var createdAt time.Time
			if entry.CreatedAt != "" {
				if ts, parseErr := time.Parse(time.RFC3339Nano, entry.CreatedAt); parseErr == nil {
					createdAt = ts
				}
			}
			scan.Steps = append(scan.Steps, antigravityTranscriptStep{
				Model:     entry.Model,
				Usage:     count,
				CreatedAt: createdAt,
			})
		}
		return true
	})
	return scan, size
}
