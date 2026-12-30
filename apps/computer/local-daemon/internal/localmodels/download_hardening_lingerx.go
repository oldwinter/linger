package localmodels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/artifact"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	defaultKitResponseHeaderTimeout            = 30 * time.Second
	defaultKitDownloadStallTimeout             = 45 * time.Second
	defaultKitDiskSafetyHeadroomBytes   uint64 = 64 << 20
	minStallWatchdogPollInterval               = 5 * time.Millisecond
	defaultMaxStallWatchdogPollInterval        = 250 * time.Millisecond

	winErrorHandleDiskFull              syscall.Errno = 39  // Windows ERROR_HANDLE_DISK_FULL
	winErrorDiskFull                    syscall.Errno = 112 // Windows ERROR_DISK_FULL
	diskInsufficientRangeFallbackReason               = "range_restart_disk_insufficient"
)

// RequiredDownloadDiskBytes computes the free disk bytes needed before writing
// or resuming an archive of expectedBytes when existingPartBytes already exist
// on disk, adding headroomBytes without unsigned underflow or uint64 overflow.
func RequiredDownloadDiskBytes(expectedBytes, existingPartBytes int64, headroomBytes uint64) uint64 {
	if expectedBytes <= 0 {
		return headroomBytes
	}
	validPart := existingPartBytes
	if validPart < 0 || validPart > expectedBytes {
		validPart = 0
	}
	remaining := uint64(expectedBytes - validPart)
	if remaining > math.MaxUint64-headroomBytes {
		return math.MaxUint64
	}
	return remaining + headroomBytes
}

func checkKitUpdaterAirgap(rawURL string) error {
	if !airgap.Enabled() {
		return nil
	}
	host := ""
	if parsed, err := url.Parse(strings.TrimSpace(rawURL)); err == nil {
		host = parsed.Hostname()
	}
	airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, "updater", "app_update", host)
	return &kitUpdaterError{
		code:    "airgap_blocked",
		message: "Air-Gapped Mode is active: localmodels kit network access is blocked",
		err:     airgap.ErrBlocked,
		reason:  "airgap_blocked",
	}
}

func isKitAirgapError(err error) bool {
	var ke *kitUpdaterError
	return errors.Is(err, airgap.ErrBlocked) || (errors.As(err, &ke) && ke.code == "airgap_blocked")
}

func buildKitCheckRedirect(airgapActive func() bool, allowSameLoopbackOrigin bool) func(*http.Request, []*http.Request) error {
	if airgapActive == nil {
		airgapActive = airgap.Enabled
	}
	return func(req *http.Request, via []*http.Request) error {
		if airgapActive() {
			host := ""
			if req != nil && req.URL != nil {
				host = req.URL.Hostname()
			}
			airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, "updater", "app_update", host)
			return airgap.ErrBlocked
		}
		if len(via) >= maxKitRedirects {
			return errors.New("too many redirects")
		}
		if req == nil || req.URL == nil {
			return errors.New("redirect target is missing")
		}
		if !strings.EqualFold(req.URL.Scheme, "https") || req.URL.User != nil {
			return errors.New("redirect target must be HTTPS without credentials")
		}
		sameLoopback := allowSameLoopbackOrigin && len(via) > 0 && via[0] != nil && via[0].URL != nil &&
			isLoopbackHostname(via[0].URL.Hostname()) && sameHubOrigin(via[0].URL, req.URL)
		if !sameLoopback {
			if err := validatePublicHTTPSHost(req.URL.Hostname()); err != nil {
				return fmt.Errorf("redirect target rejected: %w", err)
			}
		}
		if req.Header != nil {
			for _, h := range []string{"Referer", "Cookie", "Authorization", "Proxy-Authorization", "X-Forwarded-For"} {
				req.Header.Del(h)
			}
			req.Header.Set("User-Agent", kitHTTPUserAgent)
		}
		return nil
	}
}

func wrapInjectedKitHTTPClient(client *http.Client) *http.Client {
	if client == nil {
		return nil
	}
	cloned := *client
	origRedirect := client.CheckRedirect
	guardRedirect := buildKitCheckRedirect(airgap.Enabled, true)
	cloned.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if err := guardRedirect(req, via); err != nil {
			return err
		}
		if origRedirect != nil {
			return origRedirect(req, via)
		}
		return nil
	}
	return &cloned
}

type stallWatchdog struct {
	lastReadNs atomic.Int64
	stalled    atomic.Bool
	stopCh     chan struct{}
	doneCh     chan struct{}
}

func newStallWatchdog(reqCtx context.Context, timeout time.Duration, cancelReq context.CancelFunc) *stallWatchdog {
	if timeout <= 0 {
		return nil
	}
	w := &stallWatchdog{stopCh: make(chan struct{}), doneCh: make(chan struct{})}
	w.lastReadNs.Store(time.Now().UnixNano())
	poll := min(max(timeout/4, minStallWatchdogPollInterval), defaultMaxStallWatchdogPollInterval)
	go func() {
		defer close(w.doneCh)
		ticker := time.NewTicker(poll)
		defer ticker.Stop()
		for {
			select {
			case <-w.stopCh:
				return
			case <-reqCtx.Done():
				return
			case <-ticker.C:
				idle := time.Duration(time.Now().UnixNano() - w.lastReadNs.Load())
				if idle >= timeout {
					w.stalled.Store(true)
					cancelReq()
					return
				}
			}
		}
	}()
	return w
}

func (w *stallWatchdog) Touch() {
	if w != nil {
		w.lastReadNs.Store(time.Now().UnixNano())
	}
}

func (w *stallWatchdog) Stalled() bool {
	return w != nil && w.stalled.Load()
}

func (w *stallWatchdog) Stop() {
	if w == nil {
		return
	}
	close(w.stopCh)
	<-w.doneCh
}

func inspectExistingPartFile(partPath string, expectedBytes int64, expectedSHA256 string) (validPrefix int64, complete bool) {
	f, err := openNoFollowReadOnly(partPath)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			_ = os.Remove(partPath)
		}
		return 0, false
	}
	info, statErr := f.Stat()
	_ = f.Close()
	if statErr != nil || !isOwnedSingleRegularFile(info) || info.Size() <= 0 || info.Size() > expectedBytes {
		_ = os.Remove(partPath)
		return 0, false
	}
	if info.Size() == expectedBytes {
		if sha, shaErr := verifyStagedPartDigest(partPath, expectedBytes); shaErr == nil && sha == expectedSHA256 {
			return expectedBytes, true
		}
		_ = os.Remove(partPath)
		return 0, false
	}
	return info.Size(), false
}

func verifyStagedPartDigest(partPath string, expectedBytes int64) (string, error) {
	f, err := openNoFollowReadOnly(partPath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !isOwnedSingleRegularFile(info) {
		return "", errors.New("staged archive is not an owned single-link regular file")
	}
	if info.Size() != expectedBytes {
		return "", fmt.Errorf("staged archive size %d does not match expected %d", info.Size(), expectedBytes)
	}
	h := sha256.New()
	copied, err := io.Copy(h, io.LimitReader(f, expectedBytes+1))
	if err != nil {
		return "", err
	}
	if copied != expectedBytes {
		return "", fmt.Errorf("staged archive read %d bytes, expected %d", copied, expectedBytes)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func parseNonNegDecimalInt64(raw string) (int64, bool) {
	if raw == "" {
		return 0, false
	}
	for i := range len(raw) {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < 0 {
		return 0, false
	}
	return v, true
}

func parseStrictContentRange(header string, wantStart, wantTotal int64) error {
	trimmed := strings.TrimSpace(header)
	if len(trimmed) < len("bytes 0-0/1") || !strings.EqualFold(trimmed[:6], "bytes ") {
		return fmt.Errorf("missing or invalid Content-Range %q", sanitizeDiagnosticBodySnippet(trimmed, 80))
	}
	spec := strings.TrimSpace(trimmed[6:])
	rangePart, totalPart, ok := strings.Cut(spec, "/")
	if !ok || strings.Contains(totalPart, "/") {
		return fmt.Errorf("malformed Content-Range %q", sanitizeDiagnosticBodySnippet(trimmed, 80))
	}
	startStr, endStr, ok := strings.Cut(rangePart, "-")
	if !ok || strings.Contains(endStr, "-") {
		return fmt.Errorf("malformed Content-Range range %q", sanitizeDiagnosticBodySnippet(trimmed, 80))
	}
	start, okStart := parseNonNegDecimalInt64(startStr)
	end, okEnd := parseNonNegDecimalInt64(endStr)
	total, okTotal := parseNonNegDecimalInt64(totalPart)
	if !okStart || !okEnd || !okTotal || start > end {
		return fmt.Errorf("unparseable Content-Range %q", sanitizeDiagnosticBodySnippet(trimmed, 80))
	}
	if total != wantTotal || start != wantStart || end != wantTotal-1 {
		return fmt.Errorf("Content-Range %d-%d/%d does not match expected %d-%d/%d", start, end, total, wantStart, wantTotal-1, wantTotal)
	}
	return nil
}

func isInsufficientDiskSpaceError(err error) bool {
	return isInsufficientDiskSpaceErrorForGOOS(err, runtime.GOOS)
}

func isInsufficientDiskSpaceErrorForGOOS(err error, goos string) bool {
	if err == nil {
		return false
	}
	var ke *kitUpdaterError
	if errors.As(err, &ke) && ke.code == "disk_insufficient" {
		return true
	}
	if errors.Is(err, syscall.ENOSPC) {
		return true
	}
	if goos == "windows" {
		var errno syscall.Errno
		if errors.As(err, &errno) && (errno == winErrorDiskFull || errno == winErrorHandleDiskFull) {
			return true
		}
	}
	return false
}

func isRangeFallbackDiskInsufficientError(err error) bool {
	var ke *kitUpdaterError
	return errors.As(err, &ke) && ke.code == "disk_insufficient" && ke.reason == diskInsufficientRangeFallbackReason && ke.err == nil
}

func isLocalStagingError(err error) bool {
	var ke *kitUpdaterError
	return errors.As(err, &ke) && ke.code == "staging_failed"
}

func newStagingOrDiskError(err error, fallbackCode string) *kitUpdaterError {
	if isInsufficientDiskSpaceError(err) {
		return &kitUpdaterError{
			code:    "disk_insufficient",
			message: "insufficient free disk space during download staging: " + sanitizeTransportErrorText(err),
			err:     err,
			reason:  "disk_insufficient",
		}
	}
	return &kitUpdaterError{code: fallbackCode, message: sanitizeTransportErrorText(err), err: err}
}

func (u *KitUpdater) effectiveDiskHeadroomBytes() uint64 {
	if u != nil && u.diskHeadroomBytes != nil {
		return *u.diskHeadroomBytes
	}
	return defaultKitDiskSafetyHeadroomBytes
}

func (u *KitUpdater) checkArchiveDiskPreflight(stagingDir string, expectedBytes, existingValidPartBytes int64) error {
	return u.checkArchiveDiskPreflightWithFallback(stagingDir, expectedBytes, existingValidPartBytes, 0)
}

func (u *KitUpdater) checkArchiveDiskPreflightWithFallback(stagingDir string, expectedBytes, existingValidPartBytes, fallbackResumeBytes int64) error {
	freeFn := diskFreeBytesForDir
	if u != nil && u.freeSpaceFn != nil {
		freeFn = u.freeSpaceFn
	}
	freeBytes, err := freeFn(stagingDir)
	if err != nil {
		if isInsufficientDiskSpaceError(err) {
			return newStagingOrDiskError(err, "staging_failed")
		}
		if u != nil && u.freeSpaceFn != nil {
			return &kitUpdaterError{code: "staging_failed", message: "cannot inspect free disk space: " + sanitizeTransportErrorText(err), err: err}
		}
		return nil
	}
	headroom := u.effectiveDiskHeadroomBytes()
	needBytes := RequiredDownloadDiskBytes(expectedBytes, existingValidPartBytes, headroom)
	validPart := existingValidPartBytes
	if validPart < 0 || validPart > expectedBytes {
		validPart = 0
	}
	if uint64(expectedBytes-validPart) <= math.MaxUint64-headroom && freeBytes >= needBytes {
		return nil
	}
	reason := "preflight_disk_insufficient"
	if existingValidPartBytes == 0 && fallbackResumeBytes > 0 && fallbackResumeBytes < expectedBytes {
		rem := uint64(expectedBytes - fallbackResumeBytes)
		if rem <= math.MaxUint64-headroom && freeBytes >= rem+headroom {
			reason = diskInsufficientRangeFallbackReason
		}
	}
	return &kitUpdaterError{
		code:    "disk_insufficient",
		message: fmt.Sprintf("insufficient free disk space for download: have %d bytes, need %d bytes", freeBytes, needBytes),
		reason:  reason,
	}
}

func (u *KitUpdater) copyPartPrefix(ctx context.Context, dst io.Writer, src io.Reader) (int64, error) {
	if u != nil && u.wrapPartPrefixReader != nil {
		src = u.wrapPartPrefixReader(src)
	}
	buf := make([]byte, 32*1024)
	var written int64
	for {
		if err := ctx.Err(); err != nil {
			return written, err
		}
		nr, rErr := src.Read(buf)
		if nr > 0 {
			nw, wErr := dst.Write(buf[:nr])
			written += int64(nw)
			if wErr != nil {
				return written, wErr
			}
			if nw != nr {
				return written, io.ErrShortWrite
			}
		}
		if errors.Is(rErr, io.EOF) {
			return written, nil
		}
		if rErr != nil {
			return written, rErr
		}
	}
}

func (u *KitUpdater) emitDownloadProgress(downloadedBytes, totalBytes, speedBps int64) {
	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateDownloading
		s.DownloadBytes = totalBytes
		s.DownloadedBytes = downloadedBytes
		s.SpeedBps = speedBps
	})
}

func classifyDownloadTransportError(ctx context.Context, err error, watchdog *stallWatchdog, stallMsg string) error {
	if isKitAirgapError(err) {
		return &kitUpdaterError{code: "airgap_blocked", message: "Air-Gapped Mode blocked download", err: airgap.ErrBlocked}
	}
	if isInsufficientDiskSpaceError(err) {
		return newStagingOrDiskError(err, "download_failed")
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
	}
	if watchdog.Stalled() {
		return &kitUpdaterError{code: "download_stalled", message: stallMsg, err: context.DeadlineExceeded}
	}
	return &kitUpdaterError{code: "download_failed", message: sanitizeTransportErrorText(err), err: err}
}

func (u *KitUpdater) prepareResumedPartPrefix(ctx context.Context, partPath, stagingDir string, expectedBytes, resumeFrom int64, hasher hash.Hash) (*os.File, int64, error) {
	if resumeFrom <= 0 {
		return nil, 0, nil
	}
	f, openErr := openNoFollowReadWriteExisting(partPath)
	if openErr != nil {
		if errors.Is(openErr, os.ErrNotExist) {
			return nil, 0, u.checkArchiveDiskPreflight(stagingDir, expectedBytes, 0)
		}
		_ = os.Remove(partPath)
		return nil, 0, newStagingOrDiskError(openErr, "staging_failed")
	}
	discard := func(err error) (*os.File, int64, error) {
		_ = f.Close()
		_ = os.Remove(partPath)
		return nil, 0, err
	}
	if info, statErr := f.Stat(); statErr != nil || info.Size() != resumeFrom {
		if statErr != nil {
			return discard(newStagingOrDiskError(statErr, "staging_failed"))
		}
		return discard(&kitUpdaterError{code: "staging_failed", message: "staged partial file changed before resume"})
	}
	copiedPrefix, hashErr := u.copyPartPrefix(ctx, hasher, io.LimitReader(f, resumeFrom+1))
	if isInsufficientDiskSpaceError(hashErr) {
		return discard(newStagingOrDiskError(hashErr, "staging_failed"))
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		_ = f.Close()
		return nil, 0, &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
	}
	if hashErr != nil || copiedPrefix != resumeFrom {
		return discard(&kitUpdaterError{code: "staging_failed", message: "failed hashing resumed partial prefix", err: hashErr})
	}
	if off, seekErr := f.Seek(resumeFrom, io.SeekStart); seekErr != nil || off != resumeFrom {
		if seekErr != nil {
			return discard(newStagingOrDiskError(seekErr, "staging_failed"))
		}
		return discard(&kitUpdaterError{code: "staging_failed", message: "failed seeking staged partial file"})
	}
	return f, resumeFrom, nil
}

func (u *KitUpdater) downloadVerifiedArchiveOnceResumable(ctx context.Context, rawURL string, expectedBytes int64, expectedSHA256, partPath string, progressOffset, totalBytes int64) error {
	for attempt := range 2 {
		retryFromZero, err := u.downloadVerifiedArchiveAttempt(ctx, rawURL, expectedBytes, expectedSHA256, partPath, progressOffset, totalBytes, attempt == 0)
		if err == nil || !retryFromZero || attempt > 0 {
			return err
		}
	}
	return &kitUpdaterError{code: "download_failed", message: "download retry budget exhausted"}
}

func (u *KitUpdater) downloadVerifiedArchiveAttempt(ctx context.Context, rawURL string, expectedBytes int64, expectedSHA256, partPath string, progressOffset, totalBytes int64, allowResume bool) (bool, error) {
	if err := checkKitUpdaterAirgap(rawURL); err != nil {
		return false, err
	}
	if expectedBytes <= 0 || expectedBytes > MaxKitArchiveBytes || !kitHex64Pattern.MatchString(expectedSHA256) {
		return false, &kitUpdaterError{code: "size_mismatch", message: fmt.Sprintf("invalid expected archive size %d or sha256", expectedBytes)}
	}
	var resumeFrom int64
	if allowResume {
		var alreadyComplete bool
		resumeFrom, alreadyComplete = inspectExistingPartFile(partPath, expectedBytes, expectedSHA256)
		if alreadyComplete {
			u.emitDownloadProgress(progressOffset+expectedBytes, totalBytes, 0)
			return false, nil
		}
	} else {
		_ = os.Remove(partPath)
	}
	stagingDir := filepath.Dir(partPath)
	if err := u.checkArchiveDiskPreflight(stagingDir, expectedBytes, resumeFrom); err != nil {
		return false, err
	}

	hasher := sha256.New()
	existingFile, resumeFrom, prepErr := u.prepareResumedPartPrefix(ctx, partPath, stagingDir, expectedBytes, resumeFrom, hasher)
	if prepErr != nil {
		return false, prepErr
	}
	closeExistingFile := func() {
		if existingFile != nil {
			_ = existingFile.Close()
			existingFile = nil
		}
	}
	defer closeExistingFile()

	dlCtx, cancelDL := context.WithTimeout(ctx, u.downloadTimeout)
	defer cancelDL()
	reqCtx, cancelReq := context.WithCancel(dlCtx)
	defer cancelReq()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return false, &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
		}
		return false, &kitUpdaterError{code: "download_failed", message: sanitizeTransportErrorText(err), err: err}
	}
	req.Header.Set("User-Agent", artifact.UserAgent)
	if resumeFrom > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", resumeFrom))
	}

	watchdog := newStallWatchdog(reqCtx, u.downloadStallTimeout, cancelReq)
	defer watchdog.Stop()

	hostLabel := sanitizeURLHost(rawURL)
	resp, err := doObserved(u.httpClient, req, "download", "metadata")
	if err != nil {
		return false, classifyDownloadTransportError(ctx, err, watchdog, "download timed out waiting for headers from "+hostLabel)
	}
	defer resp.Body.Close()
	watchdog.Touch()

	var out *os.File
	switch {
	case resumeFrom > 0 && resp.StatusCode == http.StatusPartialContent:
		if crErr := parseStrictContentRange(resp.Header.Get("Content-Range"), resumeFrom, expectedBytes); crErr != nil {
			return false, &kitUpdaterError{code: "range_mismatch", message: crErr.Error()}
		}
		wantRemaining := expectedBytes - resumeFrom
		if resp.ContentLength >= 0 && resp.ContentLength != wantRemaining {
			return false, &kitUpdaterError{code: "size_mismatch", message: fmt.Sprintf("expected %d remaining bytes, server reported %d", wantRemaining, resp.ContentLength)}
		}
		if info, statErr := existingFile.Stat(); statErr != nil || !isOwnedSingleRegularFile(info) || info.Size() != resumeFrom {
			closeExistingFile()
			_ = os.Remove(partPath)
			return false, &kitUpdaterError{code: "staging_failed", message: "staged partial file changed before resume"}
		}
		out, existingFile = existingFile, nil
		watchdog.Touch()

	case resp.StatusCode == http.StatusOK:
		if resp.ContentLength >= 0 && resp.ContentLength != expectedBytes {
			return false, &kitUpdaterError{code: "size_mismatch", message: fmt.Sprintf("expected %d bytes, server reported %d", expectedBytes, resp.ContentLength)}
		}
		if resumeFrom > 0 {
			if err := u.checkArchiveDiskPreflightWithFallback(stagingDir, expectedBytes, 0, resumeFrom); err != nil {
				return false, err
			}
			resumeFrom = 0
			hasher.Reset()
		}
		closeExistingFile()
		_ = os.Remove(partPath)
		freshOut, openErr := artifact.OpenNewStagedFile(partPath, 0o600)
		if openErr != nil {
			return false, newStagingOrDiskError(openErr, "staging_failed")
		}
		out = freshOut
		watchdog.Touch()

	case resumeFrom > 0 && resp.StatusCode == http.StatusRequestedRangeNotSatisfiable:
		closeExistingFile()
		_ = os.Remove(partPath)
		return allowResume, &kitUpdaterError{code: "download_http_error", statusCode: resp.StatusCode, message: fmt.Sprintf("HTTP %d from %s", resp.StatusCode, hostLabel)}

	default:
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxKitErrorBodyBytes))
		return false, &kitUpdaterError{
			code:        "download_http_error",
			statusCode:  resp.StatusCode,
			bodySnippet: sanitizeDiagnosticBodySnippet(string(errBody), maxKitErrorBodySnippet),
			message:     fmt.Sprintf("HTTP %d from %s", resp.StatusCode, hostLabel),
		}
	}

	wantRemaining := expectedBytes - resumeFrom
	limited := io.LimitReader(resp.Body, wantRemaining+1)
	buf := make([]byte, 32*1024)
	var sessionBytes int64
	startedAt := u.now()
	lastEmit := startedAt

	for {
		n, readErr := limited.Read(buf)
		if n > 0 {
			watchdog.Touch()
			if sessionBytes+int64(n) > wantRemaining {
				_ = out.Close()
				_ = os.Remove(partPath)
				return false, &kitUpdaterError{code: "size_mismatch", message: fmt.Sprintf("download exceeded declared %d bytes", expectedBytes)}
			}
			wErr := u.writePartChunk(out, buf[:n])
			if wErr != nil {
				validLen := resumeFrom + sessionBytes
				if validLen > 0 {
					_ = out.Truncate(validLen)
				}
				_ = out.Close()
				if validLen <= 0 {
					_ = os.Remove(partPath)
				}
				return false, newStagingOrDiskError(wErr, "staging_failed")
			}
			sessionBytes += int64(n)
			_, _ = hasher.Write(buf[:n])

			if now := u.now(); now.Sub(lastEmit) >= u.progressInterval {
				lastEmit = now
				var speed int64
				if elapsed := now.Sub(startedAt).Seconds(); elapsed > 0 {
					speed = int64(float64(sessionBytes) / elapsed)
				}
				u.emitDownloadProgress(progressOffset+resumeFrom+sessionBytes, totalBytes, speed)
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			totalHave := resumeFrom + sessionBytes
			flushErr := u.syncAndClosePartFile(out, totalHave > 0)
			if !isInsufficientDiskSpaceError(readErr) && flushErr != nil {
				_ = os.Remove(partPath)
				return false, newStagingOrDiskError(flushErr, "staging_failed")
			}
			if flushErr != nil || totalHave <= 0 {
				_ = os.Remove(partPath)
			}
			return false, classifyDownloadTransportError(ctx, readErr, watchdog, "download stalled from "+hostLabel)
		}
	}
	if err := u.syncAndClosePartFile(out, true); err != nil {
		_ = os.Remove(partPath)
		return false, newStagingOrDiskError(err, "staging_failed")
	}

	totalHave := resumeFrom + sessionBytes
	if totalHave != expectedBytes {
		if totalHave <= 0 || totalHave > expectedBytes {
			_ = os.Remove(partPath)
		}
		return false, &kitUpdaterError{code: "size_mismatch", message: fmt.Sprintf("downloaded %d bytes, expected %d", totalHave, expectedBytes)}
	}

	streamSHA := hex.EncodeToString(hasher.Sum(nil))
	diskSHA, verifyErr := verifyStagedPartDigest(partPath, expectedBytes)
	if verifyErr != nil || streamSHA != expectedSHA256 || diskSHA != expectedSHA256 {
		_ = os.Remove(partPath)
		if isInsufficientDiskSpaceError(verifyErr) {
			return false, newStagingOrDiskError(verifyErr, "staging_failed")
		}
		if diskSHA == "" {
			diskSHA = streamSHA
		}
		return false, &kitUpdaterError{code: "checksum_mismatch", message: fmt.Sprintf("archive sha256 %s does not match manifest %s", diskSHA, expectedSHA256)}
	}

	var finalSpeed int64
	if elapsed := u.now().Sub(startedAt).Seconds(); elapsed > 0 {
		finalSpeed = int64(float64(sessionBytes) / elapsed)
	}
	u.emitDownloadProgress(progressOffset+expectedBytes, totalBytes, finalSpeed)
	return false, nil
}

func (u *KitUpdater) syncAndClosePartFile(out *os.File, syncData bool) error {
	var syncErr error
	if syncData {
		if u != nil && u.syncPartFileFn != nil {
			syncErr = u.syncPartFileFn(out)
		} else {
			syncErr = out.Sync()
		}
	}
	if closeErr := out.Close(); syncErr == nil || (!isInsufficientDiskSpaceError(syncErr) && isInsufficientDiskSpaceError(closeErr)) {
		syncErr = closeErr
	}
	return syncErr
}

func (u *KitUpdater) writePartChunk(out *os.File, chunk []byte) error {
	if u != nil && u.writePartChunkFn != nil {
		_, err := u.writePartChunkFn(out, chunk)
		return err
	}
	_, err := out.Write(chunk)
	return err
}
