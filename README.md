# OpenAI sessions provider

An [Agent Sessions](https://github.com/kaperkunde/common-public/tree/main/packages/agent-sessions)
provider with an OpenAI **managed Codex Cloud** backend, using the shared
Agent Sessions 0.2.0 library. It serves:

- **MCP** (Streamable HTTP) at `/mcp`, the way PCP and Kaido use it: one tool
  per job, so reads and writes are gated apart.
- **A2A 1.0** JSON-RPC at `/a2a`, with the
  coding sessions v1 extension (`urn:kaperkunde:a2a:coding-sessions:v1`)
  and an agent card at `/.well-known/agent-card.json`.

Both are behind the same bearer token and share one session store.

## MCP tools

| Tool | Tier | What Codex does |
| --- | --- | --- |
| `provider_info` | read | `codex_cloud`; capabilities `environments`, `usage.plan`, `rename`, `signin`; `extra_repos` limit 0 |
| `list_sessions` | read | Only sessions started through this service |
| `get_session` | read | Last observed, not a live Cloud poll; `branch` is the branch the session pushed, looked up on GitHub ([below](#the-branch-a-session-pushed)) |
| `session_status` | read | State, events and replies of those sessions |
| `plan_usage` | read | Included ChatGPT quota windows (5-hour and weekly), when verified from official account rate-limit RPC; no paid credit fallback |
| `list_environments` | read | Saved environment bindings plus the default GitHub project option |
| `login_status` | read | Whether the CLI's ChatGPT login is there |
| `start_session` | write | One repository, saved environment or default Cloud project; `connectors` only `false` |
| `send_message` | write | Only once the previous turn is confirmed complete |
| `interrupt_session` | write | Always `acknowledged: false`: Codex Cloud cannot cancel |
| `rename_session` | write | The title this service keeps and lists; the thread's name in Codex Cloud stays |
| `login_start` | write | Starts `codex login` and answers its address |
| `login_finish` | write | Takes the address the browser ended on |

A native prompt ends the CLI's turn: the state is `needs_answer` for a
question and `needs_permission` for an approval (read from the CLI's words,
which have not been checked against a real Cloud prompt), with a
`pending_note`. Nothing is answered from here.

### The branch a session pushed

Codex Cloud checkouts all start on a branch called `work`, and its CLI has no
option for another. So a start adds a note to the task that gives the session a
branch of its own, `codex/<session id>`. `get_session` answers that name as
`branch` once GitHub shows it, and `null` until then: never the branch the
session started from. It looks when no turn runs, first in public, then with
`SESSIONS_GITHUB_TOKEN`; the CLI's events do not show pushes.

`null` therefore also covers what cannot be seen: a private repository without
that token, a push to another branch that the task named, or a session started
before this existed. With only **Metadata: read** a private push is seen
through the repository's events, which GitHub can publish minutes to hours
late; adding **Contents: read** to the token shows it at once.

## Signing in

In PCP, the service's sign-in page runs `login_start` and `login_finish`
([docs/pcp-service.yaml](docs/pcp-service.yaml)). ChatGPT redirects to
`http://localhost:1455/auth/callback`, which the owner's browser cannot reach:
the owner copies that address and pastes it, and the service hands it to the
waiting CLI on the container's own loopback. This has been tested against a
fake CLI only. The SSH port-forward below is the fallback.

**Status:** the shared protocol conformance tests, MCP transport, subprocess
fixtures and container entrypoint are covered. Live managed Cloud start/resume
and native prompts still need verification on a signed-in Business workspace.
No Platform API requests or API-key fallback are used. This is a private,
single-operator service even though the source and build can be published.

## Runtime and billing boundary

Node 24+. Requires the official Codex CLI **0.180.0** (or
a verified compatible version), a separate authorized ChatGPT login in a
dedicated CODEX_HOME, and an operator-verified mapping of saved Cloud
environments to repositories and branches.

- CLI commands are constructed as argument arrays, not shell interpolation:
  codex exec --cloud --env SAVED_ENV --json - ; and
  codex exec resume --cloud --json THREAD_UUID - .
- Omit branch to let Codex provision a GitHub repository in the default Cloud environment; explicit branches still require an exact saved environment
  mapping (including requested repo and branch). The default path uses only a temporary empty Git directory with a credential-free origin; no local source clone. The remote service chooses the repository default branch. For an explicit branch without a saved mapping, GitHub's default branch must match exactly: first by the public HEAD (credential-free HTTPS, strict timeout, no redirects), then, for a private repository, by GitHub's repository metadata read with the optional SESSIONS_GITHUB_TOKEN. A default that could not be verified and a branch that is not the default are refused, each with its own reason; a caller's word is never taken for it. Default selection is not branch-pinned, so verify remote checkout before broader automatic use. The MCP path requires the shared protocol release that preserves omitted branches.
- The child process gets an allowlisted environment and an explicit
  CODEX_HOME. API keys, access/workload tokens and unrelated connector
  credentials are not forwarded. A separate codex login status must
  positively report a ChatGPT login before every create/resume.
- There is **no** fallback to local exec, a local development pod, an API-key
  path or the OpenAI API. A ChatGPT plan can still have workspace-credit
  overage; confirm the workspace's allowance and spend controls before
  turning on the service. This draft cannot query or enforce its cloud
  allowance.
- Native approvals/questions cause the CLI to exit. The provider reports
  INPUT_REQUIRED and never auto-answers or retries; use native Codex Cloud.
  A local timeout/disconnect is not proof remote work was cancelled.

Sources: [Cloud exec implementation PR #65586](https://github.com/openai/codex/pull/65586)
and installed official CLI 0.180.0 help. The source PR used --cloud-env;
the verified installed 0.180.0 CLI actually exposes --env, and resume by
UUID. The implementation uses the verified latter syntax. See also
[Codex workspace access-token documentation](https://learn.chatgpt.com/docs/enterprise/access-tokens)
for local app-server access (not assumed to support Cloud lifecycle) and
[Business spend controls](https://help.openai.com/en/articles/20001155-managing-credits-and-spend-controls-in-chatgpt-business).

## Usage

1. On a suitable authorized dev box, install/verify Codex CLI 0.180.0.
   Use the official supported ChatGPT browser sign-in, or device code only
   where enabled by workspace policy. Use a provider-dedicated
   CODEX_HOME; never copy a token from another account or read raw auth
   files. Confirm login status. Do not supply an API key.
2. In native Codex Cloud, select/create the saved environment and verify
   repository and branch bindings. Manually allowlist only those environments
   the service is permitted to use. Copy config.example.json into a private
   config.local.json and replace placeholders.
3. Set SESSIONS_CONFIG=/absolute/path/config.local.json and
   MCP_AUTH_TOKEN (or the older A2A_TOKEN) from a secure secret source, then npm start. Bind loopback
   by default. An authenticated trusted gateway and TLS would be needed for
   remote use. One process controls one state file; no concurrent writers.
4. Fetch agent card without credentials; all POSTs to /a2a require
   bearer authorization. Example JSON-RPC body:

    {
      "jsonrpc": "2.0",
      "id": 1,
      "method": "SendMessage",
      "params": {
        "message": {
          "messageId": "unique-client-message-id",
          "role": "ROLE_USER",
          "parts": [{"text": "Read the README and summarize it without making edits."}],
          "metadata": {
            "urn:kaperkunde:a2a:coding-sessions:v1": {
              "repo": "owner/repo",
              "branch": "main",
              "environmentId": "saved_cloud_environment_id"
            }
          }
        },
        "configuration": {"returnImmediately": true}
      }
    }

Pass A2A-Version: 1.0 and poll GetTask or consume SendStreamingMessage /
SubscribeToTask SSE. Resume only a confirmed completed turn by sending a new
message with the returned contextId, and omit repo/environment metadata.
If repository is absent, SendMessage holds the request and asks for
owner/name[@branch]. Signed-out preflight holds a request without
submitting; sign in using the approved workspace then resend.

## Bazzite container packaging

The repository's CI runs fixtures and verifies the real nonroot
container entrypoint before publishing a commit-tagged GHCR image. Deploy the
published **digest**, not a mutable tag. It bundles official CLI 0.180.0 via
an integrity-locked npm dependency, and runs as the nonroot `node` user.
No PAT (but the optional read-only `SESSIONS_GITHUB_TOKEN` below), personal credentials, workspace tokens, or API keys belong in CI,
the Docker image, or normal provider environment variables.

PCP service proposal:

- One persistent named volume mounted at `/data`, dedicated to this service.
  It contains `codex/` (CLI-managed private OAuth identity), `state/` (tasks),
  and `config.json` (nonsecret operator-configured saved environment map).
  Do not read, retrieve, or copy raw OAuth cache contents.
- Container port **8080/TCP** for API, health path **/health**. Publish to
  Bazzite **127.0.0.1 only**; PCP's private SSH transport reaches it. The
  service deliberately listens on its container interface to support this
  loopback publish. Never publish to a LAN/public address. Optional
  `SESSIONS_PUBLIC_URL` configures the A2A agent card's actual private URL.
- Container port **1456/TCP** is needed only for the fallback sign-in below:
  a temporary callback forwarder to the CLI's loopback OAuth callback on 1455,
  inactive except while the operator runs the login helper; publish it to
  **127.0.0.1 only**. It logs no traffic.
- Set `MCP_AUTH_TOKEN` (or `A2A_TOKEN`) to an independently generated
  PCP-managed transport bearer (at least 32 characters). It is **not** an
  OpenAI credential. PCP registers `/mcp` with it. `/openapi.json` (A2A as one
  API operation) and `/auth/status` remain for older setups.
- `SESSIONS_ENVIRONMENTS_JSON` is a nonsecret JSON array, e.g.
  `[{"id":"saved_cloud_environment_id","repo":"owner/repo","branch":"main"}]`.
  For account-qualified native IDs, use a common-protocol-safe alias as id and
  the exact full saved Cloud configuration ID as nativeId (optional, defaults to id).
  When set, it is the allowlist; otherwise `/data/config.json` is (empty at
  first: no work can be submitted until a verified mapping is configured).
- `SESSIONS_GITHUB_TOKEN` is an optional secret: a fine-grained GitHub token with
  only **Metadata: read**, limited to the repositories sessions may use. With it,
  a start may name a private repository's default branch without a saved
  environment, and `get_session` can see that a session pushed its branch there
  (at once with **Contents: read** too, which is optional). It is sent only to `api.github.com`, only after the public lookup
  failed, and is never passed to Codex or git, stored, logged or returned. It
  gives Codex Cloud no access: that is the workspace's own GitHub connection.
  Without it, leave the branch out to start on a private repository's default.
- The service is single-instance (one writer). Keep its volume through
  image upgrades. An ordinary OpenAI sign-in persists across restarts.

### OAuth on a host (owner's trusted terminal; no device-code/PAT needed)

After the service has been installed securely, use the actual published
host port for container port 1456 (the service's port mapping reports it).
On the Mac, in a terminal, open a trusted SSH connection with forwarding:

```sh
ssh -L 1455:127.0.0.1:<published_1456_host_port> <ssh-user>@<ssh-host>
```

In that authenticated SSH session, run as the container's service user:

```sh
sudo podman exec -it -u node <actual_container_name> node /app/src/login.mjs
```

The service may use Docker instead of Podman on another host; substitute
the host's actual container engine. Open the official URL printed by Codex
in the Mac's **normal external browser**, select the authorized Business
workspace, and finish sign-in. The browser's localhost:1455 callback
travels via SSH to the temporary container relay and the CLI itself.
The login helper exits and closes the relay when the CLI returns. Close
the SSH connection when done; leave the service and its named volume up.
Never send a callback URL, auth file, token value or credential in chat or to
an assistant. For PCP sign-in, paste the callback directly into the owner-only
external PCP sign-in screen; the SSH fallback does not require pasting it.
The host/operator can check login state from the dedicated volume with:

```sh
sudo podman exec -it -u node <actual_container_name> codex login status
```

The provider's authenticated GET /auth/status offers a safer redacted
machine-readable check. A successful OAuth status establishes sign-in,
not exact billing allowance or Cloud environment access; verify the
Business workspace spending controls and use one harmless managed Cloud
task in a chosen saved environment. A normal subsequent CLI invocation
can refresh its own OAuth login. Never fall back to API key or local exec.

## Limitations

No prompt answering, side questions, archive, compact, commands,
models or token usage: Codex Cloud's CLI offers none of them, so the tools are not
served and the A2A methods answer method-not-found. Environments cannot be
read or changed. Sessions and events are only what this service observed
while the CLI was attached.

A rename changes only the title kept here, the one `start_session` set. Codex
Cloud itself can rename a thread, but in CLI 0.180.0 only the interactive UI
sends that: `exec` has no option for it, and `app-server` refuses `--cloud`.

### Environment provisioning design

Provider-neutral clients should negotiate capabilities before environment
inspection or modification. A future adapter can expose a requirements
descriptor (repository, branch, runtime packages/toolchain, network/secret
policy and setup script), inspect actual state, preview create/update changes,
then apply only an explicitly approved requirements diff. Stable environment
IDs, capability-specific schema/version, idempotency, exact-input approval
checks, and post-mutation verification belong in the adapter contract.
No secret contents in metadata, preview or logs; pass authorized secret
references through the provider's documented mechanism. A provider with
only saved-environment IDs must return unsupported for create/update, not
fabricate results or invoke undocumented endpoints. PCP #344 tracks a
common cross-provider environment management extension.

## Identity, retry and state

The local UUID is the session/context ID; the official Cloud UUID is
returned as metadata[extension].start.threadId. Each task is one turn:
sessionId:seq-of-previous-turn-end (first sequence zero). The store
writes the context, task, exact request hash and observed user/assistant/result
events before/while running. Repeated identical messages do not submit
twice. State file and directory use private permissions; keep backups private
because requested work, replies and repository identifiers are persisted.
The draft does not store raw CLI stderr, tool events or credential contents.

On a restart while submission/completion was uncertain, the task remains
INPUT_REQUIRED and is never restarted automatically. A preflight auth
failure can be retried after sign-in; an ambiguous start cannot. Native
input-required and uncertain turns remain locked to further automatic
work; inspect and resolve the native thread manually. A later adapter should
offer documented read/reconcile to resume these safely; this one cannot.
There is no pretend native history enumeration or invented native URL:
the generic Codex Cloud address and exact thread ID are given separately.

## Verification

Run npm ci, then npm test. It runs the Agent Sessions conformance suite over a
fake Codex CLI, the MCP door and the sign-in, and exercises both direct injected fake CLI and a fixture
executable through actual subprocess/JSONL/stdin, auth gating and deduplication,
A2A HTTP/SSE/status, start/resume, sign-in retry, uncertain submission,
native approval, missing reply and restart behavior. No network request is
made other than a loopback test HTTP server.

### Authorized real smoke test (not run)

- On a signed-in authorized dev box, verify official CLI version and
  positive ChatGPT login. Confirm actual Business workspace entitlement and
  spending limits; don't test if overage is unclear.
- Select an isolated saved Cloud environment, verify repo and branch in
  native UI, and start one harmless read-only prompt. Confirm a UUID,
  JSONL reply and terminal state; compare actual Cloud UI history.
- Resume exact UUID with a second harmless no-change prompt; stop the
  provider and restart, verify same context and history. Repeat identical
  message and confirm no duplicate native turn. Check --env and native
  history event formats against this adapter; correct fixture assumptions
  where they differ.
- Separately verify actual native input-required behavior with an approved
  harmless prompt; never auto-answer. Reconcile native status before
  sending more work, never treat CLI termination as a remote cancellation.
- Establish whether documented account/rate-limit methods can see managed
  Cloud usage on the same workspace (versus local app-server usage). Until
  verified, do not advertise usage or build billing/routing logic.
- After these tests, mark the live provider verified and enable authorized
  workload routing. Do not claim unsupported capabilities.

## Auth follow-up: workspace personal access token research (not tested)

The current published [access token documentation](https://learn.chatgpt.com/docs/enterprise/access-tokens)
promises Business/Enterprise access tokens for **local** Codex automation. It
does not expressly promise managed Cloud lifecycle access. However, the
official **0.180.0** source confirms that the native Cloud client locally
accepts ChatGPT personal access token identity:

- [Cloud auth](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server-client/src/cloud_backend/auth.rs)
  loads auth with API-key environment selection disabled, requires
  ChatGPT auth and a selected account, and explicitly accounts for personal
  access tokens in token continuity checks.
- [Auth modes](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/protocol/src/auth.rs)
  treats PersonalAccessToken as an authenticated ChatGPT account, unlike
  generic AgentIdentity, API key, or workload identity.
- [Credential routing](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/login/src/auth/manager.rs)
  loads the PAT through the normal guarded credential path, gets its
  workspace account ID, and supplies its bearer authentication.
- [CLI login status](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/cli/src/login.rs)
  distinguishes a personal access token from generic access-token identity.
  A generic agent identity token is not proven to work with Cloud.

**What this establishes:** the installed client accepts a personal token
through its local Cloud auth gate. It does not establish that the managed
Cloud service will accept a given token/scope, authorize a given saved
environment, or charge against the intended included allowance. Do not treat
it as a production route until an explicitly authorized smoke test confirms
those things.

### Supported next sign-in options

1. **Keep OAuth as the proven Cloud route.** Workspace owner may approve
   enabling the exact setting for CLI device-code authentication in
   [Permissions & roles](https://chatgpt.com/admin/permissions), under Codex
   Local / Codex and Work Local. This is separate from remote-device control.
   See the [headless authentication guide](https://learn.chatgpt.com/docs/auth#login-on-headless-devices).
   Only with the workspace setting enabled, use the normal device-code flow.
   Do not share device codes outside the official flow.
2. **Short-lived personal token smoke test.** If the workspace permits
   personal token creation and the owner explicitly approves testing managed
   Cloud with one, use the [workspace token page](https://chatgpt.com/admin/access-tokens).
   Select Codex scope only and the shortest practical expiry. Use the
   official CLI login --with-access-token stdin mechanism in an isolated
   provider credential home, with the secret read from an approved secret
   manager by the operator. Confirm that login status reports a **personal
   access token**, not generic agent identity or API key. Never send the
   value through a chat message, log, command argument, or artifact.
   Production draft authentication deliberately remains ChatGPT OAuth-only
   until this test establishes actual backend support. Test against one
   explicitly verified saved Cloud environment and a harmless read-only
   prompt, after confirming workspace spending limits; revoke the test
   token when done. Do not use any metered Platform fallback.
3. **Authorized dev box with same-browser callback.** On an existing approved
   host reachable via SSH, OpenAI documents forwarding localhost 1455 over
   the SSH connection, running the ordinary CLI browser sign-in in that
   shell, and completing the sign-in in the local browser. See the [dev box
   guide](https://learn.chatgpt.com/docs/environments/dev-box). The callback
   is loopback-only, not a public endpoint. The Dot Cloud computer has no
   approved SSH/dev-box route available in the tested setup; its separate
   browser blocked the loopback redirect. Do not bypass that restriction,
   copy another client's auth cache, or extract saved tokens.

No auth attempt, token creation, secret reading, Cloud run, or paid use was
performed during this research.

### Included usage admission

Before each initial or resumed Cloud turn, the shared provider reads official ChatGPT account rate limits. Missing, ambiguous, stale, supplemental-credit or exhausted quota is refused before Cloud submission. A full window remains visible in plan_usage but is not admissible. A refusal is never replayed automatically; a fresh explicit follow-up may proceed after quota recovers. This is a local preflight, not an atomic billing guarantee: set workspace spend controls appropriately. No paid API or key fallback.
