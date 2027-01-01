package localmodels

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

func atomicWriteYieldSignalFile(stateDir string, payload []byte) error {
	return atomicWriteYieldSignalFileContext(context.Background(), stateDir, payload)
}

func atomicWriteYieldSignalFileContext(ctx context.Context, stateDir string, payload []byte) error {
	dirRoot, err := openNonSymlinkYieldDirRoot(ctx, stateDir)
	if err != nil {
		return err
	}
	defer func() { _ = dirRoot.Close() }()
	if err := checkNonSymlinkSignalTargetInRoot(dirRoot); err != nil {
		return err
	}
	var nonce [12]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmpName := "." + MemoryArbiterSignalFilename + ".tmp-" + hex.EncodeToString(nonce[:])
	f, err := dirRoot.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	published := false
	defer func() {
		if !published {
			_ = dirRoot.Remove(tmpName)
		}
	}()
	if runtime.GOOS != "windows" {
		if chmodErr := f.Chmod(0o600); chmodErr != nil {
			_ = f.Close()
			return chmodErr
		}
	}
	_, writeErr := f.Write(payload)
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	if err := checkNonSymlinkSignalTargetInRoot(dirRoot); err != nil {
		return err
	}
	if err := dirRoot.Rename(tmpName, MemoryArbiterSignalFilename); err != nil {
		return err
	}
	published = true
	return nil
}

func openNonSymlinkYieldDirRoot(ctx context.Context, rawDir string) (*os.Root, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" || hasYieldASCIIControl(trimmed) {
		return nil, ErrSymlinkedYieldSignalPath
	}
	cleanDir := filepath.Clean(trimmed)
	if !filepath.IsAbs(cleanDir) {
		if filepath.VolumeName(cleanDir) != "" {
			return nil, ErrSymlinkedYieldSignalPath
		}
		absDir, err := filepath.Abs(cleanDir)
		if err != nil {
			return nil, err
		}
		cleanDir = filepath.Clean(absDir)
	}
	if runtime.GOOS == "darwin" && (strings.HasPrefix(cleanDir, "/tmp/") || strings.HasPrefix(cleanDir, "/var/")) {
		cleanDir = "/private" + cleanDir
	}
	anchor := filepath.VolumeName(cleanDir) + string(filepath.Separator)
	if !strings.HasPrefix(cleanDir, anchor) {
		return nil, ErrSymlinkedYieldSignalPath
	}
	var segments []string
	if rel := strings.TrimPrefix(cleanDir, anchor); rel != "" {
		segments = strings.Split(rel, string(filepath.Separator))
		for _, seg := range segments {
			if seg == "" || seg == "." || seg == ".." {
				return nil, ErrSymlinkedYieldSignalPath
			}
		}
	}
	anchorInfo, err := os.Lstat(anchor)
	if err != nil {
		return nil, err
	}
	if anchorInfo.Mode()&os.ModeSymlink != 0 || !anchorInfo.IsDir() {
		return nil, ErrSymlinkedYieldSignalPath
	}
	curRoot, openErr := os.OpenRoot(anchor)
	if openErr != nil && !errors.Is(openErr, os.ErrPermission) {
		return nil, openErr
	}
	prefix := anchor
	for _, seg := range segments {
		if ctx != nil && ctx.Err() != nil {
			if curRoot != nil {
				_ = curRoot.Close()
			}
			return nil, ctx.Err()
		}
		if curRoot == nil {
			prefix = filepath.Join(prefix, seg)
			info, statErr := os.Lstat(prefix)
			if statErr != nil {
				return nil, statErr
			}
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				return nil, ErrSymlinkedYieldSignalPath
			}
			curRoot, openErr = os.OpenRoot(prefix)
			if openErr != nil {
				if errors.Is(openErr, os.ErrPermission) {
					continue
				}
				return nil, openErr
			}
			if !verifyPinnedPrefixRoot(curRoot, prefix) {
				_ = curRoot.Close()
				return nil, ErrSymlinkedYieldSignalPath
			}
			continue
		}
		nextRoot, stepErr := stepYieldDirRoot(curRoot, seg)
		_ = curRoot.Close()
		if stepErr != nil {
			return nil, stepErr
		}
		curRoot = nextRoot
	}
	if curRoot == nil {
		return nil, openErr
	}
	return curRoot, nil
}

func verifyPinnedPrefixRoot(root *os.Root, prefix string) bool {
	dotInfo, dotErr := root.Lstat(".")
	afterInfo, afterErr := os.Lstat(prefix)
	realPrefix, realErr := filepath.EvalSymlinks(prefix)
	if dotErr != nil || afterErr != nil || realErr != nil || afterInfo.Mode()&os.ModeSymlink != 0 || !afterInfo.IsDir() || !os.SameFile(dotInfo, afterInfo) {
		return false
	}
	cleanReal := filepath.Clean(realPrefix)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(cleanReal, prefix)
	}
	return cleanReal == prefix
}

func stepYieldDirRoot(curRoot *os.Root, seg string) (*os.Root, error) {
	info, err := curRoot.Lstat(seg)
	if os.IsNotExist(err) {
		if mkErr := curRoot.Mkdir(seg, 0o700); mkErr != nil && !os.IsExist(mkErr) {
			return nil, classifyYieldRootErr(curRoot, seg, mkErr)
		}
		info, err = curRoot.Lstat(seg)
	}
	if err != nil {
		return nil, classifyYieldRootErr(curRoot, seg, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, ErrSymlinkedYieldSignalPath
	}
	nextRoot, err := curRoot.OpenRoot(seg)
	if err != nil {
		return nil, classifyYieldRootErr(curRoot, seg, err)
	}
	dotInfo, dotErr := nextRoot.Lstat(".")
	afterInfo, afterErr := curRoot.Lstat(seg)
	if dotErr != nil || afterErr != nil || afterInfo.Mode()&os.ModeSymlink != 0 || !afterInfo.IsDir() || !os.SameFile(dotInfo, afterInfo) {
		_ = nextRoot.Close()
		return nil, ErrSymlinkedYieldSignalPath
	}
	return nextRoot, nil
}

func classifyYieldRootErr(curRoot *os.Root, seg string, err error) error {
	if err == nil {
		return nil
	}
	if info, statErr := curRoot.Lstat(seg); statErr == nil && (info.Mode()&os.ModeSymlink != 0 || !info.IsDir()) {
		return ErrSymlinkedYieldSignalPath
	}
	return err
}

func checkNonSymlinkSignalTargetInRoot(dirRoot *os.Root) error {
	info, err := dirRoot.Lstat(MemoryArbiterSignalFilename)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if err == nil && (info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular()) {
		return ErrSymlinkedYieldSignalPath
	}
	return nil
}

func resolveMemoryArbiterSignalDir(computerStateDir string, lookup func(string) string) string {
	if lookup != nil {
		for _, k := range []string{"LINGER_OMLX_DESCRIPTOR_FILE", "MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE", "OMLX_RUNTIME_DESCRIPTOR_FILE"} {
			if d := strings.TrimSpace(lookup(k)); d != "" && !hasYieldASCIIControl(d) {
				return filepath.Dir(filepath.Clean(d))
			}
		}
		if d := strings.TrimSpace(lookup("LOCALMODELS_STATE_DIR")); d != "" && !hasYieldASCIIControl(d) {
			return filepath.Clean(d)
		}
	}
	comp := strings.TrimSpace(computerStateDir)
	if comp == "" && lookup != nil {
		comp = strings.TrimSpace(lookup("LINGER_COMPUTER_STATE_DIR"))
	}
	if comp != "" && !hasYieldASCIIControl(comp) {
		return filepath.Join(filepath.Clean(comp), "local-models")
	}
	return ""
}

func hasYieldASCIIControl(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return r <= 0x1f || r == 0x7f }) >= 0
}

func isPrintableASCII(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return r < 0x20 || r >= 0x7f }) < 0
}

func normalizeYieldEntry(strategy MemoryArbiterYieldStrategy, reason string) (MemoryArbiterYieldStrategy, string) {
	if s := strings.TrimSpace(string(strategy)); strings.EqualFold(s, string(MemoryArbiterStrategyExclusive)) || strings.EqualFold(s, "exclusive") {
		return MemoryArbiterStrategyExclusive, sanitizeYieldReason(reason, reasonExclusiveLease)
	}
	return MemoryArbiterStrategySoftYield, sanitizeYieldReason(reason, reasonSoftYield)
}

func sanitizeYieldReason(raw, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxYieldReasonLength ||
		trimmed == "__proto__" || trimmed == "constructor" || trimmed == "prototype" ||
		!isPrintableASCII(trimmed) {
		return fallback
	}
	return trimmed
}
