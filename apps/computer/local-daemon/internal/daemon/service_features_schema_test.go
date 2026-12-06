package daemon

import (
	"encoding/json"
	"errors"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
)

const runnerGatewayEnvelopeSchemaPath = "../../../../../contracts/runner-gateway/envelope.schema.json"

type serviceFeatureConst struct {
	name  string
	value string
	file  string
	line  int
}

// loadSchemaServiceFeatures parses $defs.RunnerWelcome.properties.service_features
// and returns the enum strings of the referenced $defs entry ($defs.ServiceFeature).
func loadSchemaServiceFeatures(schemaJSON []byte) (string, map[string]bool, error) {
	var doc struct {
		Defs map[string]json.RawMessage `json:"$defs"`
	}
	if err := json.Unmarshal(schemaJSON, &doc); err != nil {
		return "", nil, fmt.Errorf("parse envelope schema: %w", err)
	}
	rawWelcome, ok := doc.Defs["RunnerWelcome"]
	if !ok {
		return "", nil, errors.New("envelope schema missing $defs.RunnerWelcome")
	}
	var welcome struct {
		Properties struct {
			ServiceFeatures struct {
				Items struct {
					Ref string `json:"$ref"`
				} `json:"items"`
			} `json:"service_features"`
		} `json:"properties"`
	}
	if err := json.Unmarshal(rawWelcome, &welcome); err != nil {
		return "", nil, fmt.Errorf("parse $defs.RunnerWelcome: %w", err)
	}
	defName, ok := strings.CutPrefix(welcome.Properties.ServiceFeatures.Items.Ref, "#/$defs/")
	if !ok || defName == "" {
		return "", nil, fmt.Errorf("unexpected service_features items $ref %q", welcome.Properties.ServiceFeatures.Items.Ref)
	}
	rawFeatureDef, ok := doc.Defs[defName]
	if !ok {
		return "", nil, fmt.Errorf("envelope schema missing $defs.%s", defName)
	}
	var featureDef struct {
		Enum []string `json:"enum"`
	}
	if err := json.Unmarshal(rawFeatureDef, &featureDef); err != nil {
		return "", nil, fmt.Errorf("parse $defs.%s: %w", defName, err)
	}
	if len(featureDef.Enum) == 0 {
		return "", nil, fmt.Errorf("$defs.%s.enum is empty", defName)
	}
	allowed := make(map[string]bool, len(featureDef.Enum))
	for _, value := range featureDef.Enum {
		allowed[value] = true
	}
	return defName, allowed, nil
}

// extractServiceFeatureConstants collects every serviceFeature* const string
// literal declared in non-test Go files directly inside root.
func extractServiceFeatureConstants(root fs.FS) ([]serviceFeatureConst, error) {
	entries, err := fs.ReadDir(root, ".")
	if err != nil {
		return nil, err
	}
	var found []serviceFeatureConst
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || path.Ext(name) != ".go" || strings.HasSuffix(name, "_test.go") {
			continue
		}
		data, err := fs.ReadFile(root, name)
		if err != nil {
			return nil, err
		}
		fset := token.NewFileSet()
		file, err := parser.ParseFile(fset, name, data, 0)
		if err != nil {
			return nil, fmt.Errorf("parse %s: %w", name, err)
		}
		var parseErr error
		ast.Inspect(file, func(n ast.Node) bool {
			if parseErr != nil {
				return false
			}
			gen, ok := n.(*ast.GenDecl)
			if !ok || gen.Tok != token.CONST {
				return true
			}
			for _, spec := range gen.Specs {
				valueSpec, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for i, ident := range valueSpec.Names {
					if !strings.HasPrefix(ident.Name, "serviceFeature") {
						continue
					}
					line := fset.Position(ident.Pos()).Line
					if i >= len(valueSpec.Values) {
						parseErr = fmt.Errorf("%s:%d: %s must have an explicit string literal value", name, line, ident.Name)
						return false
					}
					lit, ok := valueSpec.Values[i].(*ast.BasicLit)
					if !ok || lit.Kind != token.STRING {
						parseErr = fmt.Errorf("%s:%d: %s must be a string literal", name, line, ident.Name)
						return false
					}
					val, unquoteErr := strconv.Unquote(lit.Value)
					if unquoteErr != nil {
						parseErr = fmt.Errorf("%s:%d: unquote %s: %w", name, line, ident.Name, unquoteErr)
						return false
					}
					found = append(found, serviceFeatureConst{
						name:  ident.Name,
						value: val,
						file:  name,
						line:  line,
					})
				}
			}
			return true
		})
		if parseErr != nil {
			return nil, parseErr
		}
	}
	return found, nil
}

func checkServiceFeaturesAgainstSchema(root fs.FS, schemaJSON []byte) ([]serviceFeatureConst, []string, error) {
	defName, allowed, err := loadSchemaServiceFeatures(schemaJSON)
	if err != nil {
		return nil, nil, err
	}
	consts, err := extractServiceFeatureConstants(root)
	if err != nil {
		return nil, nil, err
	}
	var violations []string
	for _, c := range consts {
		if !allowed[c.value] {
			violations = append(violations, fmt.Sprintf(
				"%s:%d: %s = %q is not declared in contracts/runner-gateway/envelope.schema.json ($defs.%s.enum)",
				c.file, c.line, c.name, c.value, defName,
			))
		}
	}
	return consts, violations, nil
}

func TestServiceFeaturesDeclaredInSchema(t *testing.T) {
	schemaJSON, err := os.ReadFile(runnerGatewayEnvelopeSchemaPath)
	if err != nil {
		t.Fatalf("read runner-gateway schema: %v", err)
	}
	consts, violations, err := checkServiceFeaturesAgainstSchema(os.DirFS("."), schemaJSON)
	if err != nil {
		t.Fatal(err)
	}
	if len(consts) == 0 {
		t.Fatal("expected at least one serviceFeature* constant in internal/daemon")
	}
	if len(violations) > 0 {
		t.Fatalf("undeclared serviceFeature constants:\n%s", strings.Join(violations, "\n"))
	}
}

func TestServiceFeaturesSchemaCheckRules(t *testing.T) {
	schemaJSON, err := os.ReadFile(runnerGatewayEnvelopeSchemaPath)
	if err != nil {
		t.Fatalf("read runner-gateway schema: %v", err)
	}

	t.Run("declared constants pass and test files are skipped", func(t *testing.T) {
		fixture := fstest.MapFS{
			"features.go": {Data: []byte(`package daemon

const (
	serviceFeatureLocalModels = "local_models"
	serviceFeatureLocalVoiceTts = "local_voice_tts"
)
`)},
			"features_test.go": {Data: []byte(`package daemon

const serviceFeatureTestOnly = "not_in_schema"
`)},
		}
		consts, violations, err := checkServiceFeaturesAgainstSchema(fixture, schemaJSON)
		if err != nil {
			t.Fatal(err)
		}
		if len(consts) != 2 {
			t.Fatalf("expected 2 extracted constants, got %d", len(consts))
		}
		if len(violations) > 0 {
			t.Fatalf("expected no violations, got:\n%s", strings.Join(violations, "\n"))
		}
	})

	t.Run("synthetic unknown constant fails", func(t *testing.T) {
		fixture := fstest.MapFS{
			"unknown.go": {Data: []byte(`package daemon

const serviceFeatureLocalModels = "local_models"
const serviceFeatureUndeclared = "synthetic_unknown_service_feature"
`)},
		}
		consts, violations, err := checkServiceFeaturesAgainstSchema(fixture, schemaJSON)
		if err != nil {
			t.Fatal(err)
		}
		if len(consts) != 2 {
			t.Fatalf("expected 2 extracted constants, got %d", len(consts))
		}
		want := `unknown.go:4: serviceFeatureUndeclared = "synthetic_unknown_service_feature" is not declared`
		if len(violations) != 1 || !strings.Contains(violations[0], want) {
			t.Fatalf("expected violation containing %q, got:\n%s", want, strings.Join(violations, "\n"))
		}
	})

	t.Run("non-literal serviceFeature constant fails extraction", func(t *testing.T) {
		fixture := fstest.MapFS{
			"indirect.go": {Data: []byte(`package daemon

const otherFeature = "local_models"
const serviceFeatureIndirect = otherFeature
`)},
		}
		if _, _, err := checkServiceFeaturesAgainstSchema(fixture, schemaJSON); err == nil || !strings.Contains(err.Error(), "must be a string literal") {
			t.Fatalf("expected string literal error, got %v", err)
		}
	})
}
