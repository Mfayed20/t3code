import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { makeCloudEnvironmentDiscoveryCache } from "@t3tools/provider-core/server/cloud/discovery";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  CODEX_CLOUD_PORTAL_URL,
  CLAUDE_CLOUD_PORTAL_URL,
  createClaudeCloudEnvironment,
  createCodexCloudEnvironmentGuidance,
  listAntigravityCloudEnvironments,
  listClaudeCloudEnvironments,
  listCodexCloudEnvironments,
  makePassiveCloudEnvironmentCache,
} from "./CloudEnvironmentDiscovery.ts";

const INSTANCE_CLAUDE = ProviderInstanceId.make("claudeAgent");

describe("CloudEnvironmentDiscovery", () => {
  it.effect(
    "lists Claude OAuth org cloud environments, skips archived/bridge, and marks default",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-discovery-" });
        const configDir = path.join(tmp, ".claude");
        const accountConfig = path.join(tmp, ".claude.json");
        yield* fs.makeDirectory(configDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(configDir, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: "oauth-token-123" } }),
        );
        yield* fs.writeFileString(
          accountConfig,
          JSON.stringify({ oauthAccount: { organizationUuid: "org_abc_123" } }),
        );
        yield* fs.writeFileString(
          path.join(configDir, "settings.json"),
          JSON.stringify({ remote: { defaultEnvironmentId: "env_repo_2" } }),
        );

        const seenRequests: Array<{ url: string; auth: string | undefined }> = [];
        const httpLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((req) => {
            seenRequests.push({ url: req.url, auth: req.headers["authorization"] });
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    environments: [
                      {
                        environment_id: "env_repo_1",
                        name: "t3code",
                        config: { git_repo: "pingdotgg/t3code", network_access: "limited" },
                      },
                      {
                        environment_id: "env_repo_2",
                        name: "api-server",
                        config: { repository: "acme/api-server", network_access: "full" },
                      },
                      {
                        environment_id: "env_archived",
                        name: "old-repo",
                        archived_at: "2026-01-01T00:00:00Z",
                      },
                      {
                        environment_id: "env_bridge",
                        name: "local-bridge",
                        kind: "bridge",
                      },
                    ],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              ),
            );
          }),
        );

        const result = yield* listClaudeCloudEnvironments({
          configDir,
          accountConfigPath: accountConfig,
          environment: {},
        }).pipe(Effect.provide(httpLayer));

        assert.strictEqual(
          seenRequests[0]?.url,
          "https://api.anthropic.com/v1/environment_providers/private/organizations/org_abc_123/environments",
        );
        assert.strictEqual(seenRequests[0]?.auth, "Bearer oauth-token-123");
        assert.isTrue(result.canCreateInApp);
        assert.strictEqual(result.portalUrl, CLAUDE_CLOUD_PORTAL_URL);
        assert.strictEqual(result.environments.length, 2);
        assert.deepStrictEqual(result.environments[0], {
          id: "env_repo_1",
          name: "t3code",
          repo: "pingdotgg/t3code",
          networkAccess: "limited",
          source: "account",
          url: CLAUDE_CLOUD_PORTAL_URL,
        });
        assert.deepStrictEqual(result.environments[1], {
          id: "env_repo_2",
          name: "api-server",
          repo: "acme/api-server",
          networkAccess: "full",
          isDefault: true,
          source: "account",
          url: CLAUDE_CLOUD_PORTAL_URL,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "falls back to Anthropic API-key /v1/environments and creates new Claude cloud envs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-apikey-" });

        const requests: Array<{
          method: string;
          url: string;
          apiKey: string | undefined;
          beta: string | undefined;
        }> = [];
        const httpLayer = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((req) => {
            requests.push({
              method: req.method,
              url: req.url,
              apiKey: req.headers["x-api-key"],
              beta: req.headers["anthropic-beta"],
            });
            if (req.method === "GET") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  req,
                  new Response(
                    JSON.stringify({
                      data: [
                        {
                          id: "env_managed_1",
                          name: "docs-site",
                          config: { networking: { type: "none" } },
                        },
                      ],
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                  ),
                ),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    id: "env_created_99",
                    name: "mobile-app",
                    config: { networking: { type: "limited" } },
                  }),
                  { status: 201, headers: { "content-type": "application/json" } },
                ),
              ),
            );
          }),
        );

        const listed = yield* listClaudeCloudEnvironments({
          configDir: path.join(tmp, ".claude"),
          environment: { ANTHROPIC_API_KEY: "sk-ant-test-key" },
        }).pipe(Effect.provide(httpLayer));
        assert.strictEqual(listed.environments.length, 1);
        assert.strictEqual(listed.environments[0]?.networkAccess, "none");
        assert.strictEqual(requests[0]?.url, "https://api.anthropic.com/v1/environments");
        assert.strictEqual(requests[0]?.beta, "managed-agents-2026-04-01");

        const created = yield* createClaudeCloudEnvironment({
          instanceId: INSTANCE_CLAUDE,
          configDir: path.join(tmp, ".claude"),
          environment: { ANTHROPIC_API_KEY: "sk-ant-test-key" },
          request: {
            name: "mobile-app",
            networkAccess: "limited",
            setupScript: "pnpm install",
            environmentVariables: [{ name: "NODE_ENV", value: "test" }],
          },
        }).pipe(Effect.provide(httpLayer));

        assert.strictEqual(requests[1]?.method, "POST");
        assert.strictEqual(created.environment?.id, "env_created_99");
        assert.strictEqual(created.environment?.name, "mobile-app");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "lists 5 repo Codex Cloud environments via primary endpoint and falls back on 404",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-discovery-" });
        yield* fs.writeFileString(
          path.join(tmp, "auth.json"),
          JSON.stringify({
            tokens: {
              access_token: "chatgpt-access-token",
              account_id: "acct_xyz_789",
            },
          }),
        );

        const primaryHeaders: Array<{
          auth: string | undefined;
          account: string | undefined;
          url: string;
        }> = [];
        const fiveReposHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((req) => {
            primaryHeaders.push({
              url: req.url,
              auth: req.headers["authorization"],
              account: req.headers["chatgpt-account-id"],
            });
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify({
                    items: [
                      {
                        id: "asenvcfg_1",
                        label: "t3code",
                        repo_map: { "pingdotgg/t3code": {} },
                        is_default: true,
                      },
                      { id: "asenvcfg_2", label: "api-server", github_repo: "acme/api-server" },
                      { id: "asenvcfg_3", label: "mobile-app", repository: "acme/mobile-app" },
                      { id: "asenvcfg_4", label: "docs-site", repo: "acme/docs-site" },
                      { id: "asenvcfg_5", label: "infra-deploy", repo: "acme/infra-deploy" },
                    ],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              ),
            );
          }),
        );

        const primary = yield* listCodexCloudEnvironments({
          codexHome: tmp,
          environment: { CODEX_CLOUD_BASE_URL: "http://127.0.0.1:4123" },
        }).pipe(Effect.provide(fiveReposHttp));
        assert.strictEqual(primary.environments.length, 5);
        assert.isFalse(primary.canCreateInApp);
        assert.strictEqual(primary.environments[0]?.repo, "pingdotgg/t3code");
        assert.isTrue(primary.environments[0]?.isDefault);
        assert.strictEqual(primaryHeaders[0]?.account, "acct_xyz_789");
        assert.strictEqual(
          primaryHeaders[0]?.url,
          "http://127.0.0.1:4123/api/codex-cloud/v1/environment-configs?scope=user&limit=100&omitDraft=true",
        );

        const fallbackHttp = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((req) => {
            if (req.url.includes("/api/codex-cloud/")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(req, new Response("Not Found", { status: 404 })),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                req,
                new Response(
                  JSON.stringify([
                    { id: "wham_1", name: "fallback-repo", repo: "org/fallback-repo" },
                  ]),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              ),
            );
          }),
        );

        const fallback = yield* listCodexCloudEnvironments({
          codexHome: tmp,
          environment: {},
        }).pipe(Effect.provide(fallbackHttp));
        assert.strictEqual(fallback.environments.length, 1);
        assert.strictEqual(fallback.environments[0]?.id, "wham_1");
        assert.strictEqual(fallback.portalUrl, CODEX_CLOUD_PORTAL_URL);

        const guidance = createCodexCloudEnvironmentGuidance({});
        assert.strictEqual(guidance.portalUrl, CODEX_CLOUD_PORTAL_URL);
        assert.isUndefined(guidance.environment);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads Antigravity local projects and updates cache with recordCreated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-home-" });
      const cliDir = path.join(home, ".gemini", "antigravity-cli");
      yield* fs.makeDirectory(cliDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(cliDir, "projects.json"),
        JSON.stringify({
          projects: [
            { id: "proj_alpha", name: "t3code", repo: "pingdotgg/t3code", isDefault: true },
          ],
        }),
      );

      const listed = yield* listAntigravityCloudEnvironments({ userHome: home });
      assert.strictEqual(listed.environments.length, 1);
      assert.strictEqual(listed.environments[0]?.id, "proj_alpha");

      let calls = 0;
      const cache = yield* makeCloudEnvironmentDiscoveryCache(60_000);
      const first = yield* cache.forSnapshot({
        authKey: "user@example.com",
        fetch: Effect.sync(() => {
          calls += 1;
          return listed;
        }),
      });
      const second = yield* cache.forSnapshot({
        authKey: "user@example.com",
        fetch: Effect.sync(() => {
          calls += 1;
          return listed;
        }),
      });
      assert.strictEqual(calls, 1);
      assert.strictEqual(first?.length, 1);
      assert.strictEqual(second?.length, 1);

      yield* cache.recordCreated("user@example.com", {
        id: "proj_beta",
        name: "api-server",
        source: "account",
      });
      const afterCreate = yield* cache.forSnapshot({
        authKey: "user@example.com",
        fetch: Effect.succeed(listed),
      });
      assert.strictEqual(afterCreate?.length, 2);
      assert.strictEqual(afterCreate?.[0]?.id, "proj_beta");

      let passiveFetchCalls = 0;
      const passiveCache = yield* makePassiveCloudEnvironmentCache(60_000);
      assert.isUndefined(yield* passiveCache.readCached("user@example.com"));
      assert.strictEqual(passiveFetchCalls, 0);

      const refreshed = yield* passiveCache.refresh({
        authKey: "user@example.com",
        force: true,
        fetch: Effect.sync(() => {
          passiveFetchCalls += 1;
          return listed;
        }),
      });
      assert.strictEqual(passiveFetchCalls, 1);
      assert.strictEqual(refreshed.environments.length, 1);
      assert.strictEqual((yield* passiveCache.readCached("user@example.com"))?.length, 1);
      assert.strictEqual(passiveFetchCalls, 1);

      yield* passiveCache.recordCreated("user@example.com", {
        id: "proj_gamma",
        name: "docs",
        source: "account",
      });
      assert.strictEqual((yield* passiveCache.readCached("user@example.com"))?.length, 2);
      yield* passiveCache.invalidate;
      assert.isUndefined(yield* passiveCache.readCached("user@example.com"));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            {} as ChildProcessSpawner.ChildProcessSpawner["Service"],
          ),
        ),
      ),
    ),
  );
});
