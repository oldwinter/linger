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
	logHomeRoot = `(?:file://(?:localhost)?/?)?(?:\\*/(?:(?:System/Volumes/Data/|mnt/[a-z]/)?(?i:users)|(?:(?:var|export)/)?home)\\*/|(?:\\+[?.]\\+)?[a-zA-Z](?::|%3[aA])[\\/]+(?i:users)[\\/]+)`
	logHomeAtom = `[^\s\\/"':;,=<>()[\]{}\x60]+`
	logHomeWord = logHomeAtom + `(?:'` + logHomeAtom + `)*`
	// A name may include escaped spaces or more words before an explicit
	// delimiter. Do not cross arbitrary prose to a later slash (e.g. tok/s).
	logEscapedName   = logHomeWord + `(?:(?:\\*,)?\\+ +` + logHomeWord + `){0,3}`
	logNamePart      = `(?:` + logHomeWord + `|\([a-zA-Z0-9_.-]+\))`
	logDelimitedName = logHomeWord + `(?:,? +` + logNamePart + `){1,3}`
	logNameEnd       = `(?: +(?:[\p{Lu}\p{Lo}][\pL\pM.'-]*|[0-9]{2,}|\([a-zA-Z0-9_.-]+\)))?`
	logSlashName     = logHomeWord + `,? +[\pL][\pL\pM.'-]*` + logNameEnd
	logEmailKey      = `(?i)(\b[a-z0-9_-]{0,64}email(?:[_-]?address)?\b(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?)`
	logEmailAtom     = `(?:[\pL\pM\pN._%+!#$&~-]|\\+u0026)+`
	logLocalPart     = logEmailAtom + `(?:'` + logEmailAtom + `)*`
	logAt            = `(?:@|%40|\\+(?:u0040|U00000040))`
	logDomain        = `(?:[\pL\pM\pN-]+\.)+(?:xn--[a-zA-Z0-9-]+|[\pL]{2,})|\[[0-9a-fA-F:.]+\]`
)

var (
	logURLUserinfoPattern = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://)[^\s/@"'<>]+:[^\s/@"'<>]*@`)
	logURLQueryPattern    = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://[^\s?#"'\)\]}]+)\?(?:\[REDACTED\]|[^\s"'<>)\]}])*`)
	logAuthBearerPattern  = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}`)
	logJWTPattern         = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`)
	logKVSecretPattern    = regexp.MustCompile(`(?i)\b((?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|cookie|set-cookie))\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\[REDACTED\][^\s,;\}\]]*|[^\s,;\}\]]+)`)

	// Only match the closing quote of a complete path value. A quote at the
	// end of a message is not evidence that its final words are a home name.
	logQuotedHomePattern = regexp.MustCompile(`(?i)((?:^|[\s(]|\b(?:path|home|cwd|dir|profile|userprofile|homedir)["']?\s*[:=]\s*)["'\x60])` + logHomeRoot + logDelimitedName + `(["'\x60])`)
	logQuotedPath        = regexp.MustCompile(`(["'\x60])` + logHomeRoot + logDelimitedName + `([\\/])`)
	// Process assignments first so the '=' ending a field boundary is
	// available as the start of the next path in the general pass.
	logAssignedHome = regexp.MustCompile(`(^|=)` + logHomeRoot +
		`(?:` + logHomeWord + ` +(?:\p{Lu}\. +)?\p{Lu}\p{Ll}[\pL\pM.'-]*(?: +[0-9]{2,})?$|` + logDelimitedName + `( +[a-zA-Z_][\w.-]*=))`)
	logHomePattern = regexp.MustCompile(`(^|[\s"'=:(\[{,;<>\x60])` + logHomeRoot +
		`(?:` + logDelimitedName + `([\\;)\]>]| +[a-zA-Z_][\w.-]*=)|` + logSlashName + `([/:])|` + logEscapedName + `)`)
	logHTTPRequest  = regexp.MustCompile(`\b[A-Z]+ /(?:home|(?i:users))/\S+ HTTP/[0-9.]+`)
	logEmailField   = regexp.MustCompile(logEmailKey + logLocalPart + logAt + `(?:\[[0-9a-f:.]+\]|[\pL\pM\pN.-]*)`)
	logPartialEmail = regexp.MustCompile(logEmailKey + logLocalPart + `(?:\\+(?:u[0-9a-f]{0,7})?)?$`)
	// Consume JSON escapes as whole tokens, not as part of the next address.
	logEmailPattern   = regexp.MustCompile(`\\+(?:u[0-9a-fA-F]{4}|[bfnrt])|` + logLocalPart + logAt + `(?:` + logDomain + `)`)
	logVersionPattern = regexp.MustCompile(`@[vV]?[0-9]+(?:\.[0-9]+)+(?:-[\w-]+)?\.(?:[a-zA-Z]+|tar\.gz)$`)
)

// Prefer the known home component over guessing where a spaced or
// nonstandard account name ends. No filesystem lookup is required.
var logHostHome = func() *regexp.Regexp {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) || filepath.Dir(home) == filepath.Clean(home) {
		return nil
	}
	home = filepath.Clean(home)
	forms := []string{home, filepath.ToSlash(home), strings.ReplaceAll(home, `\`, `\\`)}
	for i, form := range forms {
		forms[i] = regexp.QuoteMeta(form)
	}
	return regexp.MustCompile(`(?:` + strings.Join(forms, "|") + `)($|[\s\\/"':;,)\]}])`)
}()

func redactLogPaths(line string) string {
	if logHostHome != nil {
		line = logHostHome.ReplaceAllString(line, "~$1")
	}
	line = logQuotedHomePattern.ReplaceAllString(line, "${1}~${2}")
	line = logQuotedPath.ReplaceAllString(line, "${1}~${2}")
	line = logAssignedHome.ReplaceAllString(line, "${1}~${2}")
	return logHomePattern.ReplaceAllString(line, "${1}~${2}${3}")
}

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
		if request := logHTTPRequest.FindStringIndex(scrubbed); request != nil {
			scrubbed = redactLogPaths(scrubbed[:request[0]]) + scrubbed[request[0]:request[1]] + redactLogPaths(scrubbed[request[1]:])
		} else {
			scrubbed = redactLogPaths(scrubbed)
		}
	}
	if strings.Contains(strings.ToLower(scrubbed), "email") {
		scrubbed = logEmailField.ReplaceAllString(scrubbed, "${1}[REDACTED]")
		scrubbed = logPartialEmail.ReplaceAllString(scrubbed, "${1}[REDACTED]")
	}
	if strings.Contains(scrubbed, "@") || strings.Contains(scrubbed, "%40") || strings.Contains(scrubbed, "0040") {
		scrubbed = logEmailPattern.ReplaceAllStringFunc(scrubbed, func(token string) string {
			if strings.HasPrefix(token, "\\") || logVersionPattern.MatchString(token) {
				return token
			}
			return "[REDACTED]"
		})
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
