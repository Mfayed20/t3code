import { describe, expect, it } from "vite-plus/test";

import { normalizeGitRepoSlug, redactUrlCredentials } from "./cloud.ts";

describe("shared cloud helpers", () => {
  describe("redactUrlCredentials", () => {
    it("strips HTTP/HTTPS credentials and SSH/SCP passwords while keeping SSH usernames", () => {
      expect(redactUrlCredentials("https://alice:secret@example.com:8443/api?x=1#top")).toBe(
        "https://example.com:8443/api?x=1#top",
      );
      expect(redactUrlCredentials("https://token@example.com")).toBe("https://example.com");
      expect(redactUrlCredentials("ssh://dev:secret@build.internal:2222/srv/repo")).toBe(
        "ssh://dev@build.internal:2222/srv/repo",
      );
      expect(redactUrlCredentials("ssh://dev@build.internal/repo")).toBe(
        "ssh://dev@build.internal/repo",
      );
      expect(redactUrlCredentials("ssh://:secret@build.internal/repo")).toBe(
        "ssh://build.internal/repo",
      );
      expect(redactUrlCredentials("user:secret@host.example:/srv/repo")).toBe(
        "user@host.example:/srv/repo",
      );
      expect(redactUrlCredentials("user:secret@host.example")).toBe("user@host.example");
      expect(redactUrlCredentials("git@github.com:pingdotgg/t3code.git")).toBe(
        "git@github.com:pingdotgg/t3code.git",
      );
    });

    it("redacts embedded credentials in error strings without breaking normal text", () => {
      expect(
        redactUrlCredentials("POST https://tok:secret@api.example.com:4096/v1/runs failed (401)"),
      ).toBe("POST https://api.example.com:4096/v1/runs failed (401)");
      expect(
        redactUrlCredentials("Invalid remote SSH target 'user:secret@build.internal:/repo'."),
      ).toBe("Invalid remote SSH target 'user@build.internal:/repo'.");
      expect(redactUrlCredentials("mailto:alice@example.com")).toBe("mailto:alice@example.com");
      expect(redactUrlCredentials("plain status line")).toBe("plain status line");
      expect(redactUrlCredentials("")).toBe("");
    });
  });

  describe("normalizeGitRepoSlug", () => {
    it("normalizes HTTPS, SSH, SCP, host-prefixed, and plain owner/repo inputs", () => {
      expect(normalizeGitRepoSlug("git@github.com:PingDotGG/T3Code.git")).toBe("pingdotgg/t3code");
      expect(normalizeGitRepoSlug("https://user:tok@github.com/PingDotGG/t3code.git?tab=1")).toBe(
        "pingdotgg/t3code",
      );
      expect(normalizeGitRepoSlug("ssh://git@gitlab.com:22/Acme/Backend.git")).toBe("acme/backend");
      expect(normalizeGitRepoSlug("https://gitlab.com/group/SubGroup/Service.git")).toBe(
        "subgroup/service",
      );
      expect(normalizeGitRepoSlug("github.com/PingDotGG/t3code")).toBe("pingdotgg/t3code");
    });

    it("rejects empty, malformed, or path-traversal inputs", () => {
      expect(normalizeGitRepoSlug("")).toBeUndefined();
      expect(normalizeGitRepoSlug(null)).toBeUndefined();
      expect(normalizeGitRepoSlug("t3code")).toBeUndefined();
      expect(normalizeGitRepoSlug("../escape")).toBeUndefined();
      expect(normalizeGitRepoSlug("owner/repo with spaces")).toBeUndefined();
      expect(normalizeGitRepoSlug("https://not a url")).toBeUndefined();
    });
  });
});
