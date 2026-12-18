import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { parsePermissionRequest } from "@t3tools/provider-acp/server/runtimeModel";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { kiroApprovalPresentation } from "./acpSupport.ts";
import { KiroDriver } from "./driver.ts";
import { buildInitialKiroProviderSnapshot, kiroAuthFromWhoami } from "./status.ts";

describe("KiroDriver", () => {
  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      { status: "authenticated", type: "api_key", label: "Kiro API key" },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });

  it("extracts Kiro file-change approval details from _meta.kiro.files and consent resources", () => {
    const turnReview = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "turn_approval_1",
        status: "pending" as const,
        title: "Review changes",
      },
      options: [{ optionId: "accept", name: "Accept changes", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          type: "turn_approval",
          files: [
            { path: "/repo/a.ts", toolCallId: "tool-1" },
            { path: "file:///repo/a.ts", toolCallId: "tool-1" },
            { path: "/repo/b.ts", toolCallId: "tool-2" },
          ],
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(turnReview, parsePermissionRequest(turnReview)), {
      requestKind: "file-change",
      prompt: "/repo/a.ts\n/repo/b.ts",
    });

    const consentOnly = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-1", status: "pending" as const, title: "Write File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(consentOnly, parsePermissionRequest(consentOnly)), {
      requestKind: "file-change",
      prompt: "probe.txt",
    });

    const kindlessWriteWithPath = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-2",
        status: "pending" as const,
        title: "Write File",
        rawInput: { path: "probe.txt" },
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    const parsedKindlessWrite = parsePermissionRequest(kindlessWriteWithPath);
    const kindlessPresentation = kiroApprovalPresentation(
      kindlessWriteWithPath,
      parsedKindlessWrite,
    );
    assert.deepEqual(kindlessPresentation, {
      requestKind: "file-change",
      prompt: "probe.txt",
    });
    assert.equal(kindlessPresentation?.prompt ?? parsedKindlessWrite.detail, "probe.txt");

    const kindlessReadWithWhitespace = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-3", status: "pending" as const, title: "Read File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: " notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        kindlessReadWithWhitespace,
        parsePermissionRequest(kindlessReadWithWhitespace),
      ),
      {
        requestKind: "file-read",
        prompt: "Read  notes.md ",
      },
    );

    const typedReadWithTrailingWhitespace = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-4",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        typedReadWithTrailingWhitespace,
        parsePermissionRequest(typedReadWithTrailingWhitespace),
      ),
      {
        prompt: "Read notes.md ",
      },
    );

    const typedReadWithMultiplePaths = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-5",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
        locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }],
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "/repo/a.ts" },
        },
      },
    };
    const parsedMultiRead = parsePermissionRequest(typedReadWithMultiplePaths);
    const multiReadPresentation = kiroApprovalPresentation(
      typedReadWithMultiplePaths,
      parsedMultiRead,
    );
    assert.equal(
      multiReadPresentation?.prompt ?? parsedMultiRead.detail,
      "Read /repo/a.ts\nRead /repo/b.ts",
    );
    assert.isUndefined(multiReadPresentation);

    const commandSubjectWithConsent = {
      sessionId: "sess-1",
      subject: { type: "command" as const, command: "git status --short", cwd: "/repo" },
      toolCall: {
        toolCallId: "tool-6",
        status: "pending" as const,
        title: "Run command",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "execute_bash",
          consent: { capability: "execute_bash", resource: "stale-resource" },
        },
      },
    };
    const parsedCommandSubject = parsePermissionRequest(commandSubjectWithConsent);
    const commandSubjectPresentation = kiroApprovalPresentation(
      commandSubjectWithConsent,
      parsedCommandSubject,
    );
    assert.equal(
      commandSubjectPresentation?.prompt ?? parsedCommandSubject.detail,
      "git status --short",
    );
    assert.isUndefined(commandSubjectPresentation);
  });

  it.effect(
    "exposes Kiro Cloud capabilities on snapshots and routes cloudExecution turns to Kiro Cloud CLI",
    () => {
      const calls: Array<{ readonly cmd: string; readonly args: ReadonlyArray<string> }> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          const args =
            command._tag === "StandardCommand"
              ? command.args.map((a) =>
                  typeof a === "string"
                    ? a
                    : Redacted.isRedacted(a)
                      ? String(Redacted.value(a))
                      : String(a),
                )
              : [];
          const cmd = command._tag === "StandardCommand" ? command.command : "";
          calls.push({ cmd, args });

          const stdout =
            cmd === "git"
              ? ""
              : `${JSON.stringify({ type: "assistant", data: { delta: "Hello from KiroDriver Cloud" } })}\n`;
          const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(calls.length),
            exitCode,
            exitStatus: exitCode.pipe(Effect.map((code) => ({ _tag: "Exited", code }))),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.encodeText(Stream.make("[cloud] session kiro_driver_cloud_1\n")),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );

      const hostLayer = Layer.succeed(ProviderHost.ProviderHost, {
        paths: {
          cwd: "/tmp/kiro-driver-test",
          baseDir: "/tmp/kiro-driver-test",
          stateDir: "/tmp/kiro-driver-test/state",
          providerStatusCacheDir: "/tmp/kiro-driver-test/cache",
          attachmentsDir: "/tmp/kiro-driver-test/attachments",
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(false),
        resolveAttachmentPath: () => null,
        credentials: (namespace, bindingId) =>
          Effect.succeed({
            binding: { owner: "t3" as const, key: `${namespace}:${bindingId}` },
            get: Effect.succeedNone,
            set: () => Effect.void,
            remove: Effect.void,
          }),
        compatibility: () => Effect.undefined,
      });
      const testLayer = Layer.mergeAll(
        FileSystem.layerNoop({}),
        Path.layer,
        SecureRandom.layerWebCrypto,
        IdAllocator.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
        McpProviderSessions.layer,
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
        hostLayer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      return Effect.gen(function* () {
        const initial = yield* buildInitialKiroProviderSnapshot(KiroDriver.defaultConfig());
        assert.deepStrictEqual(initial.cloudCapabilities, {
          supported: true,
          executionMode: "native_cloud",
          environmentIdKind: "repo_slug",
          supportsDefaultEnvironment: true,
          supportsAccountEnvironmentSync: false,
          supportsCreateEnvironment: false,
          supportsRepoMatching: true,
          supportsLiveSessionUrl: false,
          supportsCancel: true,
          supportsCreateConfig: false,
        });

        const instanceId = ProviderInstanceId.make("kiro-cloud-driver-test");
        const instance = yield* KiroDriver.create({
          instanceId,
          displayName: "Kiro",
          enabled: true,
          environment: [],
          config: KiroDriver.defaultConfig(),
        });
        const snapshot = yield* instance.snapshot.getSnapshot;
        assert.deepStrictEqual(snapshot.cloudCapabilities, initial.cloudCapabilities);

        const threadId = ThreadId.make("thread:kiro-driver-cloud");
        const modelSelection = { instanceId, model: "claude-sonnet-4" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/tmp/kiro-driver-test",
          cloudExecution: { environmentId: "acme/kiro-repo" },
        });

        const events = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("sess:kiro-driver-cloud"),
              modelSelection,
              runtimePolicy,
            });
            const providerThread = yield* runtime.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });
            const now = yield* DateTime.now;
            yield* runtime.startTurn({
              threadId,
              providerThread,
              modelSelection,
              runtimePolicy,
              runId: RunId.make("run:kiro-driver:1"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt:kiro-driver:1"),
              rootNodeId: NodeId.make("node:kiro-driver:1"),
              appThread: {
                id: threadId,
                projectId: ProjectId.make("project:kiro-driver"),
                createdBy: "user",
                creationSource: "web",
                title: "Kiro driver cloud test",
                providerInstanceId: instanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                cloudExecution: { environmentId: "acme/kiro-repo" },
                activeProviderThreadId: providerThread.id,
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
              },
              message: {
                messageId: MessageId.make("msg:kiro-driver:1"),
                createdBy: "user",
                creationSource: "web",
                text: "Ship cloud changes",
                attachments: [],
              },
            });
            return yield* runtime.events.pipe(
              Stream.takeUntil((ev) => ev.type === "turn.terminal"),
              Stream.runCollect,
            );
          }),
        );

        const cloudCall = calls.find((c) => c.cmd === "kiro-cli" && c.args.includes("--cloud"));
        assert.isDefined(cloudCall);
        assert.isTrue(cloudCall!.args.includes("acme/kiro-repo"));
        const completed = events.find(
          (ev): ev is Extract<ProviderAdapter.ProviderAdapterEvent, { type: "message.updated" }> =>
            ev.type === "message.updated" && !ev.message.streaming,
        );
        assert.strictEqual(completed?.message.text, "Hello from KiroDriver Cloud");
      }).pipe(Effect.provide(testLayer));
    },
  );
});
