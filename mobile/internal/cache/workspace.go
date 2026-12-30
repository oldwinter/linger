package cache

import "context"

// OpenWorkspace applies a session check at the storage boundary too. Handles
// captured before a lock or a switch cannot read, enqueue, acknowledge or
// clear rows after the issuing session loses access.
func OpenWorkspace(ctx context.Context, path, tenant string, opener Opener, current func(context.Context) bool) (*Store, error) {
	if !current(ctx) {
		return nil, context.Canceled
	}
	cs, err := OpenWith(ctx, path, opener)
	if err != nil {
		return nil, err
	}
	cs.workspaceTenant = &tenant
	cs.db = workspaceDB{cs.db, current}
	return cs, nil
}

type workspaceDB struct {
	DB
	current func(context.Context) bool
}

func (d workspaceDB) Query(ctx context.Context, sql string, args ...any) (Rows, error) {
	if !d.current(ctx) {
		return Rows{}, context.Canceled
	}
	rows, err := d.DB.Query(ctx, sql, args...)
	if !d.current(ctx) {
		return Rows{}, context.Canceled
	}
	return rows, err
}
func (d workspaceDB) Execute(ctx context.Context, sql string, args ...any) error {
	if !d.current(ctx) {
		return context.Canceled
	}
	return d.DB.Execute(ctx, sql, args...)
}
func (d workspaceDB) Transaction(ctx context.Context, stmts []Statement) error {
	if !d.current(ctx) {
		return context.Canceled
	}
	return d.DB.Transaction(ctx, stmts)
}

func (d workspaceDB) runTx(ctx context.Context, fn func(tx txSession) error) error {
	if !d.current(ctx) {
		return context.Canceled
	}
	runner, ok := d.DB.(txRunner)
	if !ok {
		return runBufferedTx(ctx, d, fn)
	}
	return runner.runTx(ctx, func(tx txSession) error {
		if !d.current(ctx) {
			return context.Canceled
		}
		if err := fn(workspaceTx{tx: tx, current: d.current}); err != nil {
			return err
		}
		if !d.current(ctx) {
			return context.Canceled
		}
		return nil
	})
}

type workspaceTx struct {
	tx      txSession
	current func(context.Context) bool
}

func (t workspaceTx) Query(ctx context.Context, sql string, args ...any) (Rows, error) {
	if !t.current(ctx) {
		return Rows{}, context.Canceled
	}
	rows, err := t.tx.Query(ctx, sql, args...)
	if !t.current(ctx) {
		return Rows{}, context.Canceled
	}
	return rows, err
}

func (t workspaceTx) Execute(ctx context.Context, sql string, args ...any) error {
	if !t.current(ctx) {
		return context.Canceled
	}
	return t.tx.Execute(ctx, sql, args...)
}
