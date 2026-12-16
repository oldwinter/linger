//go:build !windows

package localtools

import "errors"

var launchWindowsURL = func(string) error {
	return errors.New("Windows open_url is only available on Windows")
}
