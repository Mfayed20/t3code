const SSH_SCHEMES = new Set(["ssh:", "git+ssh:", "ssh+git:"]);
const USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/?#"'`<>]+)@/gu;
const SCP_CRED_RE =
  /(^|[\s"'`(])([A-Za-z0-9._-]*):([^\s@/"'`<>]+)@(\[[^\]\s]+\]|[A-Za-z0-9][A-Za-z0-9._-]*):/gu;
const USER_PASS_HOST_RE =
  /^([A-Za-z0-9._-]*):([^\s@:/"'`<>]+)@(\[[^\]\s]+\]|[A-Za-z0-9][A-Za-z0-9._-]*)$/u;
const SCP_REMOTE_RE = /^[^@\s]+@[^:\s]+:([^\s]+?)(?:\.git)?\/?$/u;
const SLUG_PART_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/u;

export function redactUrlCredentials(value: string): string {
  if (!value) return value;
  const out = value
    .replace(USERINFO_RE, (_m, scheme: string, info: string) => {
      if (!SSH_SCHEMES.has(scheme.slice(0, -2).toLowerCase())) return scheme;
      const colon = info.indexOf(":");
      if (colon === -1) return `${scheme}${info}@`;
      const user = info.slice(0, colon);
      return user ? `${scheme}${user}@` : scheme;
    })
    .replace(SCP_CRED_RE, (_m, p: string, user: string, _pw: string, host: string) =>
      user ? `${p}${user}@${host}:` : `${p}${host}:`,
    );
  const match = USER_PASS_HOST_RE.exec(out.trim());
  if (match && (match[1] ?? "").toLowerCase() !== "mailto") {
    const user = match[1] ?? "";
    const host = match[3] ?? "";
    return out.replace(match[0], user ? `${user}@${host}` : host);
  }
  return out;
}

export function normalizeGitRepoSlug(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  let path = SCP_REMOTE_RE.exec(trimmed)?.[1];
  if (path === undefined) {
    if (trimmed.includes("://")) {
      try {
        path = new URL(trimmed).pathname.replace(/\.git$/iu, "");
      } catch {
        return undefined;
      }
    } else {
      path = trimmed.replace(/\.git$/iu, "");
    }
  }
  const parts = path
    .replace(/^\/+|\/+$/gu, "")
    .split("/")
    .filter(Boolean);
  const owner = parts.at(-2);
  const repo = parts.at(-1);
  return owner && repo && SLUG_PART_RE.test(owner) && SLUG_PART_RE.test(repo)
    ? `${owner}/${repo}`.toLowerCase()
    : undefined;
}
