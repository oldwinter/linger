package app

import (
	"context"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

const (
	defaultDatabaseMaxConnections      int32 = 16
	defaultRiverDatabaseMaxConnections int32 = 6
)

// PostgreSQL releases a backend's catalog cache and plans only when the backend
// exits, so pooled connections are recycled instead of growing for hours.
const (
	defaultDatabaseMaxConnLifetime       = 10 * time.Minute
	defaultDatabaseMaxConnLifetimeJitter = 2 * time.Minute
	defaultDatabaseMaxConnIdleTime       = time.Minute
)

func openDatabasePool(ctx context.Context, cfg config.Config, tracer pgx.QueryTracer) (*pgxpool.Pool, error) {
	poolConfig, err := newDatabasePoolConfig(cfg, tracer)
	if err != nil {
		return nil, err
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

func openRiverDatabasePool(ctx context.Context, cfg config.Config, tracer pgx.QueryTracer) (*pgxpool.Pool, error) {
	poolConfig, err := newRiverDatabasePoolConfig(cfg, tracer)
	if err != nil {
		return nil, err
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

func newDatabasePoolConfig(cfg config.Config, tracer pgx.QueryTracer) (*pgxpool.Config, error) {
	connectionConfig, err := pgx.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	configured := func(name string) bool {
		_, ok := connectionConfig.RuntimeParams[name]
		return ok
	}

	poolConfig, err := pgxpool.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	if !configured("pool_max_conns") {
		poolConfig.MaxConns = defaultDatabaseMaxConnections
	}
	if !configured("pool_max_conn_lifetime") {
		poolConfig.MaxConnLifetime = defaultDatabaseMaxConnLifetime
	}
	if !configured("pool_max_conn_lifetime_jitter") {
		poolConfig.MaxConnLifetimeJitter = defaultDatabaseMaxConnLifetimeJitter
	}
	if !configured("pool_max_conn_idle_time") {
		poolConfig.MaxConnIdleTime = defaultDatabaseMaxConnIdleTime
	}
	// Named server-side statements would keep up to 512 plans per backend;
	// describing on the client keeps parameter typing without that memory.
	// pgx consumes default_query_exec_mode while parsing, so an explicit choice
	// is only visible in the connection string itself.
	if !strings.Contains(cfg.DatabaseURL, "default_query_exec_mode") {
		poolConfig.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheDescribe
	}
	poolConfig.ConnConfig.Tracer = tracer
	return poolConfig, nil
}

func newRiverDatabasePoolConfig(cfg config.Config, tracer pgx.QueryTracer) (*pgxpool.Config, error) {
	poolConfig, err := newDatabasePoolConfig(cfg, tracer)
	if err != nil {
		return nil, err
	}
	// River's control plane (LISTEN, Elector, BatchCompleter, Scheduler,
	// JobGetAvailable, DueNotifier) runs on its own bounded pool so saturated
	// HTTP/Runner queries cannot starve leadership heartbeats or completions,
	// while keeping total Postgres connections safely within embedded limits.
	poolConfig.MaxConns = defaultRiverDatabaseMaxConnections
	poolConfig.MinConns = 0
	return poolConfig, nil
}

func (a *App) closeRiverPool() {
	a.workerStartMu.Lock()
	riverPool := a.riverPool
	a.riverPool = nil
	a.workerStartMu.Unlock()
	if riverPool != nil {
		riverPool.Close()
	}
}
