import { CloudCliError, stripTerminalEscapes } from "@t3tools/provider-core/server/cloud/cli";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";

const MAX_PTY_RAW_CHARS = 512 * 1024;

interface CloudPtyContext<A> {
  readonly write: (data: string) => void;
  readonly rawOutput: () => string;
  readonly strippedOutput: () => string;
  readonly succeed: (value: A) => void;
  readonly fail: (error: CloudCliError) => void;
}

export const runCloudPtyCommand = Effect.fn("CloudCli.runCloudPtyCommand")(function* <A>(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly operation: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly onData?: (chunk: string, context: CloudPtyContext<A>) => void;
  readonly onExit: (event: PtyAdapter.PtyExitEvent, context: CloudPtyContext<A>) => void;
}) {
  const ptyAdapter = yield* PtyAdapter.PtyAdapter;
  const resolved = yield* resolveSpawnCommand(input.command, input.args, {
    env: input.env,
    bypassNpmShim: true,
  });
  const spawnShell = resolved.shell
    ? input.env["ComSpec"] || input.env["COMSPEC"] || "cmd.exe"
    : resolved.command;
  const spawnArgs = resolved.shell ? ["/d", "/s", "/c", resolved.command] : [...resolved.args];
  const done = yield* Deferred.make<A, CloudCliError>();
  let raw = "";
  let settled = false;

  const timedResult = yield* Effect.scoped(
    Effect.gen(function* () {
      let unsubscribeData: (() => void) | undefined;
      let unsubscribeExit: (() => void) | undefined;

      const pty = yield* Effect.acquireRelease(
        ptyAdapter
          .spawn({
            shell: spawnShell,
            args: spawnArgs,
            cwd: input.cwd,
            cols: input.cols ?? 120,
            rows: input.rows ?? 40,
            env: Object.fromEntries(
              Object.entries(input.env).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            ),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new CloudCliError({
                  operation: input.operation,
                  stage: "spawn",
                  command: input.command,
                  cause,
                }),
            ),
          ),
        (process) =>
          Effect.sync(() => {
            unsubscribeData?.();
            unsubscribeExit?.();
            try {
              process.kill();
            } catch {
              // Best-effort process cleanup on cancellation or scope close.
            }
          }),
      );

      const context: CloudPtyContext<A> = {
        write: (data) => {
          pty.write(data);
        },
        rawOutput: () => raw,
        strippedOutput: () => stripTerminalEscapes(raw),
        succeed: (value) => {
          if (settled) return;
          settled = true;
          Deferred.doneUnsafe(done, Exit.succeed(value));
        },
        fail: (error) => {
          if (settled) return;
          settled = true;
          Deferred.doneUnsafe(done, Exit.fail(error));
        },
      };

      unsubscribeData = pty.onData((chunk) => {
        if (settled) return;
        const combined = raw + chunk;
        raw = combined.length > MAX_PTY_RAW_CHARS ? combined.slice(-MAX_PTY_RAW_CHARS) : combined;
        input.onData?.(chunk, context);
      });
      unsubscribeExit = pty.onExit((event) => {
        if (settled) return;
        input.onExit(event, context);
      });

      return yield* Deferred.await(done);
    }),
  ).pipe(Effect.timeoutOption(Duration.millis(input.timeoutMs)));

  if (Option.isNone(timedResult)) {
    return yield* new CloudCliError({
      operation: input.operation,
      stage: "timeout",
      command: input.command,
      timeoutMs: input.timeoutMs,
    });
  }

  return timedResult.value;
});
