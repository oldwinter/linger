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
	Schema        string `json:"schema"`
	Compatibility struct {
		CLIContract string `json:"cliContract"`
	} `json:"compatibility"`
}

type kitMigrateEntry struct {
	Kind           string  `json:"kind"`
	Name           string  `json:"name"`
	Path           string  `json:"path"`
	PreviousPython *string `json:"previous_python"`
	TargetPython   string  `json:"target_python"`
}

type kitMigrateSkippedEntry struct {
	Kind   string `json:"kind"`
	Name   string `json:"name"`
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type kitMigrateUnchangedEntry struct {
	Kind   string `json:"kind"`
	Name   string `json:"name"`
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type kitMigrateFoundationReport struct {
	Root           string  `json:"root"`
	Running        bool    `json:"running"`
	UnitPath       *string `json:"unit_path"`
	UnitPython     *string `json:"unit_python"`
	WorkerPython   *string `json:"worker_python"`
	StalePythonRef bool    `json:"stale_python_ref"`
}

type kitMigrateErrorEntry struct {
	Kind   string `json:"kind"`
	Name   string `json:"name"`
	Path   string `json:"path"`
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

// kitMigrateResult matches the localmodels.kit-migrate/v1 JSON contract emitted
// by `python -m localmodels kit migrate --base-dir <dir> --json`.
type kitMigrateResult struct {
	Schema         string                       `json:"schema"`
	ToolVersion    string                       `json:"tool_version"`
	Python         string                       `json:"python"`
	PythonMinor    string                       `json:"python_minor"`
	OK             *bool                        `json:"ok"`
	Migrated       []kitMigrateEntry            `json:"migrated"`
	SkippedRunning []kitMigrateSkippedEntry     `json:"skipped_running"`
	Unchanged      []kitMigrateUnchangedEntry   `json:"unchanged"`
	Foundations    []kitMigrateFoundationReport `json:"foundations"`
	Errors         []kitMigrateErrorEntry       `json:"errors"`
}

func (r kitMigrateResult) isOK() bool {
	return r.OK != nil && *r.OK
}

// RunKitSmokeTests spawns a staged localmodels kit against an isolated
// temporary state and base directory, verifying both `capabilities --json`
// (schema localmodels.capabilities/v1 and cliContract major 3) and
// `library status --base-dir <tmp> --json` (schema localmodels.library-status/v1)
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
	if !ok || cliMajor != SupportedKitCLIContractMajor {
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
	var statusDoc struct {
		Schema string `json:"schema"`
	}
	if err := json.Unmarshal(stdout, &statusDoc); err != nil {
		return fmt.Errorf("smoke library status returned invalid JSON: %w", err)
	}
	if statusDoc.Schema != statusSchema {
		return fmt.Errorf("smoke library status unexpected schema %q", statusDoc.Schema)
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
	return res, nil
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

	var res kitMigrateResult
	if err := json.Unmarshal(trimmed, &res); err != nil {
		return kitMigrateResult{}, formatKitMigrateUnmarshalError(trimmed, err)
	}

	if err := validateKitMigrateFieldPresence(rawFields, &res); err != nil {
		return kitMigrateResult{}, err
	}
	return res, nil
}

func validateKitMigrateFieldPresence(rawFields map[string]json.RawMessage, res *kitMigrateResult) error {
	schemaRaw, hasSchema := rawFields["schema"]
	if !hasSchema {
		return fmt.Errorf("kit migrate invalid field %q: expected %q, got missing", "schema", kitMigrateSchema)
	}
	if bytes.Equal(bytes.TrimSpace(schemaRaw), []byte("null")) {
		return fmt.Errorf("kit migrate invalid field %q: expected %q, got null", "schema", kitMigrateSchema)
	}
	if res.Schema != kitMigrateSchema {
		return fmt.Errorf("kit migrate invalid field %q: expected %q, got %q", "schema", kitMigrateSchema, res.Schema)
	}

	okRaw, hasOK := rawFields["ok"]
	if !hasOK {
		return fmt.Errorf("kit migrate invalid field %q: expected boolean, got missing", "ok")
	}
	if bytes.Equal(bytes.TrimSpace(okRaw), []byte("null")) {
		return fmt.Errorf("kit migrate invalid field %q: expected boolean, got null", "ok")
	}

	arrayFields := []struct {
		name     string
		expected string
	}{
		{name: "migrated", expected: "array of objects (kitMigrateEntry)"},
		{name: "skipped_running", expected: "array of objects (kitMigrateSkippedEntry)"},
		{name: "unchanged", expected: "array of objects (kitMigrateUnchangedEntry)"},
		{name: "foundations", expected: "array of objects (kitMigrateFoundationReport)"},
		{name: "errors", expected: "array of objects (kitMigrateErrorEntry)"},
	}
	for _, field := range arrayFields {
		val, present := rawFields[field.name]
		if present && bytes.Equal(bytes.TrimSpace(val), []byte("null")) {
			return fmt.Errorf("kit migrate invalid field %q: expected %s, got null", field.name, field.expected)
		}
	}
	return nil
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

func summarizeMigrateErrors(errs []kitMigrateErrorEntry) string {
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
		if code == "" {
			code = "UNKNOWN"
		}
		target := strings.TrimSpace(strings.Trim(item.Kind+"/"+item.Name, "/"))
		detail := strings.TrimSpace(redact.Text(item.Detail))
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
