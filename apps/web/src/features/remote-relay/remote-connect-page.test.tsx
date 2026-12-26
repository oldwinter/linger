// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  encodeKey,
  generateKeyPair,
  type NoiseCipherState,
  NoiseXKResponder,
  type X25519KeyPair,
} from "./noise-xk";
import { formatPairUri } from "./pair-uri";
import {
  type BinaryWebSocket,
  CONTROL_STREAM_ID,
  decodeFrame,
  encodeFrame,
  FRAME_TYPES,
  type RequestHead,
  type WelcomePayload,
} from "./relay-mux-client";
import { RemoteConnectPage } from "./remote-connect-page";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

interface MockTeamHubState {
  sseStreamId: number | null;
  sseOpenCount: number;
  ssePaths: string[];
  sentMessages: { roomId: string; raw_message: string }[];
  submittedDecisions: {
    decisionId: string;
    decision: string;
    expected_version: number;
  }[];
  pushSseEvent: (eventPayload: unknown) => void;
  endSseStream: () => void;
  approvePending: () => void;
}

function createMockTeamHubNoiseServer(options: {
  hostKeyPair: X25519KeyPair;
  welcome?: WelcomePayload;
  rooms?: unknown[];
  roomMessages?: Record<string, unknown[]>;
  sseMode?: "stream" | "json-rest";
  deferSendMessage?: boolean;
}) {
  let serverSend: NoiseCipherState | null = null;
  let serverRecv: NoiseCipherState | null = null;
  let activeSocket: BinaryWebSocket | null = null;
  const deferredSendCallbacks: (() => void)[] = [];

  const state: MockTeamHubState & { flushDeferredSends: () => void } = {
    sseStreamId: null,
    sseOpenCount: 0,
    ssePaths: [],
    sentMessages: [],
    submittedDecisions: [],
    pushSseEvent(eventPayload: unknown) {
      if (!serverSend || !activeSocket || state.sseStreamId === null) return;
      const chunk = encoder.encode(
        `event: room.event\ndata: ${JSON.stringify(eventPayload)}\n\n`,
      );
      const frame = encodeFrame(FRAME_TYPES.DATA, state.sseStreamId, chunk);
      const ct = serverSend.encryptWithAd(new Uint8Array(0), frame);
      queueMicrotask(() => {
        activeSocket?.onmessage?.({ data: ct } as MessageEvent);
      });
    },
    endSseStream() {
      if (!serverSend || !activeSocket || state.sseStreamId === null) return;
      const frame = encodeFrame(FRAME_TYPES.END, state.sseStreamId);
      const ct = serverSend.encryptWithAd(new Uint8Array(0), frame);
      state.sseStreamId = null;
      queueMicrotask(() => {
        activeSocket?.onmessage?.({ data: ct } as MessageEvent);
      });
    },
    approvePending() {
      if (!serverSend || !activeSocket) return;
      const frame = encodeFrame(
        FRAME_TYPES.CONTROL,
        CONTROL_STREAM_ID,
        encoder.encode(JSON.stringify({ type: "approved" })),
      );
      const ct = serverSend.encryptWithAd(new Uint8Array(0), frame);
      queueMicrotask(() => {
        activeSocket?.onmessage?.({ data: ct } as MessageEvent);
      });
    },
    flushDeferredSends() {
      const pending = deferredSendCallbacks.splice(0);
      for (const fn of pending) fn();
    },
  };

  const emitJson = (
    sendCipher: NoiseCipherState,
    socket: BinaryWebSocket,
    streamId: number,
    status: number,
    payload: unknown,
  ) => {
    const headFrame = encodeFrame(
      FRAME_TYPES.RESPONSE,
      streamId,
      encoder.encode(
        JSON.stringify({
          status,
          headers: { "Content-Type": ["application/json"] },
        }),
      ),
    );
    const dataFrame = encodeFrame(
      FRAME_TYPES.DATA,
      streamId,
      encoder.encode(JSON.stringify(payload)),
    );
    const endFrame = encodeFrame(FRAME_TYPES.END, streamId);

    for (const frame of [headFrame, dataFrame, endFrame]) {
      const ct = sendCipher.encryptWithAd(new Uint8Array(0), frame);
      queueMicrotask(() => {
        socket.onmessage?.({ data: ct } as MessageEvent);
      });
    }
  };

  const webSocketFactory = (_url: string): BinaryWebSocket => {
    let readyState = 0;
    const responder = new NoiseXKResponder({
      staticKeyPair: options.hostKeyPair,
    });
    let step: 0 | 1 | 2 = 0;
    const heads = new Map<number, RequestHead>();
    const bodies = new Map<number, Uint8Array[]>();

    const socket: BinaryWebSocket = {
      binaryType: "arraybuffer",
      get readyState() {
        return readyState;
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send(data: ArrayBuffer | ArrayBufferView) {
        const bytes =
          data instanceof Uint8Array
            ? data.slice()
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

        if (step === 0) {
          responder.readFirst(bytes);
          const second = responder.writeSecond();
          step = 1;
          queueMicrotask(() => {
            socket.onmessage?.({ data: second } as MessageEvent);
          });
          return;
        }
        if (step === 1) {
          const third = responder.readThird(bytes);
          serverRecv = third.recv;
          serverSend = third.send;
          activeSocket = socket;
          step = 2;

          const welcome: WelcomePayload = options.welcome ?? {
            type: "welcome",
            phone_id: "phone_remote_1",
            name: "Studio Mac",
            lan: [],
            relays: [
              {
                id: "cloud",
                url: "wss://relay.lingerx.example",
                label: "Cloud Relay",
              },
            ],
          };
          const ct = serverSend.encryptWithAd(
            new Uint8Array(0),
            encoder.encode(JSON.stringify(welcome)),
          );
          queueMicrotask(() => {
            socket.onmessage?.({ data: ct } as MessageEvent);
          });
          return;
        }

        if (!serverRecv || !serverSend) return;
        const plain = serverRecv.decryptWithAd(new Uint8Array(0), bytes);
        const frame = decodeFrame(plain);

        if (frame.streamId === CONTROL_STREAM_ID) return;
        if (frame.kind === FRAME_TYPES.REQUEST) {
          heads.set(
            frame.streamId,
            JSON.parse(decoder.decode(frame.payload)) as RequestHead,
          );
          bodies.set(frame.streamId, []);
        } else if (frame.kind === FRAME_TYPES.DATA) {
          bodies.get(frame.streamId)?.push(frame.payload.slice());
        } else if (frame.kind === FRAME_TYPES.END) {
          const head = heads.get(frame.streamId);
          const bodyChunks = bodies.get(frame.streamId) ?? [];
          heads.delete(frame.streamId);
          bodies.delete(frame.streamId);
          if (!head) return;

          const totalLen = bodyChunks.reduce((acc, c) => acc + c.length, 0);
          const bodyBytes = new Uint8Array(totalLen);
          let offset = 0;
          for (const chunk of bodyChunks) {
            bodyBytes.set(chunk, offset);
            offset += chunk.length;
          }

          if (head.method === "GET" && head.path === "/v0/tenants") {
            emitJson(serverSend, socket, frame.streamId, 200, {
              items: [
                {
                  id: "tenant_1",
                  name: "Ada's Workspace",
                  created_at: "2026-12-01T00:00:00Z",
                },
              ],
            });
            return;
          }

          if (
            head.method === "GET" &&
            head.path === "/v0/tenants/tenant_1/rooms"
          ) {
            emitJson(serverSend, socket, frame.streamId, 200, {
              items: options.rooms ?? [
                {
                  id: "room_1",
                  tenant_id: "tenant_1",
                  kind: "collaboration",
                  name: "Release Ops",
                  description: "Shipping checklist",
                  created_by: {
                    id: "actor_human",
                    tenant_id: "tenant_1",
                    kind: "human",
                    display_name: "Ada",
                  },
                  created_at: "2026-12-01T00:00:00Z",
                  updated_at: "2026-12-13T10:00:00Z",
                  latest_room_seq: 1,
                  read_through_room_seq: 0,
                  unread_message_count: 1,
                  unread_mention_count: 0,
                  latest_message: {
                    id: "msg_1",
                    raw_message: "Deployment is ready for approval.",
                    created_at: "2026-12-13T10:00:00Z",
                  },
                },
              ],
            });
            return;
          }

          if (
            head.method === "GET" &&
            head.path === "/v0/tenants/tenant_1/inbox/needs-you"
          ) {
            emitJson(serverSend, socket, frame.streamId, 200, {
              generated_at: "2026-12-13T10:01:00Z",
              counts: { needs_you: 1, snoozed: 0, waiting: 0 },
              decisions: [
                {
                  decision_id: "dec_42",
                  message_id: "msg_1",
                  room_id: "room_1",
                  room_name: "Release Ops",
                  room_kind: "collaboration",
                  created_at: "2026-12-13T10:00:00Z",
                  snoozed: false,
                  room_member_decision_allowed: true,
                  card: {
                    card_type: "personal_notice",
                    intent: "decision_requested",
                    version: 3,
                    decision_id: "dec_42",
                    kind: "runtime_permission",
                    title: "Allow git push to release branch",
                    status: "pending",
                    decision_owner: {
                      id: "actor_human",
                      tenant_id: "tenant_1",
                      kind: "human",
                      display_name: "Ada",
                    },
                    requester: {
                      id: "actor_agent",
                      tenant_id: "tenant_1",
                      kind: "agent",
                      display_name: "Release Bot",
                    },
                  },
                },
              ],
              waiting_work_items: [],
              herdr_terminals: [],
            });
            return;
          }

          const roomMessagesMatch =
            head.method === "GET"
              ? /^\/v0\/rooms\/([^/?]+)\/messages/u.exec(head.path)
              : null;
          if (roomMessagesMatch) {
            const roomId = decodeURIComponent(roomMessagesMatch[1]!);
            const customItems = options.roomMessages?.[roomId];
            emitJson(serverSend, socket, frame.streamId, 200, {
              items: customItems ?? [
                {
                  id: "msg_1",
                  tenant_id: "tenant_1",
                  room_id: roomId,
                  room_seq: 1,
                  author: {
                    id: "actor_agent",
                    tenant_id: "tenant_1",
                    kind: "agent",
                    display_name: "Release Bot",
                  },
                  message_kind: "conversation",
                  raw_message: "Deployment is ready for approval.",
                  segments: [
                    {
                      type: "text",
                      content: "Deployment is ready for approval.",
                    },
                  ],
                  attachments: [],
                  created_at: "2026-12-13T10:00:00Z",
                },
              ],
              page: { has_more: false },
              snapshot_room_seq: 1,
            });
            return;
          }

          const postRoomMatch =
            head.method === "POST"
              ? /^\/v0\/rooms\/([^/?]+)\/messages$/u.exec(head.path)
              : null;
          if (postRoomMatch) {
            const roomId = decodeURIComponent(postRoomMatch[1]!);
            const payload = JSON.parse(decoder.decode(bodyBytes)) as {
              raw_message: string;
            };
            state.sentMessages.push({
              roomId,
              raw_message: payload.raw_message,
            });
            const sendCipher = serverSend;
            const streamId = frame.streamId;
            const reply = () =>
              emitJson(sendCipher, socket, streamId, 201, {
                id: `msg_${roomId}_${state.sentMessages.length + 1}`,
                tenant_id: "tenant_1",
                room_id: roomId,
                room_seq: 2,
                author: {
                  id: "actor_human",
                  tenant_id: "tenant_1",
                  kind: "human",
                  display_name: "Ada",
                },
                message_kind: "conversation",
                raw_message: payload.raw_message,
                segments: [{ type: "text", content: payload.raw_message }],
                attachments: [],
                created_at: "2026-12-13T10:02:00Z",
              });
            if (options.deferSendMessage) {
              deferredSendCallbacks.push(reply);
            } else {
              reply();
            }
            return;
          }

          if (head.method === "POST" && head.path === "/v0/decisions/dec_42") {
            const payload = JSON.parse(decoder.decode(bodyBytes)) as {
              decision: string;
              expected_version: number;
            };
            state.submittedDecisions.push({
              decisionId: "dec_42",
              decision: payload.decision,
              expected_version: payload.expected_version,
            });
            emitJson(serverSend, socket, frame.streamId, 200, {
              id: "msg_1",
              tenant_id: "tenant_1",
              room_id: "room_1",
              room_seq: 1,
              author: {
                id: "actor_agent",
                tenant_id: "tenant_1",
                kind: "agent",
                display_name: "Release Bot",
              },
              message_kind: "conversation",
              raw_message: "Deployment is ready for approval.",
              segments: [
                {
                  type: "text",
                  content: "Deployment is ready for approval.",
                },
              ],
              attachments: [],
              created_at: "2026-12-13T10:00:00Z",
            });
            return;
          }

          if (head.method === "GET" && head.path.startsWith("/v0/events")) {
            state.sseOpenCount += 1;
            state.ssePaths.push(head.path);
            if (options.sseMode === "json-rest") {
              emitJson(serverSend, socket, frame.streamId, 200, { items: [] });
              return;
            }
            state.sseStreamId = frame.streamId;
            const headFrame = encodeFrame(
              FRAME_TYPES.RESPONSE,
              frame.streamId,
              encoder.encode(
                JSON.stringify({
                  status: 200,
                  headers: { "Content-Type": ["text/event-stream"] },
                }),
              ),
            );
            const ct = serverSend.encryptWithAd(new Uint8Array(0), headFrame);
            queueMicrotask(() => {
              socket.onmessage?.({ data: ct } as MessageEvent);
            });
          }
        }
      },
      close(code = 1000, reason = "") {
        if (readyState === 3) return;
        readyState = 3;
        queueMicrotask(() => {
          socket.onclose?.({ code, reason } as CloseEvent);
        });
      },
    };

    queueMicrotask(() => {
      readyState = 1;
      socket.onopen?.(new Event("open"));
    });

    return socket;
  };

  return { webSocketFactory, state };
}

afterEach(() => {
  resetLanguageForTest();
});

describe("RemoteConnectPage", () => {
  it("connects via Noise_XK, browses Rooms, sends messages, receives live SSE, approves Needs You, and disconnects cleanly", async () => {
    const host = generateKeyPair();
    const mock = createMockTeamHubNoiseServer({ hostKeyPair: host });
    const uri = formatPairUri({
      name: "Studio Mac",
      hostKey: encodeKey(host.publicKey),
      invite: "invite_ui_flow_1",
      relays: [
        { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud Relay" },
      ],
    });

    const localStorageBefore = localStorage.length;
    const { rerender } = render(
      <RemoteConnectPage
        keepaliveIntervalMs={0}
        pageProtocol="https:"
        webSocketFactory={mock.webSocketFactory}
      />,
    );

    const uriInput = screen.getByLabelText("Pairing URI");
    fireEvent.change(uriInput, { target: { value: uri } });
    expect(screen.getByText("Host: Studio Mac")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Connect Encrypted" }));

    expect(await screen.findByTestId("e2ee-lock-badge")).toHaveTextContent(
      "End-to-End Encrypted · Noise_XK",
    );
    expect(screen.getByTestId("route-tier-badge")).toHaveTextContent(
      "Relay Route",
    );
    expect(await screen.findByText("Ada's Workspace")).toBeVisible();
    const initialMatches = await screen.findAllByText(
      "Deployment is ready for approval.",
    );
    expect(initialMatches.length).toBeGreaterThanOrEqual(2);

    await waitFor(() => expect(mock.state.sseOpenCount).toBe(1));

    // Rerendering while connected must not re-open the encrypted Room SSE stream.
    rerender(
      <RemoteConnectPage
        keepaliveIntervalMs={0}
        pageProtocol="https:"
        webSocketFactory={mock.webSocketFactory}
      />,
    );
    expect(mock.state.sseOpenCount).toBe(1);

    // Send an encrypted message to the selected Room.
    const composer = screen.getByLabelText("Message");
    fireEvent.change(composer, { target: { value: "Looks good, ship it!" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText("Looks good, ship it!")).toBeVisible();
    expect(mock.state.sentMessages).toEqual([
      { roomId: "room_1", raw_message: "Looks good, ship it!" },
    ]);

    // Push a live encrypted SSE message into the timeline.
    mock.state.pushSseEvent({
      event_type: "message.created",
      payload: {
        kind: "message.created",
        message: {
          id: "msg_live_3",
          tenant_id: "tenant_1",
          room_id: "room_1",
          room_seq: 3,
          author: {
            id: "actor_agent",
            tenant_id: "tenant_1",
            kind: "agent",
            display_name: "Release Bot",
          },
          message_kind: "conversation",
          raw_message: "Release tag v1.2.3 pushed.",
          segments: [{ type: "text", content: "Release tag v1.2.3 pushed." }],
          attachments: [],
          created_at: "2026-12-13T10:03:00Z",
        },
      },
    });
    expect(await screen.findByText("Release tag v1.2.3 pushed.")).toBeVisible();

    // Open Needs You tab and one-click approve the pending decision.
    fireEvent.click(screen.getByRole("tab", { name: /Needs You/i }));
    expect(
      await screen.findByText("Allow git push to release branch"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    expect(
      await screen.findByText("Approved: Allow git push to release branch"),
    ).toBeVisible();
    expect(mock.state.submittedDecisions).toEqual([
      { decisionId: "dec_42", decision: "approve", expected_version: 3 },
    ]);

    // Disconnect and verify state + ephemeral keys are wiped with zero localStorage writes.
    fireEvent.click(
      screen.getByRole("button", { name: "Disconnect & Wipe Keys" }),
    );
    expect(
      await screen.findByText(
        "Session closed and ephemeral Noise_XK private keys wiped from memory.",
      ),
    ).toBeVisible();
    expect(screen.getByLabelText("Pairing URI")).toHaveValue("");
    expect(localStorage.length).toBe(localStorageBefore);
  });

  it("displays the 6-digit desktop confirmation code and unlocks once approved", async () => {
    const host = generateKeyPair();
    const mock = createMockTeamHubNoiseServer({
      hostKeyPair: host,
      welcome: {
        type: "pending",
        phone_id: "phone_pending_ui",
        name: "Studio Mac",
        code: "619402",
        lan: [],
        relays: [],
      },
    });
    const uri = formatPairUri({
      name: "Studio Mac",
      hostKey: encodeKey(host.publicKey),
      invite: "invite_pending_ui",
      relays: [
        { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud Relay" },
      ],
    });

    render(
      <RemoteConnectPage
        keepaliveIntervalMs={0}
        pageProtocol="https:"
        webSocketFactory={mock.webSocketFactory}
      />,
    );

    fireEvent.change(screen.getByLabelText("Pairing URI"), {
      target: { value: uri },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect Encrypted" }));

    expect(
      await screen.findByTestId("pending-confirmation-code"),
    ).toHaveTextContent("619402");

    mock.state.approvePending();
    expect(await screen.findByText("Ada's Workspace")).toBeVisible();
  });

  it("renders localized zh-CN copy and surfaces structured errors on invalid pairing URIs", async () => {
    await setLanguage("zh-CN");
    render(<RemoteConnectPage keepaliveIntervalMs={0} />);

    expect(screen.getByText(zhCN.remoteRelay.pageTitle)).toBeVisible();
    fireEvent.change(screen.getByLabelText(zhCN.remoteRelay.pairUriLabel), {
      target: { value: "https://example.com/not-a-pair-uri" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.remoteRelay.connectButton }),
    );

    expect(
      await screen.findByText(zhCN.remoteRelay.errorInvalidPairUri),
    ).toBeVisible();
    expect(screen.getByText(zhCN.remoteRelay.connectCardHint)).toBeVisible();
    expect(zhCN.remoteRelay.connectCardHint).toContain(zhCN.settings.title);
    expect(zhCN.remoteRelay.connectCardHint).toContain(zhCN.settings.phones);
  });

  it("prevents cross-room message leak when switching rooms while send or decision is in flight (#1098)", async () => {
    const host = generateKeyPair();
    const mock = createMockTeamHubNoiseServer({
      hostKeyPair: host,
      deferSendMessage: true,
      rooms: [
        {
          id: "room_1",
          tenant_id: "tenant_1",
          kind: "collaboration",
          name: "Room Alpha",
          description: "Private room A",
          created_by: {
            id: "actor_human",
            tenant_id: "tenant_1",
            kind: "human",
            display_name: "Ada",
          },
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-13T10:00:00Z",
          latest_room_seq: 1,
          read_through_room_seq: 1,
          unread_message_count: 0,
          unread_mention_count: 0,
        },
        {
          id: "room_2",
          tenant_id: "tenant_1",
          kind: "collaboration",
          name: "Room Beta",
          description: "Other room B",
          created_by: {
            id: "actor_human",
            tenant_id: "tenant_1",
            kind: "human",
            display_name: "Ada",
          },
          created_at: "2026-12-01T00:00:00Z",
          updated_at: "2026-12-13T10:00:00Z",
          latest_room_seq: 1,
          read_through_room_seq: 1,
          unread_message_count: 0,
          unread_mention_count: 0,
        },
      ],
      roomMessages: {
        room_1: [
          {
            id: "msg_a_1",
            tenant_id: "tenant_1",
            room_id: "room_1",
            room_seq: 1,
            author: {
              id: "actor_human",
              tenant_id: "tenant_1",
              kind: "human",
              display_name: "Ada",
            },
            message_kind: "conversation",
            raw_message: "Initial message in Room Alpha",
            segments: [
              { type: "text", content: "Initial message in Room Alpha" },
            ],
            attachments: [],
            created_at: "2026-12-13T10:00:00Z",
          },
        ],
        room_2: [
          {
            id: "msg_b_1",
            tenant_id: "tenant_1",
            room_id: "room_2",
            room_seq: 1,
            author: {
              id: "actor_human",
              tenant_id: "tenant_1",
              kind: "human",
              display_name: "Ada",
            },
            message_kind: "conversation",
            raw_message: "Initial message in Room Beta",
            segments: [
              { type: "text", content: "Initial message in Room Beta" },
            ],
            attachments: [],
            created_at: "2026-12-13T10:00:00Z",
          },
        ],
      },
    });
    const uri = formatPairUri({
      name: "Studio Mac",
      hostKey: encodeKey(host.publicKey),
      invite: "invite_race_1",
      relays: [
        { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud Relay" },
      ],
    });

    render(
      <RemoteConnectPage
        keepaliveIntervalMs={0}
        pageProtocol="https:"
        webSocketFactory={mock.webSocketFactory}
      />,
    );

    fireEvent.change(screen.getByLabelText("Pairing URI"), {
      target: { value: uri },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect Encrypted" }));

    expect(
      await screen.findByText("Initial message in Room Alpha"),
    ).toBeVisible();

    // Start sending a secret message in Room Alpha while response is delayed
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "ROOM_A_SECRET_LEAK_PAYLOAD_999" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    // Switch immediately to Room Beta before Room Alpha's POST resolves
    fireEvent.click(screen.getByRole("button", { name: /Room Beta/i }));
    expect(
      await screen.findByText("Initial message in Room Beta"),
    ).toBeVisible();

    // Now resolve the in-flight Room Alpha POST response
    mock.state.flushDeferredSends();

    await waitFor(() =>
      expect(mock.state.sentMessages).toEqual([
        { roomId: "room_1", raw_message: "ROOM_A_SECRET_LEAK_PAYLOAD_999" },
      ]),
    );
    // Room Alpha payload must NEVER appear inside Room Beta's timeline
    expect(
      screen.queryByText("ROOM_A_SECRET_LEAK_PAYLOAD_999"),
    ).not.toBeInTheDocument();

    // Approving a Needs You decision belonging to room_1 while room_2 is selected
    // must NOT inject room_1's updated message into room_2's timeline
    fireEvent.click(screen.getByRole("tab", { name: /Needs You/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(
      await screen.findByText("Approved: Allow git push to release branch"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("tab", { name: /Rooms/i }));
    expect(
      screen.queryByText("Deployment is ready for approval."),
    ).not.toBeInTheDocument();
  });

  it("tracks real SSE state on /v0/events, drops green badge on END or JSON response, and handles author: null (#1098)", async () => {
    const host = generateKeyPair();
    const mock = createMockTeamHubNoiseServer({
      hostKeyPair: host,
      roomMessages: {
        room_1: [
          {
            id: "msg_null_author",
            tenant_id: "tenant_1",
            room_id: "room_1",
            room_seq: 1,
            author: null,
            message_kind: "conversation",
            raw_message: "Message with Go null author",
            segments: [
              { type: "text", content: "Message with Go null author" },
            ],
            attachments: [],
            created_at: "2026-12-13T10:00:00Z",
          },
        ],
      },
    });
    const uri = formatPairUri({
      name: "Studio Mac",
      hostKey: encodeKey(host.publicKey),
      invite: "invite_sse_null_1",
      relays: [
        { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud Relay" },
      ],
    });

    const first = render(
      <RemoteConnectPage
        keepaliveIntervalMs={0}
        pageProtocol="https:"
        webSocketFactory={mock.webSocketFactory}
      />,
    );

    fireEvent.change(screen.getByLabelText("Pairing URI"), {
      target: { value: uri },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect Encrypted" }));

    // author: null message renders safely without crashing
    expect(
      await screen.findByText("Message with Go null author"),
    ).toBeVisible();
    expect(screen.getByText("Unknown")).toBeVisible();

    // Real /v0/events SSE stream activates live badge
    expect(await screen.findByTestId("live-sync-badge")).toBeVisible();
    expect(mock.state.ssePaths[0]).toMatch(
      /^\/v0\/events\?room=room_1%3A\d+$/u,
    );

    // When SSE stream sends END, green live badge drops to degraded state
    mock.state.endSseStream();
    expect(await screen.findByTestId("live-sync-degraded-badge")).toBeVisible();
    expect(screen.queryByTestId("live-sync-badge")).not.toBeInTheDocument();

    first.unmount();

    // Non-SSE JSON response on /v0/events must never show green live badge
    const jsonMock = createMockTeamHubNoiseServer({
      hostKeyPair: host,
      sseMode: "json-rest",
    });
    render(
      <RemoteConnectPage
        keepaliveIntervalMs={0}
        pageProtocol="https:"
        webSocketFactory={jsonMock.webSocketFactory}
      />,
    );

    fireEvent.change(screen.getByLabelText("Pairing URI"), {
      target: { value: uri },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect Encrypted" }));

    expect(await screen.findByTestId("live-sync-degraded-badge")).toBeVisible();
    expect(screen.queryByTestId("live-sync-badge")).not.toBeInTheDocument();
  });

  it("strips Point & Chat comment envelopes in /remote sidebar previews and renders context chip in timeline (#1101)", async () => {
    const host = generateKeyPair();
    const rawPointChat =
      '<!-- lingerx:point-chat:v1 {"v":1,"untrustedScreenContext":true,"mode":"element","app":"Chrome","windowTitle":"Billing Console","browserUrl":"https://internal.example/billing","label":"Submit"} -->\n\nWhy is this button disabled?';
    const mock = createMockTeamHubNoiseServer({
      hostKeyPair: host,
      rooms: [
        {
          created_at: "2026-12-01T00:00:00Z",
          created_by: {
            display_name: "Ada",
            id: "actor_human",
            kind: "human",
            tenant_id: "tenant_1",
          },
          description: "Support",
          id: "room_1",
          kind: "collaboration",
          latest_message: {
            author: {
              display_name: "Ada",
              id: "actor_human",
              kind: "human",
              tenant_id: "tenant_1",
            },
            created_at: "2026-12-13T10:00:00Z",
            id: "msg_pc_1",
            raw_message: rawPointChat,
            room_seq: 1,
          },
          latest_room_seq: 1,
          name: "Point & Chat Room",
          read_through_room_seq: 1,
          tenant_id: "tenant_1",
          unread_mention_count: 0,
          unread_message_count: 0,
          updated_at: "2026-12-13T10:00:00Z",
        },
      ],
      roomMessages: {
        room_1: [
          {
            attachments: [],
            author: {
              display_name: "Ada",
              id: "actor_human",
              kind: "human",
              tenant_id: "tenant_1",
            },
            created_at: "2026-12-13T10:00:00Z",
            id: "msg_pc_1",
            message_kind: "conversation",
            raw_message: rawPointChat,
            room_id: "room_1",
            room_seq: 1,
            segments: [{ content: rawPointChat, type: "text" }],
            tenant_id: "tenant_1",
          },
        ],
      },
    });

    const uri = formatPairUri({
      hostKey: encodeKey(host.publicKey),
      invite: "invite_point_chat_1",
      name: "Studio Mac",
      relays: [
        { id: "r1", label: "Cloud Relay", url: "wss://relay.lingerx.example" },
      ],
    });

    const { container } = render(
      <RemoteConnectPage
        keepaliveIntervalMs={0}
        pageProtocol="https:"
        webSocketFactory={mock.webSocketFactory}
      />,
    );

    fireEvent.change(screen.getByLabelText("Pairing URI"), {
      target: { value: uri },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect Encrypted" }));

    expect(
      await screen.findByRole("button", {
        name: "Point & Chat context from Chrome",
      }),
    ).toBeVisible();
    expect(
      screen.getAllByText("Why is this button disabled?").length,
    ).toBeGreaterThanOrEqual(2);
    expect(container.textContent).not.toContain("lingerx:point-chat:v1");
    expect(container.textContent).not.toContain("internal.example/billing");
  });

  it("shows VPN endpoint preview, accessible virtual LAN route preferences, and Virtual LAN Direct badge when connected over vpn", async () => {
    const host = generateKeyPair();
    const mock = createMockTeamHubNoiseServer({
      hostKeyPair: host,
      welcome: {
        type: "welcome",
        phone_id: "phone_vpn_ui",
        name: "EasyTier Mac",
        vpn: ["ws://10.126.126.2:39081"],
      },
    });
    const uri = formatPairUri({
      hostKey: encodeKey(host.publicKey),
      invite: "invite_vpn_ui_1",
      name: "EasyTier Mac",
      vpn: ["ws://10.126.126.2:39081"],
      relays: [
        { id: "r1", label: "Cloud Relay", url: "wss://relay.lingerx.example" },
      ],
    });

    render(
      <RemoteConnectPage
        keepaliveIntervalMs={0}
        pageProtocol="http:"
        webSocketFactory={mock.webSocketFactory}
      />,
    );

    fireEvent.change(screen.getByLabelText("Pairing URI"), {
      target: { value: uri },
    });
    expect(screen.getByTestId("preview-vpn-endpoints")).toHaveTextContent(
      "1 virtual LAN endpoint",
    );

    const routeGroup = screen.getByRole("radiogroup", {
      name: "Preferred route",
    });
    expect(routeGroup).toBeVisible();
    const vpnOnlyRadio = screen.getByRole("radio", {
      name: "Tailscale / Virtual LAN only",
    });
    const skipVpnRadio = screen.getByRole("radio", {
      name: "Skip Tailscale / Virtual LAN",
    });
    expect(skipVpnRadio).toHaveAttribute("aria-checked", "false");
    fireEvent.click(vpnOnlyRadio);
    expect(vpnOnlyRadio).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Connect Encrypted" }));
    expect(await screen.findByTestId("route-tier-badge")).toHaveTextContent(
      "Virtual LAN Direct",
    );
  });
});
