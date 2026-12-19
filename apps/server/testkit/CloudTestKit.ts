import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
  type ThreadCloudExecution,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const cloudTestAllocatorLayer = IdAllocator.layer.pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

export function makeCloudTestHost(
  options: {
    readonly resolveAttachmentPath?: (attachment: ChatAttachment) => string | null;
  } = {},
): ProviderHost.ProviderHost["Service"] {
  return ProviderHost.ProviderHost.of({
    paths: {
      cwd: "/tmp/cloud-test",
      baseDir: "/tmp/cloud-test",
      stateDir: "/tmp/cloud-test",
      providerStatusCacheDir: "/tmp/cloud-test/cache",
      attachmentsDir: "/tmp/cloud-test/attachments",
    },
    settings: {
      get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
      changes: Stream.empty,
      subscribe: Effect.succeed(Stream.empty),
    },
    shouldRunBackgroundWork: () => Effect.succeed(false),
    resolveAttachmentPath:
      options.resolveAttachmentPath ??
      ((attachment) => `/tmp/cloud-test/attachments/${attachment.id}`),
    credentials: (_namespace, bindingId) =>
      Effect.succeed({
        binding: { owner: "t3", key: bindingId },
        get: Effect.succeedNone,
        set: () => Effect.void,
        remove: Effect.void,
      }),
    compatibility: noCompatibilityPolicy,
  });
}

export interface RecordedCommandCall {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdinText?: string;
}

export function makeFakeSpawner(
  handler: (call: RecordedCommandCall) => Effect.Effect<{
    readonly stdout?: string | Stream.Stream<Uint8Array>;
    readonly stderr?: string | Stream.Stream<Uint8Array>;
    readonly exitCode?: number | Effect.Effect<number>;
  }>,
): {
  readonly calls: Array<RecordedCommandCall>;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
} {
  const calls: Array<RecordedCommandCall> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") {
        return yield* Effect.die(new Error(`Unexpected command tag: ${command._tag}`));
      }
      const stdinOption = command.options.stdin;
      let stdinText: string | undefined;
      if (
        typeof stdinOption === "object" &&
        "stream" in stdinOption &&
        Stream.isStream(stdinOption.stream)
      ) {
        stdinText = yield* stdinOption.stream.pipe(Stream.decodeText(), Stream.mkString);
      }
      const env: Record<string, string | undefined> = {};
      if (command.options.env) {
        for (const [key, value] of Object.entries(command.options.env)) {
          env[key] =
            value === undefined
              ? undefined
              : typeof value === "string"
                ? value
                : Redacted.isRedacted(value)
                  ? String(Redacted.value(value))
                  : String(value);
        }
      }
      const call: RecordedCommandCall = {
        command: command.command,
        args: command.args.map((arg) =>
          typeof arg === "string"
            ? arg
            : Redacted.isRedacted(arg)
              ? String(Redacted.value(arg))
              : String(arg),
        ),
        env,
        ...(stdinText === undefined ? {} : { stdinText }),
      };
      calls.push(call);
      const spec = yield* handler(call);
      const exitCodeEffect =
        typeof spec.exitCode === "number"
          ? Effect.succeed(ChildProcessSpawner.ExitCode(spec.exitCode))
          : spec.exitCode !== undefined
            ? spec.exitCode.pipe(Effect.map((code) => ChildProcessSpawner.ExitCode(code)))
            : Effect.succeed(ChildProcessSpawner.ExitCode(0));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(calls.length),
        exitCode: exitCodeEffect,
        exitStatus: exitCodeEffect.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout:
          typeof spec.stdout === "string"
            ? Stream.encodeText(Stream.make(spec.stdout))
            : (spec.stdout ?? Stream.empty),
        stderr:
          typeof spec.stderr === "string"
            ? Stream.encodeText(Stream.make(spec.stderr))
            : (spec.stderr ?? Stream.empty),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { calls, spawner };
}

export function makeCloudTurnInput(input: {
  readonly instanceId: ProviderInstanceId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly prompt: string;
  readonly model: string;
  readonly options?: ModelSelection["options"];
  readonly interactionMode?: OrchestrationV2AppThread["interactionMode"];
  readonly branch?: OrchestrationV2AppThread["branch"];
  readonly ordinal?: number;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly cwd?: string;
  readonly cloudExecution?: ThreadCloudExecution | undefined;
}): ProviderAdapter.ProviderAdapterTurnInput {
  const now = DateTime.makeUnsafe(0);
  const ordinal = input.ordinal ?? 1;
  const threadId = input.providerThread.appThreadId ?? ThreadId.make("thread:test");
  const modelSelection: ModelSelection = {
    instanceId: input.instanceId,
    model: input.model,
    ...(input.options ? { options: input.options } : {}),
  };
  const interactionMode = input.interactionMode ?? "default";
  const runId = RunId.make(`run:test:${ordinal}`);
  const rootNodeId = NodeId.make(`node:test:${ordinal}`);
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:test"),
    title: "Cloud session test",
    providerInstanceId: input.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode,
    branch: input.branch ?? null,
    worktreePath: null,
    ...(input.cloudExecution === undefined ? {} : { cloudExecution: input.cloudExecution }),
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    appThread,
    threadId,
    runId,
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt:test:${ordinal}`),
    rootNodeId,
    providerThread: input.providerThread,
    message: {
      messageId: MessageId.make(`msg:user:${ordinal}`),
      text: input.prompt,
      attachments: [...(input.attachments ?? [])],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection,
    runtimePolicy: {
      runtimeMode: "full-access",
      interactionMode,
      cwd: input.cwd ?? "/tmp/cloud-repo",
      ...(input.cloudExecution === undefined ? {} : { cloudExecution: input.cloudExecution }),
    },
  };
}

export function collectEventsUntilTerminal(
  events: Stream.Stream<ProviderAdapter.ProviderAdapterEvent, ProviderAdapter.ProviderAdapterError>,
): Effect.Effect<
  ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
  ProviderAdapter.ProviderAdapterError
> {
  return events.pipe(
    Stream.takeUntil((event) => event.type === "turn.terminal"),
    Stream.runCollect,
    Effect.map((chunk) => Array.from(chunk)),
  );
}

export const CLOUD_TEST_SESSION_ID = ProviderSessionId.make("provider-session:cloud-test");
export const CLOUD_TEST_THREAD_ID = ThreadId.make("thread:cloud-test");
