import { assert, describe, it } from "@effect/vitest";
import { isCloudCliError } from "@t3tools/provider-core/server/cloud/cli";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { runCloudPtyCommand } from "./CloudCli.ts";

describe("CloudCli PTY runner", () => {
  it.effect("collects PTY chunks, strips ANSI escapes, and kills process on scope exit", () => {
    let killed = false;
    const ptyLayer = Layer.succeed(
      PtyAdapter.PtyAdapter,
      PtyAdapter.PtyAdapter.of({
        spawn: () =>
          Effect.sync(() => ({
            pid: 700,
            write: () => {},
            resize: () => {},
            kill: () => {
              killed = true;
            },
            onData: (cb) => {
              queueMicrotask(() => cb("\u001B[32mSession ID: session_pty_1\u001B[0m\r\n"));
              return () => {};
            },
            onExit: () => () => {},
          })),
      }),
    );

    return Effect.gen(function* () {
      const output = yield* runCloudPtyCommand<string>({
        command: "claude",
        args: ["--cloud", "--", "hi"],
        cwd: "/tmp",
        env: { PATH: "/usr/bin" },
        timeoutMs: 5_000,
        operation: "test-pty",
        onData: (_chunk, ctx) => {
          const stripped = ctx.strippedOutput();
          if (stripped.includes("session_pty_1")) ctx.succeed(stripped.trim());
        },
        onExit: (_e, ctx) => ctx.succeed(ctx.strippedOutput().trim()),
      });
      assert.strictEqual(output, "Session ID: session_pty_1");
      assert.isTrue(killed);
    }).pipe(Effect.provide(ptyLayer));
  });

  it.effect("fails with CloudCliError timeout when PTY never settles", () => {
    const ptyLayer = Layer.succeed(
      PtyAdapter.PtyAdapter,
      PtyAdapter.PtyAdapter.of({
        spawn: () =>
          Effect.sync(() => ({
            pid: 701,
            write: () => {},
            resize: () => {},
            kill: () => {},
            onData: () => () => {},
            onExit: () => () => {},
          })),
      }),
    );

    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.exit(
          runCloudPtyCommand<string>({
            command: "claude",
            args: ["--cloud", "--", "hang"],
            cwd: "/tmp",
            env: { PATH: "/usr/bin" },
            timeoutMs: 25,
            operation: "test-pty-timeout",
            onExit: (_e, ctx) => ctx.succeed("done"),
          }),
        ),
      );
      yield* TestClock.adjust("50 millis");
      const exit = yield* Fiber.join(fiber);
      assert.isTrue(Exit.isFailure(exit));
      const err = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
      assert.isTrue(
        err?._tag === "Fail" && isCloudCliError(err.error) && err.error.stage === "timeout",
      );
    }).pipe(Effect.provide(ptyLayer));
  });
});
