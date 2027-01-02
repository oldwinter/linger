package collaboration

// agentActiveParticipationSQL requires the Agent itself to be actively
// participating in membership.room_id (left_at IS NULL) and, when the Agent is
// an AnotherMe registration, also requires its owning Human to hold active
// non-departed membership in membership.room_id without a suspended or
// offboarded enterprise membership.
const agentActiveParticipationSQL = `
     AND NOT EXISTS (
       SELECT 1
         FROM public.room_member_states agent_dep
        WHERE agent_dep.room_id = membership.room_id
          AND agent_dep.actor_id = membership.actor_id
          AND agent_dep.participation_epoch_id = membership.membership_epoch_id
          AND agent_dep.left_at IS NOT NULL
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.agent_registrations am_reg
        WHERE am_reg.actor_id = membership.actor_id
          AND am_reg.tenant_id = membership.tenant_id
          AND am_reg.agent_type = 'anotherme'
          AND NOT EXISTS (
            SELECT 1
              FROM public.room_members owner_mem
              JOIN public.actors owner_actor
                ON owner_actor.id = owner_mem.actor_id
               AND owner_actor.tenant_id = owner_mem.tenant_id
               AND owner_actor.kind = 'human'
             WHERE owner_mem.tenant_id = membership.tenant_id
               AND owner_mem.room_id = membership.room_id
               AND owner_mem.actor_id = am_reg.represented_human_actor_id
               AND NOT EXISTS (
                 SELECT 1
                   FROM public.room_member_states owner_dep
                  WHERE owner_dep.room_id = owner_mem.room_id
                    AND owner_dep.actor_id = owner_mem.actor_id
                    AND owner_dep.participation_epoch_id = owner_mem.membership_epoch_id
                    AND owner_dep.left_at IS NOT NULL
               )
               AND NOT EXISTS (
                 SELECT 1
                   FROM public.enterprise_memberships em
                  WHERE em.tenant_id = owner_actor.tenant_id
                    AND em.status IN ('suspended', 'offboarded')
                    AND (
                      em.actor_id = owner_actor.id
                      OR (owner_actor.account_id IS NOT NULL AND em.account_id = owner_actor.account_id)
                    )
               )
          )
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.rooms sc_room
         JOIN public.room_members parent_mem
           ON parent_mem.room_id = sc_room.side_chat_of_room_id
          AND parent_mem.tenant_id = membership.tenant_id
          AND parent_mem.actor_id = membership.actor_id
         JOIN public.room_member_states parent_dep
           ON parent_dep.room_id = parent_mem.room_id
          AND parent_dep.actor_id = parent_mem.actor_id
          AND parent_dep.participation_epoch_id = parent_mem.membership_epoch_id
          AND parent_dep.left_at IS NOT NULL
        WHERE sc_room.id = membership.room_id
          AND sc_room.tenant_id = membership.tenant_id
          AND sc_room.side_chat_of_room_id IS NOT NULL
     )
     AND NOT EXISTS (
       SELECT 1
         FROM public.rooms sc_room
         JOIN public.agent_registrations am_reg
           ON am_reg.actor_id = membership.actor_id
          AND am_reg.tenant_id = membership.tenant_id
          AND am_reg.agent_type = 'anotherme'
         JOIN public.room_members parent_owner_mem
           ON parent_owner_mem.room_id = sc_room.side_chat_of_room_id
          AND parent_owner_mem.tenant_id = membership.tenant_id
          AND parent_owner_mem.actor_id = am_reg.represented_human_actor_id
         JOIN public.room_member_states parent_owner_dep
           ON parent_owner_dep.room_id = parent_owner_mem.room_id
          AND parent_owner_dep.actor_id = parent_owner_mem.actor_id
          AND parent_owner_dep.participation_epoch_id = parent_owner_mem.membership_epoch_id
          AND parent_owner_dep.left_at IS NOT NULL
        WHERE sc_room.id = membership.room_id
          AND sc_room.tenant_id = membership.tenant_id
          AND sc_room.side_chat_of_room_id IS NOT NULL
     )`

// anotherMeOwnerFloorSQL computes the owning Human's membership event floor in
// r.id when membership.actor_id is an AnotherMe registration so AnotherMe never
// reads below either its own or its owning Human's rejoin floor.
const anotherMeOwnerFloorForMembershipSQL = `coalesce((
         SELECT f.floor_room_seq
           FROM public.agent_registrations am_reg
           JOIN public.room_members owner_mem
             ON owner_mem.tenant_id = membership.tenant_id
            AND owner_mem.room_id = membership.room_id
            AND owner_mem.actor_id = am_reg.represented_human_actor_id
           JOIN public.room_membership_event_floors f
             ON f.membership_epoch_id = owner_mem.membership_epoch_id
            AND f.room_id = r.id
          WHERE am_reg.actor_id = membership.actor_id
            AND am_reg.tenant_id = membership.tenant_id
            AND am_reg.agent_type = 'anotherme'
          LIMIT 1
       ), 0)`

// anotherMeOwnerFloorForAuthorizedRowSQL matches authorized_rooms rows where
// r.membership_room_id holds the access room and r.actor_id is the Agent.
const anotherMeOwnerFloorForAuthorizedRowSQL = `coalesce((
         SELECT f.floor_room_seq
           FROM public.agent_registrations am_reg
           JOIN public.room_members owner_mem
             ON owner_mem.tenant_id = r.tenant_id
            AND owner_mem.room_id = r.membership_room_id
            AND owner_mem.actor_id = am_reg.represented_human_actor_id
           JOIN public.room_membership_event_floors f
             ON f.membership_epoch_id = owner_mem.membership_epoch_id
            AND f.room_id = r.id
          WHERE am_reg.actor_id = r.actor_id
            AND am_reg.tenant_id = r.tenant_id
            AND am_reg.agent_type = 'anotherme'
          LIMIT 1
       ), 0)`
