-- name: GetWorkItemAcceptance :one
SELECT * FROM work_item_acceptance WHERE work_item_id=$1 AND tenant_id=$2;

-- name: HasWorkItemAcceptance :one
SELECT EXISTS (SELECT 1 FROM work_item_acceptance WHERE work_item_id=$1 AND tenant_id=$2);

-- name: SaveWorkItemAcceptance :execrows
INSERT INTO work_item_acceptance (work_item_id, tenant_id, reviewer_actor_id, revision, review)
VALUES ($1,$2,$3,$4,$5)
ON CONFLICT (work_item_id) DO UPDATE SET revision=EXCLUDED.revision, review=EXCLUDED.review
WHERE work_item_acceptance.reviewer_actor_id=EXCLUDED.reviewer_actor_id
  AND work_item_acceptance.revision=EXCLUDED.revision-1;

-- name: IsAcceptanceSponsor :one
SELECT EXISTS (SELECT 1 FROM agent_registrations
 WHERE tenant_id=$1 AND actor_id=$2
   AND COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id)=sqlc.arg(sponsor_actor_id)::text
   AND status='active');

-- name: ListAcceptanceAgents :many
SELECT actor.id, actor.display_name,
       COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)::text AS effective_owner_actor_id,
       registration.status
FROM work_item_assignments assignment
JOIN actors actor ON actor.id=assignment.actor_id AND actor.tenant_id=assignment.tenant_id
JOIN agent_registrations registration ON registration.actor_id=actor.id AND registration.tenant_id=actor.tenant_id
WHERE assignment.work_item_id=$1 AND assignment.tenant_id=$2 AND actor.kind='agent'
ORDER BY actor.id
FOR SHARE OF registration;

-- name: ListAcceptanceComments :many
-- Keep bound comments available as newer messages arrive.
WITH recent AS (
    SELECT id FROM work_item_comments
    WHERE work_item_id=ANY(sqlc.arg(items)::text[]) AND deleted_at IS NULL
    ORDER BY created_at DESC,id DESC LIMIT 50
)
SELECT c.id,c.work_item_id,c.version,c.body,a.display_name FROM work_item_comments c
JOIN actors a ON a.id=c.author_actor_id AND a.tenant_id=c.tenant_id
WHERE c.work_item_id=ANY(sqlc.arg(items)::text[]) AND c.deleted_at IS NULL
  AND (c.id IN (SELECT id FROM recent) OR c.id=ANY(sqlc.arg(bound)::text[]))
ORDER BY c.created_at DESC,c.id DESC;
