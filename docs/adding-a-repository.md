# Adding a Repository to the RFC Reviewer

This guide explains how a repository administrator connects another GitHub repository to an existing RFC Reviewer deployment. One hosted instance can serve multiple public and private RFC repositories through the server-side `ALLOWED_REPOS` registry.

## Prerequisites

Before you start, check that you have:

- Admin access to the target GitHub repository (or organization owner access to install a GitHub App).
- Access to update environment variables on the hosted RFC Reviewer service (for example, Cloud Run).
- The name of the directory in your repository that holds RFC Markdown files (such as `rfcs` or `rfc`).

## Step 1: Install the GitHub App on your repository

The RFC Reviewer uses a GitHub App to authenticate users via OAuth and, for public repositories with anonymous browsing enabled, to mint read-only installation tokens.

1. Check that the GitHub App allows installation on your organization. If another organization owns the app, its owner must enable **Any account** under **Settings > Developer settings > GitHub Apps > [App Name] > Advanced > Make public**.
2. Open the installation page for the GitHub App and select your organization or account.
3. Choose **Only select repositories** and pick your RFC repository.
4. Check that the repository permissions match what the app needs:
   - **Contents**: Read and write (reading RFC files and committing accepted suggestions).
   - **Pull requests**: Read and write (reading diffs, posting inline review threads, replying, resolving, and submitting approvals).
   - **Issues**: Read and write (posting anchored fallback comments when a selection falls outside a PR diff hunk).
   - **Metadata**: Read-only (required by GitHub).
5. Save the installation.

For a public repository with anonymous browsing (`publicReads: true`), copy the numeric installation ID from the browser URL after saving. For example, `https://github.com/organizations/<org>/settings/installations/12345678` gives `installationId: 12345678`. With `installationId: null`, signed-in users browse with their own GitHub OAuth token. Unauthenticated requests get HTTP 401, even with `publicReads: true`.

## Step 2: Check repository structure and optional files

The RFC Reviewer works out of the box on any GitHub repository that stores Markdown proposals in a folder. No extra files are required to read or comment on pull requests.

You can optionally add these files for extra features:

- An RFC index file (such as `rfcs/index.json`) if you want fast directory listing with metadata and archived thread counts. When `indexPath` is `null`, the proxy lists Markdown files in `rfcDir` directly through a GraphQL `HEAD:<rfcDir>` tree query.
- A reviewers file (such as `.github/rfc-reviewers.json`) if you want to promote additional GitHub handles to the default-expanded reviewer tier alongside `OWNER`, `MEMBER`, and `COLLABORATOR` users. Set `reviewersPath` to `null` if you do not need extra handles.
- Optional CI workflows copied from `.github/workflows/`. Use `rfc_lint.yml` for frontmatter checks, `sync_pr_approvals.yml` to update PR approval tables, and `archive_comments.yml` to archive merged PR threads.

## Step 3: Register the repository in `ALLOWED_REPOS`

The proxy rejects requests for any repository not listed in the `ALLOWED_REPOS` JSON environment variable. Each entry in the array supports the following fields:

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `owner` | string | Yes | GitHub organization or user name (for example, `flutter`). |
| `name` | string | Yes | GitHub repository name (for example, `rfc`). |
| `displayName` | string | No | Title shown in the top app bar and browser tab (for example, `Flutter RFCs`). If omitted, the app derives a title from `owner` and `name`. |
| `rfcDir` | string | Yes | Repository-relative folder containing RFC Markdown files (for example, `rfcs` or `rfc`). Leading and trailing slashes are stripped. |
| `publicReads` | boolean | Yes | Set `true` to allow unauthenticated reads and CDN caching on a public repo. Set `false` for private repos so every request requires a signed-in session and uses `Cache-Control: private, no-store`. |
| `installationId` | number or `null` | Yes | Numeric GitHub App installation ID for unauthenticated reads on public repos, or `null`. |
| `indexPath` | string or `null` | Yes | Path to the generated `index.json` file, or `null` to list `rfcDir` via the GitHub API. |
| `reviewersPath` | string or `null` | Yes | Path to `.github/rfc-reviewers.json`, or `null` to rely only on GitHub repository roles. |
| `isDefault` | boolean | No | Set `true` on one repository to serve it at `/` without a `/<owner>/<name>` URL prefix. |

### Example `ALLOWED_REPOS` value

```json
[
  {
    "owner": "a2ui-project",
    "name": "rfc",
    "displayName": "A2UI RFCs",
    "rfcDir": "rfcs",
    "publicReads": false,
    "installationId": null,
    "indexPath": "rfcs/index.json",
    "reviewersPath": ".github/rfc-reviewers.json",
    "isDefault": true
  },
  {
    "owner": "flutter",
    "name": "rfc",
    "displayName": "Flutter RFCs",
    "rfcDir": "rfc",
    "publicReads": true,
    "installationId": 12345678,
    "indexPath": null,
    "reviewersPath": null
  }
]
```

### Apply the configuration

For a Cloud Run deployment, use a custom delimiter such as `^@^` so commas inside the JSON array are not treated as separate environment variables:

```bash
ALLOWED_REPOS_JSON='[{"owner":"a2ui-project","name":"rfc","displayName":"A2UI RFCs","rfcDir":"rfcs","publicReads":false,"installationId":null,"indexPath":"rfcs/index.json","reviewersPath":".github/rfc-reviewers.json","isDefault":true},{"owner":"flutter","name":"rfc","displayName":"Flutter RFCs","rfcDir":"rfc","publicReads":true,"installationId":12345678,"indexPath":null,"reviewersPath":null}]'

gcloud run services update <SERVICE_NAME> \
  --project=<GCP_PROJECT> \
  --region=<REGION> \
  --update-env-vars="^@^ALLOWED_REPOS=${ALLOWED_REPOS_JSON}"
```

For local development, export `ALLOWED_REPOS` in your shell before starting `node proxy/dist/proxy/src/index.js`.

## Optional: Enable live PR updates via webhooks

To push GitHub PR comments, reviews, thread resolutions, and new commits to open reviewer tabs without manual reloads:

1. In the GitHub App settings under **Webhook**, enable webhooks and set a strong webhook secret.
2. Subscribe the GitHub App to these events:
   - **Pull request review comment**
   - **Pull request review**
   - **Pull request review thread**
   - **Issue comment**
   - **Pull request**
3. Set `GITHUB_WEBHOOK_SECRET` on the webhook receiver service to the same secret.
4. If the main RFC Reviewer service runs behind Identity-Aware Proxy (IAP), deploy the same container image as a second unauthenticated service with `WEBHOOK_ONLY=true` and point it at the same `FIRESTORE_DATABASE_ID`. In `WEBHOOK_ONLY` mode, the service exposes only `GET /healthz` and `POST /api/webhook`, verifies `X-Hub-Signature-256`, filters events against `ALLOWED_REPOS`, and writes revision stamps to Firestore so the IAP-protected service can fan them out to open browsers over Server-Sent Events (`/api/events`).

## Step 4: Check access

Once the new revision is serving traffic, check the following:

1. Open the app in your browser. When `ALLOWED_REPOS` lists two or more accessible repositories, a switcher dropdown appears in the top bar next to the logo.
2. Select your repository from the dropdown, or open `/<owner>/<name>/` directly.
3. Check that the top bar title updates to your `displayName` (or derived repo title) and open RFC pull requests appear in the directory.
4. Open a pull request at `/<owner>/<name>/pr/<number>` and post a test inline comment, reply, and resolution.

## Troubleshooting

- **HTTP 404 (`Repository not allowlisted`)**: Check that `owner` and `name` in `ALLOWED_REPOS` match the GitHub URL and that the JSON array parsed cleanly on startup.
- **HTTP 401 or redirect loop on a private repo**: Check that `publicReads` is `false` and the user has read access on GitHub. Also check that the GitHub App is installed on that repository.
- **Open PRs do not appear in the directory**: The directory filters pull requests to those that modify a Markdown file under `rfcDir`. Check that `rfcDir` matches the folder name in your repository.
- **Review request fails with HTTP 422**: GitHub only allows requesting reviews from users who have write or triage access to the repository. Add the reviewer as a repository collaborator or team member on GitHub first.
