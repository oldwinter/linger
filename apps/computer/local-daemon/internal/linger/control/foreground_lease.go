package control

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

// ErrForegroundLeaseConflict reports that another non-expired holder currently
// owns the external foreground physical desktop lease.
var ErrForegroundLeaseConflict = errors.New("external foreground lease is held by another holder")

// ErrInvalidForegroundLeaseMode reports that a caller requested a physical
// desktop lease for a non-driving mode such as guide or dry-run.
var ErrInvalidForegroundLeaseMode = errors.New("external foreground lease requires drive mode")

// DesktopForegroundLeaseRequest configures one POST /desktop/foreground-lease call.
type DesktopForegroundLeaseRequest struct {
	Action                  string `json:"action"`
	HolderID                string `json:"holder_id,omitempty"`
	OwnerKind               string `json:"owner_kind,omitempty"`
	Mode                    string `json:"mode,omitempty"`
	TTLMS                   int64  `json:"ttl_ms,omitempty"`
	DeferLocalUnifiedMemory bool   `json:"defer_local_unified_memory,omitempty"`
}

// DesktopForegroundLeaseController is optionally implemented by a Controller
// that coordinates external foreground desktop leases and global CUA stops.
type DesktopForegroundLeaseController interface {
	ForegroundLeaseStatus(context.Context) (any, error)
	UpdateForegroundLease(context.Context, DesktopForegroundLeaseRequest) (any, error)
	StopAllDesktopComputerUse(context.Context) (any, error)
}

func readDesktopForegroundLeaseRequest(writer http.ResponseWriter, request *http.Request) (DesktopForegroundLeaseRequest, bool) {
	body, err := io.ReadAll(io.LimitReader(request.Body, 8193))
	if err != nil || len(strings.TrimSpace(string(body))) == 0 {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid foreground lease request")
		return DesktopForegroundLeaseRequest{}, false
	}
	if len(body) > 8192 {
		writeError(writer, http.StatusRequestEntityTooLarge, "payload_too_large", "Control request is too large")
		return DesktopForegroundLeaseRequest{}, false
	}
	decoder := json.NewDecoder(strings.NewReader(string(body)))
	decoder.DisallowUnknownFields()
	var req DesktopForegroundLeaseRequest
	if decoder.Decode(&req) != nil {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid foreground lease request")
		return DesktopForegroundLeaseRequest{}, false
	}
	var trailing any
	if !errors.Is(decoder.Decode(&trailing), io.EOF) {
		writeError(writer, http.StatusBadRequest, "bad_request", "Invalid foreground lease request")
		return DesktopForegroundLeaseRequest{}, false
	}
	req.Action = strings.ToLower(strings.TrimSpace(req.Action))
	switch req.Action {
	case "acquire", "renew":
		if holderID := strings.TrimSpace(req.HolderID); holderID == "" || len(holderID) > 128 {
			writeError(writer, http.StatusBadRequest, "bad_request", "acquire/renew requires holder_id (1..128 chars)")
			return DesktopForegroundLeaseRequest{}, false
		}
		if req.TTLMS < 0 || req.TTLMS > 60_000 {
			writeError(writer, http.StatusBadRequest, "bad_request", "Invalid foreground lease ttl_ms")
			return DesktopForegroundLeaseRequest{}, false
		}
		if len(strings.TrimSpace(req.OwnerKind)) > 64 {
			writeError(writer, http.StatusBadRequest, "bad_request", "owner_kind must be at most 64 chars")
			return DesktopForegroundLeaseRequest{}, false
		}
		if mode := strings.ToLower(strings.TrimSpace(req.Mode)); mode != "" && mode != "drive" {
			writeError(writer, http.StatusBadRequest, "invalid_lease_mode", "External foreground lease requires drive mode")
			return DesktopForegroundLeaseRequest{}, false
		}
	case "release":
		if holderID := strings.TrimSpace(req.HolderID); holderID == "" || len(holderID) > 128 {
			writeError(writer, http.StatusBadRequest, "bad_request", "release requires holder_id (1..128 chars)")
			return DesktopForegroundLeaseRequest{}, false
		}
	case "release_all":
	default:
		writeError(writer, http.StatusBadRequest, "bad_request", "Unsupported foreground lease action")
		return DesktopForegroundLeaseRequest{}, false
	}
	return req, true
}

func (s *Server) handleForegroundLease(ctx context.Context, writer http.ResponseWriter, request *http.Request) {
	leaseCtrl, supported := s.controller.(DesktopForegroundLeaseController)
	if !supported {
		writeError(writer, http.StatusNotImplemented, "not_implemented", "Desktop foreground lease is not supported")
		return
	}
	switch request.Method {
	case http.MethodGet:
		if !requireEmptyBody(writer, request) {
			return
		}
		data, err := leaseCtrl.ForegroundLeaseStatus(ctx)
		writeResult(writer, data, err)
	case http.MethodPost:
		input, ok := readDesktopForegroundLeaseRequest(writer, request)
		if !ok {
			return
		}
		data, err := leaseCtrl.UpdateForegroundLease(ctx, input)
		if errors.Is(err, ErrForegroundLeaseConflict) {
			writeError(writer, http.StatusConflict, "foreground_lease_conflict", "External foreground lease is held by another holder")
			return
		}
		if errors.Is(err, ErrInvalidForegroundLeaseMode) {
			writeError(writer, http.StatusBadRequest, "invalid_lease_mode", "External foreground lease requires drive mode")
			return
		}
		writeResult(writer, data, err)
	default:
		writeMethod(writer)
	}
}
