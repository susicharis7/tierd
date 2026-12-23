import { useQuery } from "@tanstack/react-query";
import { supabase } from "../../lib/supabase";
import { toGithubLink, toWebsiteLink } from "./profileLinks";

const STALE_MS = 60_000;

/** GitHub link from the linked account, website from the profile. Null when not set. */
export function useProfileLinks(profileId: string | null | undefined) {
  return useQuery({
    queryKey: ["profile-links", profileId ?? null] as const,
    queryFn: async () => {
      const [account, profile] = await Promise.all([
        supabase
          .from("profile_external_accounts")
          .select("account_handle")
          .eq("profile_id", profileId!)
          .eq("provider", "github")
          .maybeSingle(),
        supabase.from("profiles").select("website_url").eq("id", profileId!).maybeSingle(),
      ]);
      if (account.error) throw account.error;
      if (profile.error) throw profile.error;
      return {
        github: toGithubLink(account.data?.account_handle),
        website: toWebsiteLink(profile.data?.website_url),
      };
    },
    enabled: Boolean(profileId),
    staleTime: STALE_MS,
  });
}
