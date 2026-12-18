import {
  trimAsciiWhitespace,
  type MessageId,
  type NodeId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type ThreadId,
  type ThreadTokenUsageSnapshot,
  type TurnItemId,
} from "@t3tools/contracts";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import type { CloudCliError } from "./cli.ts";
import * as IdAllocator from "../IdAllocator.ts";
import * as McpProviderSessions from "../McpProviderSessions.ts";
import type { McpProviderSessionConfig } from "../mcpSession.ts";
import * as ProviderAdapter from "../ProviderAdapter.ts";
import {
  turnScopedSelectionTransition,
  type ProviderSelectionTransitionInput,
  type ProviderSelectionTransitionPlan,
} from "../selectionTransition.ts";

const MAX_CLOUD_METADATA_URL_LENGTH = 2_048;

function sanitizeCloudHttpUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    return undefined;
  }
  const redacted = redactUrlCredentials(trimmed);
  return redacted.length > 0 && redacted.length <= MAX_CLOUD_METADATA_URL_LENGTH
    ? redacted
    : undefined;
}

function normalizeCloudBranch(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = trimAsciiWhitespace(raw);
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface CloudCapabilitiesOverrides {
  readonly sessions?: Partial<OrchestrationV2ProviderCapabilities["sessions"]>;
  readonly threads?: Partial<OrchestrationV2ProviderCapabilities["threads"]>;
  readonly turns?: Partial<OrchestrationV2ProviderCapabilities["turns"]>;
  readonly streaming?: Partial<OrchestrationV2ProviderCapabilities["streaming"]>;
  readonly tools?: Partial<OrchestrationV2ProviderCapabilities["tools"]>;
  readonly approvals?: Partial<OrchestrationV2ProviderCapabilities["approvals"]>;
  readonly planning?: Partial<OrchestrationV2ProviderCapabilities["planning"]>;
  readonly subagents?: Partial<OrchestrationV2ProviderCapabilities["subagents"]>;
  readonly context?: Partial<OrchestrationV2ProviderCapabilities["context"]>;
  readonly checkpointing?: Partial<OrchestrationV2ProviderCapabilities["checkpointing"]>;
  readonly identity?: Partial<OrchestrationV2ProviderCapabilities["identity"]>;
  readonly runtimePolicy?: Partial<OrchestrationV2ProviderCapabilities["runtimePolicy"]>;
}

export function makeCloudCapabilities(
  overrides: CloudCapabilitiesOverrides = {},
): OrchestrationV2ProviderCapabilities {
  return {
    sessions: {
      supportsMultipleProviderThreadsPerSession: false,
      supportsModelSwitchInSession: true,
      supportsProviderSwitchingViaHandoff: true,
      supportsRuntimeModeSwitchInSession: false,
      pendingRequestsSurviveRestart: false,
      ...overrides.sessions,
    },
    threads: {
      canCreateEmptyThread: false,
      canReadThreadSnapshot: false,
      canRollbackThread: false,
      canForkThread: false,
      canForkFromTurn: false,
      canForkFromSubagentThread: false,
      exposesNativeThreadId: true,
      ...overrides.threads,
    },
    turns: {
      exposesNativeTurnId: false,
      emitsTurnStarted: false,
      emitsTurnCompleted: true,
      supportsInterrupt: true,
      supportsNativeResume: false,
      supportsActiveSteering: false,
      supportsSteeringByInterruptRestart: false,
      supportsQueuedMessages: true,
      terminalStatusQuality: "strong",
      ...overrides.turns,
    },
    streaming: {
      streamsAssistantText: false,
      streamsReasoning: false,
      streamsToolOutput: false,
      streamsPlanText: false,
      emitsMessageCompleted: true,
      ...overrides.streaming,
    },
    tools: {
      exposesToolItemIds: false,
      emitsToolStarted: false,
      emitsToolCompleted: false,
      emitsToolOutput: false,
      supportsMcpTools: false,
      supportsDynamicToolCallbacks: false,
      ...overrides.tools,
    },
    approvals: {
      supportsCommandApproval: false,
      supportsFileReadApproval: false,
      supportsFileChangeApproval: false,
      supportsApplyPatchApproval: false,
      approvalsHaveNativeRequestIds: false,
      approvalCallbacksAreLiveOnly: false,
      approvalsCanOriginateFromSubagents: false,
      ...overrides.approvals,
    },
    planning: {
      emitsPlanUpdated: false,
      emitsTodoList: false,
      emitsProposedPlan: false,
      supportsStructuredQuestions: false,
      planDeltasHaveItemIds: false,
      ...overrides.planning,
    },
    subagents: {
      supportsSubagents: false,
      exposesSubagentThreadIds: false,
      emitsSubagentLifecycle: false,
      canWaitForSubagents: false,
      canCloseSubagents: false,
      canForkSubagentThread: false,
      ...overrides.subagents,
    },
    context: {
      acceptsSystemContext: false,
      acceptsDeveloperContext: false,
      acceptsSyntheticUserContext: true,
      canGenerateSummaries: false,
      canConsumeHandoffSummaries: true,
      supportsDeltaHandoff: false,
      supportsFullThreadHandoff: true,
      maxRecommendedHandoffChars: null,
      ...overrides.context,
    },
    checkpointing: {
      appCanCheckpointFilesystem: false,
      supportsNestedCheckpointScopes: false,
      providerCanRollbackConversation: false,
      providerRollbackReturnsSnapshot: false,
      providerCanReadConversationSnapshot: false,
      ...overrides.checkpointing,
    },
    identity: {
      nativeThreadIds: "strong",
      nativeTurnIds: "none",
      nativeItemIds: "weak",
      nativeRequestIds: "none",
      ...overrides.identity,
    },
    runtimePolicy: {
      enforcement: "client-boundary",
      ...overrides.runtimePolicy,
    },
  };
}

export interface CloudBaseTurnItemFields {
  readonly id: TurnItemId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly nativeItemRef: {
    readonly driver: ProviderDriverKind;
    readonly nativeId: string;
    readonly strength: "strong";
  };
  readonly parentItemId: null;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
}

export type CloudTurnItemBase = CloudBaseTurnItemFields;

export type CloudAdapterSessionError = CloudCliError | ProviderAdapter.ProviderAdapterError;

export interface CloudNativeThreadMetadataUpdate {
  readonly url?: string | undefined;
  readonly branch?: string | undefined;
  readonly prUrl?: string | undefined;
}

export interface CloudTurnContext {
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly interactionMode: ProviderInteractionMode;
  readonly cloudBranch: string | undefined;
  readonly providerThread: () => OrchestrationV2ProviderThread;
  readonly bindNativeThreadId: (
    nativeId: string,
    metadata?: CloudNativeThreadMetadataUpdate,
  ) => Effect.Effect<void>;
  readonly emitAssistantMessage: (input: {
    readonly nativeItemId: string;
    readonly text: string;
    readonly streaming: boolean;
  }) => Effect.Effect<void>;
  readonly emitReasoning: (input: {
    readonly nativeItemId: string;
    readonly text: string;
    readonly streaming: boolean;
  }) => Effect.Effect<void>;
  readonly emitTurnItem: (input: {
    readonly nativeItemId: string;
    readonly nodeKind: OrchestrationV2ExecutionNode["kind"];
    readonly item: (base: CloudBaseTurnItemFields) => OrchestrationV2TurnItem;
  }) => Effect.Effect<void>;
  readonly updateTokenUsage: (
    tokenUsage: OrchestrationV2ProviderTurnTokenUsage,
  ) => Effect.Effect<void>;
  readonly updateContextUsage: (contextUsage: ThreadTokenUsageSnapshot) => Effect.Effect<void>;
  readonly failTurn: (failure: OrchestrationV2ProviderFailure) => Effect.Effect<void>;
  readonly isInterrupted: () => boolean;
  readonly readMcpSession: () => Effect.Effect<McpProviderSessionConfig | undefined>;
}

// Cloud sessions hold no warm subprocesses between turns; short idle timeout revokes Cloud MCP tokens promptly.
const CLOUD_SESSION_IDLE_TIMEOUT_MS = 10_000;

export interface MakeCloudSessionAdapterOptions<R = never> {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly planSelectionTransition?: (
    input: ProviderSelectionTransitionInput,
  ) => ProviderSelectionTransitionPlan;
  readonly classifyError: (error: unknown) => OrchestrationV2ProviderFailure;
  readonly onInterrupt?: (
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
    providerThread: OrchestrationV2ProviderThread,
  ) => Effect.Effect<void, never, R>;
  readonly readThreadSnapshot?: (
    input: ProviderAdapter.ProviderAdapterReadThreadSnapshotInput,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapterThreadSnapshot, CloudAdapterSessionError, R>;
  readonly runTurn: (ctx: CloudTurnContext) => Effect.Effect<void, CloudAdapterSessionError, R>;
}

type OpenCloudTurnItem =
  | {
      readonly kind: "assistant_message";
      readonly nativeItemId: string;
      readonly base: CloudBaseTurnItemFields;
      readonly messageId: MessageId;
      readonly text: string;
    }
  | {
      readonly kind: "reasoning";
      readonly nativeItemId: string;
      readonly base: CloudBaseTurnItemFields;
      readonly text: string;
    }
  | {
      readonly kind: "turn_item";
      readonly nativeItemId: string;
      readonly nodeKind: OrchestrationV2ExecutionNode["kind"];
      readonly startedAt: DateTime.Utc;
      readonly built: OrchestrationV2TurnItem;
    };

interface ActiveCloudTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  readonly itemStartedAt: Map<string, DateTime.Utc>;
  readonly openItems: Map<string, OpenCloudTurnItem>;
  nextItemOrdinal: number;
  providerTurn: OrchestrationV2ProviderTurn;
  failure: OrchestrationV2ProviderFailure | null;
  interrupted: boolean;
  settled: boolean;
  fiber: Fiber.Fiber<void, never> | null;
}

export const makeCloudSessionAdapterV2 = Effect.fn("CloudSessionAdapterV2.make")(function* <R>(
  options: MakeCloudSessionAdapterOptions<R>,
): Effect.fn.Return<ProviderAdapter.ProviderAdapter["Service"], never, R> {
  const services = yield* Effect.context<R>();
  const allocatorOption = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  const derive = Option.isSome(allocatorOption) ? allocatorOption.value.derive : IdAllocator.derive;

  const emitAdapter = (
    events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
    event: ProviderAdapter.ProviderAdapterEvent,
  ) => Queue.offer(events, event).pipe(Effect.asVoid);

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: options.driver,
    getCapabilities: Effect.fn("CloudSessionAdapterV2.getCapabilities")(function (_options) {
      return Effect.succeed(options.capabilities);
    }),
    planSelectionTransition: Effect.fn("CloudSessionAdapterV2.planSelectionTransition")(
      function (input) {
        return Effect.succeed(
          options.planSelectionTransition
            ? options.planSelectionTransition(input)
            : turnScopedSelectionTransition(),
        );
      },
    ),
    openSession: Effect.fn("CloudSessionAdapterV2.openSession")(function* (input) {
      const scope = yield* Effect.scope;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
      const sessionStartedAt = yield* DateTime.now;
      const sessionCwd = input.resumeFromSession?.cwd ?? input.runtimePolicy.cwd ?? ".";

      let providerSession: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: options.driver,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd: sessionCwd,
        model: input.modelSelection.model,
        capabilities: options.capabilities,
        extensionStatuses: [],
        createdAt: input.resumeFromSession?.createdAt ?? sessionStartedAt,
        updatedAt: sessionStartedAt,
        lastError: null,
      };
      let providerThreadState: OrchestrationV2ProviderThread | null = null;
      let activeTurn: ActiveCloudTurn | null = null;

      const emit = (event: ProviderAdapter.ProviderAdapterEvent) => emitAdapter(events, event);

      // Internal per-transition session emitter inside parent traced adapter operations.
      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
        model?: string | null,
      ) {
        const now = yield* DateTime.now;
        providerSession = {
          ...providerSession,
          status,
          lastError,
          ...(model === undefined ? {} : { model }),
          updatedAt: now,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: options.driver,
          providerSession,
        });
      });

      const scopedItemKey = (turn: ActiveCloudTurn, nativeItemId: string): string =>
        `${turn.providerTurn.id}:${nativeItemId}`;

      const resolveOrdinal = (turn: ActiveCloudTurn, scopedNativeId: string): number => {
        const existing = turn.itemOrdinals.get(scopedNativeId);
        if (existing !== undefined) return existing;
        const ordinal = turn.nextItemOrdinal;
        turn.nextItemOrdinal += 1;
        turn.itemOrdinals.set(scopedNativeId, ordinal);
        return ordinal;
      };

      const resolveItemStartedAt = (
        turn: ActiveCloudTurn,
        scopedNativeId: string,
        fallback: DateTime.Utc,
      ): DateTime.Utc => {
        const existing = turn.itemStartedAt.get(scopedNativeId);
        if (existing !== undefined) return existing;
        turn.itemStartedAt.set(scopedNativeId, fallback);
        return fallback;
      };

      const makeItemBase = (
        turn: ActiveCloudTurn,
        nativeItemId: string,
        now: DateTime.Utc,
      ): CloudBaseTurnItemFields => {
        const scopedNativeId = scopedItemKey(turn, nativeItemId);
        const ordinal = resolveOrdinal(turn, scopedNativeId);
        const startedAt = resolveItemStartedAt(turn, scopedNativeId, now);
        return {
          id: derive.turnItemFromProviderItem({
            driver: options.driver,
            nativeItemId: scopedNativeId,
          }),
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
          nodeId: derive.nodeFromProviderItem({
            driver: options.driver,
            nativeItemId: scopedNativeId,
          }),
          providerThreadId: turn.turnInput.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: {
            driver: options.driver,
            nativeId: nativeItemId,
            strength: "strong",
          },
          parentItemId: null,
          ordinal,
          startedAt,
          updatedAt: now,
        };
      };

      // Per-item node emitter invoked on every streaming chunk inside parent traced turn spans.
      const emitItemNode = Effect.fnUntraced(function* (
        turn: ActiveCloudTurn,
        nativeItemId: string,
        nodeKind: OrchestrationV2ExecutionNode["kind"],
        status: OrchestrationV2ExecutionNode["status"],
        startedAt: DateTime.Utc,
        completedAt: DateTime.Utc | null,
      ) {
        const scopedNativeId = scopedItemKey(turn, nativeItemId);
        yield* emit({
          type: "node.updated",
          driver: options.driver,
          node: {
            id: derive.nodeFromProviderItem({
              driver: options.driver,
              nativeItemId: scopedNativeId,
            }),
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId: turn.turnInput.rootNodeId,
            rootNodeId: turn.turnInput.rootNodeId,
            kind: nodeKind,
            status,
            countsForRun: true,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: {
              driver: options.driver,
              nativeId: nativeItemId,
              strength: "strong",
            },
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          },
        });
      });

      const finalizeTurn = Effect.fn("CloudSessionAdapterV2.finalizeTurn")(function* (
        turn: ActiveCloudTurn,
        uncaughtFailure: OrchestrationV2ProviderFailure | null,
      ) {
        if (turn.settled) return;
        turn.settled = true;
        if (activeTurn === turn) {
          activeTurn = null;
        }
        const failure = turn.failure ?? uncaughtFailure;
        const completedAt = yield* DateTime.now;
        const status = turn.interrupted
          ? ("interrupted" as const)
          : failure !== null
            ? ("failed" as const)
            : ("completed" as const);
        for (const entry of turn.openItems.values()) {
          if (entry.kind === "assistant_message") {
            yield* emitItemNode(
              turn,
              entry.nativeItemId,
              "assistant_message",
              status,
              entry.base.startedAt,
              completedAt,
            );
            yield* emit({
              type: "turn_item.updated",
              driver: options.driver,
              turnItem: {
                ...entry.base,
                status,
                title: null,
                completedAt,
                updatedAt: completedAt,
                type: "assistant_message",
                messageId: entry.messageId,
                text: entry.text,
                streaming: false,
              },
            });
            yield* emit({
              type: "message.updated",
              driver: options.driver,
              message: {
                id: entry.messageId,
                threadId: turn.turnInput.threadId,
                runId: turn.turnInput.runId,
                nodeId: entry.base.nodeId,
                role: "assistant",
                text: entry.text,
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: entry.base.startedAt,
                updatedAt: completedAt,
              },
            });
          } else if (entry.kind === "reasoning") {
            yield* emitItemNode(
              turn,
              entry.nativeItemId,
              "reasoning",
              status,
              entry.base.startedAt,
              completedAt,
            );
            yield* emit({
              type: "turn_item.updated",
              driver: options.driver,
              turnItem: {
                ...entry.base,
                status,
                title: null,
                completedAt,
                updatedAt: completedAt,
                type: "reasoning",
                text: entry.text,
                streaming: false,
              },
            });
          } else {
            yield* emitItemNode(
              turn,
              entry.nativeItemId,
              entry.nodeKind,
              status,
              entry.startedAt,
              completedAt,
            );
            yield* emit({
              type: "turn_item.updated",
              driver: options.driver,
              turnItem: {
                ...entry.built,
                status,
                completedAt,
                updatedAt: completedAt,
              },
            });
          }
        }
        turn.openItems.clear();
        turn.providerTurn = {
          ...turn.providerTurn,
          ...(providerThreadState?.nativeThreadRef
            ? { nativeThreadRef: providerThreadState.nativeThreadRef }
            : {}),
          status,
          completedAt,
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: options.driver,
          threadId: turn.turnInput.threadId,
          providerTurn: turn.providerTurn,
        });
        if (providerThreadState !== null) {
          const recordedSelection = providerThreadState.nativeMetadata?.modelSelection;
          const shouldSyncSelection =
            status === "completed" &&
            (recordedSelection === undefined ||
              !modelSelectionsEqual(recordedSelection, turn.turnInput.modelSelection));
          providerThreadState = {
            ...providerThreadState,
            ...(shouldSyncSelection
              ? {
                  nativeMetadata: {
                    ...providerThreadState.nativeMetadata,
                    modelSelection: turn.turnInput.modelSelection,
                  },
                }
              : {}),
            status: "idle",
            updatedAt: completedAt,
          };
          yield* emit({
            type: "provider_thread.updated",
            driver: options.driver,
            providerThread: providerThreadState,
          });
        }
        yield* updateSession(failure !== null ? "error" : "ready", failure?.message ?? null);
        if (failure !== null) {
          const failureItemOrdinal = turn.nextItemOrdinal;
          turn.nextItemOrdinal += 1;
          yield* emit({
            type: "turn.terminal",
            driver: options.driver,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            failureItemOrdinal,
            status: "failed",
            failure,
            threadDisposition: "reusable",
          });
          return;
        }
        yield* emit({
          type: "turn.terminal",
          driver: options.driver,
          providerThreadId: turn.turnInput.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          runOrdinal: turn.turnInput.runOrdinal,
          status: turn.interrupted ? "interrupted" : "completed",
          failure: null,
          threadDisposition: "reusable",
        });
      });

      yield* Scope.addFinalizer(
        scope,
        Effect.gen(function* () {
          if (activeTurn !== null && !activeTurn.settled) {
            activeTurn.interrupted = true;
            if (options.onInterrupt) {
              yield* options
                .onInterrupt(
                  activeTurn.turnInput,
                  providerThreadState ?? activeTurn.turnInput.providerThread,
                )
                .pipe(Effect.provide(services), Effect.ignore);
            }
            if (activeTurn.fiber !== null) {
              yield* Fiber.interrupt(activeTurn.fiber).pipe(Effect.ignore);
            }
            yield* finalizeTurn(activeTurn, null).pipe(Effect.ignore);
          }
          yield* Queue.shutdown(events).pipe(Effect.ignore);
        }),
      );

      const makeThreadRecord = (threadInput: {
        readonly threadId: ThreadId;
        readonly modelSelection: ProviderAdapter.ProviderAdapterEnsureThreadInput["modelSelection"];
        readonly providerSessionId?: ProviderSessionId;
        readonly existingProviderThread?: OrchestrationV2ProviderThread;
        readonly forceNewNativeThread?: boolean;
        readonly now: DateTime.Utc;
      }): OrchestrationV2ProviderThread => {
        const existing = threadInput.existingProviderThread;
        const nativeThreadRef = threadInput.forceNewNativeThread
          ? null
          : (existing?.nativeThreadRef ??
            (input.initialNativeThreadId
              ? {
                  driver: options.driver,
                  nativeId: input.initialNativeThreadId,
                  strength: "strong" as const,
                }
              : null));
        return {
          id:
            existing?.id ??
            derive.providerThread({
              driver: options.driver,
              nativeThreadId: nativeThreadRef?.nativeId ?? threadInput.threadId,
              providerInstanceId: options.instanceId,
            }),
          driver: options.driver,
          providerInstanceId: options.instanceId,
          providerSessionId: threadInput.providerSessionId ?? input.providerSessionId,
          appThreadId: threadInput.threadId,
          ownerNodeId: existing?.ownerNodeId ?? null,
          nativeThreadRef,
          nativeConversationHeadRef: existing?.nativeConversationHeadRef ?? null,
          status: "idle",
          firstRunOrdinal: existing?.firstRunOrdinal ?? null,
          lastRunOrdinal: existing?.lastRunOrdinal ?? null,
          handoffIds: existing?.handoffIds ?? [],
          forkedFrom: existing?.forkedFrom ?? null,
          pendingBackgroundTasks: existing?.pendingBackgroundTasks ?? [],
          contextUsage: existing?.contextUsage ?? null,
          nativeMetadata: {
            ...existing?.nativeMetadata,
            modelSelection: threadInput.forceNewNativeThread
              ? threadInput.modelSelection
              : (existing?.nativeMetadata?.modelSelection ?? threadInput.modelSelection),
          },
          goal: existing?.goal ?? null,
          createdAt: existing?.createdAt ?? threadInput.now,
          updatedAt: threadInput.now,
        };
      };

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: options.instanceId,
        driver: options.driver,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return providerSession;
        },
        canResumeAfterRestart: true,
        idleTimeoutMs: CLOUD_SESSION_IDLE_TIMEOUT_MS,
        events: Stream.fromQueue(events),
        ensureThread: Effect.fn("CloudSessionAdapterV2.ensureThread")(function* (threadInput) {
          const now = yield* DateTime.now;
          const thread = makeThreadRecord({
            threadId: threadInput.threadId,
            modelSelection: threadInput.modelSelection,
            ...(threadInput.providerSessionId === undefined
              ? {}
              : { providerSessionId: threadInput.providerSessionId }),
            ...(threadInput.existingProviderThread === undefined
              ? {}
              : { existingProviderThread: threadInput.existingProviderThread }),
            ...(threadInput.forceNewNativeThread === undefined
              ? {}
              : { forceNewNativeThread: threadInput.forceNewNativeThread }),
            now,
          });
          providerThreadState = thread;
          return thread;
        }),
        resumeThread: Effect.fn("CloudSessionAdapterV2.resumeThread")(function* (threadInput) {
          const now = yield* DateTime.now;
          const thread: OrchestrationV2ProviderThread = {
            ...threadInput.providerThread,
            providerSessionId: input.providerSessionId,
            status: "idle",
            updatedAt: now,
          };
          providerThreadState = thread;
          return thread;
        }),
        startTurn: Effect.fn("CloudSessionAdapterV2.startTurn")(function* (turnInput) {
          if (activeTurn !== null) {
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: options.driver,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              refusedBeforePrompt: true,
              cause: new ProviderAdapter.ProviderAdapterProtocolError({
                driver: options.driver,
                detail: `${options.driver} provider thread ${turnInput.providerThread.id} already has an active turn`,
                reason: "previous_turn_active",
              }),
            });
          }
          if (
            turnInput.runtimePolicy.runtimeMode !== "full-access" ||
            (turnInput.runtimePolicy.maxRuntimeMode !== undefined &&
              turnInput.runtimePolicy.maxRuntimeMode !== "full-access")
          ) {
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: options.driver,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              refusedBeforePrompt: true,
              cause: new ProviderAdapter.ProviderAdapterProtocolError({
                driver: options.driver,
                detail: `${options.driver} requires full-access runtime mode.`,
              }),
            });
          }
          const turnStartedAt = yield* DateTime.now;
          const syntheticTurnId = `${turnInput.providerThread.id}:attempt:${turnInput.attemptId}`;
          const inheritedNativeRef =
            turnInput.providerThread.nativeThreadRef ??
            (providerThreadState?.id === turnInput.providerThread.id
              ? providerThreadState.nativeThreadRef
              : null);
          const providerTurn: OrchestrationV2ProviderTurn = {
            id: derive.providerTurn({
              driver: options.driver,
              nativeTurnId: syntheticTurnId,
            }),
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: {
              driver: options.driver,
              nativeId: syntheticTurnId,
              strength: "weak",
            },
            ...(inheritedNativeRef === null ? {} : { nativeThreadRef: inheritedNativeRef }),
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt: turnStartedAt,
            completedAt: null,
          };
          const turn: ActiveCloudTurn = {
            turnInput,
            startedAt: turnStartedAt,
            itemOrdinals: new Map(),
            itemStartedAt: new Map(),
            openItems: new Map(),
            nextItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
            providerTurn,
            failure: null,
            interrupted: false,
            settled: false,
            fiber: null,
          };
          activeTurn = turn;
          providerThreadState = {
            ...turnInput.providerThread,
            nativeThreadRef: inheritedNativeRef,
            providerSessionId: input.providerSessionId,
            status: "active",
            firstRunOrdinal: turnInput.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
            lastRunOrdinal: turnInput.runOrdinal,
            updatedAt: turnStartedAt,
          };
          yield* emit({
            type: "provider_turn.updated",
            driver: options.driver,
            threadId: turnInput.threadId,
            providerTurn,
          });
          yield* emit({
            type: "provider_thread.updated",
            driver: options.driver,
            providerThread: providerThreadState,
          });
          yield* updateSession("running", null, turnInput.modelSelection.model);

          const turnContext: CloudTurnContext = {
            turnInput,
            interactionMode: turnInput.runtimePolicy.interactionMode,
            get cloudBranch(): string | undefined {
              return (
                providerThreadState?.nativeMetadata?.cloudBranch ??
                turnInput.providerThread.nativeMetadata?.cloudBranch ??
                turnInput.appThread.branch ??
                undefined
              );
            },
            providerThread: () => providerThreadState ?? turnInput.providerThread,
            // Per-event thread binding callback inside adapter runTurn spans.
            bindNativeThreadId: Effect.fnUntraced(function* (
              nativeId: string,
              metadata?: CloudNativeThreadMetadataUpdate,
            ) {
              if (nativeId.trim().length === 0 || providerThreadState === null) return;
              const existingMetadata = providerThreadState.nativeMetadata;
              const recordedSelection = existingMetadata?.modelSelection;
              const selectionMatches =
                recordedSelection !== undefined &&
                modelSelectionsEqual(recordedSelection, turnInput.modelSelection);

              const sanitizedUrl = sanitizeCloudHttpUrl(metadata?.url);
              const sanitizedBranch = normalizeCloudBranch(metadata?.branch);
              const sanitizedPrUrl = sanitizeCloudHttpUrl(metadata?.prUrl);

              const nextCloudSessionUrl = sanitizedUrl ?? existingMetadata?.cloudSessionUrl;
              const nextCloudBranch = sanitizedBranch ?? existingMetadata?.cloudBranch;
              const nextCloudPrUrl = sanitizedPrUrl ?? existingMetadata?.cloudPrUrl;

              const metadataMatches =
                nextCloudSessionUrl === existingMetadata?.cloudSessionUrl &&
                nextCloudBranch === existingMetadata?.cloudBranch &&
                nextCloudPrUrl === existingMetadata?.cloudPrUrl;

              if (
                providerThreadState.nativeThreadRef?.nativeId === nativeId &&
                selectionMatches &&
                metadataMatches
              ) {
                return;
              }
              const now = yield* DateTime.now;
              const nativeRef = {
                driver: options.driver,
                nativeId,
                strength: "strong" as const,
              };
              providerThreadState = {
                ...providerThreadState,
                nativeThreadRef: nativeRef,
                nativeMetadata: {
                  ...existingMetadata,
                  modelSelection: turnInput.modelSelection,
                  ...(nextCloudSessionUrl !== undefined
                    ? { cloudSessionUrl: nextCloudSessionUrl }
                    : {}),
                  ...(nextCloudBranch !== undefined ? { cloudBranch: nextCloudBranch } : {}),
                  ...(nextCloudPrUrl !== undefined ? { cloudPrUrl: nextCloudPrUrl } : {}),
                },
                updatedAt: now,
              };
              turn.providerTurn = {
                ...turn.providerTurn,
                nativeThreadRef: nativeRef,
              };
              yield* emit({
                type: "provider_thread.updated",
                driver: options.driver,
                providerThread: providerThreadState,
              });
              yield* emit({
                type: "provider_turn.updated",
                driver: options.driver,
                threadId: turnInput.threadId,
                providerTurn: turn.providerTurn,
              });
            }),
            // Hot per-chunk assistant text emitter inside adapter runTurn spans.
            emitAssistantMessage: Effect.fnUntraced(function* ({ nativeItemId, text, streaming }) {
              const now = yield* DateTime.now;
              const base = makeItemBase(turn, nativeItemId, now);
              const scopedNativeId = scopedItemKey(turn, nativeItemId);
              const messageId = derive.messageFromProviderItem({
                driver: options.driver,
                nativeItemId: scopedNativeId,
              });
              const status = streaming ? ("running" as const) : ("completed" as const);
              const completedAt = streaming ? null : now;
              if (streaming) {
                turn.openItems.set(scopedNativeId, {
                  kind: "assistant_message",
                  nativeItemId,
                  base,
                  messageId,
                  text,
                });
              } else {
                turn.openItems.delete(scopedNativeId);
              }
              yield* emitItemNode(
                turn,
                nativeItemId,
                "assistant_message",
                status,
                base.startedAt,
                completedAt,
              );
              yield* emit({
                type: "turn_item.updated",
                driver: options.driver,
                turnItem: {
                  ...base,
                  status,
                  title: null,
                  completedAt,
                  type: "assistant_message",
                  messageId,
                  text,
                  streaming,
                },
              });
              yield* emit({
                type: "message.updated",
                driver: options.driver,
                message: {
                  id: messageId,
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  nodeId: base.nodeId,
                  role: "assistant",
                  text,
                  attachments: [],
                  streaming,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: base.startedAt,
                  updatedAt: now,
                },
              });
            }),
            // Hot per-chunk reasoning emitter inside adapter runTurn spans.
            emitReasoning: Effect.fnUntraced(function* ({ nativeItemId, text, streaming }) {
              const now = yield* DateTime.now;
              const base = makeItemBase(turn, nativeItemId, now);
              const scopedNativeId = scopedItemKey(turn, nativeItemId);
              const status = streaming ? ("running" as const) : ("completed" as const);
              const completedAt = streaming ? null : now;
              if (streaming) {
                turn.openItems.set(scopedNativeId, {
                  kind: "reasoning",
                  nativeItemId,
                  base,
                  text,
                });
              } else {
                turn.openItems.delete(scopedNativeId);
              }
              yield* emitItemNode(
                turn,
                nativeItemId,
                "reasoning",
                status,
                base.startedAt,
                completedAt,
              );
              yield* emit({
                type: "turn_item.updated",
                driver: options.driver,
                turnItem: {
                  ...base,
                  status,
                  title: null,
                  completedAt,
                  type: "reasoning",
                  text,
                  streaming,
                },
              });
            }),
            // Per-item turn item emitter inside adapter runTurn spans.
            emitTurnItem: Effect.fnUntraced(function* ({ nativeItemId, nodeKind, item }) {
              const now = yield* DateTime.now;
              const base = makeItemBase(turn, nativeItemId, now);
              const scopedNativeId = scopedItemKey(turn, nativeItemId);
              const built = item(base);
              if (built.status === "running" || built.status === "pending") {
                turn.openItems.set(scopedNativeId, {
                  kind: "turn_item",
                  nativeItemId,
                  nodeKind,
                  startedAt: built.startedAt ?? base.startedAt,
                  built,
                });
              } else {
                turn.openItems.delete(scopedNativeId);
              }
              yield* emitItemNode(
                turn,
                nativeItemId,
                nodeKind,
                built.status,
                built.startedAt ?? base.startedAt,
                built.completedAt,
              );
              yield* emit({
                type: "turn_item.updated",
                driver: options.driver,
                turnItem: built,
              });
            }),
            // Per-event token usage emitter inside adapter runTurn spans.
            updateTokenUsage: Effect.fnUntraced(function* (tokenUsage) {
              turn.providerTurn = {
                ...turn.providerTurn,
                tokenUsage,
              };
              yield* emit({
                type: "provider_turn.updated",
                driver: options.driver,
                threadId: turnInput.threadId,
                providerTurn: turn.providerTurn,
              });
            }),
            // Per-event context window usage emitter inside adapter runTurn spans.
            updateContextUsage: Effect.fnUntraced(function* (contextUsage) {
              if (providerThreadState === null) return;
              const now = yield* DateTime.now;
              providerThreadState = {
                ...providerThreadState,
                contextUsage,
                updatedAt: now,
              };
              yield* emit({
                type: "provider_thread.updated",
                driver: options.driver,
                providerThread: providerThreadState,
              });
            }),
            failTurn: (failure: OrchestrationV2ProviderFailure) =>
              Effect.sync(() => {
                turn.failure = failure;
              }),
            isInterrupted: () => turn.interrupted,
            readMcpSession: () =>
              Option.isSome(mcpSessions)
                ? mcpSessions.value.read(turnInput.threadId)
                : Effect.undefined,
          };

          turn.fiber = yield* options.runTurn(turnContext).pipe(
            Effect.provide(services),
            Effect.onExit((exit) =>
              Exit.match(exit, {
                onSuccess: () => finalizeTurn(turn, null).pipe(Effect.ignore),
                onFailure: (cause) =>
                  turn.interrupted || Cause.hasInterruptsOnly(cause)
                    ? finalizeTurn(turn, null).pipe(Effect.ignore)
                    : finalizeTurn(turn, options.classifyError(Cause.squash(cause))).pipe(
                        Effect.ignore,
                      ),
              }),
            ),
            Effect.ignoreCause,
            Effect.forkIn(scope),
          );
        }),
        steerTurn: (steerInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: options.driver,
              providerThreadId: steerInput.providerThread.id,
            }),
          ),
        interruptTurn: Effect.fn("CloudSessionAdapterV2.interruptTurn")(function* (interruptInput) {
          if (activeTurn === null || activeTurn.providerTurn.id !== interruptInput.providerTurnId) {
            return yield* new ProviderAdapter.ProviderAdapterInterruptError({
              driver: options.driver,
              providerThreadId: interruptInput.providerThread.id,
              providerTurnId: interruptInput.providerTurnId,
              cause: new ProviderAdapter.ProviderAdapterProtocolError({
                driver: options.driver,
                detail: `${options.driver} turn ${interruptInput.providerTurnId} is not active`,
              }),
            });
          }
          const turn = activeTurn;
          turn.interrupted = true;
          if (options.onInterrupt) {
            yield* options
              .onInterrupt(turn.turnInput, providerThreadState ?? turn.turnInput.providerThread)
              .pipe(Effect.provide(services), Effect.ignore);
          }
          if (turn.fiber !== null) {
            yield* Fiber.interrupt(turn.fiber).pipe(Effect.ignore);
          }
          yield* finalizeTurn(turn, null);
        }),
        respondToRuntimeRequest: (requestInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: options.driver,
              requestId: requestInput.requestId,
              cause: new ProviderAdapter.ProviderAdapterProtocolError({
                driver: options.driver,
                detail: `${options.driver} does not support interactive runtime requests`,
              }),
            }),
          ),
        readThreadSnapshot: (snapshotInput) =>
          options.readThreadSnapshot
            ? options.readThreadSnapshot(snapshotInput).pipe(
                Effect.provide(services),
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: options.driver,
                      providerThreadId: snapshotInput.providerThread.id,
                      cause,
                    }),
                ),
              )
            : Effect.fail(
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: options.driver,
                  providerThreadId: snapshotInput.providerThread.id,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: options.driver,
                    detail: `${options.driver} does not support thread snapshots`,
                  }),
                }),
              ),
        rollbackThread: (rollbackInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: options.driver,
              providerThreadId: rollbackInput.providerThread.id,
              checkpointId: rollbackInput.target.checkpointId,
              cause: new ProviderAdapter.ProviderAdapterProtocolError({
                driver: options.driver,
                detail: `${options.driver} does not support thread rollback`,
              }),
            }),
          ),
        forkThread: (forkInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: options.driver,
              providerThreadId: forkInput.sourceProviderThread.id,
              cause: new ProviderAdapter.ProviderAdapterProtocolError({
                driver: options.driver,
                detail: `${options.driver} does not support thread forking`,
              }),
            }),
          ),
      };

      return runtime;
    }),
  });
});
