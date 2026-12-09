//go:build !windows && !darwin

package control

import (
	"context"
	"errors"
)

func readDarwinProcessTable(context.Context) ([]processRecord, error) {
	return nil, errors.New("darwin process table is unavailable on this platform")
}
