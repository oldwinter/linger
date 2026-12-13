package archive

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/klauspost/compress/zstd"
)

const (
	// DefaultMaxEntries bounds file count to prevent archive bombs.
	DefaultMaxEntries = 100_000
	// DefaultMaxTotalBytes bounds total unpacked bytes (4 GiB).
	DefaultMaxTotalBytes int64 = 4 * 1024 * 1024 * 1024
)

var windowsReservedNameRe = regexp.MustCompile(`^(?i)(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)`)

// ExtractOptions controls archive unpacking limits and root stripping.
type ExtractOptions struct {
	Format           string
	MaxEntries       int
	MaxTotalBytes    int64
	StripPrefix      string
	UnwrapSingleRoot bool
}

// ExtractResult summarizes unpacked files.
type ExtractResult struct {
	Entries   int
	Bytes     int64
	StripUsed string
}

// Extract safely unpacks a verified `.tar.zst`, `.tar.gz`, `.zip`, or raw `.exe`
// artifact into destDir with traversal, symlink-escape, and bomb protection.
func Extract(archivePath, destDir string, opts ExtractOptions) (ExtractResult, error) {
	if opts.MaxEntries <= 0 {
		opts.MaxEntries = DefaultMaxEntries
	}
	if opts.MaxTotalBytes <= 0 {
		opts.MaxTotalBytes = DefaultMaxTotalBytes
	}
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return ExtractResult{}, fmt.Errorf("create extract destination: %w", err)
	}

	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = inferFormatFromPath(archivePath)
	}

	switch format {
	case "tar.zst", "tzst":
		return extractTarZst(archivePath, destDir, opts)
	case "tar.gz", "tgz":
		return extractTarGz(archivePath, destDir, opts)
	case "zip":
		return extractZip(archivePath, destDir, opts)
	case "exe":
		return extractRawExecutable(archivePath, destDir)
	default:
		return ExtractResult{}, fmt.Errorf("unsupported archive format %q", format)
	}
}

func inferFormatFromPath(p string) string {
	lower := strings.ToLower(p)
	switch {
	case strings.HasSuffix(lower, ".tar.zst"), strings.HasSuffix(lower, ".tzst"):
		return "tar.zst"
	case strings.HasSuffix(lower, ".tar.gz"), strings.HasSuffix(lower, ".tgz"):
		return "tar.gz"
	case strings.HasSuffix(lower, ".zip"):
		return "zip"
	case strings.HasSuffix(lower, ".exe"):
		return "exe"
	default:
		return ""
	}
}

func extractRawExecutable(srcPath, destDir string) (ExtractResult, error) {
	src, err := os.Open(srcPath)
	if err != nil {
		return ExtractResult{}, err
	}
	defer src.Close()
	destPath := filepath.Join(destDir, filepath.Base(srcPath))
	//nolint:gosec // G302: extracted executable must retain execute permission for the owner.
	dst, err := os.OpenFile(destPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o700)
	if err != nil {
		return ExtractResult{}, err
	}
	n, copyErr := io.Copy(dst, src)
	closeErr := dst.Close()
	if copyErr != nil {
		return ExtractResult{}, copyErr
	}
	if closeErr != nil {
		return ExtractResult{}, closeErr
	}
	return ExtractResult{Entries: 1, Bytes: n}, nil
}

func extractTarZst(archivePath, destDir string, opts ExtractOptions) (ExtractResult, error) {
	strip := opts.StripPrefix
	if strip == "" && opts.UnwrapSingleRoot {
		detected, err := detectSingleRootTarZst(archivePath, opts.MaxEntries)
		if err != nil {
			return ExtractResult{}, err
		}
		strip = detected
	}
	f, err := os.Open(archivePath)
	if err != nil {
		return ExtractResult{}, err
	}
	defer f.Close()
	dec, err := zstd.NewReader(f, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return ExtractResult{}, fmt.Errorf("open zstd stream: %w", err)
	}
	defer dec.Close()
	res, err := extractTarStream(tar.NewReader(dec), destDir, strip, opts.MaxEntries, opts.MaxTotalBytes)
	res.StripUsed = strip
	return res, err
}

func extractTarGz(archivePath, destDir string, opts ExtractOptions) (ExtractResult, error) {
	strip := opts.StripPrefix
	if strip == "" && opts.UnwrapSingleRoot {
		detected, err := detectSingleRootTarGz(archivePath, opts.MaxEntries)
		if err != nil {
			return ExtractResult{}, err
		}
		strip = detected
	}
	f, err := os.Open(archivePath)
	if err != nil {
		return ExtractResult{}, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return ExtractResult{}, fmt.Errorf("open gzip stream: %w", err)
	}
	defer gz.Close()
	res, err := extractTarStream(tar.NewReader(gz), destDir, strip, opts.MaxEntries, opts.MaxTotalBytes)
	res.StripUsed = strip
	return res, err
}

func detectSingleRootTarZst(archivePath string, maxEntries int) (string, error) {
	f, err := os.Open(archivePath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	dec, err := zstd.NewReader(f, zstd.WithDecoderConcurrency(1))
	if err != nil {
		return "", err
	}
	defer dec.Close()
	return detectSingleRootTar(tar.NewReader(dec), maxEntries)
}

func detectSingleRootTarGz(archivePath string, maxEntries int) (string, error) {
	f, err := os.Open(archivePath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return "", err
	}
	defer gz.Close()
	return detectSingleRootTar(tar.NewReader(gz), maxEntries)
}

func detectSingleRootTar(tr *tar.Reader, maxEntries int) (string, error) {
	var common string
	count := 0
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", err
		}
		if hdr.Typeflag == tar.TypeXHeader || hdr.Typeflag == tar.TypeXGlobalHeader {
			continue
		}
		count++
		if count > maxEntries {
			return "", errors.New("archive exceeds maximum entry limit")
		}
		rel, err := cleanEntryPath(hdr.Name)
		if err != nil {
			return "", err
		}
		if rel == "" {
			continue
		}
		top, _, hasSlash := strings.Cut(rel, "/")
		if !hasSlash && hdr.Typeflag != tar.TypeDir {
			return "", nil
		}
		if common == "" {
			common = top
		} else if common != top {
			return "", nil
		}
	}
	return common, nil
}

func extractTarStream(tr *tar.Reader, destDir, stripPrefix string, maxEntries int, maxTotalBytes int64) (ExtractResult, error) {
	absRoot, err := filepath.Abs(destDir)
	if err != nil {
		return ExtractResult{}, err
	}
	var res ExtractResult

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return res, fmt.Errorf("read tar entry: %w", err)
		}
		if hdr.Typeflag == tar.TypeXHeader || hdr.Typeflag == tar.TypeXGlobalHeader {
			continue
		}
		res.Entries++
		if res.Entries > maxEntries {
			return res, fmt.Errorf("archive exceeds maximum entry limit (%d)", maxEntries)
		}
		rel, err := cleanEntryPath(hdr.Name)
		if err != nil {
			return res, err
		}
		if rel == "" {
			continue
		}
		rel, skip := applyStripPrefix(rel, stripPrefix)
		if skip {
			continue
		}
		targetPath, err := resolveSafeTarget(absRoot, rel)
		if err != nil {
			return res, err
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := ensureSafeParentDirs(absRoot, targetPath); err != nil {
				return res, err
			}
			mode := safeDirMode(os.FileMode(hdr.Mode))
			if err := os.MkdirAll(targetPath, mode); err != nil {
				return res, err
			}
		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 || res.Bytes+hdr.Size > maxTotalBytes {
				return res, fmt.Errorf("archive exceeds maximum unpacked size (%d bytes)", maxTotalBytes)
			}
			if err := ensureSafeParentDirs(absRoot, filepath.Dir(targetPath)); err != nil {
				return res, err
			}
			if err := rejectExistingSymlink(targetPath); err != nil {
				return res, err
			}
			mode := safeFileMode(os.FileMode(hdr.Mode))
			n, err := writeBoundedFile(targetPath, tr, hdr.Size, maxTotalBytes-res.Bytes, mode)
			if err != nil {
				return res, err
			}
			res.Bytes += n
		case tar.TypeSymlink:
			if err := ensureSafeParentDirs(absRoot, filepath.Dir(targetPath)); err != nil {
				return res, err
			}
			if err := validateSymlinkTarget(absRoot, targetPath, hdr.Linkname); err != nil {
				return res, err
			}
			if err := rejectExistingSymlink(targetPath); err != nil {
				return res, err
			}
			_ = os.Remove(targetPath)
			if err := os.Symlink(hdr.Linkname, targetPath); err != nil {
				return res, err
			}
		case tar.TypeLink:
			linkRel, err := cleanEntryPath(hdr.Linkname)
			if err != nil {
				return res, err
			}
			linkRel, skipLink := applyStripPrefix(linkRel, stripPrefix)
			if skipLink || linkRel == "" {
				return res, fmt.Errorf("unsafe hardlink target %q", hdr.Linkname)
			}
			linkTarget, err := resolveSafeTarget(absRoot, linkRel)
			if err != nil {
				return res, err
			}
			info, err := os.Lstat(linkTarget)
			if err != nil || !info.Mode().IsRegular() {
				return res, fmt.Errorf("hardlink target %q is not a regular extracted file", linkRel)
			}
			if err := ensureSafeParentDirs(absRoot, filepath.Dir(targetPath)); err != nil {
				return res, err
			}
			_ = os.Remove(targetPath)
			if err := os.Link(linkTarget, targetPath); err != nil {
				return res, err
			}
		default:
			return res, fmt.Errorf("unsupported tar entry type %q for %q", hdr.Typeflag, hdr.Name)
		}
	}
	return res, nil
}

func extractZip(archivePath, destDir string, opts ExtractOptions) (ExtractResult, error) {
	zr, err := zip.OpenReader(archivePath)
	if err != nil {
		return ExtractResult{}, fmt.Errorf("open zip archive: %w", err)
	}
	defer zr.Close()

	strip := opts.StripPrefix
	if strip == "" && opts.UnwrapSingleRoot {
		strip = detectSingleRootZip(zr.File)
	}

	absRoot, err := filepath.Abs(destDir)
	if err != nil {
		return ExtractResult{}, err
	}
	var res ExtractResult
	res.StripUsed = strip

	for _, f := range zr.File {
		res.Entries++
		if res.Entries > opts.MaxEntries {
			return res, fmt.Errorf("zip archive exceeds maximum entry limit (%d)", opts.MaxEntries)
		}
		rel, err := cleanEntryPath(f.Name)
		if err != nil {
			return res, err
		}
		if rel == "" {
			continue
		}
		rel, skip := applyStripPrefix(rel, strip)
		if skip {
			continue
		}
		targetPath, err := resolveSafeTarget(absRoot, rel)
		if err != nil {
			return res, err
		}
		mode := f.Mode()
		if f.FileInfo().IsDir() {
			if err := ensureSafeParentDirs(absRoot, targetPath); err != nil {
				return res, err
			}
			if err := os.MkdirAll(targetPath, safeDirMode(mode)); err != nil {
				return res, err
			}
			continue
		}
		if mode&os.ModeSymlink != 0 {
			rc, err := f.Open()
			if err != nil {
				return res, err
			}
			linkBytes, readErr := io.ReadAll(io.LimitReader(rc, 4096))
			_ = rc.Close()
			if readErr != nil {
				return res, readErr
			}
			linkTarget := string(linkBytes)
			if err := ensureSafeParentDirs(absRoot, filepath.Dir(targetPath)); err != nil {
				return res, err
			}
			if err := validateSymlinkTarget(absRoot, targetPath, linkTarget); err != nil {
				return res, err
			}
			_ = os.Remove(targetPath)
			if err := os.Symlink(linkTarget, targetPath); err != nil {
				return res, err
			}
			continue
		}

		if err := ensureSafeParentDirs(absRoot, filepath.Dir(targetPath)); err != nil {
			return res, err
		}
		if err := rejectExistingSymlink(targetPath); err != nil {
			return res, err
		}
		rc, err := f.Open()
		if err != nil {
			return res, err
		}
		remaining := opts.MaxTotalBytes - res.Bytes
		n, copyErr := writeBoundedFile(targetPath, rc, -1, remaining, safeFileMode(mode))
		closeErr := rc.Close()
		if copyErr != nil {
			return res, copyErr
		}
		if closeErr != nil {
			return res, closeErr
		}
		res.Bytes += n
	}
	return res, nil
}

func detectSingleRootZip(files []*zip.File) string {
	var common string
	for _, f := range files {
		rel, err := cleanEntryPath(f.Name)
		if err != nil || rel == "" {
			return ""
		}
		top, _, hasSlash := strings.Cut(rel, "/")
		if !hasSlash && !f.FileInfo().IsDir() {
			return ""
		}
		if common == "" {
			common = top
		} else if common != top {
			return ""
		}
	}
	return common
}

func cleanEntryPath(raw string) (string, error) {
	if strings.ContainsRune(raw, 0) {
		return "", errors.New("archive entry contains NUL byte")
	}
	if strings.Contains(raw, "\\") {
		return "", fmt.Errorf("archive entry %q contains backslash", raw)
	}
	if strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("archive entry %q must not be absolute", raw)
	}
	trimmed := strings.TrimPrefix(raw, "./")
	trimmed = strings.TrimRight(trimmed, "/")
	if trimmed == "" || trimmed == "." {
		return "", nil
	}
	if len(trimmed) >= 2 && trimmed[1] == ':' {
		return "", fmt.Errorf("archive entry %q must not contain drive prefix", raw)
	}
	parts := strings.Split(trimmed, "/")
	cleaned := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", fmt.Errorf("archive entry %q contains path traversal", raw)
		}
		if windowsReservedNameRe.MatchString(seg) {
			return "", fmt.Errorf("archive entry %q uses Windows reserved device name %q", raw, seg)
		}
		cleaned = append(cleaned, seg)
	}
	if len(cleaned) == 0 {
		return "", nil
	}
	return path.Join(cleaned...), nil
}

func applyStripPrefix(rel, stripPrefix string) (string, bool) {
	if stripPrefix == "" {
		return rel, false
	}
	prefix := strings.Trim(stripPrefix, "/")
	if rel == prefix {
		return "", true
	}
	if strings.HasPrefix(rel, prefix+"/") {
		return strings.TrimPrefix(rel, prefix+"/"), false
	}
	return rel, false
}

func resolveSafeTarget(absRoot, rel string) (string, error) {
	candidate := filepath.Join(absRoot, filepath.FromSlash(rel))
	if !isContainedWithin(absRoot, candidate) {
		return "", fmt.Errorf("archive entry %q escapes destination directory", rel)
	}
	return candidate, nil
}

func isContainedWithin(root, candidate string) bool {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	return rel == "." || filepath.IsLocal(rel)
}

func ensureSafeParentDirs(absRoot, dir string) error {
	if !isContainedWithin(absRoot, dir) {
		return fmt.Errorf("directory %q escapes destination", dir)
	}
	rel, err := filepath.Rel(absRoot, dir)
	if err != nil || rel == "." {
		return err
	}
	cur := absRoot
	for _, seg := range strings.Split(rel, string(filepath.Separator)) {
		cur = filepath.Join(cur, seg)
		info, statErr := os.Lstat(cur)
		if statErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("refusing to traverse symlink parent %q", cur)
			}
			if !info.IsDir() {
				return fmt.Errorf("non-directory parent %q blocks extraction", cur)
			}
			continue
		}
		if !errors.Is(statErr, os.ErrNotExist) {
			return statErr
		}
		if err := os.Mkdir(cur, 0o750); err != nil {
			return err
		}
	}
	return nil
}

func rejectExistingSymlink(targetPath string) error {
	info, err := os.Lstat(targetPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refusing to overwrite symlink %q", targetPath)
	}
	return nil
}

func validateSymlinkTarget(absRoot, linkPath, linkTarget string) error {
	if linkTarget == "" || strings.ContainsRune(linkTarget, 0) {
		return fmt.Errorf("invalid symlink target %q", linkTarget)
	}
	if filepath.IsAbs(linkTarget) || strings.HasPrefix(linkTarget, "/") || strings.Contains(linkTarget, "\\") {
		return fmt.Errorf("symlink %q points to absolute or unsafe path %q", linkPath, linkTarget)
	}
	resolved := filepath.Clean(filepath.Join(filepath.Dir(linkPath), filepath.FromSlash(linkTarget)))
	if !isContainedWithin(absRoot, resolved) {
		return fmt.Errorf("symlink %q target %q escapes extraction root", linkPath, linkTarget)
	}
	return nil
}

func writeBoundedFile(destPath string, src io.Reader, exactSize, maxRemaining int64, mode os.FileMode) (int64, error) {
	if maxRemaining < 0 {
		return 0, errors.New("archive exceeds maximum unpacked size")
	}
	f, err := os.OpenFile(destPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return 0, err
	}
	limited := io.LimitReader(src, maxRemaining+1)
	n, copyErr := io.Copy(f, limited)
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(destPath)
		return n, copyErr
	}
	if closeErr != nil {
		_ = os.Remove(destPath)
		return n, closeErr
	}
	if n > maxRemaining {
		_ = os.Remove(destPath)
		return n, errors.New("archive entry exceeds maximum unpacked size")
	}
	if exactSize >= 0 && n != exactSize {
		_ = os.Remove(destPath)
		return n, fmt.Errorf("archive entry truncated: expected %d bytes, got %d", exactSize, n)
	}
	return n, nil
}

func safeDirMode(m os.FileMode) os.FileMode {
	perm := m.Perm()
	if perm == 0 {
		return 0o755
	}
	return perm | 0o700
}

func safeFileMode(m os.FileMode) os.FileMode {
	perm := m.Perm()
	if perm == 0 {
		return 0o644
	}
	return perm | 0o600
}
