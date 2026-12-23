import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { toast } from "../../../components/ui/sonner";
import { cn } from "../../../lib/utils";
import {
  approvePrivateWork,
  completePrivateWorkConnect,
  getPrivateWorkStatus,
  previewPrivateWork,
  removePrivateWork,
  startPrivateWorkConnect,
  type PrivateWorkPreview,
} from "../../../repositories/privateWorkRepository";

const PRIMARY_BUTTON =
  "rounded-full bg-orange text-cream font-mono-jb font-bold text-[12px] px-5 py-2.5 disabled:opacity-60 disabled:cursor-not-allowed";
const SECONDARY_BUTTON =
  "rounded-full border border-cream/30 text-cream font-mono-jb text-[12px] px-4 py-2 hover:border-cream/60 disabled:opacity-60";
const BODY_TEXT = "font-mono-jb text-[12px] text-cream/75 leading-[1.6]";

// GitHub codes work once, and React can run an effect twice.
const handledCodes = new Set<string>();

function showError(err: unknown) {
  toast(err instanceof Error ? err.message : "Something went wrong.");
}

/** Lets a signed-in user add private repos, after approving what is shared. */
const PrivateWorkPanel = ({ userId }: { userId: string | null }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const queryKey = ["private-work", userId];

  const [selected, setSelected] = useState<number[]>([]);
  const [preview, setPreview] = useState<PrivateWorkPreview | null>(null);

  const statusQuery = useQuery({
    queryKey,
    queryFn: getPrivateWorkStatus,
    enabled: Boolean(userId),
    retry: false,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey });

  const connect = useMutation({
    mutationFn: async (kind: "install" | "authorize") => {
      const urls = await startPrivateWorkConnect();
      window.location.assign(kind === "install" ? urls.installUrl : urls.authorizeUrl);
    },
    onError: showError,
  });

  const callback = useMutation({
    mutationFn: ({ code, state }: { code: string; state: string }) =>
      completePrivateWorkConnect(code, state),
    onSuccess: ({ installed, repoCount }) => {
      setSelected([]);
      setPreview(null);
      if (!installed) {
        toast("The app isn't installed yet. If your company has to approve it, come back after that.");
      } else if (repoCount === 0) {
        toast("No private repos were shared. Use “choose repos on GitHub” to add some.");
      }
    },
    onError: showError,
    onSettled: refresh,
  });

  const createPreview = useMutation({
    mutationFn: previewPrivateWork,
    onSuccess: setPreview,
    onError: showError,
  });

  const approve = useMutation({
    mutationFn: approvePrivateWork,
    onSuccess: ({ accessRemoved }) => {
      setPreview(null);
      setSelected([]);
      toast(
        accessRemoved
          ? "Approved. Tierd no longer has access to your repos."
          : "Approved. Tierd may still have access to some repos. Use “remove access on GitHub” to end it.",
      );
    },
    onError: showError,
    onSettled: refresh,
  });

  const remove = useMutation({
    mutationFn: removePrivateWork,
    onSuccess: ({ accessRemoved }) => {
      setPreview(null);
      setSelected([]);
      toast(
        accessRemoved
          ? "Private work deleted from Tierd."
          : "Private work deleted. Tierd may still have access to some repos. Use “remove access on GitHub” to end it.",
      );
    },
    onError: showError,
    onSettled: refresh,
  });

  // Back from GitHub: take the code out of the address bar, then use it once.
  const completeConnect = callback.mutate;
  useEffect(() => {
    if (!userId) return;
    const params = new URLSearchParams(location.search);
    const state = params.get("state");
    if (!state) return;
    const code = params.get("code");
    navigate({ pathname: location.pathname, hash: "#private-work" }, { replace: true });
    if (!code) {
      toast("GitHub didn't finish connecting. Please try again.");
      return;
    }
    if (handledCodes.has(code)) return;
    handledCodes.add(code);
    completeConnect({ code, state });
  }, [userId, location.search, location.pathname, navigate, completeConnect]);

  const status = statusQuery.data;
  if (userId && !status && statusQuery.isError) {
    return (
      <section id="private-work" className="pb-8">
        <div className="section-container">
          <div className="rounded-[18px] border border-ink-line bg-ink-2 p-5 sm:p-6 space-y-3">
            <h3 className="font-grot font-extrabold text-[22px] sm:text-[26px]">private work</h3>
            <p className={BODY_TEXT}>Couldn't load your private work. Check your connection and try again.</p>
            <button
              type="button"
              disabled={statusQuery.isFetching}
              onClick={() => statusQuery.refetch()}
              className={SECONDARY_BUTTON}
            >
              {statusQuery.isFetching ? "trying..." : "try again"}
            </button>
          </div>
        </div>
      </section>
    );
  }
  if (!userId || !status?.available) return null;

  const busy =
    connect.isPending ||
    callback.isPending ||
    createPreview.isPending ||
    approve.isPending ||
    remove.isPending;

  const toggle = (id: number) =>
    setSelected((current) =>
      current.includes(id) ? current.filter((x) => x !== id) : [...current, id],
    );

  const connectButtons = (
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={busy} onClick={() => connect.mutate("install")} className={PRIMARY_BUTTON}>
        choose repos on GitHub
      </button>
      <button type="button" disabled={busy} onClick={() => connect.mutate("authorize")} className={SECONDARY_BUTTON}>
        already installed? load my repos
      </button>
    </div>
  );

  return (
    <section id="private-work" className="pb-8">
      <div className="section-container">
        <div className="rounded-[18px] border border-ink-line bg-ink-2 p-5 sm:p-6 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-grot font-extrabold text-[22px] sm:text-[26px]">private work</h3>
            <span className="rounded-full border border-cream/25 text-cream font-mono-jb text-[11px] px-3 py-1">
              {status.approved ? "approved" : "optional"}
            </span>
          </div>

          {callback.isPending ? (
            <p className={BODY_TEXT}>Loading your private repos...</p>
          ) : preview ? (
            <>
              <p className={BODY_TEXT}>
                This is everything the AI may receive about {preview.repoNames.join(", ")}. We try to
                remove names, emails and secrets, but check it yourself before you approve.
              </p>
              <EvidenceView evidence={preview.evidence} />
              <p className={BODY_TEXT}>
                By approving, you let Tierd send this summary to its AI provider, and you confirm you
                may share it. For company repos, check your employer's policy first. Tierd then
                uninstalls itself from your personal GitHub account. For company accounts, remove
                access on GitHub.
              </p>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy} onClick={() => approve.mutate(preview.draftId)} className={PRIMARY_BUTTON}>
                  {approve.isPending ? "approving..." : "approve this summary"}
                </button>
                <button type="button" disabled={busy} onClick={() => setPreview(null)} className={SECONDARY_BUTTON}>
                  back
                </button>
              </div>
            </>
          ) : status.repos.length > 0 ? (
            <>
              <p className={BODY_TEXT}>
                Pick up to {status.maxRepos} repos. You'll see exactly what is shared before anything
                goes to the AI.
              </p>
              <div className="max-h-[300px] overflow-y-auto space-y-2">
                {status.repos.map((repo) => {
                  const checked = selected.includes(repo.id);
                  const full = !checked && selected.length >= status.maxRepos;
                  return (
                    <label
                      key={repo.id}
                      className={cn(
                        "flex items-center gap-3 rounded-[12px] border bg-ink/35 px-3 py-2.5 cursor-pointer",
                        checked ? "border-orange" : "border-cream/15",
                        full && "opacity-50 cursor-not-allowed",
                      )}
                    >
                      <input
                        type="checkbox"
                        className="accent-orange"
                        checked={checked}
                        disabled={full || busy}
                        onChange={() => toggle(repo.id)}
                      />
                      <span className="font-grot font-bold text-[14px] break-all">{repo.fullName}</span>
                    </label>
                  );
                })}
              </div>
              <button
                type="button"
                disabled={busy || selected.length === 0}
                onClick={() => createPreview.mutate(selected)}
                className={PRIMARY_BUTTON}
              >
                {createPreview.isPending ? "preparing..." : "preview what's shared"}
              </button>
              <details className={BODY_TEXT}>
                <summary className="cursor-pointer">Missing a repo?</summary>
                <div className="mt-3">{connectButtons}</div>
              </details>
            </>
          ) : status.approved ? (
            <>
              <p className={BODY_TEXT}>
                Approved: {status.approved.repoNames.join(", ")}. This summary is deleted if it isn't
                used by {new Date(status.approved.expiresAt).toLocaleDateString()}.
              </p>
              <details className={BODY_TEXT}>
                <summary className="cursor-pointer">See what you approved</summary>
                <div className="mt-3">
                  <EvidenceView evidence={status.approved.evidence} />
                </div>
              </details>
              <details className={BODY_TEXT}>
                <summary className="cursor-pointer">Change repos</summary>
                <div className="mt-3">{connectButtons}</div>
              </details>
            </>
          ) : status.githubLinked ? (
            <>
              <p className={BODY_TEXT}>
                Is your best work private? Pick the repos yourself on GitHub. Tierd gets read-only
                access and shares a summary with the AI, never your source code, and only after you
                approve it. After that, Tierd removes its own access to your personal account.
              </p>
              {connectButtons}
            </>
          ) : (
            <p className={BODY_TEXT}>Link your GitHub account first to add private repos.</p>
          )}

          {status.githubLinked && (
            <div className="flex flex-wrap items-center gap-4 border-t border-cream/10 pt-4">
              {(status.approved || status.repos.length > 0) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => remove.mutate()}
                  className="font-mono-jb text-[11px] text-orange underline"
                >
                  delete my private work data
                </button>
              )}
              <a
                href="https://github.com/settings/installations"
                target="_blank"
                rel="noreferrer"
                className="font-mono-jb text-[11px] text-cream/75 underline"
              >
                remove access on GitHub
              </a>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

const EvidenceView = ({ evidence }: { evidence: unknown }) => (
  <pre className="max-h-[360px] overflow-auto rounded-[12px] border border-cream/15 bg-ink p-3 font-mono-jb text-[11px] text-cream/85 whitespace-pre-wrap break-words">
    {JSON.stringify(evidence, null, 2)}
  </pre>
);

export default PrivateWorkPanel;
