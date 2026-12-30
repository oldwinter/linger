package localmodels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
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
	if err == nil {
		return false
	}
	if errors.Is(err, airgap.ErrBlocked) {
		return true
	}
	var ke *kitUpdaterError
	return errors.As(err, &ke) && ke.code == "airgap_blocked"
}

func buildKitCheckRedirect(
	airgapActive func() bool,
	allowSameLoopbackOrigin bool,
) func(req *http.Request, via []*http.Request) error {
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
		sameLoopback := allowSameLoopbackOrigin &&
			len(via) > 0 &&
			via[0] != nil &&
			via[0].URL != nil &&
			isLoopbackHostname(via[0].URL.Hostname()) &&
			sameHubOrigin(via[0].URL, req.URL)
		if !sameLoopback {
			if err := validatePublicHTTPSHost(req.URL.Hostname()); err != nil {
				return fmt.Errorf("redirect target rejected: %w", err)
			}
		}
		if req.Header != nil {
			req.Header.Del("Referer")
			req.Header.Del("Cookie")
			req.Header.Del("Authorization")
			req.Header.Del("Proxy-Authorization")
			req.Header.Del("X-Forwarded-For")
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
	w := &stallWatchdog{
		stopCh: make(chan struct{}),
		doneCh: make(chan struct{}),
	}
	w.lastReadNs.Store(time.Now().UnixNano())
	poll := timeout / 4
	if poll < minStallWatchdogPollInterval {
		poll = minStallWatchdogPollInterval
	} else if poll > defaultMaxStallWatchdogPollInterval {
		poll = defaultMaxStallWatchdogPollInterval
	}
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
	if statErr != nil || !isOwnedSingleRegularFile(info) {
		_ = f.Close()
		_ = os.Remove(partPath)
		return 0, false
	}
	size := info.Size()
	if size <= 0 || size > expectedBytes {
		_ = f.Close()
		_ = os.Remove(partPath)
		return 0, false
	}
	if size == expectedBytes {
		h := sha256.New()
		copied, copyErr := io.Copy(h, io.LimitReader(f, expectedBytes+1))
		_ = f.Close()
		if copyErr == nil && copied == expectedBytes && hex.EncodeToString(h.Sum(nil)) == expectedSHA256 {
			return expectedBytes, true
		}
		_ = os.Remove(partPath)
		return 0, false
	}
	_ = f.Close()
	return size, false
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
		return fmt.Errorf(
			"Content-Range %d-%d/%d does not match expected %d-%d/%d",
			start, end, total, wantStart, wantTotal-1, wantTotal,
		)
	}
	return nil
}

func (u *KitUpdater) effectiveDiskHeadroomBytes() uint64 {
	if u != nil && u.diskHeadroomBytes != nil {
		return *u.diskHeadroomBytes
	}
	return defaultKitDiskSafetyHeadroomBytes
}

func (u *KitUpdater) checkArchiveDiskPreflight(stagingDir string, expectedBytes, existingValidPartBytes int64) error {
	freeFn := diskFreeBytesForDir
	if u != nil && u.freeSpaceFn != nil {
		freeFn = u.freeSpaceFn
	}
	freeBytes, err := freeFn(stagingDir)
	if err != nil {
		if u != nil && u.freeSpaceFn != nil {
			return &kitUpdaterError{code: "staging_failed", message: "cannot inspect free disk space: " + sanitizeTransportErrorText(err), err: err}
		}
		return nil
	}
	needBytes := RequiredDownloadDiskBytes(expectedBytes, existingValidPartBytes, u.effectiveDiskHeadroomBytes())
	if freeBytes < needBytes {
		return &kitUpdaterError{
			code:    "disk_insufficient",
			message: fmt.Sprintf("insufficient free disk space for download: have %d bytes, need %d bytes", freeBytes, needBytes),
		}
	}
	return nil
}

func (u *KitUpdater) downloadVerifiedArchiveOnceResumable(
	ctx context.Context,
	rawURL string,
	expectedBytes int64,
	expectedSHA256 string,
	partPath string,
	progressOffset int64,
	totalBytes int64,
) error {
	if err := checkKitUpdaterAirgap(rawURL); err != nil {
		return err
	}
	if expectedBytes <= 0 || expectedBytes > MaxKitArchiveBytes || !kitHex64Pattern.MatchString(expectedSHA256) {
		return &kitUpdaterError{
			code:    "size_mismatch",
			message: fmt.Sprintf("invalid expected archive size %d or sha256", expectedBytes),
		}
	}
	resumeFrom, alreadyComplete := inspectExistingPartFile(partPath, expectedBytes, expectedSHA256)
	if alreadyComplete {
		u.updateStatus(func(s *KitUpdateStatus) {
			s.State = KitUpdateStateDownloading
			s.DownloadBytes = totalBytes
			s.DownloadedBytes = progressOffset + expectedBytes
			s.SpeedBps = 0
		})
		return nil
	}
	if err := u.checkArchiveDiskPreflight(filepath.Dir(partPath), expectedBytes, resumeFrom); err != nil {
		return err
	}

	dlCtx, cancelDL := context.WithTimeout(ctx, u.downloadTimeout)
	defer cancelDL()
	reqCtx, cancelReq := context.WithCancel(dlCtx)
	defer cancelReq()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, rawURL, nil)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
		}
		return &kitUpdaterError{code: "download_failed", message: sanitizeTransportErrorText(err), err: err}
	}
	req.Header.Set("User-Agent", artifact.UserAgent)
	if resumeFrom > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", resumeFrom))
	}

	watchdog := newStallWatchdog(reqCtx, u.downloadStallTimeout, cancelReq)
	defer watchdog.Stop()

	resp, err := doObserved(u.httpClient, req, "download", "metadata")
	if err != nil {
		if isKitAirgapError(err) {
			return &kitUpdaterError{code: "airgap_blocked", message: "Air-Gapped Mode blocked download", err: airgap.ErrBlocked}
		}
		if ctxErr := ctx.Err(); ctxErr != nil {
			return &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
		}
		if watchdog.Stalled() {
			return &kitUpdaterError{code: "download_stalled", message: fmt.Sprintf("download timed out waiting for headers from %s", sanitizeURLHost(rawURL)), err: context.DeadlineExceeded}
		}
		return &kitUpdaterError{code: "download_failed", message: sanitizeTransportErrorText(err), err: err}
	}
	defer resp.Body.Close()
	watchdog.Touch()

	var (
		out    *os.File
		hasher = sha256.New()
	)
	switch {
	case resumeFrom > 0 && resp.StatusCode == http.StatusPartialContent:
		if crErr := parseStrictContentRange(resp.Header.Get("Content-Range"), resumeFrom, expectedBytes); crErr != nil {
			return &kitUpdaterError{code: "range_mismatch", message: crErr.Error()}
		}
		wantRemaining := expectedBytes - resumeFrom
		if resp.ContentLength >= 0 && resp.ContentLength != wantRemaining {
			return &kitUpdaterError{
				code:    "size_mismatch",
				message: fmt.Sprintf("expected %d remaining bytes, server reported %d", wantRemaining, resp.ContentLength),
			}
		}
		existingFile, openErr := openNoFollowReadWriteExisting(partPath)
		if openErr != nil {
			_ = os.Remove(partPath)
			return &kitUpdaterError{code: "staging_failed", message: sanitizeTransportErrorText(openErr), err: openErr}
		}
		info, statErr := existingFile.Stat()
		if statErr != nil || info.Size() != resumeFrom {
			_ = existingFile.Close()
			_ = os.Remove(partPath)
			return &kitUpdaterError{code: "staging_failed", message: "staged partial file changed before resume"}
		}
		copiedPrefix, hashErr := io.Copy(hasher, io.LimitReader(existingFile, resumeFrom+1))
		if hashErr != nil || copiedPrefix != resumeFrom {
			_ = existingFile.Close()
			_ = os.Remove(partPath)
			return &kitUpdaterError{code: "staging_failed", message: "failed hashing resumed partial prefix"}
		}
		if off, seekErr := existingFile.Seek(resumeFrom, io.SeekStart); seekErr != nil || off != resumeFrom {
			_ = existingFile.Close()
			_ = os.Remove(partPath)
			return &kitUpdaterError{code: "staging_failed", message: "failed seeking staged partial file"}
		}
		out = existingFile

	case resp.StatusCode == http.StatusOK:
		if resp.ContentLength >= 0 && resp.ContentLength != expectedBytes {
			return &kitUpdaterError{
				code:    "size_mismatch",
				message: fmt.Sprintf("expected %d bytes, server reported %d", expectedBytes, resp.ContentLength),
			}
		}
		if resumeFrom > 0 {
			if err := u.checkArchiveDiskPreflight(filepath.Dir(partPath), expectedBytes, 0); err != nil {
				return err
			}
			resumeFrom = 0
		}
		_ = os.Remove(partPath)
		freshOut, openErr := artifact.OpenNewStagedFile(partPath, 0o600)
		if openErr != nil {
			return &kitUpdaterError{code: "staging_failed", message: sanitizeTransportErrorText(openErr), err: openErr}
		}
		out = freshOut

	case resumeFrom > 0 && resp.StatusCode == http.StatusRequestedRangeNotSatisfiable:
		_ = os.Remove(partPath)
		return &kitUpdaterError{
			code:       "download_http_error",
			statusCode: resp.StatusCode,
			message:    fmt.Sprintf("HTTP %d from %s", resp.StatusCode, sanitizeURLHost(rawURL)),
		}

	default:
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxKitErrorBodyBytes))
		snippet := sanitizeDiagnosticBodySnippet(string(errBody), maxKitErrorBodySnippet)
		return &kitUpdaterError{
			code:        "download_http_error",
			statusCode:  resp.StatusCode,
			bodySnippet: snippet,
			message:     fmt.Sprintf("HTTP %d from %s", resp.StatusCode, sanitizeURLHost(rawURL)),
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
				return &kitUpdaterError{
					code:    "size_mismatch",
					message: fmt.Sprintf("download exceeded declared %d bytes", expectedBytes),
				}
			}
			if _, wErr := out.Write(buf[:n]); wErr != nil {
				validLen := resumeFrom + sessionBytes
				if validLen > 0 {
					_ = out.Truncate(validLen)
				}
				_ = out.Close()
				if validLen <= 0 {
					_ = os.Remove(partPath)
				}
				return &kitUpdaterError{code: "staging_failed", message: sanitizeTransportErrorText(wErr), err: wErr}
			}
			sessionBytes += int64(n)
			_, _ = hasher.Write(buf[:n])

			now := u.now()
			if now.Sub(lastEmit) >= u.progressInterval {
				lastEmit = now
				elapsed := now.Sub(startedAt).Seconds()
				var speed int64
				if elapsed > 0 {
					speed = int64(float64(sessionBytes) / elapsed)
				}
				totalHave := resumeFrom + sessionBytes
				u.updateStatus(func(s *KitUpdateStatus) {
					s.State = KitUpdateStateDownloading
					s.DownloadBytes = totalBytes
					s.DownloadedBytes = progressOffset + totalHave
					s.SpeedBps = speed
				})
			}
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			totalHave := resumeFrom + sessionBytes
			if totalHave > 0 {
				_ = out.Sync()
			}
			_ = out.Close()
			if totalHave <= 0 {
				_ = os.Remove(partPath)
			}
			if isKitAirgapError(readErr) {
				return &kitUpdaterError{code: "airgap_blocked", message: "Air-Gapped Mode blocked download", err: airgap.ErrBlocked}
			}
			if ctxErr := ctx.Err(); ctxErr != nil {
				return &kitUpdaterError{code: "canceled", message: ctxErr.Error(), err: ctxErr}
			}
			if watchdog.Stalled() {
				return &kitUpdaterError{code: "download_stalled", message: fmt.Sprintf("download stalled from %s", sanitizeURLHost(rawURL)), err: context.DeadlineExceeded}
			}
			return &kitUpdaterError{code: "download_failed", message: sanitizeTransportErrorText(readErr), err: readErr}
		}
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		_ = os.Remove(partPath)
		return &kitUpdaterError{code: "staging_failed", message: sanitizeTransportErrorText(err), err: err}
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(partPath)
		return &kitUpdaterError{code: "staging_failed", message: sanitizeTransportErrorText(err), err: err}
	}

	totalHave := resumeFrom + sessionBytes
	if totalHave != expectedBytes {
		if totalHave <= 0 || totalHave > expectedBytes {
			_ = os.Remove(partPath)
		}
		return &kitUpdaterError{
			code:    "size_mismatch",
			message: fmt.Sprintf("downloaded %d bytes, expected %d", totalHave, expectedBytes),
		}
	}

	streamSHA := hex.EncodeToString(hasher.Sum(nil))
	diskSHA, verifyErr := verifyStagedPartDigest(partPath, expectedBytes)
	if verifyErr != nil || streamSHA != expectedSHA256 || diskSHA != expectedSHA256 {
		_ = os.Remove(partPath)
		gotSHA := diskSHA
		if gotSHA == "" {
			gotSHA = streamSHA
		}
		return &kitUpdaterError{
			code:    "checksum_mismatch",
			message: fmt.Sprintf("archive sha256 %s does not match manifest %s", gotSHA, expectedSHA256),
		}
	}

	elapsed := u.now().Sub(startedAt).Seconds()
	var finalSpeed int64
	if elapsed > 0 {
		finalSpeed = int64(float64(sessionBytes) / elapsed)
	}
	u.updateStatus(func(s *KitUpdateStatus) {
		s.State = KitUpdateStateDownloading
		s.DownloadBytes = totalBytes
		s.DownloadedBytes = progressOffset + expectedBytes
		s.SpeedBps = finalSpeed
	})
	return nil
}
