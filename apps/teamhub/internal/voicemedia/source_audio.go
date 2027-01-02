package voicemedia

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func (s *Service) saveSourceAudio(ctx context.Context, job store.GetVoiceMediaMaterializationContextRow) (store.CaptureMediaOutput, error) {
	if existing, err := s.queries.GetVoiceSourceAudio(ctx, job.CaptureSessionID); err == nil && existing.DocumentVersionID.Valid {
		return existing, nil
	}
	media, err := s.Materialize(ctx, MaterializeRequest{AccountID: job.AccountID.String, CaptureSessionID: job.CaptureSessionID,
		FromMS: job.StartOffsetMs, ThroughMS: job.EndOffsetMs, Purpose: "source"})
	if err != nil {
		return store.CaptureMediaOutput{}, err
	}
	digest, err := hex.DecodeString(media.SHA256)
	if err != nil || len(digest) != sha256.Size {
		return store.CaptureMediaOutput{}, errors.New("invalid source audio digest")
	}
	var hash [sha256.Size]byte
	copy(hash[:], digest)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return store.CaptureMediaOutput{}, err
	}
	defer tx.Rollback(ctx)
	q := s.queries.WithTx(tx)
	output, err := q.GetVoiceSourceAudio(ctx, job.CaptureSessionID)
	if err != nil {
		return store.CaptureMediaOutput{}, err
	}
	version, err := s.documents.CreateStoredRoomUploadTx(ctx, tx, document.StoredRoomUploadInput{
		AccountID: job.AccountID.String, RoomID: job.RoomID, CommandID: "voice-source:" + job.CaptureSessionID,
		Filename: "original-recording.m4a", RepresentationFormat: "m4a", MediaType: "audio/mp4",
		Object: artifactstore.Object{Key: media.ObjectKey, Size: media.SizeBytes, SHA256: hash},
	})
	if err != nil {
		return store.CaptureMediaOutput{}, err
	}
	output, err = q.AttachCaptureMediaOutputDocument(ctx, store.AttachCaptureMediaOutputDocumentParams{
		ID: output.ID, DocumentID: pgtype.Text{String: version.DocumentID, Valid: true}, DocumentVersionID: pgtype.Text{String: version.ID, Valid: true}})
	if err != nil {
		return store.CaptureMediaOutput{}, err
	}
	capture, err := q.AttachVoiceSourceAudio(ctx, store.AttachVoiceSourceAudioParams{ID: job.CaptureSessionID,
		SourceAudioDocumentID: pgtype.Text{String: version.DocumentID, Valid: true}, SourceAudioDocumentVersionID: pgtype.Text{String: version.ID, Valid: true}})
	if err != nil {
		return store.CaptureMediaOutput{}, err
	}
	if err = roomevent.AppendCaptureSessionChanged(ctx, q, capture.TenantID, capture.RoomID, capture.CreatedByActorID, capture.ID, capture.Status); err != nil {
		return store.CaptureMediaOutput{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return store.CaptureMediaOutput{}, err
	}
	return output, nil
}

type recoveryAudio struct {
	file      *os.File
	directory string
}

func (a *recoveryAudio) close() {
	if a == nil {
		return
	}
	if a.file != nil {
		_ = a.file.Close()
	}
	if a.directory != "" {
		_ = os.RemoveAll(a.directory)
	}
}

type recoveryAudioProvider interface {
	openRecoveryAudio(context.Context, store.CaptureMediaOutput) (*recoveryAudio, error)
}

const maxRecoveryPCMBytes int64 = 1 << 30

// ErrDecodedPCMExceedsLimit reports that ffmpeg decoded PCM exceeded the caller's byte cap.
var ErrDecodedPCMExceedsLimit = errors.New("decoded pcm exceeds maximum byte limit")

func (m *HLSMaterializer) openRecoveryAudio(ctx context.Context, source store.CaptureMediaOutput) (_ *recoveryAudio, resultErr error) {
	directory, err := os.MkdirTemp("", ".voice-recovery-*")
	if err != nil {
		return nil, err
	}
	defer func() {
		if resultErr != nil {
			_ = os.RemoveAll(directory)
		}
	}()
	input := filepath.Join(directory, "source.m4a")
	if err = m.downloadOutput(ctx, source, input); err != nil {
		return nil, err
	}
	return m.decodeRecoveryAudio(ctx, directory, input)
}

// decodeRecoveryAudio decodes input to the 16 kHz mono PCM that every
// transcriber reads. Its options apply to the output. The result owns directory.
func (m *HLSMaterializer) decodeRecoveryAudio(ctx context.Context, directory, input string, options ...string) (*recoveryAudio, error) {
	output := filepath.Join(directory, "source.pcm")
	ffmpeg, err := m.resolveFFmpeg()
	if err != nil {
		return nil, err
	}
	// A playlist would make ffmpeg read other files or addresses.
	args := append([]string{
		"-hide_banner", "-loglevel", "error",
		"-protocol_whitelist", "file", "-format_whitelist", "aac,amr,flac,matroska,mov,mp3,ogg,wav",
		"-i", input, "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16le",
	}, options...)
	if _, err := DecodeFFmpegBoundedPCMToFile(
		ctx, ffmpeg, output, maxRecoveryPCMBytes, materializationTimeout,
		args...,
	); err != nil {
		return nil, fmt.Errorf("decode recovery audio: %w", err)
	}
	file, err := os.Open(output)
	if err != nil {
		return nil, err
	}
	return &recoveryAudio{file: file, directory: directory}, nil
}

// DecodeFFmpegBoundedPCMToFile streams ffmpeg PCM output through pipe:1 while
// enforcing a strict maxPCMBytes cap before bytes reach disk, killing and
// reaping ffmpeg immediately on overflow so decompression bombs cannot exhaust
// disk space or leave behind partial files.
func DecodeFFmpegBoundedPCMToFile(
	ctx context.Context,
	ffmpegPath, outPath string,
	maxPCMBytes int64,
	timeout time.Duration,
	args ...string,
) (int64, error) {
	if maxPCMBytes < 0 {
		return 0, fmt.Errorf("%w (%d bytes)", ErrDecodedPCMExceedsLimit, maxPCMBytes)
	}
	cmdCtx, cancel := withFallbackTimeout(ctx, timeout)
	defer cancel()

	fullArgs := make([]string, 0, len(args)+1)
	fullArgs = append(fullArgs, args...)
	fullArgs = append(fullArgs, "pipe:1")

	command := newCommandContext(cmdCtx, ffmpegPath, fullArgs...)
	command.WaitDelay = voiceMediaCmdWaitDelay
	stderr := &limitedOutputBuffer{limit: maxFFmpegOutputBytes}
	command.Stderr = stderr
	stdout, err := command.StdoutPipe()
	if err != nil {
		return 0, fmt.Errorf("create ffmpeg stdout pipe: %w", err)
	}
	if err := command.Start(); err != nil {
		return 0, fmt.Errorf("start ffmpeg: %w", err)
	}
	killAndReap := func() {
		cancel()
		if command.Process != nil {
			_ = command.Process.Kill()
		}
		_ = stdout.Close()
		_ = command.Wait()
	}
	outFile, err := os.Create(outPath)
	if err != nil {
		killAndReap()
		return 0, err
	}
	written, copyErr := io.Copy(outFile, io.LimitReader(stdout, maxPCMBytes))
	overflow := false
	if copyErr == nil && written == maxPCMBytes {
		var probe [1]byte
		n, probeErr := stdout.Read(probe[:])
		if n > 0 {
			overflow = true
		} else if probeErr != nil && !errors.Is(probeErr, io.EOF) {
			copyErr = probeErr
		}
	}
	closeErr := outFile.Close()
	if overflow {
		killAndReap()
		_ = os.Remove(outPath)
		return 0, fmt.Errorf("%w (%d bytes)", ErrDecodedPCMExceedsLimit, maxPCMBytes)
	}
	if copyErr != nil {
		killAndReap()
		_ = os.Remove(outPath)
		return 0, fmt.Errorf("read ffmpeg pcm stream: %w", copyErr)
	}
	if cmdErr := command.Wait(); cmdErr != nil {
		_ = os.Remove(outPath)
		if msg := strings.TrimSpace(string(stderr.Bytes())); msg != "" {
			return 0, fmt.Errorf("ffmpeg pcm decode: %w: %s", cmdErr, msg)
		}
		return 0, fmt.Errorf("ffmpeg pcm decode: %w", cmdErr)
	}
	if closeErr != nil {
		_ = os.Remove(outPath)
		return 0, closeErr
	}
	return written, nil
}
