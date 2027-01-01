package document

import (
	"encoding/json"
	"strings"
	"testing"
)

type explain3524Node struct {
	TempReadBlocks    int64             `json:"Temp Read Blocks"`
	TempWrittenBlocks int64             `json:"Temp Written Blocks"`
	Plans             []explain3524Node `json:"Plans"`
}

type explain3524Envelope struct {
	ExecutionTime float64         `json:"Execution Time"`
	Plan          explain3524Node `json:"Plan"`
}

func sumExplain3524TempBlocks(node explain3524Node) (int64, int64) {
	readBlocks, writtenBlocks := node.TempReadBlocks, node.TempWrittenBlocks
	for _, child := range node.Plans {
		r, w := sumExplain3524TempBlocks(child)
		readBlocks += r
		writtenBlocks += w
	}
	return readBlocks, writtenBlocks
}

func TestSecurity3524DocumentQueriesExplainZeroTempSpillsPostgres(t *testing.T) {
	ctx := t.Context()
	pool, _ := setupIsolatedAccessSetPoolWithURL(t)
	f := seedScaleDocumentAccessFixture(ctx, t, pool)

	cases := []struct {
		name string
		sql  string
		args []any
	}{
		{"listOwnedIDsSQL_populated", listOwnedIDsSQL, []any{f.AccAlice, 51, nil, nil}},
		{"listOwnedIDsSQL_zero", listOwnedIDsSQL, []any{f.AccZero, 51, nil, nil}},
		{"listUnfiledIDsSQL_populated", listUnfiledIDsSQL, []any{f.AccAlice, 51, nil, nil}},
		{"listUnfiledIDsSQL_zero", listUnfiledIDsSQL, []any{f.AccZero, 51, nil, nil}},
		{"getMyTreeSQL_populated", getMyTreeSQL, []any{f.AccAlice, f.TenantID}},
		{"getMyTreeSQL_zero", getMyTreeSQL, []any{f.AccZero, f.TenantID}},
		{"listPersonalWikiIDsSQL_populated", listPersonalWikiIDsSQL, []any{"wiki_missing", nil, nil, 51, f.AccAlice}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var raw []byte
			if err := pool.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+tc.sql, tc.args...).Scan(&raw); err != nil {
				t.Fatalf("EXPLAIN %s: %v", tc.name, err)
			}
			var envs []explain3524Envelope
			if err := json.Unmarshal(raw, &envs); err != nil || len(envs) == 0 {
				t.Fatalf("decode EXPLAIN %s: err=%v raw=%s", tc.name, err, string(raw))
			}
			tempRead, tempWritten := sumExplain3524TempBlocks(envs[0].Plan)
			t.Logf("EXPLAIN %-34s exec=%.2fms temp_read=%d temp_written=%d", tc.name, envs[0].ExecutionTime, tempRead, tempWritten)
			if tempRead != 0 || tempWritten != 0 {
				t.Errorf("EXPLAIN %s spilled to disk: temp_read=%d temp_written=%d\nplan=%s",
					tc.name, tempRead, tempWritten, strings.TrimSpace(string(raw)))
			}
		})
	}
}
