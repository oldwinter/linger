package peerrelay_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/peerrelay"
	"github.com/oldwinter/lingerx-companion-cloud/internal/server"
	"github.com/oldwinter/lingerx-companion-cloud/internal/storage"
)

func peerRelayTestPostgresURL() string {
	for _, envKey := range []string{"COMPANION_CLOUD_TEST_PG_URL", "TEST_POSTGRES_URL", "DATABASE_URL"} {
		v := strings.TrimSpace(os.Getenv(envKey))
		lower := strings.ToLower(v)
		if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
			return v
		}
	}
	return ""
}

func peerRelayRandomTag(t *testing.T) string {
	t.Helper()
	buf := make([]byte, 6)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return hex.EncodeToString(buf)
}

func newCloudTestAppWithQuota(t *testing.T, driver storage.Driver, pgURL string, freeQuotaBytes int64) (*server.App, *httptest.Server) {
	t.Helper()
	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeCloud
	cfg.DataDir = t.TempDir()
	if driver == storage.DriverPostgres {
		cfg.DatabaseURL = pgURL
	} else {
		cfg.DatabaseURL = "sqlite://" + t.TempDir() + "/companion-cloud.db"
	}
	if freeQuotaBytes != 0 {
		q := cfg.Quotas[config.PlanFree]
		q.StorageQuotaBytes = freeQuotaBytes
		cfg.Quotas[config.PlanFree] = q
	}
	app, err := server.New(context.Background(), cfg)
	if err != nil {
		t.Fatalf("server.New (%s): %v", driver, err)
	}
	app.Auth.SetScryptCostForTest(128)
	t.Cleanup(func() { _ = app.Close() })
	if driver == storage.DriverPostgres {
		_, _ = app.DB.Exec(context.Background(), `SET deadlock_timeout = '100ms'`)
	}
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	return app, ts
}

func TestDepositEnvelopeConcurrentQuotaEnforcement(t *testing.T) {
	run := func(t *testing.T, driver storage.Driver, pgURL string) {
		app, ts := newCloudTestAppWithQuota(t, driver, pgURL, 100*1024*1024)
		tag := peerRelayRandomTag(t)
		users := registerUsers(t, app,
			fmt.Sprintf("sender-q-%s@example.test", tag),
			fmt.Sprintf("recip-q-%s@example.test", tag),
		)
		sender, recip := users[0], users[1]
		sPriv, sHost, sPub := testHostIdentity(t)
		rPriv, rHost, rPub := testHostIdentity(t)
		bindHostWithPoP(t, ts, sender.AccessToken, sPriv, sHost, sPub)
		bindHostWithPoP(t, ts, recip.AccessToken, rPriv, rHost, rPub)

		const concurrency = 40
		cipherB64 := base64.RawURLEncoding.EncodeToString([]byte("concurrent-envelope-payload"))

		var (
			http201   atomic.Int32
			http429   atomic.Int32
			otherCode atomic.Int32
			wg        sync.WaitGroup
			start     = make(chan struct{})
		)
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", sender.AccessToken, peerrelay.DepositEnvelopeRequest{
					SenderHostID:    sHost,
					RecipientHostID: rHost,
					CipherKind:      peerrelay.CipherKindSealedA2A,
					CiphertextB64:   cipherB64,
				})
				code := resp.StatusCode
				_ = resp.Body.Close()
				switch code {
				case http.StatusCreated:
					http201.Add(1)
				case http.StatusTooManyRequests:
					http429.Add(1)
				default:
					otherCode.Add(1)
					t.Errorf("goroutine %d unexpected status=%d", idx, code)
				}
			}(i)
		}
		close(start)
		wg.Wait()

		var pendingInDB int
		if err := app.DB.QueryRow(context.Background(),
			`SELECT COUNT(*) FROM peer_envelopes WHERE sender_host_id = ? AND recipient_host_id = ? AND acked_at IS NULL`,
			sHost, rHost,
		).Scan(&pendingInDB); err != nil {
			t.Fatalf("count pending envelopes: %v", err)
		}

		t.Logf("[%s] 40-concurrency DepositEnvelope: http201=%d http429=%d other=%d pendingInDB=%d (limit=%d)",
			driver, http201.Load(), http429.Load(), otherCode.Load(), pendingInDB, peerrelay.MaxPendingEnvelopesPerPair)

		if otherCode.Load() != 0 {
			t.Fatalf("[%s] unexpected non-201/429 responses: %d", driver, otherCode.Load())
		}
		if http201.Load() != peerrelay.MaxPendingEnvelopesPerPair || pendingInDB != peerrelay.MaxPendingEnvelopesPerPair {
			t.Fatalf("[%s] quota bypass: http201=%d pendingInDB=%d, want strictly %d",
				driver, http201.Load(), pendingInDB, peerrelay.MaxPendingEnvelopesPerPair)
		}
		if http429.Load() != concurrency-peerrelay.MaxPendingEnvelopesPerPair {
			t.Fatalf("[%s] http429=%d, want %d", driver, http429.Load(), concurrency-peerrelay.MaxPendingEnvelopesPerPair)
		}
	}

	t.Run("sqlite", func(t *testing.T) {
		run(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := peerRelayTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		run(t, storage.DriverPostgres, pgURL)
	})
}

func TestDepositEnvelopeRejectsForgedRecipientsAndEnforcesSenderStorageQuota(t *testing.T) {
	run := func(t *testing.T, driver storage.Driver, pgURL string) {
		const freeQuota int64 = 4096 // 4 KiB Free storage quota
		app, ts := newCloudTestAppWithQuota(t, driver, pgURL, freeQuota)
		tag := peerRelayRandomTag(t)
		users := registerUsers(t, app,
			fmt.Sprintf("free-sender-%s@example.test", tag),
			fmt.Sprintf("valid-r1-%s@example.test", tag),
			fmt.Sprintf("valid-r2-%s@example.test", tag),
			fmt.Sprintf("valid-r3-%s@example.test", tag),
		)
		sender := users[0]
		sPriv, sHost, sPub := testHostIdentity(t)
		bindHostWithPoP(t, ts, sender.AccessToken, sPriv, sHost, sPub)

		// 1. 5 forged non-existent 32-hex recipient IDs with 64 KiB payloads MUST ALL be rejected (0 bytes stored).
		bigPayload := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte("X"), 64*1024))
		forgedAccepted := 0
		for r := 0; r < 5; r++ {
			forgedHost := fmt.Sprintf("deadbeef0000000000000000000000%02x", r)
			for i := 0; i < 5; i++ {
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", sender.AccessToken, peerrelay.DepositEnvelopeRequest{
					SenderHostID:    sHost,
					RecipientHostID: forgedHost,
					CipherKind:      peerrelay.CipherKindSealedA2A,
					CiphertextB64:   bigPayload,
				})
				code := resp.StatusCode
				_ = resp.Body.Close()
				if code == http.StatusCreated {
					forgedAccepted++
				} else if code != http.StatusNotFound && code != http.StatusPaymentRequired {
					t.Fatalf("[%s] forged recipient %s returned unexpected status %d, want 404", driver, forgedHost, code)
				}
			}
		}

		var storedForgedBytes int64
		if err := app.DB.QueryRow(context.Background(),
			`SELECT COALESCE(SUM(size_bytes), 0) FROM peer_envelopes WHERE sender_user_id = ? AND acked_at IS NULL`,
			sender.User.ID,
		).Scan(&storedForgedBytes); err != nil {
			t.Fatalf("query stored forged bytes: %v", err)
		}
		t.Logf("[%s] forged-recipient attack: accepted=%d storedBytes=%d (quota=%d)", driver, forgedAccepted, storedForgedBytes, freeQuota)
		if forgedAccepted != 0 || storedForgedBytes != 0 {
			t.Fatalf("[%s] forged recipients accepted=%d storedBytes=%d, want 0/0", driver, forgedAccepted, storedForgedBytes)
		}

		// 2. Even with 3 real registered recipients, a Free sender with 4 KiB quota
		// cannot exceed 4 KiB total pending storage across all recipients concurrently.
		validHosts := make([]string, 3)
		for i := 0; i < 3; i++ {
			priv, hostID, pub := testHostIdentity(t)
			bindHostWithPoP(t, ts, users[i+1].AccessToken, priv, hostID, pub)
			validHosts[i] = hostID
		}

		// Single 64 KiB envelope to a valid recipient must fail with 402 STORAGE_QUOTA_EXCEEDED.
		overResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", sender.AccessToken, peerrelay.DepositEnvelopeRequest{
			SenderHostID:    sHost,
			RecipientHostID: validHosts[0],
			CipherKind:      peerrelay.CipherKindSealedA2A,
			CiphertextB64:   bigPayload,
		})
		overCode := overResp.StatusCode
		_ = overResp.Body.Close()
		if overCode != http.StatusPaymentRequired {
			t.Fatalf("[%s] 64KiB envelope against 4KiB quota returned %d, want 402", driver, overCode)
		}

		// Concurrent 1 KiB envelopes sprayed across all 3 valid recipients must stay strictly <= 4 KiB stored.
		chunkPayload := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte("Q"), 1024))
		var (
			wg        sync.WaitGroup
			start     = make(chan struct{})
			okCount   atomic.Int32
			failCount atomic.Int32
		)
		for i := 0; i < 18; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", sender.AccessToken, peerrelay.DepositEnvelopeRequest{
					SenderHostID:    sHost,
					RecipientHostID: validHosts[idx%len(validHosts)],
					CipherKind:      peerrelay.CipherKindSealedA2A,
					CiphertextB64:   chunkPayload,
				})
				code := resp.StatusCode
				_ = resp.Body.Close()
				switch code {
				case http.StatusCreated:
					okCount.Add(1)
				case http.StatusPaymentRequired:
					failCount.Add(1)
				default:
					t.Errorf("[%s] quota spray idx=%d unexpected status=%d", driver, idx, code)
				}
			}(i)
		}
		close(start)
		wg.Wait()

		var totalSizeBytes, totalStoredB64 int64
		sizeExpr := `SELECT COALESCE(SUM(size_bytes), 0), COALESCE(SUM(LENGTH(CAST(ciphertext_b64 AS BLOB))), 0) FROM peer_envelopes WHERE sender_user_id = ? AND acked_at IS NULL`
		if driver == storage.DriverPostgres {
			sizeExpr = `SELECT COALESCE(SUM(size_bytes), 0), COALESCE(SUM(OCTET_LENGTH(ciphertext_b64)), 0) FROM peer_envelopes WHERE sender_user_id = ? AND acked_at IS NULL`
		}
		if err := app.DB.QueryRow(context.Background(), sizeExpr, sender.User.ID).Scan(&totalSizeBytes, &totalStoredB64); err != nil {
			t.Fatalf("sum sender envelopes: %v", err)
		}
		t.Logf("[%s] multi-recipient 4KiB quota spray: ok=%d rejected402=%d rawBytes=%d storedB64=%d (quota=%d)",
			driver, okCount.Load(), failCount.Load(), totalSizeBytes, totalStoredB64, freeQuota)
		if okCount.Load() == 0 {
			t.Fatalf("[%s] expected at least one 1KiB envelope to fit in 4KiB quota", driver)
		}
		if totalStoredB64 > freeQuota || totalSizeBytes > freeQuota {
			t.Fatalf("[%s] sender exceeded storage quota: raw=%d storedB64=%d > quota=%d",
				driver, totalSizeBytes, totalStoredB64, freeQuota)
		}
	}

	t.Run("sqlite", func(t *testing.T) {
		run(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := peerRelayTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		run(t, storage.DriverPostgres, pgURL)
	})
}

func TestDepositEnvelopeConcurrentRevokePeerLeavesZeroSurvivingEnvelopes(t *testing.T) {
	run := func(t *testing.T, driver storage.Driver, pgURL string) {
		app, ts := newCloudTestAppWithQuota(t, driver, pgURL, 100*1024*1024)
		tag := peerRelayRandomTag(t)

		const rounds = 20
		totalSurviving := 0
		for round := 0; round < rounds; round++ {
			users := registerUsers(t, app,
				fmt.Sprintf("rev-owner-%s-%d@example.test", tag, round),
				fmt.Sprintf("rev-sender-%s-%d@example.test", tag, round),
			)
			owner, sender := users[0], users[1]
			oPriv, oHost, oPub := testHostIdentity(t)
			sPriv, sHost, sPub := testHostIdentity(t)
			bindHostWithPoP(t, ts, owner.AccessToken, oPriv, oHost, oPub)
			bindHostWithPoP(t, ts, sender.AccessToken, sPriv, sHost, sPub)

			cipherB64 := base64.RawURLEncoding.EncodeToString([]byte("race-revoke-payload"))

			// Seed 2 pending envelopes before the concurrent race begins.
			for i := 0; i < 2; i++ {
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", sender.AccessToken, peerrelay.DepositEnvelopeRequest{
					SenderHostID:    sHost,
					RecipientHostID: oHost,
					CipherKind:      peerrelay.CipherKindSealedA2A,
					CiphertextB64:   cipherB64,
				})
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusCreated {
					t.Fatalf("round %d seed envelope %d status=%d", round, i, resp.StatusCode)
				}
			}

			// Race 12 concurrent DepositEnvelope calls against RevokePeer.
			start := make(chan struct{})
			var wg sync.WaitGroup
			for i := 0; i < 12; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					<-start
					resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", sender.AccessToken, peerrelay.DepositEnvelopeRequest{
						SenderHostID:    sHost,
						RecipientHostID: oHost,
						CipherKind:      peerrelay.CipherKindSealedA2A,
						CiphertextB64:   cipherB64,
					})
					code := resp.StatusCode
					_ = resp.Body.Close()
					if code != http.StatusCreated && code != http.StatusForbidden && code != http.StatusTooManyRequests {
						t.Errorf("round %d deposit %d unexpected status=%d", round, idx, code)
					}
				}(i)
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/revocations", owner.AccessToken, peerrelay.RevokePeerRequest{
					OwnerHostID:     oHost,
					RevokedPeerHost: sHost,
				})
				code := resp.StatusCode
				_ = resp.Body.Close()
				if code != http.StatusOK {
					t.Errorf("round %d revoke unexpected status=%d", round, code)
				}
			}()
			close(start)
			wg.Wait()

			// After RevokePeer has returned 200 OK and all racing deposits settled,
			// ZERO envelopes from the revoked sender may survive in peer_envelopes!
			var surviving int
			if err := app.DB.QueryRow(context.Background(),
				`SELECT COUNT(*) FROM peer_envelopes WHERE recipient_host_id = ? AND sender_host_id = ?`,
				oHost, sHost,
			).Scan(&surviving); err != nil {
				t.Fatalf("round %d count surviving envelopes: %v", round, err)
			}
			totalSurviving += surviving
		}

		t.Logf("[%s] 20-round RevokePeer vs DepositEnvelope: totalSurviving=%d", driver, totalSurviving)
		if totalSurviving != 0 {
			t.Fatalf("[%s] RevokePeer TOCTOU: %d revoked-sender envelopes survived across %d rounds (want 0)",
				driver, totalSurviving, rounds)
		}
	}

	t.Run("sqlite", func(t *testing.T) {
		run(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := peerRelayTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		run(t, storage.DriverPostgres, pgURL)
	})
}

func TestDepositEnvelopePerSenderTotalCapAndBidirectionalRevokeDeadlockFree(t *testing.T) {
	run := func(t *testing.T, driver storage.Driver, pgURL string) {
		// 1. Even in self-hosted mode (unlimited byte quota), MaxPendingEnvelopesPerSender
		// strictly caps total pending envelopes across multiple valid recipients.
		cfg := config.DefaultConfig()
		cfg.Mode = config.ModeSelfHosted
		cfg.DataDir = t.TempDir()
		if driver == storage.DriverPostgres {
			cfg.DatabaseURL = pgURL
		} else {
			cfg.DatabaseURL = "sqlite://" + t.TempDir() + "/companion-cap.db"
		}
		app, err := server.New(context.Background(), cfg)
		if err != nil {
			t.Fatalf("server.New (%s): %v", driver, err)
		}
		app.Auth.SetScryptCostForTest(128)
		t.Cleanup(func() { _ = app.Close() })
		if driver == storage.DriverPostgres {
			_, _ = app.DB.Exec(context.Background(), `SET deadlock_timeout = '100ms'`)
		}
		ts := httptest.NewServer(app.Handler())
		t.Cleanup(ts.Close)

		tag := peerRelayRandomTag(t)
		emails := make([]string, 7)
		emails[0] = fmt.Sprintf("cap-sender-%s@example.test", tag)
		for i := 1; i < len(emails); i++ {
			emails[i] = fmt.Sprintf("cap-recip-%s-%d@example.test", tag, i)
		}
		users := registerUsers(t, app, emails...)
		sender := users[0]
		sPriv, sHost, sPub := testHostIdentity(t)
		bindHostWithPoP(t, ts, sender.AccessToken, sPriv, sHost, sPub)

		recipHosts := make([]string, 6)
		for i := 0; i < 6; i++ {
			rPriv, rHost, rPub := testHostIdentity(t)
			bindHostWithPoP(t, ts, users[i+1].AccessToken, rPriv, rHost, rPub)
			recipHosts[i] = rHost
		}

		// 6 recipients * 20 per-pair = 120 possible without sender cap; must stop at 100.
		payload := base64.RawURLEncoding.EncodeToString([]byte("small"))
		var (
			okCount  atomic.Int32
			capCount atomic.Int32
			wg       sync.WaitGroup
			start    = make(chan struct{})
		)
		for rIdx, rHost := range recipHosts {
			for i := 0; i < peerrelay.MaxPendingEnvelopesPerPair; i++ {
				wg.Add(1)
				go func(rh string, idx int) {
					defer wg.Done()
					<-start
					resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", sender.AccessToken, peerrelay.DepositEnvelopeRequest{
						SenderHostID:    sHost,
						RecipientHostID: rh,
						CipherKind:      peerrelay.CipherKindSealedA2A,
						CiphertextB64:   payload,
					})
					code := resp.StatusCode
					_ = resp.Body.Close()
					switch code {
					case http.StatusCreated:
						okCount.Add(1)
					case http.StatusTooManyRequests:
						capCount.Add(1)
					default:
						t.Errorf("[%s] sender cap test (%s, %d) unexpected status=%d", driver, rh, idx, code)
					}
				}(rHost, rIdx*20+i)
			}
		}
		close(start)
		wg.Wait()

		var pendingTotal int
		if err := app.DB.QueryRow(context.Background(),
			`SELECT COUNT(*) FROM peer_envelopes WHERE sender_user_id = ? AND acked_at IS NULL`,
			sender.User.ID,
		).Scan(&pendingTotal); err != nil {
			t.Fatalf("count sender pending: %v", err)
		}
		if okCount.Load() != peerrelay.MaxPendingEnvelopesPerSender || pendingTotal != peerrelay.MaxPendingEnvelopesPerSender {
			t.Fatalf("[%s] per-sender total cap breach: ok=%d pendingTotal=%d cap429=%d, want %d",
				driver, okCount.Load(), pendingTotal, capCount.Load(), peerrelay.MaxPendingEnvelopesPerSender)
		}

		// 2. Bidirectional concurrent RevokePeer + DepositEnvelope (A <-> B)
		// must complete with 0 deadlocks (0 HTTP 500s).
		peerA, peerB := users[1], users[2]
		hostA, hostB := recipHosts[0], recipHosts[1]
		var (
			bidirErrs atomic.Int32
			bidirWG   sync.WaitGroup
			bidirGo   = make(chan struct{})
		)
		for i := 0; i < 8; i++ {
			bidirWG.Add(4)
			go func() {
				defer bidirWG.Done()
				<-bidirGo
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", peerA.AccessToken, peerrelay.DepositEnvelopeRequest{
					SenderHostID:    hostA,
					RecipientHostID: hostB,
					CipherKind:      peerrelay.CipherKindSealedA2A,
					CiphertextB64:   payload,
				})
				if resp.StatusCode >= 500 {
					bidirErrs.Add(1)
					t.Errorf("[%s] A->B deposit 5xx: %d", driver, resp.StatusCode)
				}
				_ = resp.Body.Close()
			}()
			go func() {
				defer bidirWG.Done()
				<-bidirGo
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", peerB.AccessToken, peerrelay.DepositEnvelopeRequest{
					SenderHostID:    hostB,
					RecipientHostID: hostA,
					CipherKind:      peerrelay.CipherKindSealedA2A,
					CiphertextB64:   payload,
				})
				if resp.StatusCode >= 500 {
					bidirErrs.Add(1)
					t.Errorf("[%s] B->A deposit 5xx: %d", driver, resp.StatusCode)
				}
				_ = resp.Body.Close()
			}()
			go func() {
				defer bidirWG.Done()
				<-bidirGo
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/revocations", peerA.AccessToken, peerrelay.RevokePeerRequest{
					OwnerHostID:     hostA,
					RevokedPeerHost: hostB,
				})
				if resp.StatusCode >= 500 {
					bidirErrs.Add(1)
					t.Errorf("[%s] A revokes B 5xx: %d", driver, resp.StatusCode)
				}
				_ = resp.Body.Close()
			}()
			go func() {
				defer bidirWG.Done()
				<-bidirGo
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/revocations", peerB.AccessToken, peerrelay.RevokePeerRequest{
					OwnerHostID:     hostB,
					RevokedPeerHost: hostA,
				})
				if resp.StatusCode >= 500 {
					bidirErrs.Add(1)
					t.Errorf("[%s] B revokes A 5xx: %d", driver, resp.StatusCode)
				}
				_ = resp.Body.Close()
			}()
		}
		close(bidirGo)
		bidirWG.Wait()
		if bidirErrs.Load() != 0 {
			t.Fatalf("[%s] bidirectional revoke/deposit storm had %d 5xx errors", driver, bidirErrs.Load())
		}
	}

	t.Run("sqlite", func(t *testing.T) {
		run(t, storage.DriverSQLite, "")
	})
	t.Run("postgres", func(t *testing.T) {
		pgURL := peerRelayTestPostgresURL()
		if pgURL == "" {
			t.Skip("no PostgreSQL test URL configured (set COMPANION_CLOUD_TEST_PG_URL)")
		}
		run(t, storage.DriverPostgres, pgURL)
	})
}
