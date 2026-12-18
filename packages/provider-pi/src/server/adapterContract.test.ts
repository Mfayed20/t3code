import { ProviderInstanceId } from "@t3tools/contracts";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { PI_PROVIDER } from "./adapter.ts";
import { makePiCloudAdapterV2 } from "./cloudAdapter.ts";
import { type FakePiOptions, makeFakePi, makeFakePiAdapter, pi } from "./fakePi.testkit.ts";

const CONTRACT_INSTANCE_ID = ProviderInstanceId.make("pi-contract");
const CLOUD_CONTRACT_INSTANCE_ID = ProviderInstanceId.make("pi-cloud-contract");
const CONTRACT_SESSION_FILE = "/fake/.pi/agent/sessions/--workspace--/contract.jsonl";
const CLOUD_OPEN_OPTIONS = {
  runtimeMode: "full-access" as const,
  runtimePolicy: {
    cloudExecution: { environmentId: "ssh://dev@vm.example/srv/repo" },
  },
};

const makePiContractFake = Effect.fn("PiContract.makeFake")(function* (
  options: Omit<
    FakePiOptions,
    "autoCompletePrompt" | "killExitsProcess" | "initialSessionFile"
  > = {},
) {
  const fake = yield* makeFakePi({
    ...options,
    autoCompletePrompt: true,
    killExitsProcess: true,
    initialSessionFile: CONTRACT_SESSION_FILE,
  });
  const adapter = yield* makeFakePiAdapter(fake, { instanceId: CONTRACT_INSTANCE_ID });
  return { adapter, fake };
});

const makePiCloudContractFixture = Effect.fn("PiCloudContract.makeFixture")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const adapter = yield* makePiCloudAdapterV2({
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
        pid: ChildProcessSpawner.ProcessId(901_000 + index),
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

AdapterContract.suite("PiAdapter", {
  driver: PI_PROVIDER,
  defaultModel: "default",
  idle: () => makePiContractFake(),
  basicTurn: () => makePiContractFake(),
  multiTurn: () => makePiContractFake(),
  interruptTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter } = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          emit(pi.agentStart).pipe(Effect.andThen(Deferred.succeed(started, undefined))),
        onAbort: (emit) => emit(pi.settled(true)),
      });
      return { adapter, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: () =>
    Effect.gen(function* () {
      let confirmed: unknown;
      let respondedId: unknown;
      const { adapter } = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          Effect.gen(function* () {
            yield* emit(pi.agentStart);
            yield* emit(pi.confirm("pi-confirm-1", "Approve command?", "Run echo hello"));
          }),
        onExtensionUiResponse: (record, emit) =>
          Effect.gen(function* () {
            respondedId = record["id"];
            confirmed = record["confirmed"];
            if (respondedId !== "pi-confirm-1") return;
            yield* emit(pi.assistantEnd("Approved in Pi"));
            yield* emit(pi.agentEnd());
            yield* emit(pi.settled());
          }),
      });
      return {
        adapter,
        responseFor: () => ({ decision: "accept" as const }),
        assertResponse: () =>
          Effect.sync(() => {
            if (respondedId !== "pi-confirm-1" || confirmed !== true) {
              throw new Error(
                `expected Pi extension_ui_response id="pi-confirm-1" confirmed=true, got id=${String(respondedId)} confirmed=${String(confirmed)}`,
              );
            }
          }),
      };
    }),
  turnFailure: () =>
    makePiContractFake({
      onPrompt: (_record, emit) =>
        Effect.gen(function* () {
          yield* emit(pi.agentStart);
          yield* emit(pi.assistantError("Model failed"));
          yield* emit(pi.settled());
        }),
    }),
  usageLimitFailure: {
    unsupported: "PiAdapter classifies provider errors as provider_error rather than usage_limit",
  },
  transportCrashMidTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter, fake } = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          emit(pi.agentStart).pipe(Effect.andThen(Deferred.succeed(started, undefined))),
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: fake.closeStdout,
      };
    }),
  hungOpen: () =>
    Effect.gen(function* () {
      const hanging = yield* Deferred.make<void>();
      const { adapter } = yield* makePiContractFake({ hangGetState: hanging });
      return {
        adapter,
        phase: "ensureThread" as const,
        awaitHanging: Deferred.await(hanging),
        timeoutAdvance: "16 seconds",
      };
    }),
  steerTurn: () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const { adapter, fake } = yield* makePiContractFake({
        onPrompt: (_record, emit) =>
          Effect.gen(function* () {
            fake.setStreaming(true);
            yield* emit(pi.agentStart);
            yield* Deferred.succeed(started, undefined);
          }),
        onSteer: (record, emit) =>
          Effect.gen(function* () {
            fake.setStreaming(false);
            yield* emit({
              type: "message_start",
              message: {
                role: "user",
                content: [{ type: "text", text: String(record["message"] ?? "") }],
              },
            });
            yield* emit(pi.assistantStart);
            yield* emit(pi.textDelta("Steered in Pi"));
            yield* emit(pi.assistantEnd("Steered in Pi"));
            yield* emit(pi.agentEnd());
            yield* emit(pi.settled());
          }),
      });
      return {
        adapter,
        awaitTurnStarted: Deferred.await(started),
      };
    }),
});

AdapterContract.suite("PiCloudAdapter", {
  driver: PI_PROVIDER,
  defaultModel: "default",
  idle: () => makePiCloudContractFixture(makeSshOutputSpawner([{ stdout: [] }])),
  basicTurn: () =>
    makePiCloudContractFixture(
      makeSshOutputSpawner([
        {
          stdout: [
            `${JSON.stringify({ type: "session", id: "pi-cloud-1" })}\n`,
            `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello from Pi Cloud" } })}\n`,
            `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Hello from Pi Cloud" }], usage: { input: 40, output: 10, totalTokens: 50 } } })}\n`,
          ],
        },
      ]),
    ),
  multiTurn: () =>
    makePiCloudContractFixture(
      makeSshOutputSpawner([
        {
          stdout: [
            `${JSON.stringify({ type: "session", id: "pi-cloud-multi" })}\n`,
            `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "First Pi Cloud answer" }] } })}\n`,
          ],
        },
        {
          stdout: [
            `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Second Pi Cloud answer" }] } })}\n`,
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
              pid: ChildProcessSpawner.ProcessId(902_001),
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
            pid: ChildProcessSpawner.ProcessId(902_002),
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
      const fixture = yield* makePiCloudContractFixture(spawner);
      return { ...fixture, awaitTurnStarted: Deferred.await(started) };
    }),
  runtimeRequest: {
    unsupported: "PiCloudAdapter runs non-interactively over SSH without runtime approval prompts",
  },
  turnFailure: () =>
    makePiCloudContractFixture(
      makeSshOutputSpawner([
        {
          exitCode: 1,
          stdout: [
            `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "500 upstream error" } })}\n`,
          ],
        },
      ]),
    ),
  usageLimitFailure: {
    unsupported:
      "PiCloudAdapter classifies provider errors as provider_error rather than usage_limit",
  },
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
            pid: ChildProcessSpawner.ProcessId(902_003),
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
      const fixture = yield* makePiCloudContractFixture(spawner);
      return {
        ...fixture,
        awaitTurnStarted: Deferred.await(started),
        triggerCrash: Deferred.succeed(crashGate, undefined).pipe(Effect.asVoid),
      };
    }),
  hungOpen: {
    unsupported: "PiCloudAdapter spawns SSH per turn instead of opening a persistent handshake",
  },
});
