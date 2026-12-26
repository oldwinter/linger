package app

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type syntheticCanceledWrapper struct {
	inner error
}

func (w syntheticCanceledWrapper) Error() string { return "synthetic canceled wrapper" }

func (w syntheticCanceledWrapper) Unwrap() error { return w.inner }

func (w syntheticCanceledWrapper) Is(target error) bool {
	return errors.Is(target, context.Canceled)
}

type incomparableValueError struct {
	detail any
}

func (incomparableValueError) Error() string { return "incomparable value error" }

type panickingIsError struct{}

func (panickingIsError) Error() string { return "panicking Is error" }

func (panickingIsError) Is(error) bool { panic("boom in Is") }

type panickingAsError struct{}

func (panickingAsError) Error() string { return "panicking As error" }

func (panickingAsError) As(any) bool { panic("boom in As") }

type panickingSingleUnwrapError struct{}

func (panickingSingleUnwrapError) Error() string { return "panicking single unwrap error" }

func (panickingSingleUnwrapError) Unwrap() error { panic("boom in Unwrap") }

type panickingMultiUnwrapError struct{}

func (panickingMultiUnwrapError) Error() string { return "panicking multi unwrap error" }

func (panickingMultiUnwrapError) Unwrap() []error { panic("boom in multi Unwrap") }

type cyclicSingleUnwrapError struct{}

func (cyclicSingleUnwrapError) Error() string { return "cyclic single unwrap error" }

func (e cyclicSingleUnwrapError) Unwrap() error { return e }

type cyclicMultiUnwrapError struct{}

func (cyclicMultiUnwrapError) Error() string { return "cyclic multi unwrap error" }

func (e cyclicMultiUnwrapError) Unwrap() []error { return []error{e} }

type guardedFormatCycleError struct {
	child       error
	formatCalls atomic.Int64
}

func (e *guardedFormatCycleError) Error() string {
	e.formatCalls.Add(1)
	if e.child != nil {
		return "guarded cycle: " + e.child.Error()
	}
	return "guarded cycle"
}

func (e *guardedFormatCycleError) Unwrap() error { return e.child }

func TestInternalErrorOnlySuppressesCanceledRequest(t *testing.T) {
	t.Parallel()
	testCanceledRequestErrorBoundary(t, func(a *App, c *gin.Context, err error) { a.internalError(c, "test handler", err) })
}

func TestDocumentErrorOnlySuppressesCanceledRequest(t *testing.T) {
	t.Parallel()
	testCanceledRequestErrorBoundary(t, func(a *App, c *gin.Context, err error) {
		if !a.writeUnifiedDocumentError(c, "list Room Documents", err) {
			t.Fatal("error not handled")
		}
	})
}

func testCanceledRequestErrorBoundary(t *testing.T, handle func(*App, *gin.Context, error)) {
	t.Helper()
	streamResetCause := errors.New("stream reset by phone")
	customDeadlineCause := errors.New("request deadline cause")
	for _, tc := range []struct {
		name               string
		canceled, deadline bool
		cause              error
		err                error
		quiet              bool
	}{
		{"canceled", true, false, nil, context.Canceled, true},
		{"wrapped", true, false, nil, fmt.Errorf("query: %w", context.Canceled), true},
		{"joined cancellations", true, false, nil, errors.Join(context.Canceled, context.Canceled), true},
		{"WithCancelCause sentinel", true, false, streamResetCause, fmt.Errorf("probe: %w", streamResetCause), true},
		{"WithCancelCause mixed failure", true, false, streamResetCause, errors.Join(streamResetCause, errors.New("database unavailable")), false},
		{"dependency canceled while request live", false, false, nil, context.Canceled, false},
		{"custom sentinel while request live", false, false, nil, streamResetCause, false},
		{"deadline", false, true, nil, context.DeadlineExceeded, false},
		{"WithTimeoutCause custom sentinel", false, true, customDeadlineCause, fmt.Errorf("probe: %w", customDeadlineCause), false},
		{"mixed failure", true, false, nil, errors.Join(context.Canceled, errors.New("database unavailable")), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			if tc.canceled {
				if tc.cause != nil {
					var cancel context.CancelCauseFunc
					ctx, cancel = context.WithCancelCause(ctx)
					cancel(tc.cause)
				} else {
					var cancel context.CancelFunc
					ctx, cancel = context.WithCancel(ctx)
					cancel()
				}
			}
			if tc.deadline {
				if tc.cause != nil {
					var stop context.CancelFunc
					ctx, stop = context.WithTimeoutCause(t.Context(), -time.Second, tc.cause)
					defer stop()
				} else {
					var stop context.CancelFunc
					ctx, stop = context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
					defer stop()
				}
			}
			var logs bytes.Buffer
			a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
			response := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(response)
			c.Request = httptest.NewRequest(http.MethodPost, "/v0/test?secret=hidden", nil).WithContext(ctx)
			c.Set("request_id", "test-request")
			handle(a, c, tc.err)
			if tc.quiet {
				if c.Writer.Written() || !c.IsAborted() || !c.GetBool("request_canceled") {
					t.Fatalf("canceled request wrote response: %s", response.Body.String())
				}
				if !strings.Contains(logs.String(), `"level":"INFO"`) || !strings.Contains(logs.String(), `"outcome":"request_canceled"`) {
					t.Fatalf("missing cancellation outcome: %s", logs.String())
				}
			} else if response.Code != http.StatusInternalServerError || !strings.Contains(logs.String(), `"level":"ERROR"`) {
				t.Fatalf("real error hidden: %d %s", response.Code, logs.String())
			}
			if strings.Contains(logs.String(), "hidden") {
				t.Fatal("query string leaked")
			}
		})
	}
}

func TestRequestContextDoesNotLogCanceledRequestAsHTTP200(t *testing.T) {
	t.Parallel()
	var logs bytes.Buffer
	a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
	engine := gin.New()
	engine.Use(a.requestContext())
	engine.GET("/v0/test", func(c *gin.Context) { a.internalError(c, "test handler", context.Canceled) })
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/v0/test", nil).WithContext(ctx))
	if response.Body.Len() != 0 {
		t.Fatalf("unexpected body: %s", response.Body.String())
	}
	if strings.Count(logs.String(), `"outcome":"request_canceled"`) != 2 || strings.Contains(logs.String(), `"status":200`) {
		t.Fatalf("cancellation logged as success: %s", logs.String())
	}
}

func TestRequestCancellationEdgeCasesAcrossHandlers(t *testing.T) {
	pgConnFailure := &pgconn.PgError{Code: "08006", Message: "connection failure"}
	streamReset := errors.New("stream reset by phone")
	singleChildResetJoin := errors.Join(streamReset, nil)
	nestedSingleChildResetJoin := errors.Join(errors.Join(streamReset, nil), nil)
	customDeadline := errors.New("custom deadline sentinel")
	singleChildDeadlineJoin := errors.Join(customDeadline, nil)
	incomparableErr := incomparableValueError{detail: []string{"x"}}
	mixedCancelPG := errors.Join(context.Canceled, pgConnFailure)
	wrappedMixedCancelPG := fmt.Errorf("wrap: %w", mixedCancelPG)
	mixedResetPG := errors.Join(streamReset, pgConnFailure)
	mixedDeadlinePG := errors.Join(context.DeadlineExceeded, pgConnFailure)
	wrappedMixedDeadlinePG := fmt.Errorf("wrap: %w", mixedDeadlinePG)
	mixedCustomDeadlinePG := errors.Join(customDeadline, pgConnFailure)
	var typedNilURLErr *url.Error

	type handlerSpec struct {
		name              string
		call              func(a *App, c *gin.Context, err error)
		wantFailureStatus int
		wantPGStatus      int
		wantDeadline504   bool
	}
	handlers := []handlerSpec{
		{
			name:              "internalError",
			call:              func(a *App, c *gin.Context, err error) { a.internalError(c, "test handler", err) },
			wantFailureStatus: http.StatusInternalServerError,
			wantPGStatus:      http.StatusServiceUnavailable,
		},
		{
			name: "writeAgentRuntimeStateError",
			call: func(a *App, c *gin.Context, err error) {
				if !a.writeAgentRuntimeStateError(c, "touch Local Computer", err) {
					t.Fatal("error not handled")
				}
			},
			wantFailureStatus: http.StatusInternalServerError,
			wantPGStatus:      http.StatusServiceUnavailable,
		},
		{
			name:              "writeSystemTelemetryFailure",
			call:              func(a *App, c *gin.Context, err error) { a.writeSystemTelemetryFailure(c, "computer_1", err) },
			wantFailureStatus: http.StatusBadGateway,
			wantPGStatus:      http.StatusBadGateway,
			wantDeadline504:   true,
		},
	}

	type edgeCase struct {
		name      string
		makeCtx   func(t *testing.T) context.Context
		err       error
		wantQuiet bool
		wantPG    bool
		want504   bool
	}

	cases := []edgeCase{
		{
			name: "WithCancelCause DeadlineExceeded with HTTP2 context.Canceled",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(context.DeadlineExceeded)
				return ctx
			},
			err:     fmt.Errorf("probe: %w", context.Canceled),
			want504: true,
		},
		{
			name: "WithCancelCause wrapped DeadlineExceeded with HTTP2 context.Canceled",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(fmt.Errorf("budget: %w", context.DeadlineExceeded))
				return ctx
			},
			err:     fmt.Errorf("probe: %w", context.Canceled),
			want504: true,
		},
		{
			name: "WithCancelCause DeadlineExceeded with HTTP1 context.DeadlineExceeded",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(context.DeadlineExceeded)
				return ctx
			},
			err:     fmt.Errorf("probe: %w", context.DeadlineExceeded),
			want504: true,
		},
		{
			name: "synthetic Is(Canceled) wrapper around pgconn 08006",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancel(t.Context())
				cancel()
				return ctx
			},
			err:    syntheticCanceledWrapper{inner: pgConnFailure},
			wantPG: true,
		},
		{
			name: "wrapped join containing synthetic Is(Canceled) wrapper around pgconn 08006",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancel(t.Context())
				cancel()
				return ctx
			},
			err:    fmt.Errorf("query: %w", errors.Join(context.Canceled, syntheticCanceledWrapper{inner: pgConnFailure})),
			wantPG: true,
		},
		{
			name: "synthetic Is(Canceled) leaf with nil unwrap",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancel(t.Context())
				cancel()
				return ctx
			},
			err:       syntheticCanceledWrapper{inner: nil},
			wantQuiet: true,
		},
		{
			name: "incomparable value error as WithCancelCause does not panic",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(incomparableErr)
				return ctx
			},
			err: fmt.Errorf("probe: %w", incomparableErr),
		},
		{
			name: "incomparable value error as WithTimeoutCause does not panic",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithTimeoutCause(t.Context(), -time.Second, incomparableErr)
				t.Cleanup(cancel)
				return ctx
			},
			err: fmt.Errorf("probe: %w", incomparableErr),
		},
		{
			name: "single-child errors.Join(reset, nil) cause with wrapped join error",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(singleChildResetJoin)
				return ctx
			},
			err:       fmt.Errorf("probe: %w", singleChildResetJoin),
			wantQuiet: true,
		},
		{
			name: "single-child errors.Join(reset, nil) cause with unwrapped reset error",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(singleChildResetJoin)
				return ctx
			},
			err:       fmt.Errorf("probe: %w", streamReset),
			wantQuiet: true,
		},
		{
			name: "nested single-child join cause matches",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(nestedSingleChildResetJoin)
				return ctx
			},
			err:       fmt.Errorf("probe: %w", streamReset),
			wantQuiet: true,
		},
		{
			name: "single-child join cause rejects multi-child mixed error",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(singleChildResetJoin)
				return ctx
			},
			err: errors.Join(streamReset, errors.New("probe boom")),
		},
		{
			name: "single-child WithTimeoutCause errors.Join(deadline, nil) maps deadline",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithTimeoutCause(t.Context(), -time.Second, singleChildDeadlineJoin)
				t.Cleanup(cancel)
				return ctx
			},
			err:     fmt.Errorf("probe: %w", singleChildDeadlineJoin),
			want504: true,
		},
		{
			name: "mixed cancel cause errors.Join(Canceled, pg08006) HTTP1 stays visible",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(mixedCancelPG)
				return ctx
			},
			err:    fmt.Errorf("probe: %w", mixedCancelPG),
			wantPG: true,
		},
		{
			name: "mixed cancel cause errors.Join(Canceled, pg08006) HTTP2 Canceled stays visible",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(mixedCancelPG)
				return ctx
			},
			err: fmt.Errorf("probe: %w", context.Canceled),
		},
		{
			name: "wrapped mixed cancel cause HTTP1 stays visible",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(wrappedMixedCancelPG)
				return ctx
			},
			err:    fmt.Errorf("probe: %w", wrappedMixedCancelPG),
			wantPG: true,
		},
		{
			name: "wrapped mixed cancel cause HTTP2 Canceled stays visible",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(wrappedMixedCancelPG)
				return ctx
			},
			err: fmt.Errorf("probe: %w", context.Canceled),
		},
		{
			name: "mixed custom cancel cause errors.Join(reset, pg08006) stays visible",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(mixedResetPG)
				return ctx
			},
			err:    fmt.Errorf("probe: %w", mixedResetPG),
			wantPG: true,
		},
		{
			name: "mixed deadline cancel cause errors.Join(DeadlineExceeded, pg08006) HTTP1 not 504",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(mixedDeadlinePG)
				return ctx
			},
			err:    fmt.Errorf("probe: %w", mixedDeadlinePG),
			wantPG: true,
		},
		{
			name: "mixed deadline cancel cause errors.Join(DeadlineExceeded, pg08006) HTTP2 not 504",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(mixedDeadlinePG)
				return ctx
			},
			err: fmt.Errorf("probe: %w", context.Canceled),
		},
		{
			name: "wrapped mixed deadline cancel cause HTTP2 not 504",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(wrappedMixedDeadlinePG)
				return ctx
			},
			err: fmt.Errorf("probe: %w", context.Canceled),
		},
		{
			name: "WithTimeoutCause mixed errors.Join(customTimeout, pg08006) HTTP1 not 504",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithTimeoutCause(t.Context(), -time.Second, mixedCustomDeadlinePG)
				t.Cleanup(cancel)
				return ctx
			},
			err:    fmt.Errorf("probe: %w", mixedCustomDeadlinePG),
			wantPG: true,
		},
		{
			name: "WithTimeoutCause mixed errors.Join(customTimeout, pg08006) HTTP2 not 504",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithTimeoutCause(t.Context(), -time.Second, mixedCustomDeadlinePG)
				t.Cleanup(cancel)
				return ctx
			},
			err: fmt.Errorf("probe: %w", context.DeadlineExceeded),
		},
		{
			name: "typed-nil cause (*url.Error)(nil) with unrelated error does not panic",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(typedNilURLErr)
				return ctx
			},
			err: io.ErrUnexpectedEOF,
		},
		{
			name: "panicking Is cause with unrelated error does not panic",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(panickingIsError{})
				return ctx
			},
			err: io.ErrUnexpectedEOF,
		},
		{
			name: "panicking single Unwrap cause with unrelated error does not panic",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(panickingSingleUnwrapError{})
				return ctx
			},
			err: io.ErrUnexpectedEOF,
		},
		{
			name: "panicking multi Unwrap cause with unrelated error does not panic",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(panickingMultiUnwrapError{})
				return ctx
			},
			err: io.ErrUnexpectedEOF,
		},
		{
			name: "cyclic single Unwrap cause terminates without panic",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(cyclicSingleUnwrapError{})
				return ctx
			},
			err: io.ErrUnexpectedEOF,
		},
		{
			name: "cyclic multi Unwrap cause terminates without panic",
			makeCtx: func(t *testing.T) context.Context {
				ctx, cancel := context.WithCancelCause(t.Context())
				cancel(cyclicMultiUnwrapError{})
				return ctx
			},
			err: io.ErrUnexpectedEOF,
		},
	}

	for _, h := range handlers {
		t.Run(h.name, func(t *testing.T) {
			for _, tc := range cases {
				t.Run(tc.name, func(t *testing.T) {
					var logs bytes.Buffer
					a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
					response := httptest.NewRecorder()
					c, _ := gin.CreateTestContext(response)
					c.Request = httptest.NewRequest(http.MethodGet, "/v0/test", nil).WithContext(tc.makeCtx(t))
					c.Set("request_id", "req-edge-test")

					h.call(a, c, tc.err)

					if tc.wantQuiet {
						if c.Writer.Written() || !c.IsAborted() || !c.GetBool("request_canceled") {
							t.Fatalf("expected quiet request_canceled, got status=%d written=%v aborted=%v canceled=%v body=%s",
								response.Code, c.Writer.Written(), c.IsAborted(), c.GetBool("request_canceled"), response.Body.String())
						}
						if !strings.Contains(logs.String(), `"outcome":"request_canceled"`) {
							t.Fatalf("missing request_canceled log: %s", logs.String())
						}
						return
					}

					if c.GetBool("request_canceled") {
						t.Fatalf("failure unexpectedly suppressed as request_canceled: logs=%s", logs.String())
					}
					wantStatus := h.wantFailureStatus
					if tc.wantPG {
						wantStatus = h.wantPGStatus
					} else if tc.want504 && h.wantDeadline504 {
						wantStatus = http.StatusGatewayTimeout
					}
					if response.Code != wantStatus {
						t.Fatalf("status = %d, want %d; body=%s logs=%s", response.Code, wantStatus, response.Body.String(), logs.String())
					}
				})
			}
		})
	}
}

func TestRequestCancellationMalformedErrorsDoNotPanicOrHang(t *testing.T) {
	var typedNilURLErr *url.Error
	malformed := []struct {
		name string
		err  error
	}{
		{"typed-nil *url.Error", typedNilURLErr},
		{"wrapped typed-nil *url.Error", fmt.Errorf("probe: %w", typedNilURLErr)},
		{"join with typed-nil *url.Error", errors.Join(context.Canceled, typedNilURLErr)},
		{"panicking Is", panickingIsError{}},
		{"wrapped panicking Is", fmt.Errorf("probe: %w", panickingIsError{})},
		{"panicking single Unwrap", panickingSingleUnwrapError{}},
		{"panicking multi Unwrap", panickingMultiUnwrapError{}},
		{"cyclic single Unwrap", cyclicSingleUnwrapError{}},
		{"cyclic multi Unwrap", cyclicMultiUnwrapError{}},
	}

	canceledCtx, cancelCanceled := context.WithCancel(t.Context())
	cancelCanceled()
	deadlineCtx, cancelDeadline := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
	defer cancelDeadline()

	for _, tc := range malformed {
		t.Run("err/"+tc.name, func(t *testing.T) {
			if isRequestCanceledError(canceledCtx, tc.err) {
				t.Fatalf("malformed err unexpectedly classified as canceled: %T", tc.err)
			}
			if isRequestDeadlineError(deadlineCtx, tc.err) {
				t.Fatalf("malformed err unexpectedly classified as deadline: %T", tc.err)
			}
			if isRequestDeadlineError(t.Context(), tc.err) {
				t.Fatalf("malformed err on live ctx unexpectedly classified as deadline: %T", tc.err)
			}
		})
		t.Run("cause/"+tc.name, func(t *testing.T) {
			ctxCancel, stopCancel := context.WithCancelCause(t.Context())
			stopCancel(tc.err)
			if isRequestCanceledError(ctxCancel, context.Canceled) {
				t.Fatalf("malformed cancel cause unexpectedly matched context.Canceled: %T", tc.err)
			}
			if isRequestCanceledError(ctxCancel, tc.err) {
				t.Fatalf("malformed cancel cause unexpectedly matched self: %T", tc.err)
			}
			if isRequestDeadlineError(ctxCancel, context.Canceled) {
				t.Fatalf("malformed cancel cause unexpectedly matched deadline: %T", tc.err)
			}

			ctxTimeout, stopTimeout := context.WithTimeoutCause(t.Context(), -time.Second, tc.err)
			defer stopTimeout()
			if isRequestCanceledError(ctxTimeout, tc.err) {
				t.Fatalf("malformed timeout cause unexpectedly matched canceled: %T", tc.err)
			}
			if isRequestDeadlineError(ctxTimeout, context.DeadlineExceeded) {
				t.Fatalf("malformed timeout cause unexpectedly matched deadline: %T", tc.err)
			}
			if isRequestDeadlineError(ctxTimeout, tc.err) {
				t.Fatalf("malformed timeout cause unexpectedly matched self: %T", tc.err)
			}
		})
	}
}

func TestRequestCancellationMalformedHandlerErrorsDoNotPanicOrHang(t *testing.T) {
	var typedNilURLErr *url.Error
	malformed := []struct {
		name string
		err  error
	}{
		{"typed-nil *url.Error", typedNilURLErr},
		{"wrapped typed-nil *url.Error", fmt.Errorf("wrap: %w", typedNilURLErr)},
		{"join with typed-nil *url.Error", errors.Join(context.Canceled, typedNilURLErr)},
		{"panicking Is", panickingIsError{}},
		{"wrapped panicking Is", fmt.Errorf("wrap: %w", panickingIsError{})},
		{"panicking As", panickingAsError{}},
		{"wrapped panicking As", fmt.Errorf("wrap: %w", panickingAsError{})},
		{"panicking single Unwrap", panickingSingleUnwrapError{}},
		{"panicking multi Unwrap", panickingMultiUnwrapError{}},
		{"cyclic single Unwrap", cyclicSingleUnwrapError{}},
		{"cyclic multi Unwrap", cyclicMultiUnwrapError{}},
	}

	now := time.Now().UTC()
	onlineComputer := agentruntimestate.LocalComputer{
		ComputerID:  "computer_1",
		DisplayName: "Mac mini M6",
		Status:      "online",
		LastSeenAt:  &now,
		Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}

	for _, tc := range malformed {
		t.Run(tc.name, func(t *testing.T) {
			canceledCtx, cancel := context.WithCancel(t.Context())
			cancel()

			t.Run("internalError", func(t *testing.T) {
				var logs bytes.Buffer
				a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Request = httptest.NewRequest(http.MethodGet, "/v0/test", nil).WithContext(canceledCtx)
				c.Set("request_id", "req-malformed")
				a.internalError(c, "test handler", tc.err)
				if rec.Code != http.StatusInternalServerError || c.GetBool("request_canceled") {
					t.Fatalf("status=%d canceled=%v body=%s logs=%s", rec.Code, c.GetBool("request_canceled"), rec.Body.String(), logs.String())
				}
			})

			t.Run("writeAgentRuntimeStateError", func(t *testing.T) {
				var logs bytes.Buffer
				a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Request = httptest.NewRequest(http.MethodPost, "/v0/test", nil).WithContext(canceledCtx)
				c.Set("request_id", "req-malformed")
				if !a.writeAgentRuntimeStateError(c, "touch Local Computer", tc.err) {
					t.Fatal("error not handled")
				}
				if rec.Code != http.StatusInternalServerError || c.GetBool("request_canceled") {
					t.Fatalf("status=%d canceled=%v body=%s logs=%s", rec.Code, c.GetBool("request_canceled"), rec.Body.String(), logs.String())
				}
			})

			t.Run("writeSystemTelemetryFailure", func(t *testing.T) {
				var logs bytes.Buffer
				a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Request = httptest.NewRequest(http.MethodGet, "/v0/test", nil).WithContext(canceledCtx)
				c.Set("request_id", "req-malformed")
				a.writeSystemTelemetryFailure(c, "computer_1", tc.err)
				if rec.Code != http.StatusBadGateway || c.GetBool("request_canceled") {
					t.Fatalf("status=%d canceled=%v body=%s logs=%s", rec.Code, c.GetBool("request_canceled"), rec.Body.String(), logs.String())
				}
			})

			t.Run("getLocalComputerSystemTelemetry", func(t *testing.T) {
				var logs bytes.Buffer
				a := &App{
					logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
					localComputers: &fakeSystemTelemetryManagement{err: tc.err},
					localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
						return onlineComputer, nil
					},
				}
				engine := gin.New()
				engine.Use(a.requestContext())
				engine.Use(func(c *gin.Context) {
					c.Set(principalKey, principal{
						Session: store.GetActiveSessionRow{
							AccountID:     "acct_owner",
							HumanTenantID: "tenant_1",
							HumanActorID:  "actor_owner",
						},
					})
					c.Next()
				})
				engine.GET("/v0/tenants/:tenantId/local-computers/:computerId/system-telemetry", a.getLocalComputerSystemTelemetry)

				rec := httptest.NewRecorder()
				req := httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/system-telemetry", nil).WithContext(canceledCtx)
				engine.ServeHTTP(rec, req)
				if rec.Code != http.StatusBadGateway {
					t.Fatalf("status=%d want 502; body=%s logs=%s", rec.Code, rec.Body.String(), logs.String())
				}
			})
		})
	}
}

func TestRequestCancellationFallbackErrorLoggingGuardsRecursiveFormatCycles(t *testing.T) {
	type handlerSpec struct {
		name       string
		call       func(a *App, c *gin.Context, err error)
		wantStatus int
	}
	handlers := []handlerSpec{
		{
			name:       "internalError",
			call:       func(a *App, c *gin.Context, err error) { a.internalError(c, "test handler", err) },
			wantStatus: http.StatusInternalServerError,
		},
		{
			name: "writeAgentRuntimeStateError",
			call: func(a *App, c *gin.Context, err error) {
				if !a.writeAgentRuntimeStateError(c, "touch Local Computer", err) {
					t.Fatal("error not handled")
				}
			},
			wantStatus: http.StatusInternalServerError,
		},
		{
			name:       "writeSystemTelemetryFailure",
			call:       func(a *App, c *gin.Context, err error) { a.writeSystemTelemetryFailure(c, "computer_1", err) },
			wantStatus: http.StatusBadGateway,
		},
	}

	makeCases := func() []struct {
		name        string
		err         error
		guard       *guardedFormatCycleError
		wantLogText string
	} {
		directGuarded := &guardedFormatCycleError{}
		directGuarded.child = directGuarded

		multiGuarded := &guardedFormatCycleError{}
		multiGuarded.child = errors.Join(multiGuarded, io.ErrUnexpectedEOF)

		directURL := &url.Error{Op: "Get", URL: "http://agent-service/system-telemetry"}
		directURL.Err = directURL

		multiURL := &url.Error{Op: "Get", URL: "http://agent-service/system-telemetry"}
		multiURL.Err = errors.Join(multiURL, io.ErrUnexpectedEOF)

		var typedNilURL *url.Error
		wrappedTypedNilURL := &url.Error{Op: "Get", URL: "http://agent-service/system-telemetry", Err: typedNilURL}

		return []struct {
			name        string
			err         error
			guard       *guardedFormatCycleError
			wantLogText string
		}{
			{
				name:        "direct guarded format cycle",
				err:         directGuarded,
				guard:       directGuarded,
				wantLogText: "malformed error (*app.guardedFormatCycleError): unwrap cycle",
			},
			{
				name:        "multi-error guarded format cycle",
				err:         multiGuarded,
				guard:       multiGuarded,
				wantLogText: "malformed error (*app.guardedFormatCycleError): unwrap cycle",
			},
			{
				name:        "direct cyclic *url.Error",
				err:         directURL,
				wantLogText: "malformed error (*url.Error): unwrap cycle",
			},
			{
				name:        "multi-error cyclic *url.Error",
				err:         multiURL,
				wantLogText: "malformed error (*url.Error): unwrap cycle",
			},
			{
				name:        "wrapped typed-nil *url.Error",
				err:         wrappedTypedNilURL,
				wantLogText: "malformed error (*url.Error): typed nil",
			},
			{
				name:        "normal well-formed error preserves original message",
				err:         fmt.Errorf("probe failed: %w", io.ErrUnexpectedEOF),
				wantLogText: "probe failed: unexpected EOF",
			},
		}
	}

	for _, h := range handlers {
		t.Run(h.name, func(t *testing.T) {
			for _, tc := range makeCases() {
				t.Run(tc.name, func(t *testing.T) {
					var logs bytes.Buffer
					a := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
					rec := httptest.NewRecorder()
					c, _ := gin.CreateTestContext(rec)
					c.Request = httptest.NewRequest(http.MethodGet, "/v0/test", nil)
					c.Set("request_id", "req-format-cycle")

					h.call(a, c, tc.err)

					if tc.guard != nil && tc.guard.formatCalls.Load() != 0 {
						t.Fatalf("Error() was invoked %d times on cyclic error", tc.guard.formatCalls.Load())
					}
					if rec.Code != h.wantStatus {
						t.Fatalf("status = %d, want %d; body=%s logs=%s", rec.Code, h.wantStatus, rec.Body.String(), logs.String())
					}
					if !strings.Contains(logs.String(), tc.wantLogText) {
						t.Fatalf("log = %s, want substring %q", logs.String(), tc.wantLogText)
					}
				})
			}
		})
	}
}
