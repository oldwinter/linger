package httpx

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

// ErrorBody is the structured error envelope returned by JSON endpoints.
type ErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// ErrorEnvelope wraps ErrorBody along with a top-level code for ergonomics.
type ErrorEnvelope struct {
	Code  string    `json:"code"`
	Error ErrorBody `json:"error"`
}

// WriteJSON encodes v as JSON with the given HTTP status code.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// WriteError writes a structured JSON error response.
func WriteError(w http.ResponseWriter, status int, code, message string) {
	WriteJSON(w, status, ErrorEnvelope{
		Code: code,
		Error: ErrorBody{
			Code:    code,
			Message: message,
		},
	})
}

// DecodeJSON reads up to maxBytes from r.Body and decodes JSON into dst.
func DecodeJSON(r *http.Request, maxBytes int64, dst any) error {
	if r.Body == nil {
		return errors.New("request body is empty")
	}
	if maxBytes <= 0 {
		maxBytes = 1 << 20
	}
	limited := io.LimitReader(r.Body, maxBytes+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return err
	}
	if int64(len(data)) > maxBytes {
		return ErrBodyTooLarge
	}
	if len(data) == 0 {
		return errors.New("request body is empty")
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return err
	}
	return nil
}

// ErrBodyTooLarge signals that a request payload exceeded the allowed size.
var ErrBodyTooLarge = errors.New("request body too large")
