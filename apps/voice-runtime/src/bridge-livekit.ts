import {
  AudioFrame,
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  RemoteAudioTrack,
  Room,
  RoomEvent,
  TrackPublishOptions,
  TrackSource,
  type RemoteParticipant,
  type RemoteTrackPublication,
} from "@livekit/rtc-node";
import {
  bridgeSampleRate,
  liveTopic,
  type BridgeMedia,
  type ConnectBridgeMedia,
} from "./bridge.js";
import { parseSafeJson } from "./local-companion/loopback.js";

/** The Live worker publishes its reply under this track name. */
const liveReplyTrackName = "linger-live-reply";
/** Reply audio reaches the phone in 20 ms messages. */
const replyFrameMs = 20;
/** Hard cap on incoming LiveKit data packets decoded into JSON. */
const maxLiveDataPayloadBytes = 64 * 1024;

export interface LiveKitMediaDeps {
  readonly createRoom?: () => Room;
  readonly createAudioSource?: (
    sampleRate: number,
    numChannels: number,
  ) => AudioSource;
  readonly createLocalAudioTrack?: (
    name: string,
    source: AudioSource,
  ) => LocalAudioTrack;
  readonly createAudioStream?: (
    track: RemoteAudioTrack,
    options: {
      sampleRate: number;
      numChannels: number;
      frameSizeMs: number;
    },
  ) => ReadableStream<AudioFrame>;
  readonly isRemoteAudioTrack?: (track: unknown) => track is RemoteAudioTrack;
}

interface ActiveReplyReader {
  readonly reader: ReadableStreamDefaultReader<AudioFrame>;
  readonly track: RemoteAudioTrack;
  cleaned: boolean;
}

/**
 * Joins the VoiceSession's Room with the phone's grant and publishes the
 * microphone as a browser does: source microphone, no DTX, RED on. For Live
 * it subscribes only to the Runtime's reply track.
 */
export async function connectLiveKitMedia(
  input: Parameters<ConnectBridgeMedia>[0],
  deps?: LiveKitMediaDeps,
): Promise<BridgeMedia> {
  const publisher = `publisher-${input.voiceSessionId}`;
  const live = input.purpose === "chat_live";
  const createRoom = deps?.createRoom ?? (() => new Room());
  const createAudioSource =
    deps?.createAudioSource ??
    ((sampleRate, numChannels) => new AudioSource(sampleRate, numChannels));
  const createLocalAudioTrack =
    deps?.createLocalAudioTrack ??
    ((name, source) => LocalAudioTrack.createAudioTrack(name, source));
  const createAudioStream =
    deps?.createAudioStream ??
    ((track, options) => new AudioStream(track, options));
  const isRemoteAudioTrack =
    deps?.isRemoteAudioTrack ??
    ((track: unknown): track is RemoteAudioTrack =>
      track instanceof RemoteAudioTrack);

  const room = createRoom();
  const readers = new Set<ActiveReplyReader>();
  let closed = false;
  const fromRuntime = (participant: RemoteParticipant | undefined) =>
    participant !== undefined && participant.identity !== publisher;
  const subscribe = (
    publication: RemoteTrackPublication,
    participant: RemoteParticipant,
  ) => {
    if (closed) return;
    if (publication.name === liveReplyTrackName && fromRuntime(participant))
      publication.setSubscribed(true);
  };
  const cleanupEntry = async (entry: ActiveReplyReader) => {
    if (entry.cleaned) return;
    entry.cleaned = true;
    readers.delete(entry);
    await entry.reader.cancel().catch(() => {});
    try {
      entry.reader.releaseLock();
    } catch {
      // Ignore if reader lock is already released.
    }
    try {
      entry.track.closeAudioStreams();
    } catch {
      // Ignore if native track streams are already closed.
    }
  };
  const cancelReplyReaders = async () => {
    for (const entry of [...readers]) await cleanupEntry(entry);
  };
  const readReply = async (track: RemoteAudioTrack) => {
    if (closed) return;
    const stream = createAudioStream(track, {
      sampleRate: bridgeSampleRate,
      numChannels: 1,
      frameSizeMs: replyFrameMs,
    });
    const reader = stream.getReader();
    const entry: ActiveReplyReader = { reader, track, cleaned: false };
    readers.add(entry);
    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done || closed) break;
        input.handlers.replyAudio(value.data);
      }
    } finally {
      await cleanupEntry(entry);
    }
  };
  if (live) {
    room.on(RoomEvent.TrackPublished, subscribe);
    room.on(RoomEvent.TrackSubscribed, (track, publication, participant) => {
      if (closed) return;
      if (
        isRemoteAudioTrack(track) &&
        publication.name === liveReplyTrackName &&
        fromRuntime(participant)
      )
        void readReply(track).catch(() => undefined);
    });
    room.on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      if (
        closed ||
        topic !== liveTopic ||
        !fromRuntime(participant) ||
        payload.byteLength > maxLiveDataPayloadBytes
      )
        return;
      let event: unknown;
      try {
        event = parseSafeJson(new TextDecoder().decode(payload));
      } catch {
        return;
      }
      input.handlers.liveEvent(event);
    });
  }
  room.on(RoomEvent.Disconnected, () => {
    if (!closed) input.handlers.disconnected();
  });
  const source = createAudioSource(bridgeSampleRate, 1);
  const track = createLocalAudioTrack("microphone", source);
  try {
    await room.connect(input.url, input.credential, {
      autoSubscribe: false,
      dynacast: false,
    });
    const local = room.localParticipant;
    if (!local) throw new Error("LiveKit participant is unavailable");
    const publication = await local.publishTrack(
      track,
      new TrackPublishOptions({
        source: TrackSource.SOURCE_MICROPHONE,
        dtx: false,
        red: true,
      }),
    );
    if (live)
      for (const participant of room.remoteParticipants.values())
        for (const remote of participant.trackPublications.values())
          subscribe(remote, participant);
    const media: BridgeMedia = {
      trackSid: publication.sid ?? "",
      get queuedMs() {
        return source.queuedDuration;
      },
      async capture(samples) {
        await source.captureFrame(
          new AudioFrame(samples, bridgeSampleRate, 1, samples.length),
        );
      },
      async publishLive(payload) {
        await local.publishData(
          new TextEncoder().encode(JSON.stringify(payload)),
          { reliable: true, topic: liveTopic },
        );
      },
      async close() {
        if (closed) return;
        closed = true;
        room.removeAllListeners();
        await cancelReplyReaders();
        if (publication.sid)
          await local.unpublishTrack(publication.sid).catch(() => {});
        await track.close().catch(() => {});
        await source.close().catch(() => {});
        await room.disconnect().catch(() => {});
      },
    };
    return media;
  } catch (error) {
    closed = true;
    room.removeAllListeners();
    await cancelReplyReaders();
    await track.close().catch(() => {});
    await source.close().catch(() => {});
    await room.disconnect().catch(() => {});
    throw error;
  }
}
