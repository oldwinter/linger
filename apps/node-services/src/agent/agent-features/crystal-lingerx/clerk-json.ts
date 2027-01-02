// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

// Take one complete payload. A fence can be preceded by model commentary.
// Parse the whole outer value so a nested field cannot masquerade as a reply.
export function parseClerkJson(reply: string): unknown {
  const body = /```(?:json)?\s*([\s\S]*?)```/i.exec(reply)?.[1] ?? reply;
  const start = body.search(/[[{]/);
  if (start < 0) return;
  const end = body.lastIndexOf(body[start] === "[" ? "]" : "}");
  if (end <= start) return;
  try {
    return JSON.parse(body.slice(start, end + 1)) as unknown;
  } catch {
    return;
  }
}
