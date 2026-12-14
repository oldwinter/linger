package downloader

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
)

const (
	defaultMaxRedirects       = 10
	defaultIdleTimeout        = 60 * time.Second
	defaultRetryRounds        = 2
	defaultRetryDelay         = 750 * time.Millisecond
	defaultUserAgent          = "LingerX-WebInstaller/1.0"
	defaultProgressIntervalMs = 150
)

var contentRangeRe = regexp.MustCompile(`(?i)^bytes\s+(\d+)-(\d+)/(\d+|\*)$`)

// IntegrityError indicates a downloaded file failed size or SHA-256 validation.
type IntegrityError struct {
	Message string
}

func (e *IntegrityError) Error() string {
	return e.Message
}

// Progress reports live download progress for a component.
type Progress struct {
	ComponentID     string
	URL             string
	Domain          string
	BytesDownloaded int64
	BytesTotal      int64
	ResumedFrom     int64
	BytesPerSecond  float64
}

// FailoverEvent reports when a download switches from one mirror to another.
type FailoverEvent struct {
	ComponentID string
	FromURL     string
	ToURL       string
	Reason      string
	SavedBytes  int64
}

// Client downloads manifests and verified component payloads over HTTPS
// (or opt-in loopback HTTP) with redirect/SSRF protection, Range resume,
// mirror failover, and SHA-256 verification.
type Client struct {
	HTTPClient    *http.Client
	AllowLoopback bool
	IdleTimeout   time.Duration
	RetryRounds   int
	RetryDelay    time.Duration
	Audit         *audit.Recorder
	OnProgress    func(Progress)
	OnFailover    func(FailoverEvent)
}

// NewClient constructs a hardened downloader client.
func NewClient(allowLoopback bool, recorder *audit.Recorder) *Client {
	c := &Client{
		AllowLoopback: allowLoopback,
		IdleTimeout:   defaultIdleTimeout,
		RetryRounds:   defaultRetryRounds,
		RetryDelay:    defaultRetryDelay,
		Audit:         recorder,
	}
	c.HTTPClient = c.buildHTTPClient()
	return c
}

func (c *Client) httpClient() *http.Client {
	if c.HTTPClient != nil {
		return c.HTTPClient
	}
	return c.buildHTTPClient()
}

func (c *Client) idleTimeout() time.Duration {
	if c.IdleTimeout > 0 {
		return c.IdleTimeout
	}
	return defaultIdleTimeout
}

func (c *Client) buildHTTPClient() *http.Client {
	dialer := &net.Dialer{
		Timeout:   20 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		MaxIdleConns:          16,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, err
			}
			if c.AllowLoopback && manifest.IsLoopbackHost(host) {
				return dialer.DialContext(ctx, network, address)
			}
			// Guard against DNS rebinding into loopback, private, tunneled/translated
			// IPv6, or cloud metadata ranges: fail closed if ANY resolved IP is restricted.
			ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
			if !c.AllowLoopback {
				for _, ip := range ips {
					if manifest.IsRestrictedAddr(ip) {
						return nil, fmt.Errorf("refusing connection to restricted IP %s for host %s", ip.String(), host)
					}
				}
			}
			var lastErr error
			for _, ip := range ips {
				targetAddr := net.JoinHostPort(ip.Unmap().String(), port)
				conn, dialErr := dialer.DialContext(ctx, network, targetAddr)
				if dialErr == nil {
					return conn, nil
				}
				lastErr = dialErr
			}
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, fmt.Errorf("no reachable IP addresses for host %s", host)
		},
	}
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= defaultMaxRedirects {
				return errors.New("too many redirects")
			}
			prev := via[len(via)-1].URL
			return validateRedirect(prev, req.URL, c.AllowLoopback)
		},
	}
}

func validateRedirect(prev, next *url.URL, allowLoopback bool) error {
	if !manifest.IsAllowedFeedURL(next, allowLoopback) {
		return fmt.Errorf("refusing disallowed redirect URL %q", next.String())
	}
	if strings.EqualFold(prev.Scheme, "https") && !strings.EqualFold(next.Scheme, "https") {
		return fmt.Errorf("refusing HTTPS downgrade redirect to %q", next.Scheme)
	}
	if !manifest.IsRestrictedNetworkHost(prev.Hostname()) && manifest.IsRestrictedNetworkHost(next.Hostname()) {
		return fmt.Errorf("refusing redirect from public host %q to restricted host %q", prev.Hostname(), next.Hostname())
	}
	if ip, err := netip.ParseAddr(strings.Trim(next.Hostname(), "[]")); err == nil {
		if !manifest.IsRestrictedNetworkHost(prev.Hostname()) && manifest.IsRestrictedAddr(ip) {
			return fmt.Errorf("refusing redirect to restricted IP %q", ip.String())
		}
	}
	return nil
}

// FetchBytes downloads a bounded metadata resource (manifest or signature) and
// records the network transfer in the audit log.
func (c *Client) FetchBytes(ctx context.Context, rawURL, kind string, maxBytes int64) ([]byte, error) {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !manifest.IsAllowedFeedURL(parsed, c.AllowLoopback) {
		return nil, fmt.Errorf("refusing disallowed URL %q", rawURL)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Accept", "*/*")

	sentBytes := int64(len(parsed.RequestURI()))
	resp, err := c.httpClient().Do(req)
	if err != nil {
		c.recordEvent(parsed.String(), kind, "failed", sentBytes, 0, false)
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		c.recordEvent(parsed.String(), kind, "failed", sentBytes, 0, false)
		return nil, fmt.Errorf("GET %s returned HTTP %d", parsed.String(), resp.StatusCode)
	}
	if resp.ContentLength > maxBytes {
		c.recordEvent(parsed.String(), kind, "failed", sentBytes, 0, false)
		return nil, fmt.Errorf("%s exceeds maximum allowed size (%d > %d)", parsed.Path, resp.ContentLength, maxBytes)
	}

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if err != nil {
		c.recordEvent(parsed.String(), kind, "failed", sentBytes, int64(len(data)), false)
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		c.recordEvent(parsed.String(), kind, "failed", sentBytes, int64(len(data)), false)
		return nil, fmt.Errorf("%s exceeds maximum allowed size (%d bytes)", parsed.Path, maxBytes)
	}
	c.recordEvent(parsed.String(), kind, "complete", sentBytes, int64(len(data)), false)
	return data, nil
}

// DownloadRequest describes one component artifact download.
type DownloadRequest struct {
	ComponentID    string
	CandidateURLs  []string
	DestPath       string
	ExpectedSize   int64
	ExpectedSHA256 string
}

// DownloadResult reports verified completion metadata.
type DownloadResult struct {
	FilePath     string
	FinalURL     string
	ActualSHA256 string
	SizeBytes    int64
	ResumedBytes int64
	DurationMs   int64
	Attempts     []audit.MirrorAttempt
}

// DownloadVerified downloads an artifact with Range resume and mirror failover,
// verifies exact byte length and SHA-256 digest on disk, and atomically moves
// the verified file to req.DestPath.
func (c *Client) DownloadVerified(ctx context.Context, req DownloadRequest) (DownloadResult, error) {
	startTime := time.Now()
	if len(req.CandidateURLs) == 0 {
		return DownloadResult{}, errors.New("no download URLs provided")
	}
	if req.ExpectedSize <= 0 {
		return DownloadResult{}, errors.New("expected download size must be positive")
	}
	expectedSHA := strings.ToLower(strings.TrimSpace(req.ExpectedSHA256))
	if len(expectedSHA) != 64 {
		return DownloadResult{}, errors.New("expected SHA-256 must be 64 hex chars")
	}
	if err := os.MkdirAll(filepath.Dir(req.DestPath), 0o700); err != nil {
		return DownloadResult{}, fmt.Errorf("create download directory: %w", err)
	}

	// Fast path: if DestPath already exists and passes exact size + SHA-256 verification.
	if actual, ok := verifyFileSHA256(req.DestPath, req.ExpectedSize, expectedSHA); ok {
		return DownloadResult{
			FilePath:     req.DestPath,
			FinalURL:     req.CandidateURLs[0],
			ActualSHA256: actual,
			SizeBytes:    req.ExpectedSize,
			ResumedBytes: req.ExpectedSize,
			DurationMs:   time.Since(startTime).Milliseconds(),
		}, nil
	}

	partPath := partFilePath(req.DestPath, req.ComponentID, expectedSHA)
	if info, err := os.Lstat(partPath); err == nil {
		if !info.Mode().IsRegular() {
			return DownloadResult{}, &IntegrityError{Message: "partial download path is not a regular file"}
		}
		if info.Size() > req.ExpectedSize {
			_ = os.Remove(partPath)
		} else if info.Size() == req.ExpectedSize {
			if actual, ok := verifyFileSHA256(partPath, req.ExpectedSize, expectedSHA); ok {
				if err := os.Rename(partPath, req.DestPath); err != nil {
					return DownloadResult{}, err
				}
				return DownloadResult{
					FilePath:     req.DestPath,
					FinalURL:     req.CandidateURLs[0],
					ActualSHA256: actual,
					SizeBytes:    req.ExpectedSize,
					ResumedBytes: req.ExpectedSize,
					DurationMs:   time.Since(startTime).Milliseconds(),
				}, nil
			}
			_ = os.Remove(partPath)
		}
	}

	rounds := c.RetryRounds
	if rounds <= 0 {
		rounds = defaultRetryRounds
	}
	delay := c.RetryDelay
	if delay <= 0 {
		delay = defaultRetryDelay
	}

	var attempts []audit.MirrorAttempt
	var lastErr error
	var totalResumed int64
	initialPartSize := fileSizeOrZero(partPath)

	for round := 0; round < rounds; round++ {
		if round > 0 {
			if err := sleepContext(ctx, delay*time.Duration(round)); err != nil {
				return DownloadResult{Attempts: attempts}, err
			}
		}
		for idx, candidate := range req.CandidateURLs {
			if err := ctx.Err(); err != nil {
				return DownloadResult{Attempts: attempts}, err
			}
			attemptStart := time.Now()
			beforeSize := fileSizeOrZero(partPath)
			resumedFrom, received, err := c.downloadAttempt(ctx, req.ComponentID, candidate, partPath, req.ExpectedSize)
			if resumedFrom > 0 && initialPartSize > 0 && totalResumed == 0 {
				totalResumed = resumedFrom
			} else if resumedFrom > totalResumed {
				totalResumed = resumedFrom
			}
			attempt := audit.MirrorAttempt{
				URL:           candidate,
				Domain:        audit.HostOf(candidate),
				BytesReceived: received,
				ResumedFrom:   resumedFrom,
				DurationMs:    time.Since(attemptStart).Milliseconds(),
			}
			if err != nil {
				attempt.Status = "failed"
				attempt.Error = err.Error()
				attempts = append(attempts, attempt)
				c.recordEvent(candidate, "component", "failed", int64(len(candidate)), received, false)
				lastErr = err

				// Notify failover if another candidate follows.
				nextURL := nextCandidate(req.CandidateURLs, idx, round, rounds)
				if nextURL != "" && c.OnFailover != nil {
					c.OnFailover(FailoverEvent{
						ComponentID: req.ComponentID,
						FromURL:     candidate,
						ToURL:       nextURL,
						Reason:      err.Error(),
						SavedBytes:  fileSizeOrZero(partPath),
					})
				}
				// If partial file shrunk or corrupted, continue to next mirror cleanly.
				_ = beforeSize
				continue
			}

			// Verify complete file on disk before trusting or moving it.
			actualSHA, ok := verifyFileSHA256(partPath, req.ExpectedSize, expectedSHA)
			if !ok {
				_ = os.Remove(partPath)
				integrityErr := &IntegrityError{
					Message: fmt.Sprintf("SHA-256 mismatch for %s from %s (expected %s, got %s)", req.ComponentID, candidate, expectedSHA, actualSHA),
				}
				attempt.Status = "sha256_mismatch"
				attempt.Error = integrityErr.Error()
				attempts = append(attempts, attempt)
				c.recordEvent(candidate, "component", "failed", int64(len(candidate)), received, false)
				lastErr = integrityErr

				nextURL := nextCandidate(req.CandidateURLs, idx, round, rounds)
				if nextURL != "" && c.OnFailover != nil {
					c.OnFailover(FailoverEvent{
						ComponentID: req.ComponentID,
						FromURL:     candidate,
						ToURL:       nextURL,
						Reason:      "SHA-256 checksum mismatch",
						SavedBytes:  0,
					})
				}
				continue
			}

			if err := os.Rename(partPath, req.DestPath); err != nil {
				return DownloadResult{Attempts: attempts}, fmt.Errorf("commit verified download: %w", err)
			}
			attempt.Status = "verified"
			attempts = append(attempts, attempt)
			c.recordEvent(candidate, "component", "complete", int64(len(candidate)), received, true)
			return DownloadResult{
				FilePath:     req.DestPath,
				FinalURL:     candidate,
				ActualSHA256: actualSHA,
				SizeBytes:    req.ExpectedSize,
				ResumedBytes: totalResumed,
				DurationMs:   time.Since(startTime).Milliseconds(),
				Attempts:     attempts,
			}, nil
		}
	}

	if lastErr == nil {
		lastErr = errors.New("download failed across all mirrors")
	}
	return DownloadResult{Attempts: attempts}, lastErr
}

func nextCandidate(urls []string, idx, round, rounds int) string {
	if idx+1 < len(urls) {
		return urls[idx+1]
	}
	if round+1 < rounds && len(urls) > 0 {
		return urls[0]
	}
	return ""
}

func (c *Client) downloadAttempt(ctx context.Context, componentID, rawURL, partPath string, expectedSize int64) (int64, int64, error) {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !manifest.IsAllowedFeedURL(parsed, c.AllowLoopback) {
		return 0, 0, fmt.Errorf("refusing disallowed download URL %q", rawURL)
	}

	offset := fileSizeOrZero(partPath)
	if offset < 0 || offset >= expectedSize {
		_ = os.Remove(partPath)
		offset = 0
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	if err != nil {
		return 0, 0, err
	}
	req.Header.Set("User-Agent", defaultUserAgent)
	req.Header.Set("Accept", "*/*")
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}

	resp, err := c.httpClient().Do(req)
	if err != nil {
		return offset, 0, err
	}
	defer resp.Body.Close()

	// Handle 416 Range Not Satisfiable by discarding stale partial file and restarting once.
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && offset > 0 {
		_ = os.Remove(partPath)
		return c.downloadAttempt(ctx, componentID, rawURL, partPath, expectedSize)
	}

	var openFlags int
	var resumedFrom int64
	switch resp.StatusCode {
	case http.StatusPartialContent:
		if offset == 0 {
			return 0, 0, errors.New("server returned HTTP 206 without a Range request")
		}
		start, end, total, ok := parseContentRange(resp.Header.Get("Content-Range"), expectedSize)
		if !ok || start != offset || total != expectedSize || end < start {
			return offset, 0, fmt.Errorf("invalid Content-Range header %q for offset %d", resp.Header.Get("Content-Range"), offset)
		}
		openFlags = os.O_WRONLY | os.O_APPEND
		resumedFrom = offset
	case http.StatusOK:
		if resp.ContentLength > 0 && resp.ContentLength != expectedSize {
			return 0, 0, fmt.Errorf("content length mismatch: expected %d, got %d", expectedSize, resp.ContentLength)
		}
		openFlags = os.O_WRONLY | os.O_CREATE | os.O_TRUNC
		offset = 0
		resumedFrom = 0
	default:
		return offset, 0, fmt.Errorf("GET %s returned HTTP %d", parsed.String(), resp.StatusCode)
	}

	if info, statErr := os.Lstat(partPath); statErr == nil && !info.Mode().IsRegular() {
		return resumedFrom, 0, &IntegrityError{Message: "partial file is not a regular file"}
	}
	f, err := os.OpenFile(partPath, openFlags, 0o600)
	if err != nil {
		return resumedFrom, 0, fmt.Errorf("open partial file: %w", err)
	}
	defer f.Close()

	idleReader := newIdleTimeoutReader(ctx, resp.Body, c.idleTimeout())
	defer idleReader.Close()

	buf := make([]byte, 64*1024)
	var received int64
	writtenTotal := offset
	startTransfer := time.Now()
	lastEmit := time.Time{}

	emitProgress := func(force bool) {
		if c.OnProgress == nil {
			return
		}
		now := time.Now()
		if !force && !lastEmit.IsZero() && now.Sub(lastEmit) < defaultProgressIntervalMs*time.Millisecond {
			return
		}
		lastEmit = now
		elapsed := now.Sub(startTransfer).Seconds()
		var speed float64
		if elapsed > 0.05 {
			speed = float64(received) / elapsed
		}
		c.OnProgress(Progress{
			ComponentID:     componentID,
			URL:             parsed.String(),
			Domain:          parsed.Host,
			BytesDownloaded: writtenTotal,
			BytesTotal:      expectedSize,
			ResumedFrom:     resumedFrom,
			BytesPerSecond:  speed,
		})
	}
	emitProgress(true)

	for {
		n, readErr := idleReader.Read(buf)
		if n > 0 {
			if writtenTotal+int64(n) > expectedSize {
				_ = f.Close()
				_ = os.Remove(partPath)
				return resumedFrom, received, &IntegrityError{
					Message: fmt.Sprintf("download from %s exceeded declared size %d bytes", parsed.Host, expectedSize),
				}
			}
			if _, writeErr := f.Write(buf[:n]); writeErr != nil {
				return resumedFrom, received, fmt.Errorf("write partial file: %w", writeErr)
			}
			received += int64(n)
			writtenTotal += int64(n)
			emitProgress(false)
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return resumedFrom, received, readErr
		}
	}
	if err := f.Sync(); err != nil {
		return resumedFrom, received, err
	}
	emitProgress(true)

	if writtenTotal < expectedSize {
		return resumedFrom, received, fmt.Errorf("truncated download from %s: got %d of %d bytes", parsed.Host, writtenTotal, expectedSize)
	}
	if writtenTotal > expectedSize {
		_ = os.Remove(partPath)
		return resumedFrom, received, &IntegrityError{
			Message: fmt.Sprintf("oversized download from %s: got %d of %d bytes", parsed.Host, writtenTotal, expectedSize),
		}
	}
	return resumedFrom, received, nil
}

func (c *Client) recordEvent(rawURL, kind, state string, sent, received int64, verified bool) {
	if c.Audit != nil {
		c.Audit.RecordNetworkEvent(rawURL, kind, state, sent, received, verified)
	}
}

func partFilePath(destPath, componentID, sha string) string {
	short := sha
	if len(short) > 12 {
		short = short[:12]
	}
	safeID := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			return r
		}
		return '_'
	}, componentID)
	if safeID == "" {
		safeID = "artifact"
	}
	return filepath.Join(filepath.Dir(destPath), fmt.Sprintf("%s.%s.part", safeID, short))
}

func fileSizeOrZero(path string) int64 {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() {
		return 0
	}
	return info.Size()
}

func verifyFileSHA256(path string, expectedSize int64, expectedHex string) (string, bool) {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() != expectedSize {
		return "", false
	}
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()

	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, expectedSize+1))
	if err != nil || n != expectedSize {
		return "", false
	}
	actual := hex.EncodeToString(h.Sum(nil))
	matched := subtle.ConstantTimeCompare([]byte(actual), []byte(expectedHex)) == 1
	return actual, matched
}

func parseContentRange(header string, fallbackTotal int64) (int64, int64, int64, bool) {
	m := contentRangeRe.FindStringSubmatch(strings.TrimSpace(header))
	if len(m) != 4 {
		return 0, 0, 0, false
	}
	start, err1 := strconv.ParseInt(m[1], 10, 64)
	end, err2 := strconv.ParseInt(m[2], 10, 64)
	if err1 != nil || err2 != nil || start < 0 || end < start {
		return 0, 0, 0, false
	}
	var total int64
	if m[3] == "*" {
		total = fallbackTotal
	} else {
		var err3 error
		total, err3 = strconv.ParseInt(m[3], 10, 64)
		if err3 != nil || total <= end {
			return 0, 0, 0, false
		}
	}
	return start, end, total, true
}

func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

type idleTimeoutReader struct {
	ctx     context.Context
	src     io.ReadCloser
	timeout time.Duration
	timer   *time.Timer
	timed   bool
}

func newIdleTimeoutReader(ctx context.Context, src io.ReadCloser, timeout time.Duration) *idleTimeoutReader {
	r := &idleTimeoutReader{
		ctx:     ctx,
		src:     src,
		timeout: timeout,
	}
	r.timer = time.AfterFunc(timeout, func() {
		r.timed = true
		_ = src.Close()
	})
	return r
}

func (r *idleTimeoutReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	r.timer.Reset(r.timeout)
	n, err := r.src.Read(p)
	if err != nil && r.timed {
		return n, fmt.Errorf("download idle timeout after %s", r.timeout)
	}
	return n, err
}

func (r *idleTimeoutReader) Close() error {
	r.timer.Stop()
	return nil
}
