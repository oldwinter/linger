//go:build !windows

package uiruntime

import "os"

func createPrivateHintsTempFile(root *os.Root, _ string, tmpName string) (*os.File, error) {
	tmp, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = root.Remove(tmpName)
		return nil, err
	}
	return tmp, nil
}

func isTransientHintsRenameError(error) bool {
	return false
}
