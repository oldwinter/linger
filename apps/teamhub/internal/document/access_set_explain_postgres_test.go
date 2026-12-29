package document

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type scaleFixture struct {
	TenantID, AccAlice, ActorAlice, AccZero, ActorZero    string
	SampleIDs20, SampleIDs200, SampleIDs201, SampleIDs400 []string
	Denominators                                          scaleDenominators
}

type scaleDenominators struct {
	TotalDocs, AccessibleAlice, SharedAlice, OwnedAlice int
	Rooms, AliceRooms, Bindings, WikiPageBindings       int
	DirectCollabs, Versions, Bodies, Assets             int
	RecentOpens, SearchTexts, WorkItems                 int
}

func seedScaleDocumentAccessFixture(ctx context.Context, tb testing.TB, pool *pgxpool.Pool) scaleFixture {
	tb.Helper()
	f := scaleFixture{
		TenantID: "ten_scale", AccAlice: "acc_scale_alice", ActorAlice: "act_scale_alice",
		AccZero: "acc_scale_zero", ActorZero: "act_scale_zero",
	}
	mustExec := func(sql string, args ...any) {
		tb.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			tb.Fatalf("seed exec: %v", err)
		}
	}

	for _, stmt := range []string{
		`INSERT INTO accounts(id,email,password_hash)
		 SELECT 'acc_scale_alice','alice@scale.test','x'
		 UNION ALL SELECT 'acc_scale_zero','zero@scale.test','x'
		 UNION ALL SELECT 'acc_scale_u'||g,'u'||g||'@scale.test','x' FROM generate_series(1,10) g`,
		`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle)
		 SELECT 'act_scale_alice','ten_scale','human','Alice Scale','acc_scale_alice',NULL
		 UNION ALL SELECT 'act_scale_zero','ten_scale','human','Zero Scale','acc_scale_zero',NULL
		 UNION ALL SELECT 'act_scale_u'||g,'ten_scale','human','Colleague '||g,'acc_scale_u'||g,NULL FROM generate_series(1,10) g
		 UNION ALL SELECT 'act_scale_ag'||g,'ten_scale','agent','Agent '||g,NULL,'ag-scale-'||g FROM generate_series(1,4) g`,
		`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id)
		 SELECT 'act_scale_ag'||g,'ten_scale','mgmt_scale_'||g,'active','inst','model',CASE WHEN g <= 2 THEN 'act_scale_alice' ELSE 'act_scale_u1' END,CASE WHEN g <= 2 THEN 'act_scale_alice' ELSE 'act_scale_u1' END,'comp_1','codex','grant_1' FROM generate_series(1,4) g`,
		`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) SELECT 'rm_scale_'||lpad(g::text,2,'0'),'ten_scale','Project Room '||g,'act_scale_alice' FROM generate_series(1,40) g`,
		`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
		 SELECT 'rm_scale_'||lpad(g::text,2,'0'),'ten_scale','act_scale_alice','member','act_scale_alice' FROM generate_series(1,20) g
		 UNION ALL SELECT 'rm_scale_'||lpad(g::text,2,'0'),'ten_scale','act_scale_u1','owner','act_scale_u1' FROM generate_series(1,40) g`,
		`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status,created_at,updated_at)
		 SELECT 'doc_scale_'||lpad(g::text,4,'0'),'ten_scale',CASE WHEN g % 37 = 0 THEN 'Quarterly Roadmap Document '||g ELSE 'Document Item '||g END,CASE WHEN g % 3 = 0 THEN 'blocknote' ELSE 'pdf' END,
		        CASE WHEN g <= 600 THEN 'act_scale_alice' WHEN g <= 800 THEN 'act_scale_ag'||(1+(g%2)) WHEN g <= 1000 THEN 'act_scale_ag'||(3+(g%2)) ELSE 'act_scale_u'||(1+(g%10)) END,
		        CASE WHEN g BETWEEN 601 AND 1000 THEN 'agent' ELSE 'human' END,CASE WHEN g <= 600 THEN 'act_scale_alice' ELSE 'act_scale_u'||(1+(g%10)) END,'human','active',
		        timestamptz '2026-12-01 00:00:00Z' + (g * interval '1 minute'),timestamptz '2026-12-01 00:00:00Z' + (g * interval '1 minute') FROM generate_series(1,3000) g`,
		`INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
		 SELECT 'ver_scale_'||lpad(g::text,4,'0'),'ten_scale','doc_scale_'||lpad(g::text,4,'0'),1,'file_'||g||'.pdf','pdf','application/pdf',1024+(g*17),repeat('b',64),'obj_scale_'||(g%1500),'ordinary_upload','act_scale_alice' FROM generate_series(1,3000) g WHERE g % 3 <> 0`,
		`UPDATE documents d SET current_version_id='ver_' || substring(d.id FROM 5) WHERE d.tenant_id='ten_scale' AND d.format='pdf'`,
		`INSERT INTO document_bodies(document_id,seq,state,state_vector,updated_at) SELECT 'doc_scale_'||lpad(g::text,4,'0'),1,decode(repeat('ab',64),'hex'),'\x01'::bytea,timestamptz '2026-12-01 00:00:00Z' + (g * interval '1 minute') + interval '10 seconds' FROM generate_series(1,3000) g WHERE g % 3 = 0`,
		`INSERT INTO document_assets(id,tenant_id,document_id,created_by_actor_id,filename,media_type,sha256,size_bytes,content_object_id,status) SELECT 'ast_scale_'||g,'ten_scale','doc_scale_'||lpad((g*3)::text,4,'0'),'act_scale_alice','img_'||g||'.png','image/png',repeat('c',64),512+g,'obj_ast_scale_'||g,'available' FROM generate_series(1,600) g`,
		`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,role,status) SELECT 'bnd_rm_'||g,'ten_scale','doc_scale_'||lpad((800+g)::text,4,'0'),'room','rm_scale_'||lpad((1+(g%40))::text,2,'0'),CASE g % 3 WHEN 0 THEN 'manager' WHEN 1 THEN 'editor' ELSE 'viewer' END,'active' FROM generate_series(1,1600) g`,
		`INSERT INTO work_items(id,tenant_id,number,kind,title,created_by_actor_id,updated_by_actor_id) SELECT 'wi_scale_'||g,'ten_scale',g,'task','Scale Task '||g,CASE WHEN g <= 25 THEN 'act_scale_alice' ELSE 'act_scale_u1' END,'act_scale_u1' FROM generate_series(1,50) g`,
		`INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id) SELECT 'wi_scale_'||g,'ten_scale','act_scale_alice','act_scale_u1' FROM generate_series(26,35) g`,
		`INSERT INTO work_item_description_references(work_item_id,tenant_id,actor_id,ordinal) SELECT 'wi_scale_'||g,'ten_scale','act_scale_alice',0 FROM generate_series(36,38) g`,
		`INSERT INTO work_item_comments(id,work_item_id,tenant_id,author_actor_id,body,segments) SELECT 'wic_scale_'||g,'wi_scale_'||g,'ten_scale','act_scale_u1','note','[]'::jsonb FROM generate_series(39,40) g`,
		`INSERT INTO work_item_comment_references(comment_id,work_item_id,tenant_id,actor_id) SELECT 'wic_scale_'||g,'wi_scale_'||g,'ten_scale','act_scale_alice' FROM generate_series(39,40) g`,
		`INSERT INTO work_item_access_grants(work_item_id,tenant_id,actor_id,granted_by_actor_id) SELECT 'wi_scale_'||g,'ten_scale','act_scale_alice','act_scale_u1' FROM generate_series(41,42) g`,
		`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,work_item_id,role,status) SELECT 'bnd_tk_'||g,'ten_scale','doc_scale_'||lpad((2400+g)::text,4,'0'),'task','wi_scale_'||(1+(g%50)),'editor','active' FROM generate_series(1,100) g`,
		`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES('wk_scale_alice','ten_scale','act_scale_alice')`,
		`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,role,status) SELECT 'bnd_wk_'||g,'ten_scale','doc_scale_'||lpad((2800+g)::text,4,'0'),CASE WHEN g <= 5 THEN 'wiki_source' ELSE 'wiki_page' END,'wk_scale_alice',CASE WHEN g <= 5 THEN 'editor' ELSE 'viewer' END,'active' FROM generate_series(1,10) g`,
		`INSERT INTO document_direct_collaborators(id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version) SELECT 'col_scale_'||g,'ten_scale','doc_scale_'||lpad((2500+g)::text,4,'0'),'act_scale_alice',CASE g % 3 WHEN 0 THEN 'manager' WHEN 1 THEN 'editor' ELSE 'viewer' END,'active','act_scale_u1',1 FROM generate_series(1,300) g`,
		`INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,document_id,sort_key) SELECT 'pl_scale_'||g,'ten_scale','personal','act_scale_alice','document','doc_scale_'||lpad(g::text,4,'0'),'doc_scale_'||lpad(g::text,4,'0') FROM generate_series(1,400) g`,
		`INSERT INTO document_recent_opens(tenant_id,document_id,last_opened_at) SELECT 'ten_scale','doc_scale_'||lpad((g*40)::text,4,'0'),timestamptz '2026-12-20 00:00:00Z' + (g * interval '1 minute') FROM generate_series(1,60) g`,
		`INSERT INTO document_texts(document_id,tenant_id,status,markdown,markdown_sha256,search_text,longest_line_bytes,source_kind,source_id) SELECT 'doc_scale_'||lpad(g::text,4,'0'),'ten_scale','ready',CASE WHEN g % 50 = 0 THEN 'indexed roadmap body '||g ELSE 'standard document text '||g END,repeat('d',64),CASE WHEN g % 50 = 0 THEN 'indexed roadmap body '||g ELSE 'standard document text '||g END,32,'file_version','ver_scale_'||lpad(g::text,4,'0') FROM generate_series(1,3000) g WHERE g % 3 <> 0`,
		`VACUUM ANALYZE`,
	} {
		mustExec(stmt)
	}

	if err := pool.QueryRow(ctx, `SELECT
		(SELECT COUNT(*)::int FROM documents WHERE tenant_id='ten_scale' AND status='active'),
		(SELECT COUNT(*)::int FROM resolve_human_documents_access_v2('acc_scale_alice')),
		(SELECT COUNT(*)::int FROM resolve_human_documents_access_v2('acc_scale_alice') a JOIN documents d ON d.id=a.document_id WHERE d.owner_actor_id<>'act_scale_alice'),
		(SELECT COUNT(*)::int FROM documents WHERE tenant_id='ten_scale' AND status='active' AND owner_actor_id='act_scale_alice'),
		(SELECT COUNT(*)::int FROM rooms WHERE tenant_id='ten_scale'), (SELECT COUNT(*)::int FROM room_members WHERE tenant_id='ten_scale' AND actor_id='act_scale_alice'),
		(SELECT COUNT(*)::int FROM document_context_bindings WHERE tenant_id='ten_scale'), (SELECT COUNT(*)::int FROM document_context_bindings WHERE tenant_id='ten_scale' AND binding_kind='wiki_page'),
		(SELECT COUNT(*)::int FROM document_direct_collaborators WHERE tenant_id='ten_scale'), (SELECT COUNT(*)::int FROM document_versions WHERE tenant_id='ten_scale'),
		(SELECT COUNT(*)::int FROM document_bodies), (SELECT COUNT(*)::int FROM document_assets WHERE tenant_id='ten_scale'),
		(SELECT COUNT(*)::int FROM document_recent_opens WHERE tenant_id='ten_scale'), (SELECT COUNT(*)::int FROM document_texts WHERE tenant_id='ten_scale'),
		(SELECT COUNT(*)::int FROM work_items WHERE tenant_id='ten_scale')`).Scan(
		&f.Denominators.TotalDocs, &f.Denominators.AccessibleAlice, &f.Denominators.SharedAlice,
		&f.Denominators.OwnedAlice, &f.Denominators.Rooms, &f.Denominators.AliceRooms,
		&f.Denominators.Bindings, &f.Denominators.WikiPageBindings, &f.Denominators.DirectCollabs,
		&f.Denominators.Versions, &f.Denominators.Bodies, &f.Denominators.Assets,
		&f.Denominators.RecentOpens, &f.Denominators.SearchTexts, &f.Denominators.WorkItems,
	); err != nil {
		tb.Fatalf("measure scale denominators: %v", err)
	}

	makeSlice := func(n, stride int) []string {
		out := make([]string, n)
		for i := range out {
			out[i] = fmt.Sprintf("doc_scale_%04d", 1+((i*stride)%3000))
		}
		return out
	}
	f.SampleIDs20, f.SampleIDs200 = makeSlice(20, 145), makeSlice(200, 14)
	f.SampleIDs201, f.SampleIDs400 = makeSlice(201, 14), makeSlice(400, 7)
	return f
}

func mustQueryDrain(ctx context.Context, tb testing.TB, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, label, sql string, args ...any) {
	tb.Helper()
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		tb.Fatalf("%s query: %v", label, err)
	}
	defer rows.Close()
	for rows.Next() {
	}
	if err := rows.Err(); err != nil {
		tb.Fatalf("%s rows.Err: %v", label, err)
	}
}

type accessSetExplainPlanNode struct {
	NodeType                string                     `json:"Node Type"`
	ParentRelationship      string                     `json:"Parent Relationship"`
	SubplanName             string                     `json:"Subplan Name"`
	RelationName            string                     `json:"Relation Name"`
	IndexName               string                     `json:"Index Name"`
	FunctionName            string                     `json:"Function Name"`
	CTEName                 string                     `json:"CTE Name"`
	ActualLoops             float64                    `json:"Actual Loops"`
	ActualRows              float64                    `json:"Actual Rows"`
	RowsRemovedByJoinFilter float64                    `json:"Rows Removed by Join Filter"`
	SharedHitBlocks         int64                      `json:"Shared Hit Blocks"`
	SharedReadBlocks        int64                      `json:"Shared Read Blocks"`
	Plans                   []accessSetExplainPlanNode `json:"Plans"`
	RemovedRowsTotal        float64                    `json:"-"`
}

func (n *accessSetExplainPlanNode) UnmarshalJSON(data []byte) error {
	type alias accessSetExplainPlanNode
	var decoded alias
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	for k, v := range raw {
		if strings.HasPrefix(k, "Rows Removed by ") {
			var count float64
			if err := json.Unmarshal(v, &count); err == nil {
				decoded.RemovedRowsTotal += count
			}
		}
	}
	*n = accessSetExplainPlanNode(decoded)
	return nil
}

func (n accessSetExplainPlanNode) rowVisits() float64 {
	return (n.ActualRows + n.RemovedRowsTotal) * n.ActualLoops
}

func (n accessSetExplainPlanNode) isScanNode() bool {
	switch n.NodeType {
	case "Seq Scan", "Index Scan", "Index Only Scan", "Bitmap Heap Scan", "Bitmap Index Scan",
		"CTE Scan", "Subquery Scan", "Function Scan", "WorkTable Scan", "Values Scan":
		return true
	default:
		return false
	}
}

func (n accessSetExplainPlanNode) targetName() string {
	for _, candidate := range []string{n.RelationName, n.CTEName, n.FunctionName, n.SubplanName, n.IndexName} {
		if candidate != "" {
			return candidate
		}
	}
	return ""
}

func walkAccessSetExplainNodes(node accessSetExplainPlanNode, fn func(accessSetExplainPlanNode)) {
	fn(node)
	for _, child := range node.Plans {
		walkAccessSetExplainNodes(child, fn)
	}
}

var guardedPlanRelations = map[string]bool{
	"documents": true, "document_versions": true, "document_bodies": true, "document_assets": true,
	"document_context_bindings": true, "document_direct_collaborators": true, "document_placements": true,
	"document_texts": true, "document_recent_opens": true, "rooms": true, "room_members": true,
	"work_items": true, "work_item_assignments": true, "work_item_description_references": true,
	"work_item_comment_references": true, "work_item_access_grants": true, "personal_wikis": true,
}

type explainRoot struct {
	QueryText     string                   `json:"Query Text"`
	Plan          accessSetExplainPlanNode `json:"Plan"`
	PlanningTime  float64                  `json:"Planning Time"`
	ExecutionTime float64                  `json:"Execution Time"`
	JIT           *struct {
		Timing struct {
			Total float64 `json:"Total"`
		} `json:"Timing"`
	} `json:"JIT"`
}

type explainMetrics struct {
	QueryText, MaxNodeDesc, MaxScanDesc, MaxGuardedSeqScanDesc, ActualPlanKind, RawJSON string
	PlanningMS, ExecutionMS, JITTotalMS                                                 float64
	TreeRowVisits, MaxNodeRowVisits, MaxScanLoops, MaxGuardedSeqScanLoops               float64
	MaxJoinFilterRemoved                                                                float64
	SharedHits, SharedReads, GenericPlansDelta, CustomPlansDelta                        int64
	SubPlanCount, ResolverFuncScanNodes                                                 int
}

var paramPlaceholderRe = regexp.MustCompile(`\$[1-9][0-9]*\b`)

func metricsFromExplainRoot(r explainRoot, raw []byte) explainMetrics {
	m := explainMetrics{
		QueryText: r.QueryText, PlanningMS: r.PlanningTime, ExecutionMS: r.ExecutionTime,
		SharedHits: r.Plan.SharedHitBlocks, SharedReads: r.Plan.SharedReadBlocks, RawJSON: string(raw),
	}
	if r.JIT != nil {
		m.JITTotalMS = r.JIT.Timing.Total
	}
	walkAccessSetExplainNodes(r.Plan, func(n accessSetExplainPlanNode) {
		if n.ParentRelationship == "SubPlan" {
			m.SubPlanCount++
		}
		if n.NodeType == "Function Scan" && n.FunctionName == "resolve_human_documents_access_v2" {
			m.ResolverFuncScanNodes++
		}
		if joinRem := n.RowsRemovedByJoinFilter * n.ActualLoops; joinRem > m.MaxJoinFilterRemoved {
			m.MaxJoinFilterRemoved = joinRem
		}
		visits := n.rowVisits()
		m.TreeRowVisits += visits
		if visits > m.MaxNodeRowVisits {
			m.MaxNodeRowVisits = visits
			m.MaxNodeDesc = fmt.Sprintf("%s(%s) loops=%.0f rows=%.0f rem=%.0f", n.NodeType, n.targetName(), n.ActualLoops, n.ActualRows, n.RemovedRowsTotal)
		}
		if n.isScanNode() && n.ActualLoops > m.MaxScanLoops {
			m.MaxScanLoops = n.ActualLoops
			m.MaxScanDesc = fmt.Sprintf("%s(%s) loops=%.0f", n.NodeType, n.targetName(), n.ActualLoops)
		}
		if n.NodeType == "Seq Scan" && guardedPlanRelations[n.RelationName] && n.ActualLoops > m.MaxGuardedSeqScanLoops {
			m.MaxGuardedSeqScanLoops = n.ActualLoops
			m.MaxGuardedSeqScanDesc = fmt.Sprintf("Seq Scan(%s) loops=%.0f visits=%.0f", n.RelationName, n.ActualLoops, visits)
		}
	})
	return m
}

func parseExplainJSON(tb testing.TB, raw []byte) explainMetrics {
	tb.Helper()
	var roots []explainRoot
	if err := json.Unmarshal(raw, &roots); err != nil || len(roots) == 0 {
		tb.Fatalf("unmarshal EXPLAIN JSON: err=%v raw=%s", err, string(raw))
	}
	return metricsFromExplainRoot(roots[0], raw)
}

func parseAutoExplainNotice(msg string) (explainMetrics, bool) {
	idx := strings.IndexByte(msg, '{')
	if idx < 0 {
		return explainMetrics{}, false
	}
	raw := []byte(msg[idx:])
	var r explainRoot
	if err := json.Unmarshal(raw, &r); err != nil || r.Plan.NodeType == "" {
		return explainMetrics{}, false
	}
	return metricsFromExplainRoot(r, raw), true
}

type planGuardThresholds struct {
	MaxSharedBuffers                     int64
	MaxSubPlans                          int
	MaxGuardedSeqScanLoops, MaxScanLoops float64
	MaxNodeRowVisits, MaxTreeRowVisits   float64
	ExpectedPlanKind, FoldedLiteral      string
	RequireParamToken                    bool
}

func makeGuard(bufs int64, subplans int, seqLoops, scanLoops, maxNode, tree float64) planGuardThresholds {
	return planGuardThresholds{
		MaxSharedBuffers: bufs, MaxSubPlans: subplans,
		MaxGuardedSeqScanLoops: seqLoops, MaxScanLoops: scanLoops,
		MaxNodeRowVisits: maxNode, MaxTreeRowVisits: tree,
	}
}

func evaluateExplainGuard(m explainMetrics, th planGuardThresholds) []string {
	var errs []string
	addIf := func(cond bool, format string, args ...any) {
		if cond {
			errs = append(errs, fmt.Sprintf(format, args...))
		}
	}
	addIf(m.JITTotalMS > 0, "LLVM JIT=%.2fms (want 0)", m.JITTotalMS)
	addIf(m.SharedHits+m.SharedReads > th.MaxSharedBuffers, "shared_buffers=%d > max %d", m.SharedHits+m.SharedReads, th.MaxSharedBuffers)
	addIf(m.SubPlanCount > th.MaxSubPlans, "subplans=%d > max %d", m.SubPlanCount, th.MaxSubPlans)
	addIf(th.MaxGuardedSeqScanLoops > 0 && m.MaxGuardedSeqScanLoops > th.MaxGuardedSeqScanLoops, "guarded_seq_scan_loops=%.0f > max %.0f (%s)", m.MaxGuardedSeqScanLoops, th.MaxGuardedSeqScanLoops, m.MaxGuardedSeqScanDesc)
	addIf(th.MaxScanLoops > 0 && m.MaxScanLoops > th.MaxScanLoops, "scan_loops=%.0f > max %.0f (%s)", m.MaxScanLoops, th.MaxScanLoops, m.MaxScanDesc)
	addIf(th.MaxNodeRowVisits > 0 && m.MaxNodeRowVisits > th.MaxNodeRowVisits, "max_node_row_visits=%.0f > max %.0f (%s)", m.MaxNodeRowVisits, th.MaxNodeRowVisits, m.MaxNodeDesc)
	addIf(th.MaxTreeRowVisits > 0 && m.TreeRowVisits > th.MaxTreeRowVisits, "tree_row_visits=%.0f > max %.0f", m.TreeRowVisits, th.MaxTreeRowVisits)

	hasLit := th.FoldedLiteral != "" && strings.Contains(m.RawJSON, th.FoldedLiteral)
	hasParam := paramPlaceholderRe.MatchString(m.RawJSON)
	switch th.ExpectedPlanKind {
	case "custom":
		addIf(m.GenericPlansDelta != 0 || m.CustomPlansDelta != 1, "plan_counts delta=(generic:%d,custom:%d) want (0,1)", m.GenericPlansDelta, m.CustomPlansDelta)
		addIf(th.FoldedLiteral != "" && !hasLit, "custom plan missing folded literal %q", th.FoldedLiteral)
	case "generic":
		addIf(m.GenericPlansDelta != 1 || m.CustomPlansDelta != 0, "plan_counts delta=(generic:%d,custom:%d) want (1,0)", m.GenericPlansDelta, m.CustomPlansDelta)
		addIf(th.FoldedLiteral != "" && hasLit, "generic plan unexpectedly folded literal %q", th.FoldedLiteral)
		addIf(th.RequireParamToken && !hasParam, "generic plan missing $N parameter placeholder")
	case "auto_warm":
		addIf(m.GenericPlansDelta+m.CustomPlansDelta != 1, "auto_warm plan_counts delta=(generic:%d,custom:%d) want sum=1", m.GenericPlansDelta, m.CustomPlansDelta)
		addIf(m.GenericPlansDelta == 1 && th.FoldedLiteral != "" && hasLit, "auto_warm generic plan unexpectedly folded literal %q", th.FoldedLiteral)
		addIf(m.CustomPlansDelta == 1 && th.FoldedLiteral != "" && !hasLit, "auto_warm custom plan missing folded literal %q", th.FoldedLiteral)
	case "spi_custom":
		addIf(th.FoldedLiteral != "" && !hasLit, "SPI custom plan missing folded literal %q", th.FoldedLiteral)
	case "spi_auto_warm":
		addIf(th.FoldedLiteral != "" && !hasLit && !hasParam, "SPI auto_warm plan had neither folded literal %q nor $N placeholder", th.FoldedLiteral)
	case "spi_generic":
		addIf(th.FoldedLiteral != "" && hasLit, "SPI generic plan unexpectedly folded literal %q", th.FoldedLiteral)
		addIf(th.RequireParamToken && !hasParam, "SPI generic plan missing $N parameter placeholder")
	}
	return errs
}

func hasViolationPrefix(violations []string, prefix string) bool {
	return slices.ContainsFunc(violations, func(s string) bool { return strings.HasPrefix(s, prefix) })
}

func assertViolationPrefixes(tb testing.TB, label string, violations, wantPrefixes []string) {
	tb.Helper()
	for _, want := range wantPrefixes {
		if !hasViolationPrefix(violations, want) {
			tb.Fatalf("%s missing expected %q violation: violations=%v", label, want, violations)
		}
	}
}

type autoExplainExpectation struct {
	OuterCount, PrincipalCount, GrantCount int
	OuterQueryExact                        string
	GrantExpect, GrantForbid               []string
}

type autoExplainSummary struct {
	Outer, Principal, Grant *explainMetrics
}

func isResolverPrincipalQuery(q string) bool {
	return !strings.Contains(q, "raw_grants") &&
		strings.Contains(q, "FROM public.actors") &&
		strings.Contains(q, "actor.account_id")
}

func isResolverGrantQuery(q string) bool { return strings.Contains(q, "raw_grants") }

func verifyAutoExplainCapture(captured []explainMetrics, exp autoExplainExpectation) (autoExplainSummary, []string) {
	var out autoExplainSummary
	var errs []string
	addIf := func(cond bool, format string, args ...any) {
		if cond {
			errs = append(errs, fmt.Sprintf(format, args...))
		}
	}
	var outerIdx []int
	var principalCount, grantCount, unexpectedCount int
	for i := range captured {
		p := &captured[i]
		isOuter := p.ResolverFuncScanNodes > 0 && !isResolverGrantQuery(p.QueryText) && !isResolverPrincipalQuery(p.QueryText)
		switch {
		case isOuter:
			outerIdx, out.Outer = append(outerIdx, i), p
		case p.ResolverFuncScanNodes == 0 && isResolverPrincipalQuery(p.QueryText):
			principalCount, out.Principal = principalCount+1, p
		case p.ResolverFuncScanNodes == 0 && isResolverGrantQuery(p.QueryText):
			grantCount, out.Grant = grantCount+1, p
		default:
			unexpectedCount++
		}
	}
	addIf(len(outerIdx) != exp.OuterCount, "outer_notices=%d want %d", len(outerIdx), exp.OuterCount)
	addIf(principalCount != exp.PrincipalCount, "principal_notices=%d want %d", principalCount, exp.PrincipalCount)
	addIf(grantCount != exp.GrantCount, "grant_notices=%d want %d", grantCount, exp.GrantCount)
	addIf(unexpectedCount > 0, "unexpected_notices=%d", unexpectedCount)
	if exp.OuterCount == 1 && len(outerIdx) == 1 {
		addIf(outerIdx[0] != len(captured)-1, "outer_notice_index=%d want last (%d)", outerIdx[0], len(captured)-1)
		addIf(out.Outer.ResolverFuncScanNodes != 1, "outer_resolver_func_scans=%d want 1", out.Outer.ResolverFuncScanNodes)
		addIf(exp.OuterQueryExact != "" && strings.TrimSpace(out.Outer.QueryText) != strings.TrimSpace(exp.OuterQueryExact), "outer_query_mismatch got=%q", out.Outer.QueryText)
		addIf(out.Outer.JITTotalMS > 0, "outer_jit=%.2fms want 0", out.Outer.JITTotalMS)
	}
	if exp.GrantCount == 1 && grantCount == 1 {
		for _, want := range exp.GrantExpect {
			addIf(!strings.Contains(out.Grant.QueryText, want), "grant_missing=%q", want)
		}
		for _, forbid := range exp.GrantForbid {
			addIf(strings.Contains(out.Grant.QueryText, forbid), "grant_forbid=%q", forbid)
		}
	}
	return out, errs
}

func mustSimpleExec(ctx context.Context, tb testing.TB, execer interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}, sql string) {
	tb.Helper()
	if _, err := execer.Exec(ctx, sql, pgx.QueryExecModeSimpleProtocol); err != nil {
		tb.Fatalf("exec %q: %v", sql, err)
	}
}

func queryPreparedPlanCounts(ctx context.Context, tb testing.TB, conn *pgxpool.Conn, stmtName string) (genericPlans, customPlans int64) {
	tb.Helper()
	if err := conn.QueryRow(ctx, `SELECT generic_plans, custom_plans FROM pg_prepared_statements WHERE name = $1`, stmtName).Scan(&genericPlans, &customPlans); err != nil {
		tb.Fatalf("query pg_prepared_statements(%s): %v", stmtName, err)
	}
	return genericPlans, customPlans
}

func explainPrepared(ctx context.Context, tb testing.TB, conn *pgxpool.Conn, cacheMode, stmtName, prepSQL, execArgs string, warmups int) explainMetrics {
	tb.Helper()
	mustSimpleExec(ctx, tb, conn, "SET plan_cache_mode = "+cacheMode)
	mustSimpleExec(ctx, tb, conn, "PREPARE "+stmtName+" AS "+prepSQL)
	defer func() { _, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol) }()

	execStmt := "EXECUTE " + stmtName + "(" + execArgs + ")"
	for i := 0; i < warmups; i++ {
		mustQueryDrain(ctx, tb, conn, stmtName, execStmt, pgx.QueryExecModeSimpleProtocol)
	}

	gBefore, cBefore := queryPreparedPlanCounts(ctx, tb, conn, stmtName)
	var raw []byte
	if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) "+execStmt, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
		tb.Fatalf("EXPLAIN %s (%s): %v", stmtName, cacheMode, err)
	}
	gAfter, cAfter := queryPreparedPlanCounts(ctx, tb, conn, stmtName)

	m := parseExplainJSON(tb, raw)
	m.GenericPlansDelta, m.CustomPlansDelta = gAfter-gBefore, cAfter-cBefore
	switch {
	case m.GenericPlansDelta == 1 && m.CustomPlansDelta == 0:
		m.ActualPlanKind = "generic"
	case m.CustomPlansDelta == 1 && m.GenericPlansDelta == 0:
		m.ActualPlanKind = "custom"
	default:
		m.ActualPlanKind = fmt.Sprintf("unexpected(g=%d,c=%d)", m.GenericPlansDelta, m.CustomPlansDelta)
	}
	return m
}

type autoExplainCollector struct {
	mu    sync.Mutex
	plans []explainMetrics
}

func (c *autoExplainCollector) reset() {
	c.mu.Lock()
	c.plans = c.plans[:0]
	c.mu.Unlock()
}

func (c *autoExplainCollector) snapshot() []explainMetrics {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.plans)
}

func openAutoExplainConn(ctx context.Context, tb testing.TB, dbURL string) (*pgx.Conn, *autoExplainCollector) {
	tb.Helper()
	cfg, err := pgx.ParseConfig(dbURL)
	if err != nil {
		tb.Fatalf("pgx.ParseConfig: %v", err)
	}
	col := &autoExplainCollector{}
	cfg.OnNotice = func(_ *pgconn.PgConn, n *pgconn.Notice) {
		if m, ok := parseAutoExplainNotice(n.Message); ok {
			col.mu.Lock()
			col.plans = append(col.plans, m)
			col.mu.Unlock()
		}
	}
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		tb.Fatalf("pgx.ConnectConfig: %v", err)
	}
	tb.Cleanup(func() { closePGConn(conn) })
	const setupSQL = `LOAD 'auto_explain';
		SET auto_explain.log_min_duration = 0; SET auto_explain.log_analyze = on;
		SET auto_explain.log_buffers = on; SET auto_explain.log_verbose = on;
		SET auto_explain.log_format = json; SET auto_explain.log_nested_statements = on;
		SET auto_explain.log_level = notice; SET client_min_messages = notice;`
	if _, err := conn.Exec(ctx, setupSQL, pgx.QueryExecModeSimpleProtocol); err != nil {
		closePGConn(conn)
		tb.Fatalf("configure auto_explain: %v", err)
	}
	return conn, col
}

type worstTracker struct {
	tree, node, loops                float64
	treeLabel, nodeLabel, loopsLabel string
}

func (w *worstTracker) observe(label string, m explainMetrics, th planGuardThresholds) {
	if m.TreeRowVisits > w.tree {
		w.tree, w.treeLabel = m.TreeRowVisits, fmt.Sprintf("%s (bound=%.0f)", label, th.MaxTreeRowVisits)
	}
	if m.MaxNodeRowVisits > w.node {
		w.node, w.nodeLabel = m.MaxNodeRowVisits, fmt.Sprintf("%s [%s] (bound=%.0f)", label, m.MaxNodeDesc, th.MaxNodeRowVisits)
	}
	if m.MaxScanLoops > w.loops {
		w.loops, w.loopsLabel = m.MaxScanLoops, fmt.Sprintf("%s [%s] (bound=%.0f)", label, m.MaxScanDesc, th.MaxScanLoops)
	}
}

func TestResolveHumanDocumentsAccessV2PreparedExplainRegressionPostgres(t *testing.T) {
	ctx := context.Background()
	pool, dbURL := setupIsolatedAccessSetPoolWithURL(t)
	f := seedScaleDocumentAccessFixture(ctx, t, pool)
	d := f.Denominators
	t.Logf("SCALE_DENOMINATORS docs=%d accessible_alice=%d shared_alice=%d owned_alice=%d rooms=%d alice_rooms=%d bindings=%d wiki_pages=%d collabs=%d versions=%d bodies=%d assets=%d recent=%d texts=%d work_items=%d",
		d.TotalDocs, d.AccessibleAlice, d.SharedAlice, d.OwnedAlice, d.Rooms, d.AliceRooms,
		d.Bindings, d.WikiPageBindings, d.DirectCollabs, d.Versions, d.Bodies, d.Assets,
		d.RecentOpens, d.SearchTexts, d.WorkItems)

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	arrLit := func(ids []string) string { return "ARRAY['" + strings.Join(ids, "','") + "']::text[]" }
	sampleArr20 := arrLit(f.SampleIDs20)

	// Scale-derived thresholds anchored to measured fixture denominators.
	docsF, accF, sharedF := float64(d.TotalDocs), float64(d.AccessibleAlice), float64(d.SharedAlice)
	ownedF, bodiesF, bindF := float64(d.OwnedAlice), float64(d.Bodies), float64(d.Bindings)
	recentF, sample20F, roomTaskF := float64(d.RecentOpens), float64(len(f.SampleIDs20)), float64(d.Rooms+d.WorkItems)

	type explainCase struct {
		name, sql, aliceArgs, zeroArgs, aliceLit, zeroLit string
		popBound, zeroBound                               planGuardThresholds
	}
	outerCases := []explainCase{
		{"GetSharedTree", getSharedTreeSQL, fmt.Sprintf("'%s','%s'", f.AccAlice, f.TenantID), fmt.Sprintf("'%s','%s'", f.AccZero, f.TenantID), f.AccAlice, f.AccZero,
			makeGuard(8000, 0, 1, sharedF+64, docsF*1.5, docsF*18), makeGuard(200, 0, 1, 4, docsF*1.2, docsF*2)},
		{"GetStorageSummary", activeStorageSummarySQL, fmt.Sprintf("'%s','%s','%s',20", f.ActorAlice, f.TenantID, f.AccAlice), fmt.Sprintf("'%s','%s','%s',20", f.ActorZero, f.TenantID, f.AccZero), f.AccAlice, f.AccZero,
			makeGuard(5000, 0, 1, 64, docsF*1.5, docsF*28), makeGuard(200, 0, 1, 4, docsF*1.2, docsF*2)},
		{"listIDs_recent", listRecentIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice), fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccZero), f.AccAlice, f.AccZero,
			makeGuard(2000, 0, 1, recentF+16, docsF*1.5, docsF*3), makeGuard(600, 0, 1, recentF+16, bindF*1.2, bindF*2)},
		{"listIDs_shared", listSharedIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice), fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccZero), f.AccAlice, f.AccZero,
			makeGuard(4000, 0, 1, sharedF+64, docsF*1.5, docsF*9), makeGuard(200, 0, 1, 4, bindF*1.2, bindF*2)},
		{"listIDs_owned", listOwnedIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice), fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccZero), f.AccAlice, f.AccZero,
			makeGuard(1000, 0, 1, ownedF+16, max(ownedF, bodiesF)*1.5, (ownedF+bodiesF)*4), makeGuard(200, 0, 1, 4, 100, 200)},
		{"listIDs_shareable", listShareableIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice), fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccZero), f.AccAlice, f.AccZero,
			makeGuard(4000, 0, 1, 64, docsF*1.5, docsF*9), makeGuard(200, 0, 1, 4, bindF*1.2, bindF*2)},
		{"listIDs_unfiled", listUnfiledIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice), fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccZero), f.AccAlice, f.AccZero,
			makeGuard(1000, 0, 1, ownedF+16, max(ownedF, bodiesF)*1.5, (ownedF+bodiesF)*5), makeGuard(200, 0, 1, 4, 100, 200)},
		{"searchHits", searchHitsSQL, fmt.Sprintf("'%s','roadmap',NULL::timestamptz,NULL::text,51,'%s'::text,60", f.AccAlice, f.TenantID), fmt.Sprintf("'%s','roadmap',NULL::timestamptz,NULL::text,51,'%s'::text,60", f.AccZero, f.TenantID), f.AccAlice, f.AccZero,
			makeGuard(12000, 0, 1, accF+64, docsF*1.5, docsF*14), makeGuard(200, 0, 1, 4, bindF*1.2, bindF*2)},
		{"effectiveDocumentsSQL", effectiveDocumentsSQL, fmt.Sprintf("'%s',%s", f.AccAlice, sampleArr20), fmt.Sprintf("'%s',%s", f.AccZero, sampleArr20), f.AccAlice, f.AccZero,
			makeGuard(2000, 10, 1, sample20F+4, docsF*1.5, docsF*3), makeGuard(400, 10, 1, sample20F+4, sample20F*4, sample20F*12)},
	}

	var outerWorst worstTracker
	for _, mode := range []struct {
		label, cacheMode, expectedKind string
		warmups                        int
		requireParam                   bool
	}{
		{"auto_custom", "auto", "custom", 0, false},
		{"auto_warm", "auto", "auto_warm", 7, false},
		{"force_generic", "force_generic_plan", "generic", 0, true},
	} {
		for _, tc := range outerCases {
			for _, who := range []struct {
				label, args, literal string
				bound                planGuardThresholds
			}{
				{"populated", tc.aliceArgs, tc.aliceLit, tc.popBound},
				{"zero_row", tc.zeroArgs, tc.zeroLit, tc.zeroBound},
			} {
				stmtName := fmt.Sprintf("p_%s_%s_%s", strings.ToLower(tc.name), mode.label, who.label)
				m := explainPrepared(ctx, t, conn, mode.cacheMode, stmtName, tc.sql, who.args, mode.warmups)
				th := who.bound
				th.ExpectedPlanKind, th.FoldedLiteral, th.RequireParamToken = mode.expectedKind, who.literal, mode.requireParam

				t.Logf("OUTER %-22s mode=%-13s actual=%-7s user=%-9s plan=%.2fms exec=%.2fms jit=%.2fms bufs=%d subplans=%d tree_visits=%.0f max_node=%.0f [%s] max_loops=%.0f [%s]",
					tc.name, mode.label, m.ActualPlanKind, who.label, m.PlanningMS, m.ExecutionMS, m.JITTotalMS,
					m.SharedHits+m.SharedReads, m.SubPlanCount, m.TreeRowVisits, m.MaxNodeRowVisits, m.MaxNodeDesc, m.MaxScanLoops, m.MaxScanDesc)
				outerWorst.observe(fmt.Sprintf("%s/%s/%s", tc.name, mode.label, who.label), m, th)

				if violations := evaluateExplainGuard(m, th); len(violations) > 0 {
					t.Errorf("OUTER %s (%s/%s) plan guard violations: %s\nplan=%s",
						tc.name, mode.label, who.label, strings.Join(violations, "; "), m.RawJSON)
				}
			}
		}
	}
	t.Logf("OUTER_WORST tree_visits=%.0f (%s) | max_node_visits=%.0f (%s) | max_scan_loops=%.0f (%s)",
		outerWorst.tree, outerWorst.treeLabel, outerWorst.node, outerWorst.nodeLabel, outerWorst.loops, outerWorst.loopsLabel)

	// Prove live outer callers dispatch directly into the expected inner resolver SQL branches (zero drift).
	driftConn, driftCol := openAutoExplainConn(ctx, t, dbURL)
	defer closePGConn(driftConn)
	for _, link := range []struct {
		name, sql                string
		expectInner, forbidInner []string
		args                     []any
	}{
		{"GetSharedTree->branch_null", getSharedTreeSQL, []string{"owned_agents"}, []string{"requested_ids", "candidate_docs"}, []any{f.AccAlice, f.TenantID}},
		{"listIDs_recent->branch_small", listRecentIDsSQL, []string{"candidate_docs"}, []string{"requested_ids", "owned_agents"}, []any{f.AccAlice, 51, nil, nil}},
		{"effectiveDocumentsSQL->branch_small", effectiveDocumentsSQL, []string{"candidate_docs"}, []string{"requested_ids", "owned_agents"}, []any{f.AccAlice, f.SampleIDs20}},
	} {
		driftCol.reset()
		mustQueryDrain(ctx, t, driftConn, link.name, link.sql, link.args...)
		if _, errs := verifyAutoExplainCapture(driftCol.snapshot(), autoExplainExpectation{
			OuterCount: 1, PrincipalCount: 1, GrantCount: 1,
			OuterQueryExact: link.sql, GrantExpect: link.expectInner, GrantForbid: link.forbidInner,
		}); len(errs) > 0 {
			t.Fatalf("outer->inner drift check %s failed: %s", link.name, strings.Join(errs, "; "))
		}
	}
	// Verify empty-account, empty-array, and unknown-account fast-paths execute exact principal/grant counts (grant=0).
	for _, fp := range []struct {
		name, sql          string
		wantPrincipalCount int
		args               []any
	}{
		{"empty_account", "SELECT * FROM resolve_human_documents_access_v2($1)", 0, []any{""}},
		{"empty_array", "SELECT * FROM resolve_human_documents_access_v2($1, ARRAY[]::text[])", 0, []any{f.AccAlice}},
		{"unknown_account", "SELECT * FROM resolve_human_documents_access_v2($1)", 1, []any{"acc_scale_missing"}},
	} {
		driftCol.reset()
		mustQueryDrain(ctx, t, driftConn, fp.name, fp.sql, fp.args...)
		if _, errs := verifyAutoExplainCapture(driftCol.snapshot(), autoExplainExpectation{
			OuterCount: 1, PrincipalCount: fp.wantPrincipalCount, GrantCount: 0, OuterQueryExact: fp.sql,
		}); len(errs) > 0 {
			t.Fatalf("fast-path %s failed: %s", fp.name, strings.Join(errs, "; "))
		}
	}
	closePGConn(driftConn)

	// Inner resolver plan verification via PostgreSQL auto_explain (log_nested_statements = on)
	// using a fresh backend per (branch, user) so PL/pgSQL SPI plan caching progresses cleanly
	// through auto_custom (call 1) -> auto_warm (call 7) -> force_generic (call 8).
	type innerBranchCase struct {
		name, callSQL        string
		expectSub, forbidSub []string
		popBound, zeroBound  planGuardThresholds
	}
	innerCases := []innerBranchCase{
		{"branch_null", "SELECT * FROM resolve_human_documents_access_v2($1)", []string{"owned_agents"}, []string{"requested_ids", "candidate_docs"},
			makeGuard(4000, 0, 1, roomTaskF+16, docsF*1.5, docsF*10), makeGuard(200, 0, 1, 4, bindF*1.2, bindF*2)},
		{"branch_small_20", fmt.Sprintf("SELECT * FROM resolve_human_documents_access_v2($1, %s)", sampleArr20), []string{"candidate_docs"}, []string{"requested_ids", "owned_agents"},
			makeGuard(1000, 0, 1, sample20F+4, bindF*1.2, bindF*4), makeGuard(600, 0, 1, sample20F+4, bindF*1.2, bindF*2)},
		{"branch_small_200", fmt.Sprintf("SELECT * FROM resolve_human_documents_access_v2($1, %s)", arrLit(f.SampleIDs200)), []string{"candidate_docs"}, []string{"requested_ids", "owned_agents"},
			makeGuard(3000, 0, 1, 204, docsF*1.5, docsF*5), makeGuard(2000, 0, 1, 204, docsF*1.5, docsF*3)},
		{"branch_large_201", fmt.Sprintf("SELECT * FROM resolve_human_documents_access_v2($1, %s)", arrLit(f.SampleIDs201)), []string{"requested_ids", "owned_agents"}, []string{"candidate_docs"},
			makeGuard(4000, 0, 1, roomTaskF+16, docsF*1.5, docsF*8), makeGuard(300, 0, 1, 4, bindF*1.2, bindF*2)},
		{"branch_large_400", fmt.Sprintf("SELECT * FROM resolve_human_documents_access_v2($1, %s)", arrLit(f.SampleIDs400)), []string{"requested_ids", "owned_agents"}, []string{"candidate_docs"},
			makeGuard(4000, 0, 1, roomTaskF+16, docsF*1.5, docsF*8), makeGuard(300, 0, 1, 4, bindF*1.2, bindF*2)},
	}

	var innerWorst worstTracker
	innerModes := []struct {
		label, cacheMode, expectedKind string
		warmups                        int
		requireParam                   bool
	}{
		{"auto_custom", "auto", "spi_custom", 0, false},
		{"auto_warm", "auto", "spi_auto_warm", 5, false},
		{"force_generic", "force_generic_plan", "spi_generic", 0, true},
	}
	for _, bc := range innerCases {
		for _, who := range []struct {
			label, acc, actorID string
			bound               planGuardThresholds
		}{
			{"populated", f.AccAlice, f.ActorAlice, bc.popBound},
			{"zero_row", f.AccZero, f.ActorZero, bc.zeroBound},
		} {
			func() {
				aeConn, aeCol := openAutoExplainConn(ctx, t, dbURL)
				defer closePGConn(aeConn)
				for _, mode := range innerModes {
					mustSimpleExec(ctx, t, aeConn, "SET plan_cache_mode = "+mode.cacheMode)
					for i := 0; i < mode.warmups; i++ {
						mustQueryDrain(ctx, t, aeConn, bc.name, bc.callSQL, who.acc)
					}
					aeCol.reset()
					mustQueryDrain(ctx, t, aeConn, bc.name, bc.callSQL, who.acc)
					summary, capErrs := verifyAutoExplainCapture(aeCol.snapshot(), autoExplainExpectation{
						OuterCount: 1, PrincipalCount: 1, GrantCount: 1,
						OuterQueryExact: bc.callSQL, GrantExpect: bc.expectSub, GrantForbid: bc.forbidSub,
					})
					if len(capErrs) > 0 {
						t.Fatalf("inner %s (%s/%s) auto_explain capture mismatch: %s", bc.name, mode.label, who.label, strings.Join(capErrs, "; "))
					}
					principalPlan, branchPlan := summary.Principal, summary.Grant
					if errs := evaluateExplainGuard(*principalPlan, makeGuard(100, 0, 0, 2, 64, 64)); len(errs) > 0 {
						t.Errorf("inner principal %s (%s/%s) violations: %s", bc.name, mode.label, who.label, strings.Join(errs, "; "))
					}
					th := who.bound
					th.ExpectedPlanKind, th.FoldedLiteral, th.RequireParamToken = mode.expectedKind, who.actorID, mode.requireParam
					if mode.label == "auto_warm" && who.label == "populated" {
						th.ExpectedPlanKind, th.RequireParamToken = "spi_generic", true
					}
					spiKind := "generic"
					if strings.Contains(branchPlan.RawJSON, who.actorID) {
						spiKind = "custom"
					}
					t.Logf("INNER %-18s mode=%-13s actual=%-7s user=%-9s jit=%.2fms bufs=%d subplans=%d tree_visits=%.0f max_node=%.0f [%s] max_loops=%.0f [%s]",
						bc.name, mode.label, spiKind, who.label, branchPlan.JITTotalMS,
						branchPlan.SharedHits+branchPlan.SharedReads, branchPlan.SubPlanCount,
						branchPlan.TreeRowVisits, branchPlan.MaxNodeRowVisits, branchPlan.MaxNodeDesc,
						branchPlan.MaxScanLoops, branchPlan.MaxScanDesc)
					innerWorst.observe(fmt.Sprintf("%s/%s/%s", bc.name, mode.label, who.label), *branchPlan, th)
					if errs := evaluateExplainGuard(*branchPlan, th); len(errs) > 0 {
						t.Errorf("INNER %s (%s/%s) plan guard violations: %s\nplan=%s",
							bc.name, mode.label, who.label, strings.Join(errs, "; "), branchPlan.RawJSON)
					}
				}
			}()
		}
	}
	t.Logf("INNER_WORST tree_visits=%.0f (%s) | max_node_visits=%.0f (%s) | max_scan_loops=%.0f (%s)",
		innerWorst.tree, innerWorst.treeLabel, innerWorst.node, innerWorst.nodeLabel, innerWorst.loops, innerWorst.loopsLabel)
}

// TestResolveHumanDocumentsAccessV2ExplainGuardCatchesRepeatedScanPostgres runs
// controlled degraded queries on real PG17 to prove evaluateExplainGuard catches
// repeated LATERAL scans (0 SubPlans, 0ms JIT), quadratic join-filter blowups
// (even with 1 Seq Scan loop and low buffers), and legacy single-row LATERAL SQL.
func TestResolveHumanDocumentsAccessV2ExplainGuardCatchesRepeatedScanPostgres(t *testing.T) {
	ctx := context.Background()
	pool := setupIsolatedAccessSetPool(t)
	f := seedScaleDocumentAccessFixture(ctx, t, pool)
	d := f.Denominators

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	// Degraded Case 1: correlated LATERAL LIMIT 1 rescanning document_context_bindings
	// per accessible document (SubPlanCount=0, JIT=0).
	degradedLateralRescanSQL := `
		SELECT document.id, greatest(document.updated_at, body.updated_at) AS sort_time
		FROM resolve_human_documents_access_v2($1) access
		JOIN documents document ON document.id=access.document_id AND document.status='active'
		LEFT JOIN document_bodies body ON body.document_id=document.id
		LEFT JOIN LATERAL (
			SELECT wiki_binding.id FROM document_context_bindings wiki_binding
			WHERE wiki_binding.document_id=document.id AND wiki_binding.tenant_id=document.tenant_id
			  AND wiki_binding.binding_kind='wiki_page'
			LIMIT 1
		) wb ON true
		WHERE wb.id IS NULL
		ORDER BY sort_time DESC, document.id DESC
		LIMIT $2`
	m1 := explainPrepared(ctx, t, conn, "force_generic_plan", "neg_lat_wiki", degradedLateralRescanSQL, fmt.Sprintf("'%s',51", f.AccAlice), 0)
	th1 := makeGuard(4000, 0, 1, 64, float64(d.TotalDocs)*1.5, float64(d.TotalDocs)*9)
	v1 := evaluateExplainGuard(m1, th1)
	t.Logf("NEGATIVE lateral_wiki_rescan: subplans=%d bufs=%d seq_loops=%.0f scan_loops=%.0f tree_visits=%.0f max_node=%.0f [%s] violations=%v",
		m1.SubPlanCount, m1.SharedHits+m1.SharedReads, m1.MaxGuardedSeqScanLoops, m1.MaxScanLoops, m1.TreeRowVisits, m1.MaxNodeRowVisits, m1.MaxNodeDesc, v1)
	if m1.SubPlanCount != 0 || m1.JITTotalMS != 0 {
		t.Fatalf("negative case 1 expected SubPlanCount=0 and JIT=0, got subplans=%d jit=%.2f", m1.SubPlanCount, m1.JITTotalMS)
	}
	assertViolationPrefixes(t, "negative case 1", v1, []string{"shared_buffers=", "guarded_seq_scan_loops=", "scan_loops=", "max_node_row_visits=", "tree_row_visits="})

	// Degraded Case 2: O(N*M) Join Filter blowup (Rows Removed by Join Filter = accessible_alice * rooms)
	// with SubPlanCount=0, guarded_seq_scan_loops<=1, and buffers under budget, proving
	// per-node and whole-tree (actual + removed) * loops guards catch what buffer/loop checks miss.
	degradedJoinFilterSQL := `
		SELECT d.id
		FROM resolve_human_documents_access_v2($1) a
		JOIN documents d ON d.id = a.document_id AND d.status = 'active'
		WHERE EXISTS (
			SELECT 1 FROM rooms r
			WHERE r.tenant_id = d.tenant_id AND strpos(lower(d.title), lower(r.name)) > 0
		)`
	m2 := explainPrepared(ctx, t, conn, "force_generic_plan", "neg_join_filter", degradedJoinFilterSQL, fmt.Sprintf("'%s'", f.AccAlice), 0)
	th2 := makeGuard(4000, 0, 1, 64, float64(d.TotalDocs)*1.5, float64(d.TotalDocs)*9)
	v2 := evaluateExplainGuard(m2, th2)
	wantJoinRem := float64(d.AccessibleAlice * d.Rooms)
	t.Logf("NEGATIVE join_filter_explosion: subplans=%d bufs=%d seq_loops=%.0f scan_loops=%.0f join_rem=%.0f want_join_rem=%.0f tree_visits=%.0f max_node=%.0f [%s] violations=%v",
		m2.SubPlanCount, m2.SharedHits+m2.SharedReads, m2.MaxGuardedSeqScanLoops, m2.MaxScanLoops, m2.MaxJoinFilterRemoved, wantJoinRem, m2.TreeRowVisits, m2.MaxNodeRowVisits, m2.MaxNodeDesc, v2)
	if m2.SubPlanCount != 0 || m2.MaxGuardedSeqScanLoops > 1 || m2.SharedHits+m2.SharedReads > 4000 {
		t.Fatalf("negative case 2 expected subplans=0 seq_loops<=1 bufs<=4000, got subplans=%d seq_loops=%.0f bufs=%d",
			m2.SubPlanCount, m2.MaxGuardedSeqScanLoops, m2.SharedHits+m2.SharedReads)
	}
	if m2.MaxJoinFilterRemoved != wantJoinRem {
		t.Fatalf("negative case 2 expected Rows Removed by Join Filter=%.0f, got %.0f", wantJoinRem, m2.MaxJoinFilterRemoved)
	}
	assertViolationPrefixes(t, "negative case 2", v2, []string{"max_node_row_visits=", "tree_row_visits="})
	for _, forbid := range []string{"shared_buffers=", "subplans=", "guarded_seq_scan_loops=", "scan_loops="} {
		if hasViolationPrefix(v2, forbid) {
			t.Fatalf("negative case 2 unexpectedly tripped %q: violations=%v", forbid, v2)
		}
	}

	// Degraded Case 3: legacy single-row LATERAL resolve_human_document_access_v2 on listIDs(shared).
	m3 := explainPrepared(ctx, t, conn, "force_generic_plan", "neg_legacy_shared", legacyListIDsSQL,
		fmt.Sprintf("'%s','shared',51,NULL::timestamptz,NULL::text", f.AccAlice), 0)
	th3 := makeGuard(4000, 0, 1, float64(d.SharedAlice)+64, float64(d.TotalDocs)*1.5, float64(d.TotalDocs)*9)
	v3 := evaluateExplainGuard(m3, th3)
	t.Logf("NEGATIVE legacy_lateral_shared: subplans=%d bufs=%d tree_visits=%.0f max_node=%.0f [%s] violations=%v",
		m3.SubPlanCount, m3.SharedHits+m3.SharedReads, m3.TreeRowVisits, m3.MaxNodeRowVisits, m3.MaxNodeDesc, v3)
	assertViolationPrefixes(t, "negative case 3", v3, []string{"shared_buffers=", "subplans=", "guarded_seq_scan_loops=", "scan_loops=", "max_node_row_visits=", "tree_row_visits="})
}

func TestExplainGuardAndAutoExplainVerifierContract(t *testing.T) {
	// P3-1 negative control: guarded_seq_scan_loops= contains "scan_loops=" as a substring,
	// so prefix parsing is required to prevent false-positive passes when MaxScanLoops never fires.
	onlySeq := []string{"guarded_seq_scan_loops=1994 > max 1 (Seq Scan(document_context_bindings))"}
	if !strings.Contains(onlySeq[0], "scan_loops=") || hasViolationPrefix(onlySeq, "scan_loops=") || !hasViolationPrefix(onlySeq, "guarded_seq_scan_loops=") {
		t.Fatalf("prefix parser failed to distinguish scan_loops= from guarded_seq_scan_loops=")
	}
	joinJSON := []byte(`[{"Plan":{"Node Type":"Hash Join","Actual Loops":1,"Actual Rows":0,"Rows Removed by Join Filter":79760}}]`)
	filtJSON := []byte(`[{"Plan":{"Node Type":"Seq Scan","Actual Loops":1,"Actual Rows":0,"Rows Removed by Filter":79760}}]`)
	if parseExplainJSON(t, joinJSON).MaxJoinFilterRemoved != 79760 || parseExplainJSON(t, filtJSON).MaxJoinFilterRemoved != 0 {
		t.Fatalf("join-filter removal metric failed to distinguish Join Filter from Filter")
	}
	// P3-2 negative controls: reject requested_ids on full branch, missing/duplicate/non-last outer notices,
	// duplicate principal/grant executions, and non-zero fast-path grants/principals.
	mkNotice := func(q string, funcScans int) explainMetrics {
		return explainMetrics{QueryText: q, ResolverFuncScanNodes: funcScans}
	}
	pNote := mkNotice("SELECT actor.id FROM public.actors actor WHERE actor.account_id = $1", 0)
	fullGrant := mkNotice("WITH owned_agents AS (), raw_grants AS () SELECT 1", 0)
	largeGrant := mkNotice("WITH requested_ids AS (), owned_agents AS (), raw_grants AS () SELECT 1", 0)
	outerNote := mkNotice("SELECT * FROM resolve_human_documents_access_v2($1)", 1)
	fullExp := autoExplainExpectation{
		OuterCount: 1, PrincipalCount: 1, GrantCount: 1,
		OuterQueryExact: outerNote.QueryText, GrantExpect: []string{"owned_agents"}, GrantForbid: []string{"requested_ids", "candidate_docs"},
	}
	if _, errs := verifyAutoExplainCapture([]explainMetrics{pNote, fullGrant, outerNote}, fullExp); len(errs) != 0 {
		t.Fatalf("valid full capture unexpectedly failed: %v", errs)
	}
	for _, bad := range []struct {
		name  string
		notes []explainMetrics
		exp   autoExplainExpectation
		want  string
	}{
		{"full_rejects_requested_ids", []explainMetrics{pNote, largeGrant, outerNote}, fullExp, "grant_forbid="},
		{"missing_outer_notice", []explainMetrics{pNote, fullGrant}, fullExp, "outer_notices=0"},
		{"outer_not_last", []explainMetrics{outerNote, pNote, fullGrant}, fullExp, "outer_notice_index=0"},
		{"outer_double_func_scan", []explainMetrics{pNote, fullGrant, mkNotice(outerNote.QueryText, 2)}, fullExp, "outer_resolver_func_scans=2"},
		{"outer_query_mismatch", []explainMetrics{pNote, fullGrant, mkNotice("SELECT 1", 1)}, fullExp, "outer_query_mismatch"},
		{"unexpected_nested_notice", []explainMetrics{pNote, fullGrant, mkNotice("SELECT 1", 0), outerNote}, fullExp, "unexpected_notices=1"},
		{"duplicate_principal", []explainMetrics{pNote, pNote, fullGrant, outerNote}, fullExp, "principal_notices=2"},
		{"duplicate_grant", []explainMetrics{pNote, fullGrant, fullGrant, outerNote}, fullExp, "grant_notices=2"},
		{"fast_path_rejects_grant", []explainMetrics{fullGrant, outerNote}, autoExplainExpectation{OuterCount: 1, PrincipalCount: 0, GrantCount: 0, OuterQueryExact: outerNote.QueryText}, "grant_notices=1"},
		{"fast_path_rejects_principal", []explainMetrics{pNote, outerNote}, autoExplainExpectation{OuterCount: 1, PrincipalCount: 0, GrantCount: 0, OuterQueryExact: outerNote.QueryText}, "principal_notices=1"},
	} {
		if _, errs := verifyAutoExplainCapture(bad.notes, bad.exp); !hasViolationPrefix(errs, bad.want) {
			t.Fatalf("%s expected violation %q, got %v", bad.name, bad.want, errs)
		}
	}
}

func median5(vals []explainMetrics) explainMetrics {
	sorted := slices.Clone(vals)
	slices.SortFunc(sorted, func(a, b explainMetrics) int { return cmp.Compare(a.ExecutionMS, b.ExecutionMS) })
	return sorted[len(sorted)/2]
}

// BenchmarkResolveHumanDocumentsAccessV2ScalePostgres measures 5-run warm median
// Before vs After latency, JIT ms, shared buffer hits, SubPlans, and SHA-256
// parity on the 3,000-doc PG17 scale fixture.
func BenchmarkResolveHumanDocumentsAccessV2ScalePostgres(b *testing.B) {
	ctx := context.Background()
	pool := setupIsolatedAccessSetPool(b)
	f := seedScaleDocumentAccessFixture(ctx, b, pool)
	svc := New(pool)
	assertSHA := func(name string, want, got any, err error) string {
		b.Helper()
		if err != nil {
			b.Fatalf("%s: %v", name, err)
		}
		w, g := canonicalSHA256(b, want), canonicalSHA256(b, got)
		if w != g {
			b.Fatalf("scale %s SHA mismatch: before=%s after=%s", name, w, g)
		}
		return g[:16]
	}

	gotTree, err := svc.GetSharedTree(ctx, f.AccAlice, f.TenantID)
	treeSHA := assertSHA("GetSharedTree", runLegacySharedTree(ctx, b, pool, f.AccAlice, f.TenantID), gotTree, err)
	gotSummary, err := svc.GetStorageSummary(ctx, StorageSummaryInput{AccountID: f.AccAlice, TenantID: f.TenantID})
	gotSummary.TrashDocumentsCount, gotSummary.TrashReclaimableBytes, gotSummary.TrashLogicalBytes, gotSummary.TrashSnapshotToken = 0, 0, 0, ""
	sumSHA := assertSHA("GetStorageSummary", runLegacyStorageSummary(ctx, b, pool, f.AccAlice, f.ActorAlice, f.TenantID), gotSummary, err)

	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		b.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	for _, view := range []View{ViewRecent, ViewShared, ViewOwned, ViewShareable, ViewUnfiled} {
		in := ListInput{AccountID: f.AccAlice, View: view, Limit: 50}
		got, listErr := listIDs(ctx, tx, in, nil)
		assertSHA("listIDs/"+string(view), runLegacyListIDs(ctx, b, pool, in, nil), got, listErr)
	}
	searchIn := SearchInput{AccountID: f.AccAlice, Query: "roadmap", TenantID: f.TenantID, Limit: 50}
	gotSearch, err := searchHits(ctx, tx, searchIn, nil)
	searchSHA := assertSHA("searchHits", runLegacySearchHits(ctx, b, pool, searchIn, nil), gotSearch, err)
	b.Logf("SCALE_PARITY_SHA256 GetSharedTree=%s GetStorageSummary=%s searchHits=%s (all 100%% MATCH)", treeSHA, sumSHA, searchSHA)

	conn, err := pool.Acquire(ctx)
	if err != nil {
		b.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	measure5 := func(stmtName, sql, args string) explainMetrics {
		mustSimpleExec(ctx, b, conn, "SET plan_cache_mode = auto")
		mustSimpleExec(ctx, b, conn, "PREPARE "+stmtName+" AS "+sql)
		defer func() { _, _ = conn.Exec(ctx, "DEALLOCATE "+stmtName, pgx.QueryExecModeSimpleProtocol) }()
		execStmt := "EXECUTE " + stmtName + "(" + args + ")"
		for i := 0; i < 7; i++ {
			mustQueryDrain(ctx, b, conn, stmtName, execStmt, pgx.QueryExecModeSimpleProtocol)
		}
		runs := make([]explainMetrics, 5)
		for i := 0; i < 5; i++ {
			var raw []byte
			if err := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execStmt, pgx.QueryExecModeSimpleProtocol).Scan(&raw); err != nil {
				b.Fatalf("run %d %s: %v", i, stmtName, err)
			}
			runs[i] = parseExplainJSON(b, raw)
		}
		return median5(runs)
	}

	sampleArr := "ARRAY['" + strings.Join(f.SampleIDs20, "','") + "']::text[]"
	pairs := []struct{ name, beforeSQL, beforeArgs, afterSQL, afterArgs string }{
		{"GetSharedTree", legacySharedTreeSQL, fmt.Sprintf("'%s','%s'", f.AccAlice, f.TenantID), getSharedTreeSQL, fmt.Sprintf("'%s','%s'", f.AccAlice, f.TenantID)},
		{"listIDs(recent)", legacyListIDsSQL, fmt.Sprintf("'%s','recent',51,NULL::timestamptz,NULL::text", f.AccAlice), listRecentIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice)},
		{"listIDs(shared)", legacyListIDsSQL, fmt.Sprintf("'%s','shared',51,NULL::timestamptz,NULL::text", f.AccAlice), listSharedIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice)},
		{"listIDs(owned)", legacyListIDsSQL, fmt.Sprintf("'%s','owned',51,NULL::timestamptz,NULL::text", f.AccAlice), listOwnedIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice)},
		{"listIDs(shareable)", legacyListIDsSQL, fmt.Sprintf("'%s','shareable',51,NULL::timestamptz,NULL::text", f.AccAlice), listShareableIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice)},
		{"listIDs(unfiled)", legacyListIDsSQL, fmt.Sprintf("'%s','unfiled',51,NULL::timestamptz,NULL::text", f.AccAlice), listUnfiledIDsSQL, fmt.Sprintf("'%s',51,NULL::timestamptz,NULL::text", f.AccAlice)},
		{"searchHits", legacySearchHitsSQL, fmt.Sprintf("'%s','roadmap',NULL::timestamptz,NULL::text,51,'%s'::text,60", f.AccAlice, f.TenantID), searchHitsSQL, fmt.Sprintf("'%s','roadmap',NULL::timestamptz,NULL::text,51,'%s'::text,60", f.AccAlice, f.TenantID)},
		{"effectiveDocumentsSQL(20)", legacyEffectiveDocumentsSQL, fmt.Sprintf("'%s',%s", f.AccAlice, sampleArr), effectiveDocumentsSQL, fmt.Sprintf("'%s',%s", f.AccAlice, sampleArr)},
	}

	b.ResetTimer()
	for b.Loop() {
		for _, p := range pairs {
			bm, am := measure5("b_before", p.beforeSQL, p.beforeArgs), measure5("b_after", p.afterSQL, p.afterArgs)
			b.Logf("BENCH %-26s | BEFORE: exec=%7.2fms plan=%5.2fms jit=%6.2fms hits=%7d subplans=%d | AFTER: exec=%6.2fms plan=%5.2fms jit=%4.2fms hits=%6d subplans=%d | speedup=%.1fx",
				p.name, bm.ExecutionMS, bm.PlanningMS, bm.JITTotalMS, bm.SharedHits+bm.SharedReads, bm.SubPlanCount,
				am.ExecutionMS, am.PlanningMS, am.JITTotalMS, am.SharedHits+am.SharedReads, am.SubPlanCount, bm.ExecutionMS/max(am.ExecutionMS, 0.001))
		}
		b1a := measure5("b_st_1a", legacyStorageTotalsSQL, fmt.Sprintf("'%s','%s','%s'", f.ActorAlice, f.TenantID, f.AccAlice))
		b1b := measure5("b_st_1b", legacyStorageTopSQL, fmt.Sprintf("'%s','%s','%s',20", f.ActorAlice, f.TenantID, f.AccAlice))
		b1c := measure5("b_st_1c", legacyStorageByOwnerSQL, fmt.Sprintf("'%s','%s','%s'", f.ActorAlice, f.TenantID, f.AccAlice))
		afterSum := measure5("b_st_after", activeStorageSummarySQL, fmt.Sprintf("'%s','%s','%s',20", f.ActorAlice, f.TenantID, f.AccAlice))
		beforeExec := b1a.ExecutionMS + b1b.ExecutionMS + b1c.ExecutionMS
		b.Logf("BENCH %-26s | BEFORE(1A+1B+1C): exec=%7.2fms plan=%5.2fms jit=%6.2fms hits=%7d subplans=%d | AFTER(1Q): exec=%6.2fms plan=%5.2fms jit=%4.2fms hits=%6d subplans=%d | speedup=%.1fx",
			"GetStorageSummary", beforeExec, b1a.PlanningMS+b1b.PlanningMS+b1c.PlanningMS, b1a.JITTotalMS+b1b.JITTotalMS+b1c.JITTotalMS,
			b1a.SharedHits+b1a.SharedReads+b1b.SharedHits+b1b.SharedReads+b1c.SharedHits+b1c.SharedReads, b1a.SubPlanCount+b1b.SubPlanCount+b1c.SubPlanCount,
			afterSum.ExecutionMS, afterSum.PlanningMS, afterSum.JITTotalMS, afterSum.SharedHits+afterSum.SharedReads, afterSum.SubPlanCount,
			beforeExec/max(afterSum.ExecutionMS, 0.001))
	}
}
