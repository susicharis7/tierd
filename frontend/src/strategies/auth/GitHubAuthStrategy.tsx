import type { Session } from "@supabase/supabase-js";
import type { AuthProviderStrategy, OAuthIdentity } from "./AuthProviderStrategy";

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current" aria-hidden="true">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

export const GitHubAuthStrategy: AuthProviderStrategy = {
  id: "github",
  supabaseProvider: "github",
  label: "Continue with GitHub",
  Icon: GitHubIcon,
  // Read-only. Never add "repo" or "public_repo": both allow changing code.
  scopes: "read:user user:email",

  extractIdentity(session: Session): OAuthIdentity | null {
    const identity = session.user.identities?.find((i) => i.provider === "github");
    if (!identity) return null;

    const meta = (session.user.user_metadata ?? {}) as Record<string, unknown>;
    const handle =
      (meta.user_name as string | undefined) ??
      (meta.preferred_username as string | undefined) ??
      null;

    return {
      provider: "github",
      accountHandle: handle,
      accountUrl: handle ? `https://github.com/${handle}` : null,
      externalUserId: identity.id ?? null,
      metadata: {
        avatar_url: meta.avatar_url ?? null,
        full_name: meta.full_name ?? meta.name ?? null,
        email: meta.email ?? null,
      },
    };
  },
};
