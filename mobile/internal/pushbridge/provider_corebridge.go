//go:build corebridge

package pushbridge

import (
	"context"
	"errors"
)

type noopProvider struct{}

func (noopProvider) Configure(_ context.Context, _ FirebaseConfig) error {
	return errors.ErrUnsupported
}
func (noopProvider) Register(_ context.Context) (string, error) { return "", errors.ErrUnsupported }
func (noopProvider) OnToken(_ func(token string)) func()        { return func() {} }
func (noopProvider) OnMessage(_ func(data []byte)) func()       { return func() {} }
func (noopProvider) OnOpened(_ func(data []byte)) func()        { return func() {} }

func defaultProvider() Provider {
	return noopProvider{}
}
