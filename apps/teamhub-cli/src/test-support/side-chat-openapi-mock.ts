export function maybeRespondSideChatEndpoint(
  endpoint: string,
): Response | undefined {
  if (endpoint.endsWith("/side-chats/list"))
    return Response.json({
      items: [
        {
          id: "side_one",
          tenant_id: "tenant_one",
          side_chat_of_room_id: "room_one",
          side_chat_kind: "standard",
          title: "Release branch",
          run_state: "idle",
          unread_message_count: 0,
          created_at: "2026-12-08T10:00:00Z",
          updated_at: "2026-12-08T10:00:00Z",
        },
      ],
    });
  if (endpoint.endsWith("/side-chats/create"))
    return Response.json(
      {
        id: "side_one",
        tenant_id: "tenant_one",
        side_chat_of_room_id: "room_one",
        side_chat_kind: "standard",
        title: "Release branch",
        run_state: "idle",
        unread_message_count: 0,
        created_at: "2026-12-08T10:00:00Z",
        updated_at: "2026-12-08T10:00:00Z",
      },
      { status: 201 },
    );
  if (endpoint.endsWith("/side-chats/update"))
    return Response.json({
      id: "side_one",
      tenant_id: "tenant_one",
      side_chat_of_room_id: "room_one",
      side_chat_kind: "standard",
      title: "Reviewed branch",
      run_state: "idle",
      unread_message_count: 0,
      created_at: "2026-12-08T10:00:00Z",
      updated_at: "2026-12-08T10:00:00Z",
    });
  if (endpoint.endsWith("/side-chats/recap"))
    return Response.json(
      {
        side_chat: {
          id: "side_one",
          tenant_id: "tenant_one",
          side_chat_of_room_id: "room_one",
          title: "Reviewed branch",
          run_state: "idle",
          unread_message_count: 0,
          created_at: "2026-12-08T10:00:00Z",
          updated_at: "2026-12-08T10:00:00Z",
        },
        message: {
          id: "message_recap",
          author_kind: "human",
          body: "Decision recorded.",
          created_at: "2026-12-08T10:00:00Z",
        },
      },
      { status: 201 },
    );
  if (endpoint.endsWith("/side-chats/compare"))
    return Response.json({
      tenant_id: "tenant_one",
      title: "Release branch",
      context: [],
      main: [],
      branch: [],
    });
  if (endpoint.endsWith("/side-chats/delete"))
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_side_1",
      room_id: "room_one",
      message_id: "msg_side_1",
      expires_at: "2026-12-08T15:00:00Z",
      action_code: "side_chat.delete",
      action_summary: "Permanently delete Side Cabin",
    });
  return undefined;
}
