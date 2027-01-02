//go:build windows

package main

import (
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/winupdate"
)

func defaultCliValidationDeps() cliValidationDeps {
	return cliValidationDeps{
		isDirNoReparse:        winupdate.IsDirectoryNoReparse,
		readPointer:           winupdate.ReadPointerNoReparse,
		validateVersionTarget: winupdate.ValidateCliDaemonTargetNoReparse,
		validateFlatTarget:    winupdate.ValidateFlatCliDaemonNoReparse,
	}
}
