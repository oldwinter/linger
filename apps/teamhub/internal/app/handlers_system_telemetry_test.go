package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeSystemTelemetryManagement struct {
	roomagent.LocalComputerManagement
	snapshot nodeservicesinternal.SystemTelemetrySnapshot
	err      error
	calls    int
}

func (f *fakeSystemTelemetryManagement) LocalComputerSystemTelemetry(_ context.Context, _ roomagent.SystemTelemetryTarget) (nodeservicesinternal.SystemTelemetrySnapshot, error) {
	f.calls++
	return f.snapshot, f.err
}

func TestSampleSystemTelemetryViewStates(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	onlineComputer := agentruntimestate.LocalComputer{
		ComputerID:  "computer_1",
		DisplayName: "Mac mini M6",
		Status:      "online",
		LastSeenAt:  &now,
		Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}
	offlineComputer := onlineComputer
	offlineComputer.Status = "offline"

	fake := &fakeSystemTelemetryManagement{
		snapshot: nodeservicesinternal.SystemTelemetrySnapshot{
			ObservedAt: now,
			Hardware: nodeservicesinternal.SystemTelemetryHardware{
				Architecture: nodeservicesinternal.SystemTelemetryArchitectureUma,
				Platform:     nodeservicesinternal.SystemTelemetryPlatformDarwin,
				Arch:         nodeservicesinternal.SystemTelemetryArchArm64,
				Hostname:     "mac-mini",
				ChipName:     "Apple M6",
				OsLabel:      "macOS 27.2",
				Cpu:          nodeservicesinternal.SystemTelemetryCpu{TotalCores: 12, Clusters: []nodeservicesinternal.SystemTelemetryCpuCluster{}},
				Bandwidth:    nodeservicesinternal.SystemTelemetryBandwidth{Source: nodeservicesinternal.SystemTelemetryBandwidthSourceUnavailable},
			},
			Inference: nodeservicesinternal.SystemTelemetryInference{
				LoadedModels: []nodeservicesinternal.SystemTelemetryLoadedModel{},
				Slots:        []nodeservicesinternal.SystemTelemetrySlot{},
				Requests:     []nodeservicesinternal.SystemTelemetryRequest{},
				Bottleneck: nodeservicesinternal.SystemTelemetryBottleneck{
					Kind:       nodeservicesinternal.SystemTelemetryBottleneckIdle,
					Severity:   nodeservicesinternal.SystemTelemetryBottleneckSeverityInfo,
					ReasonCode: "no_active_inference",
				},
			},
		},
	}
	application := &App{
		logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		localComputers: fake,
	}

	// Non-owner does not probe the live Computer.
	view, err := application.sampleSystemTelemetryView(context.Background(), onlineComputer, "actor_other")
	if err != nil || view.ViewerIsOwner || view.Telemetry != nil || fake.calls != 0 {
		t.Fatalf("unexpected non-owner view=%+v err=%v calls=%d", view, err, fake.calls)
	}

	// Offline Computer returns online=false without probing.
	view, err = application.sampleSystemTelemetryView(context.Background(), offlineComputer, "actor_owner")
	if err != nil || view.Online || view.Telemetry != nil || fake.calls != 0 {
		t.Fatalf("unexpected offline view=%+v err=%v calls=%d", view, err, fake.calls)
	}

	// Online owned Computer returns live telemetry.
	view, err = application.sampleSystemTelemetryView(context.Background(), onlineComputer, "actor_owner")
	if err != nil || !view.Online || !view.Supported || view.Telemetry == nil || view.Telemetry.Hardware.ChipName != "Apple M6" {
		t.Fatalf("unexpected live view=%+v err=%v", view, err)
	}

	// Older daemon returns supported=false cleanly instead of failing.
	fake.err = &roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_UNSUPPORTED", Message: "upgrade"}
	view, err = application.sampleSystemTelemetryView(context.Background(), onlineComputer, "actor_owner")
	if err != nil || !view.Online || view.Supported || view.Telemetry != nil {
		t.Fatalf("unexpected unsupported view=%+v err=%v", view, err)
	}

	// Live disconnect returns online=false cleanly.
	fake.err = roomagent.ErrLocalComputerOffline
	view, err = application.sampleSystemTelemetryView(context.Background(), onlineComputer, "actor_owner")
	if err != nil || view.Online || view.Telemetry != nil {
		t.Fatalf("unexpected disconnect view=%+v err=%v", view, err)
	}

	// Single-child joins around offline or unsupported still classify cleanly.
	fake.err = fmt.Errorf("system telemetry probe: %w", errors.Join(roomagent.ErrLocalComputerOffline, nil))
	view, err = application.sampleSystemTelemetryView(context.Background(), onlineComputer, "actor_owner")
	if err != nil || view.Online || view.Telemetry != nil {
		t.Fatalf("unexpected single-child offline view=%+v err=%v", view, err)
	}
	fake.err = fmt.Errorf("system telemetry probe: %w", errors.Join(&roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_UNSUPPORTED", Message: "upgrade"}, nil))
	view, err = application.sampleSystemTelemetryView(context.Background(), onlineComputer, "actor_owner")
	if err != nil || !view.Online || view.Supported || view.Telemetry != nil {
		t.Fatalf("unexpected single-child unsupported view=%+v err=%v", view, err)
	}

	// Mixed multi-child errors containing offline or unsupported must stay failures.
	pgErr := &pgconn.PgError{Code: "08006", Message: "connection failure"}
	for _, mixedErr := range []error{
		errors.Join(context.Canceled, roomagent.ErrLocalComputerOffline, pgErr),
		fmt.Errorf("system telemetry probe: %w", errors.Join(context.Canceled, roomagent.ErrLocalComputerOffline, pgErr)),
		errors.Join(context.Canceled, &roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_UNSUPPORTED", Message: "upgrade"}, pgErr),
		fmt.Errorf("system telemetry probe: %w", errors.Join(context.Canceled, &roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_UNSUPPORTED", Message: "upgrade"}, pgErr)),
	} {
		fake.err = mixedErr
		if _, err := application.sampleSystemTelemetryView(context.Background(), onlineComputer, "actor_owner"); err == nil {
			t.Fatalf("mixed error %v unexpectedly returned 200 view instead of error", mixedErr)
		}
	}
}

func TestWriteSystemTelemetryFailureMapping(t *testing.T) {
	t.Parallel()
	application := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	run := func(err error) (int, httpapi.ErrorResponse) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Set("request_id", "req_tel_test")
		application.writeSystemTelemetryFailure(c, "computer_1", err)
		var body httpapi.ErrorResponse
		if decErr := json.Unmarshal(recorder.Body.Bytes(), &body); decErr != nil {
			t.Fatalf("decode response %s: %v", recorder.Body.String(), decErr)
		}
		return recorder.Code, body
	}

	status, body := run(context.DeadlineExceeded)
	if status != http.StatusGatewayTimeout || body.Error.Code != "SYSTEM_TELEMETRY_TIMEOUT" {
		t.Fatalf("deadline -> status=%d code=%s", status, body.Error.Code)
	}
	status, body = run(&roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_FAILED", Message: "probe err"})
	if status != http.StatusBadGateway || body.Error.Code != "SYSTEM_TELEMETRY_FAILED" {
		t.Fatalf("failed -> status=%d code=%s", status, body.Error.Code)
	}
}

func TestSystemTelemetryFailureCancellationAndMapping(t *testing.T) {
	customResetCause := errors.New("stream reset by phone")
	wrappedCustomCause := fmt.Errorf("mobile session closed: %w", io.EOF)
	customDeadlineCause := errors.New("request deadline budget exceeded")
	singleChildResetJoin := errors.Join(customResetCause, nil)
	singleChildDeadlineJoin := errors.Join(customDeadlineCause, nil)
	incomparableCause := incomparableValueError{detail: []string{"x"}}
	pgConnErr := &pgconn.PgError{Code: "08006", Message: "connection failure"}

	wrapProbe := func(cause error) error {
		return fmt.Errorf("system telemetry probe: %w", &url.Error{
			Op:  "Get",
			URL: "http://agent-service/v1/tenants/tenant_1/owners/actor_owner/local-computers/computer_1/system-telemetry",
			Err: cause,
		})
	}
	wrappedProbeCancel := wrapProbe(context.Canceled)
	wrappedProbeTimeout := wrapProbe(context.DeadlineExceeded)

	for _, tc := range []struct {
		name            string
		requestCanceled bool
		cancelCause     error
		requestDeadline bool
		deadlineCause   error
		err             error
		wantCanceled    bool
		wantStatus      int
		wantCode        string
		wantLogLevel    string
		wantLogMsg      string
	}{
		{
			name:            "client canceled bare error",
			requestCanceled: true,
			err:             context.Canceled,
			wantCanceled:    true,
			wantLogLevel:    "INFO",
			wantLogMsg:      "system_telemetry.canceled",
		},
		{
			name:            "client canceled wrapped probe url error",
			requestCanceled: true,
			err:             wrappedProbeCancel,
			wantCanceled:    true,
			wantLogLevel:    "INFO",
			wantLogMsg:      "system_telemetry.canceled",
		},
		{
			name:            "client canceled joined cancellations",
			requestCanceled: true,
			err:             errors.Join(context.Canceled, fmt.Errorf("probe: %w", context.Canceled)),
			wantCanceled:    true,
			wantLogLevel:    "INFO",
			wantLogMsg:      "system_telemetry.canceled",
		},
		{
			name:            "client canceled with custom WithCancelCause sentinel",
			requestCanceled: true,
			cancelCause:     customResetCause,
			err:             wrapProbe(customResetCause),
			wantCanceled:    true,
			wantLogLevel:    "INFO",
			wantLogMsg:      "system_telemetry.canceled",
		},
		{
			name:            "client canceled with wrapped WithCancelCause error",
			requestCanceled: true,
			cancelCause:     wrappedCustomCause,
			err:             wrapProbe(wrappedCustomCause),
			wantCanceled:    true,
			wantLogLevel:    "INFO",
			wantLogMsg:      "system_telemetry.canceled",
		},
		{
			name:            "client canceled WithCancelCause joined with context.Canceled",
			requestCanceled: true,
			cancelCause:     customResetCause,
			err:             errors.Join(wrapProbe(customResetCause), context.Canceled),
			wantCanceled:    true,
			wantLogLevel:    "INFO",
			wantLogMsg:      "system_telemetry.canceled",
		},
		{
			name:            "mixed failure with custom WithCancelCause stays visible",
			requestCanceled: true,
			cancelCause:     customResetCause,
			err:             errors.Join(customResetCause, errors.New("probe boom")),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "wrapped mixed failure with custom WithCancelCause stays visible",
			requestCanceled: true,
			cancelCause:     customResetCause,
			err:             fmt.Errorf("system telemetry probe: %w", errors.Join(customResetCause, errors.New("probe boom"))),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:         "live request custom sentinel stays visible",
			err:          wrapProbe(customResetCause),
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.failed",
		},
		{
			name:         "upstream canceled while request live",
			err:          context.Canceled,
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.failed",
		},
		{
			name:         "upstream wrapped cancel while request live",
			err:          wrappedProbeCancel,
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.failed",
		},
		{
			name:            "mixed failure during client cancel stays visible",
			requestCanceled: true,
			err:             errors.Join(context.Canceled, errors.New("probe boom")),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:         "real probe failure",
			err:          errors.New("probe boom"),
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.failed",
		},
		{
			name:            "real probe failure during client cancel stays visible",
			requestCanceled: true,
			err:             errors.New("probe boom"),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:         "refusal failure",
			err:          &roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_FAILED", Message: "probe err"},
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.refused",
		},
		{
			name:         "probe deadline exceeded",
			err:          wrappedProbeTimeout,
			wantStatus:   http.StatusGatewayTimeout,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.timeout",
		},
		{
			name:            "request deadline exceeded",
			requestDeadline: true,
			err:             context.DeadlineExceeded,
			wantStatus:      http.StatusGatewayTimeout,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.timeout",
		},
		{
			name:            "request WithTimeoutCause custom sentinel maps 504",
			requestDeadline: true,
			deadlineCause:   customDeadlineCause,
			err:             wrapProbe(customDeadlineCause),
			wantStatus:      http.StatusGatewayTimeout,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.timeout",
		},
		{
			name:            "request WithTimeoutCause mixed failure maps 502",
			requestDeadline: true,
			deadlineCause:   customDeadlineCause,
			err:             errors.Join(customDeadlineCause, errors.New("probe boom")),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "deadline exceeded while request canceled still maps 504",
			requestCanceled: true,
			err:             context.DeadlineExceeded,
			wantStatus:      http.StatusGatewayTimeout,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.timeout",
		},
		{
			name:            "WithCancelCause DeadlineExceeded with HTTP1 DeadlineExceeded maps 504",
			requestCanceled: true,
			cancelCause:     context.DeadlineExceeded,
			err:             context.DeadlineExceeded,
			wantStatus:      http.StatusGatewayTimeout,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.timeout",
		},
		{
			name:            "WithCancelCause DeadlineExceeded with HTTP2 Canceled maps 504",
			requestCanceled: true,
			cancelCause:     context.DeadlineExceeded,
			err:             wrappedProbeCancel,
			wantStatus:      http.StatusGatewayTimeout,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.timeout",
		},
		{
			name:            "WithCancelCause wrapped DeadlineExceeded with HTTP2 Canceled maps 504",
			requestCanceled: true,
			cancelCause:     fmt.Errorf("budget: %w", context.DeadlineExceeded),
			err:             wrappedProbeCancel,
			wantStatus:      http.StatusGatewayTimeout,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.timeout",
		},
		{
			name:            "WithCancelCause DeadlineExceeded with mixed error maps 502",
			requestCanceled: true,
			cancelCause:     context.DeadlineExceeded,
			err:             errors.Join(context.Canceled, errors.New("probe boom")),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:         "live request mixed DeadlineExceeded and probe failure maps 502",
			err:          errors.Join(context.DeadlineExceeded, errors.New("probe boom")),
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.failed",
		},
		{
			name:            "synthetic Is(Canceled) wrapper around pgconn error stays 502",
			requestCanceled: true,
			err:             syntheticCanceledWrapper{inner: pgConnErr},
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "incomparable value error as WithCancelCause stays 502 without panic",
			requestCanceled: true,
			cancelCause:     incomparableCause,
			err:             wrapProbe(incomparableCause),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "incomparable value error as WithTimeoutCause stays 502 without panic",
			requestDeadline: true,
			deadlineCause:   incomparableCause,
			err:             wrapProbe(incomparableCause),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "single-child errors.Join(reset, nil) cancel cause matches wrapped join",
			requestCanceled: true,
			cancelCause:     singleChildResetJoin,
			err:             wrapProbe(singleChildResetJoin),
			wantCanceled:    true,
			wantLogLevel:    "INFO",
			wantLogMsg:      "system_telemetry.canceled",
		},
		{
			name:            "single-child errors.Join(reset, nil) cancel cause matches inner reset",
			requestCanceled: true,
			cancelCause:     singleChildResetJoin,
			err:             wrapProbe(customResetCause),
			wantCanceled:    true,
			wantLogLevel:    "INFO",
			wantLogMsg:      "system_telemetry.canceled",
		},
		{
			name:            "single-child errors.Join(deadline, nil) timeout cause maps 504",
			requestDeadline: true,
			deadlineCause:   singleChildDeadlineJoin,
			err:             wrapProbe(singleChildDeadlineJoin),
			wantStatus:      http.StatusGatewayTimeout,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.timeout",
		},
		{
			name:            "single-child errors.Join(deadline, nil) timeout cause matches inner sentinel",
			requestDeadline: true,
			deadlineCause:   singleChildDeadlineJoin,
			err:             wrapProbe(customDeadlineCause),
			wantStatus:      http.StatusGatewayTimeout,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeTimeout),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.timeout",
		},
		{
			name:            "mixed cancel cause errors.Join(Canceled, pg08006) stays 502 on HTTP1",
			requestCanceled: true,
			cancelCause:     errors.Join(context.Canceled, pgConnErr),
			err:             wrapProbe(errors.Join(context.Canceled, pgConnErr)),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "mixed cancel cause errors.Join(Canceled, pg08006) stays 502 on HTTP2",
			requestCanceled: true,
			cancelCause:     errors.Join(context.Canceled, pgConnErr),
			err:             wrappedProbeCancel,
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "mixed deadline cancel cause errors.Join(DeadlineExceeded, pg08006) stays 502 on HTTP1",
			requestCanceled: true,
			cancelCause:     errors.Join(context.DeadlineExceeded, pgConnErr),
			err:             wrapProbe(errors.Join(context.DeadlineExceeded, pgConnErr)),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "mixed deadline cancel cause errors.Join(DeadlineExceeded, pg08006) stays 502 on HTTP2",
			requestCanceled: true,
			cancelCause:     errors.Join(context.DeadlineExceeded, pgConnErr),
			err:             wrappedProbeCancel,
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "WithTimeoutCause mixed errors.Join(customTimeout, pg08006) stays 502 on HTTP1",
			requestDeadline: true,
			deadlineCause:   errors.Join(customDeadlineCause, pgConnErr),
			err:             wrapProbe(errors.Join(customDeadlineCause, pgConnErr)),
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:            "WithTimeoutCause mixed errors.Join(customTimeout, pg08006) stays 502 on HTTP2",
			requestDeadline: true,
			deadlineCause:   errors.Join(customDeadlineCause, pgConnErr),
			err:             wrappedProbeTimeout,
			wantStatus:      http.StatusBadGateway,
			wantCode:        string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel:    "WARN",
			wantLogMsg:      "system_telemetry.failed",
		},
		{
			name:         "mixed refusal timeout with Canceled and pg08006 stays 502",
			err:          wrapProbe(errors.Join(context.Canceled, &roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_TIMEOUT"}, pgConnErr)),
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.failed",
		},
		{
			name:         "mixed refusal unsupported with Canceled and pg08006 stays 502",
			err:          wrapProbe(errors.Join(context.Canceled, &roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_UNSUPPORTED"}, pgConnErr)),
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.failed",
		},
		{
			name:         "single-child join around refusal failed still logs refused",
			err:          wrapProbe(errors.Join(&roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_FAILED", Message: "probe err"}, nil)),
			wantStatus:   http.StatusBadGateway,
			wantCode:     string(httpapi.SystemTelemetryErrorCodeFailed),
			wantLogLevel: "WARN",
			wantLogMsg:   "system_telemetry.refused",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			if tc.requestCanceled {
				if tc.cancelCause != nil {
					var cancel context.CancelCauseFunc
					ctx, cancel = context.WithCancelCause(ctx)
					cancel(tc.cancelCause)
				} else {
					var cancel context.CancelFunc
					ctx, cancel = context.WithCancel(ctx)
					cancel()
				}
			} else if tc.requestDeadline {
				if tc.deadlineCause != nil {
					var cancel context.CancelFunc
					ctx, cancel = context.WithTimeoutCause(ctx, -time.Second, tc.deadlineCause)
					defer cancel()
				} else {
					var cancel context.CancelFunc
					ctx, cancel = context.WithDeadline(ctx, time.Now().Add(-time.Second))
					defer cancel()
				}
			}

			var logs bytes.Buffer
			application := &App{logger: slog.New(slog.NewJSONHandler(&logs, nil))}
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/system-telemetry", nil).WithContext(ctx)
			c.Set("request_id", "req_tel_test")

			application.writeSystemTelemetryFailure(c, "computer_1", tc.err)

			lines := strings.Split(strings.TrimSpace(logs.String()), "\n")
			if len(lines) != 1 || lines[0] == "" {
				t.Fatalf("expected 1 log entry, got %d: %s", len(lines), logs.String())
			}
			var entry map[string]any
			if err := json.Unmarshal([]byte(lines[0]), &entry); err != nil {
				t.Fatalf("decode log %q: %v", lines[0], err)
			}
			if entry["level"] != tc.wantLogLevel || entry["msg"] != tc.wantLogMsg {
				t.Fatalf("log = (level=%v msg=%v), want (level=%s msg=%s); full=%s", entry["level"], entry["msg"], tc.wantLogLevel, tc.wantLogMsg, logs.String())
			}

			if tc.wantCanceled {
				if c.Writer.Written() || recorder.Body.Len() != 0 {
					t.Fatalf("canceled request wrote response: status=%d body=%s", recorder.Code, recorder.Body.String())
				}
				if !c.IsAborted() || !c.GetBool("request_canceled") {
					t.Fatalf("canceled request not marked aborted/request_canceled: aborted=%v canceled=%v", c.IsAborted(), c.GetBool("request_canceled"))
				}
				if entry["outcome"] != "request_canceled" || entry["request_id"] != "req_tel_test" || entry["computer_id"] != "computer_1" {
					t.Fatalf("unexpected cancellation log fields: %v", entry)
				}
				if strings.Contains(logs.String(), `"level":"WARN"`) || strings.Contains(logs.String(), "system_telemetry.failed") {
					t.Fatalf("client cancellation emitted failure warning: %s", logs.String())
				}
				return
			}

			if c.GetBool("request_canceled") {
				t.Fatalf("non-client-cancel error unexpectedly marked request_canceled: logs=%s", logs.String())
			}
			if recorder.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body=%s", recorder.Code, tc.wantStatus, recorder.Body.String())
			}
			var body httpapi.ErrorResponse
			if decErr := json.Unmarshal(recorder.Body.Bytes(), &body); decErr != nil {
				t.Fatalf("decode response %s: %v", recorder.Body.String(), decErr)
			}
			if body.Error.Code != tc.wantCode {
				t.Fatalf("error code = %s, want %s", body.Error.Code, tc.wantCode)
			}
		})
	}
}

func TestSystemTelemetryClientCancellationHTTPRequestLog(t *testing.T) {
	now := time.Now().UTC()
	onlineComputer := agentruntimestate.LocalComputer{
		ComputerID:  "computer_1",
		DisplayName: "Mac mini M6",
		Status:      "online",
		LastSeenAt:  &now,
		Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_1", OwnerActorID: "actor_owner"},
	}

	newEngine := func(application *App) *gin.Engine {
		engine := gin.New()
		engine.Use(application.requestContext())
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
		engine.GET("/v0/tenants/:tenantId/local-computers/:computerId/system-telemetry", application.getLocalComputerSystemTelemetry)
		return engine
	}

	parseLogEntries := func(t *testing.T, raw string) []map[string]any {
		t.Helper()
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return nil
		}
		lines := strings.Split(trimmed, "\n")
		entries := make([]map[string]any, 0, len(lines))
		for _, line := range lines {
			var entry map[string]any
			if err := json.Unmarshal([]byte(line), &entry); err != nil {
				t.Fatalf("decode log line %q: %v", line, err)
			}
			entries = append(entries, entry)
		}
		return entries
	}

	t.Run("client cancels in-flight HTTP gateway probe", func(t *testing.T) {
		probeStarted := make(chan struct{})
		releaseUpstream := make(chan struct{})
		var startOnce sync.Once
		upstream := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			startOnce.Do(func() { close(probeStarted) })
			select {
			case <-r.Context().Done():
			case <-releaseUpstream:
			}
		}))
		defer upstream.Close()
		defer close(releaseUpstream)

		gateway, err := roomagent.NewHTTPGateway(upstream.URL, "secret-token", upstream.Client())
		if err != nil {
			t.Fatal(err)
		}

		var logs bytes.Buffer
		application := &App{
			logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
			localComputers: gateway,
			localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
				return onlineComputer, nil
			},
		}
		engine := newEngine(application)

		reqCtx, cancel := context.WithCancel(t.Context())
		defer cancel()
		recorder := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/system-telemetry", nil).WithContext(reqCtx)

		done := make(chan struct{})
		go func() {
			defer close(done)
			engine.ServeHTTP(recorder, req)
		}()

		select {
		case <-probeStarted:
			cancel()
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for system telemetry probe to start")
		}

		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for canceled handler to return")
		}

		if recorder.Body.Len() != 0 {
			t.Fatalf("canceled request wrote body: %s", recorder.Body.String())
		}

		entries := parseLogEntries(t, logs.String())
		if len(entries) != 2 {
			t.Fatalf("expected 2 log entries (handler + http request), got %d: %s", len(entries), logs.String())
		}
		var sawHandlerCancel, sawHTTPRequestCancel bool
		for _, entry := range entries {
			if entry["level"] != "INFO" {
				t.Fatalf("unexpected non-INFO log on client cancel: %v", entry)
			}
			if entry["msg"] == "system_telemetry.failed" {
				t.Fatalf("unexpected system_telemetry.failed log: %v", entry)
			}
			if _, hasStatus := entry["status"]; hasStatus {
				t.Fatalf("canceled request logged HTTP status (must not log 502 or 200): %v", entry)
			}
			if entry["msg"] == "system_telemetry.canceled" && entry["outcome"] == "request_canceled" {
				sawHandlerCancel = true
			}
			if entry["msg"] == "http request" && entry["outcome"] == "request_canceled" {
				sawHTTPRequestCancel = true
			}
		}
		if !sawHandlerCancel || !sawHTTPRequestCancel {
			t.Fatalf("missing expected cancellation log entries: %s", logs.String())
		}
	})

	t.Run("client resets in-flight HTTP gateway probe with WithCancelCause custom sentinel", func(t *testing.T) {
		probeStarted := make(chan struct{})
		releaseUpstream := make(chan struct{})
		var startOnce sync.Once
		upstream := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			startOnce.Do(func() { close(probeStarted) })
			select {
			case <-r.Context().Done():
			case <-releaseUpstream:
			}
		}))
		defer upstream.Close()
		defer close(releaseUpstream)

		gateway, err := roomagent.NewHTTPGateway(upstream.URL, "secret-token", upstream.Client())
		if err != nil {
			t.Fatal(err)
		}

		var logs bytes.Buffer
		application := &App{
			logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
			localComputers: gateway,
			localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
				return onlineComputer, nil
			},
		}
		engine := newEngine(application)

		streamResetSentinel := errors.New("stream reset by phone")
		reqCtx, cancel := context.WithCancelCause(t.Context())
		defer cancel(nil)
		recorder := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/system-telemetry", nil).WithContext(reqCtx)

		done := make(chan struct{})
		go func() {
			defer close(done)
			engine.ServeHTTP(recorder, req)
		}()

		select {
		case <-probeStarted:
			cancel(streamResetSentinel)
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for system telemetry probe to start")
		}

		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for canceled handler to return")
		}

		if recorder.Body.Len() != 0 {
			t.Fatalf("canceled request wrote body: %s", recorder.Body.String())
		}

		entries := parseLogEntries(t, logs.String())
		if len(entries) != 2 {
			t.Fatalf("expected 2 log entries (handler + http request), got %d: %s", len(entries), logs.String())
		}
		var sawHandlerCancel, sawHTTPRequestCancel bool
		for _, entry := range entries {
			if entry["level"] != "INFO" {
				t.Fatalf("unexpected non-INFO log on WithCancelCause reset: %v", entry)
			}
			if entry["msg"] == "system_telemetry.failed" {
				t.Fatalf("unexpected system_telemetry.failed log: %v", entry)
			}
			if _, hasStatus := entry["status"]; hasStatus {
				t.Fatalf("canceled request logged HTTP status (must not log 502 or 200): %v", entry)
			}
			if entry["msg"] == "system_telemetry.canceled" && entry["outcome"] == "request_canceled" {
				sawHandlerCancel = true
			}
			if entry["msg"] == "http request" && entry["outcome"] == "request_canceled" {
				sawHTTPRequestCancel = true
			}
		}
		if !sawHandlerCancel || !sawHTTPRequestCancel {
			t.Fatalf("missing expected cancellation log entries: %s", logs.String())
		}
	})

	t.Run("request WithTimeoutCause expiring in-flight HTTP gateway probe returns 504", func(t *testing.T) {
		releaseUpstream := make(chan struct{})
		upstream := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
			case <-releaseUpstream:
			}
		}))
		defer upstream.Close()
		defer close(releaseUpstream)

		gateway, err := roomagent.NewHTTPGateway(upstream.URL, "secret-token", upstream.Client())
		if err != nil {
			t.Fatal(err)
		}

		var logs bytes.Buffer
		application := &App{
			logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
			localComputers: gateway,
			localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
				return onlineComputer, nil
			},
		}
		engine := newEngine(application)

		reqCtx, cancel := context.WithTimeoutCause(t.Context(), 30*time.Millisecond, errors.New("request deadline cause"))
		defer cancel()
		recorder := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/system-telemetry", nil).WithContext(reqCtx)
		engine.ServeHTTP(recorder, req)

		if recorder.Code != http.StatusGatewayTimeout {
			t.Fatalf("status = %d, want 504; body=%s", recorder.Code, recorder.Body.String())
		}
		var body httpapi.ErrorResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode response %s: %v", recorder.Body.String(), err)
		}
		if body.Error.Code != string(httpapi.SystemTelemetryErrorCodeTimeout) {
			t.Fatalf("error code = %s, want SYSTEM_TELEMETRY_TIMEOUT", body.Error.Code)
		}

		entries := parseLogEntries(t, logs.String())
		var sawTimeoutWarn, sawHTTP504 bool
		for _, entry := range entries {
			if entry["outcome"] == "request_canceled" {
				t.Fatalf("WithTimeoutCause deadline misclassified as request_canceled: %v", entry)
			}
			if entry["level"] == "WARN" && entry["msg"] == "system_telemetry.timeout" {
				sawTimeoutWarn = true
			}
			if entry["msg"] == "http request" && entry["status"] == float64(http.StatusGatewayTimeout) {
				sawHTTP504 = true
			}
		}
		if !sawTimeoutWarn || !sawHTTP504 {
			t.Fatalf("expected WARN system_telemetry.timeout and HTTP 504 log, got: %s", logs.String())
		}
	})

	for _, proto := range []struct {
		name  string
		http2 bool
	}{
		{name: "HTTP/1.1", http2: false},
		{name: "HTTP/2", http2: true},
	} {
		t.Run("WithCancelCause(DeadlineExceeded) on in-flight "+proto.name+" probe returns 504", func(t *testing.T) {
			probeStarted := make(chan int, 1)
			releaseUpstream := make(chan struct{})
			var startOnce sync.Once
			upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				startOnce.Do(func() { probeStarted <- r.ProtoMajor })
				select {
				case <-r.Context().Done():
				case <-releaseUpstream:
				}
			}))
			if proto.http2 {
				upstream.EnableHTTP2 = true
				upstream.StartTLS()
			} else {
				upstream.Start()
			}
			defer upstream.Close()
			defer close(releaseUpstream)

			gateway, err := roomagent.NewHTTPGateway(upstream.URL, "secret-token", upstream.Client())
			if err != nil {
				t.Fatal(err)
			}

			var logs bytes.Buffer
			application := &App{
				logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
				localComputers: gateway,
				localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
					return onlineComputer, nil
				},
			}
			engine := newEngine(application)

			reqCtx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)
			recorder := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/system-telemetry", nil).WithContext(reqCtx)

			done := make(chan struct{})
			go func() {
				defer close(done)
				engine.ServeHTTP(recorder, req)
			}()

			select {
			case protoMajor := <-probeStarted:
				wantProto := 1
				if proto.http2 {
					wantProto = 2
				}
				if protoMajor != wantProto {
					cancel(context.DeadlineExceeded)
					t.Fatalf("negotiated HTTP/%d, want HTTP/%d", protoMajor, wantProto)
				}
				cancel(context.DeadlineExceeded)
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for system telemetry probe to start")
			}

			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("timed out waiting for deadline-canceled handler to return")
			}

			if recorder.Code != http.StatusGatewayTimeout {
				t.Fatalf("status = %d, want 504; body=%s logs=%s", recorder.Code, recorder.Body.String(), logs.String())
			}
			var body httpapi.ErrorResponse
			if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode response %s: %v", recorder.Body.String(), err)
			}
			if body.Error.Code != string(httpapi.SystemTelemetryErrorCodeTimeout) {
				t.Fatalf("error code = %s, want SYSTEM_TELEMETRY_TIMEOUT", body.Error.Code)
			}

			entries := parseLogEntries(t, logs.String())
			var sawTimeoutWarn, sawHTTP504 bool
			for _, entry := range entries {
				if entry["outcome"] == "request_canceled" {
					t.Fatalf("WithCancelCause(DeadlineExceeded) on %s misclassified as request_canceled: %v", proto.name, entry)
				}
				if entry["level"] == "WARN" && entry["msg"] == "system_telemetry.timeout" {
					sawTimeoutWarn = true
				}
				if entry["msg"] == "http request" && entry["status"] == float64(http.StatusGatewayTimeout) {
					sawHTTP504 = true
				}
			}
			if !sawTimeoutWarn || !sawHTTP504 {
				t.Fatalf("expected WARN system_telemetry.timeout and HTTP 504 log on %s, got: %s", proto.name, logs.String())
			}
		})
	}

	for _, mixed := range []struct {
		name  string
		cause error
	}{
		{name: "mixed cancel cause", cause: errors.Join(context.Canceled, &pgconn.PgError{Code: "08006", Message: "connection failure"})},
		{name: "mixed deadline cause", cause: errors.Join(context.DeadlineExceeded, &pgconn.PgError{Code: "08006", Message: "connection failure"})},
		{name: "mixed refusal timeout cause", cause: errors.Join(context.Canceled, &roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_TIMEOUT", Message: "timeout"}, &pgconn.PgError{Code: "08006", Message: "connection failure"})},
		{name: "mixed refusal unsupported cause", cause: errors.Join(context.Canceled, &roomagent.SystemTelemetryError{Code: "SYSTEM_TELEMETRY_UNSUPPORTED", Message: "upgrade"}, &pgconn.PgError{Code: "08006", Message: "connection failure"})},
		{name: "mixed offline cause", cause: errors.Join(context.Canceled, roomagent.ErrLocalComputerOffline, &pgconn.PgError{Code: "08006", Message: "connection failure"})},
	} {
		for _, proto := range []struct {
			name  string
			http2 bool
		}{
			{name: "HTTP/1.1", http2: false},
			{name: "HTTP/2", http2: true},
		} {
			t.Run("WithCancelCause("+mixed.name+") on in-flight "+proto.name+" probe returns 502", func(t *testing.T) {
				probeStarted := make(chan int, 1)
				releaseUpstream := make(chan struct{})
				var startOnce sync.Once
				upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
					startOnce.Do(func() { probeStarted <- r.ProtoMajor })
					select {
					case <-r.Context().Done():
					case <-releaseUpstream:
					}
				}))
				if proto.http2 {
					upstream.EnableHTTP2 = true
					upstream.StartTLS()
				} else {
					upstream.Start()
				}
				defer upstream.Close()
				defer close(releaseUpstream)

				gateway, err := roomagent.NewHTTPGateway(upstream.URL, "secret-token", upstream.Client())
				if err != nil {
					t.Fatal(err)
				}

				var logs bytes.Buffer
				application := &App{
					logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
					localComputers: gateway,
					localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
						return onlineComputer, nil
					},
				}
				engine := newEngine(application)

				reqCtx, cancel := context.WithCancelCause(t.Context())
				defer cancel(nil)
				recorder := httptest.NewRecorder()
				req := httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/system-telemetry", nil).WithContext(reqCtx)

				done := make(chan struct{})
				go func() {
					defer close(done)
					engine.ServeHTTP(recorder, req)
				}()

				select {
				case protoMajor := <-probeStarted:
					wantProto := 1
					if proto.http2 {
						wantProto = 2
					}
					if protoMajor != wantProto {
						cancel(mixed.cause)
						t.Fatalf("negotiated HTTP/%d, want HTTP/%d", protoMajor, wantProto)
					}
					cancel(mixed.cause)
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for system telemetry probe to start")
				}

				select {
				case <-done:
				case <-time.After(5 * time.Second):
					t.Fatal("timed out waiting for handler to return")
				}

				if recorder.Code != http.StatusBadGateway {
					t.Fatalf("status = %d, want 502; body=%s logs=%s", recorder.Code, recorder.Body.String(), logs.String())
				}
				var body httpapi.ErrorResponse
				if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
					t.Fatalf("decode response %s: %v", recorder.Body.String(), err)
				}
				if body.Error.Code != string(httpapi.SystemTelemetryErrorCodeFailed) {
					t.Fatalf("error code = %s, want SYSTEM_TELEMETRY_FAILED", body.Error.Code)
				}

				entries := parseLogEntries(t, logs.String())
				var sawFailWarn, sawHTTP502 bool
				for _, entry := range entries {
					if entry["outcome"] == "request_canceled" {
						t.Fatalf("mixed cause on %s misclassified as request_canceled: %v", proto.name, entry)
					}
					if entry["level"] == "WARN" && entry["msg"] == "system_telemetry.failed" {
						sawFailWarn = true
					}
					if entry["msg"] == "http request" && entry["status"] == float64(http.StatusBadGateway) {
						sawHTTP502 = true
					}
				}
				if !sawFailWarn || !sawHTTP502 {
					t.Fatalf("expected WARN system_telemetry.failed and HTTP 502 on %s, got: %s", proto.name, logs.String())
				}
			})
		}
	}

	t.Run("upstream cancel while client request stays active still returns 502 and warns", func(t *testing.T) {
		var logs bytes.Buffer
		application := &App{
			logger: slog.New(slog.NewJSONHandler(&logs, nil)),
			localComputers: &fakeSystemTelemetryManagement{
				err: fmt.Errorf("system telemetry probe: %w", &url.Error{
					Op:  "Get",
					URL: "http://agent-service/system-telemetry",
					Err: context.Canceled,
				}),
			},
			localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
				return onlineComputer, nil
			},
		}
		engine := newEngine(application)

		recorder := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/v0/tenants/tenant_1/local-computers/computer_1/system-telemetry", nil)
		engine.ServeHTTP(recorder, req)

		if recorder.Code != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502; body=%s", recorder.Code, recorder.Body.String())
		}
		var body httpapi.ErrorResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode response %s: %v", recorder.Body.String(), err)
		}
		if body.Error.Code != string(httpapi.SystemTelemetryErrorCodeFailed) {
			t.Fatalf("error code = %s, want SYSTEM_TELEMETRY_FAILED", body.Error.Code)
		}

		entries := parseLogEntries(t, logs.String())
		var sawWarn, sawHTTP502 bool
		for _, entry := range entries {
			if entry["level"] == "WARN" && entry["msg"] == "system_telemetry.failed" {
				sawWarn = true
			}
			if entry["msg"] == "http request" && entry["status"] == float64(http.StatusBadGateway) {
				sawHTTP502 = true
			}
		}
		if !sawWarn || !sawHTTP502 {
			t.Fatalf("expected WARN system_telemetry.failed and HTTP 502 log, got: %s", logs.String())
		}
	})
}
