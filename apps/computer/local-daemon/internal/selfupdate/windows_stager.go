package selfupdate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// windowsInstallerTimeout bounds how long the daemon waits for the
	// installer to stop it. Past it the installer keeps running; the daemon
	// only reopens admissions.
	windowsInstallerTimeout = 30 * time.Minute
	maxDepsArchiveLen       = 512 << 20
	windowsUpgradePrefix    = ".upgrade-"
	windowsInstallerName    = "linger-computer.ps1"
	windowsInstallerEntry   = "installer/linger-computer.ps1"
	windowsMetadataMarker   = "__LINGER_RELEASE_METADATA_BASE64__"
	windowsMetadataStart    = "FromBase64String('"
	maxSameOriginRedirects  = 5
)

var releaseTargetPattern = regexp.MustCompile(`^[a-z0-9]+-[a-z0-9]+$`)

// WindowsStager downloads both verified archives and renders the embedded
// PowerShell installer with the welcome's target and the deployment origin.
// Once the daemon is idle it runs that installer against the downloaded
// files: the installer stops this daemon, switches bundles, starts the new
// daemon, and when that daemon does not become ready it rolls back and
// records upgrade-failed.
type WindowsStager struct {
	HTTPClient *http.Client
	// Command builds the installer process; nil runs Windows PowerShell.
	Command func(script string) *exec.Cmd
}

type windowsArchive struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type windowsTargetFiles struct {
	App  windowsArchive `json:"app"`
	Deps windowsArchive `json:"deps"`
}

type windowsInstallerRelease struct {
	WebOrigin       string                        `json:"webOrigin"`
	DownloadBaseURL string                        `json:"downloadBaseUrl"`
	Targets         map[string]windowsTargetFiles `json:"targets"`
}

// Prepare downloads the installer and both archives into a new directory in
// the install root while the daemon keeps serving.
func (s WindowsStager) Prepare(ctx context.Context, request StageRequest) (*Prepared, error) {
	ctx, cancel := context.WithTimeout(ctx, stageTimeout)
	defer cancel()
	removeWindowsUpgrades(request.Root)
	directory, err := os.MkdirTemp(request.Root, windowsUpgradePrefix)
	if err != nil {
		return nil, &StageError{Stage: "install", Err: err}
	}
	prepared, err := s.prepare(ctx, request, directory)
	if err != nil {
		_ = os.RemoveAll(directory)
		return nil, err
	}
	return prepared, nil
}

func (s WindowsStager) client() *http.Client {
	if s.HTTPClient != nil {
		return s.HTTPClient
	}
	return defaultUpdaterClient()
}

func (s WindowsStager) prepare(ctx context.Context, request StageRequest, directory string) (*Prepared, error) {
	if err := validateStageRequest(request, true); err != nil {
		return nil, &StageError{Stage: "verify", Err: err}
	}

	// Download and verify both release archives against the welcome's SHA-256
	// digests first, using deterministic filenames derived from request.
	archives := []windowsDownload{
		{
			file: windowsArchive{
				File:   "deps-" + request.Target + "-" + request.Deps.SHA256 + ".tar.gz",
				SHA256: request.Deps.SHA256,
				Size:   request.Deps.Size,
			},
			limit: maxDepsArchiveLen,
		},
		{
			file: windowsArchive{
				File:   "app-" + request.Target + "-" + request.App.SHA256 + ".tar.gz",
				SHA256: request.App.SHA256,
				Size:   request.App.Size,
			},
			limit: maxAppArchiveLen,
		},
	}
	var appArchivePath string
	for _, archive := range archives {
		limit := min(archive.file.Size, archive.limit)
		destination := filepath.Join(directory, "files", archive.file.File)
		if err := os.MkdirAll(filepath.Dir(destination), 0o700); err != nil {
			return nil, &StageError{Stage: "install", Err: err}
		}
		if err := download(ctx, s.client(), request.WebOrigin+"/install/files/"+archive.file.File, destination, limit, archive.file.SHA256); err != nil {
			return nil, err
		}
		if strings.HasPrefix(archive.file.File, "app-") {
			appArchivePath = destination
		} else if _, err := scanReleaseArchive(destination, "", 0, maxDepsArchiveLen); err != nil {
			return nil, &StageError{Stage: "verify", Err: err}
		}
	}

	// Prefer extracting the PowerShell installer from the SHA-256-verified app
	// archive (matching Unix ScriptStager) when the archive embeds one. Only
	// fall back to /install/linger-computer.ps1 when the complete tar.gz parsed
	// cleanly with errArchiveEntryNotFound AND request.InstallerSHA256 pins the
	// expected script digest. Any corrupt/truncated archive, I/O error, or
	// unpinned fallback fails closed at the verify stage.
	script := filepath.Join(directory, windowsInstallerName)
	var content []byte
	if embedded, extractErr := extractArchiveEntry(appArchivePath, windowsInstallerEntry, maxInstallerLen); extractErr == nil {
		if request.InstallerSHA256 != "" && subtle.ConstantTimeCompare([]byte(sha256Hex(embedded)), []byte(request.InstallerSHA256)) != 1 {
			return nil, &StageError{Stage: "verify", Err: errors.New("embedded installer sha256 does not match target_release")}
		}
		// Embedding the final app digest into its own archive would be circular.
		// Bind the same metadata as node-services only after verifying the template.
		if bytes.Contains(embedded, []byte(windowsMetadataMarker)) {
			if bytes.Count(embedded, []byte(windowsMetadataMarker)) != 1 {
				return nil, &StageError{Stage: "verify", Err: errors.New("ambiguous installer metadata")}
			}
			metadata, err := json.Marshal(windowsInstallerRelease{
				WebOrigin: request.WebOrigin, DownloadBaseURL: request.WebOrigin + "/install",
				Targets: map[string]windowsTargetFiles{request.Target: {Deps: archives[0].file, App: archives[1].file}},
			})
			if err != nil {
				return nil, &StageError{Stage: "verify", Err: err}
			}
			embedded = bytes.Replace(embedded, []byte(windowsMetadataMarker), []byte(base64.StdEncoding.EncodeToString(metadata)), 1)
			if len(embedded) > maxInstallerLen {
				return nil, &StageError{Stage: "verify", Err: errors.New("rendered installer exceeds size limit")}
			}
		}
		if err := writeExclusivePrivateFile(script, embedded); err != nil {
			return nil, &StageError{Stage: "install", Err: err}
		}
		content = embedded
	} else if errors.Is(extractErr, errArchiveEntryNotFound) {
		if !digestPattern.MatchString(request.InstallerSHA256) {
			return nil, &StageError{Stage: "verify", Err: errors.New("windows installer network fallback requires a pinned installer sha256")}
		}
		if err := download(ctx, s.client(), request.WebOrigin+"/install/"+windowsInstallerName, script, maxInstallerLen, request.InstallerSHA256); err != nil {
			return nil, err
		}
		var readErr error
		content, readErr = os.ReadFile(script)
		if readErr != nil {
			return nil, &StageError{Stage: "verify", Err: readErr}
		}
	} else {
		return nil, &StageError{Stage: "verify", Err: extractErr}
	}

	if len(content) == 0 || bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
		return nil, &StageError{Stage: "verify", Err: errors.New("windows installer script is not valid UTF-8 text")}
	}
	if _, err := windowsInstallerArchives(string(content), request); err != nil {
		return nil, &StageError{Stage: "verify", Err: err}
	}
	return &Prepared{
		request:         request,
		directory:       directory,
		installerSHA256: sha256Hex(content),
	}, nil
}

type windowsDownload struct {
	file  windowsArchive
	limit int64
}

// windowsInstallerArchives reads the release the installer was rendered with
// and returns this target's archives, which must be the ones the welcome
// names.
func windowsInstallerArchives(script string, request StageRequest) ([]windowsDownload, error) {
	start := strings.Index(script, windowsMetadataStart)
	if start < 0 {
		return nil, errors.New("installer has no release metadata")
	}
	encoded := script[start+len(windowsMetadataStart):]
	end := strings.IndexByte(encoded, '\'')
	if end < 0 {
		return nil, errors.New("installer release metadata is unterminated")
	}
	decoded, err := base64.StdEncoding.DecodeString(encoded[:end])
	if err != nil {
		return nil, fmt.Errorf("installer release metadata is not base64: %w", err)
	}
	var release windowsInstallerRelease
	if err := json.Unmarshal(decoded, &release); err != nil {
		return nil, fmt.Errorf("installer release metadata is malformed: %w", err)
	}
	files, ok := release.Targets[request.Target]
	if !ok || files.App.SHA256 != request.App.SHA256 || files.App.Size != request.App.Size ||
		files.Deps.SHA256 != request.Deps.SHA256 || files.Deps.Size != request.Deps.Size {
		return nil, errors.New("installer release does not match target_release")
	}
	for kind, archive := range map[string]windowsArchive{"app": files.App, "deps": files.Deps} {
		if archive.File != kind+"-"+request.Target+"-"+archive.SHA256+".tar.gz" {
			return nil, errors.New("installer release names an unexpected " + kind + " archive")
		}
	}
	return []windowsDownload{{files.Deps, maxDepsArchiveLen}, {files.App, maxAppArchiveLen}}, nil
}

// Activate runs the installer against the downloaded files and waits for it
// to stop this daemon, which cancels ctx. The installer keeps running then.
// An installer that exits while the daemon still runs did not switch.
func (s WindowsStager) Activate(ctx context.Context, prepared *Prepared) error {
	if err := verifyStagedWindowsArtifacts(prepared); err != nil {
		if prepared != nil && strings.TrimSpace(prepared.directory) != "" {
			_ = os.RemoveAll(prepared.directory)
		}
		return &StageError{Stage: "verify", Err: err}
	}
	directory := prepared.directory
	scriptPath := filepath.Join(directory, windowsInstallerName)
	log, err := os.OpenFile(filepath.Join(directory, "installer.log"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return &StageError{Stage: "activate", Err: err}
	}
	defer func() { _ = log.Close() }()
	command, err := startInstaller(func() *exec.Cmd {
		command := s.command(scriptPath)
		command.Env = append(os.Environ(),
			"LINGER_COMPUTER_DATA_DIR="+prepared.request.Root,
			"LINGER_COMPUTER_DOWNLOAD_BASE_URL="+directory,
			"LINGER_WEB_URL="+prepared.request.WebOrigin,
		)
		command.Stdout = log
		command.Stderr = log
		return command
	})
	if err != nil {
		_ = log.Close()
		_ = os.RemoveAll(directory)
		return &StageError{Stage: "activate", Err: err}
	}
	done := make(chan error, 1)
	go func() { done <- command.Wait() }()
	timer := time.NewTimer(windowsInstallerTimeout)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return &StageError{Stage: "timeout", Err: errors.New("installer did not stop the daemon")}
	case err := <-done:
		_ = log.Close()
		tail := tailOf(filepath.Join(directory, "installer.log"))
		_ = os.RemoveAll(directory)
		if err == nil {
			return &StageError{Stage: "activate", OutputTail: tail, Err: errors.New("installer finished without replacing this daemon")}
		}
		exitCode := -1
		var exitError *exec.ExitError
		if errors.As(err, &exitError) {
			exitCode = exitError.ExitCode()
		}
		return &StageError{Stage: "install", ExitCode: exitCode, OutputTail: tail, Err: err}
	}
}

func (s WindowsStager) command(script string) *exec.Cmd {
	if s.Command != nil {
		return s.Command(script)
	}
	powershell := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	return exec.Command(powershell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script)
}

// removeWindowsUpgrades deletes directories earlier attempts left behind; the
// installer has finished with them once a daemon prepares again.
func removeWindowsUpgrades(root string) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), windowsUpgradePrefix) {
			_ = os.RemoveAll(filepath.Join(root, entry.Name()))
		}
	}
}

func tailOf(path string) string {
	return readFileTailBounded(path, outputTailBytes)
}

func sha256Hex(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

func writeExclusivePrivateFile(destination string, content []byte) error {
	file, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := file.Write(content); err != nil {
		_ = file.Close()
		return err
	}
	return file.Close()
}

func verifyStagedWindowsInstaller(scriptPath, expectedSHA256 string) error {
	if !digestPattern.MatchString(expectedSHA256) {
		return errors.New("staged windows installer has no verified digest")
	}
	info, err := os.Lstat(scriptPath)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxInstallerLen {
		return errors.New("staged windows installer is not a regular file within size limits")
	}
	content, err := os.ReadFile(scriptPath)
	if err != nil {
		return err
	}
	actual := sha256Hex(content)
	if subtle.ConstantTimeCompare([]byte(actual), []byte(expectedSHA256)) != 1 {
		return errors.New("staged windows installer digest changed before activation")
	}
	return nil
}

func sameURLOrigin(a, b *url.URL) bool {
	if a == nil || b == nil {
		return false
	}
	return strings.EqualFold(a.Scheme, b.Scheme) && strings.EqualFold(a.Host, b.Host)
}

func hardenedDownloadClient(base *http.Client, sourceURL *url.URL) *http.Client {
	var client http.Client
	if base != nil {
		client = *base
	}
	client.Transport = cloneBaseTransport(client.Transport)
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxSameOriginRedirects {
			return errors.New("too many redirects")
		}
		if req.URL == nil || req.URL.User != nil {
			return errors.New("redirect URL must not contain credentials")
		}
		if strings.EqualFold(sourceURL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
			return errors.New("redirect downgrade from https to http is not allowed")
		}
		if !sameURLOrigin(req.URL, sourceURL) {
			return errors.New("cross-origin redirect is not allowed")
		}
		return nil
	}
	return &client
}

// download writes source to destination. More than limit bytes, or another
// sha256 when one is given, fail verification. Ambient proxy env vars,
// HTTPS->HTTP downgrades, and cross-origin redirects are always blocked.
func download(ctx context.Context, client *http.Client, source, destination string, limit int64, digest string) error {
	if limit < 0 {
		return &StageError{Stage: "verify", Err: errors.New("download byte limit is negative")}
	}
	if digest != "" && !digestPattern.MatchString(digest) {
		return &StageError{Stage: "verify", Err: errors.New("download expected sha256 is invalid")}
	}
	sourceURL, err := url.Parse(source)
	if err != nil || sourceURL.Host == "" || sourceURL.User != nil {
		return &StageError{Stage: "download", Err: errors.New("download URL is invalid")}
	}
	originOnly := sourceURL.Scheme + "://" + sourceURL.Host
	if err := validateWebOrigin(originOnly); err != nil {
		return &StageError{Stage: "verify", Err: err}
	}
	if err := enforceDownloadAirgap(sourceURL); err != nil {
		return &StageError{Stage: "download", Err: err}
	}
	httpClient := hardenedDownloadClient(client, sourceURL)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, source, nil)
	if err != nil {
		return &StageError{Stage: "download", Err: err}
	}
	response, err := httpClient.Do(request)
	if err != nil {
		return &StageError{Stage: stageFor(ctx, "download"), Err: err}
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return &StageError{Stage: "download", Err: fmt.Errorf("%s returned HTTP %d", sanitizedURLErrorTarget(sourceURL), response.StatusCode)}
	}
	if response.ContentLength > limit {
		return &StageError{Stage: "verify", Err: fmt.Errorf("%s exceeds %d bytes", filepath.Base(destination), limit)}
	}
	file, err := os.OpenFile(destination, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return &StageError{Stage: "download", Err: err}
	}
	cleanup := true
	defer func() {
		_ = file.Close()
		if cleanup {
			_ = os.Remove(destination)
		}
	}()
	hash := sha256.New()
	written, err := io.Copy(io.MultiWriter(file, hash), io.LimitReader(response.Body, limit+1))
	if err != nil {
		return &StageError{Stage: stageFor(ctx, "download"), Err: err}
	}
	if written > limit {
		return &StageError{Stage: "verify", Err: fmt.Errorf("%s exceeds %d bytes", filepath.Base(destination), limit)}
	}
	if digest != "" {
		actual := hex.EncodeToString(hash.Sum(nil))
		if subtle.ConstantTimeCompare([]byte(actual), []byte(digest)) != 1 {
			return &StageError{Stage: "verify", Err: fmt.Errorf("%s sha256 does not match target_release", filepath.Base(destination))}
		}
	}
	if err := file.Close(); err != nil {
		return &StageError{Stage: "download", Err: err}
	}
	cleanup = false
	return nil
}
