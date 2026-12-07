//go:build !corebridge

package pushbridge

import (
	"context"

	"github.com/egoist/mygo/plugins/push"
)

// MyGoProvider adapts github.com/egoist/mygo/plugins/push (iOS APNs and
// Android Firebase Cloud Messaging) to Provider. On desktop preview platforms,
// Configure and Register cleanly report errors.ErrUnsupported.
type MyGoProvider struct{}

// Configure supplies Android Firebase Messaging credentials at runtime.
func (MyGoProvider) Configure(ctx context.Context, cfg FirebaseConfig) error {
	return push.Configure(ctx, push.Firebase{
		ProjectID: cfg.ProjectID,
		AppID:     cfg.AppID,
		APIKey:    cfg.APIKey,
		SenderID:  cfg.SenderID,
	})
}

// Register prompts for notification permission and acquires the OS push token.
func (MyGoProvider) Register(ctx context.Context) (string, error) {
	return push.Register(ctx)
}

// OnToken subscribes to OS push token refresh events.
func (MyGoProvider) OnToken(fn func(token string)) func() {
	return push.OnToken(fn)
}

// OnMessage subscribes to foreground push message delivery.
func (MyGoProvider) OnMessage(fn func(data []byte)) func() {
	return push.OnMessage(fn)
}

// OnOpened subscribes to notification tap launches and foreground opens.
func (MyGoProvider) OnOpened(fn func(data []byte)) func() {
	return push.OnOpened(fn)
}

func defaultProvider() Provider {
	return MyGoProvider{}
}
