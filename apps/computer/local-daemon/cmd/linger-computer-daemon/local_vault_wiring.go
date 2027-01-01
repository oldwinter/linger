package main

import (
	"bytes"
	"context"
	"net/http"
	"os"
	"time"

	credvault "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/credentialvault"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/fileorganizer"
	ctrlserver "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	ltools "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	cli "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/lingercli"
	vaults "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localvault"
)

// maybeDispatchLocalCLI handles multi-call invocation when this binary is run
// through a `linger` / `lingerx` symlink or with the explicit `cli` subcommand.
func maybeDispatchLocalCLI() {
	if cli.ShouldDispatchArgv0(os.Args[0]) {
		os.Exit(cli.RunMain(os.Args[1:]))
	}
	if len(os.Args) >= 2 && os.Args[1] == "cli" {
		os.Exit(cli.RunMain(os.Args[2:]))
	}
}

func (c *controlController) MCPBaselineHandler() http.Handler {
	if c == nil || c.daemon == nil {
		return nil
	}
	return c.daemon.MCPToolsBaselineHTTPHandler()
}

func maybeDispatchFileOrganizer() {
	if len(os.Args) == 2 && os.Args[1] == "file-organizer" {
		os.Exit(fileorganizer.Run(os.Stdin, os.Stdout))
	}
}

func openDaemonVaults(stateDir string, allowHeadlessPrivateFSFallback ...bool) (*vaults.Service, *credvault.Service, func() error, error) {
	localVaults, err := vaults.NewService(vaults.ServiceOptions{StateDirectory: stateDir})
	if err != nil {
		return nil, nil, nil, err
	}
	allowFallback := len(allowHeadlessPrivateFSFallback) > 0 && allowHeadlessPrivateFSFallback[0]
	credentialVault, err := credvault.NewService(credvault.ServiceOptions{
		StateDirectory:         stateDir,
		AllowPrivateFSFallback: allowFallback,
	})
	if err != nil {
		_ = localVaults.Close()
		return nil, nil, nil, err
	}
	return localVaults, credentialVault, func() error {
		credentialVault.Close()
		return localVaults.Close()
	}, nil
}

func startDaemonControlServer(
	stateDir string,
	controller ctrlserver.Controller,
	toolManager *ltools.Manager,
	localVaults *vaults.Service,
	credentialVault *credvault.Service,
	resourceHandler http.Handler,
	storageHandler http.Handler,
	unifiedGatewayHandler http.Handler,
	localModelsHandlers ...http.Handler,
) (func(), error) {
	server, err := ctrlserver.New(stateDir, controller)
	if err != nil {
		return nil, err
	}
	if toolManager != nil {
		if handler := toolManager.BrowserBridgeHandler(); handler != nil {
			server.SetBrowserBridge(handler)
		}
		if handler := toolManager.OpenKitchenHTTPHandler(); handler != nil {
			server.SetOpenKitchenHandler(handler)
		}
	}
	if localVaults != nil {
		server.SetVaultHandler(localVaults.HTTPHandler())
	}
	if credentialVault != nil {
		server.SetCredentialVaultHandler(credentialVault.HTTPHandler())
	}
	if resourceHandler != nil {
		server.SetResourceManagerHandler(resourceHandler)
	}
	if storageHandler != nil {
		server.SetStorageManagerHandler(storageHandler)
	}
	if unifiedGatewayHandler != nil {
		server.SetUnifiedGatewayHandler(unifiedGatewayHandler)
	}
	if combined := combineLocalModelsHandlers(localModelsHandlers); combined != nil {
		server.SetLocalModelsHandler(combined)
	}
	if mcpBaselineProvider, ok := controller.(interface{ MCPBaselineHandler() http.Handler }); ok {
		if handler := mcpBaselineProvider.MCPBaselineHandler(); handler != nil {
			server.SetMCPBaselineHandler(handler)
		}
	}
	if err := server.Start(); err != nil {
		return nil, err
	}
	return func() {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer closeCancel()
		_ = server.Close(closeCtx)
	}, nil
}

// bufferedResponseWriter captures a handler response so a chain of
// local-models handlers can fall through on 404 without committing headers
// to the real connection.
type bufferedResponseWriter struct {
	header http.Header
	body   bytes.Buffer
	status int
}

func newBufferedResponseWriter() *bufferedResponseWriter {
	return &bufferedResponseWriter{header: make(http.Header), status: http.StatusOK}
}

func (b *bufferedResponseWriter) Header() http.Header { return b.header }

func (b *bufferedResponseWriter) WriteHeader(status int) { b.status = status }

func (b *bufferedResponseWriter) Write(data []byte) (int, error) { return b.body.Write(data) }

func (b *bufferedResponseWriter) flushTo(w http.ResponseWriter) {
	for key, values := range b.header {
		for _, value := range values {
			w.Header().Add(key, value)
		}
	}
	w.WriteHeader(b.status)
	_, _ = w.Write(b.body.Bytes())
}

// combineLocalModelsHandlers mounts every supplied local-models handler
// behind one control-socket handler. A 404 from one handler falls through to
// the next, so no endpoint group can be silently dropped by wiring order.
func combineLocalModelsHandlers(handlers []http.Handler) http.Handler {
	var live []http.Handler
	for _, handler := range handlers {
		if handler != nil {
			live = append(live, handler)
		}
	}
	if len(live) == 0 {
		return nil
	}
	if len(live) == 1 {
		return live[0]
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var last *bufferedResponseWriter
		for _, handler := range live {
			buffered := newBufferedResponseWriter()
			handler.ServeHTTP(buffered, r)
			last = buffered
			if buffered.status != http.StatusNotFound {
				buffered.flushTo(w)
				return
			}
		}
		if last != nil {
			last.flushTo(w)
		}
	})
}
