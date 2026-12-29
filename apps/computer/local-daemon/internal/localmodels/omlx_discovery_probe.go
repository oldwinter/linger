package localmodels

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptrace"
	"os"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	defaultOMLXAttachProbeTimeout      = 300 * time.Millisecond
	defaultOMLXAttachProbeRetryBackoff = 50 * time.Millisecond
	defaultOMLXAttachProbeRetryTimeout = 550 * time.Millisecond
	defaultOMLXAttachProbeTotalBudget  = defaultOMLXAttachProbeTimeout + defaultOMLXAttachProbeRetryBackoff + defaultOMLXAttachProbeRetryTimeout
	minOMLXAttachProbeRetryBackoff     = 2 * time.Millisecond
	maxOMLXAttachProbeBodyBytes        = 4096

	windowsErrorNetnameDeleted syscall.Errno = 64
	windowsWSAECONNABORTED     syscall.Errno = 10053
	windowsWSAECONNRESET       syscall.Errno = 10054
	windowsWSAETIMEDOUT        syscall.Errno = 10060
)

// ErrOMLXAttachEndpointUnavailable reports that a loopback oMLX endpoint
// configured in user settings did not confirm absence via connection refusal
// and could not be safely attached, preventing a duplicate managed oMLX launch.
var ErrOMLXAttachEndpointUnavailable = errors.New("omlx attach endpoint unavailable")

// OMLXProbeStatus classifies the outcome of a loopback oMLX /health probe.
type OMLXProbeStatus string

const (
	// OMLXProbeHealthy indicates a valid non-HTML HTTP 200 response from /health.
	OMLXProbeHealthy OMLXProbeStatus = "healthy"
	// OMLXProbeConnRefused indicates confirmed TCP connection refusal (no listener).
	OMLXProbeConnRefused OMLXProbeStatus = "connection_refused"
	// OMLXProbeCanceled indicates the caller's context was canceled or expired.
	OMLXProbeCanceled OMLXProbeStatus = "canceled"
	// OMLXProbeTimeout indicates the probe timed out waiting for /health.
	OMLXProbeTimeout OMLXProbeStatus = "timeout"
	// OMLXProbeConnReset indicates the connection reset or closed prematurely.
	OMLXProbeConnReset OMLXProbeStatus = "connection_reset"
	// OMLXProbeBusyStatus indicates a transient HTTP 429 or 5xx response.
	OMLXProbeBusyStatus OMLXProbeStatus = "busy_http_status"
	// OMLXProbeAuthRejected indicates an HTTP 401 or 403 response on /health.
	OMLXProbeAuthRejected OMLXProbeStatus = "auth_rejected"
	// OMLXProbeUnexpectedHTML indicates an HTTP 200 response serving HTML rather than oMLX.
	OMLXProbeUnexpectedHTML OMLXProbeStatus = "unexpected_html"
	// OMLXProbeUnexpectedResponse indicates a non-refused unexpected HTTP status or transport failure.
	OMLXProbeUnexpectedResponse OMLXProbeStatus = "unexpected_response"
	// OMLXProbeInvalidEndpoint indicates a non-loopback or malformed probe URL.
	OMLXProbeInvalidEndpoint OMLXProbeStatus = "invalid_endpoint"
)

// OMLXAttachProbeError describes why an existing loopback endpoint configured
// in ~/.omlx/settings.json blocked both read-only attach and fallback managed
// oMLX launch.
type OMLXAttachProbeError struct {
	BaseURL    string
	Status     OMLXProbeStatus
	HTTPStatus int
	Attempts   int
	Cause      error
}

// Error formats a credential-free diagnostic summary of the failed attach probe.
func (e *OMLXAttachProbeError) Error() string {
	if e == nil {
		return ErrOMLXAttachEndpointUnavailable.Error()
	}
	if e.HTTPStatus > 0 {
		return fmt.Sprintf(
			"%s at %s: status=%s http_status=%d attempts=%d",
			ErrOMLXAttachEndpointUnavailable.Error(),
			e.BaseURL,
			e.Status,
			e.HTTPStatus,
			e.Attempts,
		)
	}
	if e.Cause != nil {
		return fmt.Sprintf(
			"%s at %s: status=%s attempts=%d: %v",
			ErrOMLXAttachEndpointUnavailable.Error(),
			e.BaseURL,
			e.Status,
			e.Attempts,
			e.Cause,
		)
	}
	return fmt.Sprintf(
		"%s at %s: status=%s attempts=%d",
		ErrOMLXAttachEndpointUnavailable.Error(),
		e.BaseURL,
		e.Status,
		e.Attempts,
	)
}

// Is matches ErrOMLXAttachEndpointUnavailable for errors.Is checks.
func (e *OMLXAttachProbeError) Is(target error) bool {
	return target == ErrOMLXAttachEndpointUnavailable
}

// Unwrap returns the underlying non-context transport error, if any, without
// exposing per-attempt probe context deadlines as caller context expiration.
func (e *OMLXAttachProbeError) Unwrap() error {
	if e == nil || e.Cause == nil {
		return nil
	}
	if errors.Is(e.Cause, context.DeadlineExceeded) || errors.Is(e.Cause, context.Canceled) {
		return nil
	}
	return e.Cause
}

type omlxProbeOutcome struct {
	status          OMLXProbeStatus
	httpStatus      int
	resolvedBaseURL string
	err             error
}

func (o omlxProbeOutcome) transient() bool {
	switch o.status {
	case OMLXProbeTimeout, OMLXProbeConnReset, OMLXProbeBusyStatus:
		return true
	default:
		return false
	}
}

func omlxParentContextErr(ctx context.Context, now time.Time) error {
	if ctx == nil {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if dl, ok := ctx.Deadline(); ok && !dl.After(now) {
		if err := ctx.Err(); err != nil {
			return err
		}
		return context.DeadlineExceeded
	}
	return nil
}

func omlxAttemptDeadlineErr(probeCtx context.Context, attemptDeadline, now time.Time) error {
	if probeCtx != nil {
		if err := probeCtx.Err(); err != nil {
			return err
		}
	}
	if !attemptDeadline.IsZero() && !attemptDeadline.After(now) {
		if probeCtx != nil {
			if err := probeCtx.Err(); err != nil {
				return err
			}
		}
		return context.DeadlineExceeded
	}
	return nil
}

func probeOMLXAttachLoopback(ctx context.Context, baseURL string, configuredTimeout time.Duration, baseClient *http.Client) (omlxProbeOutcome, int) {
	return probeOMLXAttachLoopbackWithHooks(ctx, baseURL, configuredTimeout, baseClient, nil, nil)
}

func probeOMLXAttachLoopbackWithHooks(
	ctx context.Context,
	baseURL string,
	configuredTimeout time.Duration,
	baseClient *http.Client,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
) (omlxProbeOutcome, int) {
	now := time.Now()
	if ctx == nil {
		ctx = context.Background()
	}
	if err := omlxParentContextErr(ctx, now); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, 0
	}
	endpoint := canonicalOMLXLoopbackURL(strings.TrimRight(baseURL, "/") + "/health")
	if endpoint == "" {
		return omlxProbeOutcome{status: OMLXProbeInvalidEndpoint}, 0
	}

	explicit := configuredTimeout > 0
	totalBudget := defaultOMLXAttachProbeTotalBudget
	if explicit {
		totalBudget = configuredTimeout
	}
	probeDeadline := now.Add(totalBudget)
	if parentDeadline, ok := ctx.Deadline(); ok && parentDeadline.Before(probeDeadline) {
		probeDeadline = parentDeadline
		totalBudget = probeDeadline.Sub(now)
	}

	initialTimeout := defaultOMLXAttachProbeTimeout
	backoff := defaultOMLXAttachProbeRetryBackoff
	maxRetryTimeout := defaultOMLXAttachProbeRetryTimeout
	if explicit || totalBudget < defaultOMLXAttachProbeTotalBudget {
		initialTimeout = totalBudget / 3
		if initialTimeout <= 0 {
			initialTimeout = totalBudget
		}
		backoff = min(defaultOMLXAttachProbeRetryBackoff, totalBudget/18)
		if explicit {
			maxRetryTimeout = totalBudget
		}
	}

	attempt1Deadline := now.Add(initialTimeout)
	if attempt1Deadline.After(probeDeadline) {
		attempt1Deadline = probeDeadline
	}
	first, issuedFirst := probeOMLXHealthLoopbackUntilWithHooks(ctx, endpoint, attempt1Deadline, baseClient, detectFamilies, rawDial)
	if !issuedFirst {
		return first, 0
	}
	if !first.transient() {
		return first, 1
	}
	postFirstNow := time.Now()
	if err := omlxParentContextErr(ctx, postFirstNow); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, 1
	}

	remaining := probeDeadline.Sub(postFirstNow)
	if remaining <= 0 {
		return first, 1
	}
	sleepDur := min(backoff, remaining/2)
	if sleepDur >= minOMLXAttachProbeRetryBackoff {
		if err := sleepOMLXProbeBackoff(ctx, sleepDur); err != nil {
			return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, 1
		}
	}

	retryStart := time.Now()
	if err := omlxParentContextErr(ctx, retryStart); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, 1
	}
	if !retryStart.Before(probeDeadline) {
		return first, 1
	}
	attempt2Deadline := probeDeadline
	if retryCap := retryStart.Add(maxRetryTimeout); retryCap.Before(attempt2Deadline) {
		attempt2Deadline = retryCap
	}
	second, issuedSecond := probeOMLXHealthLoopbackUntilWithHooks(ctx, endpoint, attempt2Deadline, baseClient, detectFamilies, rawDial)
	if !issuedSecond {
		if second.status == OMLXProbeCanceled {
			return second, 1
		}
		return first, 1
	}
	return second, 2
}

func probeOMLXHealthLoopback(ctx context.Context, baseURL string, timeout time.Duration, baseClient *http.Client) omlxProbeOutcome {
	return probeOMLXHealthLoopbackWithHooks(ctx, baseURL, timeout, baseClient, nil, nil)
}

func probeOMLXHealthLoopbackWithHooks(
	ctx context.Context,
	baseURL string,
	timeout time.Duration,
	baseClient *http.Client,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
) omlxProbeOutcome {
	now := time.Now()
	if ctx == nil {
		ctx = context.Background()
	}
	if err := omlxParentContextErr(ctx, now); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}
	}
	endpoint := canonicalOMLXLoopbackURL(strings.TrimRight(baseURL, "/") + "/health")
	if endpoint == "" {
		return omlxProbeOutcome{status: OMLXProbeInvalidEndpoint}
	}
	if timeout <= 0 {
		timeout = defaultOMLXAttachProbeTimeout
	}
	attemptDeadline := now.Add(timeout)
	if parentDeadline, ok := ctx.Deadline(); ok && parentDeadline.Before(attemptDeadline) {
		attemptDeadline = parentDeadline
	}
	outcome, _ := probeOMLXHealthLoopbackUntilWithHooks(ctx, endpoint, attemptDeadline, baseClient, detectFamilies, rawDial)
	return outcome
}

func probeOMLXHealthLoopbackUntilWithHooks(
	ctx context.Context,
	validatedEndpoint string,
	attemptDeadline time.Time,
	baseClient *http.Client,
	detectFamilies omlxLocalhostFamilyDetector,
	rawDial omlxLoopbackDialFunc,
) (omlxProbeOutcome, bool) {
	entryNow := time.Now()
	if err := omlxParentContextErr(ctx, entryNow); err != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: err}, false
	}
	remaining := attemptDeadline.Sub(entryNow)
	if remaining <= 0 {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: context.DeadlineExceeded}, false
	}
	needV4, needV6 := true, true
	if target, ok := parseOMLXDialTarget(validatedEndpoint); ok && target.hasTarget && target.ip == nil {
		needV4, needV6 = resolveOMLXLocalhostFamilies(detectFamilies)
	}
	attemptFamilies := func() (bool, bool) {
		return needV4, needV6
	}
	probeCtx, cancel := context.WithDeadline(ctx, attemptDeadline)
	defer cancel()
	var connectedHost atomic.Pointer[string]
	recordConnectedHost := func(host string) {
		if host == "" {
			return
		}
		h := host
		connectedHost.CompareAndSwap(nil, &h)
	}
	client := wrapOneShotOMLXDiscoveryHTTPClientWithHooks(baseClient, remaining, attemptFamilies, rawDial, recordConnectedHost)
	client.Jar = nil
	defer closeOwnedHTTPTransport(client)
	traceCtx := httptrace.WithClientTrace(probeCtx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if info.Conn == nil {
				return
			}
			if ip, _, _, ok := extractOMLXDialTCPAddr(info.Conn.RemoteAddr()); ok {
				recordConnectedHost(ip.String())
			}
		},
	})
	req, err := http.NewRequestWithContext(traceCtx, http.MethodGet, validatedEndpoint, nil)
	if err != nil {
		return omlxProbeOutcome{status: OMLXProbeInvalidEndpoint, err: err}, false
	}
	ApplyOMLXCacheStoreOffHeader(req.Header)
	resp, err := client.Do(req)
	if err != nil {
		return classifyOMLXProbeTransportErrorWithFamilies(ctx, probeCtx, attemptDeadline, time.Now(), validatedEndpoint, err, needV4, needV6), true
	}
	if resp.Body != nil {
		defer func() { _ = resp.Body.Close() }()
	}
	headerNow := time.Now()
	if parentErr := omlxParentContextErr(ctx, headerNow); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}, true
	}
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return omlxProbeOutcome{status: OMLXProbeAuthRejected, httpStatus: resp.StatusCode}, true
	case resp.StatusCode == http.StatusTooManyRequests || (resp.StatusCode >= 500 && resp.StatusCode <= 599):
		return omlxProbeOutcome{status: OMLXProbeBusyStatus, httpStatus: resp.StatusCode}, true
	case resp.StatusCode != http.StatusOK:
		return omlxProbeOutcome{status: OMLXProbeUnexpectedResponse, httpStatus: resp.StatusCode}, true
	}
	if isOMLXHTMLResponseHeaders(resp.Header) {
		return omlxProbeOutcome{status: OMLXProbeUnexpectedHTML, httpStatus: http.StatusOK}, true
	}
	if attemptErr := omlxAttemptDeadlineErr(probeCtx, attemptDeadline, headerNow); attemptErr != nil {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: attemptErr}, true
	}
	var bodySample []byte
	var readErr error
	if resp.Body != nil {
		bodySample, readErr = io.ReadAll(io.LimitReader(resp.Body, maxOMLXAttachProbeBodyBytes))
	}
	doneNow := time.Now()
	if parentErr := omlxParentContextErr(ctx, doneNow); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}, true
	}
	if isOMLXHTMLBodySample(bodySample) {
		return omlxProbeOutcome{status: OMLXProbeUnexpectedHTML, httpStatus: http.StatusOK}, true
	}
	if readErr != nil {
		return classifyOMLXProbeReadError(ctx, probeCtx, attemptDeadline, doneNow, readErr), true
	}
	if attemptErr := omlxAttemptDeadlineErr(probeCtx, attemptDeadline, doneNow); attemptErr != nil {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: attemptErr}, true
	}
	resolvedHost := ""
	if recorded := connectedHost.Load(); recorded != nil {
		resolvedHost = *recorded
	}
	return omlxProbeOutcome{
		status:          OMLXProbeHealthy,
		httpStatus:      http.StatusOK,
		resolvedBaseURL: resolvedOMLXProbeBaseURL(validatedEndpoint, resolvedHost),
	}, true
}

func classifyOMLXProbeTransportError(parentCtx, probeCtx context.Context, attemptDeadline, now time.Time, validatedEndpoint string, err error) omlxProbeOutcome {
	needV4, needV6 := true, true
	if target, ok := parseOMLXDialTarget(validatedEndpoint); ok && target.hasTarget && target.ip == nil {
		needV4, needV6 = detectOMLXLocalhostFamilies()
	}
	return classifyOMLXProbeTransportErrorWithFamilies(parentCtx, probeCtx, attemptDeadline, now, validatedEndpoint, err, needV4, needV6)
}

func classifyOMLXProbeTransportErrorWithFamilies(
	parentCtx, probeCtx context.Context,
	attemptDeadline, now time.Time,
	validatedEndpoint string,
	err error,
	needV4, needV6 bool,
) omlxProbeOutcome {
	if parentErr := omlxParentContextErr(parentCtx, now); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}
	}
	if attemptErr := omlxAttemptDeadlineErr(probeCtx, attemptDeadline, now); attemptErr != nil {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: attemptErr}
	}
	if isOMLXProbeTimeout(probeCtx, attemptDeadline, now, err) {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: err}
	}
	if isOMLXProbeConnRefusedAtEndpointWithFamilies(err, validatedEndpoint, runtime.GOOS, needV4, needV6) {
		return omlxProbeOutcome{status: OMLXProbeConnRefused, err: err}
	}
	if isOMLXProbeConnResetOrEOF(err) {
		return omlxProbeOutcome{status: OMLXProbeConnReset, err: err}
	}
	return omlxProbeOutcome{status: OMLXProbeUnexpectedResponse, err: err}
}

func classifyOMLXProbeReadError(parentCtx, probeCtx context.Context, attemptDeadline, now time.Time, err error) omlxProbeOutcome {
	if parentErr := omlxParentContextErr(parentCtx, now); parentErr != nil {
		return omlxProbeOutcome{status: OMLXProbeCanceled, err: parentErr}
	}
	if attemptErr := omlxAttemptDeadlineErr(probeCtx, attemptDeadline, now); attemptErr != nil {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: attemptErr}
	}
	if isOMLXProbeTimeout(probeCtx, attemptDeadline, now, err) {
		return omlxProbeOutcome{status: OMLXProbeTimeout, err: err}
	}
	if isOMLXProbeConnResetOrEOF(err) {
		return omlxProbeOutcome{status: OMLXProbeConnReset, err: err}
	}
	return omlxProbeOutcome{status: OMLXProbeUnexpectedResponse, err: err}
}

func isOMLXProbeTimeout(probeCtx context.Context, attemptDeadline, now time.Time, err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, os.ErrDeadlineExceeded) ||
		errors.Is(err, syscall.ETIMEDOUT) ||
		errors.Is(err, windowsWSAETIMEDOUT) {
		return true
	}
	if hasNestedOMLXTimeout(err) {
		return true
	}
	return omlxAttemptDeadlineErr(probeCtx, attemptDeadline, now) != nil
}

func hasNestedOMLXTimeout(err error) bool {
	type timeoutClassifier interface {
		Timeout() bool
	}
	type singleUnwrapper interface {
		Unwrap() error
	}
	type multiUnwrapper interface {
		Unwrap() []error
	}
	stack := []error{err}
	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if cur == nil {
			continue
		}
		if tc, ok := cur.(timeoutClassifier); ok && tc.Timeout() {
			return true
		}
		if mu, ok := cur.(multiUnwrapper); ok {
			stack = append(stack, mu.Unwrap()...)
			continue
		}
		if su, ok := cur.(singleUnwrapper); ok {
			if next := su.Unwrap(); next != nil {
				stack = append(stack, next)
			}
		}
	}
	return false
}

func isOMLXProbeConnResetOrEOF(err error) bool {
	return isOMLXProbeConnResetOrEOFForOS(err, runtime.GOOS)
}

func isOMLXProbeConnResetOrEOFForOS(err error, goos string) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) ||
		errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) ||
		errors.Is(err, syscall.ECONNABORTED) ||
		errors.Is(err, syscall.EPIPE) ||
		errors.Is(err, windowsWSAECONNRESET) ||
		errors.Is(err, windowsWSAECONNABORTED) {
		return true
	}
	return goos == "windows" && errors.Is(err, windowsErrorNetnameDeleted)
}

func isOMLXHTMLResponseHeaders(hdr http.Header) bool {
	for _, v := range hdr.Values("Content-Type") {
		if isOMLXHTMLMediaType(v) {
			return true
		}
	}
	return false
}

func isOMLXHTMLMediaType(contentType string) bool {
	rawCT := strings.TrimFunc(contentType, isOMLXMarkupTrimRune)
	if rawCT == "" {
		return false
	}
	if mediaType, _, err := mime.ParseMediaType(rawCT); err == nil {
		return isOMLXMarkupMediaTypeName(mediaType)
	}
	for _, part := range strings.Split(rawCT, ",") {
		candidate := part
		if semi := strings.IndexByte(candidate, ';'); semi >= 0 {
			candidate = candidate[:semi]
		}
		if isOMLXMarkupMediaTypeName(candidate) {
			return true
		}
	}
	return false
}

func isOMLXMarkupMediaTypeName(mediaType string) bool {
	mt := strings.ToLower(strings.TrimFunc(mediaType, isOMLXMarkupTrimRune))
	switch mt {
	case "text/html", "application/xhtml+xml", "text/xml", "application/xml":
		return true
	default:
		return strings.Contains(mt, "/") && strings.HasSuffix(mt, "+xml")
	}
}

func isOMLXMarkupTrimRune(r rune) bool {
	return r <= 0x20 || r == 0x7f || r == '\ufeff' || unicode.IsSpace(r)
}

func isOMLXHTMLBodySample(sample []byte) bool {
	truncated := len(sample) >= maxOMLXAttachProbeBodyBytes
	trimmed := stripOMLXMarkupPreamble(sample)
	if len(trimmed) == 0 {
		return truncated
	}
	if trimmed[0] == '<' {
		return true
	}
	return truncated && isPartialOMLXPreambleAtCap(trimmed)
}

func stripOMLXMarkupPreamble(sample []byte) []byte {
	cur := sample
	for len(cur) > 0 {
		if cur[0] <= 0x20 || cur[0] == 0x7f {
			cur = cur[1:]
			continue
		}
		switch {
		case bytes.HasPrefix(cur, []byte("\xef\xbb\xbf")):
			cur = cur[3:]
			continue
		case bytes.HasPrefix(cur, []byte("\xfe\xff")), bytes.HasPrefix(cur, []byte("\xff\xfe")):
			cur = cur[2:]
			continue
		}
		r, size := utf8.DecodeRune(cur)
		if r != utf8.RuneError && size > 1 && unicode.IsSpace(r) {
			cur = cur[size:]
			continue
		}
		break
	}
	return cur
}

func isPartialOMLXPreambleAtCap(buf []byte) bool {
	switch len(buf) {
	case 1:
		switch buf[0] {
		case 0xc2, 0xe1, 0xe2, 0xe3, 0xef, 0xfe, 0xff:
			return true
		}
	case 2:
		switch {
		case buf[0] == 0xef && buf[1] == 0xbb,
			buf[0] == 0xe1 && buf[1] == 0x9a,
			buf[0] == 0xe2 && (buf[1] == 0x80 || buf[1] == 0x81),
			buf[0] == 0xe3 && buf[1] == 0x80:
			return true
		}
	}
	return false
}

func sleepOMLXProbeBackoff(ctx context.Context, d time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return ctx.Err()
	}
}
