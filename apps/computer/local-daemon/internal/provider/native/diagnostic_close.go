package native

import "log/slog"

// diagnosticCloser seals a logger so a later record cannot create its file.
type diagnosticCloser interface {
	CloseDiagnostic()
}

// closeDiagnosticLogger seals logger when its handler can create a file.
// A confirmed stop calls it after its last record so teardown cannot race
// removal of the Runtime home.
func closeDiagnosticLogger(logger *slog.Logger) {
	if logger == nil {
		return
	}
	// WithAttrs returns another pointer to the same handler, so sealing the
	// handler the logger holds seals every record that logger writes.
	if closer, ok := logger.Handler().(diagnosticCloser); ok {
		closer.CloseDiagnostic()
	}
}
