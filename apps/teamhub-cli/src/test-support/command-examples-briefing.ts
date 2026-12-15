export const briefingWavFixtureBytes = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66,
  0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x80, 0x3e,
  0x00, 0x00, 0x00, 0x7d, 0x00, 0x00, 0x02, 0x00, 0x10, 0x00, 0x64, 0x61, 0x74,
  0x61, 0x00, 0x00, 0x00, 0x00,
]);

export const briefingCommandExamples: Record<string, string[]> = {
  briefing_asr_status: [],
  briefing_asr_refresh: [],
  briefing_asr_action: [
    "load",
    "--model",
    "whisper-small",
    "--language",
    "auto",
    "--rationale",
    "Prepare offline speech transcription",
  ],
  briefing_tts_status: [],
  briefing_tts_refresh: [],
  briefing_tts_action: [
    "configure",
    "--model",
    "kokoro-82m",
    "--voice",
    "af_heart",
    "--speed",
    "1.0",
    "--rationale",
    "Set briefing narrator voice",
  ],
  briefing_tts_speak: [
    "--text",
    "Good morning, checks are green.",
    "--voice",
    "af_heart",
    "-o",
    "playground/tts-out.wav",
  ],
  briefing_context: [],
  briefing_barge_in: [
    "--briefing-id",
    "brief_example_1",
    "--chapter",
    "Morning Recap",
    "--utterance",
    "Follow up with Alice on release notes.",
  ],
  briefing_latest: [],
  briefing_generate: ["--style", "solo", "--duration", "180"],
  briefing_audio: ["brief_example_1", "0", "-o", "playground/chapter-00.wav"],
  briefing_transcribe: ["playground/clip.wav", "--language", "auto"],
  briefing_dj_speak: [
    "--event",
    "milestone",
    "--summary",
    "All briefing parity checks passed.",
    "-o",
    "playground/dj-out.wav",
  ],
};

const sampleBriefingSession = {
  audio_stripped: true,
  manifest: {
    id: "brief_example_1",
    title: "Morning Commute Briefing",
    style: "solo",
    generated_by: "voice-companion",
    created_at: "2026-12-15T08:00:00Z",
    total_duration_ms: 45000,
    target_duration_sec: 180,
    audio_format: "audio/wav",
    chapters: [
      {
        chapter_id: "ch_0",
        index: 0,
        title: "Morning Recap",
        speaker: "Linger",
        speaker_role: "host",
        voice_profile_id: "af_heart",
        text: "Good morning. Two pull requests merged overnight.",
        start_ms: 0,
        end_ms: 45000,
        duration_ms: 45000,
        has_audio: true,
        content_type: "audio/wav",
        sample_rate_hz: 24000,
      },
    ],
  },
  playback: {
    kind: "idle",
    position_ms: 0,
    chapter_index: 0,
    playback_rate: 1.0,
  },
};

export async function briefingMockResponse(
  endpoint: string,
  request: Request,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (endpoint === "/api/agent/v1/briefing/asr/status") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      available: true,
      observed_at: "2026-12-15T08:00:00Z",
      tool_version: "1.4.0",
      active_model: "whisper-small",
      language: "auto",
      runtime_state: "ready",
      effective_device: "gpu",
      use_gpu: true,
      keep_loaded_seconds: 300,
      models: [
        {
          id: "whisper-small",
          name: "Whisper Small",
          engine: "whisper.cpp",
          languages: ["en", "zh"],
          state: "installed",
          active: true,
          gpu_supported: true,
          disk_size_bytes: 488000000,
        },
      ],
    });
  }
  if (
    endpoint === "/api/agent/v1/briefing/asr/refresh" ||
    endpoint === "/api/agent/v1/briefing/tts/refresh"
  ) {
    return Response.json(
      { computer_id: "lc_one", action: "refresh" },
      { status: 202 },
    );
  }
  if (endpoint === "/api/agent/v1/briefing/asr/action") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_asr_act_1",
      room_id: "room_one",
      message_id: "msg_asr_act_1",
      expires_at: "2026-12-15T08:15:00Z",
      action_code: "briefing.asr.action",
      action_summary:
        'Run local ASR action "load" for model "whisper-small" on Computer lc_one',
    });
  }
  if (endpoint === "/api/agent/v1/briefing/tts/status") {
    return Response.json({
      computer_id: "lc_one",
      online: true,
      available: true,
      observed_at: "2026-12-15T08:00:00Z",
      tool_version: "1.4.0",
      active_model: "kokoro-82m",
      default_voice: "af_heart",
      speed: 1.0,
      response_format: "wav",
      language: "en",
      runtime_state: "ready",
      effective_device: "gpu",
      use_gpu: true,
      keep_loaded_seconds: 300,
      models: [
        {
          id: "kokoro-82m",
          name: "Kokoro 82M",
          engine: "kokoro",
          languages: ["en", "zh"],
          state: "installed",
          active: true,
          gpu_supported: true,
          disk_size_bytes: 340000000,
          default_voice: "af_heart",
          voice_count: 8,
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/briefing/tts/action") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_tts_act_1",
      room_id: "room_one",
      message_id: "msg_tts_act_1",
      expires_at: "2026-12-15T08:15:00Z",
      action_code: "briefing.tts.action",
      action_summary:
        'Run local TTS action "configure" for model "kokoro-82m" on Computer lc_one',
    });
  }
  if (endpoint === "/api/agent/v1/briefing/tts/speak") {
    if (url.searchParams.get("download") === "true") {
      return new Response(briefingWavFixtureBytes, {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-teamhub-audio-model": "kokoro-82m",
          "x-teamhub-audio-voice": "af_heart",
          "x-teamhub-audio-sample-rate": "24000",
          "x-teamhub-audio-duration-seconds": "1.250",
          "x-teamhub-audio-requested-device": "gpu",
          "x-teamhub-audio-effective-device": "gpu",
        },
      });
    }
    return Response.json({
      audio_bytes: briefingWavFixtureBytes.byteLength,
      audio_stripped: true,
      content_type: "audio/wav",
      sample_rate: 24000,
      duration_seconds: 1.25,
      model: "kokoro-82m",
      voice: "af_heart",
      requested_device: "gpu",
      effective_device: "gpu",
    });
  }
  if (endpoint === "/api/agent/v1/briefing/context") {
    return Response.json({
      date_label: "2026-12-15",
      away_recap: [
        {
          room_name: "Release Ops",
          summary: "CLI parity checks passed overnight.",
          unread_count: 2,
        },
      ],
      calendar_events: [],
      meeting_follow_ups: [],
      pocket_notes: [],
      highlights: [],
      counts: {
        away_recap: 1,
        calendar_events: 0,
        meeting_follow_ups: 0,
        pocket_notes: 0,
        highlights: 0,
      },
    });
  }
  if (endpoint === "/api/agent/v1/briefing/barge-in") {
    return Response.json({
      room_id: "room_one",
      message_id: "msg_barge_1",
      run_id: "run_barge_1",
      acknowledgement_text: "Got it, handed off to Another Me.",
    });
  }
  if (endpoint === "/api/agent/v1/briefing/latest") {
    return Response.json({
      available: true,
      audio_stripped: true,
      briefing: sampleBriefingSession,
    });
  }
  if (endpoint === "/api/agent/v1/briefing/generate") {
    return Response.json(sampleBriefingSession, { status: 201 });
  }
  if (endpoint === "/api/agent/v1/briefing/audio") {
    return new Response(briefingWavFixtureBytes, {
      status: 200,
      headers: { "content-type": "audio/wav" },
    });
  }
  if (endpoint === "/api/agent/v1/briefing/transcribe") {
    return Response.json({
      transcript: "All checks are green.",
      duration_ms: 1400,
      language: "en",
    });
  }
  if (endpoint === "/api/agent/v1/briefing/dj/speak") {
    if (url.searchParams.get("download") === "true") {
      return new Response(briefingWavFixtureBytes, {
        status: 200,
        headers: {
          "content-type": "audio/wav",
          "x-teamhub-dj-text": Buffer.from(
            "Another parity milestone shipped.",
          ).toString("base64url"),
          "x-teamhub-dj-duration-ms": "1850",
        },
      });
    }
    return Response.json({
      text: "Another parity milestone shipped.",
      audio_bytes: briefingWavFixtureBytes.byteLength,
      audio_stripped: true,
      content_type: "audio/wav",
      duration_ms: 1850,
    });
  }
  return undefined;
}
