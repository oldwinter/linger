//go:build windows

package mcpproxy

import "os"

func openSpillInRootReadOnly(root *os.Root, name string) (*os.File, error) {
	return root.OpenFile(name, os.O_RDONLY, 0)
}
