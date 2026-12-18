import { describe, expect, it } from "vite-plus/test";

import { normalizeGitRepoSlug, redactUrlCredentials } from "./cloud.ts";

describe("cloud helpers", () => {
  describe("redactUrlCredentials", () => {
    it("redacts user:pass and token userinfo from HTTP(S) and generic URLs", () => {
      expect(redactUrlCredentials("https://opencode:supersecret@remote.example:4096/")).toBe(
        "https://remote.example:4096",
      );
      expect(redactUrlCredentials("https://user:secret@opencode.example.com:4096")).toBe(
        "https://opencode.example.com:4096",
      );
      expect(redactUrlCredentials("https://ghp_secret123@github.com/org/repo.git")).toBe(
        "https://github.com/org/repo.git",
      );
      expect(redactUrlCredentials("https://user:pass@example.com:8443/path?a=1#top")).toBe(
        "https://example.com:8443/path?a=1#top",
      );
    });

    it("preserves SSH usernames while redacting SSH passwords and SCP targets", () => {
      expect(redactUrlCredentials("ssh://dev:secret@build.internal:2222/repo")).toBe(
        "ssh://dev@build.internal:2222/repo",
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

    it("redacts embedded credentials inside error strings without breaking normal strings", () => {
      expect(
        redactUrlCredentials("POST https://tok:secret@api.example.com:4096/v1/runs failed (401)"),
      ).toBe("POST https://api.example.com:4096/v1/runs failed (401)");
      expect(
        redactUrlCredentials("Invalid remote SSH target 'user:secret@build.internal:/repo'."),
      ).toBe("Invalid remote SSH target 'user@build.internal:/repo'.");
      expect(
        redactUrlCredentials("Invalid remote SSH target 'ssh://alice:pw@build.internal/repo'."),
      ).toBe("Invalid remote SSH target 'ssh://alice@build.internal/repo'.");
      expect(redactUrlCredentials("Contact alice@example.com for help.")).toBe(
        "Contact alice@example.com for help.",
      );
      expect(redactUrlCredentials("mailto:alice@example.com")).toBe("mailto:alice@example.com");
      expect(redactUrlCredentials("plain status line")).toBe("plain status line");
      expect(redactUrlCredentials("")).toBe("");
    });
  });

  describe("normalizeGitRepoSlug", () => {
    it("normalizes HTTPS, SSH, SCP, host-prefixed, and plain owner/repo inputs to lowercase", () => {
      expect(normalizeGitRepoSlug("git@github.com:PingDotGG/T3Code.git")).toBe("pingdotgg/t3code");
      expect(normalizeGitRepoSlug("https://github.com/PingDotGG/t3code.git")).toBe(
        "pingdotgg/t3code",
      );
      expect(normalizeGitRepoSlug("https://user:tok@github.com/PingDotGG/t3code.git?tab=1")).toBe(
        "pingdotgg/t3code",
      );
      expect(normalizeGitRepoSlug("ssh://git@gitlab.com:22/Acme/Backend.git")).toBe("acme/backend");
      expect(normalizeGitRepoSlug("https://gitlab.com/group/SubGroup/Service.git")).toBe(
        "subgroup/service",
      );
      expect(normalizeGitRepoSlug("github.com/PingDotGG/t3code")).toBe("pingdotgg/t3code");
      expect(normalizeGitRepoSlug("  /PingDotGG/t3code/  ")).toBe("pingdotgg/t3code");
    });

    it("returns undefined for invalid or non-slug inputs", () => {
      expect(normalizeGitRepoSlug("")).toBeUndefined();
      expect(normalizeGitRepoSlug("   ")).toBeUndefined();
      expect(normalizeGitRepoSlug(null)).toBeUndefined();
      expect(normalizeGitRepoSlug(undefined)).toBeUndefined();
      expect(normalizeGitRepoSlug("t3code")).toBeUndefined();
      expect(normalizeGitRepoSlug("../escape")).toBeUndefined();
      expect(normalizeGitRepoSlug("owner/repo with spaces")).toBeUndefined();
      expect(normalizeGitRepoSlug("https://not a url")).toBeUndefined();
    });
  });
});
