import type * as C from "@t3tools/contracts";
import { OrchestrationV2ProviderCapabilities, trimAsciiWhitespace } from "@t3tools/contracts";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { CloudCliError } from "./cli.ts";
import * as IdAllocator from "../IdAllocator.ts";
import * as McpProviderSessions from "../McpProviderSessions.ts";
import type { McpProviderSessionConfig } from "../mcpSession.ts";
import * as PA from "../ProviderAdapter.ts";
import {
  turnScopedSelectionTransition,
  type ProviderSelectionTransitionInput,
  type ProviderSelectionTransitionPlan,
} from "../selectionTransition.ts";

const sanitizeUrl = (raw: string | undefined): string | undefined => {
  const s = raw?.trim();
  if (!s) return undefined;
  try {
    if (!/^https?:$/iu.test(new URL(s).protocol)) return undefined;
  } catch {
    return undefined;
  }
  const out = redactUrlCredentials(s);
  return out && out.length <= 2_048 ? out : undefined;
};
const normBranch = (raw: string | undefined) =>
  raw === undefined ? undefined : trimAsciiWhitespace(raw) || undefined;
const emptyRef = <T>(): T | null => null;

const CAP_SPECS = [
  "sessions:supportsMultipleProviderThreadsPerSession supportsRuntimeModeSwitchInSession pendingRequestsSurviveRestart|supportsModelSwitchInSession supportsProviderSwitchingViaHandoff",
  "threads:canCreateEmptyThread canReadThreadSnapshot canRollbackThread canForkThread canForkFromTurn canForkFromSubagentThread|exposesNativeThreadId",
  "turns:exposesNativeTurnId emitsTurnStarted supportsNativeResume supportsActiveSteering supportsSteeringByInterruptRestart|emitsTurnCompleted supportsInterrupt supportsQueuedMessages",
  "streaming:streamsAssistantText streamsReasoning streamsToolOutput streamsPlanText|emitsMessageCompleted",
  "tools:exposesToolItemIds emitsToolStarted emitsToolCompleted emitsToolOutput supportsMcpTools supportsDynamicToolCallbacks|",
  "approvals:supportsCommandApproval supportsFileReadApproval supportsFileChangeApproval supportsApplyPatchApproval approvalsHaveNativeRequestIds approvalCallbacksAreLiveOnly approvalsCanOriginateFromSubagents|",
  "planning:emitsPlanUpdated emitsTodoList emitsProposedPlan supportsStructuredQuestions planDeltasHaveItemIds|",
  "subagents:supportsSubagents exposesSubagentThreadIds emitsSubagentLifecycle canWaitForSubagents canCloseSubagents canForkSubagentThread|",
  "context:acceptsSystemContext acceptsDeveloperContext canGenerateSummaries supportsDeltaHandoff|acceptsSyntheticUserContext canConsumeHandoffSummaries supportsFullThreadHandoff",
  "checkpointing:appCanCheckpointFilesystem supportsNestedCheckpointScopes providerCanRollbackConversation providerRollbackReturnsSnapshot providerCanReadConversationSnapshot|",
] as const;

const decodeCaps = Schema.decodeUnknownSync(OrchestrationV2ProviderCapabilities);
const flagMap = (s: string, v: boolean) =>
  s
    .split(" ")
    .filter(Boolean)
    .map((k) => [k, v] as const);
const CAP_BASE = Object.fromEntries(
  CAP_SPECS.map((s) => {
    const [sec, rest] = s.split(":");
    const [off, on] = rest!.split("|");
    return [sec!, Object.fromEntries([...flagMap(off!, false), ...flagMap(on!, true)])];
  }),
);
const DEFAULT_CAPS = decodeCaps({
  ...CAP_BASE,
  turns: { ...CAP_BASE.turns, terminalStatusQuality: "strong" },
  context: { ...CAP_BASE.context, maxRecommendedHandoffChars: null },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "none",
    nativeItemIds: "weak",
    nativeRequestIds: "none",
  },
  runtimePolicy: { enforcement: "client-boundary" },
});

export type CloudCapabilitiesOverrides = {
  readonly [K in keyof C.OrchestrationV2ProviderCapabilities]?: Partial<
    C.OrchestrationV2ProviderCapabilities[K]
  >;
};
export function makeCloudCapabilities(
  o: CloudCapabilitiesOverrides = {},
): C.OrchestrationV2ProviderCapabilities {
  const m: Readonly<Record<string, Readonly<Record<string, unknown>> | undefined>> = o;
  return decodeCaps(
    Object.fromEntries(Object.entries(DEFAULT_CAPS).map(([k, v]) => [k, { ...v, ...m[k] }])),
  );
}

export type CloudBaseTurnItemFields = Omit<
  Extract<C.OrchestrationV2TurnItem, { readonly type: "reasoning" }>,
  "type" | "text" | "streaming" | "status" | "title" | "completedAt"
> & {
  readonly nativeItemRef: C.OrchestrationV2ProviderRef & {
    readonly nativeId: string;
    readonly strength: "strong";
  };
};
export type CloudAdapterSessionError = CloudCliError | PA.ProviderAdapterError;
type TextIn = { readonly nativeItemId: string; readonly text: string; readonly streaming: boolean };
type MetaIn = { readonly url?: string; readonly branch?: string; readonly prUrl?: string };
type NodeKind = C.OrchestrationV2ExecutionNode["kind"];
export interface CloudTurnContext {
  readonly turnInput: PA.ProviderAdapterTurnInput;
  readonly interactionMode: C.ProviderInteractionMode;
  readonly cloudBranch: string | undefined;
  readonly providerThread: () => C.OrchestrationV2ProviderThread;
  readonly bindNativeThreadId: (id: string, meta?: MetaIn) => Effect.Effect<void>;
  readonly emitAssistantMessage: (i: TextIn) => Effect.Effect<void>;
  readonly emitReasoning: (i: TextIn) => Effect.Effect<void>;
  readonly emitTurnItem: (i: {
    readonly nativeItemId: string;
    readonly nodeKind: NodeKind;
    readonly item: (b: CloudBaseTurnItemFields) => C.OrchestrationV2TurnItem;
  }) => Effect.Effect<void>;
  readonly updateTokenUsage: (u: C.OrchestrationV2ProviderTurnTokenUsage) => Effect.Effect<void>;
  readonly updateContextUsage: (u: C.ThreadTokenUsageSnapshot) => Effect.Effect<void>;
  readonly failTurn: (f: C.OrchestrationV2ProviderFailure) => Effect.Effect<void>;
  readonly isInterrupted: () => boolean;
  readonly readMcpSession: () => Effect.Effect<McpProviderSessionConfig | undefined>;
}
export interface MakeCloudSessionAdapterOptions<R = never> {
  readonly instanceId: C.ProviderInstanceId;
  readonly driver: C.ProviderDriverKind;
  readonly capabilities: C.OrchestrationV2ProviderCapabilities;
  readonly planSelectionTransition?: (
    i: ProviderSelectionTransitionInput,
  ) => ProviderSelectionTransitionPlan;
  readonly classifyError: (e: unknown) => C.OrchestrationV2ProviderFailure;
  readonly onInterrupt?: (
    t: PA.ProviderAdapterTurnInput,
    pt: C.OrchestrationV2ProviderThread,
  ) => Effect.Effect<void, never, R>;
  readonly readThreadSnapshot?: (
    i: PA.ProviderAdapterReadThreadSnapshotInput,
  ) => Effect.Effect<PA.ProviderAdapterThreadSnapshot, CloudAdapterSessionError, R>;
  readonly runTurn: (ctx: CloudTurnContext) => Effect.Effect<void, CloudAdapterSessionError, R>;
}

// Cloud sessions hold no warm subprocesses between turns; short idle timeout revokes Cloud MCP tokens promptly.
const CLOUD_SESSION_IDLE_TIMEOUT_MS = 10_000;

const makeTurn = (
  ti: PA.ProviderAdapterTurnInput,
  providerTurn: C.OrchestrationV2ProviderTurn,
) => ({
  ti,
  itemMeta: new Map<string, { readonly ordinal: number; readonly startedAt: DateTime.Utc }>(),
  openItems: new Map<
    string,
    { readonly nodeKind: NodeKind; readonly built: C.OrchestrationV2TurnItem }
  >(),
  nextOrd: ti.providerTurnOrdinal * 100 + 1,
  providerTurn,
  failure: emptyRef<C.OrchestrationV2ProviderFailure>(),
  interrupted: false,
  settled: false,
  fiber: emptyRef<Fiber.Fiber<void, never>>(),
});
type ActiveTurn = ReturnType<typeof makeTurn>;

const {
  ProviderAdapterProtocolError: ProtoErr,
  ProviderAdapterTurnStartError: StartErr,
  ProviderAdapterInterruptError: IntErr,
  ProviderAdapterSteerRunUnsupportedError: SteerErr,
  ProviderAdapterRuntimeRequestResponseError: ReqErr,
  ProviderAdapterReadThreadSnapshotError: SnapErr,
  ProviderAdapterRollbackThreadError: RollErr,
  ProviderAdapterForkThreadError: ForkErr,
} = PA;

export const makeCloudSessionAdapterV2 = Effect.fn("CloudSessionAdapterV2.make")(function* <R>(
  options: MakeCloudSessionAdapterOptions<R>,
): Effect.fn.Return<PA.ProviderAdapter["Service"], never, R> {
  const services = yield* Effect.context<R>();
  const alloc = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const derive = Option.isSome(alloc) ? alloc.value.derive : IdAllocator.derive;
  const { driver, instanceId } = options;
  const protoErr = (detail: string, reason?: "previous_turn_active") =>
    new ProtoErr({ driver, detail, ...(reason ? { reason } : {}) });
  const unsup = (what: string) => protoErr(`${driver} does not support ${what}`);
  const fail = Effect.fail;

  const openSession: PA.ProviderAdapter["Service"]["openSession"] = Effect.fn(
    "CloudSessionAdapterV2.openSession",
  )(function* (input) {
    const scope = yield* Effect.scope;
    const events = yield* Queue.unbounded<PA.ProviderAdapterEvent>();
    const startedAt = yield* DateTime.now;
    let session: C.OrchestrationV2ProviderSession = {
      id: input.providerSessionId,
      driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: input.resumeFromSession?.cwd ?? input.runtimePolicy.cwd ?? ".",
      model: input.modelSelection.model,
      capabilities: options.capabilities,
      extensionStatuses: [],
      createdAt: input.resumeFromSession?.createdAt ?? startedAt,
      updatedAt: startedAt,
      lastError: null,
    };
    let thread: C.OrchestrationV2ProviderThread | null = null;
    let activeTurn: ActiveTurn | null = null;
    const emit = (e: PA.ProviderAdapterEvent) => Queue.offer(events, e).pipe(Effect.asVoid);
    const emitTurn = (threadId: C.ThreadId, providerTurn: C.OrchestrationV2ProviderTurn) =>
      emit({ type: "provider_turn.updated", driver, threadId, providerTurn });
    const emitThread = (providerThread: C.OrchestrationV2ProviderThread) =>
      emit({ type: "provider_thread.updated", driver, providerThread });

    // Internal session status emitter inside parent traced adapter spans.
    const updateSession = Effect.fnUntraced(function* (
      status: C.OrchestrationV2ProviderSession["status"],
      lastError: string | null = null,
      model?: string | null,
    ) {
      session = {
        ...session,
        status,
        lastError,
        ...(model === undefined ? {} : { model }),
        updatedAt: yield* DateTime.now,
      };
      yield* emit({ type: "provider_session.updated", driver, providerSession: session });
    });

    // Hot per-chunk item/node publisher sharing the parent traced turn or finalizer span.
    const publish = Effect.fnUntraced(function* (
      rootNodeId: C.NodeId,
      kind: NodeKind,
      item: C.OrchestrationV2TurnItem,
    ) {
      const nodeId = item.nodeId ?? rootNodeId;
      const itemStart = item.startedAt ?? item.updatedAt;
      yield* emit({
        type: "node.updated",
        driver,
        node: {
          id: nodeId,
          threadId: item.threadId,
          runId: item.runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind,
          status: item.status,
          countsForRun: true,
          providerThreadId: item.providerThreadId ?? null,
          providerTurnId: item.providerTurnId,
          nativeItemRef: item.nativeItemRef,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: itemStart,
          completedAt: item.completedAt,
        },
      });
      yield* emit({ type: "turn_item.updated", driver, turnItem: item });
      if (item.type === "assistant_message") {
        yield* emit({
          type: "message.updated",
          driver,
          message: {
            id: item.messageId,
            threadId: item.threadId,
            runId: item.runId,
            nodeId,
            role: "assistant",
            text: item.text,
            attachments: [],
            streaming: item.streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: itemStart,
            updatedAt: item.updatedAt,
          },
        });
      }
    });

    const finalizeTurn = Effect.fn("CloudSessionAdapterV2.finalizeTurn")(function* (
      turn: ActiveTurn,
      uncaught: C.OrchestrationV2ProviderFailure | null,
    ) {
      if (turn.settled) return;
      turn.settled = true;
      if (activeTurn === turn) activeTurn = null;
      const { ti } = turn;
      const failure = turn.failure ?? uncaught;
      const doneAt = yield* DateTime.now;
      const status = turn.interrupted ? "interrupted" : failure ? "failed" : "completed";
      for (const { nodeKind, built } of turn.openItems.values()) {
        const done: C.OrchestrationV2TurnItem =
          built.type === "assistant_message" || built.type === "reasoning"
            ? { ...built, status, completedAt: doneAt, updatedAt: doneAt, streaming: false }
            : { ...built, status, completedAt: doneAt, updatedAt: doneAt };
        yield* publish(ti.rootNodeId, nodeKind, done);
      }
      turn.openItems.clear();
      turn.providerTurn = {
        ...turn.providerTurn,
        ...(thread?.nativeThreadRef ? { nativeThreadRef: thread.nativeThreadRef } : {}),
        status,
        completedAt: doneAt,
      };
      yield* emitTurn(ti.threadId, turn.providerTurn);
      if (thread) {
        const prevSel = thread.nativeMetadata?.modelSelection;
        const syncSel =
          status === "completed" && (!prevSel || !modelSelectionsEqual(prevSel, ti.modelSelection));
        const nativeMetadata = syncSel
          ? { ...thread.nativeMetadata, modelSelection: ti.modelSelection }
          : thread.nativeMetadata;
        thread = {
          ...thread,
          ...(nativeMetadata ? { nativeMetadata } : {}),
          status: "idle",
          updatedAt: doneAt,
        };
        yield* emitThread(thread);
      }
      yield* updateSession(failure ? "error" : "ready", failure?.message ?? null);
      const base = {
        type: "turn.terminal" as const,
        driver,
        providerThreadId: ti.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        runOrdinal: ti.runOrdinal,
        threadDisposition: "reusable" as const,
      };
      yield* emit(
        failure
          ? { ...base, failureItemOrdinal: turn.nextOrd++, status: "failed", failure }
          : { ...base, status: turn.interrupted ? "interrupted" : "completed", failure: null },
      );
    });

    // Stops active turn on interruptTurn or scope teardown; shares caller span.
    const abortTurn = Effect.fnUntraced(function* (turn: ActiveTurn) {
      turn.interrupted = true;
      if (options.onInterrupt)
        yield* options
          .onInterrupt(turn.ti, thread ?? turn.ti.providerThread)
          .pipe(Effect.provide(services), Effect.ignore);
      if (turn.fiber) yield* Fiber.interrupt(turn.fiber).pipe(Effect.ignore);
      yield* finalizeTurn(turn, null);
    });

    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        if (activeTurn && !activeTurn.settled) yield* abortTurn(activeTurn).pipe(Effect.ignore);
        yield* Queue.shutdown(events).pipe(Effect.ignore);
      }),
    );

    const startTurn: PA.ProviderAdapterSessionRuntime["startTurn"] = Effect.fn(
      "CloudSessionAdapterV2.startTurn",
    )(function* (ti) {
      const pt = ti.providerThread;
      const refuse = (cause: PA.ProviderAdapterProtocolError) =>
        new StartErr({
          driver,
          threadId: ti.threadId,
          providerThreadId: pt.id,
          runId: ti.runId,
          refusedBeforePrompt: true,
          cause,
        });
      if (activeTurn)
        return yield* refuse(
          protoErr(
            `${driver} provider thread ${pt.id} already has an active turn`,
            "previous_turn_active",
          ),
        );
      if (
        ti.runtimePolicy.runtimeMode !== "full-access" ||
        (ti.runtimePolicy.maxRuntimeMode !== undefined &&
          ti.runtimePolicy.maxRuntimeMode !== "full-access")
      ) {
        return yield* refuse(protoErr(`${driver} requires full-access runtime mode.`));
      }
      const now = yield* DateTime.now;
      const synthId = `${pt.id}:attempt:${ti.attemptId}`;
      const nativeRef =
        pt.nativeThreadRef ?? (thread?.id === pt.id ? thread.nativeThreadRef : null);
      const providerTurn: C.OrchestrationV2ProviderTurn = {
        id: derive.providerTurn({ driver, nativeTurnId: synthId }),
        providerThreadId: pt.id,
        nodeId: ti.rootNodeId,
        runAttemptId: ti.attemptId,
        nativeTurnRef: { driver, nativeId: synthId, strength: "weak" },
        ...(nativeRef ? { nativeThreadRef: nativeRef } : {}),
        ordinal: ti.providerTurnOrdinal,
        status: "running",
        startedAt: now,
        completedAt: null,
      };
      const turn = makeTurn(ti, providerTurn);
      activeTurn = turn;
      thread = {
        ...pt,
        nativeThreadRef: nativeRef,
        providerSessionId: input.providerSessionId,
        status: "active",
        firstRunOrdinal: pt.firstRunOrdinal ?? ti.runOrdinal,
        lastRunOrdinal: ti.runOrdinal,
        updatedAt: now,
      };
      yield* emitTurn(ti.threadId, providerTurn);
      yield* emitThread(thread);
      yield* updateSession("running", null, ti.modelSelection.model);

      // Shared hot-path helper for tracking and emitting turn items inside runTurn spans.
      const emitTracked = Effect.fnUntraced(function* (
        nativeItemId: string,
        nodeKind: NodeKind,
        build: (b: CloudBaseTurnItemFields, key: string) => C.OrchestrationV2TurnItem,
      ) {
        const ts = yield* DateTime.now;
        const key = `${turn.providerTurn.id}:${nativeItemId}`;
        const meta = turn.itemMeta.get(key) ?? { ordinal: turn.nextOrd++, startedAt: ts };
        turn.itemMeta.set(key, meta);
        const built = build(
          {
            id: derive.turnItemFromProviderItem({ driver, nativeItemId: key }),
            threadId: ti.threadId,
            runId: ti.runId,
            nodeId: derive.nodeFromProviderItem({ driver, nativeItemId: key }),
            providerThreadId: pt.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: { driver, nativeId: nativeItemId, strength: "strong" },
            parentItemId: null,
            ordinal: meta.ordinal,
            startedAt: meta.startedAt,
            updatedAt: ts,
          },
          key,
        );
        if (built.status === "running" || built.status === "pending")
          turn.openItems.set(key, { nodeKind, built });
        else turn.openItems.delete(key);
        yield* publish(ti.rootNodeId, nodeKind, built);
      });

      const emitText = (type: "assistant_message" | "reasoning", i: TextIn) =>
        emitTracked(i.nativeItemId, type, (b, key) => {
          const base = {
            ...b,
            status: i.streaming ? ("running" as const) : ("completed" as const),
            title: null,
            completedAt: i.streaming ? null : b.updatedAt,
            text: i.text,
            streaming: i.streaming,
          };
          return type === "assistant_message"
            ? {
                ...base,
                type,
                messageId: derive.messageFromProviderItem({ driver, nativeItemId: key }),
              }
            : { ...base, type };
        });

      const ctx: CloudTurnContext = {
        turnInput: ti,
        interactionMode: ti.runtimePolicy.interactionMode,
        get cloudBranch() {
          return (
            thread?.nativeMetadata?.cloudBranch ??
            pt.nativeMetadata?.cloudBranch ??
            ti.appThread.branch ??
            undefined
          );
        },
        providerThread: () => thread ?? pt,
        // Per-event metadata binding inside adapter runTurn spans.
        bindNativeThreadId: Effect.fnUntraced(function* (nativeId, meta) {
          if (!nativeId.trim() || !thread) return;
          const prev = thread.nativeMetadata;
          const url = sanitizeUrl(meta?.url) ?? prev?.cloudSessionUrl;
          const branch = normBranch(meta?.branch) ?? prev?.cloudBranch;
          const prUrl = sanitizeUrl(meta?.prUrl) ?? prev?.cloudPrUrl;
          const sameSel =
            prev?.modelSelection !== undefined &&
            modelSelectionsEqual(prev.modelSelection, ti.modelSelection);
          if (
            thread.nativeThreadRef?.nativeId === nativeId &&
            sameSel &&
            url === prev?.cloudSessionUrl &&
            branch === prev?.cloudBranch &&
            prUrl === prev?.cloudPrUrl
          )
            return;
          const ref = { driver, nativeId, strength: "strong" as const };
          const nextMeta: {
            -readonly [
              K in keyof C.OrchestrationV2ProviderThreadNativeMetadata
            ]: C.OrchestrationV2ProviderThreadNativeMetadata[K];
          } = { ...prev, modelSelection: ti.modelSelection };
          if (url) nextMeta.cloudSessionUrl = url;
          if (branch) nextMeta.cloudBranch = branch;
          if (prUrl) nextMeta.cloudPrUrl = prUrl;
          thread = {
            ...thread,
            nativeThreadRef: ref,
            nativeMetadata: nextMeta,
            updatedAt: yield* DateTime.now,
          };
          turn.providerTurn = { ...turn.providerTurn, nativeThreadRef: ref };
          yield* emitThread(thread);
          yield* emitTurn(ti.threadId, turn.providerTurn);
        }),
        emitAssistantMessage: (i) => emitText("assistant_message", i),
        emitReasoning: (i) => emitText("reasoning", i),
        emitTurnItem: ({ nativeItemId, nodeKind, item }) =>
          emitTracked(nativeItemId, nodeKind, (b) => item(b)),
        // Per-event token usage update inside adapter runTurn spans.
        updateTokenUsage: Effect.fnUntraced(function* (tokenUsage) {
          turn.providerTurn = { ...turn.providerTurn, tokenUsage };
          yield* emitTurn(ti.threadId, turn.providerTurn);
        }),
        // Per-event context usage update inside adapter runTurn spans.
        updateContextUsage: Effect.fnUntraced(function* (contextUsage) {
          if (!thread) return;
          thread = { ...thread, contextUsage, updatedAt: yield* DateTime.now };
          yield* emitThread(thread);
        }),
        failTurn: (f) =>
          Effect.sync(() => {
            turn.failure = f;
          }),
        isInterrupted: () => turn.interrupted,
        readMcpSession: () =>
          Option.isSome(mcpSessions) ? mcpSessions.value.read(ti.threadId) : Effect.undefined,
      };

      turn.fiber = yield* options.runTurn(ctx).pipe(
        Effect.provide(services),
        Effect.onExit((exit) =>
          finalizeTurn(
            turn,
            Exit.isFailure(exit) && !turn.interrupted && !Cause.hasInterruptsOnly(exit.cause)
              ? options.classifyError(Cause.squash(exit.cause))
              : null,
          ).pipe(Effect.ignore),
        ),
        Effect.ignoreCause,
        Effect.forkIn(scope),
      );
    });

    const runtime: PA.ProviderAdapterSessionRuntime = {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      get providerSession() {
        return session;
      },
      canResumeAfterRestart: true,
      idleTimeoutMs: CLOUD_SESSION_IDLE_TIMEOUT_MS,
      events: Stream.fromQueue(events),
      ensureThread: Effect.fn("CloudSessionAdapterV2.ensureThread")(function* (t) {
        const now = yield* DateTime.now;
        const prev = t.existingProviderThread;
        const nativeThreadRef = t.forceNewNativeThread
          ? null
          : (prev?.nativeThreadRef ??
            (input.initialNativeThreadId
              ? { driver, nativeId: input.initialNativeThreadId, strength: "strong" as const }
              : null));
        const next: C.OrchestrationV2ProviderThread = {
          ownerNodeId: null,
          nativeConversationHeadRef: null,
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          contextUsage: null,
          goal: null,
          ...prev,
          id:
            prev?.id ??
            derive.providerThread({
              driver,
              nativeThreadId: nativeThreadRef?.nativeId ?? t.threadId,
              providerInstanceId: instanceId,
            }),
          driver,
          providerInstanceId: instanceId,
          providerSessionId: t.providerSessionId ?? input.providerSessionId,
          appThreadId: t.threadId,
          nativeThreadRef,
          status: "idle",
          createdAt: prev?.createdAt ?? now,
          updatedAt: now,
          nativeMetadata: {
            ...prev?.nativeMetadata,
            modelSelection: t.forceNewNativeThread
              ? t.modelSelection
              : (prev?.nativeMetadata?.modelSelection ?? t.modelSelection),
          },
        };
        thread = next;
        return next;
      }),
      resumeThread: Effect.fn("CloudSessionAdapterV2.resumeThread")(function* (t) {
        const next: C.OrchestrationV2ProviderThread = {
          ...t.providerThread,
          providerSessionId: input.providerSessionId,
          status: "idle",
          updatedAt: yield* DateTime.now,
        };
        thread = next;
        return next;
      }),
      startTurn,
      steerTurn: (s) => fail(new SteerErr({ driver, providerThreadId: s.providerThread.id })),
      interruptTurn: Effect.fn("CloudSessionAdapterV2.interruptTurn")(function* (i) {
        if (!activeTurn || activeTurn.providerTurn.id !== i.providerTurnId) {
          return yield* new IntErr({
            driver,
            providerThreadId: i.providerThread.id,
            providerTurnId: i.providerTurnId,
            cause: protoErr(`${driver} turn ${i.providerTurnId} is not active`),
          });
        }
        yield* abortTurn(activeTurn);
      }),
      respondToRuntimeRequest: (r) =>
        fail(
          new ReqErr({
            driver,
            requestId: r.requestId,
            cause: unsup("interactive runtime requests"),
          }),
        ),
      readThreadSnapshot: (s) =>
        (options.readThreadSnapshot
          ? options.readThreadSnapshot(s).pipe(Effect.provide(services))
          : fail(unsup("thread snapshots"))
        ).pipe(
          Effect.mapError(
            (cause) => new SnapErr({ driver, providerThreadId: s.providerThread.id, cause }),
          ),
        ),
      rollbackThread: (r) =>
        fail(
          new RollErr({
            driver,
            providerThreadId: r.providerThread.id,
            checkpointId: r.target.checkpointId,
            cause: unsup("thread rollback"),
          }),
        ),
      forkThread: (f) =>
        fail(
          new ForkErr({
            driver,
            providerThreadId: f.sourceProviderThread.id,
            cause: unsup("thread forking"),
          }),
        ),
    };
    return runtime;
  });

  return PA.ProviderAdapter.of({
    instanceId,
    driver,
    getCapabilities: Effect.fn("CloudSessionAdapterV2.getCapabilities")(() =>
      Effect.succeed(options.capabilities),
    ),
    planSelectionTransition: Effect.fn("CloudSessionAdapterV2.planSelectionTransition")((i) =>
      Effect.succeed(
        options.planSelectionTransition
          ? options.planSelectionTransition(i)
          : turnScopedSelectionTransition(),
      ),
    ),
    openSession,
  });
});
