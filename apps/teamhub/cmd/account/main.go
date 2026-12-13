// account is the operator entrypoint that creates the owner of a
// single-machine install and resets its password. It is never a product route.
package main

import (
	"context"
	"fmt"
	"io"
	"os"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
)

const usage = account.CLIUsage

func main() {
	if err := run(context.Background(), os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer) error {
	return account.RunCLI(ctx, args, stdin, stdout)
}
