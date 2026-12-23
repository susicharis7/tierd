# GitHub App: private repos

Lets a user add private repos to their AI analysis. The section on Get Verified
stays hidden until the app is configured.

The approved summary is used by the evaluation (see [TIERS.md](TIERS.md), "AI
review").

## Create the app

Make one app per environment (local, production).

1. GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Fill in:

   | Setting | Value |
   | --- | --- |
   | Name | e.g. `Tierd Dev` |
   | Homepage URL | your site, or `http://localhost:5173` |
   | Callback URL | `http://localhost:5173/get-verified` (production: `https://<domain>/get-verified`) |
   | Expire user authorization tokens | on |
   | Request user authorization (OAuth) during installation | **on** |
   | Webhook → Active | **off** |
   | Repository permissions → Contents | **Read-only** |
   | Repository permissions → Metadata | Read-only (set automatically) |
   | Where can this app be installed | **Any account** (needed for other users) |

   Leave every other permission at "No access".
3. After creating it, generate a **client secret** and a **private key** (`.pem`).
4. Encode the key on one line: `base64 -i path/to/key.pem | tr -d '\n' | pbcopy`
5. Fill in `backend/.env`:

   ```
   GITHUB_APP_ID=
   GITHUB_APP_SLUG=          # the last part of github.com/apps/<slug>
   GITHUB_APP_CLIENT_ID=
   GITHUB_APP_CLIENT_SECRET=
   GITHUB_APP_PRIVATE_KEY=   # output of step 4
   ```
6. Run `supabase/037_private_work_evidence.sql` in the Supabase SQL editor.
7. Restart the backend.

## How it works

1. The user picks repos on GitHub and comes back with a one-time code.
2. The backend checks that the request was started by the same Tierd user, and
   that the GitHub account is the one linked to their profile.
3. It lists private repos using the **user's own** token, so members of an
   organization only see repos they can already open. The token is then revoked.
4. The user picks up to 5. The backend reads them with a token limited to those
   repos, and revokes it.
5. The user sees the exact summary and approves it. Only that saved summary may
   be sent to the AI.
6. The app uninstalls itself from the user's **personal** account, which ends all
   access. If they never approve, a cleanup in the backend does this about an
   hour after they stop. It runs every 10 minutes while the server is up.

Company (organization) installations are never removed automatically, because
colleagues may use them. Those users get a "remove access on GitHub" link.

Use a separate GitHub App for each environment: the cleanup only knows about
users in its own database, and would uninstall the app for everyone else's.

## What is stored

| Data | Kept for |
| --- | --- |
| Names of repos the user can pick from | 1 hour, or until they approve |
| Unapproved preview | 1 hour |
| Approved summary and the repos' names | Until the evaluation completes, at most 30 days |

The evaluation result, which only its owner can read, keeps the AI's comments
about "private-1" and so on. Expired rows are ignored at once and deleted the next time anyone connects.
Users can delete their data at any time. Tokens and source code are never stored.

## Limits

- GitHub's Contents permission technically allows reading source code. Our query
  only reads the README, top-level file names, workflow file names, languages and
  the developer's own commit messages with line counts.
- Removing names, emails and secrets is best effort, which is why the user
  reviews the summary.
- Organizations may need to approve the app before members can use it.
- Commits count only if their email is linked to the user's GitHub account.
