package main

import (
	"context"
	"os"
	"time"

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

func openLocalVaults(stateDir string) (*vaults.Service, error) {
	return vaults.NewService(vaults.ServiceOptions{StateDirectory: stateDir})
}

func startDaemonControlServer(
	stateDir string,
	controller ctrlserver.Controller,
	toolManager *ltools.Manager,
	localVaults *vaults.Service,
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
	if err := server.Start(); err != nil {
		return nil, err
	}
	return func() {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer closeCancel()
		_ = server.Close(closeCtx)
	}, nil
}
