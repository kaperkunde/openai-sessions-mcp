# OpenAI sessions provider

An [Agent Sessions](https://github.com/kaperkunde/common-public/tree/main/packages/agent-sessions)
provider with an OpenAI **managed Codex Cloud** backend, using the shared
Agent Sessions 0.7.0 library. It serves:

- **MCP** (Streamable HTTP) at `/mcp`, the way PCP and Kaido use it: one tool
  per job, so reads and writes are gated apart.
- **A2A 1.0** JSON-RPC at `/a2a`, with the
  coding sessions v1 extension (`urn:kaperkunde:a2a:coding-sessions:v1`)
  and an agent card at `/.well-known/agent-card.json`.

Both are behind the same bearer token and share one session store.

## MCP tools

| Tool | Tier | What Codex does |
| --- | --- | --- |
| `provider_info` | read | `codex_cloud`; capabilities `environments`, `environments.create`, `usage.plan`, `rename`, `signin`, `optional_repo`; limits `extra_repos` 0 and `environment_repos` 10 |
| `list_sessions` | read | Only sessions started through this service |
| `get_session` | read | Last observed, not a live Cloud poll; `branch` is the branch the session pushed, compared on GitHub ([below](#the-branch-a-session-pushed)) |
| `session_status` | read | State, events and replies of those sessions |
| `plan_usage` | read | Included ChatGPT quota windows (5-hour and weekly), when verified from official account rate-limit RPC; no paid credit fallback |
| `list_environments` | read | Saved environment bindings, the default GitHub project option, those made here and the account's own saved ones |
| `create_environment` | write, suggested **ask** | A new environment that reaches only the hosts named, published at once ([below](#environments-made-here)) |
| `set_environment_hosts` | write, suggested **ask** | Replaces the hosts of one made here, and publishes it again |
| `login_status` | read | Whether the CLI's ChatGPT login is there |
| `start_session` | write | One repository, saved environment or default Cloud project, or [no repository](#repositories-and-branches); `connectors` only `false` |
| `send_message` | write | Only once the previous turn is confirmed complete, [lost](#turns-this-service-lost), or [stopped by a usage limit](#after-a-usage-limit) |
| `interrupt_session` | write | Always `acknowledged: false`: Codex Cloud cannot cancel. A session stopped by a usage limit is then not [woken](#after-a-usage-limit) |
| `rename_session` | write | The title this service keeps and lists; the thread's name in Codex Cloud stays |
| `login_start` | write | Starts `codex login` and answers its address |
| `login_finish` | write | Takes the address the browser ended on |
| `setup_status` | read | `ready`, `setup_required` (the owner's sign-in), `limited` (the account's allowance) or `unavailable`, and what to do next |

A native prompt ends the CLI's turn: the state is `needs_answer` for a
question and `needs_permission` for an approval (read from the CLI's words,
which have not been checked against a real Cloud prompt), with a
`pending_note`. Nothing is answered from here.

### The branch a session pushed

Codex Cloud checkouts all start on a branch called `work`, and its CLI has no
option for another. So a start adds a note to the task that gives the session a
branch of its own, `codex/<session id>`. When no turn runs, `get_session` looks
for it on GitHub and compares it with the branch the session started from, as
that was at the start and as it is now. The CLI's events do not show pushes.

| What GitHub shows | `branch` | `pending_note` |
| --- | --- | --- |
| The branch, with changes | its name | nothing of it |
| No such branch, or one without changes | `null` | nothing of it |
| The branch, but not what is on it, or changes that are all in the start branch by now | its name | that the change is not verified |
| Nothing, to a token that may see it late or never | `null` | that it is not known, and the name to look for |
| No answer, or a private repository without a token | `null` | the same |

So `null` means that nothing was pushed only when `pending_note` says nothing
of the push: otherwise look for the branch before repeating the work. `branch`
is never the one the session started from. A push to another branch that the
task named is not seen, nor one of a session from before this existed.

The lookup is public first, then with `SESSIONS_GITHUB_TOKEN`. **Metadata:
read** is enough to see that a private branch was pushed, through the
repository's events, which GitHub publishes minutes to hours late and not
always. It cannot show what is on the branch, so that stays unverified; whoever
can read the repository can compare it. Adding **Contents: read** is optional,
and shows both at once.

### Turns this service lost

A turn is followed only while the CLI that started it runs, for at most 12 hours
(`timeoutMs` in a source install's config). CLI 0.180.0 cannot attach to a
running turn or read a thread again without sending it a message. So after a
restart, past that limit, or when a later message fails, `session_status` says `stalled`, with a
`pending_note` that says why and what to do:

| What happened | What to do |
| --- | --- |
| The turn was submitted, and Cloud had named its thread | Look at the thread (`url`) or the pushed `branch`. Once Cloud has finished, `send_message` goes on in the same thread, and its answer is read as usual |
| The turn may have been submitted, but Cloud had not named its thread | Look in Codex Cloud before starting another session: this one cannot go on |
| A later message failed, and may have been submitted | The same: look at the thread, then `send_message` once Cloud has finished |
| The thread was busy with another turn, such as one started on ChatGPT's own page | Nothing was taken: send the message again once that turn has finished |
| The message was not submitted: the service stopped first, or could not check the login | Send it again, or start again if it was the first |

None of these is sent again by itself, and the lost turn's own last message is not
fetched: ask for it in the next message. Sessions that an earlier version locked
after a failed later message are `stalled` from the next start on.

When the CLI fails for a reason this service does not know, its log gets one line
that starts with `Codex CLI failed`, with the thread, the exit code and the CLI's
last words. Only plain words are left in it: quoted text, names, addresses, paths
and ids are masked.

### After a usage limit

A session that the account's usage limit stopped is `waiting`, and `get_session`
has `limited`: the reason, and until when, read from the account's plan (the later
reset when both windows are full; null when it is not known). That is so when

- Codex Cloud ended the turn with its words for a reached usage limit. Another
  failure, also a rate limit or empty credits, leaves the turn
  [lost](#turns-this-service-lost) or unconfirmed, as it may still run.
- a message was refused here before it was submitted, because the included
  allowance was used up. The refusal starts with `Usage limit reached`.

It takes a message after the reset. Unless that is turned off, this service also
goes on with it by itself: it sends the refused message, or tells the session to
go on where it stopped. `pending_note` says whether it will, and from when.

- One session at a time, 5 minutes apart, the one that waits longest first, and
  each at most once per reset. This is kept on the volume, so a restart neither
  forgets nor repeats it.
- Before each one the plan is read again. When a window is 90% used or more, the
  rest wait for that window's reset. It never runs on paid credits.
- Nothing is sent when another message went in first, after `interrupt_session`,
  more than 24 hours late (the service was down or signed out), or when the reset
  could not be read within an hour of the stop.
- Of several refused messages only the last is sent. A refused **start** is not:
  nothing exists in Codex Cloud yet, so start again after the reset.
- A message sent on ChatGPT's own page is not seen here, unless its turn still
  runs: then Cloud takes no other.

`SESSIONS_WAKE_AFTER_LIMIT=off` turns it off for the whole service
(`"wakeAfterLimit": false` in a source install's config).

## Installing

With PCP, launch the service from the definition that is published with each
image and pins exactly that one. On a machine with Docker or Podman, such as the
server that will run it (it is a layer on the same image), print it:

```sh
docker run --rm ghcr.io/kaperkunde/openai-sessions-mcp:pcp-service
```

`pcp-service-sha-<commit>` is the one of a given commit. Do not install from
[docs/pcp-service.yaml](docs/pcp-service.yaml): it is the source of that
definition, and its own image can be an earlier one.

Nothing has to be filled in: PCP makes the transport token, and an empty volume
is all it needs. Then:

1. Open the service's sign-in page in PCP and sign in with ChatGPT.
2. ChatGPT sends the browser to `http://127.0.0.1:1455/auth/callback…`, which
   does not load, because the CLI waits for it inside the container. Copy that
   whole address and paste it on PCP's page. The service hands it to the CLI.
3. `setup_status` says `ready`. Start a session, on a repository or without one.

A wrong paste can be corrected while the sign-in waits (10 minutes). One that
ChatGPT refused or that ran out is started again on the same page. Signing in
again keeps the earlier login until the new one is complete. Never give the
address to an assistant: it holds a one-time code.

| `setup_status` | What it means | Who can change it |
| --- | --- | --- |
| `setup_required` | No ChatGPT login is on file | The owner, on PCP's sign-in page |
| `limited`, `exhausted` | The included allowance is used up | It resets by itself (`plan_usage` says when) |
| `limited`, `unverified` | OpenAI did not confirm an included allowance: the plan has none, credits or a spend limit apply, or it did not answer | The account's owner or the workspace's admin |
| `unavailable` | The CLI could not be asked | Restart the service |

Two more limits are the provider's, and show only when a session starts: the
workspace must let the account use Codex, and Codex reaches a repository only
through ChatGPT's own GitHub connection. This service cannot check or grant
either.

### Repositories and branches

- **No branch named**: Codex starts in its default Cloud project, on the
  repository's default branch, private repositories included. No setup.
- **The default branch named**: the same, once GitHub confirms that it is the
  default. For a private repository that needs `SESSIONS_GITHUB_TOKEN`.
- **Another branch**: needs a saved Codex cloud environment bound to it, listed
  in `SESSIONS_ENVIRONMENTS_JSON`.
- **No repository** (`start_session` with `repo` left out): Codex starts in its
  default Cloud environment with nothing checked out. `branch` and a saved
  environment belong to a repository, so they are refused. The session is told
  of no branch, and gets no repository later: start another for that. Over A2A,
  a start without `repo` still asks which one.

A branch that was asked for is never swapped for another: what cannot be
confirmed is refused with its reason. The default project cannot be pinned to a
branch, so verify the checkout there. The default start uses a temporary empty
Git directory with a credential-free origin; no source is cloned here.

### Environments made here

`create_environment` takes a `name`, the `repos` it checks out (each on its
default branch), `allowed_hosts` (at most 20 exact public names),
`default_hosts` (OpenAI's package manager preset, which has GitHub's download
hosts too; on unless turned off), and optionally a `setup_script` and a
`toolchain`. It makes the environment private to the account, publishes it and
answers an `environment.id` that `start_session` takes as `environment_id`,
without `SESSIONS_ENVIRONMENTS_JSON`.

**It widens what sessions reach**, so let PCP ask you each time. It never turns
on all internet access: before it publishes, it checks that the draft allows the
hosts asked for and no others, and after that the published environment too. The
answer names them.

- The CLI sends no repository beside a saved environment, so a start names one
  the environment has. One made without `repos` takes only starts without `repo`.
- Only a start that names an environment runs in it. Every other start goes
  where it went before.
- The name is its key: one of that name that is there is answered as it is, with
  `created: false`. When an answer was lost, ask for the same again: it goes on
  with the one it began. `set_environment_hosts` changes only those made here.

OpenAI documents all this only for its web and desktop app. So the service makes
the calls that app makes, with the Codex CLI's own ChatGPT sign-in and no other
credential. They are all in `src/chatgpt-environments.mjs`:

| Step | Call to `https://chatgpt.com` |
| --- | --- |
| List | `GET /api/codex-cloud/v1/environment-configs?scope=user\|workspace\|shared&limit=100&omitDraft=true` |
| Look up the GitHub connection | `GET /backend-api/aip/connectors/{connector}/link`, for the repositories' `github_link_id` |
| Look up a repository | `GET /backend-api/wham/github/repositories/search/all-installations`, or `/backend-api/wham/github/repositories/{id}` |
| Make | `POST /api/codex-cloud/v1/environment-configs` with `start_onboarding: false`, so no setup chat spends the allowance |
| Read | `GET /api/codex-cloud/v1/environment-configs/{id}` |
| Save the hosts | `PATCH /api/codex-cloud/v1/environment-configs/{id}/draft` |
| Publish the first time | `POST /api/codex-cloud/v1/environment-configs/{id}/draft/approve` |
| The same, when a setup chat in ChatGPT has made its container | `POST /api/codex-cloud/v1/environment-configs/{id}/draft/approve/begin`, then `GET /api/codex-cloud/v1/environment-operations/{operation}` until it succeeded |
| Publish again | `POST /api/codex-cloud/grpc` with the method `ApproveConfigDraft` |

Their form is the one seen on 1 January 2027 in the signed-in web app and in the
client code that chatgpt.com serves to anybody. OpenAI takes the calls up to
saving the hosts with the Codex CLI's sign-in. Not tried yet: the calls that
publish. The two for a first time are known from the client code only. When
OpenAI changes or refuses one, the tool says which step failed and that other
sessions are not affected. `list_environments` then leaves the account's own out, and the
service's log says so. Starting in one made here needs none of these calls;
starting in another saved one of the account looks it up first.

### Settings

- `MCP_AUTH_TOKEN` (or the older `A2A_TOKEN`), required: the transport bearer,
  at least 32 random characters. PCP makes it. It is no OpenAI credential.
- `SESSIONS_ENVIRONMENTS_JSON` is optional: a JSON list such as
  `[{"id":"saved_cloud_environment_id","repo":"owner/repo","branch":"main"}]`.
  For an account-qualified native ID, use a plain name as `id` and the full
  one as `nativeId`. When set, it wins over `/data/config.json`, which keeps the
  list of the first start; set `[]` to have none. A list that cannot be used
  stops the start, and the service's log says so.
- `SESSIONS_GITHUB_TOKEN` is an optional secret: a fine-grained GitHub token with
  only **Metadata: read**, limited to the repositories sessions may use. With it,
  a start may name a private repository's default branch without a saved
  environment, and `get_session` can see that a session pushed its branch there
  (and what changed, at once, with **Contents: read** too, which is optional).
  It is sent only to `api.github.com`, only after the public lookup failed, and is
  never passed to Codex or git, stored, logged or returned. It gives Codex Cloud no access: that is the workspace's own GitHub connection.
  Without it, leave the branch out to start on a private repository's default.
- `SESSIONS_WAKE_AFTER_LIMIT` is optional: `off` leaves sessions that a usage limit
  stopped [waiting for a message](#after-a-usage-limit). Empty or `on`: they go on
  by themselves after the reset.
- `SESSIONS_PUBLIC_URL` is optional: the address on the A2A agent card.

### Upgrades and the volume

`/data` holds the CLI's login (`codex/`), the sessions (`state/`) and
`config.json`. Keep it, and an upgrade or reinstall needs no new sign-in and no
new settings. One instance writes to it at a time. Keep backups private.

Update when no session is `working`: a restart ends the CLIs that follow running
turns. Cloud goes on with them, but their sessions then say
[`stalled`](#turns-this-service-lost).

The image runs as the nonroot `node` user and bundles the official CLI 0.180.0
through an integrity-locked dependency. CI installs it on an empty volume before
publishing, and again from the published definition before `latest` and
`pcp-service` move to it. Deploy it by **digest**. The published service
definition names its own; PCP finds newer ones through its `source`. Publish the API port, 8080, to
the host's loopback only.

Each image published from `main` has a signed build provenance (SLSA v1), made by
`.github/workflows/container.yml` with GitHub's `actions/attest-build-provenance`
before `latest` moves to it, and kept beside the image in the registry. It says
which commit and workflow run built that digest, so PCP can check it before it
updates the service by itself. Images published before this was added have none.
To check one yourself:

```sh
gh attestation verify oci://ghcr.io/kaperkunde/openai-sessions-mcp@sha256:… \
  --repo kaperkunde/openai-sessions-mcp \
  --signer-workflow kaperkunde/openai-sessions-mcp/.github/workflows/container.yml \
  --source-ref refs/heads/main
```

### Without PCP

Give the container a volume at `/data` and `MCP_AUTH_TOKEN`, then call
`login_start` and `login_finish` yourself with an MCP client. An owner at a
terminal on the host can run `node /app/src/login.mjs` in the container as
`node` instead; it relays container port 1456, published to loopback only and
forwarded to port 1455 on the browser's machine, and it replaces the login on
file at once.

From source: Node 24+, Codex CLI 0.180.0, `config.example.json` copied to a
private file named in `SESSIONS_CONFIG`, `MCP_AUTH_TOKEN`, then `npm start`. It
binds loopback by default.

## Runtime and billing boundary

- CLI commands are argument arrays, never shell text:
  `codex exec --cloud [--env ID] --json -` and
  `codex exec resume --cloud --json THREAD_UUID -`.
- The CLI gets an allowlisted environment and its own `CODEX_HOME`. API keys,
  workload tokens and other credentials are not forwarded. `codex login status`
  must report a ChatGPT login before every turn.
- Before every turn the account's official rate limits are read too. A missing,
  ambiguous, credit-backed or exhausted allowance is refused before anything is
  submitted, and a refused message is sent later only [after a
  reset](#after-a-usage-limit), with the same checks. It is a check at that moment, not
  a billing guarantee: set the workspace's spend controls as well.
- There is **no** fallback to local exec, an API key, the OpenAI API or paid
  credits.
- A native approval or question ends the CLI's turn. It is reported and never
  answered from here. A local timeout does not prove that remote work stopped.

The Cloud flags come from [PR #65586](https://github.com/openai/codex/pull/65586)
and the help of the installed CLI, which names the option `--env`.

## A2A

The agent card needs no credentials; every POST to `/a2a` needs the bearer.
`SendMessage` takes the coding sessions extension's fields, of which only
`repo` is needed:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "SendMessage",
  "params": {
    "message": {
      "messageId": "unique-client-message-id",
      "role": "ROLE_USER",
      "parts": [{"text": "Read the README and summarize it without making edits."}],
      "metadata": {"urn:kaperkunde:a2a:coding-sessions:v1": {"repo": "owner/repo"}}
    },
    "configuration": {"returnImmediately": true}
  }
}
```

Poll `GetTask`, or use `SendStreamingMessage` or `SubscribeToTask`. Continue a
confirmed completed turn with a new message on the returned `contextId`, without
repository fields. Without a repository, or signed out, the request is held and
nothing is submitted. `/openapi.json` and `/auth/status` remain for older setups.

## Limitations

No prompt answering, side questions, archive, delete, compact, commands,
models or token usage: Codex Cloud's CLI offers none of them, so the tools are not
served and the A2A methods answer method-not-found. Environments are
made, and their hosts changed, only as [described above](#environments-made-here).
Sessions and events are only what this service observed while the CLI was
attached.

A rename changes only the title kept here, the one `start_session` set. Codex
Cloud itself can rename a thread, but in CLI 0.180.0 only the interactive UI
sends that: `exec` has no option for it, and `app-server` refuses `--cloud`.

A session cannot be deleted or archived from here. CLI 0.180.0 has `delete` and
`archive` commands, but only for sessions saved on the machine it runs on: both
refuse `--cloud`. Forgetting the record kept here would leave the thread in Codex
Cloud, so that is not offered as a deletion.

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
fabricate results. Use OpenAI's documented ways first, and undocumented
endpoints only where nothing else does the job. PCP #344 tracks a
common cross-provider environment management extension.

## Identity, retry and state

The local UUID is the session/context ID; the official Cloud UUID is
returned as `session.native_id` by MCP `get_session` and as
`metadata[extension].start.nativeId` by A2A. MCP `start_session`, `get_session`
and A2A start metadata link to `https://chatgpt.com/local/<native UUID>`.
Open the link while signed in to the same ChatGPT account. If the CLI has
yet to report the native UUID, MCP returns `https://chatgpt.com/codex`.
Read `get_session` again after the thread starts for the direct link.

Each task is one turn:
sessionId:seq-of-previous-turn-end (first sequence zero). The store
writes the context, task, exact request hash and observed user/assistant/result
events before/while running. Repeated identical messages do not submit
twice. State file and directory use private permissions; keep backups private
because requested work, replies and repository identifiers are persisted.
The draft does not store raw CLI stderr, tool events or credential contents.

On a restart while submission/completion was uncertain, the task becomes
INPUT_REQUIRED (FAILED when nothing was submitted yet) and is never restarted
automatically; its context [takes a new message](#turns-this-service-lost). A preflight auth
failure can be retried after sign-in; an ambiguous start cannot. Native
input-required turns, and a first turn that failed uncertain, remain locked to further automatic
work; inspect and resolve the native thread manually. A later adapter should
offer documented read/reconcile to resume these safely; this one cannot.
The provider lists only sessions it started.

## Verification

Run npm ci, then npm test. It runs the Agent Sessions conformance suite over a
fake Codex CLI, the MCP door and the sign-in, and exercises both direct injected fake CLI and a fixture
executable through actual subprocess/JSONL/stdin, auth gating and deduplication,
A2A HTTP/SSE/status, start/resume, sign-in retry, uncertain submission,
native approval, missing reply and restart behavior. No network request is
made other than a loopback test HTTP server.

`test/packaged-install.sh IMAGE` installs a built image on an empty volume with
the real CLI: it asks for the sign-in, a refused one can be retried, and a new
container on the same volume carries on. It needs Docker and no account.
The publish job releases with `kk-service-release` from `@kaperkunde/config`, with
that install as its check; CI does the same on every pull request, against a
throwaway local registry.

Not covered by tests, because they need a signed-in account: a completed
sign-in, a live Cloud start and resume, and how a native prompt is worded. Check
those only with an authorized account whose allowance is included, with one
harmless read-only prompt.
