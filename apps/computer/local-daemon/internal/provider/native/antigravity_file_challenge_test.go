package native

import (
	"context"
	"errors"
	"testing"
)

func TestAntigravityPendingFileChallenge(t *testing.T) {
	t.Parallel()
	for _, failure := range []error{errors.New("unconfirmed shutdown"), context.Canceled} {
		first := AntigravityProbe{Stage: "shutdown", AuthenticationRequired: true}
		result, err := first.pendingFileChallenge(failure)
		if !errors.Is(err, failure) || result.AuthenticationRequired || !result.AccountIdentityInconclusive || result.FileRetry {
			t.Error("an incomplete challenge decided the file login")
		}
	}
}
