import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

export interface SseFrame {
  readonly event: string;
  readonly data: string;
  readonly id?: string;
  readonly retry?: number;
}

const DIGITS_ONLY_PATTERN = /^\d+$/u;

function stripSingleLeadingSpace(value: string): string {
  return value.startsWith(" ") ? value.slice(1) : value;
}

/**
 * Streams Server-Sent Event (SSE) frames from a UTF-8 byte stream.
 * Handles LF, CRLF, and bare CR line endings (including sequences split across chunks),
 * multi-line `data:` payloads, comment lines, `event:`/`id:`/`retry:` fields, trailing frames,
 * and Effect fiber interruption.
 */
export const streamSseFrames = Effect.fn("CloudSse.streamSseFrames")(function* <
  E1,
  E2 = never,
  R1 = never,
  R2 = never,
>(
  byteStream: Stream.Stream<Uint8Array, E1, R1>,
  onFrame: (frame: SseFrame) => Effect.Effect<void, E2, R2>,
): Effect.fn.Return<void, E1 | E2, R1 | R2> {
  let eventName = "message";
  let frameId: string | undefined;
  let frameRetry: number | undefined;
  const dataLines: Array<string> = [];
  let pendingLine = "";
  let pendingCr = false;

  const flushFrame = (): SseFrame | undefined => {
    if (dataLines.length === 0) {
      eventName = "message";
      frameId = undefined;
      frameRetry = undefined;
      return undefined;
    }
    const frame: SseFrame = {
      event: eventName,
      data: dataLines.join("\n"),
      ...(frameId !== undefined ? { id: frameId } : {}),
      ...(frameRetry !== undefined ? { retry: frameRetry } : {}),
    };
    eventName = "message";
    frameId = undefined;
    frameRetry = undefined;
    dataLines.length = 0;
    return frame;
  };

  const processLine = (line: string): SseFrame | undefined => {
    if (line.length === 0) {
      return flushFrame();
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colonIndex = line.indexOf(":");
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    const rawValue = colonIndex === -1 ? "" : stripSingleLeadingSpace(line.slice(colonIndex + 1));

    if (field === "event") {
      const normalized = rawValue.trim();
      eventName = normalized.length > 0 ? normalized : "message";
      return undefined;
    }
    if (field === "data") {
      dataLines.push(rawValue);
      return undefined;
    }
    if (field === "id") {
      if (!rawValue.includes("\0")) {
        frameId = rawValue;
      }
      return undefined;
    }
    if (field === "retry" && DIGITS_ONLY_PATTERN.test(rawValue)) {
      frameRetry = Number(rawValue);
    }
    return undefined;
  };

  yield* byteStream.pipe(
    Stream.decodeText(),
    Stream.runForEach(
      // Per-chunk hot path inside CloudSse.streamSseFrames.
      Effect.fnUntraced(function* (chunk: string) {
        let sliceStart = 0;
        for (let i = 0; i < chunk.length; i += 1) {
          const ch = chunk[i]!;
          if (pendingCr) {
            pendingCr = false;
            if (ch === "\n") {
              sliceStart = i + 1;
              continue;
            }
          }
          if (ch === "\n" || ch === "\r") {
            const line = pendingLine + chunk.slice(sliceStart, i);
            pendingLine = "";
            sliceStart = i + 1;
            if (ch === "\r") {
              pendingCr = true;
            }
            const frame = processLine(line);
            if (frame !== undefined) {
              yield* onFrame(frame);
            }
          }
        }
        if (sliceStart < chunk.length) {
          pendingLine += chunk.slice(sliceStart);
        }
      }),
    ),
  );

  if (pendingLine.length > 0) {
    const frame = processLine(pendingLine);
    pendingLine = "";
    if (frame !== undefined) {
      yield* onFrame(frame);
    }
  }

  const trailing = flushFrame();
  if (trailing !== undefined) {
    yield* onFrame(trailing);
  }
});
