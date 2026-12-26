package uiruntime

import "testing"

func TestTakeoverPaymentCardBounds(t *testing.T) {
	t.Parallel()

	detected := TakeoverPrivacyDecision{Sensitive: true, Reason: "payment_card_detected"}
	for _, tc := range []struct {
		name string
		text string
		want TakeoverPrivacyDecision
	}{
		{name: "ordinary text", text: "Inventory summary"},
		{name: "below minimum", text: "000000000018"},
		{name: "minimum", text: "0000000000018", want: detected},
		{name: "maximum with separators", text: "0000-0000 0000-0000 018", want: detected},
		{name: "above maximum", text: "00000000000000000018"},
		{name: "invalid checksum", text: "0000-0000 0000-0000 019"},
		{name: "later match", text: "0000000000019 and 0000000000018", want: detected},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := EvaluateTakeoverTextPrivacy(tc.text); got != tc.want {
				t.Fatalf("privacy decision = %+v, want %+v", got, tc.want)
			}
		})
	}
}
