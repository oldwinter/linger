//go:build !windows

package localtools

func windowsWindowTitleOS(int64) string {
	return ""
}
