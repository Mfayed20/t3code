import { ProviderDriverKind, type OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isCloudCliError } from "@t3tools/provider-core/server/cloud/cli";
import {
  makeCloudCapabilities,
  makeCloudSessionAdapterV2,
} from "@t3tools/provider-core/server/cloud/session";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  buildAntigravityCloudArgs,
  buildAntigravityCloudSessionUrl,
  classifyAntigravityCloudFailure,
  parseAntigravityCloudOutput,
  sanitizeAntigravityCloudEnv,
  toAntigravityCloudContextUsage,
  toAntigravityCloudTokenUsage,
  type AntigravityCloudUsageSummary,
} from "./AntigravityCloudProtocol.ts";
import { runCloudPtyCommand } from "./CloudCli.ts";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const ANTIGRAVITY_CLOUD_TURN_TIMEOUT_MS = 180_000;

const ANTIGRAVITY_CLOUD_CAPABILITIES = makeCloudCapabilities();

export type AntigravityCloudAdapterEnv = PtyAdapter.PtyAdapter | IdAllocator.IdAllocatorV2;

export const makeAntigravityCloudAdapterV2 = Effect.fn("AntigravityCloudAdapterV2.make")(
  function* (input: {
    readonly instanceId: ProviderAdapter.ProviderAdapter["Service"]["instanceId"];
    readonly binaryPath: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly explicitEnvVarNames?: ReadonlySet<string>;
  }): Effect.fn.Return<
    ProviderAdapter.ProviderAdapter["Service"],
    never,
    AntigravityCloudAdapterEnv
  > {
    const command = input.binaryPath || "agy";
    const agyEnv = sanitizeAntigravityCloudEnv(input.environment, input.explicitEnvVarNames);

    return yield* makeCloudSessionAdapterV2({
      instanceId: input.instanceId,
      driver: ANTIGRAVITY_DRIVER,
      capabilities: ANTIGRAVITY_CLOUD_CAPABILITIES,
      classifyError: (error) => {
        if (isCloudCliError(error)) {
          return classifyAntigravityCloudFailure(error.message);
        }
        return classifyAntigravityCloudFailure(
          error instanceof Error ? error.message : String(error),
        );
      },
      runTurn: Effect.fn("AntigravityCloudAdapterV2.runTurn")(function* (ctx) {
        const cwd = ctx.turnInput.runtimePolicy.cwd ?? ".";
        const existingConversationId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;
        const cloudBranch = ctx.cloudBranch;
        const prompt =
          existingConversationId === null &&
          cloudBranch &&
          !ctx.turnInput.message.text.includes(cloudBranch)
            ? `[Target git branch: ${cloudBranch}]\n\n${ctx.turnInput.message.text}`
            : ctx.turnInput.message.text;
        const thinkingLevel =
          getModelSelectionStringOptionValue(ctx.turnInput.modelSelection, "thinking_level") ??
          getModelSelectionStringOptionValue(ctx.turnInput.modelSelection, "thinkingLevel");
        const args = buildAntigravityCloudArgs({
          cloudProject: ctx.turnInput.runtimePolicy.cloudExecution?.environmentId ?? "",
          conversationId: existingConversationId,
          model: ctx.turnInput.modelSelection.model,
          thinkingLevel,
        });

        let promptSent = false;
        let exitSent = false;
        let capturedConversationId: string | undefined;
        let capturedSessionUrl: string | undefined;
        let capturedBranch: string | undefined;
        let capturedPrUrl: string | undefined;

        type AntigravityPtyOutcome =
          | {
              readonly kind: "ok";
              readonly conversationId?: string;
              readonly sessionUrl?: string;
              readonly branch?: string;
              readonly prUrl?: string;
              readonly usage?: AntigravityCloudUsageSummary;
              readonly replyText?: string;
            }
          | {
              readonly kind: "failure";
              readonly failure: OrchestrationV2ProviderFailure;
            };

        const result = yield* runCloudPtyCommand<AntigravityPtyOutcome>({
          command,
          args,
          cwd,
          env: agyEnv,
          timeoutMs: ANTIGRAVITY_CLOUD_TURN_TIMEOUT_MS,
          operation: "antigravity-cloud-remote-agent",
          onData: (_chunk, ptyCtx) => {
            const parsed = parseAntigravityCloudOutput(ptyCtx.rawOutput(), {
              echoedPrompt: prompt,
              allowErrorClassification: !promptSent,
            });
            if (parsed.conversationId) {
              capturedConversationId = parsed.conversationId;
            }
            if (parsed.sessionUrl) {
              capturedSessionUrl = parsed.sessionUrl;
            }
            if (parsed.branch) {
              capturedBranch = parsed.branch;
            }
            if (parsed.prUrl) {
              capturedPrUrl = parsed.prUrl;
            }
            if (!promptSent && parsed.error) {
              ptyCtx.succeed({
                kind: "failure",
                failure: makeProviderFailure({
                  class: parsed.error.failureClass,
                  message: parsed.error.message,
                  retryable: parsed.error.retryable,
                }),
              });
              return;
            }
            if (!promptSent && parsed.promptReady) {
              promptSent = true;
              ptyCtx.write(
                prompt.includes("\n") ? `\u001B[200~${prompt}\u001B[201~\r` : `${prompt}\r`,
              );
              return;
            }
            if (
              promptSent &&
              !exitSent &&
              parsed.trailingPrompt &&
              (parsed.replyText !== undefined ||
                parsed.conversationId !== undefined ||
                parsed.sessionUrl !== undefined)
            ) {
              exitSent = true;
              ptyCtx.write("\u0004");
            }
          },
          onExit: (event, ptyCtx) => {
            const parsed = parseAntigravityCloudOutput(ptyCtx.rawOutput(), {
              echoedPrompt: prompt,
              allowErrorClassification: event.exitCode !== 0,
            });
            const conversationId = parsed.conversationId ?? capturedConversationId;
            const sessionUrl = parsed.sessionUrl ?? capturedSessionUrl;
            const branch = parsed.branch ?? capturedBranch;
            const prUrl = parsed.prUrl ?? capturedPrUrl;
            if (event.exitCode !== 0) {
              const failure = parsed.error
                ? makeProviderFailure({
                    class: parsed.error.failureClass,
                    message: parsed.error.message,
                    retryable: parsed.error.retryable,
                  })
                : classifyAntigravityCloudFailure(
                    parsed.stripped.trim() ||
                      `Antigravity Remote Agents exited with code ${event.exitCode}.`,
                  );
              ptyCtx.succeed({ kind: "failure", failure });
              return;
            }
            ptyCtx.succeed({
              kind: "ok",
              ...(conversationId ? { conversationId } : {}),
              ...(sessionUrl ? { sessionUrl } : {}),
              ...(branch ? { branch } : {}),
              ...(prUrl ? { prUrl } : {}),
              ...(parsed.usage ? { usage: parsed.usage } : {}),
              ...(parsed.replyText ? { replyText: parsed.replyText } : {}),
            });
          },
        }).pipe(
          Effect.onExit(() => {
            if (!capturedConversationId) return Effect.void;
            const url =
              capturedSessionUrl ?? buildAntigravityCloudSessionUrl(capturedConversationId);
            const branch = capturedBranch ?? cloudBranch;
            return ctx
              .bindNativeThreadId(capturedConversationId, {
                ...(url ? { url } : {}),
                ...(branch ? { branch } : {}),
                ...(capturedPrUrl ? { prUrl: capturedPrUrl } : {}),
              })
              .pipe(Effect.ignore);
          }),
        );

        if (ctx.isInterrupted()) return;
        if (result.kind === "failure") {
          yield* ctx.failTurn(result.failure);
          return;
        }
        const resolvedId = result.conversationId ?? existingConversationId;
        if (resolvedId) {
          const url =
            result.sessionUrl ??
            ctx.providerThread().nativeMetadata?.cloudSessionUrl ??
            buildAntigravityCloudSessionUrl(resolvedId);
          const branch = result.branch ?? cloudBranch;
          const prUrl = result.prUrl ?? ctx.providerThread().nativeMetadata?.cloudPrUrl;
          yield* ctx.bindNativeThreadId(resolvedId, {
            ...(url ? { url } : {}),
            ...(branch ? { branch } : {}),
            ...(prUrl ? { prUrl } : {}),
          });
        }

        if (result.usage) {
          const updatedAtIso = DateTime.formatIso(yield* DateTime.now);
          const tokenUsage = toAntigravityCloudTokenUsage(result.usage, updatedAtIso);
          if (tokenUsage !== undefined) {
            yield* ctx.updateTokenUsage(tokenUsage);
          }
          const contextUsage = toAntigravityCloudContextUsage(result.usage);
          if (contextUsage !== undefined) {
            yield* ctx.updateContextUsage(contextUsage);
          }
        }

        const text =
          result.replyText ??
          (result.sessionUrl
            ? `Antigravity Remote Agent session${resolvedId ? ` \`${resolvedId}\`` : ""} started: ${result.sessionUrl}`
            : resolvedId
              ? `Antigravity Remote Agent session \`${resolvedId}\` completed.`
              : "");
        if (text.length === 0) {
          yield* ctx.failTurn(
            makeProviderFailure({
              class: "provider_error",
              message:
                "Antigravity Remote Agents exited without producing a conversation ID or response.",
              retryable: false,
            }),
          );
          return;
        }
        yield* ctx.emitAssistantMessage({
          nativeItemId: `${resolvedId ?? ctx.turnInput.providerThread.id}:turn:${ctx.turnInput.attemptId}`,
          text,
          streaming: false,
        });
      }),
    });
  },
);
