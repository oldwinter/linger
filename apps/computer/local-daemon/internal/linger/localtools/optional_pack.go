package localtools

import (
	"errors"
	"log/slog"
	"path/filepath"
)

const managedBrowserPackUnavailableMessage = "the optional Computer Use / Browser capability pack is not installed; install it in Settings > Optional Capability Packs to enable managed browser tools"

// ErrManagedBrowserToolsNotInstalled reports that the optional Computer Use
// capability pack (providing managed browser automation tools) is not
// installed on this Computer (for example, on a Slim installation before the
// optional pack is installed).
var ErrManagedBrowserToolsNotInstalled = errors.New("BROWSER_UNAVAILABLE: " + managedBrowserPackUnavailableMessage)

func (m *Manager) hasConfiguredManagedBrowserPaths() bool {
	return m != nil && filepath.IsAbs(m.options.NodePath) && filepath.IsAbs(m.options.PlaywrightEntry)
}

// HasManagedBrowserTools reports whether this Manager has the managed browser
// tools (bundled Node.js runtime and Playwright MCP entrypoint from either an
// offline-full installation or the optional computer-use capability pack)
// available on disk.
func (m *Manager) HasManagedBrowserTools() bool {
	if !m.hasConfiguredManagedBrowserPaths() {
		return false
	}
	return isRegularFile(m.options.NodePath) && isRegularFile(m.options.PlaywrightEntry)
}

func (m *Manager) logBrowserToolsSkippedOnce() {
	m.browserToolsSkippedOnce.Do(func() {
		slog.Info("computer_tools.browser_tools_skipped",
			"reason", managedBrowserPackUnavailableMessage,
		)
	})
}

func managedBrowserPackNotRunStatus(err error) string {
	if errors.Is(err, ErrManagedBrowserToolsNotInstalled) {
		return "browser_pack_not_installed"
	}
	return ""
}

func (m *Manager) resolveUIQuickJSDirectory() (string, error) {
	if !filepath.IsAbs(m.options.NodePath) {
		return "", errors.New("managed UI JavaScript runtime is unavailable")
	}
	if !filepath.IsAbs(m.options.PlaywrightEntry) {
		return "", ErrManagedBrowserToolsNotInstalled
	}
	modules := filepath.Dir(filepath.Dir(filepath.Dir(m.options.PlaywrightEntry)))
	return filepath.Join(modules, "quickjs-wasi"), nil
}
