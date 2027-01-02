package voicemedia

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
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

// ErrUnsupportedAudioContainer reports that an audio input failed single-file
// container magic verification or matched a disallowed playlist/script format.
var ErrUnsupportedAudioContainer = errors.New("unsupported or disallowed audio container")

const audioContainerSniffBytes = 4096

// SingleFileAudioContainer identifies an allowed single-file audio container
// verified from leading magic bytes.
type SingleFileAudioContainer struct {
	Demuxer    string
	Streamable bool
}

var disallowedAudioScriptPrefixes = []string{
	"#extm3u",
	"#ext-x-",
	"ffconcat",
	"file://",
	"http://",
	"https://",
	"rtsp://",
	"rtmp://",
	"rtp://",
	"udp://",
	"tcp://",
	"data:",
	"subfile:",
	"concat:",
	"crypto:",
	"<!doctype",
	"<html",
	"<?xml",
	"<mpd",
	"<smil",
	"<asx",
	"[playlist]",
}

func hasDisallowedAudioScriptPrefix(data []byte) bool {
	trimmed := bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	trimmed = bytes.TrimLeft(trimmed, " \t\r\n")
	if len(trimmed) == 0 {
		return false
	}
	if len(trimmed) > 64 {
		trimmed = trimmed[:64]
	}
	lower := strings.ToLower(string(trimmed))
	for _, prefix := range disallowedAudioScriptPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return strings.HasPrefix(lower, "v=0\n") || strings.HasPrefix(lower, "v=0\r\n")
}

func isAllowedISOBMFFBrand(brand string) bool {
	switch brand {
	case "M4A ", "M4B ", "M4P ", "M4V ",
		"mp41", "mp42", "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
		"qt  ", "3gp4", "3gp5", "3gp6", "3g2a", "3g2b", "f4v ", "avc1":
		return true
	default:
		return false
	}
}

// SniffSingleFileAudioContainer inspects leading audio bytes and returns an
// explicit single-file FFmpeg demuxer allowlist entry, rejecting playlists
// (#EXTM3U), concat scripts, text/URI inputs, and unknown magic fail-closed.
func SniffSingleFileAudioContainer(header []byte) (SingleFileAudioContainer, error) {
	if len(header) < 4 {
		return SingleFileAudioContainer{}, fmt.Errorf("%w: input too short", ErrUnsupportedAudioContainer)
	}
	if hasDisallowedAudioScriptPrefix(header) {
		return SingleFileAudioContainer{}, fmt.Errorf("%w: playlist or script payload is disallowed", ErrUnsupportedAudioContainer)
	}
	if len(header) >= 12 && bytes.Equal(header[0:4], []byte("RIFF")) && bytes.Equal(header[8:12], []byte("WAVE")) {
		if hasDisallowedAudioScriptPrefix(header[12:]) {
			return SingleFileAudioContainer{}, fmt.Errorf("%w: playlist payload hidden inside WAV header", ErrUnsupportedAudioContainer)
		}
		return SingleFileAudioContainer{Demuxer: "wav", Streamable: true}, nil
	}
	if bytes.Equal(header[0:4], []byte("fLaC")) {
		if hasDisallowedAudioScriptPrefix(header[4:]) {
			return SingleFileAudioContainer{}, fmt.Errorf("%w: playlist payload hidden inside FLAC header", ErrUnsupportedAudioContainer)
		}
		return SingleFileAudioContainer{Demuxer: "flac", Streamable: true}, nil
	}
	if bytes.HasPrefix(header, []byte("#!AMR\n")) {
		if hasDisallowedAudioScriptPrefix(header[6:]) {
			return SingleFileAudioContainer{}, fmt.Errorf("%w: playlist payload hidden inside AMR header", ErrUnsupportedAudioContainer)
		}
		return SingleFileAudioContainer{Demuxer: "amr", Streamable: true}, nil
	}
	if bytes.HasPrefix(header, []byte("#!AMR-WB\n")) {
		if hasDisallowedAudioScriptPrefix(header[9:]) {
			return SingleFileAudioContainer{}, fmt.Errorf("%w: playlist payload hidden inside AMR-WB header", ErrUnsupportedAudioContainer)
		}
		return SingleFileAudioContainer{Demuxer: "amr", Streamable: true}, nil
	}
	if len(header) >= 5 && bytes.Equal(header[0:4], []byte("OggS")) && header[4] == 0x00 {
		return SingleFileAudioContainer{Demuxer: "ogg", Streamable: true}, nil
	}
	if bytes.Equal(header[0:4], []byte{0x1A, 0x45, 0xDF, 0xA3}) {
		return SingleFileAudioContainer{Demuxer: "matroska", Streamable: true}, nil
	}
	if len(header) >= 12 && bytes.Equal(header[4:8], []byte("ftyp")) {
		boxSize := binary.BigEndian.Uint32(header[0:4])
		if boxSize < 12 || boxSize > 4096 || !isAllowedISOBMFFBrand(string(header[8:12])) {
			return SingleFileAudioContainer{}, fmt.Errorf("%w: unsupported ISO-BMFF brand or box size", ErrUnsupportedAudioContainer)
		}
		if int(boxSize) < len(header) && hasDisallowedAudioScriptPrefix(header[boxSize:]) {
			return SingleFileAudioContainer{}, fmt.Errorf("%w: playlist payload hidden after ISO-BMFF header", ErrUnsupportedAudioContainer)
		}
		return SingleFileAudioContainer{Demuxer: "mov", Streamable: false}, nil
	}
	if len(header) >= 10 && bytes.Equal(header[0:3], []byte("ID3")) &&
		header[3] >= 2 && header[3] <= 4 && header[4] != 0xFF &&
		(header[6]|header[7]|header[8]|header[9])&0x80 == 0 {
		tagSize := (int(header[6]) << 21) | (int(header[7]) << 14) | (int(header[8]) << 7) | int(header[9])
		bodyOffset := 10 + tagSize
		if header[5]&0x10 != 0 {
			bodyOffset += 10
		}
		if bodyOffset < len(header) && hasDisallowedAudioScriptPrefix(header[bodyOffset:]) {
			return SingleFileAudioContainer{}, fmt.Errorf("%w: playlist payload hidden after ID3 header", ErrUnsupportedAudioContainer)
		}
		return SingleFileAudioContainer{Demuxer: "mp3", Streamable: true}, nil
	}
	if header[0] == 0xFF && (header[1]&0xE0) == 0xE0 &&
		((header[1]>>3)&0x03) != 0x01 && ((header[1]>>1)&0x03) != 0x00 &&
		((header[2]>>4)&0x0F) != 0x0F && ((header[2]>>2)&0x03) != 0x03 {
		return SingleFileAudioContainer{Demuxer: "mp3", Streamable: true}, nil
	}
	if len(header) >= 7 && header[0] == 0xFF && (header[1]&0xF6) == 0xF0 && ((header[2]>>2)&0x0F) <= 12 {
		frameLen := (int(header[3]&0x03) << 11) | (int(header[4]) << 3) | (int(header[5]) >> 5)
		if frameLen >= 7 {
			return SingleFileAudioContainer{Demuxer: "aac", Streamable: true}, nil
		}
	}
	return SingleFileAudioContainer{}, fmt.Errorf("%w: unrecognized audio container magic", ErrUnsupportedAudioContainer)
}

// SniffSingleFileAudioContainerFile reads the leading header of path and
// validates it against the single-file audio container allowlist.
func SniffSingleFileAudioContainerFile(path string) (SingleFileAudioContainer, error) {
	file, err := os.Open(path)
	if err != nil {
		return SingleFileAudioContainer{}, err
	}
	defer file.Close()
	buf := make([]byte, audioContainerSniffBytes)
	n, readErr := io.ReadFull(file, buf)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return SingleFileAudioContainer{}, readErr
	}
	return SniffSingleFileAudioContainer(buf[:n])
}

// BuildHardenedSingleFilePCMDecodeArgs constructs explicit FFmpeg demuxer and
// protocol-locked arguments for decoding a verified single-file audio container
// to 16 kHz mono s16le PCM.
func BuildHardenedSingleFilePCMDecodeArgs(
	container SingleFileAudioContainer,
	inputPath string,
	trimStartMS, trimDurationMS int64,
) ([]string, error) {
	switch container.Demuxer {
	case "wav", "flac", "ogg", "mp3", "aac", "amr", "matroska":
		if !container.Streamable {
			return nil, fmt.Errorf("%w: demuxer %q must stream via pipe:0", ErrUnsupportedAudioContainer, container.Demuxer)
		}
		args := []string{
			"-nostdin", "-hide_banner", "-loglevel", "error",
			"-protocol_whitelist", "pipe",
			"-f", container.Demuxer,
			"-i", "pipe:0",
		}
		if trimDurationMS > 0 {
			args = append(args,
				"-ss", fmt.Sprintf("%.3f", float64(max(int64(0), trimStartMS))/1000.0),
				"-t", fmt.Sprintf("%.3f", float64(trimDurationMS)/1000.0),
			)
		}
		return append(args, "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16le"), nil
	case "mov":
		if container.Streamable || strings.TrimSpace(inputPath) == "" {
			return nil, fmt.Errorf("%w: mov container requires an explicit file path", ErrUnsupportedAudioContainer)
		}
		args := []string{
			"-nostdin", "-hide_banner", "-loglevel", "error",
			"-protocol_whitelist", "file",
			"-enable_drefs", "0", "-use_absolute_path", "0",
			"-f", "mov",
		}
		if trimDurationMS > 0 {
			args = append(args,
				"-ss", fmt.Sprintf("%.3f", float64(max(int64(0), trimStartMS))/1000.0),
				"-t", fmt.Sprintf("%.3f", float64(trimDurationMS)/1000.0),
			)
		}
		return append(args, "-i", inputPath, "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-f", "s16le"), nil
	default:
		return nil, fmt.Errorf("%w: demuxer %q is not allowlisted", ErrUnsupportedAudioContainer, container.Demuxer)
	}
}

// DecodeSingleFileAudioToPCMFile validates inPath against the single-file audio
// container allowlist before spawning ffmpeg with an explicit -f demuxer and
// strict protocol whitelist, streaming bounded 16 kHz mono s16le PCM to outPath.
func DecodeSingleFileAudioToPCMFile(
	ctx context.Context,
	ffmpegPath, inPath, outPath string,
	maxPCMBytes int64,
	timeout time.Duration,
	trimStartMS, trimDurationMS int64,
) (int64, error) {
	return decodeSingleFileAudioToPCMFileWithOptions(
		ctx, ffmpegPath, inPath, outPath, maxPCMBytes, timeout, trimStartMS, trimDurationMS,
	)
}

func decodeSingleFileAudioToPCMFileWithOptions(
	ctx context.Context,
	ffmpegPath, inPath, outPath string,
	maxPCMBytes int64,
	timeout time.Duration,
	trimStartMS, trimDurationMS int64,
	extraOutputArgs ...string,
) (int64, error) {
	container, err := SniffSingleFileAudioContainerFile(inPath)
	if err != nil {
		return 0, err
	}
	args, err := BuildHardenedSingleFilePCMDecodeArgs(container, inPath, trimStartMS, trimDurationMS)
	if err != nil {
		return 0, err
	}
	args = append(args, extraOutputArgs...)
	var stdin io.Reader
	if container.Streamable {
		inFile, openErr := os.Open(inPath)
		if openErr != nil {
			return 0, openErr
		}
		defer inFile.Close()
		stdin = inFile
	}
	return decodeFFmpegBoundedPCMToFileWithStdin(ctx, ffmpegPath, outPath, stdin, maxPCMBytes, timeout, args...)
}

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
	if _, err := decodeSingleFileAudioToPCMFileWithOptions(
		ctx, ffmpeg, input, output, maxRecoveryPCMBytes, materializationTimeout, 0, 0, options...,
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
	return decodeFFmpegBoundedPCMToFileWithStdin(ctx, ffmpegPath, outPath, nil, maxPCMBytes, timeout, args...)
}

func decodeFFmpegBoundedPCMToFileWithStdin(
	ctx context.Context,
	ffmpegPath, outPath string,
	stdin io.Reader,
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
	if stdin != nil {
		command.Stdin = stdin
	}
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
