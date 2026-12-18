import { redactUrlCredentials } from "@t3tools/shared/cloud";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "../collectStreamText.ts";

const DEFAULT_CLOUD_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_CLOUD_COMMAND_OUTPUT_BYTES = 2_097_152;
const MAX_CLOUD_STDERR_BYTES = 128 * 1024;

export class CloudCliError extends Schema.TaggedError<CloudCliError>()("CloudCliError", {
  operation: Schema.String,
  provider: Schema.optional(Schema.String),
  stage: Schema.Literals([
    "spawn",
    "read_stdout",
    "read_stderr",
    "exit_code",
    "timeout",
    "stream",
    "non_zero_exit",
  ]),
  command: Schema.String,
  exitCode: Schema.optional(Schema.Number),
  timeoutMs: Schema.optional(Schema.Number),
  summary: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const scope = this.provider ? `${this.provider} (${this.operation})` : this.operation;
    const base = (() => {
      switch (this.stage) {
        case "timeout":
          return this.timeoutMs !== undefined
            ? `Command '${this.command}' timed out after ${this.timeoutMs} ms during ${scope}.`
            : `Command '${this.command}' timed out during ${scope}.`;
        case "non_zero_exit":
          return this.exitCode !== undefined
            ? `Command '${this.command}' exited with code ${this.exitCode} during ${scope}.`
            : `Command '${this.command}' failed during ${scope}.`;
        case "spawn":
          return `Failed to spawn '${this.command}' during ${scope}.`;
        case "read_stdout":
        case "stream":
          return `Failed reading stdout from '${this.command}' during ${scope}.`;
        case "read_stderr":
          return `Failed reading stderr from '${this.command}' during ${scope}.`;
        case "exit_code":
          return `Failed awaiting exit code from '${this.command}' during ${scope}.`;
      }
    })();
    const safeSummary = this.summary ? redactUrlCredentials(this.summary).trim() : "";
    return safeSummary.length > 0 ? `${base} ${safeSummary}` : base;
  }
}

export const isCloudCliError = Schema.is(CloudCliError);

const ANSI_OSC_PATTERN = new RegExp("\\u001B\\][^\\u0007\\u001B]*(?:\\u0007|\\u001B\\\\)", "gu");
const ANSI_CSI_PATTERN = new RegExp("\\u001B\\[[0-?]*[ -/]*[@-~]", "gu");
const ANSI_ESC_PATTERN = new RegExp("\\u001B[@-Z\\\\-_]", "gu");
const CONTROL_CHARS_PATTERN = new RegExp(
  "[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]",
  "gu",
);

export function stripTerminalEscapes(raw: string): string {
  const withoutOsc = raw.replaceAll(ANSI_OSC_PATTERN, "");
  const withoutCsi = withoutOsc.replaceAll(ANSI_CSI_PATTERN, "");
  const withoutEsc = withoutCsi.replaceAll(ANSI_ESC_PATTERN, "");
  const lines = withoutEsc
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => {
      const trimmedTrailingCr = line.replace(/\r+$/u, "");
      return trimmedTrailingCr.includes("\r")
        ? (trimmedTrailingCr.split("\r").at(-1) ?? "")
        : trimmedTrailingCr;
    });
  return lines.join("\n").replaceAll(CONTROL_CHARS_PATTERN, "");
}

function sanitizeChildEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

export interface RunCloudCommandInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdinText?: string;
  readonly timeoutMs?: number;
  readonly operation: string;
  readonly provider?: string;
  readonly maxOutputBytes?: number;
}

export interface RunCloudCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export const runCloudCommand = Effect.fn("CloudCli.runCloudCommand")(function* (
  input: RunCloudCommandInput,
): Effect.fn.Return<RunCloudCommandResult, CloudCliError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const timeoutMs = input.timeoutMs ?? DEFAULT_CLOUD_COMMAND_TIMEOUT_MS;
  const maxOutputBytes = input.maxOutputBytes ?? 512 * 1024;
  const cleanEnv = input.env !== undefined ? sanitizeChildEnv(input.env) : undefined;
  const resolved = yield* resolveSpawnCommand(
    input.command,
    input.args,
    cleanEnv !== undefined ? { env: cleanEnv } : {},
  );
  const envOptions =
    cleanEnv !== undefined ? { env: cleanEnv, extendEnv: false } : { extendEnv: true };
  const child = ChildProcess.make(resolved.command, [...resolved.args], {
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...envOptions,
    shell: resolved.shell,
    forceKillAfter: "2 seconds",
    stdin:
      input.stdinText !== undefined
        ? { stream: Stream.encodeText(Stream.make(input.stdinText)) }
        : "ignore",
  });
  const providerField = input.provider !== undefined ? { provider: input.provider } : {};

  const timedResult = yield* Effect.gen(function* () {
    const handle = yield* spawner.spawn(child).pipe(
      Effect.mapError(
        (cause) =>
          new CloudCliError({
            operation: input.operation,
            ...providerField,
            stage: "spawn",
            command: input.command,
            cause,
          }),
      ),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({
          stream: handle.stdout,
          maxBytes: maxOutputBytes,
          truncatedMarker: "\n[output truncated]",
        }).pipe(
          Effect.mapError(
            (cause) =>
              new CloudCliError({
                operation: input.operation,
                ...providerField,
                stage: "read_stdout",
                command: input.command,
                cause,
              }),
          ),
        ),
        collectUint8StreamText({
          stream: handle.stderr,
          maxBytes: MAX_CLOUD_STDERR_BYTES,
          truncatedMarker: "\n[stderr truncated]",
        }).pipe(
          Effect.mapError(
            (cause) =>
              new CloudCliError({
                operation: input.operation,
                ...providerField,
                stage: "read_stderr",
                command: input.command,
                cause,
              }),
          ),
        ),
        handle.exitCode.pipe(
          Effect.mapError(
            (cause) =>
              new CloudCliError({
                operation: input.operation,
                ...providerField,
                stage: "exit_code",
                command: input.command,
                cause,
              }),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    );
    return {
      exitCode: Number(exitCode),
      stdout: stdout.text,
      stderr: stderr.text,
    };
  }).pipe(Effect.scoped, Effect.timeoutOption(Duration.millis(timeoutMs)));

  if (Option.isNone(timedResult)) {
    return yield* new CloudCliError({
      operation: input.operation,
      ...providerField,
      stage: "timeout",
      command: input.command,
      timeoutMs,
    });
  }
  return timedResult.value;
});

export interface StreamCloudCommandLinesInput<E = never> {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdinText?: string;
  readonly timeoutMs?: number;
  readonly operation: string;
  readonly provider?: string;
  readonly onLine: (line: string) => Effect.Effect<void, E>;
}

export interface StreamCloudCommandLinesResult {
  readonly stderr: string;
  readonly exitCode: number;
}

export const streamCloudCommandLines = Effect.fn("CloudCli.streamCloudCommandLines")(function* <
  E = never,
>(
  input: StreamCloudCommandLinesInput<E>,
): Effect.fn.Return<
  StreamCloudCommandLinesResult,
  CloudCliError | E,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cleanEnv = input.env !== undefined ? sanitizeChildEnv(input.env) : undefined;
  const resolved = yield* resolveSpawnCommand(
    input.command,
    input.args,
    cleanEnv !== undefined ? { env: cleanEnv } : {},
  );
  const envOptions =
    cleanEnv !== undefined ? { env: cleanEnv, extendEnv: false } : { extendEnv: true };
  const child = ChildProcess.make(resolved.command, [...resolved.args], {
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...envOptions,
    shell: resolved.shell,
    forceKillAfter: "2 seconds",
    stdin:
      input.stdinText !== undefined
        ? { stream: Stream.encodeText(Stream.make(input.stdinText)) }
        : "ignore",
  });
  const providerField = input.provider !== undefined ? { provider: input.provider } : {};

  const runScoped = Effect.gen(function* () {
    const handle = yield* spawner.spawn(child).pipe(
      Effect.mapError(
        (cause) =>
          new CloudCliError({
            operation: input.operation,
            ...providerField,
            stage: "spawn",
            command: input.command,
            cause,
          }),
      ),
    );
    const [, stderr, exitCode] = yield* Effect.all(
      [
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.mapError(
            (cause) =>
              new CloudCliError({
                operation: input.operation,
                ...providerField,
                stage: "read_stdout",
                command: input.command,
                cause,
              }),
          ),
          Stream.runForEach((line) => input.onLine(line)),
        ),
        collectUint8StreamText({
          stream: handle.stderr,
          maxBytes: MAX_CLOUD_STDERR_BYTES,
          truncatedMarker: "\n[stderr truncated]",
        }).pipe(
          Effect.mapError(
            (cause) =>
              new CloudCliError({
                operation: input.operation,
                ...providerField,
                stage: "read_stderr",
                command: input.command,
                cause,
              }),
          ),
        ),
        handle.exitCode.pipe(
          Effect.mapError(
            (cause) =>
              new CloudCliError({
                operation: input.operation,
                ...providerField,
                stage: "exit_code",
                command: input.command,
                cause,
              }),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    );
    return {
      exitCode: Number(exitCode),
      stderr: stderr.text,
    };
  }).pipe(Effect.scoped);

  if (input.timeoutMs === undefined) {
    return yield* runScoped;
  }

  const timedResult = yield* runScoped.pipe(Effect.timeoutOption(Duration.millis(input.timeoutMs)));
  if (Option.isNone(timedResult)) {
    return yield* new CloudCliError({
      operation: input.operation,
      ...providerField,
      stage: "timeout",
      command: input.command,
      timeoutMs: input.timeoutMs,
    });
  }
  return timedResult.value;
});
