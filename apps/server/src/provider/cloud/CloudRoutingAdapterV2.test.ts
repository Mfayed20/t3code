import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { makeCloudRoutingAdapterV2 } from "@t3tools/provider-core/server/cloud/routing";
import { makeCloudCapabilities } from "@t3tools/provider-core/server/cloud/session";

const INSTANCE_ID = ProviderInstanceId.make("codex_test");
const DRIVER = ProviderDriverKind.make("codex");
const THREAD_ID = ThreadId.make("thread:routing");
const SESSION_ID = ProviderSessionId.make("provider-session:routing");
const NOW = DateTime.makeUnsafe(0);
const CWD = TrimmedNonEmptyString.make("/tmp/routing");

const LOCAL_CAPABILITIES: OrchestrationV2ProviderCapabilities = makeCloudCapabilities({
  sessions: {
    supportsMultipleProviderThreadsPerSession: true,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
  },
});

const CLOUD_CAPABILITIES: OrchestrationV2ProviderCapabilities = makeCloudCapabilities({
  checkpointing: {
    appCanCheckpointFilesystem: false,
  },
});

const TEST_PROVIDER_SESSION: OrchestrationV2ProviderSession = {
  id: SESSION_ID,
  driver: DRIVER,
  providerInstanceId: INSTANCE_ID,
  status: "ready",
  cwd: CWD,
  model: null,
  capabilities: LOCAL_CAPABILITIES,
  extensionStatuses: [],
  createdAt: NOW,
  updatedAt: NOW,
  lastError: null,
};

function makeFakeSessionRuntime(): ProviderAdapter.ProviderAdapterSessionRuntime {
  return {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    providerSessionId: SESSION_ID,
    providerSession: TEST_PROVIDER_SESSION,
    canResumeAfterRestart: false,
    events: Stream.empty,
    ensureThread: () => Effect.die(new Error("unused")),
    resumeThread: () => Effect.die(new Error("unused")),
    startTurn: () => Effect.die(new Error("unused")),
    steerTurn: () => Effect.die(new Error("unused")),
    interruptTurn: () => Effect.die(new Error("unused")),
    respondToRuntimeRequest: () => Effect.die(new Error("unused")),
    readThreadSnapshot: () => Effect.die(new Error("unused")),
    rollbackThread: () => Effect.die(new Error("unused")),
    forkThread: () => Effect.die(new Error("unused")),
  };
}

describe("makeCloudRoutingAdapterV2", () => {
  it.effect(
    "routes getCapabilities, openSession, and planSelectionTransition between local and cloud adapters",
    () =>
      Effect.gen(function* () {
        const opened: Array<"local" | "cloud"> = [];
        const transitions: Array<"local" | "cloud"> = [];
        const localRuntime = makeFakeSessionRuntime();
        const cloudRuntime = makeFakeSessionRuntime();

        const local: ProviderAdapter.ProviderAdapter["Service"] = {
          instanceId: INSTANCE_ID,
          driver: DRIVER,
          checksVersionAtHandshake: true,
          getCapabilities: () => Effect.succeed(LOCAL_CAPABILITIES),
          planSelectionTransition: () =>
            Effect.sync(() => {
              transitions.push("local");
              return { type: "apply_on_next_turn" } as const;
            }),
          openSession: () =>
            Effect.sync(() => {
              opened.push("local");
              return localRuntime;
            }),
        };

        const cloud: ProviderAdapter.ProviderAdapter["Service"] = {
          instanceId: INSTANCE_ID,
          driver: DRIVER,
          getCapabilities: () => Effect.succeed(CLOUD_CAPABILITIES),
          planSelectionTransition: () =>
            Effect.sync(() => {
              transitions.push("cloud");
              return { type: "reject", reason: "locked" } as const;
            }),
          openSession: () =>
            Effect.sync(() => {
              opened.push("cloud");
              return cloudRuntime;
            }),
        };

        const adapter = makeCloudRoutingAdapterV2({ local, cloud });
        assert.strictEqual(adapter.instanceId, INSTANCE_ID);
        assert.strictEqual(adapter.driver, DRIVER);
        assert.isTrue(adapter.checksVersionAtHandshake);
        assert.strictEqual(yield* adapter.getCapabilities(), LOCAL_CAPABILITIES);
        assert.strictEqual(
          yield* adapter.getCapabilities({ cloudExecution: {} }),
          CLOUD_CAPABILITIES,
        );

        const localTransition = yield* adapter.planSelectionTransition({
          current: { instanceId: INSTANCE_ID, model: "gpt-6" },
          target: { instanceId: INSTANCE_ID, model: "gpt-6.1" },
          sessionCapabilities: LOCAL_CAPABILITIES,
        });
        assert.strictEqual(localTransition.type, "apply_on_next_turn");

        const cloudTransition = yield* adapter.planSelectionTransition({
          current: { instanceId: INSTANCE_ID, model: "gpt-6" },
          target: { instanceId: INSTANCE_ID, model: "gpt-6.1" },
          sessionCapabilities: LOCAL_CAPABILITIES,
          cloudExecution: { environmentId: "env_t3code", label: "t3code" },
        });
        assert.strictEqual(cloudTransition.type, "reject");

        const openedLocal = yield* Effect.scoped(
          adapter.openSession({
            threadId: THREAD_ID,
            providerSessionId: SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-6" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: "/repo" },
          }),
        );
        assert.strictEqual(openedLocal, localRuntime);

        const openedCloud = yield* Effect.scoped(
          adapter.openSession({
            threadId: THREAD_ID,
            providerSessionId: SESSION_ID,
            modelSelection: { instanceId: INSTANCE_ID, model: "gpt-6" },
            runtimePolicy: {
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: "/repo",
              cloudExecution: {},
            },
          }),
        );
        assert.strictEqual(openedCloud, cloudRuntime);

        assert.deepStrictEqual(transitions, ["local", "cloud"]);
        assert.deepStrictEqual(opened, ["local", "cloud"]);
      }),
  );
});
