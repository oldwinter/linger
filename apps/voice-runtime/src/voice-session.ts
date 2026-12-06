export function voiceSessionFromRoom(roomName: string): string {
  if (!roomName.startsWith("voice-voice_session_")) {
    throw new Error("Voice Runtime received a non-VoiceSession Room");
  }
  return roomName.slice("voice-".length);
}
