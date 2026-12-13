package account

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

// CLIUsage documents the supported operator account subcommands and flags.
const CLIUsage = "usage: go run ./cmd/account create-owner|set-password --email EMAIL --password-stdin"

// RunCLI executes the operator account command (create-owner or set-password),
// reading the password from stdin and writing the outcome to stdout.
func RunCLI(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer) error {
	if len(args) == 0 || (args[0] != "create-owner" && args[0] != "set-password") {
		return errors.New(CLIUsage)
	}
	command := args[0]
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	email := flags.String("email", "", "Account email")
	passwordStdin := flags.Bool("password-stdin", false, "read the password from standard input")
	if err := flags.Parse(args[1:]); err != nil || flags.NArg() != 0 || *email == "" || !*passwordStdin {
		return errors.New(CLIUsage)
	}
	password, err := readCLIPassword(stdin)
	if err != nil {
		return err
	}
	migration, err := config.LoadMigration()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	pool, err := pgxpool.New(ctx, migration.DatabaseURL)
	if err != nil {
		return fmt.Errorf("connect to PostgreSQL: %w", err)
	}
	defer pool.Close()
	if command == "set-password" {
		if err := SetPassword(ctx, pool, *email, password); err != nil {
			return err
		}
		_, err := fmt.Fprintf(stdout, "Password updated for %s\n", *email)
		return err
	}
	created, err := CreateDeploymentOwner(ctx, pool, *email, password)
	if err != nil {
		return err
	}
	if created {
		_, err = fmt.Fprintf(stdout, "Created owner %s\n", *email)
	} else {
		_, err = fmt.Fprintf(stdout, "Owner %s already exists; password unchanged\n", *email)
	}
	return err
}

func readCLIPassword(stdin io.Reader) (string, error) {
	line, err := bufio.NewReader(io.LimitReader(stdin, 4096)).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", fmt.Errorf("read password: %w", err)
	}
	return strings.TrimRight(line, "\r\n"), nil
}
