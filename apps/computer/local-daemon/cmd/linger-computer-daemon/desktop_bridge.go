package main

import "time"

type desktopBridgeOptions struct {
	SocketPath        string
	Identity          desktopIdentity
	StatusInterval    time.Duration
	OrphanTimeout     time.Duration
	PermissionTimeout time.Duration
	Now               func() time.Time
}
