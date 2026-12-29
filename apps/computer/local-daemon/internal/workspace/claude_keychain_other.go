//go:build !darwin

package workspace

import (
	"context"
	"time"
)

func readClaudeKeychain(context.Context, string) ([]byte, error) { return nil, nil }
func removeClaudeKeychain(context.Context, string) error         { return nil }
func captureClaudeKeychainBinary() string                        { return "" }
func withClaudeKeychainBinary(ctx context.Context, _ string) context.Context {
	return ctx
}
func claudeKeychainDetachedCleanupBudget() time.Duration { return 5 * time.Second }
