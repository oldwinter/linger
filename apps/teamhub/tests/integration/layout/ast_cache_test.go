package layout_test

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path"
	"runtime"
	"strings"
	"sync"
	"testing"
)

type parsedGoFile struct {
	name string
	base string
	raw  []byte
	fset *token.FileSet
	file *ast.File
}

var (
	realInternalOnce  sync.Once
	realInternalFiles []parsedGoFile
	realInternalErr   error
)

// realInternalGoFiles walks and parses every non-test Go source file under
// apps/teamhub/internal once per test binary invocation, using parallel workers.
func realInternalGoFiles(t *testing.T) []parsedGoFile {
	t.Helper()
	realInternalOnce.Do(func() {
		realInternalFiles, realInternalErr = parseGoTree(os.DirFS("../../../internal"), false, "")
	})
	if realInternalErr != nil {
		t.Fatal(realInternalErr)
	}
	return realInternalFiles
}

// realAppGoFiles filters the cached internal Go ASTs to top-level non-test files
// in apps/teamhub/internal/app without re-reading or re-parsing disk.
func realAppGoFiles(t *testing.T) []parsedGoFile {
	t.Helper()
	all := realInternalGoFiles(t)
	appFiles := make([]parsedGoFile, 0, 128)
	for _, pf := range all {
		rest, ok := strings.CutPrefix(pf.name, "app/")
		if !ok || strings.Contains(rest, "/") {
			continue
		}
		appFiles = append(appFiles, pf)
	}
	return appFiles
}

func parseGoTree(root fs.FS, topLevelOnly bool, skipDir string) ([]parsedGoFile, error) {
	return parseGoTreeOptions(root, topLevelOnly, skipDir, false, 0)
}

func parseGoTreeOptions(root fs.FS, topLevelOnly bool, skipDir string, includeTests bool, mode parser.Mode) ([]parsedGoFile, error) {
	var paths []string
	err := fs.WalkDir(root, ".", func(name string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			if topLevelOnly && name != "." {
				return fs.SkipDir
			}
			if skipDir != "" && name == skipDir {
				return fs.SkipDir
			}
			return nil
		}
		base := path.Base(name)
		if !strings.HasSuffix(base, ".go") {
			return nil
		}
		if !includeTests && strings.HasSuffix(base, "_test.go") {
			return nil
		}
		paths = append(paths, name)
		return nil
	})
	if err != nil {
		return nil, err
	}
	out := make([]parsedGoFile, len(paths))
	if len(paths) <= 4 {
		for i, name := range paths {
			pf, parseErr := parseOneGoFileWithMode(root, name, mode)
			if parseErr != nil {
				return nil, parseErr
			}
			out[i] = pf
		}
		return out, nil
	}

	workers := min(runtime.GOMAXPROCS(0), len(paths))
	jobs := make(chan int, len(paths))
	for i := range paths {
		jobs <- i
	}
	close(jobs)

	var (
		wg       sync.WaitGroup
		errMu    sync.Mutex
		firstErr error
	)
	for range workers {
		wg.Go(func() {
			for idx := range jobs {
				errMu.Lock()
				failed := firstErr != nil
				errMu.Unlock()
				if failed {
					return
				}
				pf, parseErr := parseOneGoFileWithMode(root, paths[idx], mode)
				if parseErr != nil {
					errMu.Lock()
					if firstErr == nil {
						firstErr = parseErr
					}
					errMu.Unlock()
					return
				}
				out[idx] = pf
			}
		})
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	return out, nil
}

func parseOneGoFile(root fs.FS, name string) (parsedGoFile, error) {
	return parseOneGoFileWithMode(root, name, 0)
}

func parseOneGoFileWithMode(root fs.FS, name string, mode parser.Mode) (parsedGoFile, error) {
	data, err := fs.ReadFile(root, name)
	if err != nil {
		return parsedGoFile{}, err
	}
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, name, data, mode)
	if err != nil {
		return parsedGoFile{}, err
	}
	return parsedGoFile{
		name: name,
		base: path.Base(name),
		raw:  data,
		fset: fset,
		file: file,
	}, nil
}
