package selfupdate

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	updaterSource = "updater"
	updaterKind   = "app_update"

	// maxDecompressedArchiveBytes bounds total uncompressed bytes scanned when
	// extracting an installer script from a release .tar.gz archive so a tiny
	// gzip bomb cannot cause unbounded decompression work.
	maxDecompressedArchiveBytes int64 = 256 << 20
	// maxArchiveEntries caps the number of tar headers scanned before finding
	// the installer entry.
	maxArchiveEntries = 100_000

	updaterTLSHandshakeTimeout   = 15 * time.Second
	updaterResponseHeaderTimeout = 30 * time.Second
	updaterIdleConnTimeout       = 90 * time.Second
)

var (
	errArchiveEntryNotFound = errors.New("archive entry not found")
	errArchiveEntryInvalid  = errors.New("archive entry invalid")

	defaultUpdaterTransportOnce sync.Once
	sharedUpdaterTransport      *http.Transport

	// installerOwnedEnvKeys are stripped from the inherited process environment
	// before runInstaller appends authoritative stage parameters.
	installerOwnedEnvKeys = map[string]struct{}{
		"LINGER_COMPUTER_INSTALL_STAGE_ONLY": {},
		"LINGER_COMPUTER_DATA_DIR":           {},
		"LINGER_WEB_URL":                     {},
		"LINGER_COMPUTER_APP_SHA256":         {},
		"LINGER_COMPUTER_APP_ARCHIVE":        {},
		"LINGER_COMPUTER_DEPS_SHA256":        {},
		"LINGER_COMPUTER_DEPS_SIZE":          {},
	}
)

func defaultUpdaterTransport() *http.Transport {
	defaultUpdaterTransportOnce.Do(func() {
		tr := &http.Transport{
			Proxy:                 nil,
			TLSHandshakeTimeout:   updaterTLSHandshakeTimeout,
			ResponseHeaderTimeout: updaterResponseHeaderTimeout,
			IdleConnTimeout:       updaterIdleConnTimeout,
			MaxIdleConns:          16,
		}
		sharedUpdaterTransport = airgap.GuardTransportInPlace(tr, &networkactivity.Device, updaterSource, updaterKind)
	})
	return sharedUpdaterTransport
}

func defaultUpdaterClient() *http.Client {
	return &http.Client{Transport: defaultUpdaterTransport()}
}

// cloneBaseTransport produces a proxy-free, airgap-guarded transport without
// mutating base or panicking when http.DefaultTransport is wrapped.
func cloneBaseTransport(base http.RoundTripper) http.RoundTripper {
	switch tr := base.(type) {
	case nil:
		if dt, ok := http.DefaultTransport.(*http.Transport); ok && dt != nil {
			cloned := dt.Clone()
			cloned.Proxy = nil
			if cloned.ResponseHeaderTimeout == 0 {
				cloned.ResponseHeaderTimeout = updaterResponseHeaderTimeout
			}
			cloned.DialContext = airgap.WrapDialContext(cloned.DialContext, &networkactivity.Device, updaterSource, updaterKind)
			return cloned
		}
		return defaultUpdaterTransport().Clone()
	case *http.Transport:
		cloned := tr.Clone()
		cloned.Proxy = nil
		cloned.DialContext = airgap.WrapDialContext(cloned.DialContext, &networkactivity.Device, updaterSource, updaterKind)
		return cloned
	default:
		return base
	}
}

// enforceDownloadAirgap fails closed before any socket or custom RoundTripper
// call when Air-Gapped Mode rejects sourceURL.
func enforceDownloadAirgap(sourceURL *url.URL) error {
	if !airgap.Enabled() {
		return nil
	}
	if err := airgap.CheckURL(sourceURL.String()); err != nil {
		airgap.RecordBlocked(&networkactivity.Device, networkactivity.Scope{}, updaterSource, updaterKind, sourceURL.Hostname())
		return err
	}
	return nil
}

func sanitizedURLErrorTarget(u *url.URL) string {
	if u == nil {
		return "<invalid-url>"
	}
	return u.Scheme + "://" + u.Host + u.Path
}

// validateStageRequest checks all request fields before any filesystem or
// network work begins so malformed inputs cannot bypass digest verification or
// inject URL path segments or installer environment values.
func validateStageRequest(request StageRequest, checkInstallerSHA bool) error {
	if err := validateWebOrigin(request.WebOrigin); err != nil {
		return err
	}
	if strings.TrimSpace(request.Root) == "" {
		return errors.New("upgrade install root is empty")
	}
	if !releaseTargetPattern.MatchString(request.Target) ||
		!digestPattern.MatchString(request.App.SHA256) || request.App.Size <= 0 ||
		!digestPattern.MatchString(request.Deps.SHA256) || request.Deps.Size <= 0 {
		return errors.New("upgrade request is invalid")
	}
	if checkInstallerSHA && request.InstallerSHA256 != "" && !digestPattern.MatchString(request.InstallerSHA256) {
		return errors.New("windows installer sha256 is invalid")
	}
	return nil
}

type boundedDecompressReader struct {
	reader    io.Reader
	remaining int64
}

func (b *boundedDecompressReader) Read(p []byte) (int, error) {
	if b.remaining <= 0 {
		var probe [1]byte
		n, err := b.reader.Read(probe[:])
		if n > 0 {
			return 0, fmt.Errorf("%w: app archive exceeds decompressed size limit", errArchiveEntryInvalid)
		}
		if err != nil {
			return 0, err
		}
		return 0, io.EOF
	}
	if int64(len(p)) > b.remaining {
		p = p[:b.remaining]
	}
	n, err := b.reader.Read(p)
	b.remaining -= int64(n)
	return n, err
}

func extractArchiveEntryBounded(archive, targetEntry string, maxLen int64) ([]byte, error) {
	return scanReleaseArchive(archive, targetEntry, maxLen, maxDecompressedArchiveBytes)
}

// An empty targetEntry verifies a dependency archive without extracting a file.
func scanReleaseArchive(archive, targetEntry string, maxLen, budget int64) ([]byte, error) {
	if maxLen < 0 {
		return nil, fmt.Errorf("%w: negative size limit", errArchiveEntryInvalid)
	}
	file, err := os.Open(archive)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	source := bufio.NewReader(file)
	compressed, err := gzip.NewReader(source)
	if err != nil {
		return nil, err
	}
	defer func() { _ = compressed.Close() }()
	compressed.Multistream(false)
	bounded := &boundedDecompressReader{
		reader:    compressed,
		remaining: budget,
	}
	reader := tar.NewReader(bounded)
	var extracted []byte
	nextHeader := budget
	for entries := 0; ; entries++ {
		if entries >= maxArchiveEntries {
			return nil, fmt.Errorf("%w: app archive exceeds maximum entry count", errArchiveEntryInvalid)
		}
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			// archive/tar also returns EOF for missing end blocks. Require both
			// zero blocks, then drain through the gzip checksum before success.
			if nextHeader-bounded.remaining != 1024 || entries == 0 {
				return nil, fmt.Errorf("%w: incomplete tar archive", errArchiveEntryInvalid)
			}
			var padding, zeros [512]byte
			for {
				_, drainErr := io.ReadFull(bounded, padding[:])
				if drainErr == io.EOF {
					break
				}
				if drainErr != nil {
					return nil, drainErr
				}
				if !bytes.Equal(padding[:], zeros[:]) {
					return nil, fmt.Errorf("%w: trailing tar content", errArchiveEntryInvalid)
				}
			}
			if closeErr := compressed.Close(); closeErr != nil {
				return nil, closeErr
			}
			if _, err := source.Peek(1); err != io.EOF {
				return nil, fmt.Errorf("%w: trailing gzip content", errArchiveEntryInvalid)
			}
			if targetEntry != "" && extracted == nil {
				return nil, fmt.Errorf("%w: app archive has no %s", errArchiveEntryNotFound, targetEntry)
			}
			return extracted, nil
		}
		if err != nil {
			return nil, err
		}
		nextHeader = bounded.remaining - (header.Size+511)/512*512
		if targetEntry == "" {
			continue
		}
		if strings.TrimPrefix(header.Name, "./") != targetEntry {
			continue
		}
		if extracted != nil || header.Typeflag != tar.TypeReg || header.Size < 0 || header.Size > maxLen {
			return nil, fmt.Errorf("%w: %s is not a regular file within the size limit", errArchiveEntryInvalid, targetEntry)
		}
		data, err := io.ReadAll(io.LimitReader(reader, maxLen+1))
		if err != nil {
			return nil, err
		}
		if int64(len(data)) > maxLen {
			return nil, fmt.Errorf("%w: %s exceeds size limit", errArchiveEntryInvalid, targetEntry)
		}
		extracted = data
	}
}

func verifyStagedRegularFile(path, expectedSHA256 string, maxBytes int64) error {
	if !digestPattern.MatchString(expectedSHA256) {
		return errors.New("staged artifact has no verified digest")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxBytes {
		return fmt.Errorf("staged artifact %s is not a regular file within size limits", filepath.Base(path))
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	hash := sha256.New()
	written, err := io.Copy(hash, io.LimitReader(file, maxBytes+1))
	if err != nil {
		return err
	}
	if written <= 0 || written > maxBytes {
		return fmt.Errorf("staged artifact %s size changed before activation", filepath.Base(path))
	}
	actual := hex.EncodeToString(hash.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(actual), []byte(expectedSHA256)) != 1 {
		return fmt.Errorf("staged artifact %s digest changed before activation", filepath.Base(path))
	}
	return nil
}

func verifyStagedWindowsArtifacts(prepared *Prepared) error {
	if prepared == nil || strings.TrimSpace(prepared.directory) == "" {
		return errors.New("windows upgrade has no prepared staging directory")
	}
	scriptPath := filepath.Join(prepared.directory, windowsInstallerName)
	if err := verifyStagedWindowsInstaller(scriptPath, prepared.installerSHA256); err != nil {
		return err
	}
	req := prepared.request
	if !releaseTargetPattern.MatchString(req.Target) ||
		!digestPattern.MatchString(req.App.SHA256) || req.App.Size <= 0 ||
		!digestPattern.MatchString(req.Deps.SHA256) || req.Deps.Size <= 0 {
		return errors.New("prepared windows upgrade metadata is invalid")
	}
	appPath := filepath.Join(prepared.directory, "files", "app-"+req.Target+"-"+req.App.SHA256+".tar.gz")
	if err := verifyStagedRegularFile(appPath, req.App.SHA256, min(req.App.Size, maxAppArchiveLen)); err != nil {
		return err
	}
	depsPath := filepath.Join(prepared.directory, "files", "deps-"+req.Target+"-"+req.Deps.SHA256+".tar.gz")
	if err := verifyStagedRegularFile(depsPath, req.Deps.SHA256, min(req.Deps.Size, maxDepsArchiveLen)); err != nil {
		return err
	}
	return nil
}

func readFileTailBounded(path string, maxBytes int64) string {
	if maxBytes <= 0 {
		return ""
	}
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return ""
	}
	if info.Size() > maxBytes {
		if _, err := file.Seek(info.Size()-maxBytes, io.SeekStart); err != nil {
			return ""
		}
	}
	content, err := io.ReadAll(io.LimitReader(file, maxBytes))
	if err != nil {
		return ""
	}
	return string(content)
}

// isSafeBundleDaemon verifies that bundle and its daemon directory are real
// non-symlink directories under l.root and that the daemon binary is a real
// regular executable file that is not world-writable.
func isSafeBundleDaemon(l layout, bundle string) bool {
	if !bundlePattern.MatchString(bundle) {
		return false
	}
	bundleDir := filepath.Join(l.root, bundle)
	bundleInfo, err := os.Lstat(bundleDir)
	if err != nil || !bundleInfo.IsDir() || bundleInfo.Mode()&os.ModeSymlink != 0 {
		return false
	}
	daemonDir := filepath.Join(bundleDir, "daemon")
	daemonDirInfo, err := os.Lstat(daemonDir)
	if err != nil || !daemonDirInfo.IsDir() || daemonDirInfo.Mode()&os.ModeSymlink != 0 {
		return false
	}
	return isExecutableFile(l.daemonPath(bundle))
}

func buildInstallerEnv(base []string, mode string, request StageRequest, extra ...string) []string {
	result := make([]string, 0, len(base)+4+len(extra))
	for _, entry := range base {
		key, _, hasEq := strings.Cut(entry, "=")
		if hasEq {
			if _, owned := installerOwnedEnvKeys[key]; owned {
				continue
			}
		}
		result = append(result, entry)
	}
	result = append(result,
		"LINGER_COMPUTER_INSTALL_STAGE_ONLY="+mode,
		"LINGER_COMPUTER_DATA_DIR="+request.Root,
		"LINGER_WEB_URL="+request.WebOrigin,
		"LINGER_COMPUTER_APP_SHA256="+request.App.SHA256,
	)
	return append(result, extra...)
}
