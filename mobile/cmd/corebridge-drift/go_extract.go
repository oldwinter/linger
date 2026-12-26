package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

// GoStructSchema holds the JSON wire fields extracted from a Go struct type.
type GoStructSchema struct {
	Name    string
	Package string
	File    string
	Fields  map[string]bool
	embeds  []embedRef
}

type embedRef struct {
	pkg  string
	name string
}

// GoContract captures the authoritative CoreBridge contract extracted from Go ASTs.
type GoContract struct {
	SchemaVersion             int
	Actions                   map[string]string
	DuplicateActions          []string
	HostOps                   map[string]string
	SnapshotScopes            map[string]bool
	SnapshotPrefixes          map[string]bool
	Events                    map[string]string
	CExports                  map[string]string
	WorkspaceScopedActions    map[string]bool
	WorkspaceUnscopedPrefixes map[string]bool
	ProtocolStructs           map[string]map[string]bool
	AllStructsByKey           map[string][]GoStructSchema
}

func extractGoContract(repoRoot string) (*GoContract, error) {
	c := &GoContract{
		Actions:                   map[string]string{},
		HostOps:                   map[string]string{},
		SnapshotScopes:            map[string]bool{},
		SnapshotPrefixes:          map[string]bool{},
		Events:                    map[string]string{},
		CExports:                  map[string]string{},
		WorkspaceScopedActions:    map[string]bool{},
		WorkspaceUnscopedPrefixes: map[string]bool{},
		ProtocolStructs:           map[string]map[string]bool{},
		AllStructsByKey:           map[string][]GoStructSchema{},
	}

	mobileDir := filepath.Join(repoRoot, "mobile")
	corebridgeDir := filepath.Join(mobileDir, "corebridge")
	fset := token.NewFileSet()

	cbFiles, err := parseNonTestGoDir(fset, corebridgeDir)
	if err != nil {
		return nil, fmt.Errorf("parse corebridge Go AST: %w", err)
	}

	rawStructs := map[string]*GoStructSchema{}
	for _, pf := range cbFiles {
		rel := relPath(repoRoot, pf.path)
		collectCorebridgeFileAST(fset, pf.file, rel, c)
		collectStructsFromFile(pf.file, "corebridge", rel, rawStructs)
	}

	// Collect supporting internal domain structs so cross-package DTOs and
	// embedded struct fields resolve accurately.
	internalDirs := []string{
		"api", "cache", "companion", "config", "discovery",
		"edgemodel", "helpers", "herdr", "pushbridge",
		"qrscan", "realtime", "relaytransport", "state", "updater", "voice",
	}
	for _, dirName := range internalDirs {
		dirPath := filepath.Join(mobileDir, "internal", dirName)
		if info, statErr := os.Stat(dirPath); statErr != nil || !info.IsDir() {
			continue
		}
		files, pErr := parseNonTestGoDir(fset, dirPath)
		if pErr != nil {
			return nil, fmt.Errorf("parse internal/%s Go AST: %w", dirName, pErr)
		}
		for _, pf := range files {
			collectStructsFromFile(pf.file, dirName, relPath(repoRoot, pf.path), rawStructs)
		}
	}

	// Flatten embedded struct JSON fields (bounded fixed-point pass).
	resolveEmbeddedStructFields(rawStructs)

	for _, st := range rawStructs {
		if len(st.Fields) == 0 {
			continue
		}
		if st.Package == "corebridge" && strings.HasSuffix(st.File, "/protocol.go") {
			c.ProtocolStructs[st.Name] = st.Fields
		}
		key := canonicalDTOName(st.Name)
		c.AllStructsByKey[key] = append(c.AllStructsByKey[key], *st)
	}

	// Parse C ABI //export symbols from mobile/cmd/liblingercore/*.go.
	exportsDir := filepath.Join(mobileDir, "cmd", "liblingercore")
	exportFiles, err := parseNonTestGoDir(fset, exportsDir)
	if err != nil {
		return nil, fmt.Errorf("parse cmd/liblingercore Go AST: %w", err)
	}
	for _, pf := range exportFiles {
		rel := relPath(repoRoot, pf.path)
		for _, decl := range pf.file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Doc == nil {
				continue
			}
			for _, comment := range fn.Doc.List {
				text := strings.TrimSpace(comment.Text)
				if strings.HasPrefix(text, "//export ") {
					sym := strings.TrimSpace(strings.TrimPrefix(text, "//export "))
					if sym != "" {
						pos := fset.Position(comment.Pos())
						c.CExports[sym] = fmt.Sprintf("%s:%d", rel, pos.Line)
					}
				}
			}
		}
	}

	sort.Strings(c.DuplicateActions)
	return c, nil
}

type parsedGoFile struct {
	path string
	file *ast.File
}

func parseNonTestGoDir(fset *token.FileSet, dir string) ([]parsedGoFile, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var out []parsedGoFile
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		full := filepath.Join(dir, name)
		parsed, pErr := parser.ParseFile(fset, full, nil, parser.ParseComments)
		if pErr != nil {
			return nil, fmt.Errorf("%s: %w", full, pErr)
		}
		out = append(out, parsedGoFile{path: full, file: parsed})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].path < out[j].path })
	return out, nil
}

func collectCorebridgeFileAST(fset *token.FileSet, file *ast.File, rel string, c *GoContract) {
	// SchemaVersion constant in protocol.go.
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.CONST {
			continue
		}
		for _, spec := range gen.Specs {
			vs, ok := spec.(*ast.ValueSpec)
			if !ok {
				continue
			}
			for i, ident := range vs.Names {
				if ident.Name == "SchemaVersion" && i < len(vs.Values) {
					if lit, ok := vs.Values[i].(*ast.BasicLit); ok && lit.Kind == token.INT {
						if n, err := strconv.Atoi(lit.Value); err == nil {
							c.SchemaVersion = n
						}
					}
				}
			}
		}
	}

	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok || fn.Body == nil {
			continue
		}
		fnName := fn.Name.Name

		// 1. Dispatch action routers: func (r *Runtime) dispatch...Action or dispatchAction.
		if isRuntimeReceiver(fn) && strings.HasPrefix(fnName, "dispatch") && (fnName == "dispatchAction" || strings.HasSuffix(fnName, "Action")) {
			collectDispatchActions(fset, fn.Body, rel, c)
		}

		// 2. Runtime.Snapshot scopes.
		if isRuntimeReceiver(fn) && fnName == "Snapshot" {
			collectSnapshotScopes(fn.Body, c)
		}

		// 3. workspaceAction security boundary.
		if fn.Recv == nil && fnName == "workspaceAction" {
			collectWorkspaceActionBoundary(fn.Body, c)
		}

		// 4. invokeHostOp calls & EventEnvelope literals across all functions.
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			switch node := n.(type) {
			case *ast.CallExpr:
				if ident, ok := node.Fun.(*ast.Ident); ok && ident.Name == "invokeHostOp" && len(node.Args) >= 2 {
					if op, ok := stringLitValue(node.Args[1]); ok && op != "" {
						pos := fset.Position(node.Pos())
						if _, exists := c.HostOps[op]; !exists {
							c.HostOps[op] = fmt.Sprintf("%s:%d", rel, pos.Line)
						}
					}
				}
			case *ast.CompositeLit:
				if isEventEnvelopeType(node.Type) {
					for _, elt := range node.Elts {
						kv, ok := elt.(*ast.KeyValueExpr)
						if !ok {
							continue
						}
						keyIdent, ok := kv.Key.(*ast.Ident)
						if !ok || keyIdent.Name != "Type" {
							continue
						}
						if evType, ok := stringLitValue(kv.Value); ok && evType != "" {
							pos := fset.Position(kv.Pos())
							if _, exists := c.Events[evType]; !exists {
								c.Events[evType] = fmt.Sprintf("%s:%d", rel, pos.Line)
							}
						}
					}
				}
			}
			return true
		})
	}
}

func isRuntimeReceiver(fn *ast.FuncDecl) bool {
	if fn.Recv == nil || len(fn.Recv.List) == 0 {
		return false
	}
	t := fn.Recv.List[0].Type
	if star, ok := t.(*ast.StarExpr); ok {
		t = star.X
	}
	ident, ok := t.(*ast.Ident)
	return ok && ident.Name == "Runtime"
}

func isEventEnvelopeType(expr ast.Expr) bool {
	switch t := expr.(type) {
	case *ast.Ident:
		return t.Name == "EventEnvelope"
	case *ast.SelectorExpr:
		return t.Sel.Name == "EventEnvelope"
	default:
		return false
	}
}

func collectDispatchActions(fset *token.FileSet, body *ast.BlockStmt, rel string, c *GoContract) {
	// Inspect top-level switch statements switching on the actionType parameter.
	for _, stmt := range body.List {
		sw, ok := stmt.(*ast.SwitchStmt)
		if !ok || sw.Body == nil {
			continue
		}
		if !isActionSwitchTag(sw.Tag) {
			continue
		}
		for _, clauseStmt := range sw.Body.List {
			cc, ok := clauseStmt.(*ast.CaseClause)
			if !ok {
				continue
			}
			for _, expr := range cc.List {
				val, ok := stringLitValue(expr)
				if !ok || !strings.Contains(val, ".") {
					continue
				}
				loc := fmt.Sprintf("%s:%d", rel, fset.Position(expr.Pos()).Line)
				if prev, exists := c.Actions[val]; exists {
					c.DuplicateActions = append(c.DuplicateActions, fmt.Sprintf("%s (%s and %s)", val, prev, loc))
				} else {
					c.Actions[val] = loc
				}
			}
		}
	}
}

func isActionSwitchTag(tag ast.Expr) bool {
	ident, ok := tag.(*ast.Ident)
	if !ok {
		return false
	}
	name := strings.ToLower(ident.Name)
	return name == "actiontype" || name == "action" || name == "typ"
}

func collectSnapshotScopes(body *ast.BlockStmt, c *GoContract) {
	ast.Inspect(body, func(n ast.Node) bool {
		switch node := n.(type) {
		case *ast.BinaryExpr:
			if node.Op == token.EQL {
				if ident, ok := node.X.(*ast.Ident); ok && ident.Name == "sc" {
					if s, ok := stringLitValue(node.Y); ok && s != "" {
						c.SnapshotScopes[s] = true
					}
				}
			}
		case *ast.CallExpr:
			sel, ok := node.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "HasPrefix" || len(node.Args) != 2 {
				return true
			}
			if ident, ok := node.Args[0].(*ast.Ident); ok && ident.Name == "sc" {
				if pfx, ok := stringLitValue(node.Args[1]); ok && pfx != "" {
					c.SnapshotPrefixes[pfx] = true
				}
			}
		}
		return true
	})
}

func collectWorkspaceActionBoundary(body *ast.BlockStmt, c *GoContract) {
	for _, stmt := range body.List {
		sw, ok := stmt.(*ast.SwitchStmt)
		if !ok || sw.Body == nil {
			continue
		}
		for _, clauseStmt := range sw.Body.List {
			cc, ok := clauseStmt.(*ast.CaseClause)
			if !ok {
				continue
			}
			retBool, hasRet := singleBoolReturn(cc.Body)
			if !hasRet {
				continue
			}
			for _, expr := range cc.List {
				val, ok := stringLitValue(expr)
				if !ok || val == "" {
					continue
				}
				if retBool {
					c.WorkspaceScopedActions[val] = true
				} else {
					c.WorkspaceUnscopedPrefixes[val] = true
				}
			}
		}
	}
}

func singleBoolReturn(stmts []ast.Stmt) (bool, bool) {
	for _, st := range stmts {
		ret, ok := st.(*ast.ReturnStmt)
		if !ok || len(ret.Results) != 1 {
			continue
		}
		if ident, ok := ret.Results[0].(*ast.Ident); ok {
			if ident.Name == "true" {
				return true, true
			}
			if ident.Name == "false" {
				return false, true
			}
		}
	}
	return false, false
}

func collectStructsFromFile(file *ast.File, pkgName, rel string, out map[string]*GoStructSchema) {
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.TYPE {
			continue
		}
		for _, spec := range gen.Specs {
			ts, ok := spec.(*ast.TypeSpec)
			if !ok {
				continue
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok || st.Fields == nil {
				continue
			}
			schema := &GoStructSchema{
				Name:    ts.Name.Name,
				Package: pkgName,
				File:    rel,
				Fields:  map[string]bool{},
			}
			for _, field := range st.Fields.List {
				tagKey, tagged, omitted := parseJSONTag(field.Tag)
				if omitted {
					continue
				}
				if len(field.Names) == 0 {
					// Embedded struct field.
					if tagged && tagKey != "" {
						schema.Fields[tagKey] = true
						continue
					}
					if ref, ok := extractEmbedRef(pkgName, field.Type); ok {
						schema.embeds = append(schema.embeds, ref)
					}
					continue
				}
				for _, name := range field.Names {
					if !name.IsExported() {
						continue
					}
					if tagged && tagKey != "" {
						schema.Fields[tagKey] = true
					} else {
						schema.Fields[name.Name] = true
					}
				}
			}
			out[pkgName+"."+ts.Name.Name] = schema
		}
	}
}

func extractEmbedRef(currentPkg string, expr ast.Expr) (embedRef, bool) {
	if star, ok := expr.(*ast.StarExpr); ok {
		expr = star.X
	}
	switch t := expr.(type) {
	case *ast.Ident:
		return embedRef{pkg: currentPkg, name: t.Name}, true
	case *ast.SelectorExpr:
		if xIdent, ok := t.X.(*ast.Ident); ok {
			return embedRef{pkg: xIdent.Name, name: t.Sel.Name}, true
		}
	}
	return embedRef{}, false
}

func resolveEmbeddedStructFields(raw map[string]*GoStructSchema) {
	for pass := 0; pass < 6; pass++ {
		changed := false
		for _, st := range raw {
			for _, emb := range st.embeds {
				target, ok := raw[emb.pkg+"."+emb.name]
				if !ok {
					continue
				}
				for k := range target.Fields {
					if !st.Fields[k] {
						st.Fields[k] = true
						changed = true
					}
				}
			}
		}
		if !changed {
			break
		}
	}
}

func parseJSONTag(tagLit *ast.BasicLit) (key string, hasTag bool, omitted bool) {
	if tagLit == nil {
		return "", false, false
	}
	unq, err := strconv.Unquote(tagLit.Value)
	if err != nil {
		return "", false, false
	}
	tv, ok := reflect.StructTag(unq).Lookup("json")
	if !ok {
		return "", false, false
	}
	if tv == "-" {
		return "", true, true
	}
	parts := strings.Split(tv, ",")
	return parts[0], true, false
}

func stringLitValue(expr ast.Expr) (string, bool) {
	lit, ok := expr.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	s, err := strconv.Unquote(lit.Value)
	if err != nil {
		return "", false
	}
	return s, true
}

func canonicalDTOName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	lower = strings.TrimSuffix(lower, "dto")
	return lower
}

func relPath(root, full string) string {
	rel, err := filepath.Rel(root, full)
	if err != nil {
		return filepath.ToSlash(full)
	}
	return filepath.ToSlash(rel)
}
