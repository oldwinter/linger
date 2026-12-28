package meetingworkspace

import "context"

// SetUpdateCompletedReplayBodyHookForTest overrides the best-effort post-commit
// completed-replay body update inside tests so failure paths are verified
// deterministically without altering the production Service API.
func SetUpdateCompletedReplayBodyHookForTest(
	s *Service,
	fn func(ctx context.Context, scope, operation, key string, body []byte) error,
) {
	s.updateCompletedReplayBodyHook = fn
}
