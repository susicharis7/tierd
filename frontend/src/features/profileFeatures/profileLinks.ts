export interface ProfileLink {
  href: string;
  label: string;
}

const GITHUB_HANDLE = /^[a-z\d](?:[a-z\d-]{0,38})$/i;

/** Builds the URL from the handle, so a user-edited row can't point elsewhere. */
export function toGithubLink(handle: string | null | undefined): ProfileLink | null {
  const clean = handle?.trim().replace(/^@/, "") ?? "";
  if (!GITHUB_HANDLE.test(clean)) return null;
  return { href: `https://github.com/${clean}`, label: `github.com/${clean}` };
}

/** Accepts only http(s) URLs. A bare domain is treated as https. */
export function toWebsiteLink(url: string | null | undefined): ProfileLink | null {
  const raw = url?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(/^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const path = parsed.pathname.replace(/\/$/, "");
    return { href: parsed.href, label: `${parsed.host.replace(/^www\./, "")}${path}` };
  } catch {
    return null;
  }
}
