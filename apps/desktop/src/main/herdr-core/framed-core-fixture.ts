import { PassThrough } from "node:stream";
import {
  encodeFrame,
  FrameDecoder,
  FrameKind,
  RPC_CHANNEL,
  type HerdrCoreFrame,
  type HerdrCoreTransport,
} from "./protocol.js";

export function createInMemoryHerdrCore(options: {
  readonly features?: string[];
  readonly onRpc?: (method: string, params: Record<string, unknown>) => unknown;
  readonly onClientFrame?: (frame: HerdrCoreFrame) => void;
}) {
  let serverWritable: PassThrough | null = null;
  const receivedFrames: HerdrCoreFrame[] = [];
  const rpcCalls: {
    readonly method: string;
    readonly params: Record<string, unknown>;
  }[] = [];

  const connectTransport = async (): Promise<HerdrCoreTransport> => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    serverWritable = serverToClient;

    let framed = false;
    let lineBuf = "";
    const decoder = new FrameDecoder();

    const handleRpc = (req: {
      readonly id?: number;
      readonly method: string;
      readonly params?: Record<string, unknown>;
    }): { readonly framedSwitch?: boolean; readonly response: unknown } => {
      const params = req.params ?? {};
      rpcCalls.push({ method: req.method, params });
      if (req.method === "hello") {
        const wantFramed = params.framed === true;
        return {
          framedSwitch: wantFramed,
          response: {
            jsonrpc: "2.0",
            id: req.id,
            result: {
              generation: 1,
              framed: wantFramed,
              features: options.features,
              version: "0.1.21",
              core: { id: "core-test-1", name: "test-host" },
            },
          },
        };
      }
      const custom = options.onRpc?.(req.method, params);
      if (custom !== undefined) {
        return {
          response: {
            jsonrpc: "2.0",
            id: req.id,
            result: custom,
          },
        };
      }
      return {
        response: {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32000,
            message: "not_found",
            data: { kind: "not_found" },
          },
        },
      };
    };

    clientToServer.on("data", (chunk: Buffer) => {
      if (!framed) {
        lineBuf += chunk.toString("utf8");
        const nl = lineBuf.indexOf("\n");
        if (nl === -1) return;
        const line = lineBuf.slice(0, nl);
        const rest = Buffer.from(lineBuf.slice(nl + 1), "utf8");
        lineBuf = "";
        const req = JSON.parse(line) as {
          readonly id?: number;
          readonly method: string;
          readonly params?: Record<string, unknown>;
        };
        const out = handleRpc(req);
        serverToClient.write(`${JSON.stringify(out.response)}\n`);
        if (out.framedSwitch) {
          framed = true;
          if (rest.length > 0) {
            clientToServer.emit("data", rest);
          }
        }
        return;
      }

      for (const frame of decoder.push(chunk)) {
        if (frame.channel === RPC_CHANNEL && frame.kind === FrameKind.DATA) {
          const req = JSON.parse(frame.payload.toString("utf8")) as {
            readonly id?: number;
            readonly method: string;
            readonly params?: Record<string, unknown>;
          };
          const out = handleRpc(req);
          serverToClient.write(
            encodeFrame(
              RPC_CHANNEL,
              FrameKind.DATA,
              Buffer.from(JSON.stringify(out.response), "utf8"),
            ),
          );
        } else {
          receivedFrames.push(frame);
          options.onClientFrame?.(frame);
        }
      }
    });

    return {
      readable: serverToClient,
      writable: clientToServer,
      close: () => {
        clientToServer.end();
        serverToClient.end();
      },
    };
  };

  return {
    connectTransport,
    rpcCalls,
    receivedFrames,
    pushServerFrame: (channel: number, kind: number, payload?: Buffer) => {
      serverWritable?.write(encodeFrame(channel, kind, payload));
    },
  };
}
