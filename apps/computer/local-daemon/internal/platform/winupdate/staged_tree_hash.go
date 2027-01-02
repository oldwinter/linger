package winupdate

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf16"
)

// FileSHA256Hex computes the lowercase hex SHA-256 digest of filePath.
func FileSHA256Hex(filePath string) (string, error) {
	file, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hasher := sha256.New()
	if _, err := io.Copy(hasher, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

const (
	stagedTreeHashMinWorkers  = 4
	stagedTreeHashMaxWorkers  = 16
	stagedTreeHashBufferBytes = 256 << 10
)

func hashFileSHA256ExactWithBuf(
	filePath string,
	expectedSize int64,
	entryRel string,
	buf []byte,
	openFile func(string) (*os.File, error),
) (string, error) {
	if openFile == nil {
		openFile = os.Open
	}
	file, err := openFile(filePath)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("staged update contains unsupported entry: %s", entryRel)
	}
	if info.Size() != expectedSize {
		return "", fmt.Errorf("staged update file changed while hashing: %s", entryRel)
	}
	hasher := sha256.New()
	written, err := io.CopyBuffer(hasher, io.LimitReader(file, expectedSize+1), buf)
	if err != nil {
		return "", err
	}
	if written != expectedSize {
		return "", fmt.Errorf("staged update file changed while hashing: %s", entryRel)
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

func defaultStagedTreeHashWorkers() int {
	workers := runtime.GOMAXPROCS(0) * 2
	if workers < stagedTreeHashMinWorkers {
		return stagedTreeHashMinWorkers
	}
	if workers > stagedTreeHashMaxWorkers {
		return stagedTreeHashMaxWorkers
	}
	return workers
}

func compareUTF16CodeUnits(a, b string) int {
	ua := utf16.Encode([]rune(a))
	ub := utf16.Encode([]rune(b))
	n := len(ua)
	if len(ub) < n {
		n = len(ub)
	}
	for i := 0; i < n; i++ {
		if ua[i] < ub[i] {
			return -1
		}
		if ua[i] > ub[i] {
			return 1
		}
	}
	return compareInt(len(ua), len(ub))
}

func marshalJSONStringNoEscapeHTML(s string) (string, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}

type stagedTreeEntry struct {
	isDir      bool
	encodedRel string
	entryRel   string
	fullPath   string
	size       int64
	fileSlot   int
}

// ComputeStagedTreeSHA256 computes a deterministic SHA-256 digest covering the
// entire directory tree and file contents of rootDir using the exact same
// canonical wire format as Desktop's computeWindowsStagedTreeSha256, with
// bounded parallel file hashing across worker goroutines.
//
// checkDir validates each directory during traversal (e.g. rejecting Windows
// reparse points), and openFile opens each regular file for hashing (defaulting
// to os.Open; Windows passes openRegularFileForReadNoReparse so reparse checks
// and hashing share a single handle with no TOCTOU gap). Fails closed on
// symlinks, non-regular files, and size mutations during hashing.
func ComputeStagedTreeSHA256(
	rootDir string,
	checkDir func(dirPath string) error,
	openFile func(filePath string) (*os.File, error),
) (string, error) {
	return computeStagedTreeSHA256Workers(rootDir, checkDir, openFile, defaultStagedTreeHashWorkers())
}

func collectStagedTreeEntries(
	dir string,
	relPrefix string,
	checkDir func(dirPath string) error,
	ordered *[]stagedTreeEntry,
	files *[]stagedTreeEntry,
) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	names := make([]string, len(entries))
	for i, entry := range entries {
		names[i] = entry.Name()
	}
	sort.Slice(names, func(i, j int) bool {
		return compareUTF16CodeUnits(names[i], names[j]) < 0
	})
	for _, name := range names {
		fullPath := filepath.Join(dir, name)
		entryRel := name
		if relPrefix != "" {
			entryRel = relPrefix + "/" + name
		}
		info, err := os.Lstat(fullPath)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("staged update contains symbolic link: %s", entryRel)
		}
		encodedRel, err := marshalJSONStringNoEscapeHTML(entryRel)
		if err != nil {
			return err
		}
		if info.IsDir() {
			if checkDir != nil {
				if err := checkDir(fullPath); err != nil {
					return err
				}
			}
			*ordered = append(*ordered, stagedTreeEntry{
				isDir:      true,
				encodedRel: encodedRel,
				entryRel:   entryRel,
				fullPath:   fullPath,
				fileSlot:   -1,
			})
			if err := collectStagedTreeEntries(fullPath, entryRel, checkDir, ordered, files); err != nil {
				return err
			}
			continue
		}
		if info.Mode().IsRegular() {
			slot := len(*files)
			entry := stagedTreeEntry{
				isDir:      false,
				encodedRel: encodedRel,
				entryRel:   entryRel,
				fullPath:   fullPath,
				size:       info.Size(),
				fileSlot:   slot,
			}
			*ordered = append(*ordered, entry)
			*files = append(*files, entry)
			continue
		}
		return fmt.Errorf("staged update contains unsupported entry: %s", entryRel)
	}
	return nil
}

func hashStagedTreeFiles(
	files []stagedTreeEntry,
	workers int,
	openFile func(filePath string) (*os.File, error),
) ([]string, error) {
	fileHashes := make([]string, len(files))
	if len(files) == 0 {
		return fileHashes, nil
	}
	workerCount := workers
	if workerCount > len(files) {
		workerCount = len(files)
	}
	var nextIdx atomic.Int64
	var failed atomic.Bool
	var firstErr error
	var errOnce sync.Once
	var wg sync.WaitGroup
	wg.Add(workerCount)
	for range workerCount {
		go func() {
			defer wg.Done()
			buf := make([]byte, stagedTreeHashBufferBytes)
			for !failed.Load() {
				idx := int(nextIdx.Add(1) - 1)
				if idx >= len(files) {
					return
				}
				entry := files[idx]
				digest, hashErr := hashFileSHA256ExactWithBuf(entry.fullPath, entry.size, entry.entryRel, buf, openFile)
				if hashErr != nil {
					errOnce.Do(func() { firstErr = hashErr })
					failed.Store(true)
					return
				}
				fileHashes[idx] = digest
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	return fileHashes, nil
}

func computeStagedTreeSHA256Workers(
	rootDir string,
	checkDir func(dirPath string) error,
	openFile func(filePath string) (*os.File, error),
	workers int,
) (string, error) {
	if workers < 1 {
		workers = 1
	}
	rootInfo, err := os.Lstat(rootDir)
	if err != nil {
		return "", err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 || !rootInfo.IsDir() {
		return "", fmt.Errorf("staged update root is not a real directory: %s", rootDir)
	}
	if checkDir != nil {
		if err := checkDir(rootDir); err != nil {
			return "", err
		}
	}

	var ordered []stagedTreeEntry
	var files []stagedTreeEntry
	if err := collectStagedTreeEntries(rootDir, "", checkDir, &ordered, &files); err != nil {
		return "", err
	}
	fileHashes, err := hashStagedTreeFiles(files, workers, openFile)
	if err != nil {
		return "", err
	}

	treeHash := sha256.New()
	for _, entry := range ordered {
		if entry.isDir {
			_, _ = fmt.Fprintf(treeHash, "D\t%s\n", entry.encodedRel)
		} else {
			_, _ = fmt.Fprintf(treeHash, "F\t%s\t%d\t%s\n", entry.encodedRel, entry.size, fileHashes[entry.fileSlot])
		}
	}
	return hex.EncodeToString(treeHash.Sum(nil)), nil
}
