import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ChatAttachment,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { redactUrlCredentials } from "@t3tools/shared/cloud";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { resolveAgentTools } from "../mcp/resolveAgentTools.ts";

const CLOUD_SKILL_MAX_BYTES = 64 * 1024;
const CLOUD_SKILL_RESOURCE_MAX_BYTES = 24 * 1024;
const CLOUD_SKILLS_TOTAL_MAX_BYTES = 128 * 1024;
const CLOUD_SKILL_MAX_RESOURCES_PER_SKILL = 4;
export const CLOUD_SKILLS_CATALOG_MAX_BYTES = 3 * 1024;
const CLOUD_ATTACHMENT_MAX_BYTES = 16 * 1024;
const CLOUD_ATTACHMENTS_TOTAL_MAX_BYTES = 48 * 1024;

export const CLOUD_PLAN_MODE_INSTRUCTION =
  '<execution_mode mode="plan">\nPlan mode is active. Perform read-only analysis, inspect code, and present a clear implementation plan. Do not make destructive edits, write files, or run mutating commands until the user confirms.\n</execution_mode>';

const BUILTIN_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "compact",
  "goal",
  "clear",
  "reload-skills",
  "reload-plugins",
  "fork",
  "side",
  "btw",
  "feedback",
]);

const LEADING_SLASH_COMMAND_PATTERN = /^\s*\/([A-Za-z0-9_.:-]+)(?=$|\s)/u;
const MARKDOWN_LINK_PATTERN = /\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/gu;
const BACKTICK_PATH_PATTERN = /`([A-Za-z0-9._/-]+\/[A-Za-z0-9._/-]+)`/gu;
const BARE_RESOURCE_PATH_PATTERN =
  /(?:^|[\s("'])(?:\.\/)?((?:references|scripts|templates|assets|examples|docs|guides|prompts)\/[A-Za-z0-9._/-]+)/gu;

const BLOCKED_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
]);

const SENSITIVE_BASENAME_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|crt|cer|der|ppk|secret|secrets)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.htpasswd|auth\.json|credentials(?:\.[^/]+)?|secrets(?:\.[^/]+)?|service-account.*\.json)$/i,
];

const BINARY_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".tiff",
  ".avif",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".dat",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".mp3",
  ".mp4",
  ".wav",
  ".ogg",
  ".flac",
  ".mov",
  ".avi",
  ".mkv",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".class",
  ".jar",
  ".pyc",
  ".o",
  ".a",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
]);

const TEXT_ATTACHMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".mdx",
  ".json",
  ".jsonc",
  ".jsonl",
  ".ndjson",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".pyi",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".scala",
  ".c",
  ".h",
  ".cpp",
  ".cc",
  ".cxx",
  ".hpp",
  ".hh",
  ".cs",
  ".swift",
  ".m",
  ".mm",
  ".php",
  ".lua",
  ".r",
  ".pl",
  ".ex",
  ".exs",
  ".erl",
  ".hs",
  ".ml",
  ".mli",
  ".clj",
  ".cljs",
  ".zig",
  ".nim",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".ps1",
  ".bat",
  ".cmd",
  ".yml",
  ".yaml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".properties",
  ".xml",
  ".html",
  ".htm",
  ".xhtml",
  ".svg",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".sql",
  ".graphql",
  ".gql",
  ".proto",
  ".prisma",
  ".tf",
  ".tfvars",
  ".hcl",
  ".dockerfile",
  ".makefile",
  ".cmake",
  ".gradle",
  ".diff",
  ".patch",
  ".log",
  ".csv",
  ".tsv",
  ".rst",
  ".tex",
  ".org",
  ".vue",
  ".svelte",
  ".astro",
]);

const TEXT_ATTACHMENT_BASENAMES: ReadonlySet<string> = new Set([
  "dockerfile",
  "makefile",
  "gemfile",
  "rakefile",
  "procfile",
  "justfile",
  "license",
  "readme",
  "changelog",
]);

const TEXT_ATTACHMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/xhtml+xml",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/typescript",
  "application/x-typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
  "application/x-shellscript",
  "application/graphql",
  "application/csv",
  "application/markdown",
]);

const PRIVATE_KEY_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTH_HEADER_SECRET_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}\b/gi;
const KNOWN_TOKEN_PREFIX_PATTERN =
  /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|rk_(?:live|test)_[A-Za-z0-9_-]{20,}|pk_(?:live|test)_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g;
const ENV_SECRET_ASSIGNMENT_PATTERN =
  /\b([A-Z][A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_KEY|AUTH_TOKEN|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD|CLIENT_SECRET))\s*([=:])\s*(['"]?)([^\s'"`]{8,})\3/g;

const textDecoder = new TextDecoder("utf-8", { fatal: false });
const textEncoder = new TextEncoder();

function isProviderSkillUserInvocable(
  skill: Pick<ServerProviderSkill, "enabled" | "userInvocable">,
): boolean {
  return skill.enabled && skill.userInvocable !== false;
}

export function isBuiltinCloudSlashCommand(text: string): boolean {
  const match = text.match(LEADING_SLASH_COMMAND_PATTERN);
  if (!match) return false;
  const name = (match[1] ?? "").toLowerCase();
  return BUILTIN_SLASH_COMMANDS.has(name);
}

export function redactCloudPromptSecrets(text: string): string {
  return redactUrlCredentials(text)
    .replace(PRIVATE_KEY_BLOCK_PATTERN, "[REDACTED_PRIVATE_KEY]")
    .replace(AUTH_HEADER_SECRET_PATTERN, "$1 [REDACTED]")
    .replace(KNOWN_TOKEN_PREFIX_PATTERN, "[REDACTED_SECRET]")
    .replace(ENV_SECRET_ASSIGNMENT_PATTERN, "$1$2$3[REDACTED]$3");
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function byteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function truncateToUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  if (byteLength(text) <= maxBytes) return { text, truncated: false };
  const encoded = textEncoder.encode(text);
  const sliced = textDecoder.decode(encoded.subarray(0, maxBytes)).toWellFormed();
  return { text: sliced, truncated: true };
}

function isSensitiveRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  for (const segment of segments) {
    if (BLOCKED_PATH_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
  }
  const baseName = segments.at(-1) ?? "";
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(baseName));
}

function hasBinaryExtension(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0) return false;
  return BINARY_FILE_EXTENSIONS.has(baseName.slice(dotIndex).toLowerCase());
}

function looksLikeBinaryBytes(bytes: Uint8Array): boolean {
  const sampleLength = Math.min(bytes.byteLength, 8_192);
  if (sampleLength === 0) return false;
  let controlCount = 0;
  for (let i = 0; i < sampleLength; i += 1) {
    const byte = bytes[i]!;
    if (byte === 0) return true;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) {
      controlCount += 1;
    }
  }
  return controlCount / sampleLength > 0.3;
}

function isTextFileAttachment(attachment: Extract<ChatAttachment, { type: "file" }>): boolean {
  const mimeType = attachment.mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mimeType.startsWith("text/") || TEXT_ATTACHMENT_MIME_TYPES.has(mimeType)) {
    return true;
  }
  const normalized = attachment.name.replaceAll("\\", "/");
  const baseName = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  if (TEXT_ATTACHMENT_BASENAMES.has(baseName)) {
    return true;
  }
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0) return false;
  return TEXT_ATTACHMENT_EXTENSIONS.has(baseName.slice(dotIndex));
}

function providerSkillsForCwd(
  provider: ServerProvider,
  cwd: string | undefined,
): ReadonlyArray<ServerProviderSkill> {
  if (cwd !== undefined) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
    if (workspace !== undefined) {
      return workspace.skills;
    }
  }
  return provider.skills;
}

/**
 * Resolve effective local skills for a Cloud turn: active provider instance's workspace/user skills
 * first, merged with unique user/workspace skills from all other enabled local providers, filtered
 * by user-invocable status and `resolveAgentTools(...).disabledSkills`.
 */
function resolveEffectiveCloudLocalSkills(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | undefined;
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly toolOverrides: ThreadToolOverrides | undefined;
}): ReadonlyArray<ServerProviderSkill> {
  const { disabledSkills } = resolveAgentTools(
    input.settings,
    input.projectId,
    input.toolOverrides,
  );
  const activeProvider = input.providers.find(
    (provider) => provider.instanceId === input.providerInstanceId,
  );
  const orderedProviders: ServerProvider[] = [
    ...(activeProvider ? [activeProvider] : []),
    ...input.providers.filter(
      (provider) => provider.enabled && provider.instanceId !== input.providerInstanceId,
    ),
  ];

  const byKey = new Map<string, ServerProviderSkill>();
  for (const provider of orderedProviders) {
    for (const skill of providerSkillsForCwd(provider, input.cwd)) {
      if (!isProviderSkillUserInvocable(skill)) continue;
      if (isSkillDisabled(disabledSkills, skill.name)) continue;
      const key = skill.name.trim().toLowerCase();
      if (key.length === 0 || byKey.has(key)) continue;
      byKey.set(key, skill);
    }
  }
  return [...byKey.values()];
}

/**
 * Parse invoked local skills strictly from the user prompt slice (`>= inlineContextLength`),
 * matching both `$skillName` mentions and leading `/skillName` (excluding built-in commands).
 */
export function parseInvokedCloudSkills(input: {
  readonly text: string;
  readonly inlineContextLength?: number | undefined;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}): ReadonlyArray<ServerProviderSkill> {
  if (input.skills.length === 0) return [];
  const sliceStart = Math.max(0, Math.min(input.inlineContextLength ?? 0, input.text.length));
  const userPrompt = input.text.slice(sliceStart);
  if (userPrompt.trim().length === 0) return [];

  const exactByName = new Map<string, ServerProviderSkill>();
  const lowerByName = new Map<string, ServerProviderSkill>();
  for (const skill of input.skills) {
    exactByName.set(skill.name, skill);
    const lower = skill.name.trim().toLowerCase();
    if (!lowerByName.has(lower)) {
      lowerByName.set(lower, skill);
    }
  }

  const matched: ServerProviderSkill[] = [];
  const seen = new Set<string>();
  const addMatch = (rawName: string) => {
    const trimmed = rawName.trim();
    if (trimmed.length === 0) return;
    const skill = exactByName.get(trimmed) ?? lowerByName.get(trimmed.toLowerCase());
    if (skill === undefined) return;
    const key = skill.name.trim().toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    matched.push(skill);
  };

  const leadingSlash = userPrompt.match(LEADING_SLASH_COMMAND_PATTERN);
  if (leadingSlash) {
    const commandName = (leadingSlash[1] ?? "").trim();
    const lowerCommand = commandName.toLowerCase();
    if (!BUILTIN_SLASH_COMMANDS.has(lowerCommand)) {
      addMatch(commandName);
      if (lowerCommand.startsWith("skill:")) {
        addMatch(commandName.slice("skill:".length));
      }
    }
  }

  for (const match of userPrompt.matchAll(SKILL_MENTION_PATTERN)) {
    const mentioned = match[2];
    if (mentioned !== undefined) {
      addMatch(mentioned);
    }
  }

  return matched;
}

/** Extract explicitly referenced relative sibling file paths from a `SKILL.md` body. */
function extractReferencedSkillPaths(markdownBody: string): ReadonlyArray<string> {
  const candidates: string[] = [];
  const seen = new Set<string>();

  const consider = (raw: string) => {
    let cleaned = raw.trim();
    if (cleaned.length === 0) return;
    // Strip markdown angle brackets, query strings, fragments, and trailing punctuation.
    cleaned = cleaned.replace(/^<|>$/g, "");
    const hashIndex = cleaned.indexOf("#");
    if (hashIndex >= 0) cleaned = cleaned.slice(0, hashIndex);
    const queryIndex = cleaned.indexOf("?");
    if (queryIndex >= 0) cleaned = cleaned.slice(0, queryIndex);
    cleaned = cleaned.replace(/[),.;:]+$/g, "");
    if (cleaned.length === 0) return;
    if (
      cleaned.startsWith("/") ||
      cleaned.startsWith("\\") ||
      cleaned.startsWith("~") ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)
    ) {
      return;
    }
    const normalized = cleaned.replaceAll("\\", "/").replace(/^\.\//, "");
    if (normalized.length === 0 || normalized.endsWith("/")) return;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push(normalized);
  };

  for (const match of markdownBody.matchAll(MARKDOWN_LINK_PATTERN)) {
    consider(match[1] ?? "");
  }
  for (const match of markdownBody.matchAll(BACKTICK_PATH_PATTERN)) {
    consider(match[1] ?? "");
  }
  for (const match of markdownBody.matchAll(BARE_RESOURCE_PATH_PATTERN)) {
    consider(match[1] ?? "");
  }

  return candidates;
}

const readSafeBoundedTextFile = Effect.fn("CloudSkillHydration.readSafeBoundedTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly filePath: string;
    readonly maxBytes: number;
  }) {
    if (hasBinaryExtension(input.filePath)) {
      return undefined;
    }
    const stat = yield* input.fileSystem
      .stat(input.filePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (stat === undefined || stat.type !== "File") {
      return undefined;
    }
    const chunks = yield* Stream.runCollect(
      input.fileSystem.stream(input.filePath, { bytesToRead: input.maxBytes + 1 }),
    ).pipe(Effect.orElseSucceed(() => undefined));
    if (chunks === undefined) {
      return undefined;
    }
    const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const rawBytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      rawBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (looksLikeBinaryBytes(rawBytes)) {
      return undefined;
    }
    const truncated = rawBytes.byteLength > input.maxBytes;
    const slice = truncated ? rawBytes.subarray(0, input.maxBytes) : rawBytes;
    const decoded = textDecoder.decode(slice).toWellFormed();
    return {
      text: redactCloudPromptSecrets(decoded),
      truncated,
    };
  },
);

/** Build a compact (`<= 3 KiB`) XML catalog of local skills for Turn 1 of a Cloud session. */
function formatLocalSkillsCatalog(
  skills: ReadonlyArray<ServerProviderSkill>,
  maxBytes = CLOUD_SKILLS_CATALOG_MAX_BYTES,
): string | undefined {
  // Exclude `userInvocationOnly` skills from the model-facing catalog (users can still invoke via `$name`).
  const catalogSkills = skills.filter((skill) => skill.userInvocationOnly !== true);
  if (catalogSkills.length === 0) return undefined;

  const header =
    "<local_skills_catalog>\nThe following local skills are available on the user's machine and will be hydrated automatically when the user invokes $skill-name or /skill-name:\n";
  const footer = "</local_skills_catalog>";
  const baseBytes = byteLength(header) + byteLength(footer);
  if (baseBytes >= maxBytes) return undefined;

  const lines: string[] = [];
  let usedBytes = baseBytes;
  let omittedCount = 0;

  for (const skill of catalogSkills) {
    const rawDesc = (skill.shortDescription ?? skill.description ?? "")
      .replaceAll(/\s+/g, " ")
      .trim();
    const safeDesc = rawDesc.length > 0 ? redactCloudPromptSecrets(rawDesc).slice(0, 140) : "";
    const line = safeDesc.length > 0 ? `- $${skill.name}: ${safeDesc}\n` : `- $${skill.name}\n`;
    const lineBytes = byteLength(line);
    const overflowReserve = 48;
    if (usedBytes + lineBytes + overflowReserve > maxBytes) {
      omittedCount += 1;
      continue;
    }
    lines.push(line);
    usedBytes += lineBytes;
  }

  if (lines.length === 0) return undefined;
  if (omittedCount > 0) {
    const note = `... and ${omittedCount} more local skill${omittedCount === 1 ? "" : "s"}.\n`;
    if (usedBytes + byteLength(note) <= maxBytes) {
      lines.push(note);
    }
  }
  return `${header}${lines.join("")}${footer}`;
}

function formatCloudAppContext(
  appContext: ProviderAdapter.ProviderAdapterTurnInput["appContext"],
): string | undefined {
  if (appContext === undefined || appContext.length === 0) return undefined;
  const blocks = appContext.map((entry) => {
    const key = entry.key.replace(/[^A-Za-z0-9_-]/g, "_");
    const updatedAt =
      entry.updatedAt === undefined ? "" : ` updated_at="${escapeXmlAttribute(entry.updatedAt)}"`;
    return `<external_${key}${updatedAt}>\n${redactCloudPromptSecrets(entry.text)}\n</external_${key}>`;
  });
  return blocks.join("\n\n");
}

const hydrateSingleSkill = Effect.fn("CloudSkillHydration.hydrateSingleSkill")(function* (input: {
  readonly skill: ServerProviderSkill;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly maxBytes: number;
}) {
  const realSkillPath = yield* input.fileSystem
    .realPath(input.skill.path)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (realSkillPath === undefined) return undefined;

  const baseName = input.path.basename(realSkillPath);
  if (isSensitiveRelativePath(baseName)) return undefined;

  const skillFile = yield* readSafeBoundedTextFile({
    fileSystem: input.fileSystem,
    filePath: realSkillPath,
    maxBytes: Math.min(CLOUD_SKILL_MAX_BYTES, input.maxBytes),
  });
  if (skillFile === undefined) return undefined;

  const body = maskMarkdownFrontmatter(skillFile.text).trim();
  if (body.length === 0) return undefined;

  const scopeAttr =
    input.skill.scope === undefined ? "" : ` scope="${escapeXmlAttribute(input.skill.scope)}"`;
  const openTag = `<skill name="${escapeXmlAttribute(input.skill.name)}"${scopeAttr}>\n`;
  const closeTag = "\n</skill>";
  const envelopeBytes = byteLength(openTag) + byteLength(closeTag);
  const perSkillBudget = Math.min(CLOUD_SKILL_MAX_BYTES, input.maxBytes);
  if (perSkillBudget <= envelopeBytes) return undefined;

  const boundedBody = truncateToUtf8Bytes(body, perSkillBudget - envelopeBytes);
  let remainingSkillBytes = perSkillBudget - envelopeBytes - byteLength(boundedBody.text);

  const realSkillDir = input.path.dirname(realSkillPath);
  const referencedPaths = extractReferencedSkillPaths(body);
  const resourceBlocks: string[] = [];

  for (const relativePath of referencedPaths) {
    if (resourceBlocks.length >= CLOUD_SKILL_MAX_RESOURCES_PER_SKILL) break;
    if (remainingSkillBytes <= 128) break;
    if (isSensitiveRelativePath(relativePath) || hasBinaryExtension(relativePath)) continue;

    const candidatePath = input.path.resolve(realSkillDir, relativePath);
    const realCandidatePath = yield* input.fileSystem
      .realPath(candidatePath)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (realCandidatePath === undefined || realCandidatePath === realSkillPath) continue;

    // Strict containment inside the real skill directory (rejects symlink escapes and `..` traversal).
    const relFromSkillDir = input.path.relative(realSkillDir, realCandidatePath);
    if (
      relFromSkillDir.length === 0 ||
      relFromSkillDir.startsWith("..") ||
      input.path.isAbsolute(relFromSkillDir)
    ) {
      continue;
    }
    if (isSensitiveRelativePath(relFromSkillDir)) continue;

    const normalizedRelDisplay = relFromSkillDir.replaceAll("\\", "/");
    const resOpenTag = `\n\n<skill_resource path="${escapeXmlAttribute(normalizedRelDisplay)}">\n`;
    const resCloseTag = "\n</skill_resource>";
    const resEnvelopeBytes = byteLength(resOpenTag) + byteLength(resCloseTag);
    const maxResourceContentBytes = Math.min(
      CLOUD_SKILL_RESOURCE_MAX_BYTES,
      remainingSkillBytes - resEnvelopeBytes,
    );
    if (maxResourceContentBytes <= 0) continue;

    const resourceFile = yield* readSafeBoundedTextFile({
      fileSystem: input.fileSystem,
      filePath: realCandidatePath,
      maxBytes: maxResourceContentBytes,
    });
    if (resourceFile === undefined) continue;

    const boundedRes = truncateToUtf8Bytes(resourceFile.text.trim(), maxResourceContentBytes);
    if (boundedRes.text.length === 0) continue;

    const block = `${resOpenTag}${boundedRes.text}${resourceFile.truncated || boundedRes.truncated ? "\n[truncated]" : ""}${resCloseTag}`;
    const blockBytes = byteLength(block);
    if (blockBytes > remainingSkillBytes) continue;

    resourceBlocks.push(block);
    remainingSkillBytes -= blockBytes;
  }

  const truncationMarker =
    skillFile.truncated || boundedBody.truncated ? "\n[skill truncated to byte limit]" : "";
  return `${openTag}${boundedBody.text}${truncationMarker}${resourceBlocks.join("")}${closeTag}`;
});

const hydrateCloudFileAttachments = Effect.fn("CloudSkillHydration.hydrateCloudFileAttachments")(
  function* (input: {
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly attachmentsDir: string;
    readonly fileSystem: FileSystem.FileSystem;
  }) {
    const fileAttachments = input.attachments.filter(
      (attachment): attachment is Extract<ChatAttachment, { type: "file" }> =>
        attachment.type === "file",
    );
    if (fileAttachments.length === 0) return [];

    const blocks: string[] = [];
    let remainingTotalBytes = CLOUD_ATTACHMENTS_TOTAL_MAX_BYTES;

    for (const attachment of fileAttachments) {
      if (isSensitiveRelativePath(attachment.name)) {
        blocks.push(
          `[Attached file "${attachment.name}" was omitted from Cloud inline prompt for secret safety.]`,
        );
        continue;
      }
      if (!isTextFileAttachment(attachment)) {
        blocks.push(
          `[Attached non-text file "${attachment.name}" (${attachment.mimeType}, ${attachment.sizeBytes} bytes) is stored locally and cannot be inlined as text in Cloud execution.]`,
        );
        continue;
      }
      const resolvedPath = resolveAttachmentPath({
        attachmentsDir: input.attachmentsDir,
        attachment,
      });
      if (resolvedPath === null) {
        blocks.push(
          `[Attached file "${attachment.name}" could not be resolved for Cloud execution.]`,
        );
        continue;
      }
      const openTag = `<attached_file name="${escapeXmlAttribute(attachment.name)}" mime_type="${escapeXmlAttribute(attachment.mimeType)}">\n`;
      const closeTag = "\n</attached_file>";
      const envelopeBytes = byteLength(openTag) + byteLength(closeTag);
      const maxContentBytes = Math.min(
        CLOUD_ATTACHMENT_MAX_BYTES,
        remainingTotalBytes - envelopeBytes,
      );
      if (maxContentBytes <= 64) {
        blocks.push(
          `[Attached file "${attachment.name}" omitted: Cloud attachment inline budget reached.]`,
        );
        continue;
      }
      const content = yield* readSafeBoundedTextFile({
        fileSystem: input.fileSystem,
        filePath: resolvedPath,
        maxBytes: maxContentBytes,
      });
      if (content === undefined) {
        blocks.push(
          `[Attached file "${attachment.name}" (${attachment.mimeType}) could not be read as text for Cloud execution.]`,
        );
        continue;
      }
      const bounded = truncateToUtf8Bytes(content.text, maxContentBytes);
      const truncatedNote =
        content.truncated || bounded.truncated ? "\n[truncated to Cloud inline limit]" : "";
      const block = `${openTag}${bounded.text}${truncatedNote}${closeTag}`;
      blocks.push(block);
      remainingTotalBytes = Math.max(0, remainingTotalBytes - byteLength(block));
    }

    return blocks;
  },
);

export interface HydrateCloudTurnPromptInput {
  readonly text: string;
  readonly inlineContextLength?: number | undefined;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly appContext?: ProviderAdapter.ProviderAdapterTurnInput["appContext"];
  readonly interactionMode: ProviderInteractionMode;
  readonly isFirstTurn: boolean;
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | undefined;
  readonly projectId: ProjectId | null;
  readonly toolOverrides: ThreadToolOverrides | undefined;
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

export interface HydrateCloudTurnPromptResult {
  readonly text: string;
  readonly inlineContextLength: number;
  readonly hydratedSkillNames: ReadonlyArray<string>;
  readonly includedCatalog: boolean;
}

/**
 * Hydrate local skills, first-turn local skills catalog, plan-mode instructions, `appContext`,
 * and bounded text/code file attachment excerpts for Cloud execution turns.
 */
export const hydrateCloudTurnPrompt = Effect.fn("CloudSkillHydration.hydrateCloudTurnPrompt")(
  function* (input: HydrateCloudTurnPromptInput): Effect.fn.Return<HydrateCloudTurnPromptResult> {
    const baseInlineLength = Math.max(
      0,
      Math.min(input.inlineContextLength ?? 0, input.text.length),
    );
    const userSlice = input.text.slice(baseInlineLength);

    // Do not modify built-in slash commands (e.g. /compact, /goal).
    if (isBuiltinCloudSlashCommand(userSlice)) {
      return {
        text: input.text,
        inlineContextLength: baseInlineLength,
        hydratedSkillNames: [],
        includedCatalog: false,
      };
    }

    const effectiveSkills = resolveEffectiveCloudLocalSkills({
      providers: input.providers,
      providerInstanceId: input.providerInstanceId,
      cwd: input.cwd,
      settings: input.settings,
      projectId: input.projectId,
      toolOverrides: input.toolOverrides,
    });

    const invokedSkills = parseInvokedCloudSkills({
      text: input.text,
      inlineContextLength: baseInlineLength,
      skills: effectiveSkills,
    });

    const skillBlocks: string[] = [];
    const hydratedSkillNames: string[] = [];
    let remainingSkillsBudget = CLOUD_SKILLS_TOTAL_MAX_BYTES;

    for (const skill of invokedSkills) {
      if (remainingSkillsBudget <= 128) break;
      const hydrated = yield* hydrateSingleSkill({
        skill,
        fileSystem: input.fileSystem,
        path: input.path,
        maxBytes: remainingSkillsBudget,
      });
      if (hydrated === undefined) continue;
      const hydratedBytes = byteLength(hydrated);
      if (hydratedBytes > remainingSkillsBudget) continue;
      skillBlocks.push(hydrated);
      hydratedSkillNames.push(skill.name);
      remainingSkillsBudget -= hydratedBytes;
    }

    const attachmentBlocks = yield* hydrateCloudFileAttachments({
      attachments: input.attachments,
      attachmentsDir: input.attachmentsDir,
      fileSystem: input.fileSystem,
    });

    const prefixParts: string[] = [];
    if (input.interactionMode === "plan") {
      prefixParts.push(CLOUD_PLAN_MODE_INSTRUCTION);
    }
    const catalog = input.isFirstTurn ? formatLocalSkillsCatalog(effectiveSkills) : undefined;
    if (catalog !== undefined) {
      prefixParts.push(catalog);
    }
    const appContextBlock = formatCloudAppContext(input.appContext);
    if (appContextBlock !== undefined) {
      prefixParts.push(appContextBlock);
    }

    const suffixParts: string[] = [];
    if (skillBlocks.length > 0) {
      suffixParts.push(
        `The user invoked these local skills. Follow their instructions:\n\n${skillBlocks.join("\n\n")}`,
      );
    }
    if (attachmentBlocks.length > 0) {
      suffixParts.push(attachmentBlocks.join("\n\n"));
    }

    if (prefixParts.length === 0 && suffixParts.length === 0) {
      return {
        text: input.text,
        inlineContextLength: baseInlineLength,
        hydratedSkillNames: [],
        includedCatalog: false,
      };
    }

    // Assemble within PROVIDER_SEND_TURN_MAX_INPUT_CHARS, preserving the original user prompt first.
    let assembled = input.text;
    let nextInlineLength = baseInlineLength;
    let includedCatalog = false;

    const acceptedPrefixes: string[] = [];
    for (const part of prefixParts) {
      const candidatePrefix = [...acceptedPrefixes, part].join("\n\n");
      if (candidatePrefix.length + 2 + assembled.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
        acceptedPrefixes.push(part);
        if (part === catalog) {
          includedCatalog = true;
        }
      }
    }
    if (acceptedPrefixes.length > 0) {
      const prefixText = acceptedPrefixes.join("\n\n");
      assembled = `${prefixText}\n\n${assembled}`;
      nextInlineLength = baseInlineLength + prefixText.length + 2;
    }

    const acceptedSuffixes: string[] = [];
    for (const part of suffixParts) {
      const currentSuffix = acceptedSuffixes.join("\n\n");
      const separatorLength = currentSuffix.length === 0 ? 2 : 2 + currentSuffix.length + 2;
      const availableChars =
        PROVIDER_SEND_TURN_MAX_INPUT_CHARS - assembled.length - separatorLength;
      if (availableChars <= 64) break;
      if (part.length <= availableChars) {
        acceptedSuffixes.push(part);
      } else {
        const marker = "\n[truncated to prompt limit]";
        if (availableChars > marker.length + 32) {
          acceptedSuffixes.push(
            `${part.slice(0, availableChars - marker.length).toWellFormed()}${marker}`,
          );
        }
        break;
      }
    }
    if (acceptedSuffixes.length > 0) {
      assembled = `${assembled}\n\n${acceptedSuffixes.join("\n\n")}`;
    }

    return {
      text: assembled,
      inlineContextLength: nextInlineLength,
      hydratedSkillNames,
      includedCatalog,
    };
  },
);
