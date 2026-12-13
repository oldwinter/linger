package lingercli

import (
	"context"
	"slices"
)

// Subcommand is a single top-level command registered in the linger CLI.
// Parallel lanes (such as recovery or airgap) implement this interface and
// register themselves in DefaultRegistry without touching unrelated commands.
type Subcommand interface {
	Name() string
	Summary() string
	Usage() string
	Run(ctx context.Context, rt *Runtime, args []string) int
}

// Registry holds top-level CLI subcommands in deterministic display order.
type Registry struct {
	order    []string
	commands map[string]Subcommand
}

// NewRegistry returns an empty subcommand registry.
func NewRegistry() *Registry {
	return &Registry{
		commands: make(map[string]Subcommand),
	}
}

// Register adds or replaces a subcommand by name.
func (r *Registry) Register(cmd Subcommand) {
	if cmd == nil || cmd.Name() == "" {
		return
	}
	name := cmd.Name()
	if _, exists := r.commands[name]; !exists {
		r.order = append(r.order, name)
	}
	r.commands[name] = cmd
}

// Lookup returns a registered subcommand by name.
func (r *Registry) Lookup(name string) (Subcommand, bool) {
	cmd, ok := r.commands[name]
	return cmd, ok
}

// All returns all registered subcommands in registration order.
func (r *Registry) All() []Subcommand {
	out := make([]Subcommand, 0, len(r.order))
	for _, name := range r.order {
		if cmd, ok := r.commands[name]; ok {
			out = append(out, cmd)
		}
	}
	return out
}

// Names returns registered subcommand names sorted alphabetically.
func (r *Registry) Names() []string {
	out := slices.Clone(r.order)
	slices.Sort(out)
	return out
}

// DefaultRegistry builds the standard linger CLI command tree, including the
// extensible airgap command aligned with #126 and keeping room for #125 recovery.
func DefaultRegistry() *Registry {
	reg := NewRegistry()
	reg.Register(&openCommand{})
	reg.Register(&askCommand{})
	reg.Register(&agentsCommand{})
	reg.Register(&vaultCommand{})
	reg.Register(&airgapCommand{})
	return reg
}
