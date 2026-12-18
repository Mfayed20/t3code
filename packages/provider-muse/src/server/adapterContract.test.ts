import { ProviderInstanceId } from "@t3tools/contracts";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeMuseAdapter } from "./adapter.ts";
import { makeMuseCloudAdapterV2 } from "./cloudAdapter.ts";
import {
  ENABLED_MUSE_SETTINGS,
  MUSE_DRIVER,
  MUSE_PLATFORM_LAYER,
  makeFakeMuse,
  type FakeMuseOptions,
} from "./fakeMuseHost.ts";

const CLOUD_CONTRACT_INSTANCE_ID = ProviderInstanceId.make("muse-cloud-contract");
const CLOUD_OPEN_OPTIONS = {
  runtimeMode: "full-access" as const,
  runtimePolicy: {
    cloudExecution: { environmentId: "deploy@gpu.internal:/workspace/app" },
  },
};

const makeTestMuseAdapter = Effect.fn("MuseContract.makeAdapter")(function* (
  options: FakeMuseOptions = {},
) {
  const fake = yield* makeFakeMuse({
    idPrefix: "muse-contract",
    grantedCapabilities: ["sessions", "turns", "approvals"],
    autoReply: options.onTurnStart === undefined,
    ...options,
  });
  const adapter = yield* makeMuseAdapter({
    instanceId: ProviderInstanceId.make("muse-contract"),
    settings: ENABLED_MUSE_SETTINGS,
    environment: {},
    createHost: async () => fake.host,
  });
  return { adapter, fake };
});

const makeMuseCloudContractFixture = Effect.fn("MuseCloudContract.makeFixture")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const adapter = yield* makeMuseCloudAdapterV2({
    instanceId: CLOUD_CONTRACT_INSTANCE_ID,
    environment: { PATH: "/usr/bin" },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  return { adapter, openOptions: CLOUD_OPEN_OPTIONS };
});

function makeSshOutputSpawner(
  responses: ReadonlyArray<{ readonly stdout: ReadonlyArray<string>; readonly exitCode?: number }>,
) {
  let index = 0;
  return ChildProcessSpawner.make(() =>
    Effect.sync(() => {
      const response = responses[Math.min(index, responses.length - 1)]!;
      index += 1;
      const code = ChildProcessSpawner.ExitCode(response.exitCode ?? 0);
      const exitCode = Effect.succeed(code);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(801_000 + index),
        exitCode,
        exitStatus: exitCode.pipe(Effect.map((c) => ({ _tag: "Exited", code: c }))),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.fromIterable(response.stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
}

AdapterContract.suite("MuseAdapter", {
  driver: MUSE_DRIVER,
  defaultModel: "default",
  layer: MUSE_PLATFORM_LAYER,
  idle: () => makeTestMuseAdapter(),
  basicTurn: () => makeTestMuseAdapter(),
  multiTurn: () => makeTestMuseAdapter(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestMuseAdapter({
        onTurnStart: () => {
          Deferred.doneUnsafe(started, Exit.void);
        },
        onTurnInterrupt: ({ turnId, fake }) => {
          fake.emitSync("turn/completed", { turnId, terminal: "cancelled" });
        },
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let recordedChoice: unknown;
      let approvalTurnId = "muse-turn-1";
      const { adapter } = yield* makeTestMuseAdapter({
        onTurnStart: ({ turnId, fake }) => {
          approvalTurnId = turnId;
          fake.emitSync("approval/requested", {
            approvalId: "muse-approval-1",
            sessionId: fake.sessionId(),
            turnId,
            toolName: "bash",
            rawArgs: '{"command":"echo hello"}',
            currentRequirementId: { approvalId: "muse-approval-1", sourceIndex: 0 },
            availableChoices: [
              { choiceId: "allow-once", label: "Allow", decision: "approved", scope: "once" },
              { choiceId: "deny-once", label: "Deny", decision: "denied", scope: "once" },
            ],
            subject: { kind: "command", command: "echo hello" },
          });
        },
        onApprovalDecide: ({ params, fake }) => {
          recordedChoice = params["choiceId"];
          fake.emitSync("approval/resolved", {
            approvalId: "muse-approval-1",
            decision: "approved",
          });
          fake.emitTextTurn(approvalTurnId, "Approved in Muse");
        },
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            if (recordedChoice !== "allow-once") {
              throw new Error(`expected Muse choiceId "allow-once", got ${String(recordedChoice)}`);
            }
          }),
      };
    }),
  turnFailure: () =>
    makeTestMuseAdapter({
      onTurnStart: ({ turnId, fake }) => {
        fake.emitSync("turn/completed", {
          turnId,
          terminal: "failed",
          error: { message: "Muse upstream failure" },
        });
      },
    }),
  usageLimitFailure: () =>
    makeTestMuseAdapter({
      onTurnStart: ({ turnId, fake }) => {
        fake.emitSync("turn/completed", {
          turnId,
          terminal: "failed",
          error: {
            message: "HTTP 429 quota exceeded",
            quota: { resetsAtMs: 1_800_000_000_000 },
          },
        });
      },
    }),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter, fake } = yield* makeTestMuseAdapter({
        onTurnStart: () => {
          Deferred.doneUnsafe(started, Exit.void);
        },
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: fake.disconnect({ code: 1, signal: null }),
      };
    }),
  hungOpen: {
    unsupported: "Muse startup timeout is enforced inside createMuseSdkHost's Promise handshake",
  },
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter } = yield* makeTestMuseAdapter({
        onTurnStart: () => {
          Deferred.doneUnsafe(started, Exit.void);
        },
        onTurnSteer: ({ turnId, text, fake }) => {
          fake.emitTextTurn(turnId, `Steered in Muse: ${text}`);
        },
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
});

AdapterContract.suite("MuseCloudAdapter", {
  driver: MUSE_DRIVER,
  defaultModel: "default",
  idle: () => makeMuseCloudContractFixture(makeSshOutputSpawner([{ stdout: [] }])),
  basicTurn: () =>
    makeMuseCloudContractFixture(
      makeSshOutputSpawner([
        {
          stdout: [
            `${JSON.stringify({ type: "session.started", session_id: "muse-cloud-1" })}\n`,
            `${JSON.stringify({ type: "item.delta", itemId: "msg-1", delta: "Hello from Muse Cloud" })}\n`,
            `${JSON.stringify({ type: "turn.completed", terminal: "completed", usage: { inputTokens: 80, outputTokens: 20, cachedTokens: 0, reasoningTokens: 0 } })}\n`,
          ],
        },
      ]),
    ),
  multiTurn: () =>
    makeMuseCloudContractFixture(
      makeSshOutputSpawner([
        {
          stdout: [
            `${JSON.stringify({ type: "session.started", session_id: "muse-cloud-multi" })}\n`,
            `${JSON.stringify({ type: "item.completed", item: { kind: "assistant_message", text: "First Muse Cloud answer" } })}\n`,
          ],
        },
        {
          stdout: [
            `${JSON.stringify({ type: "item.completed", item: { kind: "assistant_message", text: "Second Muse Cloud answer" } })}\n`,
          ],
        },
      ]),
    ),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let spawns = 0;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          spawns += 1;
          if (spawns === 1) {
            yield* Deferred.succeed(started, undefined);
            const neverExit = Effect.never as Effect.Effect<ChildProcessSpawner.ExitCode>;
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(802_001),
              exitCode: neverExit,
              exitStatus: neverExit.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
              isRunning: Effect.succeed(true),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.never,
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }
          const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(802_002),
            exitCode,
            exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const fixture = yield* makeMuseCloudContractFixture(spawner);
      return { ...fixture, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: {
    unsupported:
      "MuseCloudAdapter runs non-interactively over SSH without runtime approval prompts",
  },
  turnFailure: () =>
    makeMuseCloudContractFixture(
      makeSshOutputSpawner([
        {
          exitCode: 1,
          stdout: [
            `${JSON.stringify({ type: "turn.failed", terminal: "failed", error: { message: "Muse remote failure" } })}\n`,
          ],
        },
      ]),
    ),
  usageLimitFailure: () =>
    makeMuseCloudContractFixture(
      makeSshOutputSpawner([
        {
          exitCode: 1,
          stdout: [
            `${JSON.stringify({
              type: "turn.failed",
              terminal: "failed",
              error: {
                message: "HTTP 429 quota exceeded",
                quota: { resetsAtMs: 1_800_000_000_000 },
              },
            })}\n`,
          ],
        },
      ]),
    ),
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const crashGate = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          const exitCode = Deferred.await(crashGate).pipe(
            Effect.as(ChildProcessSpawner.ExitCode(255)),
          );
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(802_003),
            exitCode,
            exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.fromEffect(Deferred.await(crashGate)).pipe(
              Stream.flatMap(() => Stream.empty),
            ),
            stderr: Stream.encodeText(Stream.make("Connection reset by peer\n")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const fixture = yield* makeMuseCloudContractFixture(spawner);
      return {
        ...fixture,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: Deferred.succeed(crashGate, undefined).pipe(Effect.asVoid),
      };
    }),
  hungOpen: {
    unsupported: "MuseCloudAdapter spawns SSH per turn instead of opening a persistent handshake",
  },
});
