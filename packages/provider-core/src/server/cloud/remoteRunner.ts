import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadTokenUsageSnapshot,
} from "@t3tools/contracts";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeProviderFailure } from "../failure.ts";
import {
  isCloudCliError,
  MAX_CLOUD_COMMAND_OUTPUT_BYTES,
  runCloudCommand,
  streamCloudCommandLines,
} from "./cli.ts";
import {
  makeCloudCapabilities,
  makeCloudSessionAdapterV2,
  type CloudBaseTurnItemFields,
  type CloudNativeThreadMetadataUpdate,
  type CloudTurnContext,
} from "./session.ts";

const DEFAULT_SSH_TURN_TIMEOUT_MS = 180_000;
const DEFAULT_SSH_CANCEL_TIMEOUT_MS = 5_000;
const MCP_TUNNEL_PORT_MIN = 39_000;
const MCP_TUNNEL_PORT_MAX = 59_999;
const SSH_HOST_PART_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SAFE_REMOTE_PID_FILE_PATTERN = /^\/tmp\/t3-cloud-ssh-[A-Za-z0-9._-]{1,120}\.pid$/u;
const SAFE_POSIX_ENV_VAR_PATTERN = /^[A-Z_][A-Z0-9_]*$/u;

export interface ParsedRemoteSshTarget {
  readonly destination: string;
  readonly host: string;
  readonly username?: string;
  readonly port?: number;
  readonly remoteCwd?: string;
}

export interface LocalLoopbackMcpTarget {
  readonly host: string;
  readonly port: number;
}

export interface RemoteSshMcpExtraArgFromEnv {
  readonly flag: string;
  readonly envVar: string;
}

export interface RemoteSshMcpTunnelSpec {
  readonly localHost: string;
  readonly localPort: number;
  readonly remotePort: number;
  readonly remoteUrl: string;
  readonly remotePreamble?: string | undefined;
  readonly remoteExtraArgsFromEnv?: ReadonlyArray<RemoteSshMcpExtraArgFromEnv> | undefined;
}

/**
 * Parses T3's local loopback MCP endpoint (`http://127.0.0.1:<port>/mcp` or `http://[::1]:<port>/mcp`)
 * into a safe OpenSSH `-R` forward target host & port. Rejects non-loopback hosts and invalid ports.
 */
export function parseLoopbackMcpEndpoint(
  rawEndpoint: string | undefined,
): LocalLoopbackMcpTarget | null {
  const trimmed = rawEndpoint?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.pathname !== "/mcp" && parsed.pathname !== "/mcp/") {
    return null;
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "127.0.0.1" || hostname === "localhost") {
    return { host: "127.0.0.1", port };
  }
  if (hostname === "[::1]" || hostname === "::1") {
    return { host: "[::1]", port };
  }
  return null;
}

function scrubRemoteSecret(text: string, secret: string | undefined): string {
  if (!secret) return text;
  return text.replaceAll(secret, "[REDACTED]");
}

/**
 * Parses an SSH target into a safe ssh(1) destination and optional port / working directory.
 * Accepts `ssh://[user@]host[:port][/path]`, `[user@]host:/path`, or `[user@]host`.
 * Rejects leading dashes (SSH option injection), embedded whitespace, control chars, or inline secrets.
 */
export function parseRemoteSshTarget(raw: string): ParsedRemoteSshTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001F\u007F]/u.test(trimmed)) {
    return null;
  }

  if (trimmed.includes("://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== "ssh:") {
      return null;
    }
    if (parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0) {
      return null;
    }
    const host = parsed.hostname.trim();
    if (!SSH_HOST_PART_PATTERN.test(host)) {
      return null;
    }
    const username = parsed.username ? decodeURIComponent(parsed.username).trim() : undefined;
    if (username !== undefined && !SSH_HOST_PART_PATTERN.test(username)) {
      return null;
    }
    let port: number | undefined;
    if (parsed.port.length > 0) {
      const numericPort = Number(parsed.port);
      if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65_535) {
        return null;
      }
      port = numericPort;
    }
    let remoteCwd: string | undefined;
    if (parsed.pathname && parsed.pathname !== "/") {
      try {
        const decoded = decodeURIComponent(parsed.pathname);
        if (/[\u0000-\u001F\u007F]/u.test(decoded)) {
          return null;
        }
        remoteCwd = decoded.replace(/\/+$/u, "") || "/";
      } catch {
        return null;
      }
    }
    const destination = username ? `${username}@${host}` : host;
    return {
      destination,
      host,
      ...(username ? { username } : {}),
      ...(port === undefined ? {} : { port }),
      ...(remoteCwd ? { remoteCwd } : {}),
    };
  }

  const atIndex = trimmed.indexOf("@");
  const colonIndex = trimmed.indexOf(":");
  if (atIndex !== -1 && colonIndex !== -1 && colonIndex < atIndex) {
    return null;
  }
  const endpointPart = colonIndex === -1 ? trimmed : trimmed.slice(0, colonIndex);
  const pathPart = colonIndex === -1 ? undefined : trimmed.slice(colonIndex + 1);
  if (pathPart !== undefined && pathPart.length === 0) {
    return null;
  }

  const atParts = endpointPart.split("@");
  if (atParts.length > 2) {
    return null;
  }
  const username = atParts.length === 2 ? atParts[0]! : undefined;
  const host = atParts.length === 2 ? atParts[1]! : atParts[0]!;
  if (!SSH_HOST_PART_PATTERN.test(host)) {
    return null;
  }
  if (username !== undefined && !SSH_HOST_PART_PATTERN.test(username)) {
    return null;
  }
  const destination = username ? `${username}@${host}` : host;
  return {
    destination,
    host,
    ...(username ? { username } : {}),
    ...(pathPart ? { remoteCwd: pathPart } : {}),
  };
}

export function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function makeRemotePidFilePath(attemptId: string): string {
  const sanitized = attemptId.replaceAll(/[^A-Za-z0-9._-]/gu, "_").slice(0, 80) || "turn";
  return `/tmp/t3-cloud-ssh-${sanitized}.pid`;
}

function assertSafeRemotePidFile(remotePidFile: string): string {
  if (!SAFE_REMOTE_PID_FILE_PATTERN.test(remotePidFile)) {
    return makeRemotePidFilePath(remotePidFile);
  }
  return remotePidFile;
}

function buildCoreRemoteCommand(input: {
  readonly remoteBinary: string;
  readonly remoteArgs: ReadonlyArray<string>;
  readonly remoteCwd?: string | undefined;
  readonly extraArgsFromEnv?: ReadonlyArray<RemoteSshMcpExtraArgFromEnv> | undefined;
}): string {
  const validExtraArgs = (input.extraArgsFromEnv ?? []).filter((entry) =>
    SAFE_POSIX_ENV_VAR_PATTERN.test(entry.envVar),
  );
  if (validExtraArgs.length === 0) {
    const escapedCmd = [input.remoteBinary, ...input.remoteArgs].map(quotePosixShellArg).join(" ");
    return input.remoteCwd
      ? `cd ${quotePosixShellArg(input.remoteCwd)} && ${escapedCmd}`
      : escapedCmd;
  }
  const quotedArgs = input.remoteArgs.map(quotePosixShellArg).join(" ");
  const steps: Array<string> = [];
  if (input.remoteCwd) {
    steps.push(`cd ${quotePosixShellArg(input.remoteCwd)} || exit $?`);
  }
  steps.push(quotedArgs.length > 0 ? `set -- ${quotedArgs}` : "set --");
  // Prepend extra args in reverse so declared order is preserved before remoteArgs.
  for (let i = validExtraArgs.length - 1; i >= 0; i -= 1) {
    const entry = validExtraArgs[i]!;
    steps.push(
      `if [ -n "$${entry.envVar}" ]; then set -- ${quotePosixShellArg(entry.flag)} "$${entry.envVar}" "$@"; fi`,
    );
  }
  steps.push(`exec ${quotePosixShellArg(input.remoteBinary)} "$@"`);
  return steps.join("; ");
}

export function buildRemoteSshCommandArgs(input: {
  readonly target: ParsedRemoteSshTarget;
  readonly remoteBinary: string;
  readonly remoteArgs: ReadonlyArray<string>;
  readonly connectTimeoutSeconds?: number;
  readonly remotePidFile?: string;
  readonly mcpTunnel?: RemoteSshMcpTunnelSpec | undefined;
}): ReadonlyArray<string> {
  const coreRemoteCommand = buildCoreRemoteCommand({
    remoteBinary: input.remoteBinary,
    remoteArgs: input.remoteArgs,
    remoteCwd: input.target.remoteCwd,
    extraArgsFromEnv: input.mcpTunnel?.remoteExtraArgsFromEnv,
  });
  const mcpSetupSteps = input.mcpTunnel
    ? [
        "IFS= read -r T3_MCP_BEARER_TOKEN",
        "export T3_MCP_BEARER_TOKEN",
        `export T3_MCP_URL=${quotePosixShellArg(input.mcpTunnel.remoteUrl)}`,
        ...(input.mcpTunnel.remotePreamble?.trim() ? [input.mcpTunnel.remotePreamble.trim()] : []),
      ]
    : [];
  const fullRemoteCommand =
    input.remotePidFile !== undefined
      ? (() => {
          const pidFile = assertSafeRemotePidFile(input.remotePidFile);
          const script = [
            ...mcpSetupSteps,
            `T3_PF=${pidFile}`,
            `rm -f "$T3_PF"`,
            `exec 3<&0`,
            `(${coreRemoteCommand}) <&3 3<&- &`,
            `T3_PID=$!`,
            `printf '%s\\n' "$T3_PID" > "$T3_PF"`,
            `trap 'kill -TERM -- -"$T3_PID" 2>/dev/null || true; pkill -TERM -P "$T3_PID" 2>/dev/null || true; kill -TERM "$T3_PID" 2>/dev/null || true; rm -f "$T3_PF"; exit 143' INT TERM HUP`,
            `wait "$T3_PID"`,
            `T3_EC=$?`,
            `rm -f "$T3_PF"`,
            `exit "$T3_EC"`,
          ].join("; ");
          return `sh -c ${quotePosixShellArg(script)}`;
        })()
      : mcpSetupSteps.length > 0
        ? `sh -c ${quotePosixShellArg([...mcpSetupSteps, `(${coreRemoteCommand})`].join("; "))}`
        : coreRemoteCommand;
  const tunnelArgs = input.mcpTunnel
    ? [
        "-R",
        `127.0.0.1:${input.mcpTunnel.remotePort}:${input.mcpTunnel.localHost}:${input.mcpTunnel.localPort}`,
        "-o",
        "ExitOnForwardFailure=no",
      ]
    : [];
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${input.connectTimeoutSeconds ?? 15}`,
    ...tunnelArgs,
    ...(input.target.port === undefined ? [] : ["-p", String(input.target.port)]),
    "--",
    input.target.destination,
    fullRemoteCommand,
  ];
}

export function buildRemoteSshCancelCommandArgs(input: {
  readonly target: ParsedRemoteSshTarget;
  readonly remotePidFile: string;
  readonly connectTimeoutSeconds?: number;
}): ReadonlyArray<string> {
  const pidFile = assertSafeRemotePidFile(input.remotePidFile);
  const script = [
    `T3_PF=${pidFile}`,
    `if [ -f "$T3_PF" ]; then`,
    `T3_PID=$(cat "$T3_PF" 2>/dev/null);`,
    `rm -f "$T3_PF";`,
    `case "$T3_PID" in ''|*[!0-9]*) ;; *)`,
    `kill -TERM -- -"$T3_PID" 2>/dev/null || true;`,
    `pkill -TERM -P "$T3_PID" 2>/dev/null || true;`,
    `kill -TERM "$T3_PID" 2>/dev/null || true;`,
    `sleep 0.2;`,
    `kill -KILL -- -"$T3_PID" 2>/dev/null || true;`,
    `pkill -KILL -P "$T3_PID" 2>/dev/null || true;`,
    `kill -KILL "$T3_PID" 2>/dev/null || true;`,
    `;; esac;`,
    `fi`,
  ].join(" ");
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${input.connectTimeoutSeconds ?? 5}`,
    ...(input.target.port === undefined ? [] : ["-p", String(input.target.port)]),
    "--",
    input.target.destination,
    `sh -c ${quotePosixShellArg(script)}`,
  ];
}

export interface RemoteSshTurnInvocation {
  readonly remoteBinary?: string;
  readonly remoteArgs: ReadonlyArray<string>;
  readonly stdinText?: string;
}

export interface RemoteSshLineParseResult {
  readonly nativeSessionId?: string | undefined;
  readonly nativeMetadata?: CloudNativeThreadMetadataUpdate | undefined;
  readonly assistantDelta?: string | undefined;
  readonly assistantText?: string | undefined;
  readonly reasoningDelta?: string | undefined;
  readonly reasoningText?: string | undefined;
  readonly turnItem?:
    | {
        readonly nativeItemId: string;
        readonly nodeKind: OrchestrationV2ExecutionNode["kind"];
        readonly item: (base: CloudBaseTurnItemFields) => OrchestrationV2TurnItem;
      }
    | undefined;
  readonly tokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
  readonly contextUsage?: ThreadTokenUsageSnapshot | undefined;
  readonly failure?: OrchestrationV2ProviderFailure | undefined;
}

export interface RemoteSshTurnOutcome {
  readonly nativeSessionId?: string;
  readonly nativeMetadata?: CloudNativeThreadMetadataUpdate;
  readonly replyText?: string;
  readonly tokenUsage?: OrchestrationV2ProviderTurnTokenUsage;
  readonly contextUsage?: ThreadTokenUsageSnapshot;
  readonly failure?: OrchestrationV2ProviderFailure;
}

export interface MakeUniversalRemoteCloudAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly remoteBinary: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly defaultTarget?: string;
  readonly timeoutMs?: number;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  /**
   * When true, opens a loopback-bound reverse SSH forward (`-R 127.0.0.1:<port>:<localMcp>`)
   * and delivers T3's MCP bearer token strictly over SSH stdin line 1 (never in argv/logs).
   */
  readonly enableMcpReverseTunnel?: boolean;
  /**
   * Optional POSIX shell preamble run on the remote host after `T3_MCP_URL` & `T3_MCP_BEARER_TOKEN`
   * are exported and before launching `remoteBinary`. Must never embed secrets.
   */
  readonly remoteMcpPreamble?: (input: { readonly remoteUrl: string }) => string;
  /**
   * Optional extra CLI flags populated from non-secret shell variables set by `remoteMcpPreamble`
   * (for example `[{ flag: "--extension", envVar: "T3_PI_EXT" }]`).
   */
  readonly remoteMcpExtraArgsFromEnv?: ReadonlyArray<RemoteSshMcpExtraArgFromEnv>;
  readonly pickRemoteTunnelPort?: () => number;
  readonly buildInvocation: (input: {
    readonly ctx: CloudTurnContext;
    readonly prompt: string;
    readonly model: string;
    readonly nativeSessionId: string | null;
    readonly target: ParsedRemoteSshTarget;
  }) => RemoteSshTurnInvocation;
  /**
   * Optional per-line incremental parser. When provided, runs over `streamCloudCommandLines`
   * and streams assistant/reasoning/tool/usage updates live as lines arrive from SSH stdout.
   */
  readonly parseLine?: (input: {
    readonly line: string;
    readonly target: ParsedRemoteSshTarget;
    readonly ctx: CloudTurnContext;
  }) => RemoteSshLineParseResult | null | undefined;
  readonly parseResult?: (input: {
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number;
    readonly target: ParsedRemoteSshTarget;
  }) => RemoteSshTurnOutcome;
}

export function classifyRemoteSshFailure(
  displayName: string,
  error: unknown,
): OrchestrationV2ProviderFailure {
  const rawMessage = isCloudCliError(error)
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error);
  const message = redactUrlCredentials(rawMessage).trim();
  const normalized = message.toLowerCase();
  if (
    normalized.includes("permission denied (publickey") ||
    normalized.includes("host key verification failed") ||
    normalized.includes("unauthorized") ||
    normalized.includes("forbidden")
  ) {
    return makeProviderFailure({
      class: "permission_error",
      message: message || `${displayName} remote SSH authentication failed.`,
      retryable: false,
    });
  }
  if (
    normalized.includes("timed out") ||
    normalized.includes("connection refused") ||
    normalized.includes("could not resolve hostname") ||
    normalized.includes("connection reset") ||
    normalized.includes("network is unreachable")
  ) {
    return makeProviderFailure({
      class: "transport_error",
      message: message || `Could not reach ${displayName} remote SSH host.`,
      retryable: true,
    });
  }
  return makeProviderFailure({
    class: "provider_error",
    message: message || `${displayName} remote cloud execution failed.`,
    retryable: false,
  });
}

function resolveRemoteSshCapabilities(
  options: MakeUniversalRemoteCloudAdapterOptions,
): OrchestrationV2ProviderCapabilities {
  const isStreaming = options.parseLine !== undefined;
  const base =
    options.capabilities ??
    makeCloudCapabilities({
      threads: {
        canCreateEmptyThread: true,
        exposesNativeThreadId: true,
      },
      turns: {
        supportsInterrupt: true,
        terminalStatusQuality: "strong",
      },
      streaming: {
        streamsAssistantText: isStreaming,
        streamsReasoning: false,
        streamsToolOutput: false,
        emitsMessageCompleted: true,
      },
    });
  if (isStreaming) {
    return base;
  }
  // Buffered SSH execution cannot emit live streaming deltas or mid-turn tool lifecycle events.
  return {
    ...base,
    streaming: {
      ...base.streaming,
      streamsAssistantText: false,
      streamsReasoning: false,
      streamsToolOutput: false,
      streamsPlanText: false,
      emitsMessageCompleted: true,
    },
    tools: {
      ...base.tools,
      emitsToolStarted: false,
      emitsToolCompleted: false,
      emitsToolOutput: false,
    },
  };
}

interface ActiveRemoteSshTurn {
  readonly target: ParsedRemoteSshTarget;
  readonly remotePidFile: string;
}

export const makeUniversalRemoteCloudAdapterV2 = Effect.fn("CloudRemoteRunner.makeAdapterV2")(
  function* (options: MakeUniversalRemoteCloudAdapterOptions) {
    const capabilities = resolveRemoteSshCapabilities(options);
    const activeTurnsRef = yield* Ref.make<ReadonlyMap<string, ActiveRemoteSshTurn>>(new Map());
    const turnTimeoutMs = options.timeoutMs ?? DEFAULT_SSH_TURN_TIMEOUT_MS;
    const randomOption = yield* Effect.serviceOption(SecureRandom.SecureRandom);
    const random = Option.isSome(randomOption)
      ? randomOption.value
      : yield* SecureRandom.SecureRandom.pipe(Effect.provide(SecureRandom.layerWebCrypto));

    return yield* makeCloudSessionAdapterV2<ChildProcessSpawner.ChildProcessSpawner>({
      instanceId: options.instanceId,
      driver: options.driver,
      capabilities,
      classifyError: (error) => classifyRemoteSshFailure(options.displayName, error),
      onInterrupt: Effect.fn("CloudRemoteRunner.onInterrupt")(
        function* (_turnInput, providerThread) {
          const active = yield* Ref.modify(activeTurnsRef, (current) => {
            const entry = current.get(providerThread.id);
            if (entry === undefined) {
              return [undefined, current] as const;
            }
            const next = new Map(current);
            next.delete(providerThread.id);
            return [entry, next] as const;
          });
          if (active === undefined) return;
          const cancelArgs = buildRemoteSshCancelCommandArgs({
            target: active.target,
            remotePidFile: active.remotePidFile,
          });
          yield* runCloudCommand({
            command: "ssh",
            args: cancelArgs,
            env: options.environment,
            timeoutMs: DEFAULT_SSH_CANCEL_TIMEOUT_MS,
            operation: `${options.driver}-remote-ssh-cancel`,
            provider: options.driver,
          }).pipe(Effect.ignore);
        },
      ),
      runTurn: Effect.fn("CloudRemoteRunner.runTurn")(function* (ctx) {
        const rawTarget =
          ctx.turnInput.runtimePolicy.cloudExecution?.environmentId?.trim() ||
          options.defaultTarget?.trim() ||
          "";
        if (!rawTarget) {
          yield* ctx.failTurn(
            makeProviderFailure({
              class: "validation_error",
              message: `Select or add a remote SSH environment (for example ssh://user@host/path) before running ${options.displayName} in Cloud.`,
              retryable: false,
            }),
          );
          return;
        }
        const target = parseRemoteSshTarget(rawTarget);
        if (!target) {
          const safeTarget = redactUrlCredentials(rawTarget);
          yield* ctx.failTurn(
            makeProviderFailure({
              class: "validation_error",
              message: `Invalid remote SSH target '${safeTarget}'. Use ssh://user@host/path or user@host:/path.`,
              retryable: false,
            }),
          );
          return;
        }

        const nativeSessionId = ctx.providerThread().nativeThreadRef?.nativeId ?? null;
        const invocation = options.buildInvocation({
          ctx,
          prompt: ctx.turnInput.message.text,
          model: ctx.turnInput.modelSelection.model,
          nativeSessionId,
          target,
        });

        let mcpTunnel: RemoteSshMcpTunnelSpec | undefined;
        let mcpBearerToken: string | undefined;
        if (options.enableMcpReverseTunnel === true) {
          const mcpSession = yield* ctx.readMcpSession();
          const localTarget = parseLoopbackMcpEndpoint(mcpSession?.endpoint);
          const candidateToken = mcpSession?.authorizationHeader.replace(/^Bearer\s+/i, "").trim();
          if (localTarget !== null && candidateToken && !/[\r\n\u0000]/u.test(candidateToken)) {
            const pickedPort = options.pickRemoteTunnelPort
              ? options.pickRemoteTunnelPort()
              : yield* random.intBetween(MCP_TUNNEL_PORT_MIN, MCP_TUNNEL_PORT_MAX);
            const remotePort =
              Number.isInteger(pickedPort) &&
              pickedPort >= MCP_TUNNEL_PORT_MIN &&
              pickedPort <= MCP_TUNNEL_PORT_MAX
                ? pickedPort
                : yield* random.intBetween(MCP_TUNNEL_PORT_MIN, MCP_TUNNEL_PORT_MAX);
            const remoteUrl = `http://127.0.0.1:${remotePort}/mcp`;
            mcpBearerToken = candidateToken;
            mcpTunnel = {
              localHost: localTarget.host,
              localPort: localTarget.port,
              remotePort,
              remoteUrl,
              ...(options.remoteMcpPreamble
                ? { remotePreamble: options.remoteMcpPreamble({ remoteUrl }) }
                : {}),
              ...(options.remoteMcpExtraArgsFromEnv
                ? { remoteExtraArgsFromEnv: options.remoteMcpExtraArgsFromEnv }
                : {}),
            };
          }
        }
        const scrub = (text: string) => scrubRemoteSecret(text, mcpBearerToken);
        const scrubFailure = (
          failure: OrchestrationV2ProviderFailure,
        ): OrchestrationV2ProviderFailure =>
          mcpBearerToken ? { ...failure, message: scrub(failure.message) } : failure;

        const effectiveStdinText =
          mcpBearerToken !== undefined
            ? `${mcpBearerToken}\n${invocation.stdinText ?? ""}`
            : invocation.stdinText;

        const remotePidFile = makeRemotePidFilePath(ctx.turnInput.attemptId);
        const sshArgs = buildRemoteSshCommandArgs({
          target,
          remoteBinary: invocation.remoteBinary ?? options.remoteBinary,
          remoteArgs: invocation.remoteArgs,
          remotePidFile,
          ...(mcpTunnel === undefined ? {} : { mcpTunnel }),
        });

        const threadKey = ctx.turnInput.providerThread.id;
        yield* Ref.update(activeTurnsRef, (current) => {
          const next = new Map(current);
          next.set(threadKey, { target, remotePidFile });
          return next;
        });

        const clearActiveTurn = Ref.update(activeTurnsRef, (current) => {
          if (!current.has(threadKey)) return current;
          const next = new Map(current);
          next.delete(threadKey);
          return next;
        });

        const turnBaseId = nativeSessionId ?? ctx.turnInput.providerThread.id;
        const assistantItemId = `${turnBaseId}:turn:${ctx.turnInput.attemptId}`;
        const reasoningItemId = `${turnBaseId}:reasoning:${ctx.turnInput.attemptId}`;

        yield* Effect.gen(function* () {
          if (options.parseLine !== undefined) {
            const parseLine = options.parseLine;
            const collectedLines: Array<string> = [];
            let collectedBytes = 0;
            let streamedAssistantText = "";
            let streamedReasoningText = "";
            let emittedReasoning = false;
            let streamedFailure: OrchestrationV2ProviderFailure | undefined;

            const streamResult = yield* streamCloudCommandLines({
              command: "ssh",
              args: sshArgs,
              env: options.environment,
              ...(effectiveStdinText === undefined ? {} : { stdinText: effectiveStdinText }),
              timeoutMs: turnTimeoutMs,
              operation: `${options.driver}-remote-ssh`,
              provider: options.driver,
              // Per-line callback inside CloudCli.streamCloudCommandLines.
              onLine: Effect.fnUntraced(function* (rawLine: string) {
                const line = scrub(rawLine);
                const lineBytes = line.length + 1;
                if (collectedBytes + lineBytes <= MAX_CLOUD_COMMAND_OUTPUT_BYTES) {
                  collectedLines.push(line);
                  collectedBytes += lineBytes;
                }
                const parsed = parseLine({ line, target, ctx });
                if (!parsed) return;
                if (parsed.nativeSessionId) {
                  yield* ctx.bindNativeThreadId(parsed.nativeSessionId, parsed.nativeMetadata);
                }
                if (parsed.reasoningDelta && parsed.reasoningDelta.length > 0) {
                  streamedReasoningText += parsed.reasoningDelta;
                  emittedReasoning = true;
                  yield* ctx.emitReasoning({
                    nativeItemId: reasoningItemId,
                    text: streamedReasoningText,
                    streaming: true,
                  });
                } else if (parsed.reasoningText !== undefined) {
                  streamedReasoningText = parsed.reasoningText;
                  emittedReasoning = true;
                  yield* ctx.emitReasoning({
                    nativeItemId: reasoningItemId,
                    text: streamedReasoningText,
                    streaming: true,
                  });
                }
                if (parsed.turnItem !== undefined) {
                  yield* ctx.emitTurnItem(parsed.turnItem);
                }
                if (parsed.assistantDelta && parsed.assistantDelta.length > 0) {
                  streamedAssistantText += parsed.assistantDelta;
                  yield* ctx.emitAssistantMessage({
                    nativeItemId: assistantItemId,
                    text: streamedAssistantText,
                    streaming: true,
                  });
                } else if (parsed.assistantText !== undefined) {
                  streamedAssistantText = parsed.assistantText;
                  yield* ctx.emitAssistantMessage({
                    nativeItemId: assistantItemId,
                    text: streamedAssistantText,
                    streaming: true,
                  });
                }
                if (parsed.tokenUsage !== undefined) {
                  yield* ctx.updateTokenUsage(parsed.tokenUsage);
                }
                if (parsed.contextUsage !== undefined) {
                  yield* ctx.updateContextUsage(parsed.contextUsage);
                }
                if (parsed.failure !== undefined) {
                  streamedFailure = scrubFailure(parsed.failure);
                }
              }),
            });

            if (ctx.isInterrupted()) return;
            if (emittedReasoning) {
              yield* ctx.emitReasoning({
                nativeItemId: reasoningItemId,
                text: streamedReasoningText,
                streaming: false,
              });
            }

            const safeStderr = scrub(streamResult.stderr);
            const finalParsed = options.parseResult?.({
              stdout: collectedLines.join("\n"),
              stderr: safeStderr,
              exitCode: streamResult.exitCode,
              target,
            });
            if (finalParsed?.nativeSessionId) {
              yield* ctx.bindNativeThreadId(
                finalParsed.nativeSessionId,
                finalParsed.nativeMetadata,
              );
            }
            if (finalParsed?.tokenUsage !== undefined) {
              yield* ctx.updateTokenUsage(finalParsed.tokenUsage);
            }
            if (finalParsed?.contextUsage !== undefined) {
              yield* ctx.updateContextUsage(finalParsed.contextUsage);
            }

            const replyText = finalParsed?.replyText?.trim() || streamedAssistantText.trim();
            const failure =
              finalParsed?.failure !== undefined
                ? scrubFailure(finalParsed.failure)
                : streamedFailure;
            if (failure !== undefined && !replyText) {
              yield* ctx.failTurn(failure);
              return;
            }
            if (streamResult.exitCode !== 0 && !replyText) {
              yield* ctx.failTurn(
                classifyRemoteSshFailure(
                  options.displayName,
                  safeStderr.trim() ||
                    `${options.displayName} remote SSH command exited with code ${streamResult.exitCode}.`,
                ),
              );
              return;
            }
            if (!replyText) {
              yield* ctx.failTurn(
                makeProviderFailure({
                  class: "provider_error",
                  message: `${options.displayName} remote session finished without producing a response.`,
                  retryable: false,
                }),
              );
              return;
            }
            yield* ctx.emitAssistantMessage({
              nativeItemId: assistantItemId,
              text: replyText,
              streaming: false,
            });
            return;
          }

          const result = yield* runCloudCommand({
            command: "ssh",
            args: sshArgs,
            env: options.environment,
            ...(effectiveStdinText === undefined ? {} : { stdinText: effectiveStdinText }),
            timeoutMs: turnTimeoutMs,
            operation: `${options.driver}-remote-ssh`,
            provider: options.driver,
          });

          if (ctx.isInterrupted()) return;
          const safeStdout = scrub(result.stdout);
          const safeStderr = scrub(result.stderr);
          const parsed = options.parseResult
            ? options.parseResult({
                stdout: safeStdout,
                stderr: safeStderr,
                exitCode: result.exitCode,
                target,
              })
            : { replyText: safeStdout.trim() };
          if (parsed.nativeSessionId) {
            yield* ctx.bindNativeThreadId(parsed.nativeSessionId, parsed.nativeMetadata);
          }
          if (parsed.tokenUsage !== undefined) {
            yield* ctx.updateTokenUsage(parsed.tokenUsage);
          }
          if (parsed.contextUsage !== undefined) {
            yield* ctx.updateContextUsage(parsed.contextUsage);
          }
          if (parsed.failure) {
            yield* ctx.failTurn(scrubFailure(parsed.failure));
            return;
          }
          if (result.exitCode !== 0 && !parsed.replyText) {
            yield* ctx.failTurn(
              classifyRemoteSshFailure(
                options.displayName,
                safeStderr.trim() ||
                  `${options.displayName} remote SSH command exited with code ${result.exitCode}.`,
              ),
            );
            return;
          }
          const replyText = parsed.replyText?.trim();
          if (!replyText) {
            yield* ctx.failTurn(
              makeProviderFailure({
                class: "provider_error",
                message: `${options.displayName} remote session finished without producing a response.`,
                retryable: false,
              }),
            );
            return;
          }
          yield* ctx.emitAssistantMessage({
            nativeItemId: assistantItemId,
            text: replyText,
            streaming: false,
          });
        }).pipe(
          Effect.catch((error) =>
            ctx.failTurn(classifyRemoteSshFailure(options.displayName, scrub(error.message))),
          ),
          Effect.ensuring(clearActiveTurn),
        );
      }),
    });
  },
);
