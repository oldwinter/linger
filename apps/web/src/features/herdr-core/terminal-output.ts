type Ack = (bytes: number) => void;
type Output = { data: Uint8Array; ack?: Ack } | { cols: number; rows: number };

const MAX_WRITE_BYTES_PER_FRAME = 131_072;

// A size marker belongs between two byte ranges. xterm.write is asynchronous,
// so wait for the parser before changing grids, including during initial replay.
export function terminalOutput(
  term: {
    write(data: Uint8Array, parsed?: () => void): void;
    resize(cols: number, rows: number): void;
  },
  interactive: () => boolean,
) {
  const queue: Output[] = [];
  let frame: number | undefined;
  let parsing = 0;
  let disposed = false;
  let draining = false;

  function write(data: Uint8Array, ack?: Ack) {
    parsing++;
    term.write(data, () => {
      parsing--;
      if (disposed) return;
      ack?.(data.byteLength);
      if (!parsing && queue[0] && "cols" in queue[0]) flush();
    });
  }

  function schedule() {
    if (frame !== undefined) return;
    if (!window.requestAnimationFrame || draining) {
      flush();
      return;
    }
    frame = window.requestAnimationFrame(() => {
      frame = undefined;
      flush();
    });
  }

  function flush() {
    while (queue.length) {
      const head = queue[0]!;
      if ("cols" in head) {
        if (parsing) return;
        queue.shift();
        term.resize(head.cols, head.rows);
        continue;
      }
      let count = 1;
      let length = head.data.length;
      for (let i = 1; i < queue.length; i++) {
        const item = queue[i]!;
        if (
          "cols" in item ||
          item.ack !== head.ack ||
          length + item.data.length > MAX_WRITE_BYTES_PER_FRAME
        )
          break;
        length += item.data.length;
        count++;
      }
      const batch = queue.splice(0, count);
      let data = head.data;
      if (count > 1) {
        data = new Uint8Array(length);
        let offset = 0;
        for (const item of batch) {
          if ("data" in item) {
            data.set(item.data, offset);
            offset += item.data.length;
          }
        }
      }
      write(data, head.ack);
      if (!draining && typeof window.requestAnimationFrame === "function") {
        if (queue.length) schedule();
        return;
      }
    }
  }

  return {
    enqueue(data: Uint8Array, ack?: Ack) {
      if (!data.length || disposed) return;
      draining = false;
      if (
        !queue.length &&
        data.length <= 16_384 &&
        (frame === undefined || interactive())
      ) {
        write(data, ack);
      } else {
        queue.push({ data, ack });
      }
      schedule();
    },
    resize(cols: number, rows: number) {
      if (
        !Number.isInteger(cols) ||
        !Number.isInteger(rows) ||
        cols < 1 ||
        rows < 1 ||
        cols > 4096 ||
        rows > 4096 ||
        cols * rows > 1_000_000
      )
        return;
      if (!parsing && !queue.length) term.resize(cols, rows);
      else queue.push({ cols, rows });
    },
    drain() {
      draining = true;
      flush();
    },
    dispose() {
      disposed = true;
      queue.length = 0;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    },
  };
}
