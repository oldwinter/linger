// Package requestlog records one structured line per HTTP request and
// propagates a caller-supplied request id when it is safe to correlate.
package requestlog

import (
	"log/slog"
	"net/http"
	"regexp"
	"time"
)

// Header is the HTTP header used to propagate a caller-supplied request id.
const Header = "X-Request-Id"

var safeRequestID = regexp.MustCompile(`^[A-Za-z0-9._:-]{8,128}$`)

// RequestID keeps a safe caller id. An empty result means the caller should
// mint its own id before logging.
func RequestID(header string) string {
	if safeRequestID.MatchString(header) {
		return header
	}
	return ""
}

// Middleware stamps the request id onto the response and logs method, path,
// status, and duration. It does not log headers or bodies.
func Middleware(logger *slog.Logger, next http.Handler) http.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestID := RequestID(r.Header.Get(Header))
		if requestID == "" {
			requestID = "generated"
		}
		w.Header().Set(Header, requestID)
		started := time.Now()
		recorder := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(recorder, r)
		logger.Info("http.request",
			"request_id", requestID,
			"method", r.Method,
			"path", r.URL.Path,
			"status", recorder.status,
			"duration_ms", time.Since(started).Milliseconds(),
		)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
}
