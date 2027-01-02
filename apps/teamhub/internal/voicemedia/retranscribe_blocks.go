package voicemedia

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

// TranscribeArchivePCMReader transcribes a 16 kHz mono signed 16-bit PCM stream
// of arbitrary length using bounded recovery blocks (<= 25s for local ASR,
// <= 55s + 2s overlap for cloud ASR — strictly within both providers' 60s cap)
// with absolute segment-local timeline offsets, overlap reconciliation, and
// boundary repair.
func TranscribeArchivePCMReader(
	ctx context.Context,
	audio io.ReaderAt,
	totalBytes int64,
	asr voicetranscription.ArchiveTranscriber,
	local bool,
) ([]voicetranscription.StreamingResult, error) {
	if asr == nil {
		return nil, voicetranscription.ErrProviderNotConfigured
	}
	if audio == nil || totalBytes < 0 || totalBytes%2 != 0 {
		return nil, voicetranscription.ErrInvalidInput
	}
	if totalBytes < 32 {
		return []voicetranscription.StreamingResult{}, nil
	}
	totalMS := totalBytes / 32
	blockOpts := defaultRecoveryBlockOptions
	if local {
		blockOpts = localRecoveryBlockOptions
	}

	var blocks []recoveryBlock
	var merged []voicetranscription.StreamingResult
	transcribe := func(ctx context.Context, cursor, _ int64) (recoveryBlock, error) {
		return transcribeNextRecoveryBlockWithOptions(ctx, audio, asr, cursor, totalMS, blockOpts)
	}
	commit := func(ctx context.Context, block recoveryBlock) error {
		next, err := mergeRecoveryBlocks(merged, []recoveryBlock{block})
		if err != nil {
			if !errors.Is(err, errRecoverySpliceConflict) || len(blocks) == 0 || blocks[len(blocks)-1].End != block.Start {
				return err
			}
			prefix, prefixErr := mergeRecoveryBlocks(nil, blocks[:len(blocks)-1])
			if prefixErr != nil {
				return prefixErr
			}
			left := blocks[len(blocks)-1]
			replacement, repairErr := repairRecoveryBoundaryWithOptions(
				ctx, audio, asr, prefix, left, block, errors.Is(err, errRecoveryWordTimingRequired), blockOpts,
			)
			if repairErr != nil {
				return repairErr
			}
			blocks = append(blocks[:len(blocks)-1], replacement...)
			merged, err = mergeRecoveryBlocks(nil, blocks)
			return err
		}
		blocks = append(blocks, block)
		merged = next
		return nil
	}
	if err := runRecoveryBlockPipelineWithOptions(ctx, audio, 0, totalMS, 1, blockOpts, transcribe, commit); err != nil {
		return nil, fmt.Errorf("transcribe archive PCM blocks: %w", err)
	}
	if merged == nil {
		return []voicetranscription.StreamingResult{}, nil
	}
	return merged, nil
}
