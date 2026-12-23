import { supabase } from "../lib/supabase";

const BACKEND_URL = (
  import.meta.env.VITE_BACKEND_URL ?? import.meta.env.VITE_API_URL
)?.trim();

export type PrivateRepoOption = {
  id: number;
  fullName: string;
  pushedAt: string | null;
};

export type PrivateWorkStatus =
  | { available: false }
  | {
      available: true;
      githubLinked: boolean;
      maxRepos: number;
      repos: PrivateRepoOption[];
      approved: {
        repoNames: string[];
        evidence: unknown;
        approvedAt: string;
        expiresAt: string;
      } | null;
    };

export type PrivateWorkPreview = {
  draftId: string;
  repoNames: string[];
  evidence: unknown;
};

async function apiRequest<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  if (!BACKEND_URL) throw new Error("VITE_BACKEND_URL is not configured.");

  const { data } = await supabase.auth.getSession();
  const accessToken = data.session?.access_token;
  if (!accessToken) throw new Error("Not signed in.");

  const response = await fetch(
    `${BACKEND_URL.replace(/\/$/, "")}/api/github-app${path}`,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.message ?? `Request failed (${response.status}).`);
  }
  return payload as T;
}

export const getPrivateWorkStatus = () => apiRequest<PrivateWorkStatus>("/status");

export const startPrivateWorkConnect = () =>
  apiRequest<{ installUrl: string; authorizeUrl: string }>("/connect", "POST");

export const completePrivateWorkConnect = (code: string, state: string) =>
  apiRequest<{ installed: boolean; repoCount: number }>("/callback", "POST", { code, state });

export const previewPrivateWork = (repoIds: number[]) =>
  apiRequest<PrivateWorkPreview>("/preview", "POST", { repoIds });

/** accessRemoved is false when the app is still installed, e.g. on a company account. */
type AccessResult = { ok: true; accessRemoved: boolean };

export const approvePrivateWork = (draftId: string) =>
  apiRequest<AccessResult>("/approve", "POST", { draftId });

export const removePrivateWork = () => apiRequest<AccessResult>("/", "DELETE");
