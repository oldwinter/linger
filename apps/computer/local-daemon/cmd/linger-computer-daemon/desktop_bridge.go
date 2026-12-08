package main

import "time"

type desktopBridgeOptions struct {
	SocketPath        string
	TokenPath         string
	Identity          desktopIdentity
	StatusInterval    time.Duration
	OrphanTimeout     time.Duration
	PermissionTimeout time.Duration
	HandshakeTimeout  time.Duration
	Now               func() time.Time
}
