package externalsource

import (
	"errors"
	"testing"
)

func TestSetDefaultWritePolicyValidatesInput(t *testing.T) {
	t.Parallel()
	svc := &Service{}
	for name, tc := range map[string]struct {
		accountID    string
		connectionID string
		policy       string
	}{
		"missing account":    {connectionID: "conn_1", policy: WritePolicyAuto},
		"missing connection": {accountID: "acct_1", policy: WritePolicyAuto},
		"empty policy":       {accountID: "acct_1", connectionID: "conn_1", policy: ""},
		"unknown policy":     {accountID: "acct_1", connectionID: "conn_1", policy: "allow_everything"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if _, err := svc.SetDefaultWritePolicy(t.Context(), tc.accountID, tc.connectionID, tc.policy, false); !errors.Is(err, ErrInvalid) {
				t.Fatalf("SetDefaultWritePolicy(%+v) error = %v, want ErrInvalid", tc, err)
			}
		})
	}
}
