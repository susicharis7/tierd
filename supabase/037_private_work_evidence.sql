-- 037_private_work_evidence.sql
-- Private repositories in the AI analysis, through a read-only GitHub App.
-- See docs/GITHUB_APP.md.
--
-- Both tables are backend-only: RLS is on and there are no client policies.
-- No GitHub tokens are stored.

-- Private repos a user may pick from. Filled when they connect the app and
-- removed when they approve a summary, disconnect, or the rows expire.
create table if not exists public.github_app_repo_options (
  profile_id uuid not null references public.profiles(id) on delete cascade,
  repo_id bigint not null,
  installation_id bigint not null,
  full_name text not null,
  pushed_at timestamptz,
  github_login text not null,
  github_node_id text not null,
  expires_at timestamptz not null,
  primary key (profile_id, repo_id)
);

create index if not exists idx_github_app_repo_options_expires
  on public.github_app_repo_options (expires_at);

alter table public.github_app_repo_options enable row level security;

-- The summary of the picked repos. A draft is what the user previews. Once
-- approved, this exact JSON is the only private-repo data the AI may receive.
create table if not exists public.private_work_evidence (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid not null references public.profiles(id) on delete cascade,
  status text not null check (status in ('draft', 'approved')),
  evidence jsonb not null,
  -- Real names, shown only to the owner. The evidence itself uses aliases.
  repo_names text[] not null,
  created_at timestamptz not null default now(),
  approved_at timestamptz,
  expires_at timestamptz not null,
  unique (profile_id, status)
);

create index if not exists idx_private_work_evidence_expires
  on public.private_work_evidence (expires_at);

alter table public.private_work_evidence enable row level security;

revoke all on public.github_app_repo_options from anon, authenticated;
revoke all on public.private_work_evidence from anon, authenticated;
grant all on public.github_app_repo_options to service_role;
grant all on public.private_work_evidence to service_role;

-- Swap the approved summary in one transaction, so a failure can't leave the
-- user with neither the old nor the new one.
create or replace function public.approve_private_work_evidence(
  p_profile_id uuid,
  p_draft_id uuid,
  p_expires_at timestamptz
)
returns boolean
language plpgsql
set search_path = public
as $$
begin
  perform 1
  from public.private_work_evidence
  where id = p_draft_id
    and profile_id = p_profile_id
    and status = 'draft'
    and expires_at > now()
  for update;

  if not found then
    return false;
  end if;

  delete from public.private_work_evidence
  where profile_id = p_profile_id and status = 'approved';

  update public.private_work_evidence
     set status = 'approved',
         approved_at = now(),
         expires_at = p_expires_at
   where id = p_draft_id;

  delete from public.github_app_repo_options
  where profile_id = p_profile_id;

  return true;
end;
$$;

revoke all on function public.approve_private_work_evidence(uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.approve_private_work_evidence(uuid, uuid, timestamptz)
  to service_role;
