package externalsource

import (
	"context"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

// managedAuthScheme is the auth scheme of a curated app's Composio-managed
// auth config.
const managedAuthScheme = "OAUTH2"

// appAuth returns the auth config scheme of a curated app and whether
// Composio manages it. A custom config carries no credentials: its connect
// link collects whatever the user provides.
func appAuth(appKey string) (scheme string, managed bool) {
	index := slices.IndexFunc(curatedApps, func(app ExternalApp) bool { return app.Key == appKey })
	if index >= 0 && curatedApps[index].customAuthScheme != "" {
		return curatedApps[index].customAuthScheme, false
	}
	return managedAuthScheme, true
}

type managedCatalog struct {
	client *composio.Client
	// keyFromEnvironment is fixed at start; otherwise the key is the one saved
	// in composio_settings, sealed by keyBox and loaded once at start.
	keyFromEnvironment bool
	keyBox             *secretbox.Box
	// authConfigs caches each toolkit's auth config ID for the current key;
	// authFlights deduplicate concurrent find-or-create calls per toolkit while
	// respecting caller cancellation and holding no database connection. A key
	// change clears the cache and bumps authKeyGeneration, so a lookup that
	// started with the previous key is not cached.
	authMu            sync.Mutex
	authConfigs       map[string]string
	authFlights       map[string]*authConfigFlight
	authKeyGeneration int
}

type authConfigFlight struct {
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	id      string
	err     error
}

// ConfigureManagedApps runs before workers start. Without it, or while the
// client has no API key, TeamHub has no connected apps: every app is
// unavailable and every connection operation that calls Composio fails as
// unavailable. keyBox is nil when the deployment cannot save a key.
func (s *Service) ConfigureManagedApps(ctx context.Context, client *composio.Client, keyBox *secretbox.Box) error {
	if client == nil {
		return ErrInvalid
	}
	s.managed = &managedCatalog{
		client: client, keyFromEnvironment: client.Configured(), keyBox: keyBox,
		authConfigs: map[string]string{}, authFlights: map[string]*authConfigFlight{},
	}
	client.SetConnectionAuthority(s.resolveUpstreamBinding)
	// TeamHub runs as a single instance, so the instance that saves a key
	// updates its own client and the saved key never needs a reload. A key
	// that cannot be read leaves apps unavailable until it is saved again.
	if err := s.loadManagedKey(ctx); err != nil {
		s.logger.Error("load Composio API key", "error", err)
	}
	return nil
}

func (s *Service) resolveUpstreamBinding(ctx context.Context, upstreamID string) (composio.ConnectionBinding, error) {
	var binding composio.ConnectionBinding
	if s.managed == nil {
		return binding, composio.ErrConnectionScope
	}
	err := s.pool.QueryRow(ctx, `SELECT user_id,toolkit_slug,auth_config_id FROM external_connection_upstreams WHERE upstream_id=$1`, upstreamID).Scan(&binding.UserID, &binding.ToolkitSlug, &binding.AuthConfigID)
	if errors.Is(err, pgx.ErrNoRows) {
		return binding, composio.ErrConnectionScope
	}
	return binding, err
}

// ensureAuthConfig returns the auth config every connection of appKey uses,
// finding it in Composio by its stable name or creating it on first use.
// Concurrent lookups for the same toolkit share one in-flight call without
// holding a database connection, and each waiter honors ctx.Done(). A create
// whose result is unknown is not cached: the next call finds it by name, or
// creates it again, which at worst leaves an unused duplicate in Composio.
func (s *Service) ensureAuthConfig(ctx context.Context, appKey string) (string, error) {
	toolkit := toolkitForApp(appKey)
	scheme, managed := appAuth(appKey)
	catalog := s.managed
	catalog.authMu.Lock()
	if id := catalog.authConfigs[toolkit]; id != "" {
		catalog.authMu.Unlock()
		return id, nil
	}
	if err := ctx.Err(); err != nil {
		catalog.authMu.Unlock()
		return "", err
	}
	if catalog.authConfigs == nil {
		catalog.authConfigs = map[string]string{}
	}
	if catalog.authFlights == nil {
		catalog.authFlights = map[string]*authConfigFlight{}
	}
	flight := catalog.authFlights[toolkit]
	if flight == nil {
		sharedCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 45*time.Second)
		generation := catalog.authKeyGeneration
		client := catalog.client
		flight = &authConfigFlight{done: make(chan struct{}), cancel: cancel}
		catalog.authFlights[toolkit] = flight
		go func() {
			defer cancel()
			id, err := lookupOrCreateAuthConfig(sharedCtx, client, toolkit, scheme, managed)
			catalog.authMu.Lock()
			if err == nil {
				if generation != catalog.authKeyGeneration {
					id, err = "", errors.Join(ErrUnavailable, errors.New("the Composio API key changed during the lookup"))
				} else {
					catalog.authConfigs[toolkit] = id
				}
			}
			flight.id, flight.err = id, err
			if catalog.authFlights[toolkit] == flight {
				delete(catalog.authFlights, toolkit)
			}
			close(flight.done)
			catalog.authMu.Unlock()
		}()
	}
	flight.waiters++
	catalog.authMu.Unlock()

	defer func() {
		catalog.authMu.Lock()
		flight.waiters--
		if flight.waiters == 0 {
			if catalog.authFlights[toolkit] == flight {
				delete(catalog.authFlights, toolkit)
			}
			flight.cancel()
		}
		catalog.authMu.Unlock()
	}()

	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-flight.done:
		return flight.id, flight.err
	}
}

func lookupOrCreateAuthConfig(ctx context.Context, client *composio.Client, toolkit, scheme string, managed bool) (string, error) {
	name := client.AuthConfigName(toolkit, scheme)
	remote, found, err := client.FindAuthConfig(ctx, toolkit, name, scheme, managed)
	if err != nil {
		return "", err
	}
	if found {
		return remote.ID, nil
	}
	remote, err = client.CreateAuthConfig(ctx, toolkit, name, scheme, managed)
	if err != nil {
		// Composio refused the creation outright, so the app is unavailable.
		if code, ok := composio.ErrorStatus(err); ok && code >= 400 && code < 500 && code != 408 && code != 409 && code != 429 {
			return "", errors.Join(ErrUnavailable, err)
		}
		return "", err
	}
	return remote.ID, nil
}

// setManagedKey switches the client to key. Auth config IDs found with the
// previous key belong to another Composio project.
func (s *Service) setManagedKey(key string) {
	s.managed.client.SetAPIKey(key)
	s.managed.authMu.Lock()
	s.managed.authConfigs = map[string]string{}
	s.managed.authFlights = map[string]*authConfigFlight{}
	s.managed.authKeyGeneration++
	s.managed.authMu.Unlock()
}

func (s *Service) createManagedLink(ctx context.Context, accountID, configID string) (composio.Link, error) {
	return s.managed.client.CreateConnectionLink(ctx, configID, accountID)
}

func (s *Service) recordManagedUpstreamTx(ctx context.Context, tx pgx.Tx, accountID, toolkit string, link composio.Link) error {
	_, err := tx.Exec(ctx, `INSERT INTO external_connection_upstreams(upstream_id,account_id,user_id,toolkit_slug,auth_config_id) VALUES($1,$2,$3,$4,$5)`, link.ConnectedAccountID, accountID, s.managed.client.UserIDForAccount(accountID), toolkit, link.AuthConfigID)
	return err
}

// toolkitForApp maps a curated app key to its Composio toolkit slug.
func toolkitForApp(key string) string {
	switch key {
	case "discord":
		return "discordbot"
	case "google_calendar":
		return "googlecalendar"
	case "google_meet":
		return "googlemeet"
	case "higgsfield":
		return "higgsfield_mcp"
	case "granola":
		return "granola_mcp"
	// Composio has no calendar-only Outlook toolkit; its Outlook toolkit covers both.
	case "outlook_calendar":
		return "outlook"
	// TeamHub authorizes Feishu itself; its connections record this slug.
	case FeishuMailAppKey:
		return feishuToolkit
	default:
		return key
	}
}
