package webaccess

import (
	"context"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

// Chromium ignores credentials in --proxy-server, and incognito windows
// cannot rely on an unpacked extension. Authenticate the local TCP peer
// against the daemon's live, isolated browser launches instead. Neither a
// copied command line nor another child of the daemon is sufficient.
var browserProfiles sync.Map // temporary profile directory -> proxy URL

func registerBrowserProfile(profile, proxyURL string) func() {
	browserProfiles.Store(profile, proxyURL)
	return func() { browserProfiles.Delete(profile) }
}

func managedBrowserArgs(args []string, proxyURL string) bool {
	if !slices.Contains(args, "--proxy-server="+proxyURL) {
		return false
	}
	for _, arg := range args {
		if dir, ok := strings.CutPrefix(arg, "--user-data-dir="); ok {
			registered, found := browserProfiles.Load(dir)
			return found && registered == proxyURL
		}
	}
	return false
}

type proxyPeer struct{ client, server int }

func managedProxyPeer(r *http.Request) bool {
	local, ok := r.Context().Value(http.LocalAddrContextKey).(*net.TCPAddr)
	if !ok {
		return false
	}
	remote, err := net.ResolveTCPAddr("tcp4", r.RemoteAddr)
	if err != nil || !remote.IP.IsLoopback() {
		return false
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	peer := proxyPeer{client: remote.Port, server: local.Port}
	args := peer.browserArgs(ctx)
	return managedBrowserArgs(args, "http://"+local.String())
}
