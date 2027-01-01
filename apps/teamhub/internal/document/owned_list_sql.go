package document

// ownedCaptureBlockCTEsSQL identifies capture-linked active Documents owned by
// the Human principal that fail canonical capture isolation (3B departed, 3C
// removed creator, 3D hidden capture, deleting room, depth-2 thread, or rejoin
// gap) with zero correlated SubPlans so listOwnedIDsSQL and listUnfiledIDsSQL
// exclude blocked capture Documents before pagination without causing 404
// hydration mismatches in getMany.
const ownedCaptureBlockCTEsSQL = `
	owned_capture_docs AS MATERIALIZED (
		SELECT cap.transcript_document_id AS document_id
		FROM principal p
		JOIN capture_sessions cap
		  ON cap.tenant_id = p.tenant_id
		 AND cap.transcript_document_id IS NOT NULL
		JOIN documents d
		  ON d.id = cap.transcript_document_id
		 AND d.tenant_id = p.tenant_id
		 AND d.owner_actor_id = p.id
		 AND d.status = 'active'
		UNION
		SELECT cap.document_id AS document_id
		FROM principal p
		JOIN capture_sessions cap
		  ON cap.tenant_id = p.tenant_id
		 AND cap.document_id IS NOT NULL
		JOIN documents d
		  ON d.id = cap.document_id
		 AND d.tenant_id = p.tenant_id
		 AND d.owner_actor_id = p.id
		 AND d.status = 'active'
		UNION
		SELECT cap.source_audio_document_id AS document_id
		FROM principal p
		JOIN capture_sessions cap
		  ON cap.tenant_id = p.tenant_id
		 AND cap.source_audio_document_id IS NOT NULL
		JOIN documents d
		  ON d.id = cap.source_audio_document_id
		 AND d.tenant_id = p.tenant_id
		 AND d.owner_actor_id = p.id
		 AND d.status = 'active'
	),
	owned_capture_id_array AS MATERIALIZED (
		SELECT COALESCE(array_agg(ocd.document_id), '{}'::text[]) AS ids
		FROM owned_capture_docs ocd
	),
	allowed_owned_captures AS MATERIALIZED (
		SELECT access.document_id
		FROM owned_capture_id_array oc
		CROSS JOIN LATERAL resolve_human_documents_access_v2($1, oc.ids) access
		WHERE cardinality(oc.ids) > 0
	),
	blocked_owned_captures AS MATERIALIZED (
		SELECT ocd.document_id
		FROM owned_capture_docs ocd
		LEFT JOIN allowed_owned_captures aoc ON aoc.document_id = ocd.document_id
		WHERE aoc.document_id IS NULL
	)`

// listOwnedIDsSQL reads active Documents owned by an active (non-suspended,
// non-offboarded) Human via documents_owner_idx while excluding blocked
// capture-linked Documents so pagination and getMany hydration never 404.
const listOwnedIDsSQL = `
	WITH principal AS MATERIALIZED (
		SELECT actor.id, actor.tenant_id
		FROM actors actor
		LEFT JOIN enterprise_memberships em_actor
		  ON em_actor.tenant_id = actor.tenant_id
		 AND em_actor.actor_id = actor.id
		 AND em_actor.status <> 'active'
		LEFT JOIN enterprise_memberships em_acct
		  ON em_acct.tenant_id = actor.tenant_id
		 AND em_acct.account_id = actor.account_id
		 AND em_acct.status <> 'active'
		WHERE actor.account_id = $1
		  AND actor.kind = 'human'
		  AND em_actor.id IS NULL
		  AND em_acct.id IS NULL
	),` + ownedCaptureBlockCTEsSQL + `
	SELECT document.id,
	       greatest(document.updated_at, body.updated_at) AS sort_time
	FROM principal
	JOIN documents document
	  ON document.tenant_id = principal.tenant_id
	 AND document.owner_actor_id = principal.id
	 AND document.status = 'active'
	LEFT JOIN blocked_owned_captures boc ON boc.document_id = document.id
	LEFT JOIN document_bodies body ON body.document_id = document.id
	WHERE boc.document_id IS NULL
` + excludeWikiSourceItemsSQL + listViewCursorOrderSQL

// listUnfiledIDsSQL reads active unfiled Documents owned by an active Human via
// documents_owner_idx, anti-joins against materialized personal placements, and
// excludes blocked capture-linked Documents before pagination.
const listUnfiledIDsSQL = `
	WITH principal AS MATERIALIZED (
		SELECT actor.id, actor.tenant_id
		FROM actors actor
		LEFT JOIN enterprise_memberships em_actor
		  ON em_actor.tenant_id = actor.tenant_id
		 AND em_actor.actor_id = actor.id
		 AND em_actor.status <> 'active'
		LEFT JOIN enterprise_memberships em_acct
		  ON em_acct.tenant_id = actor.tenant_id
		 AND em_acct.account_id = actor.account_id
		 AND em_acct.status <> 'active'
		WHERE actor.account_id = $1
		  AND actor.kind = 'human'
		  AND em_actor.id IS NULL
		  AND em_acct.id IS NULL
	), placed_docs AS MATERIALIZED (
		SELECT DISTINCT placement.document_id
		FROM document_placements placement
		JOIN principal ON principal.id = placement.owner_human_actor_id
		WHERE placement.scope_kind = 'personal'
		  AND placement.node_kind = 'document'
		  AND placement.deleted_at IS NULL
	),` + ownedCaptureBlockCTEsSQL + `
	SELECT document.id,
	       greatest(document.updated_at, body.updated_at) AS sort_time
	FROM principal
	JOIN documents document
	  ON document.tenant_id = principal.tenant_id
	 AND document.owner_actor_id = principal.id
	 AND document.status = 'active'
	LEFT JOIN document_bodies body ON body.document_id = document.id
	LEFT JOIN placed_docs pd ON pd.document_id = document.id
	LEFT JOIN blocked_owned_captures boc ON boc.document_id = document.id
	WHERE pd.document_id IS NULL
	  AND boc.document_id IS NULL
` + excludeWikiSourceItemsSQL + listViewCursorOrderSQL

const listPersonalWikiIDsSQL = `
	WITH wiki_bound_docs AS MATERIALIZED (
		SELECT DISTINCT binding.document_id, binding.tenant_id
		FROM document_context_bindings binding
		WHERE binding.wiki_id = $1
		  AND binding.binding_kind IN ('wiki_source', 'wiki_page')
		  AND binding.status = 'active'
	),
	wiki_capture_docs AS MATERIALIZED (
		SELECT wbd.document_id
		FROM wiki_bound_docs wbd
		JOIN capture_sessions cap
		  ON cap.transcript_document_id = wbd.document_id
		 AND cap.tenant_id = wbd.tenant_id
		UNION
		SELECT wbd.document_id
		FROM wiki_bound_docs wbd
		JOIN capture_sessions cap
		  ON cap.document_id = wbd.document_id
		 AND cap.tenant_id = wbd.tenant_id
		UNION
		SELECT wbd.document_id
		FROM wiki_bound_docs wbd
		JOIN capture_sessions cap
		  ON cap.source_audio_document_id = wbd.document_id
		 AND cap.tenant_id = wbd.tenant_id
	),
	wiki_capture_id_array AS MATERIALIZED (
		SELECT COALESCE(array_agg(wcd.document_id), '{}'::text[]) AS ids
		FROM wiki_capture_docs wcd
	),
	allowed_wiki_captures AS MATERIALIZED (
		SELECT access.document_id
		FROM wiki_capture_id_array wc
		CROSS JOIN LATERAL resolve_human_documents_access_v2($5, wc.ids) access
		WHERE cardinality(wc.ids) > 0
	),
	blocked_wiki_captures AS MATERIALIZED (
		SELECT wcd.document_id
		FROM wiki_capture_docs wcd
		LEFT JOIN allowed_wiki_captures awc ON awc.document_id = wcd.document_id
		WHERE awc.document_id IS NULL
	)
	SELECT document.id,
	       greatest(document.updated_at, body.updated_at) AS updated_at
	FROM wiki_bound_docs wbd
	JOIN documents document
	  ON document.id = wbd.document_id
	 AND document.tenant_id = wbd.tenant_id
	 AND document.status = 'active'
	LEFT JOIN blocked_wiki_captures bwc ON bwc.document_id = document.id
	LEFT JOIN document_bodies body ON body.document_id = document.id
	WHERE bwc.document_id IS NULL
	  AND ($2::timestamptz IS NULL OR (greatest(document.updated_at, body.updated_at), document.id) < ($2, $3))
	ORDER BY greatest(document.updated_at, body.updated_at) DESC, document.id DESC
	LIMIT $4
`
