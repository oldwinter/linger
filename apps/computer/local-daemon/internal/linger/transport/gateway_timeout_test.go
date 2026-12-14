package transport

import (
	"testing"
	"time"
)

func TestResolveGatewayReadTimeoutLoopbackVsRemote(t *testing.T) {
	cases := []struct {
		name       string
		configured time.Duration
		host       string
		want       time.Duration
	}{
		{name: "ipv4 loopback", host: "127.0.0.1", want: defaultLoopbackReadTimeout},
		{name: "ipv6 loopback", host: "::1", want: defaultLoopbackReadTimeout},
		{name: "localhost", host: "localhost", want: defaultLoopbackReadTimeout},
		{name: "localhost mixed case", host: "LOCALHOST", want: defaultLoopbackReadTimeout},
		{name: "remote hostname", host: "gateway.linger.example", want: defaultReadTimeout},
		{name: "remote ip", host: "10.0.0.12", want: defaultReadTimeout},
		{name: "explicit override on loopback", configured: 15 * time.Second, host: "127.0.0.1", want: 15 * time.Second},
		{name: "explicit override on remote", configured: 45 * time.Second, host: "gateway.linger.example", want: 45 * time.Second},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := resolveGatewayReadTimeout(tc.configured, tc.host); got != tc.want {
				t.Fatalf("resolveGatewayReadTimeout(%v, %q) = %v, want %v", tc.configured, tc.host, got, tc.want)
			}
		})
	}
}
