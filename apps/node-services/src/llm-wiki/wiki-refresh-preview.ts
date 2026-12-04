/**
 * Sends a snapshot of completed pages as soon as the first page is written,
 * then on the refresh clock, and the final response as soon as it is ready.
 * The first pages come only after the sources are routed, minutes in, so a
 * clock alone could leave the Wiki empty until it was nearly done.
 */
export function streamWikiCandidateResponse(
  requestSignal: AbortSignal,
  generate: (
    signal: AbortSignal,
    onPage: (path: string, markdown: string | null) => void,
  ) => Promise<Response>,
): Response {
  const stop = new AbortController();
  const signal = AbortSignal.any([requestSignal, stop.signal]);
  const pages = new Map<string, string>();
  const encoder = new TextEncoder();
  let dirty = false;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (frame: unknown) => {
        if (closed || stop.signal.aborted) return;
        controller.enqueue(encoder.encode(JSON.stringify(frame) + "\n"));
      };
      let previewed = false;
      const preview = () => {
        if (
          !closed &&
          dirty &&
          !signal.aborted &&
          (controller.desiredSize ?? 0) > 0
        ) {
          try {
            send({ kind: "preview", pages: Object.fromEntries(pages) });
            dirty = false;
            previewed = true;
          } catch {
            closed = true;
            stop.abort();
          }
        }
      };
      const timer = setInterval(preview, 3 * 60_000);
      timer.unref?.();
      try {
        const result = await generate(signal, (path, content) => {
          if (closed || signal.aborted) return;
          if (content === null) {
            if (pages.delete(path)) dirty = true;
          } else if (pages.get(path) !== content) {
            pages.set(path, content);
            dirty = true;
          }
          if (!previewed) preview();
        });
        if (!closed && !signal.aborted) {
          send({
            kind: "final",
            status: result.status,
            body: await result.json(),
          });
          if (!closed) {
            closed = true;
            controller.close();
          }
        } else if (!closed && !stop.signal.aborted) {
          closed = true;
          controller.error(signal.reason);
        }
      } catch (error) {
        if (!closed && !stop.signal.aborted) {
          closed = true;
          controller.error(error);
        }
      } finally {
        closed = true;
        clearInterval(timer);
      }
    },
    cancel() {
      closed = true;
      stop.abort();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "application/x-ndjson" },
  });
}
