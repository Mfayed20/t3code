import type { ServerProviderCloudEnvironment } from "@t3tools/contracts";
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
    const base =
      this.stage === "timeout"
        ? `Command '${this.command}' timed out${this.timeoutMs !== undefined ? ` after ${this.timeoutMs} ms` : ""} during ${scope}.`
        : this.stage === "non_zero_exit"
          ? `Command '${this.command}' ${this.exitCode !== undefined ? `exited with code ${this.exitCode}` : "failed"} during ${scope}.`
          : `Failed at ${this.stage} for '${this.command}' during ${scope}.`;
    const safe = this.summary ? redactUrlCredentials(this.summary).trim() : "";
    return safe ? `${base} ${safe}` : base;
  }
}

export const isCloudCliError = Schema.is(CloudCliError);

const ANSI_RE = new RegExp(
  "\\u001B(?:\\][^\\u0007\\u001B]*(?:\\u0007|\\u001B\\\\)|\\[[0-?]*[ -/]*[@-~]|[@-Z\\\\-_])",
  "gu",
);
const CTRL_RE = new RegExp("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]", "gu");

export const stripTerminalEscapes = (raw: string): string =>
  raw
    .replaceAll(ANSI_RE, "")
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.replace(/\r+$/u, "").split("\r").at(-1) ?? "")
    .join("\n")
    .replaceAll(CTRL_RE, "");

interface CloudCommandBase {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdinText?: string;
  readonly timeoutMs?: number;
  readonly operation: string;
  readonly provider?: string;
}

const makeStageError = (
  input: CloudCommandBase,
  stage: CloudCliError["stage"],
  cause?: unknown,
  timeoutMs?: number,
) =>
  new CloudCliError({
    operation: input.operation,
    stage,
    command: input.command,
    ...(input.provider ? { provider: input.provider } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(cause !== undefined ? { cause } : {}),
  });

const collectStreamText = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
  truncatedMarker: string,
  input: CloudCommandBase,
  stage: "read_stdout" | "read_stderr",
) =>
  collectUint8StreamText({ stream, maxBytes, truncatedMarker }).pipe(
    Effect.mapError((cause) => makeStageError(input, stage, cause)),
  );

// Shared child process lifecycle inside runCloudCommand / streamCloudCommandLines traced spans.
const execCloudProcess = Effect.fnUntraced(function* <A, E>(
  input: CloudCommandBase,
  timeoutMs: number | undefined,
  readStdout: (
    handle: ChildProcessSpawner.ChildProcessHandle,
  ) => Effect.Effect<A, CloudCliError | E>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = input.env
    ? Object.fromEntries(
        Object.entries(input.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      )
    : undefined;
  const resolved = yield* resolveSpawnCommand(input.command, input.args, env ? { env } : {});
  const child = ChildProcess.make(resolved.command, [...resolved.args], {
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(env ? { env, extendEnv: false } : { extendEnv: true }),
    shell: resolved.shell,
    forceKillAfter: "2 seconds",
    stdin:
      input.stdinText !== undefined
        ? { stream: Stream.encodeText(Stream.make(input.stdinText)) }
        : "ignore",
  });
  const scoped = Effect.gen(function* () {
    const handle = yield* spawner
      .spawn(child)
      .pipe(Effect.mapError((cause) => makeStageError(input, "spawn", cause)));
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        readStdout(handle),
        collectStreamText(handle.stderr, 128 * 1024, "\n[stderr truncated]", input, "read_stderr"),
        handle.exitCode.pipe(Effect.mapError((cause) => makeStageError(input, "exit_code", cause))),
      ],
      { concurrency: "unbounded" },
    );
    return { stdout, stderr: stderr.text, exitCode: Number(exitCode) };
  }).pipe(Effect.scoped);

  if (timeoutMs === undefined) return yield* scoped;
  const timed = yield* scoped.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
  return Option.isSome(timed)
    ? timed.value
    : yield* makeStageError(input, "timeout", undefined, timeoutMs);
});

export const runCloudCommand = Effect.fn("CloudCli.runCloudCommand")(function* (
  input: CloudCommandBase & { readonly maxOutputBytes?: number },
) {
  const result = yield* execCloudProcess(input, input.timeoutMs ?? 120_000, (handle) =>
    collectStreamText(
      handle.stdout,
      input.maxOutputBytes ?? 512 * 1024,
      "\n[output truncated]",
      input,
      "read_stdout",
    ),
  );
  return { stdout: result.stdout.text, stderr: result.stderr, exitCode: result.exitCode };
});

export const streamCloudCommandLines = Effect.fn("CloudCli.streamCloudCommandLines")(function* <
  E = never,
>(input: CloudCommandBase & { readonly onLine: (line: string) => Effect.Effect<void, E> }) {
  const result = yield* execCloudProcess(input, input.timeoutMs, (handle) =>
    handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.mapError((cause) => makeStageError(input, "read_stdout", cause)),
      Stream.runForEach(input.onLine),
    ),
  );
  return { stderr: result.stderr, exitCode: result.exitCode };
});

export function dedupeCloudEnvironments(
  environments: ReadonlyArray<ServerProviderCloudEnvironment>,
): ReadonlyArray<ServerProviderCloudEnvironment> {
  const byId = new Map<string, ServerProviderCloudEnvironment>();
  for (const env of environments) {
    const prev = byId.get(env.id);
    if (!prev) {
      byId.set(env.id, env);
      continue;
    }
    const merged: {
      -readonly [K in keyof ServerProviderCloudEnvironment]: ServerProviderCloudEnvironment[K];
    } = {
      ...prev,
      ...env,
    };
    if (prev.isDefault) merged.isDefault = true;
    if (!merged.repo && prev.repo) merged.repo = prev.repo;
    if (!merged.networkAccess && prev.networkAccess) merged.networkAccess = prev.networkAccess;
    if (!merged.url && prev.url) merged.url = prev.url;
    byId.set(env.id, merged);
  }
  return [...byId.values()];
}
