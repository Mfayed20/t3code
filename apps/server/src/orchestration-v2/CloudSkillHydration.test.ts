import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  DEFAULT_SERVER_SETTINGS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ChatAttachment,
  type ServerProvider,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  CLOUD_PLAN_MODE_INSTRUCTION,
  CLOUD_SKILLS_CATALOG_MAX_BYTES,
  hydrateCloudTurnPrompt,
  parseInvokedCloudSkills,
  redactCloudPromptSecrets,
} from "./CloudSkillHydration.ts";

const CLAUDE_ID = ProviderInstanceId.make("claudeAgent");
const CODEX_ID = ProviderInstanceId.make("codex");
const PROJECT_ID = ProjectId.make("project:cloud-skills");

function makeProvider(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly enabled?: boolean;
  readonly skills?: ReadonlyArray<ServerProviderSkill>;
  readonly workspaceCwd?: string;
  readonly workspaceSkills?: ReadonlyArray<ServerProviderSkill>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [...(input.skills ?? [])],
    ...(input.workspaceCwd !== undefined && input.workspaceSkills !== undefined
      ? {
          workspaceSnapshots: [
            {
              cwd: input.workspaceCwd,
              checkedAt: "2026-10-01T00:00:00.000Z",
              slashCommands: [],
              skills: [...input.workspaceSkills],
            },
          ],
        }
      : {}),
  };
}

describe("CloudSkillHydration", () => {
  it.effect(
    "hydrates $skill and leading /skill from active and cross-provider local skills, masks frontmatter, and includes first-turn catalog",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cloud-skill-test-" });
        const attachmentsDir = path.join(tmpDir, "attachments");
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });

        const deployDir = path.join(tmpDir, "skills", "deploy");
        yield* fs.makeDirectory(path.join(deployDir, "references"), { recursive: true });
        const deploySkillPath = path.join(deployDir, "SKILL.md");
        yield* fs.writeFileString(
          deploySkillPath,
          [
            "---",
            "name: deploy",
            "description: Deploy workflow",
            "---",
            "# Deploy Guide",
            "Always read [checklist](references/checklist.md) before deploying.",
            "Remote endpoint: https://alice:topsecret@deploy.example.com/repo.git",
          ].join("\n"),
        );
        yield* fs.writeFileString(
          path.join(deployDir, "references", "checklist.md"),
          "1. Run tests\n2. Verify token is not ghp_123456789012345678901234567890123456\n",
        );

        const reviewDir = path.join(tmpDir, "codex-skills", "review");
        yield* fs.makeDirectory(reviewDir, { recursive: true });
        const reviewSkillPath = path.join(reviewDir, "SKILL.md");
        yield* fs.writeFileString(
          reviewSkillPath,
          "---\nname: review\n---\nCheck edge cases and tests thoroughly.",
        );

        const userOnlyDir = path.join(tmpDir, "skills", "manual-only");
        yield* fs.makeDirectory(userOnlyDir, { recursive: true });
        const userOnlyPath = path.join(userOnlyDir, "SKILL.md");
        yield* fs.writeFileString(userOnlyPath, "Run manual release steps carefully.");

        const providers: ReadonlyArray<ServerProvider> = [
          makeProvider({
            instanceId: CLAUDE_ID,
            driver: "claudeAgent",
            workspaceCwd: tmpDir,
            workspaceSkills: [
              {
                name: "deploy",
                description: "Deploy workflow",
                path: deploySkillPath,
                scope: "project",
                enabled: true,
              },
              {
                name: "manual-only",
                description: "User only skill",
                path: userOnlyPath,
                scope: "user",
                enabled: true,
                userInvocationOnly: true,
              },
            ],
          }),
          makeProvider({
            instanceId: CODEX_ID,
            driver: "codex",
            skills: [
              {
                name: "review",
                description: "Code review helper",
                path: reviewSkillPath,
                scope: "user",
                enabled: true,
              },
            ],
          }),
        ];

        const turn1 = yield* hydrateCloudTurnPrompt({
          text: "/deploy and also run $review on the diff",
          inlineContextLength: 0,
          attachments: [],
          interactionMode: "default",
          isFirstTurn: true,
          providerInstanceId: CLAUDE_ID,
          cwd: tmpDir,
          projectId: PROJECT_ID,
          toolOverrides: undefined,
          settings: DEFAULT_SERVER_SETTINGS,
          providers,
          attachmentsDir,
          fileSystem: fs,
          path,
        });

        assert.isTrue(turn1.includedCatalog);
        assert.deepEqual(turn1.hydratedSkillNames, ["deploy", "review"]);
        assert.include(turn1.text, "<local_skills_catalog>");
        assert.include(turn1.text, "- $deploy: Deploy workflow");
        assert.include(turn1.text, "- $review: Code review helper");
        assert.notInclude(turn1.text, "manual-only");
        assert.include(turn1.text, '<skill name="deploy" scope="project">');
        assert.include(turn1.text, "# Deploy Guide");
        assert.notInclude(turn1.text, "description: Deploy workflow\n---");
        assert.include(turn1.text, '<skill_resource path="references/checklist.md">');
        assert.include(turn1.text, "1. Run tests");
        assert.notInclude(turn1.text, "topsecret");
        assert.notInclude(turn1.text, "ghp_123456789012345678901234567890123456");
        assert.include(turn1.text, '<skill name="review" scope="user">');
        assert.include(turn1.text, "Check edge cases and tests thoroughly.");

        // Turn 2 omits catalog, while userInvocationOnly skill can still be explicitly invoked.
        const turn2 = yield* hydrateCloudTurnPrompt({
          text: "Please follow $manual-only",
          inlineContextLength: 0,
          attachments: [],
          interactionMode: "default",
          isFirstTurn: false,
          providerInstanceId: CLAUDE_ID,
          cwd: tmpDir,
          projectId: PROJECT_ID,
          toolOverrides: undefined,
          settings: DEFAULT_SERVER_SETTINGS,
          providers,
          attachmentsDir,
          fileSystem: fs,
          path,
        });
        assert.isFalse(turn2.includedCatalog);
        assert.notInclude(turn2.text, "<local_skills_catalog>");
        assert.deepEqual(turn2.hydratedSkillNames, ["manual-only"]);
        assert.include(turn2.text, "Run manual release steps carefully.");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "never expands skills from handoff inlineContextLength, skips disabled skills, and ignores built-in slash commands",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cloud-skill-filter-" });
        const skillPath = path.join(tmpDir, "SKILL.md");
        yield* fs.writeFileString(skillPath, "Secret instructions for deploy.");

        const skill: ServerProviderSkill = {
          name: "deploy",
          path: skillPath,
          enabled: true,
        };
        const providers = [
          makeProvider({ instanceId: CLAUDE_ID, driver: "claudeAgent", skills: [skill] }),
        ];

        const handoffPrefix =
          "Earlier conversation: the user ran $deploy previously.\n\nUser message:\n";
        const fullText = `${handoffPrefix}Just summarize the repo status.`;
        const parsed = parseInvokedCloudSkills({
          text: fullText,
          inlineContextLength: handoffPrefix.length,
          skills: [skill],
        });
        assert.deepEqual(parsed, []);

        const withDisabled = yield* hydrateCloudTurnPrompt({
          text: "Run $deploy now",
          inlineContextLength: 0,
          attachments: [],
          interactionMode: "default",
          isFirstTurn: false,
          providerInstanceId: CLAUDE_ID,
          cwd: tmpDir,
          projectId: PROJECT_ID,
          toolOverrides: { skills: { deploy: false } },
          settings: DEFAULT_SERVER_SETTINGS,
          providers,
          attachmentsDir: tmpDir,
          fileSystem: fs,
          path,
        });
        assert.deepEqual(withDisabled.hydratedSkillNames, []);
        assert.equal(withDisabled.text, "Run $deploy now");

        const builtin = yield* hydrateCloudTurnPrompt({
          text: "/compact",
          inlineContextLength: 0,
          attachments: [],
          interactionMode: "plan",
          isFirstTurn: true,
          providerInstanceId: CLAUDE_ID,
          cwd: tmpDir,
          projectId: PROJECT_ID,
          toolOverrides: undefined,
          settings: DEFAULT_SERVER_SETTINGS,
          providers,
          attachmentsDir: tmpDir,
          fileSystem: fs,
          path,
        });
        assert.equal(builtin.text, "/compact");
        assert.isFalse(builtin.includedCatalog);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "blocks symlink escapes, traversal, sensitive files, and binary resources inside skills",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cloud-skill-sec-" });
        const outsideSecret = path.join(tmpDir, "outside-secret.txt");
        yield* fs.writeFileString(outsideSecret, "TOP_SECRET_OUTSIDE_DATA");

        const skillDir = path.join(tmpDir, "my-skill");
        yield* fs.makeDirectory(path.join(skillDir, "references"), { recursive: true });
        yield* fs.symlink(outsideSecret, path.join(skillDir, "references", "escape.md"));
        yield* fs.writeFileString(path.join(skillDir, "references", ".env"), "API_KEY=1234567890");
        yield* fs.writeFileString(
          path.join(skillDir, "references", "cert.pem"),
          "PRIVATE_CERT_DATA",
        );
        yield* fs.writeFile(
          path.join(skillDir, "references", "binary.txt"),
          new Uint8Array([0x48, 0x65, 0x00, 0x6c, 0x6f]),
        );
        yield* fs.writeFileString(
          path.join(skillDir, "references", "safe.md"),
          "SAFE_REFERENCE_CONTENT",
        );

        const skillPath = path.join(skillDir, "SKILL.md");
        yield* fs.writeFileString(
          skillPath,
          [
            "Check these references:",
            "- [escape](references/escape.md)",
            "- [parent](../outside-secret.txt)",
            "- [env](references/.env)",
            "- [cert](references/cert.pem)",
            "- [bin](references/binary.txt)",
            "- [safe](references/safe.md)",
          ].join("\n"),
        );

        const providers = [
          makeProvider({
            instanceId: CLAUDE_ID,
            driver: "claudeAgent",
            skills: [{ name: "sec-skill", path: skillPath, enabled: true }],
          }),
        ];

        const result = yield* hydrateCloudTurnPrompt({
          text: "Apply $sec-skill",
          inlineContextLength: 0,
          attachments: [],
          interactionMode: "default",
          isFirstTurn: false,
          providerInstanceId: CLAUDE_ID,
          cwd: tmpDir,
          projectId: PROJECT_ID,
          toolOverrides: undefined,
          settings: DEFAULT_SERVER_SETTINGS,
          providers,
          attachmentsDir: tmpDir,
          fileSystem: fs,
          path,
        });

        assert.include(result.text, "SAFE_REFERENCE_CONTENT");
        assert.notInclude(result.text, "TOP_SECRET_OUTSIDE_DATA");
        assert.notInclude(result.text, "PRIVATE_CERT_DATA");
        assert.notInclude(result.text, "1234567890");
        assert.notInclude(result.text, 'path="references/binary.txt"');
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prepends plan mode instruction, forwards redacted appContext, inlines text attachments, and respects byte/char caps",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "cloud-turn-extras-" });
        const attachmentsDir = path.join(tmpDir, "attachments");
        yield* fs.makeDirectory(attachmentsDir, { recursive: true });

        const codeId = ChatAttachmentId.make("thread-00000000-0000-4000-8000-000000000001-ts");
        yield* fs.writeFileString(
          path.join(attachmentsDir, `${codeId}.ts`),
          "export const answer = 42;\nconst token = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';\n",
        );
        const envId = ChatAttachmentId.make("thread-00000000-0000-4000-8000-000000000002-env");
        yield* fs.writeFileString(path.join(attachmentsDir, `${envId}.env`), "SECRET=leaked");
        const pdfId = ChatAttachmentId.make("thread-00000000-0000-4000-8000-000000000003-pdf");
        yield* fs.writeFileString(path.join(attachmentsDir, `${pdfId}.pdf`), "%PDF-1.7");

        const attachments: ReadonlyArray<ChatAttachment> = [
          {
            type: "file",
            id: codeId,
            name: "sample.ts",
            mimeType: "text/typescript",
            sizeBytes: 90,
          },
          {
            type: "file",
            id: envId,
            name: ".env",
            mimeType: "text/plain",
            sizeBytes: 13,
          },
          {
            type: "file",
            id: pdfId,
            name: "spec.pdf",
            mimeType: "application/pdf",
            sizeBytes: 8,
          },
        ];

        // Create many skills to verify catalog <= 3 KiB cap.
        const manySkills: ServerProviderSkill[] = Array.from({ length: 120 }, (_, i) => ({
          name: `skill-${i}`,
          description: `Description for local skill number ${i} with extra words to overflow catalog budget`,
          path: path.join(tmpDir, `missing-${i}`, "SKILL.md"),
          enabled: true,
        }));

        const result = yield* hydrateCloudTurnPrompt({
          text: "Design the refactor carefully",
          inlineContextLength: 0,
          attachments,
          appContext: [
            {
              key: "jira_panel",
              text: "Viewing ticket T3-42 with Bearer abcdefghijklmnopqrstuvwxyz123456",
              updatedAt: "2026-10-01T00:00:00.000Z",
            },
          ],
          interactionMode: "plan",
          isFirstTurn: true,
          providerInstanceId: CLAUDE_ID,
          cwd: tmpDir,
          projectId: PROJECT_ID,
          toolOverrides: undefined,
          settings: DEFAULT_SERVER_SETTINGS,
          providers: [
            makeProvider({ instanceId: CLAUDE_ID, driver: "claudeAgent", skills: manySkills }),
          ],
          attachmentsDir,
          fileSystem: fs,
          path,
        });

        assert.include(result.text, CLOUD_PLAN_MODE_INSTRUCTION);
        assert.include(result.text, '<external_jira_panel updated_at="2026-10-01T00:00:00.000Z">');
        assert.include(result.text, "Bearer [REDACTED]");
        assert.include(result.text, '<attached_file name="sample.ts" mime_type="text/typescript">');
        assert.include(result.text, "export const answer = 42;");
        assert.notInclude(result.text, "sk-proj-abcdefghijklmnopqrstuvwxyz123456");
        assert.include(result.text, 'Attached file ".env" was omitted');
        assert.include(result.text, 'Attached non-text file "spec.pdf"');
        assert.isAtMost(result.text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);

        const catalogStart = result.text.indexOf("<local_skills_catalog>");
        const catalogEnd =
          result.text.indexOf("</local_skills_catalog>") + "</local_skills_catalog>".length;
        assert.isAtLeast(catalogStart, 0);
        const catalogBytes = new TextEncoder().encode(
          result.text.slice(catalogStart, catalogEnd),
        ).byteLength;
        assert.isAtMost(catalogBytes, CLOUD_SKILLS_CATALOG_MAX_BYTES);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("redacts URL credentials and secret tokens cleanly", () => {
    const redacted = redactCloudPromptSecrets(
      "https://user:pass@example.com/org/repo.git OPENAI_API_KEY=sk-ant-1234567890123456789012345678",
    );
    assert.notInclude(redacted, "pass");
    assert.notInclude(redacted, "sk-ant-1234567890123456789012345678");
    assert.include(redacted, "https://example.com/org/repo.git");
  });
});
