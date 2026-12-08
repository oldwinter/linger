module github.com/simplexai-labs/linger/apps/relay

go 1.26.0

toolchain go1.26.5

require (
	github.com/gorilla/websocket v1.5.4-0.20250319132907-e064f32e3674
	github.com/simplexai-labs/linger/secguard-go v0.0.0
	golang.org/x/crypto v0.53.0
	pgregory.net/rapid v1.3.0
)

replace github.com/simplexai-labs/linger/secguard-go => ../../packages/secguard-go

require (
	golang.org/x/net v0.55.0 // indirect
	golang.org/x/sys v0.46.0 // indirect
)
