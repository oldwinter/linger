package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// ErrLocalModelsStateMismatch reports that POST /localmodels/stop targeted a
// localmodels state directory owned by a different home than this Daemon.
var ErrLocalModelsStateMismatch = errors.New("localmodels state directory mismatch")

// ErrLocalModelsKitUpdateBusy reports that a localmodels kit update operation
// is already in progress.
var ErrLocalModelsKitUpdateBusy = errors.New("localmodels kit update already in progress")

// ErrLocalModelsKitUpdateDisabled reports that the localmodels kit updater is
// disabled on this Daemon (for example under a developer checkout override).
var ErrLocalModelsKitUpdateDisabled = errors.New("localmodels kit updater is disabled")

// LocalModelsKitUpdateRequest configures one POST /localmodels/kit-update call.
type LocalModelsKitUpdateRequest struct {
	Action            string `json:"action"`
	ForceRetry        bool   `json:"force_retry,omitempty"`
	Channel           string `json:"channel,omitempty"`
	FeedURL           string `json:"feed_url,omitempty"`
	AutoUpdateEnabled *bool  `json:"auto_update_enabled,omitempty"`
}

// LocalModelsKitUpdateController is optionally implemented by a Controller
// that owns localmodels kit update status and lifecycle actions.
type LocalModelsKitUpdateController interface {
	LocalModelsKitUpdateStatus(context.Context) (any, error)
	LocalModelsKitUpdateAction(context.Context, LocalModelsKitUpdateRequest) (any, error)
}

// ShutdownOptions configures optional teardown actions during Daemon shutdown.
type ShutdownOptions struct {
	StopLocalModels     bool `json:"stop_localmodels,omitempty"`
	StopManagedServices bool `json:"stop_managed_services,omitempty"`
}

// LocalModelsStopOptions configures one POST /localmodels/stop request.
type LocalModelsStopOptions struct {
	TimeoutMs       int    `json:"timeout_ms,omitempty"`
	StateDir        string `json:"state_dir,omitempty"`
	FoundationsRoot string `json:"foundations_root,omitempty"`
	KeepController  bool   `json:"keep_controller,omitempty"`
}

// LocalModelsStopController is optionally implemented by a Controller that
// owns localmodels stop orchestration.
type LocalModelsStopController interface {
	StopLocalModels(context.Context, LocalModelsStopOptions) (any, error)
}

// LocalModelsOwner is optionally implemented by a Controller that can name
// the localmodels state directory it owns. Stateless setup CLIs use it to
// fence offline prepare when a live Daemon already owns that directory.
type LocalModelsOwner interface {
	LocalModelsStateDirectory() string
}

// ShutdownOptionsController is optionally implemented by a Controller that
// honors ShutdownOptions on POST /shutdown and POST /shutdown-if-idle.
type ShutdownOptionsController interface {
	ShutdownWithOptions(ShutdownOptions)
}

// DrainRequest configures one POST /drain call to engage or release a
// reversible update drain fence.
type DrainRequest struct {
	Draining bool   `json:"draining"`
	Reason   string `json:"reason,omitempty"`
}

// DrainController is optionally implemented by a Controller that supports
// toggling a reversible admission drain fence via POST /drain.
type DrainController interface {
	SetDraining(context.Context, DrainRequest) (map[string]any, error)
}

// AirgapRequest configures one PUT /airgap call on the owner-only control socket.
type AirgapRequest struct {
	Enabled bool   `json:"enabled"`
	Source  string `json:"source,omitempty"`
}

// AirgapController is optionally implemented by a Controller that owns
// Air-Gapped Mode state and zero-restart enforcement on the local Daemon.
type AirgapController interface {
	AirgapStatus(context.Context) (any, error)
	SetAirgap(context.Context, AirgapRequest) (any, error)
}

// DaemonModeRequest configures one PUT /v1/daemon-mode call on the owner-only
// control socket ("full" or "gateway_only").
type DaemonModeRequest struct {
	Mode string `json:"mode"`
}

// DaemonModeController is optionally implemented by a Controller that supports
// reversible full <-> gateway_only Daemon runtime mode switching.
type DaemonModeController interface {
	DaemonModeStatus(context.Context) (any, error)
	SetDaemonMode(context.Context, DaemonModeRequest) (any, error)
}

// RuntimeHealthController exposes the owner-only isolated local health probe.
type RuntimeHealthController interface {
	RecheckRuntimeHealth(context.Context) (map[string]any, error)
}

type Controller interface {
	Status(context.Context) (map[string]any, error)
	Runtimes(context.Context) (any, error)
	Runners(context.Context) (any, error)
	Runner(context.Context, string) (any, bool, error)
	StopRunner(context.Context, string) (any, bool, error)
	Services(context.Context) (any, error)
	StartService(context.Context, ServiceStart) (any, bool, error)
	StopService(context.Context, string) (any, bool, error)
	Shutdown()
	ShutdownIfIdle() int
}

type ServiceStart struct {
	Name    string   `json:"name"`
	Command string   `json:"command"`
	Args    []string `json:"args"`
	Cwd     string   `json:"cwd"`
}

type Server struct {
	socketPath             string
	controller             Controller
	browserBridge          http.Handler
	vaultHandler           http.Handler
	openKitchenHandler     http.Handler
	credentialVaultHandler http.Handler
	resourceManagerHandler http.Handler
	storageManagerHandler  http.Handler
	unifiedGatewayHandler  http.Handler
	localModelsHandler     http.Handler
	mcpBaselineHandler     http.Handler
	server                 *http.Server
	listener               net.Listener
}

// SetBrowserBridge mounts the local browser-extension bridge handler under
// /browser/ on the owner-only control server.
func (s *Server) SetBrowserBridge(handler http.Handler) {
	s.browserBridge = handler
}

// SetVaultHandler mounts the host-only local vault management and FTS5 search
// handler under /vaults on the owner-only control server.
func (s *Server) SetVaultHandler(handler http.Handler) {
	s.vaultHandler = handler
}

// SetOpenKitchenHandler mounts the owner-only Open Kitchen live browser
// viewport, takeover control, and isolated profile management handler under
// /open-kitchen on the control server.
func (s *Server) SetOpenKitchenHandler(handler http.Handler) {
	s.openKitchenHandler = handler
}

// SetCredentialVaultHandler mounts the owner-only Local Fill-Not-Reveal
// Credential Vault handler under /credential-vault/ on the local control server.
func (s *Server) SetCredentialVaultHandler(handler http.Handler) {
	s.credentialVaultHandler = handler
}

// SetResourceManagerHandler mounts the owner-only Resource Manager handler
// under /v1/resources on the control server.
func (s *Server) SetResourceManagerHandler(handler http.Handler) {
	s.resourceManagerHandler = handler
}

// SetStorageManagerHandler mounts the owner-only Storage Manager handler
// under /v1/storage on the control server.
func (s *Server) SetStorageManagerHandler(handler http.Handler) {
	s.storageManagerHandler = handler
}

// SetUnifiedGatewayHandler mounts the owner-only Unified Gateway management
// handler under /v1/unified-gateway on the control server.
func (s *Server) SetUnifiedGatewayHandler(handler http.Handler) {
	s.unifiedGatewayHandler = handler
}

// SetLocalModelsHandler mounts the owner-only Local Models diagnostics and
// recovery handler under /v1/local-models/ on the control server.
func (s *Server) SetLocalModelsHandler(handler http.Handler) {
	s.localModelsHandler = handler
}

// SetMCPBaselineHandler mounts the owner-only MCP tools/list baseline review,
// approval, and rejection handler under /v1/mcp-baselines on the control server.
func (s *Server) SetMCPBaselineHandler(handler http.Handler) {
	s.mcpBaselineHandler = handler
}

func New(stateDirectory string, controller Controller) (*Server, error) {
	if controller == nil {
		return nil, errors.New("control server requires a controller")
	}
	socketPath, err := SocketPath(stateDirectory)
	if err != nil {
		return nil, err
	}
	return &Server{socketPath: socketPath, controller: controller}, nil
}

func (s *Server) handle(writer http.ResponseWriter, request *http.Request) {
	if s.browserBridge != nil && strings.HasPrefix(request.URL.Path, "/browser/") {
		s.browserBridge.ServeHTTP(writer, request)
		return
	}
	if s.vaultHandler != nil && (request.URL.Path == "/vaults" || strings.HasPrefix(request.URL.Path, "/vaults/")) {
		s.vaultHandler.ServeHTTP(writer, request)
		return
	}
	if s.openKitchenHandler != nil && (request.URL.Path == "/open-kitchen" || strings.HasPrefix(request.URL.Path, "/open-kitchen/")) {
		s.openKitchenHandler.ServeHTTP(writer, request)
		return
	}
	if s.credentialVaultHandler != nil && strings.HasPrefix(request.URL.Path, "/credential-vault/") {
		s.credentialVaultHandler.ServeHTTP(writer, request)
		return
	}
	if s.resourceManagerHandler != nil && (request.URL.Path == "/v1/resources" || strings.HasPrefix(request.URL.Path, "/v1/resources/")) {
		s.resourceManagerHandler.ServeHTTP(writer, request)
		return
	}
	if s.storageManagerHandler != nil && (request.URL.Path == "/v1/storage" || strings.HasPrefix(request.URL.Path, "/v1/storage/")) {
		s.storageManagerHandler.ServeHTTP(writer, request)
		return
	}
	if s.unifiedGatewayHandler != nil && (request.URL.Path == "/v1/unified-gateway" || strings.HasPrefix(request.URL.Path, "/v1/unified-gateway/")) {
		s.unifiedGatewayHandler.ServeHTTP(writer, request)
		return
	}
	if s.localModelsHandler != nil && strings.HasPrefix(request.URL.Path, "/v1/local-models/") {
		s.localModelsHandler.ServeHTTP(writer, request)
		return
	}
	if s.mcpBaselineHandler != nil && (request.URL.Path == "/v1/mcp-baselines" || strings.HasPrefix(request.URL.Path, "/v1/mcp-baselines/")) {
		s.mcpBaselineHandler.ServeHTTP(writer, request)
		return
	}
	if request.ContentLength > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return
	}
	ctx := request.Context()
	if strings.HasPrefix(request.URL.Path, "/herdr-core/image/") {
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		controller, ok := s.controller.(interface {
			ReadHerdrCoreImage(string) ([]byte, string, error)
		})
		if !ok {
			http.NotFound(writer, request)
			return
		}
		name := strings.TrimPrefix(request.URL.Path, "/herdr-core/image/")
		data, mime, err := controller.ReadHerdrCoreImage(name)
		if err != nil {
			writeError(writer, http.StatusNotFound, "not_found", "Image not found")
			return
		}
		writer.Header().Set("Content-Type", mime)
		writer.Header().Set("X-Content-Type-Options", "nosniff")
		writer.Header().Set("Cache-Control", "private, max-age=3600")
		writer.WriteHeader(http.StatusOK)
		_, _ = writer.Write(data)
		return
	}
	switch request.URL.Path {
	case "/herdr-core/conversation":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		controller, ok := s.controller.(interface {
			TerminalConversation(context.Context, string, uint64) any
		})
		if !ok {
			http.NotFound(writer, request)
			return
		}
		query := request.URL.Query()
		created, err := strconv.ParseUint(query.Get("created_ms"), 10, 64)
		if err != nil || created == 0 || query.Get("address") == "" {
			writeError(writer, http.StatusBadRequest, "invalid_request", "Terminal identity is required")
			return
		}
		writeResult(writer, controller.TerminalConversation(ctx, query.Get("address"), created), nil)
	case "/herdr-core/conversation/v2":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		controller, ok := s.controller.(interface {
			TerminalConversationV2(context.Context, string, *int64, *int64, int) (any, error)
		})
		if !ok {
			http.NotFound(writer, request)
			return
		}
		query := request.URL.Query()
		address := strings.TrimSpace(query.Get("address"))
		if address == "" {
			writeError(writer, http.StatusBadRequest, "invalid_request", "address is required")
			return
		}
		before, err := parseOptionalInt64Param(query.Get("before"))
		if err != nil {
			writeError(writer, http.StatusBadRequest, "invalid_request", "before must be a non-negative integer")
			return
		}
		since, err := parseOptionalInt64Param(query.Get("since"))
		if err != nil {
			writeError(writer, http.StatusBadRequest, "invalid_request", "since must be a non-negative integer")
			return
		}
		limit := 60
		if rawLimit := strings.TrimSpace(query.Get("limit")); rawLimit != "" {
			parsedLimit, parseErr := strconv.Atoi(rawLimit)
			if parseErr != nil || parsedLimit < 1 || parsedLimit > 200 {
				writeError(writer, http.StatusBadRequest, "invalid_request", "limit must be between 1 and 200")
				return
			}
			limit = parsedLimit
		}
		data, callErr := controller.TerminalConversationV2(ctx, address, before, since, limit)
		writeResult(writer, data, callErr)
	case "/herdr-core/conversation/subagent":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		controller, ok := s.controller.(interface {
			TerminalSubagentConversation(context.Context, string, string, *int64, int) (any, error)
		})
		if !ok {
			http.NotFound(writer, request)
			return
		}
		query := request.URL.Query()
		address := strings.TrimSpace(query.Get("address"))
		toolID := strings.TrimSpace(query.Get("tool_id"))
		if address == "" || toolID == "" {
			writeError(writer, http.StatusBadRequest, "invalid_request", "address and tool_id are required")
			return
		}
		before, err := parseOptionalInt64Param(query.Get("before"))
		if err != nil {
			writeError(writer, http.StatusBadRequest, "invalid_request", "before must be a non-negative integer")
			return
		}
		limit := 60
		if rawLimit := strings.TrimSpace(query.Get("limit")); rawLimit != "" {
			parsedLimit, parseErr := strconv.Atoi(rawLimit)
			if parseErr != nil || parsedLimit < 1 || parsedLimit > 200 {
				writeError(writer, http.StatusBadRequest, "invalid_request", "limit must be between 1 and 200")
				return
			}
			limit = parsedLimit
		}
		data, callErr := controller.TerminalSubagentConversation(ctx, address, toolID, before, limit)
		writeResult(writer, data, callErr)
	case "/herdr-core/conversation/stream":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		controller, ok := s.controller.(interface {
			StreamTerminalConversation(context.Context, string, int64, func(string, any) error) error
		})
		if !ok {
			http.NotFound(writer, request)
			return
		}
		query := request.URL.Query()
		address := strings.TrimSpace(query.Get("address"))
		if address == "" {
			writeError(writer, http.StatusBadRequest, "invalid_request", "address is required")
			return
		}
		fromPtr, err := parseOptionalInt64Param(query.Get("from"))
		if err != nil {
			writeError(writer, http.StatusBadRequest, "invalid_request", "from must be a non-negative integer")
			return
		}
		var from int64
		if fromPtr != nil {
			from = *fromPtr
		}
		flusher, canFlush := writer.(http.Flusher)
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.Header().Set("Cache-Control", "no-store, no-transform")
		writer.Header().Set("X-Accel-Buffering", "no")
		writer.WriteHeader(http.StatusOK)
		if canFlush {
			flusher.Flush()
		}
		_ = controller.StreamTerminalConversation(ctx, address, from, func(eventType string, payload any) error {
			encoded, marshalErr := json.Marshal(payload)
			if marshalErr != nil {
				return marshalErr
			}
			if _, writeErr := writer.Write([]byte("event: " + eventType + "\ndata: " + string(encoded) + "\n\n")); writeErr != nil {
				return writeErr
			}
			if canFlush {
				flusher.Flush()
			}
			return nil
		})
	case "/status":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, err := s.controller.Status(ctx)
		writeResult(writer, data, err)
	case "/runtimes":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, err := s.controller.Runtimes(ctx)
		writeResult(writer, data, err)
	case "/runners":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, err := s.controller.Runners(ctx)
		writeResult(writer, data, err)
	case "/services":
		if request.Method == http.MethodGet {
			if !requireEmptyBody(writer, request) {
				return
			}
			data, err := s.controller.Services(ctx)
			writeResult(writer, data, err)
			return
		}
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		input, ok := readServiceStart(writer, request)
		if !ok {
			return
		}
		data, started, err := s.controller.StartService(ctx, input)
		if err != nil {
			writeResult(writer, nil, err)
			return
		}
		if !started {
			writeError(writer, http.StatusConflict, "service_already_running", "Managed service is already running")
			return
		}
		writeResult(writer, data, nil)
	case "/localmodels/owner":
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		owner, supported := s.controller.(LocalModelsOwner)
		if !supported {
			writeError(writer, http.StatusNotFound, "not_found", "Local models owner is not available")
			return
		}
		writeResult(writer, map[string]string{"state_dir": owner.LocalModelsStateDirectory()}, nil)
	case "/localmodels/stop":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		input, ok := readLocalModelsStopOptions(writer, request)
		if !ok {
			return
		}
		stopper, supported := s.controller.(LocalModelsStopController)
		if !supported {
			writeError(writer, http.StatusNotImplemented, "not_implemented", "Local models stop is not supported")
			return
		}
		data, err := stopper.StopLocalModels(ctx, input)
		if errors.Is(err, ErrLocalModelsStateMismatch) {
			writeError(writer, http.StatusConflict, "state_dir_mismatch", "Daemon owns a different localmodels state directory")
			return
		}
		writeResult(writer, data, err)
	case "/localmodels/kit-update":
		updater, supported := s.controller.(LocalModelsKitUpdateController)
		if !supported {
			writeError(writer, http.StatusNotImplemented, "not_implemented", "Local models kit update is not supported")
			return
		}
		switch request.Method {
		case http.MethodGet:
			if !requireEmptyBody(writer, request) {
				return
			}
			data, err := updater.LocalModelsKitUpdateStatus(ctx)
			writeResult(writer, data, err)
		case http.MethodPost:
			input, ok := readLocalModelsKitUpdateRequest(writer, request)
			if !ok {
				return
			}
			data, err := updater.LocalModelsKitUpdateAction(ctx, input)
			if errors.Is(err, ErrLocalModelsKitUpdateBusy) {
				writeError(writer, http.StatusConflict, "update_in_progress", "A localmodels kit update operation is already in progress")
				return
			}
			if errors.Is(err, ErrLocalModelsKitUpdateDisabled) {
				writeError(writer, http.StatusConflict, "updater_disabled", "Local models kit updater is disabled")
				return
			}
			writeResult(writer, data, err)
		default:
			writeMethod(writer)
		}
	case "/drain":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		drainController, ok := s.controller.(DrainController)
		if !ok {
			writeError(writer, http.StatusNotImplemented, "unsupported", "Drain control is not supported by this Daemon")
			return
		}
		req, ok := readDrainRequest(writer, request)
		if !ok {
			return
		}
		data, err := drainController.SetDraining(ctx, req)
		writeResult(writer, data, err)
	case "/v1/daemon-mode":
		modeCtrl, ok := s.controller.(DaemonModeController)
		if !ok {
			writeError(writer, http.StatusNotImplemented, "unsupported", "Daemon mode switching is not supported by this Daemon")
			return
		}
		switch request.Method {
		case http.MethodGet:
			if !requireEmptyBody(writer, request) {
				return
			}
			data, err := modeCtrl.DaemonModeStatus(ctx)
			writeResult(writer, data, err)
		case http.MethodPut:
			req, ok := readDaemonModeRequest(writer, request)
			if !ok {
				return
			}
			data, err := modeCtrl.SetDaemonMode(ctx, req)
			writeResult(writer, data, err)
		default:
			writeMethod(writer)
		}
	case "/airgap":
		airgapController, ok := s.controller.(AirgapController)
		if !ok {
			writeError(writer, http.StatusNotImplemented, "unsupported", "Air-Gapped Mode control is not supported by this Daemon")
			return
		}
		switch request.Method {
		case http.MethodGet:
			if !requireEmptyBody(writer, request) {
				return
			}
			data, err := airgapController.AirgapStatus(ctx)
			writeResult(writer, data, err)
		case http.MethodPut:
			req, ok := readAirgapRequest(writer, request)
			if !ok {
				return
			}
			data, err := airgapController.SetAirgap(ctx, req)
			writeResult(writer, data, err)
		default:
			writeMethod(writer)
		}
	case "/runtime-health":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		healthController, ok := s.controller.(RuntimeHealthController)
		if !ok {
			writeError(writer, http.StatusNotImplemented, "unsupported", "Runtime health re-check is not supported by this Daemon")
			return
		}
		data, err := healthController.RecheckRuntimeHealth(ctx)
		writeResult(writer, data, err)
	case "/desktop/foreground-lease":
		s.handleForegroundLease(ctx, writer, request)
	case "/desktop/stop-all":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		leaseCtrl, supported := s.controller.(DesktopForegroundLeaseController)
		if !supported {
			writeError(writer, http.StatusNotImplemented, "not_implemented", "Desktop stop-all is not supported")
			return
		}
		data, err := leaseCtrl.StopAllDesktopComputerUse(ctx)
		writeResult(writer, data, err)
	case "/shutdown":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		opts, ok := readShutdownOptions(writer, request)
		if !ok {
			return
		}
		writeResult(writer, map[string]any{"accepted": true}, nil)
		go s.triggerShutdown(opts)
	case "/shutdown-if-idle":
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		opts, ok := readShutdownOptions(writer, request)
		if !ok {
			return
		}
		if active := s.controller.ShutdownIfIdle(); active > 0 {
			writeError(writer, http.StatusConflict, "operations_active", fmt.Sprintf("Cannot stop while %d Agent Operations are active", active))
			return
		}
		writeResult(writer, map[string]any{"accepted": true}, nil)
		go s.triggerShutdown(opts)
	default:
		s.handleDynamic(writer, request)
	}
}

func (s *Server) handleDynamic(writer http.ResponseWriter, request *http.Request) {
	ctx := request.Context()
	if name, ok := dynamicPath(request.URL.Path, "/services/", "/stop"); ok {
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, found, err := s.controller.StopService(ctx, name)
		if err != nil {
			writeResult(writer, nil, err)
		} else if !found {
			writeError(writer, http.StatusNotFound, "service_not_found", "Managed service not found")
		} else {
			writeResult(writer, data, nil)
		}
		return
	}
	if agentID, ok := dynamicPath(request.URL.Path, "/runners/", "/stop"); ok {
		if request.Method != http.MethodPost {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, found, err := s.controller.StopRunner(ctx, agentID)
		if err != nil {
			writeResult(writer, nil, err)
		} else if !found {
			writeError(writer, http.StatusNotFound, "runner_not_found", "Runner not found")
		} else {
			writeResult(writer, data, nil)
		}
		return
	}
	if agentID, ok := dynamicPath(request.URL.Path, "/runners/", ""); ok {
		if request.Method != http.MethodGet {
			writeMethod(writer)
			return
		}
		if !requireEmptyBody(writer, request) {
			return
		}
		data, found, err := s.controller.Runner(ctx, agentID)
		if err != nil {
			writeResult(writer, nil, err)
		} else if !found {
			writeError(writer, http.StatusNotFound, "runner_not_found", "Runner not found")
		} else {
			writeResult(writer, data, nil)
		}
		return
	}
	writeError(writer, http.StatusNotFound, "not_found", "Control route not found")
}

func dynamicPath(path, prefix, suffix string) (string, bool) {
	if !strings.HasPrefix(path, prefix) || !strings.HasSuffix(path, suffix) {
		return "", false
	}
	encoded := strings.TrimSuffix(strings.TrimPrefix(path, prefix), suffix)
	if encoded == "" || strings.Contains(encoded, "/") {
		return "", false
	}
	value, err := url.PathUnescape(encoded)
	return value, err == nil && value != "" && !strings.Contains(value, "/")
}

func requireEmptyBody(writer http.ResponseWriter, request *http.Request) bool {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return false
	}
	if len(body) != 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Control request body must be empty")
		return false
	}
	return true
}

func (s *Server) triggerShutdown(opts ShutdownOptions) {
	if controller, ok := s.controller.(ShutdownOptionsController); ok {
		controller.ShutdownWithOptions(opts)
		return
	}
	s.controller.Shutdown()
}

func readOptionalJSONBody(writer http.ResponseWriter, request *http.Request, target any) bool {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return false
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return true
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return false
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return false
	}
	return true
}

func readShutdownOptions(writer http.ResponseWriter, request *http.Request) (ShutdownOptions, bool) {
	var opts ShutdownOptions
	if !readOptionalJSONBody(writer, request, &opts) {
		return ShutdownOptions{}, false
	}
	return opts, true
}

func readDrainRequest(writer http.ResponseWriter, request *http.Request) (DrainRequest, bool) {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil || len(strings.TrimSpace(string(body))) == 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid drain request")
		return DrainRequest{}, false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return DrainRequest{}, false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	var req DrainRequest
	if err := decoder.Decode(&req); err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid drain request")
		return DrainRequest{}, false
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid drain request")
		return DrainRequest{}, false
	}
	if len(req.Reason) > 128 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Drain reason is too long")
		return DrainRequest{}, false
	}
	return req, true
}

func readLocalModelsStopOptions(writer http.ResponseWriter, request *http.Request) (LocalModelsStopOptions, bool) {
	var opts LocalModelsStopOptions
	if !readOptionalJSONBody(writer, request, &opts) {
		return LocalModelsStopOptions{}, false
	}
	if opts.TimeoutMs < 0 || opts.TimeoutMs > 5*60*1000 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels stop timeout")
		return LocalModelsStopOptions{}, false
	}
	return opts, true
}

func readLocalModelsKitUpdateRequest(writer http.ResponseWriter, request *http.Request) (LocalModelsKitUpdateRequest, bool) {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil || len(strings.TrimSpace(string(body))) == 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update request")
		return LocalModelsKitUpdateRequest{}, false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return LocalModelsKitUpdateRequest{}, false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	var req LocalModelsKitUpdateRequest
	if err := decoder.Decode(&req); err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update request")
		return LocalModelsKitUpdateRequest{}, false
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update request")
		return LocalModelsKitUpdateRequest{}, false
	}
	switch req.Action {
	case "check", "apply", "rollback", "dismiss":
	case "set_auto_update":
		if req.AutoUpdateEnabled == nil {
			writeError(writer, http.StatusBadRequest, "bad_request", "set_auto_update requires auto_update_enabled")
			return LocalModelsKitUpdateRequest{}, false
		}
	default:
		writeError(writer, http.StatusBadRequest, "bad_request", "Unsupported localmodels kit update action")
		return LocalModelsKitUpdateRequest{}, false
	}
	if req.Channel != "" && req.Channel != "stable" && req.Channel != "next" {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update channel")
		return LocalModelsKitUpdateRequest{}, false
	}
	if req.FeedURL != "" {
		if len(req.FeedURL) > 1024 || strings.TrimSpace(req.FeedURL) != req.FeedURL {
			writeError(writer, http.StatusBadRequest, "bad_request", "Invalid localmodels kit update feed URL")
			return LocalModelsKitUpdateRequest{}, false
		}
		parsed, parseErr := url.Parse(req.FeedURL)
		if parseErr != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" || parsed.User != nil {
			writeError(writer, http.StatusBadRequest, "bad_request", "Localmodels kit update feed URL must be HTTPS")
			return LocalModelsKitUpdateRequest{}, false
		}
	}
	return req, true
}

func readDaemonModeRequest(writer http.ResponseWriter, request *http.Request) (DaemonModeRequest, bool) {
	body, err := io.ReadAll(io.LimitReader(request.Body, 4097))
	if err != nil || len(strings.TrimSpace(string(body))) == 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid daemon mode request")
		return DaemonModeRequest{}, false
	}
	if len(body) > 4096 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return DaemonModeRequest{}, false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	var req DaemonModeRequest
	if err := decoder.Decode(&req); err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid daemon mode request")
		return DaemonModeRequest{}, false
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid daemon mode request")
		return DaemonModeRequest{}, false
	}
	req.Mode = strings.ToLower(strings.TrimSpace(req.Mode))
	if req.Mode != "full" && req.Mode != "gateway_only" {
		writeError(writer, http.StatusBadRequest, "bad_request", "Field 'mode' must be 'full' or 'gateway_only'")
		return DaemonModeRequest{}, false
	}
	return req, true
}

func readAirgapRequest(writer http.ResponseWriter, request *http.Request) (AirgapRequest, bool) {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil || len(strings.TrimSpace(string(body))) == 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid airgap request")
		return AirgapRequest{}, false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return AirgapRequest{}, false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	var req AirgapRequest
	if err := decoder.Decode(&req); err != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid airgap request")
		return AirgapRequest{}, false
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid airgap request")
		return AirgapRequest{}, false
	}
	if req.Source != "" {
		switch req.Source {
		case "ui", "tray", "cli", "deeplink", "desktop", "runtime":
		default:
			writeError(writer, http.StatusBadRequest, "bad_request", "Invalid airgap source")
			return AirgapRequest{}, false
		}
	}
	return req, true
}

func readServiceStart(writer http.ResponseWriter, request *http.Request) (ServiceStart, bool) {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil || len(body) == 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return ServiceStart{}, false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return ServiceStart{}, false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	var input ServiceStart
	if decoder.Decode(&input) != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid control request")
		return ServiceStart{}, false
	}
	return input, true
}

func writeMethod(writer http.ResponseWriter) {
	writeError(writer, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
}

func writeResult(writer http.ResponseWriter, data any, err error) {
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "internal_error", "Control request failed")
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"version": 1, "ok": true, "data": data})
}

func writeError(writer http.ResponseWriter, status int, code, message string) {
	writeJSON(writer, status, map[string]any{"version": 1, "ok": false, "error": map[string]any{"code": code, "message": message}})
}

func parseOptionalInt64Param(raw string) (*int64, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	parsed, err := strconv.ParseInt(trimmed, 10, 64)
	if err != nil || parsed < 0 {
		return nil, errors.New("must be a non-negative integer")
	}
	return &parsed, nil
}

func writeJSON(writer http.ResponseWriter, status int, value any) {
	encoded, err := json.Marshal(value)
	if err != nil {
		writer.WriteHeader(http.StatusInternalServerError)
		return
	}
	writer.Header().Set("content-type", "application/json")
	writer.WriteHeader(status)
	_, _ = writer.Write(encoded)
}
