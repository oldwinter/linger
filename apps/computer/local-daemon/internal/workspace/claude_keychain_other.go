//go:build !darwin

package workspace

import "context"

func readClaudeKeychain(context.Context, string) ([]byte, error) { return nil, nil }
func removeClaudeKeychain(context.Context, string) error         { return nil }
