import { assert, describe, it } from "@effect/vitest";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CloudCliError,
  runCloudCommand,
  stripTerminalEscapes,
} from "@t3tools/provider-core/server/cloud/cli";

import { runCloudPtyCommand } from "./CloudCli.ts";
import { makeFakeSpawner } from "./CloudTestKit.testkit.ts";

describe("CloudCli", () => {
  it("strips ANSI CSI, OSC, ESC, and trailing carriage-return noise", () => {
    const raw =
      "\u001B]0;title\u0007\u001B[32mConnecting...\r\u001B[2KSession ready\r\r\nNext line\r\u001B[0m";
    assert.strictEqual(stripTerminalEscapes(raw), "Session ready\nNext line");
  });

  it.effect("runCloudCommand fails with CloudCliError timeout stage and message", () => {
    const { spawner } = makeFakeSpawner(() => Effect.succeed({ exitCode: Effect.never }));

    return Effect.gen(function* () {
      const fiber = yield* runCloudCommand({
        command: "agy",
        args: ["--version"],
        env: { PATH: "/usr/bin" },
        timeoutMs: 1_000,
        operation: "test-timeout",
      }).pipe(Effect.result, Effect.forkChild);

      yield* TestClock.adjust(Duration.millis(1_100));
      const outcome = yield* Fiber.join(fiber);
      assert.isTrue(Result.isFailure(outcome));
      if (Result.isFailure(outcome)) {
        assert.instanceOf(outcome.failure, CloudCliError);
        assert.strictEqual(outcome.failure.stage, "timeout");
        assert.include(outcome.failure.message, "timed out");
      }
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  });

  it.effect("runCloudPtyCommand resolves early and cleans up PTY process", () => {
    let killed = false;
    const dataListeners = new Set<(data: string) => void>();
    const exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
    const ptyReady = Deferred.makeUnsafe<void>();
    const ptyProcess: PtyAdapter.PtyProcess = {
      pid: 42,
      write: () => {},
      resize: () => {},
      kill: () => {
        killed = true;
      },
      onData: (cb) => {
        dataListeners.add(cb);
        Deferred.doneUnsafe(ptyReady, Exit.void);
        return () => void dataListeners.delete(cb);
      },
      onExit: (cb) => {
        exitListeners.add(cb);
        return () => void exitListeners.delete(cb);
      },
    };
    const ptyAdapter = PtyAdapter.PtyAdapter.of({
      spawn: () => Effect.succeed(ptyProcess),
    });

    return Effect.gen(function* () {
      const fiber = yield* runCloudPtyCommand({
        command: "claude",
        args: ["--cloud", "hello"],
        cwd: "/tmp",
        env: { PATH: "/usr/bin" },
        timeoutMs: 5_000,
        operation: "test-pty",
        onData: (_chunk, ctx) => {
          if (ctx.strippedOutput().includes("Session ID:")) {
            ctx.succeed(ctx.strippedOutput());
          }
        },
        onExit: (_event, ctx) => {
          ctx.succeed(ctx.strippedOutput());
        },
      }).pipe(Effect.forkChild);

      yield* Deferred.await(ptyReady);
      for (const listener of dataListeners) {
        listener("\u001B[36mSession ID: session_abc123\u001B[0m\r\n");
      }
      const output = yield* Fiber.join(fiber);
      assert.strictEqual(output, "Session ID: session_abc123\n");
      assert.isTrue(killed);
    }).pipe(Effect.provideService(PtyAdapter.PtyAdapter, ptyAdapter));
  });

  it.effect("runCloudPtyCommand times out and cleans up PTY process", () => {
    let killed = false;
    const ptyProcess: PtyAdapter.PtyProcess = {
      pid: 43,
      write: () => {},
      resize: () => {},
      kill: () => {
        killed = true;
      },
      onData: () => () => {},
      onExit: () => () => {},
    };
    const ptyAdapter = PtyAdapter.PtyAdapter.of({
      spawn: () => Effect.succeed(ptyProcess),
    });

    return Effect.gen(function* () {
      const fiber = yield* runCloudPtyCommand({
        command: "agy",
        args: ["--remote-agent"],
        cwd: "/tmp",
        env: { PATH: "/usr/bin" },
        timeoutMs: 1_500,
        operation: "test-pty-timeout",
        onExit: (_event, ctx) => {
          ctx.succeed(ctx.strippedOutput());
        },
      }).pipe(Effect.result, Effect.forkChild);

      yield* TestClock.adjust(Duration.millis(1_600));
      const outcome = yield* Fiber.join(fiber);
      assert.isTrue(Result.isFailure(outcome));
      if (Result.isFailure(outcome)) {
        assert.instanceOf(outcome.failure, CloudCliError);
        assert.strictEqual(outcome.failure.stage, "timeout");
        assert.include(outcome.failure.message, "timed out");
      }
      assert.isTrue(killed);
    }).pipe(Effect.provideService(PtyAdapter.PtyAdapter, ptyAdapter));
  });
});
