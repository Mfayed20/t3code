const SSH_URL_SCHEMES = new Set(["ssh:", "git+ssh:", "ssh+git:"]);
const STANDALONE_SCHEME_URL_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+$/u;
const EMBEDDED_SCHEME_URL_USERINFO_PATTERN = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/?#"'`<>]+)@/gu;
const EMBEDDED_SCP_CREDENTIALS_PATTERN =
  /(^|[\s"'`(])([A-Za-z0-9._-]*):([^\s@/"'`<>]+)@(\[[^\]\s]+\]|[A-Za-z0-9][A-Za-z0-9._-]*):/gu;
const STANDALONE_USER_PASS_HOST_PATTERN =
  /^([A-Za-z0-9._-]*):([^\s@:/"'`<>]+)@(\[[^\]\s]+\]|[A-Za-z0-9][A-Za-z0-9._-]*)$/u;
const SCP_GIT_REMOTE_PATTERN = /^[^@\s]+@[^:\s]+:([^\s]+?)(?:\.git)?\/?$/u;
const VALID_SLUG_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;

function isSshSchemePrefix(schemePrefix: string): boolean {
  const normalized = schemePrefix.slice(0, -2).toLowerCase();
  return SSH_URL_SCHEMES.has(normalized);
}

function redactStandaloneUrl(trimmed: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (SSH_URL_SCHEMES.has(protocol)) {
    if (parsed.password.length === 0) {
      return trimmed;
    }
    parsed.password = "";
    return parsed.toString();
  }

  if (parsed.username.length === 0 && parsed.password.length === 0) {
    return trimmed;
  }
  parsed.username = "";
  parsed.password = "";
  const formatted = parsed.toString();
  return parsed.pathname === "/" && !parsed.search && !parsed.hash
    ? formatted.replace(/\/$/u, "")
    : formatted;
}

/**
 * Redacts embedded credentials (`user:pass@` or `token@`) from URLs and SCP-style targets
 * (`user:pass@host:...`), both standalone and embedded inside error messages, while leaving
 * SSH usernames (`ssh://user@host/path`, `git@github.com:org/repo`) and normal text intact.
 */
export function redactUrlCredentials(value: string): string {
  if (value.length === 0) {
    return value;
  }

  const trimmed = value.trim();
  if (trimmed === value && STANDALONE_SCHEME_URL_PATTERN.test(trimmed)) {
    const redactedStandalone = redactStandaloneUrl(trimmed);
    if (redactedStandalone !== undefined) {
      return redactedStandalone;
    }
  }

  let result = value.replace(
    EMBEDDED_SCHEME_URL_USERINFO_PATTERN,
    (_match, scheme: string, userinfo: string) => {
      if (isSshSchemePrefix(scheme)) {
        const colonIndex = userinfo.indexOf(":");
        if (colonIndex === -1) {
          return `${scheme}${userinfo}@`;
        }
        const username = userinfo.slice(0, colonIndex);
        return username.length > 0 ? `${scheme}${username}@` : scheme;
      }
      return scheme;
    },
  );

  result = result.replace(
    EMBEDDED_SCP_CREDENTIALS_PATTERN,
    (_match, prefix: string, username: string, _password: string, host: string) =>
      username.length > 0 ? `${prefix}${username}@${host}:` : `${prefix}${host}:`,
  );

  const standaloneMatch = STANDALONE_USER_PASS_HOST_PATTERN.exec(result.trim());
  if (standaloneMatch !== null) {
    const username = standaloneMatch[1] ?? "";
    const host = standaloneMatch[3] ?? "";
    if (username.toLowerCase() !== "mailto") {
      const redacted = username.length > 0 ? `${username}@${host}` : host;
      return result.replace(standaloneMatch[0], redacted);
    }
  }

  return result;
}

function cleanGitRepoSlug(candidate: string): string | undefined {
  const parts = candidate
    .replace(/^\/+|\/+$/gu, "")
    .split("/")
    .filter((part) => part.length > 0);
  if (parts.length < 2) {
    return undefined;
  }
  const owner = parts[parts.length - 2]!;
  const repo = parts[parts.length - 1]!;
  if (
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !VALID_SLUG_SEGMENT_PATTERN.test(owner) ||
    !VALID_SLUG_SEGMENT_PATTERN.test(repo)
  ) {
    return undefined;
  }
  return `${owner}/${repo}`.toLowerCase();
}

/**
 * Normalizes GitHub/GitLab/SSH/HTTPS git remotes or `owner/repo` strings to a canonical
 * lowercase `owner/repo` slug, returning `undefined` when the input is not a valid repo slug.
 */
export function normalizeGitRepoSlug(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  const scpMatch = SCP_GIT_REMOTE_PATTERN.exec(trimmed);
  if (scpMatch?.[1]) {
    return cleanGitRepoSlug(scpMatch[1]);
  }

  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      return cleanGitRepoSlug(parsed.pathname.replace(/\.git$/iu, ""));
    } catch {
      return undefined;
    }
  }

  return cleanGitRepoSlug(trimmed.replace(/\.git$/iu, ""));
}
