package localmodels

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	defaultEngineLogTailLines = 250
	minEngineLogTailLines     = 20
	maxEngineLogTailLines     = 1000
	maxEngineLogTailBytes     = 128 * 1024
	maxEngineLogLineBytes     = 8 * 1024
)

// EngineLogSourceInfo describes one allowlisted local inference engine log source.
type EngineLogSourceInfo struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Available bool   `json:"available"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
}

// EngineLogsResponse is returned by GET /v1/local-models/logs on control.sock.
type EngineLogsResponse struct {
	Available bool                  `json:"available"`
	Source    string                `json:"source"`
	Sources   []EngineLogSourceInfo `json:"sources"`
	Lines     []string              `json:"lines"`
	Truncated bool                  `json:"truncated"`
	Redacted  bool                  `json:"redacted"`
	UpdatedAt string                `json:"updated_at"`
}

// ResetDefaultsResponse is returned by POST /v1/local-models/reset-defaults.
type ResetDefaultsResponse struct {
	RestoredKeys    []string `json:"restored_keys"`
	RestartedOMLX   bool     `json:"restarted_omlx"`
	ReloadedModelID string   `json:"reloaded_model_id,omitempty"`
	Noop            bool     `json:"noop"`
	Summary         string   `json:"summary"`
}

// EngineLogsOptions configures the owner-only control.sock handler for
// read-only sanitized local-model engine logs and default parameter resets.
type EngineLogsOptions struct {
	LocalModelsStateDir string
	DaemonStateDir      string
	OMLXBasePath        string
	ExtraDaemonLogPaths []string
	OnResetDefaults     func(ctx context.Context, modelID string) (ResetDefaultsResponse, error)
	Now                 func() time.Time
}

type allowlistedLogSource struct {
	id    string
	label string
}

var allowlistedEngineLogSources = []allowlistedLogSource{
	{id: "omlx", label: "oMLX"},
	{id: "llama-server", label: "llama-server"},
	{id: "polystrata", label: "PolyStrata"},
	{id: "local-daemon", label: "Local Daemon"},
}

const (
	logHomeRoot  = `(?:\\?/(?:Users|home)\\?/|[a-zA-Z]:[\\/]+(?i:users)[\\/]+)`
	logHomeAtom  = `[^\s\\/"':;,=<>()[\]{}]+`
	logHomeWord  = `(?:` + logHomeAtom + `(?:'` + logHomeAtom + `)*|\([^()\\/"\r\n]+\))`
	logHomeName  = logHomeWord + `(?:,?\\* +` + logHomeWord + `)*`
	logLocalPart = `[\pL\pM\pN._%+!#$&~-]+(?:'[\pL\pM\pN._%+!#$&~-]+)*`
	logMailbox   = logLocalPart + `(?:@|\\+u0040)`
)

var (
	logURLUserinfoPattern = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://)[^\s/@"'<>]+:[^\s/@"'<>]*@`)
	logURLQueryPattern    = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://[^\s?#"'\)\]}]+)\?(?:\[REDACTED\]|[^\s"'<>)\]}])*`)
	logAuthBearerPattern  = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}`)
	logJWTPattern         = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`)
	logKVSecretPattern    = regexp.MustCompile(`(?i)\b((?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|cookie|set-cookie))\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\[REDACTED\][^\s,;\}\]]*|[^\s,;\}\]]+)`)

	// Spaces in a bare home value can run to end of line. In prose, require
	// a separator or closing quote so "open /home/demo EIO" keeps the error.
	logHomeValuePattern = regexp.MustCompile(`(^|=)` + logHomeRoot + logHomeName + `$`)
	logHomePattern      = regexp.MustCompile(`(^|[\s"'=:(\[{,;<>]|file:///?)` + logHomeRoot +
		`(?:` + logHomeName + `([\\/]+|["'])|` + logHomeWord + `)`)
	// Explicit email fields can contain local domains or a partially written
	// address. Require a dotted domain in prose to spare package versions.
	logAccountEmailPattern   = regexp.MustCompile(`(?i)(\b(?:account[_-]?)?email\b(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)` + logMailbox + `[\pL\pM\pN.-]*`)
	logEmailPattern          = regexp.MustCompile(logMailbox + `(?:[\pL\pM\pN-]+\.)+[\pL]{2,}`)
	logPartialAccountPattern = regexp.MustCompile(`(?i)(\baccount[_-]?email\b(?:\\*["'])?\s*[:=]\s*\\*["'])` + logLocalPart + `$`)
)

// RedactEngineLogLine scrubs credentials, personal email addresses and home
// directory prefixes before exposing any log line.
func RedactEngineLogLine(line string) string {
	if line == "" {
		return ""
	}
	scrubbed := redact.Text(line)
	scrubbed = logURLUserinfoPattern.ReplaceAllString(scrubbed, "${1}[REDACTED]@")
	scrubbed = logURLQueryPattern.ReplaceAllString(scrubbed, "${1}?[REDACTED]")
	scrubbed = logAuthBearerPattern.ReplaceAllString(scrubbed, "${1} [REDACTED]")
	scrubbed = logJWTPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	scrubbed = logKVSecretPattern.ReplaceAllString(scrubbed, "${1}${2}[REDACTED]")
	scrubbed = strings.TrimRight(scrubbed, "\r\n")
	if strings.ContainsAny(scrubbed, `/\`) {
		scrubbed = logHomeValuePattern.ReplaceAllString(scrubbed, "${1}~")
		scrubbed = logHomePattern.ReplaceAllString(scrubbed, "${1}~${2}")
	}
	if strings.ContainsAny(scrubbed, `"'`) {
		scrubbed = logPartialAccountPattern.ReplaceAllString(scrubbed, "${1}[REDACTED]")
	}
	if strings.Contains(scrubbed, "@") || strings.Contains(scrubbed, `\u0040`) {
		scrubbed = logAccountEmailPattern.ReplaceAllString(scrubbed, "${1}[REDACTED]")
		scrubbed = logEmailPattern.ReplaceAllString(scrubbed, "[REDACTED]")
	}
	return scrubbed
}

// NewLocalModelsControlHTTPHandler mounts read-only engine log tailing
// (GET /v1/local-models/logs) and default parameter reset
// (POST /v1/local-models/reset-defaults) on the owner-only control socket.
func NewLocalModelsControlHTTPHandler(opts EngineLogsOptions) http.Handler {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/local-models/logs":
			if r.Method != http.MethodGet {
				writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only GET is allowed for engine logs.")
				return
			}
			handleGetEngineLogs(w, r, opts, nowFn)
		case "/v1/local-models/reset-defaults":
			if r.Method != http.MethodPost {
				writeLocalModelsControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Only POST is allowed for reset-defaults.")
				return
			}
			handleResetDefaults(w, r, opts)
		default:
			writeLocalModelsControlError(w, http.StatusNotFound, "not_found", "Unknown local-models control endpoint.")
		}
	})
}

func isAllowlistedLogSourceID(id string) bool {
	for _, s := range allowlistedEngineLogSources {
		if s.id == id {
			return true
		}
	}
	return false
}

func resolveAllowlistedLogCandidates(opts EngineLogsOptions, sourceID string) []string {
	var candidates []string
	addIfRooted := func(root string, rels ...string) {
		trimmed := strings.TrimSpace(root)
		if trimmed == "" || !filepath.IsAbs(trimmed) {
			return
		}
		cleanRoot := filepath.Clean(trimmed)
		for _, rel := range rels {
			candidates = append(candidates, filepath.Join(cleanRoot, rel))
		}
	}
	switch sourceID {
	case "omlx":
		addIfRooted(opts.LocalModelsStateDir,
			filepath.Join("logs", "omlx.log"),
			filepath.Join("local-models", "omlx.log"),
			"omlx.log",
		)
		addIfRooted(opts.OMLXBasePath,
			filepath.Join("logs", "omlx.log"),
			"omlx.log",
		)
		addIfRooted(opts.DaemonStateDir,
			filepath.Join("logs", "omlx.log"),
			filepath.Join("local-models", "omlx.log"),
		)
	case "llama-server":
		addIfRooted(opts.LocalModelsStateDir,
			filepath.Join("logs", "llama-server.log"),
			filepath.Join("library", "logs", "llama-server.log"),
			"llama-server.log",
		)
		addIfRooted(opts.DaemonStateDir,
			filepath.Join("logs", "llama-server.log"),
		)
	case "polystrata":
		addIfRooted(opts.LocalModelsStateDir,
			filepath.Join("logs", "polystrata.log"),
			filepath.Join("library", "logs", "polystrata.log"),
			"polystrata.log",
		)
		addIfRooted(opts.DaemonStateDir,
			filepath.Join("logs", "polystrata.log"),
		)
	case "local-daemon":
		addIfRooted(opts.DaemonStateDir,
			filepath.Join("logs", "computer-daemon.log"),
			"computer-daemon.log",
		)
		for _, extra := range opts.ExtraDaemonLogPaths {
			trimmed := strings.TrimSpace(extra)
			if trimmed != "" && filepath.IsAbs(trimmed) {
				candidates = append(candidates, filepath.Clean(trimmed))
			}
		}
	}
	return candidates
}

// findRegularAllowlistedLogFile returns the first existing, non-symlink regular
// file among allowlisted candidates along with its size.
func findRegularAllowlistedLogFile(candidates []string) (string, int64, bool) {
	for _, p := range candidates {
		info, err := os.Lstat(p)
		if err != nil {
			continue
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			continue
		}
		return p, info.Size(), true
	}
	return "", 0, false
}

// readBoundedSanitizedTail reads at most maxEngineLogTailBytes from the end of
// path using boundedLineTailer, redacts every line, and returns the trailing
// maxLines lines.
func readBoundedSanitizedTail(path string, maxLines int) ([]string, bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, false, err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 {
		return []string{}, false, nil
	}

	truncated := false
	start := int64(0)
	if info.Size() > maxEngineLogTailBytes {
		start = info.Size() - maxEngineLogTailBytes
		truncated = true
		if _, err := f.Seek(start, io.SeekStart); err != nil {
			return nil, false, err
		}
	}

	tailer := newBoundedLineTailer(io.LimitReader(f, maxEngineLogTailBytes), maxEngineLogLineBytes)
	ring := make([]string, 0, min(maxLines, 256))
	skipFirstPartial := start > 0
	appendLine := func(raw []byte) bool {
		if skipFirstPartial {
			skipFirstPartial = false
			return true
		}
		clean := RedactEngineLogLine(string(raw))
		if strings.TrimSpace(clean) == "" {
			return true
		}
		if len(ring) >= maxLines {
			truncated = true
			copy(ring, ring[1:])
			ring[len(ring)-1] = clean
		} else {
			ring = append(ring, clean)
		}
		return true
	}
	tailer.Drain(appendLine)
	tailer.Flush(appendLine)
	return ring, truncated, nil
}

func handleGetEngineLogs(w http.ResponseWriter, r *http.Request, opts EngineLogsOptions, nowFn func() time.Time) {
	q := r.URL.Query()
	requestedSource := strings.TrimSpace(q.Get("source"))
	if requestedSource != "" && !isAllowlistedLogSourceID(requestedSource) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_source", "Requested log source is not in the allowlist.")
		return
	}
	limit := defaultEngineLogTailLines
	if rawLines := strings.TrimSpace(q.Get("lines")); rawLines != "" {
		parsed, err := strconv.Atoi(rawLines)
		if err != nil || parsed <= 0 {
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_lines", "Query parameter 'lines' must be a positive integer.")
			return
		}
		limit = max(minEngineLogTailLines, min(maxEngineLogTailLines, parsed))
	}

	sources := make([]EngineLogSourceInfo, 0, len(allowlistedEngineLogSources))
	resolvedPaths := make(map[string]string, len(allowlistedEngineLogSources))
	firstAvailable := ""
	for _, src := range allowlistedEngineLogSources {
		path, size, ok := findRegularAllowlistedLogFile(resolveAllowlistedLogCandidates(opts, src.id))
		sources = append(sources, EngineLogSourceInfo{
			ID:        src.id,
			Label:     src.label,
			Available: ok,
			SizeBytes: size,
		})
		if ok {
			resolvedPaths[src.id] = path
			if firstAvailable == "" {
				firstAvailable = src.id
			}
		}
	}

	activeSource := requestedSource
	if activeSource == "" {
		if firstAvailable != "" {
			activeSource = firstAvailable
		} else {
			activeSource = allowlistedEngineLogSources[0].id
		}
	}

	var (
		lines     = []string{}
		truncated = false
		available = false
	)
	if path, ok := resolvedPaths[activeSource]; ok {
		readLines, wasTruncated, err := readBoundedSanitizedTail(path, limit)
		if err == nil {
			lines = readLines
			truncated = wasTruncated
			available = true
		}
	}

	writeLocalModelsControlOK(w, EngineLogsResponse{
		Available: available,
		Source:    activeSource,
		Sources:   sources,
		Lines:     lines,
		Truncated: truncated,
		Redacted:  true,
		UpdatedAt: nowFn().UTC().Format(time.RFC3339Nano),
	})
}

func handleResetDefaults(w http.ResponseWriter, r *http.Request, opts EngineLogsOptions) {
	if opts.OnResetDefaults == nil {
		writeLocalModelsControlError(w, http.StatusNotImplemented, "unsupported", "Reset defaults handler is not configured.")
		return
	}
	var req struct {
		ModelID string `json:"model_id"`
	}
	if r.Body != nil {
		raw, err := io.ReadAll(io.LimitReader(r.Body, 4096+1))
		if err != nil {
			writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_request", "Could not read request body.")
			return
		}
		if len(raw) > 4096 {
			writeLocalModelsControlError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Reset request body is too large.")
			return
		}
		trimmed := strings.TrimSpace(string(raw))
		if trimmed != "" {
			if err := json.Unmarshal([]byte(trimmed), &req); err != nil {
				writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_json", "Reset request body must be a valid JSON object.")
				return
			}
		}
	}
	modelID := strings.TrimSpace(req.ModelID)
	if modelID != "" && !ValidModelID(modelID) {
		writeLocalModelsControlError(w, http.StatusBadRequest, "invalid_model_id", "Invalid local model identifier.")
		return
	}
	res, err := opts.OnResetDefaults(r.Context(), modelID)
	if err != nil {
		writeLocalModelsControlError(w, http.StatusInternalServerError, "reset_defaults_failed", redact.Text(err.Error()))
		return
	}
	if res.RestoredKeys == nil {
		res.RestoredKeys = []string{}
	}
	writeLocalModelsControlOK(w, res)
}

func writeLocalModelsControlOK(w http.ResponseWriter, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
}

func writeLocalModelsControlError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok": false,
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}
