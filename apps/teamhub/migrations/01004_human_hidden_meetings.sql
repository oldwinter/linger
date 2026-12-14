-- +goose Up
CREATE TABLE public.hidden_meetings (
    tenant_id text NOT NULL,
    owner_actor_id text NOT NULL,
    capture_session_id text NOT NULL,
    hidden_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, owner_actor_id, capture_session_id),
    CONSTRAINT hidden_meetings_owner_fkey
        FOREIGN KEY (owner_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT hidden_meetings_capture_fkey
        FOREIGN KEY (capture_session_id) REFERENCES public.capture_sessions(id) ON DELETE CASCADE
);

CREATE INDEX hidden_meetings_capture_idx
    ON public.hidden_meetings USING btree (capture_session_id);

-- Expose per-Human hidden meetings alongside legacy capture_sessions.hidden_at
-- rows (owner_actor_id IS NULL) while keeping existing columns in order.
CREATE OR REPLACE VIEW memory_source.hidden_meetings AS
 SELECT tenant_id,
    id AS capture_session_id,
    NULL::text AS owner_actor_id
   FROM public.capture_sessions
  WHERE hidden_at IS NOT NULL
UNION ALL
 SELECT tenant_id,
    capture_session_id,
    owner_actor_id
   FROM public.hidden_meetings;

-- +goose Down
DROP VIEW memory_source.hidden_meetings;
CREATE VIEW memory_source.hidden_meetings AS
 SELECT tenant_id,
    id AS capture_session_id
   FROM public.capture_sessions
  WHERE hidden_at IS NOT NULL;
DROP TABLE public.hidden_meetings;
