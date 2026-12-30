package store

import "github.com/jackc/pgx/v5/pgtype"

// EffectiveRegistrationOwner resolves the canonical effective Human owner of an
// Agent registration with exact PostgreSQL COALESCE semantics:
// COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id).
// Only NULL (Valid == false) falls through to the next candidate; non-NULL
// values (including valid-empty or whitespace strings) are returned verbatim.
func EffectiveRegistrationOwner(userArtifactOwner, representedHuman pgtype.Text, createdBy string) string {
	if userArtifactOwner.Valid {
		return userArtifactOwner.String
	}
	if representedHuman.Valid {
		return representedHuman.String
	}
	return createdBy
}
