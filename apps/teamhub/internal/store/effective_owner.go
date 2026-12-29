package store

import "github.com/jackc/pgx/v5/pgtype"

// EffectiveRegistrationOwner resolves the canonical effective Human owner of an
// Agent registration: user_artifact_owner_actor_id, falling back to
// represented_human_actor_id and then created_by_actor_id.
func EffectiveRegistrationOwner(userArtifactOwner, representedHuman pgtype.Text, createdBy string) string {
	if userArtifactOwner.Valid && userArtifactOwner.String != "" {
		return userArtifactOwner.String
	}
	if representedHuman.Valid && representedHuman.String != "" {
		return representedHuman.String
	}
	return createdBy
}
