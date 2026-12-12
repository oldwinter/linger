package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	kitCapabilitiesSchema  = "localmodels.capabilities/v1"
	kitMigrateSchema       = "localmodels.kit-migrate/v1"
	defaultKitSmokeTimeout = 30 * time.Second
	defaultKitMigrateTime  = 30 * time.Second
	maxKitCapabilitiesOut  = 256 << 10
	maxKitMigrateOut       = 256 << 10
)

// KitSmokeOptions configures isolated pre-activation smoke checks for a staged kit.
type KitSmokeOptions struct {
	Environment map[string]string
	StepTimeout time.Duration
}

type kitCapabilitiesDoc struct {
	Schema        string          `json:"schema"`
	Subcommands   []string        `json:"subcommands"`
	Capabilities  json.RawMessage `json:"capabilities"`
	Compatibility struct {
		CLIContract string `json:"cliContract"`
	} `json:"compatibility"`
}

func kitCapabilitiesDeclares(doc kitCapabilitiesDoc, capability string) bool {
	normalized := strings.TrimSpace(capability)
	if normalized == "" {
		return false
	}
	if parsed, hasCaps := parseToolCapabilities(doc.Capabilities); hasCaps {
		if supported, known := parsed.lookup(normalized); known {
			return supported
		}
	}
	return slices.Contains(doc.Subcommands, normalized)
}

type kitMigrateEntry struct {
	Kind           string  `json:"kind,omitempty"`
	Name           string  `json:"name,omitempty"`
	Path           string  `json:"path,omitempty"`
	PreviousPython *string `json:"previous_python,omitempty"`
	TargetPython   string  `json:"target_python,omitempty"`
	Reason         string  `json:"reason,omitempty"`
	Code           string  `json:"code,omitempty"`
	Detail         string  `json:"detail,omitempty"`
	Error          string  `json:"error,omitempty"`
	Message        string  `json:"message,omitempty"`
	Summary        string  `json:"-"`
}

func (e *kitMigrateEntry) UnmarshalJSON(data []byte) error {
	*e = kitMigrateEntry{}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		e.Summary = strings.TrimSpace(s)
		return nil
	}
	if trimmed[0] != '{' {
		return &json.UnmarshalTypeError{
			Value: describeJSONTokenKind(trimmed),
			Type:  reflect.TypeOf(*e),
		}
	}

	type rawKitMigrateEntry struct {
		Kind           string  `json:"kind"`
		Name           string  `json:"name"`
		Path           string  `json:"path"`
		PreviousPython *string `json:"previous_python"`
		TargetPython   string  `json:"target_python"`
		Reason         string  `json:"reason"`
		Code           string  `json:"code"`
		Detail         string  `json:"detail"`
		Error          string  `json:"error"`
		Message        string  `json:"message"`
	}
	var raw rawKitMigrateEntry
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return err
	}
	e.Kind = strings.TrimSpace(raw.Kind)
	e.Name = strings.TrimSpace(raw.Name)
	e.Path = strings.TrimSpace(raw.Path)
	if raw.PreviousPython != nil {
		prev := strings.TrimSpace(*raw.PreviousPython)
		e.PreviousPython = &prev
	}
	e.TargetPython = strings.TrimSpace(raw.TargetPython)
	e.Reason = strings.TrimSpace(raw.Reason)
	e.Code = strings.TrimSpace(raw.Code)
	e.Detail = strings.TrimSpace(raw.Detail)
	e.Error = strings.TrimSpace(raw.Error)
	e.Message = strings.TrimSpace(raw.Message)
	e.Summary = e.formatStructuredSummary()
	if e.Summary != "" {
		return nil
	}

	var compact bytes.Buffer
	if err := json.Compact(&compact, trimmed); err == nil {
		e.Summary = compact.String()
	} else {
		e.Summary = string(trimmed)
	}
	return nil
}

func (e kitMigrateEntry) formatStructuredSummary() string {
	var target string
	switch {
	case e.Kind != "" && e.Name != "":
		target = e.Kind + ":" + e.Name
	case e.Name != "":
		target = e.Name
	case e.Kind != "":
		target = e.Kind
	case e.Path != "":
		target = e.Path
	}
	var detail string
	switch {
	case e.Error != "":
		detail = e.Error
	case e.Detail != "":
		detail = e.Detail
	case e.Reason != "":
		detail = e.Reason
	case e.Message != "":
		detail = e.Message
	case e.Code != "":
		detail = e.Code
	}
	switch {
	case target != "" && detail != "":
		return fmt.Sprintf("%s (%s)", target, detail)
	case target != "":
		return target
	default:
		return detail
	}
}

func (e kitMigrateEntry) String() string {
	if e.Summary != "" {
		return e.Summary
	}
	return e.formatStructuredSummary()
}

type kitMigrateFoundationReport struct {
	Root           string  `json:"root"`
	Running        bool    `json:"running"`
	UnitPath       *string `json:"unit_path"`
	UnitPython     *string `json:"unit_python"`
	WorkerPython   *string `json:"worker_python"`
	StalePythonRef bool    `json:"stale_python_ref"`
}

// kitMigrateResult matches the localmodels.kit-migrate/v1 JSON contract emitted
// by `python -m localmodels kit migrate --base-dir <dir> --json`, while also
// accepting legacy pre-schema string-entry arrays for mixed-version kits.
type kitMigrateResult struct {
	Schema         string                       `json:"schema,omitempty"`
	ToolVersion    string                       `json:"tool_version,omitempty"`
	Python         string                       `json:"python,omitempty"`
	PythonMinor    string                       `json:"python_minor,omitempty"`
	OK             *bool                        `json:"ok,omitempty"`
	Migrated       []kitMigrateEntry            `json:"migrated"`
	SkippedRunning []kitMigrateEntry            `json:"skipped_running"`
	Unchanged      []kitMigrateEntry            `json:"unchanged"`
	Foundations    []kitMigrateFoundationReport `json:"foundations"`
	Errors         []kitMigrateEntry            `json:"errors"`
}

func (r kitMigrateResult) isOK() bool {
	if r.OK != nil {
		return *r.OK
	}
	return r.Schema == "" && len(r.Errors) == 0
}

// RunKitSmokeTests spawns a staged localmodels kit against an isolated
// temporary state and base directory, verifying `capabilities --json` (schema
// localmodels.capabilities/v1 and a supported cliContract major), `library
// status --base-dir <tmp> --json` (through mapStatusWithSpecs, requiring
// parseable host metadata and rejecting a total row-mapping wipeout), and, when
// declared in capabilities, `speech status --json` and `tts status --json`,
// before live state or active.json is modified.
func RunKitSmokeTests(ctx context.Context, pythonPath, moduleDir string, opts KitSmokeOptions) error {
	if strings.TrimSpace(pythonPath) == "" || strings.TrimSpace(moduleDir) == "" {
		return errors.New("smoke test requires python and module directory")
	}
	stepTimeout := opts.StepTimeout
	if stepTimeout <= 0 {
		stepTimeout = defaultKitSmokeTimeout
	}

	tmpRoot, err := os.MkdirTemp("", "linger-kit-smoke-*")
	if err != nil {
		return fmt.Errorf("create smoke temp root: %w", err)
	}
	defer func() { _ = os.RemoveAll(tmpRoot) }()
	_ = os.Chmod(tmpRoot, 0o700) //nolint:gosec // G302: private temporary directory

	smokeStateDir := filepath.Join(tmpRoot, "runtime", "localmodels", "state")
	smokeBaseDir := filepath.Join(tmpRoot, "runtime", "localmodels", "models")
	smokeTempDir := filepath.Join(tmpRoot, "tmp")
	for _, dir := range []string{smokeStateDir, smokeBaseDir, smokeTempDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("prepare smoke directory: %w", err)
		}
	}

	stagedTool := Tool{
		Python:          pythonPath,
		ModuleDirectory: moduleDir,
		StateDirectory:  smokeStateDir,
		BaseDirectory:   smokeBaseDir,
	}

	// Step 1: Verify `capabilities --json` contract and CLI contract major.
	capCtx, capCancel := context.WithTimeout(ctx, stepTimeout)
	stdout, stderr, exitCode, runErr := stagedTool.runBuffered(
		capCtx,
		opts.Environment,
		smokeTempDir,
		"kit-smoke-cap",
		maxKitCapabilitiesOut,
		[]string{"-P", "-s", "-m", "localmodels", "capabilities", "--json"},
		nil,
	)
	capCancel()
	if runErr != nil {
		return fmt.Errorf("smoke capabilities execution failed: %w", runErr)
	}
	if exitCode != 0 {
		return fmt.Errorf("smoke capabilities exited with code %d: %s", exitCode, summarizeSmokeStderr(stderr))
	}
	var capDoc kitCapabilitiesDoc
	if err := json.Unmarshal(stdout, &capDoc); err != nil {
		return fmt.Errorf("smoke capabilities returned invalid JSON: %w", err)
	}
	if capDoc.Schema != kitCapabilitiesSchema {
		return fmt.Errorf("smoke capabilities unexpected schema %q", capDoc.Schema)
	}
	cliMajor, _, ok := parseMajorMinor(capDoc.Compatibility.CLIContract)
	if !ok || !isSupportedKitCLIContractMajor(cliMajor) {
		return fmt.Errorf("smoke capabilities unsupported cliContract %q", capDoc.Compatibility.CLIContract)
	}

	// Step 2: Verify `library status --base-dir <tmp> --json` against isolated dirs.
	statusCtx, statusCancel := context.WithTimeout(ctx, stepTimeout)
	stdout, stderr, exitCode, runErr = stagedTool.runBuffered(
		statusCtx,
		opts.Environment,
		smokeTempDir,
		"kit-smoke-status",
		maxStatusOutputBytes,
		stagedTool.arguments(Action{Name: ActionRefresh}),
		nil,
	)
	statusCancel()
	if runErr != nil {
		return fmt.Errorf("smoke library status execution failed: %w", runErr)
	}
	if exitCode != 0 {
		return fmt.Errorf("smoke library status exited with code %d: %s", exitCode, summarizeSmokeStderr(stderr))
	}
	if _, _, err := mapStatusWithSpecs(stdout, time.Now()); err != nil {
		return fmt.Errorf("smoke library status failed mapping: %w", err)
	}

	// Step 3: When declared in capabilities, verify `speech status` and `tts status`.
	if kitCapabilitiesDeclares(capDoc, "speech") {
		speechCtx, speechCancel := context.WithTimeout(ctx, stepTimeout)
		speechOut, speechErr, speechCode, runErr := stagedTool.runBuffered(
			speechCtx,
			opts.Environment,
			smokeTempDir,
			"kit-smoke-speech",
			maxSpeechResponseBytes,
			[]string{"-P", "-s", "-m", "localmodels", "speech", "status", "--base-dir", stagedTool.BaseDirectory, "--json"},
			nil,
		)
		speechCancel()
		if runErr != nil {
			return fmt.Errorf("smoke speech status execution failed: %w", runErr)
		}
		if speechCode != 0 {
			return fmt.Errorf("smoke speech status exited with code %d: %s", speechCode, summarizeSmokeStderr(speechErr))
		}
		if _, _, _, err := mapSpeechStatus(string(speechOut), time.Now()); err != nil {
			return fmt.Errorf("smoke speech status failed mapping: %w", err)
		}
	}
	if kitCapabilitiesDeclares(capDoc, "tts") {
		ttsCtx, ttsCancel := context.WithTimeout(ctx, stepTimeout)
		ttsOut, ttsErr, ttsCode, runErr := stagedTool.runBuffered(
			ttsCtx,
			opts.Environment,
			smokeTempDir,
			"kit-smoke-tts",
			maxSpeechResponseBytes,
			[]string{"-P", "-s", "-m", "localmodels", "tts", "status", "--base-dir", stagedTool.BaseDirectory, "--json"},
			nil,
		)
		ttsCancel()
		if runErr != nil {
			return fmt.Errorf("smoke tts status execution failed: %w", runErr)
		}
		if ttsCode != 0 {
			return fmt.Errorf("smoke tts status exited with code %d: %s", ttsCode, summarizeSmokeStderr(ttsErr))
		}
		if _, _, _, err := mapTtsStatus(string(ttsOut), time.Now()); err != nil {
			return fmt.Errorf("smoke tts status failed mapping: %w", err)
		}
	}
	return nil
}

func runKitMigrate(
	ctx context.Context,
	tool *Tool,
	environment map[string]string,
	tempDir string,
	timeout time.Duration,
) (kitMigrateResult, error) {
	if tool == nil || strings.TrimSpace(tool.Python) == "" || strings.TrimSpace(tool.BaseDirectory) == "" {
		return kitMigrateResult{}, nil
	}
	if timeout <= 0 {
		timeout = defaultKitMigrateTime
	}
	migrateCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	stdout, stderr, exitCode, err := tool.runBuffered(
		migrateCtx,
		environment,
		tempDir,
		"kit-migrate",
		maxKitMigrateOut,
		[]string{"-P", "-s", "-m", "localmodels", "kit", "migrate", "--base-dir", tool.BaseDirectory, "--json"},
		nil,
	)
	if err != nil {
		return kitMigrateResult{}, fmt.Errorf("kit migrate execution failed: %w", err)
	}
	trimmedOut := bytes.TrimSpace(stdout)
	if exitCode != 0 {
		if len(trimmedOut) > 0 {
			if res, parseErr := parseKitMigrateOutput(trimmedOut); parseErr == nil {
				if len(res.Errors) > 0 {
					return res, fmt.Errorf("kit migrate exited with code %d (%d error(s)): %s", exitCode, len(res.Errors), summarizeMigrateErrors(res.Errors))
				}
				return res, fmt.Errorf("kit migrate exited with code %d (ok=%t): %s", exitCode, res.isOK(), summarizeSmokeStderr(stderr))
			} else if len(bytes.TrimSpace(stderr)) == 0 {
				return kitMigrateResult{}, fmt.Errorf("kit migrate exited with code %d (no stderr; %w)", exitCode, parseErr)
			}
		}
		return kitMigrateResult{}, fmt.Errorf("kit migrate exited with code %d: %s", exitCode, summarizeSmokeStderr(stderr))
	}
	if len(trimmedOut) == 0 {
		return kitMigrateResult{}, errors.New("kit migrate returned empty output (expected localmodels.kit-migrate/v1 JSON object)")
	}
	res, parseErr := parseKitMigrateOutput(trimmedOut)
	if parseErr != nil {
		return kitMigrateResult{}, parseErr
	}
	if res.OK != nil && !*res.OK {
		if detail := summarizeKitMigrateEntries(res.Errors); detail != "" {
			return res, fmt.Errorf("kit migrate reported ok=false: %s", detail)
		}
		return res, errors.New("kit migrate reported ok=false")
	}
	return res, nil
}

func summarizeKitMigrateEntries(entries []kitMigrateEntry) string {
	parts := make([]string, 0, len(entries))
	for _, entry := range entries {
		if text := strings.TrimSpace(redact.Text(entry.String())); text != "" {
			parts = append(parts, text)
		}
	}
	joined := strings.Join(parts, "; ")
	if runes := []rune(joined); len(runes) > 240 {
		return string(runes[:240]) + "..."
	}
	return joined
}

func parseKitMigrateOutput(raw []byte) (kitMigrateResult, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return kitMigrateResult{}, errors.New("kit migrate invalid JSON: field \"<root>\": expected object (kitMigrateResult), got empty output")
	}
	if bytes.Equal(trimmed, []byte("null")) {
		return kitMigrateResult{}, errors.New("kit migrate invalid JSON: field \"<root>\": expected object (kitMigrateResult), got null")
	}

	var rawFields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &rawFields); err != nil {
		return kitMigrateResult{}, formatKitMigrateUnmarshalError(trimmed, err)
	}

	type kitMigrateEnvelope struct {
		Schema      string                       `json:"schema,omitempty"`
		ToolVersion string                       `json:"tool_version,omitempty"`
		Python      string                       `json:"python,omitempty"`
		PythonMinor string                       `json:"python_minor,omitempty"`
		OK          *bool                        `json:"ok,omitempty"`
		Foundations []kitMigrateFoundationReport `json:"foundations"`
	}
	var env kitMigrateEnvelope
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return kitMigrateResult{}, formatKitMigrateUnmarshalError(trimmed, err)
	}

	legacy := isLegacyKitMigratePayload(rawFields)
	if err := validateKitMigrateFieldPresence(rawFields, env.Schema, legacy); err != nil {
		return kitMigrateResult{}, err
	}

	res := kitMigrateResult{
		Schema:      env.Schema,
		ToolVersion: env.ToolVersion,
		Python:      env.Python,
		PythonMinor: env.PythonMinor,
		OK:          env.OK,
		Foundations: env.Foundations,
	}

	var err error
	if res.Migrated, err = decodeKitMigrateEntrySlice("migrated", rawFields["migrated"], legacy); err != nil {
		return kitMigrateResult{}, err
	}
	if res.SkippedRunning, err = decodeKitMigrateEntrySlice("skipped_running", rawFields["skipped_running"], legacy); err != nil {
		return kitMigrateResult{}, err
	}
	if res.Unchanged, err = decodeKitMigrateEntrySlice("unchanged", rawFields["unchanged"], legacy); err != nil {
		return kitMigrateResult{}, err
	}
	if res.Errors, err = decodeKitMigrateEntrySlice("errors", rawFields["errors"], legacy); err != nil {
		return kitMigrateResult{}, err
	}
	return res, nil
}

func isLegacyKitMigratePayload(rawFields map[string]json.RawMessage) bool {
	for _, v1Key := range []string{"schema", "ok", "tool_version", "python", "python_minor", "unchanged", "foundations"} {
		if _, present := rawFields[v1Key]; present {
			return false
		}
	}
	for _, legacyKey := range []string{"migrated", "skipped_running", "errors"} {
		if _, present := rawFields[legacyKey]; present {
			return true
		}
	}
	return false
}

func decodeKitMigrateEntrySlice(fieldName string, raw json.RawMessage, allowStrings bool) ([]kitMigrateEntry, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var rawItems []json.RawMessage
	if err := json.Unmarshal(raw, &rawItems); err != nil {
		var typeErr *json.UnmarshalTypeError
		if errors.As(err, &typeErr) {
			enriched := *typeErr
			enriched.Field = fieldName
			enriched.Type = reflect.TypeOf([]kitMigrateEntry(nil))
			return nil, formatKitMigrateUnmarshalError(raw, &enriched)
		}
		return nil, formatKitMigrateUnmarshalError(raw, err)
	}
	entries := make([]kitMigrateEntry, 0, len(rawItems))
	for i, item := range rawItems {
		trimmedItem := bytes.TrimSpace(item)
		if !allowStrings && len(trimmedItem) > 0 && trimmedItem[0] == '"' {
			return nil, fmt.Errorf(
				"kit migrate invalid JSON: field %q: expected object (kitMigrateEntry), got string",
				fmt.Sprintf("%s[%d]", fieldName, i),
			)
		}
		var entry kitMigrateEntry
		if err := json.Unmarshal(trimmedItem, &entry); err != nil {
			var typeErr *json.UnmarshalTypeError
			if errors.As(err, &typeErr) {
				enriched := *typeErr
				if enriched.Field != "" {
					enriched.Field = fmt.Sprintf("%s[%d].%s", fieldName, i, enriched.Field)
				} else {
					enriched.Field = fmt.Sprintf("%s[%d]", fieldName, i)
				}
				return nil, formatKitMigrateUnmarshalError(trimmedItem, &enriched)
			}
			return nil, formatKitMigrateUnmarshalError(trimmedItem, err)
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

func validateKitMigrateFieldPresence(rawFields map[string]json.RawMessage, schema string, legacy bool) error {
	if !legacy {
		schemaRaw, hasSchema := rawFields["schema"]
		if !hasSchema {
			return fmt.Errorf("kit migrate invalid field %q: expected %q, got missing", "schema", kitMigrateSchema)
		}
		if bytes.Equal(bytes.TrimSpace(schemaRaw), []byte("null")) {
			return fmt.Errorf("kit migrate invalid field %q: expected %q, got null", "schema", kitMigrateSchema)
		}
		if schema != kitMigrateSchema {
			return fmt.Errorf(
				"kit migrate invalid field %q: unexpected schema %q (expected %q, got %q)",
				"schema",
				schema,
				kitMigrateSchema,
				schema,
			)
		}

		okRaw, hasOK := rawFields["ok"]
		if !hasOK {
			return fmt.Errorf("kit migrate invalid field %q: expected boolean, got missing", "ok")
		}
		if bytes.Equal(bytes.TrimSpace(okRaw), []byte("null")) {
			return fmt.Errorf("kit migrate invalid field %q: expected boolean, got null", "ok")
		}
	}

	arrayFields := []struct {
		name     string
		expected string
	}{
		{name: "migrated", expected: "array of objects (kitMigrateEntry)"},
		{name: "skipped_running", expected: "array of objects (kitMigrateEntry)"},
		{name: "unchanged", expected: "array of objects (kitMigrateEntry)"},
		{name: "foundations", expected: "array of objects (kitMigrateFoundationReport)"},
		{name: "errors", expected: "array of objects (kitMigrateEntry)"},
	}
	for _, field := range arrayFields {
		val, present := rawFields[field.name]
		if present && bytes.Equal(bytes.TrimSpace(val), []byte("null")) {
			return fmt.Errorf("kit migrate invalid field %q: expected %s, got null", field.name, field.expected)
		}
	}
	return nil
}

func describeJSONTokenKind(trimmed []byte) string {
	if len(trimmed) == 0 {
		return "empty"
	}
	switch trimmed[0] {
	case '"':
		return "string"
	case '{':
		return "object"
	case '[':
		return "array"
	case 't', 'f':
		return "bool"
	case 'n':
		return "null"
	default:
		if trimmed[0] == '-' || (trimmed[0] >= '0' && trimmed[0] <= '9') {
			return "number"
		}
		return "unknown"
	}
}

func formatKitMigrateUnmarshalError(raw []byte, err error) error {
	var typeErr *json.UnmarshalTypeError
	if errors.As(err, &typeErr) {
		field := typeErr.Field
		if field == "" {
			field = "<root>"
		}
		expected := describeExpectedJSONType(typeErr.Type)
		actual := typeErr.Value
		if actual == "" {
			actual = "unknown"
		}
		return fmt.Errorf(
			"kit migrate invalid JSON: field %q: expected %s, got %s (offset %d)",
			field,
			expected,
			actual,
			typeErr.Offset,
		)
	}
	var syntaxErr *json.SyntaxError
	if errors.As(err, &syntaxErr) {
		return fmt.Errorf(
			"kit migrate invalid JSON syntax at offset %d: %s (output=%q)",
			syntaxErr.Offset,
			syntaxErr.Error(),
			summarizeKitOutputSnippet(raw, 180),
		)
	}
	return fmt.Errorf("kit migrate invalid JSON: %w (output=%q)", err, summarizeKitOutputSnippet(raw, 180))
}

func describeExpectedJSONType(t reflect.Type) string {
	if t == nil {
		return "unknown"
	}
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Struct:
		if name := t.Name(); name != "" {
			return fmt.Sprintf("object (%s)", name)
		}
		return "object"
	case reflect.Map:
		return "object"
	case reflect.Slice, reflect.Array:
		elem := t.Elem()
		for elem.Kind() == reflect.Pointer {
			elem = elem.Elem()
		}
		if elem.Kind() == reflect.Struct && elem.Name() != "" {
			return fmt.Sprintf("array of objects (%s)", elem.Name())
		}
		return fmt.Sprintf("array of %s", describeExpectedJSONType(elem))
	case reflect.String:
		return "string"
	case reflect.Bool:
		return "boolean"
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
		reflect.Float32, reflect.Float64:
		return "number"
	default:
		return t.String()
	}
}

func summarizeMigrateErrors(errs []kitMigrateEntry) string {
	if len(errs) == 0 {
		return "no error details"
	}
	parts := make([]string, 0, min(len(errs), 3))
	for i, item := range errs {
		if i >= 3 {
			parts = append(parts, fmt.Sprintf("+%d more", len(errs)-3))
			break
		}
		code := strings.TrimSpace(item.Code)
		target := strings.TrimSpace(strings.Trim(item.Kind+"/"+item.Name, "/"))
		rawDetail := item.Detail
		if strings.TrimSpace(rawDetail) == "" {
			rawDetail = item.Error
		}
		if strings.TrimSpace(rawDetail) == "" {
			rawDetail = item.Message
		}
		if strings.TrimSpace(rawDetail) == "" && code == "" && target == "" {
			rawDetail = item.String()
		}
		if code == "" {
			code = "UNKNOWN"
		}
		detail := strings.TrimSpace(redact.Text(rawDetail))
		if len(detail) > 120 {
			detail = detail[:120] + "..."
		}
		switch {
		case target != "" && detail != "":
			parts = append(parts, fmt.Sprintf("[%s] %s: %s", code, target, detail))
		case target != "":
			parts = append(parts, fmt.Sprintf("[%s] %s", code, target))
		case detail != "":
			parts = append(parts, fmt.Sprintf("[%s] %s", code, detail))
		default:
			parts = append(parts, fmt.Sprintf("[%s]", code))
		}
	}
	return strings.Join(parts, "; ")
}

func summarizeKitOutputSnippet(raw []byte, maxLen int) string {
	text := strings.TrimSpace(redact.Text(string(raw)))
	if text == "" {
		return ""
	}
	text = strings.Join(strings.Fields(text), " ")
	if maxLen > 0 && len(text) > maxLen {
		return text[:maxLen] + "..."
	}
	return text
}

func summarizeSmokeStderr(stderr []byte) string {
	text := strings.TrimSpace(redact.Text(string(stderr)))
	if text == "" {
		return "no stderr output"
	}
	if len(text) > 240 {
		return text[:240] + "..."
	}
	return text
}
