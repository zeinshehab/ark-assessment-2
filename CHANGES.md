# Changes: from prototype (round 2) to production (round 3)

This file records everything that changed between the round-2 prototype and the production version, and **why**.
It is updated at the end of every implementation step. `TECHNICAL_NOTE.md` gives the short story; this file has
the detail.

The core idea of the application did not change: Groq `gpt-oss-20b` generates code and tests, Gemini Flash-Lite
reviews them through our own MCP server, and the loop runs until tests pass, lint is clean and no blocking finding is
left. What changed is everything needed to **run it for other people**: packaging, configuration, secrets, failure
handling, observability, security, CI/CD and deployment.

## 1. Summary: before and after

| Area | Round 2 (prototype) | Round 3 (production) | Why |
|---|---|---|---|
| UI / app server | Streamlit, run executes inside the browser session | FastAPI + hand-written UI; runs queued and executed in worker threads with live progress | Health/metrics endpoints, a queue, input validation, a UI that shows the argument |
| Dependencies | `requirements.txt` with top-level pins | `pyproject.toml` + hash-locked `uv.lock`; `pip-audit` + Dependabot | Identical installs everywhere; known vulnerabilities caught |
| Configuration | constants in `config.py`, keys from `.env` | validated settings from environment variables, development/production modes, fail-fast startup | Operators change behaviour without code; bad config is caught at start |
| Secrets | `.env` file (gitignored) | secret files in production, `SecretStr`, redaction in logs and run records | Keys never in Git, images, env vars, logs or the UI |
| Logging | `print` to stderr | JSON logs with run/request ids, redacted | Searchable, alertable, safe |
| Metrics / health | none | `/healthz`, `/readyz`, `/api/status`, Prometheus `/metrics`, UI status strip | An operator can tell what's happening |
| Failure handling | retries, fallback reviewer, daily token guard | + typed errors, timeouts, circuit breakers, run deadline, crash containment, sandbox resource limits | Every failure ends cleanly, typed, with bounded cost |
| Security | sandbox audit hook, keys stripped from sandbox | + Cloudflare Access login verified in the app, per-user isolation and limits, hardened container, CSP, safe XML parsing | Internal business use |
| Packaging | run from a local venv | non-root, read-only, capability-free Docker image (amd64 + arm64) | Reproducible, constrained runtime |
| CI/CD | none | GitHub Actions: lint, tests, audit, image build, smoke test, deploy-rollback test, publish | Every release is tested the way it runs |
| Deployment | none (local Streamlit) | Docker Compose on one host behind Cloudflare Tunnel; `deploy.sh` with automatic rollback | Repeatable deploys, recovery without a human |

## 2. Decision log

Each decision lists the alternatives considered and who made the call ("user" or "Claude, approved in the plan").

| # | Decision | Alternatives considered | Reason | Decided by |
|---|---|---|---|---|
| D1 | Replace Streamlit with a **FastAPI service and a hand-written HTML/CSS/JS frontend** (no build step) | Restyle Streamlit; FastAPI + React/Vite | Streamlit has no health/metrics routes, ties a multi-minute run to a browser session and cannot queue work; the UI also needed a real design. React would add a second toolchain for no operational benefit | User |
| D2 | **Run containers locally (the MacBook is the production host)**, reached through **Cloudflare Tunnel + Cloudflare Access** | AWS / GCP / Azure / Render / Fly | Must be free. Tunnel gives HTTPS on a real domain with no open ports; Access gives login (SSO / one-time PIN) without writing auth code | User |
| D3 | **Pull-based deployment**: CI publishes immutable images tagged with the git SHA; the host runs `deploy.sh <sha>` which rolls back automatically if `/readyz` fails | CI pushes to the host over SSH; self-hosted runner | The host is behind NAT; a self-hosted runner on a public repo is a security risk. Pull-based is simple, auditable and rollback is one command | Claude, approved in the plan |
| D4 | Each review run executes in a **worker thread** with a **cooperative deadline** (checked between steps and before every LLM call) | Run on the event loop; a subprocess per run | Provider calls are synchronous and sleep while pacing/backing off; on the event loop they would freeze `/healthz`. A subprocess per run is killable but adds code. Limitation: a run can overrun its deadline by at most one in-flight call (bounded by the provider timeout) | Claude, approved in the plan |
| D5 | **Circuit breakers live in the app process** (Gemini's is fed by `review_code` tool errors) | Breaker inside the MCP server; breaker state on disk | The MCP server is started per run, so state inside it would reset every run | Claude, approved in the plan |
| D6 | **Failure demo = configuration drift**: a release needs a setting the host does not have; CI is green, production fails its readiness check, `deploy.sh` rolls back | A deliberately crashing image; fault-injection switches | A realistic failure that CI cannot catch, and it exercises detection + rollback end to end. Real failures beat simulated ones | Claude, approved in the plan |
| D7 | **uv with `uv.lock`** for reproducible dependencies | pip-tools with hashes; plain pins | One tool locks the whole dependency tree with hashes and installs it identically in CI, Docker and locally | Claude, approved in the plan |
| D8 | **No Prometheus/Grafana deployment**: the app exposes `/metrics` and a status view; the README documents what to scrape and which alerts to set | Run Prometheus + Grafana in Compose | Extra moving parts the brief does not need; the metrics are ready for any scraper | Claude, approved in the plan |
| D9 | Secrets in production come from **files** (`/run/secrets/*`, Docker Compose secrets), never from `.env` or image layers | Environment variables from an env file | Secret files do not show up in `docker inspect` or in child-process environments; development keeps `.env` for convenience | Claude, approved in the plan |

## 3. Changes by step

### Step 1: reproducible dependencies
- **Added `pyproject.toml` + `uv.lock`.**
  - The lock pins all 79 packages (direct and transitive) with hashes, so CI, Docker and a developer machine install identical versions (D7).
  - Ruff and pytest stay runtime dependencies: the MCP tools run them on the generated code.
- **Removed `requirements.txt`.** It pinned only top-level packages, so transitive versions could drift between installs.
- **Removed Streamlit** (D1).
- **Ruff configuration moved into `pyproject.toml`.**
  - Same rules as before for our own code, including the bandit security rules (`S`).
  - `benchmark/tasks/` is excluded: those files are test fixtures and contain deliberately buggy code.
- **Security fix found by the new lint config:** the sandbox parsed pytest's JUnit XML report with the standard library parser. Generated code runs in the same folder and could overwrite the report with a malicious XML file (entity-expansion attacks). It now uses `defusedxml` (ruff `S314`).

### Step 2: configuration and secrets
- **`reviewer_loop/config.py` rewritten.**
  - Before: module-level constants, with keys read from `.env` at import time.
  - Now: a validated `Settings` class (pydantic-settings), loaded once by `get_settings()`.
  - Every operational value can be set through an environment variable, with the old value as its default: models, iteration cap, timeouts, retry count, rate limits, token budget, run limits, data directory.
  - Facts about the code (repo paths, which ruff rules we run) stay plain constants. They are not configuration.
- **Development vs production (`APP_ENV`):**

  | | development | production |
  |---|---|---|
  | Keys from | `.env` or environment | secret files in `/run/secrets` (or environment); `.env` is never read |
  | LLM response cache | on | off (results should reflect the current model; the cache would also store user code on disk) |
  | "Inject wrong finding" demo switch | allowed | refused |
  | Cloudflare Access settings | not needed | required |
- **Keys are `SecretStr`**, so they print as `**********` in `repr()`, tracebacks and logs.
- **Fail fast with safe messages.**
  - Invalid or missing settings raise `ConfigError` at startup, e.g. `Invalid configuration: GROQ_KEY: Field required`.
  - The message lists only names and reasons. Pydantic's default error text includes the input values, which could have printed a key.
- **Separate data directory (`DATA_DIR`).**
  - Runs, the LLM cache and the daily usage tally now live in one writable directory: `.data/` in development, a Docker volume `/data` in production.
  - The code and the committed benchmark results can then be read-only in the container.
  - `save_run()` takes an optional directory; the benchmark still writes to `results/runs`.
- **New files:**
  - `.env.example` (development, every setting with its default);
  - `deploy/.env.prod.example` (production, non-secret settings);
  - `.gitignore` entries for `.data/`, `deploy/.env.prod` and `deploy/secrets/*`.
- **Tests:**
  - `tests/conftest.py` gives every test dummy keys and a temporary data directory. Environment variables override `.env`, so tests can never use or spend real keys, and CI needs no secrets.
  - `tests/test_config.py` has 8 new tests: production reads secret files; a missing secret is named without leaking the other; production ignores a stray `.env`; production requires the Cloudflare Access settings; invalid values are rejected by name.

### Step 3: logging and secret redaction
- **New `reviewer_loop/logs.py`.** Before, `llm.log()` printed free text to stderr. Now standard `logging`:
  - **JSON lines in production** (`ts, level, logger, event` plus fields such as `run_id, provider, model, latency_ms, error_type`), so logs can be searched and alerted on;
  - **readable text in development**.
- **Redaction filter on every log record** replaces with `[REDACTED]`, in the message, in extra fields and in exception tracebacks:
  - the configured key values;
  - anything shaped like a Groq (`gsk_…`) or Google (`AIza…`) key, which covers keys a provider echoes back in an error message.
- **Run id on every line.** It comes from a context variable, so each line from a run carries its `run_id`, including the lines from the MCP server process (the client passes `RUN_ID`).
- **What is deliberately not logged:** task text and generated code, which may contain business data. We log sizes and outcomes instead.
- **MCP server environment fix (`mcp_client._server_env`).**
  - The MCP SDK starts the server with only a few safe variables (PATH, HOME, …).
  - That worked in round 2 only because the server re-read `.env`. In production it would have started in development mode without its keys.
  - The client now passes exactly the application's settings variables, not the whole environment.
- **Retries, Groq pacing and the reviewer fallback** now log structured events instead of strings.
- **Tests (`tests/test_logging.py`, 4 new):** secrets masked in the message, extras and traceback; unknown key-shaped strings masked; production output is JSON with the run id; the MCP server receives our settings and the run id but not unrelated variables.

### Step 4: reliability and failure handling
**Every failure now has a type (`reviewer_loop/errors.py`).**
- Before, a failed run had `status: error` and a free-text message.
- Now it also has one of 11 error types: `rate_limited, provider_timeout, provider_unavailable, provider_auth, provider_rejected, malformed_output, budget_exceeded, tool_failure, deadline_exceeded, invalid_input, internal`.
- The same name appears in the run record (user), the logs and the metrics (operator).
- Provider SDK exceptions are classified by status code and exception name.
- MCP tool errors carry their type across the process boundary as a `[type]` prefix on the message.
- MCP SDK exception groups are unwrapped, so the real cause is reported.

**Retries: what is retried and why.**

| Failure | Retried? | Why |
|---|---|---|
| 429, 5xx, connection errors | Yes: up to `MAX_PROVIDER_RETRIES` (4) attempts, honouring `retry-after` or backing off 5/10/20 s | Usually temporary on a shared free tier |
| Timeout | **Once** (new) | The provider may already have done and billed the work, and a second slow answer usually means overload, which the circuit breaker should see quickly |
| 401/403, other 4xx | Never | Retrying a wrong key or a bad request can't succeed and only burns time |
| Malformed model output | One re-ask with the validation error (unchanged) | The model often fixes its format when told what was wrong |

**Provider timeouts (new).** Every Groq and Gemini HTTP call has a timeout (`PROVIDER_TIMEOUT_S`, default 60 s). Before, a hung provider could hold a run forever.

**Circuit breakers (new, `reviewer_loop/breaker.py`, D5).**
- After 3 outage-type failures in a row, calls to that provider fail immediately for 60 s, then one trial call is allowed through.
- Groq's breaker wraps `llm.call_groq`. Gemini's is driven by `review_code` results in the orchestrator, because the MCP server process is restarted every run and would forget the state.
- Malformed output does not count as an outage.

**Run deadline (new, D4).**
- Every run has a wall-clock budget (`RUN_DEADLINE_S`, default 600 s).
- MCP tool calls are async, so they are cancelled with `asyncio.wait_for`.
- Synchronous provider calls check the deadline before starting. A retry wait that would end after the deadline fails at once instead of sleeping for nothing.

**Crash containment.**
- `run_task` used to catch only provider and tool errors. Any other exception (a bug, a broken MCP connection) would have propagated and, in a web server, killed the worker. Now every exception ends the run cleanly, with a type and the last good code.
- Bugs (`internal`) log a full traceback for the operator; the user sees only the error type and a short message.
- `run_with_mcp` returns an error record even if the MCP server cannot start.

**Secrets kept out of run records.** Error messages stored in run records (which users see) pass through the same redaction as the logs.

**Live progress.** `run_task(on_progress=...)` reports the record after each step; the API uses it for the live UI.

**Traceability (an MLOps addition).** Every run record stores `prompt_version` (a hash of the generator and reviewer system prompts) and its `duration_s`. When results change, you can tell whether the prompts changed before blaming the model.

**Metrics hooks (new `reviewer_loop/metrics.py`).**
- Prometheus counters and histograms for provider calls (outcome, latency, tokens) and breaker state.
- Each provider call is also logged as one structured event.
- *Deviation from the plan:* this lives in the core package, not in `api/`, because the core records provider calls.

**Sandbox resource limits (new).**
- On Linux, which includes the production container, the sandboxed test process gets hard limits: 1 GB memory, 10 MB file size, 30 s CPU. A memory bomb now gets a `MemoryError` instead of exhausting the container.
- The limits are set inside the child (in its conftest), not with `subprocess`'s `preexec_fn`, which is unsafe in a threaded parent like the API.

**Tests (`tests/test_reliability.py`, 14 new):**
- timeouts retried exactly once;
- 401/403/400/429/503 each get the right type;
- breaker opens, fails fast, half-opens and closes (fake clock), and an open Groq breaker never calls Groq;
- a deadline cancels a slow tool, keeps the draft and finishes in under 5 s;
- a retry wait past the deadline fails without sleeping;
- failure records are typed, redacted and reported through progress;
- **a real MCP server process that dies mid-call** (`tests/crashing_mcp_server.py`, `os._exit`) ends the run with `tool_failure` instead of hanging;
- a server that cannot start gives an error record;
- a memory bomb is stopped by the sandbox limit (Linux only; runs in CI/Docker).

### Step 5: the API service (replaces Streamlit's server role, D1)
**New package `api/`:** `main.py` (routes, middleware), `runner.py` (queue + storage), `auth.py` (Cloudflare Access), `__main__.py` (entry point: `python -m api`).

**Runs no longer execute inside a web request.**
- `POST /api/runs` validates the request, checks the limits, saves a `queued` record and answers `202` with an id at once.
- A background worker takes runs from an in-process queue and executes each in its own thread (D4), saving the record after every step.
- The UI polls `GET /api/runs/{id}` for live progress.
- Before, Streamlit ran the whole loop inside the browser session: closing the tab lost the run, and nothing stopped many runs at once.

**Limits (cost and abuse protection), each answering `429` with `Retry-After`:**
- `MAX_CONCURRENT_RUNS` (1: the free-tier quotas are shared);
- `MAX_QUEUED_RUNS` (5);
- `RUNS_PER_USER_PER_HOUR` (10).

**Input validation:**
- task 10–`MAX_TASK_CHARS` characters (4000);
- `max_iterations` 1–`MAX_ITERATIONS`;
- unknown fields and wrong types rejected with `422` before any work starts;
- the wrong-finding demo switch is refused when `ALLOW_DEMO_INJECTION` is off (production default).

**Authentication (production).**
- Every API request must carry a valid Cloudflare Access JWT.
- The app checks the signature against Cloudflare's public keys, plus the audience and the issuer. It does not trust the plain email header, which anything that bypassed Access could forge.
- Development uses a fixed `dev@local` user.
- Users see only their own runs; another user's run id returns `404`.

**Storage.**
- One JSON file per run in `DATA_DIR/runs`, written atomically (temp file + rename), so a poll never reads half a file.
- Run ids are validated against a strict pattern before they touch the filesystem (no path traversal). Benchmark task ids go through an allow-list.

**Restarts.** At startup, runs left `queued`/`running` are marked `interrupted` with a message asking the user to resubmit. Before, a crash simply lost them.

**Operator endpoints.**
- `GET /healthz`: liveness, the process answers. Used by Docker's `HEALTHCHECK`.
- `GET /readyz`: config loaded, data directory writable, and the **real MCP server starts and lists its 3 tools**. No LLM calls, so readiness never depends on quota. Cached 30 s. Used by `deploy.sh` to decide whether to roll back.
- `GET /api/status`: circuit breaker state per provider, queue, tokens used today against the budget, running version (feeds the UI's status strip).
- `GET /metrics`: Prometheus format, adding HTTP requests, durations, runs by status/error type, run duration, queue depth and runs in progress.

**Request middleware:**
- a request id (also returned as `X-Request-ID`) and a structured access log line with route, status and latency;
- unhandled errors become a JSON `500` with the request id, the traceback goes to the logs only;
- security headers: CSP `default-src 'self'`, `nosniff`, `no-referrer`, no framing.

**Startup.** `python -m api` loads the configuration **before** starting uvicorn. A bad config exits with code 2 and one JSON log line naming the problem, e.g. `GROQ_KEY: must not be empty`. Uvicorn's own logs go through our JSON and redaction handler.

**`APP_VERSION` setting:** set to the git SHA at image build time, and shown in `/api/status`, `/readyz` and the run records, so you can always tell which build is running (important during a rollback).

**Example tasks.** The API returns only each benchmark task's prompt, never its hidden tests or reference solution.

**Tests (`tests/test_api.py`, 19 new):**
- normal lifecycle (queued → converged, listed);
- a failed run keeps its error type and is counted in `/metrics`;
- 6 kinds of invalid input rejected with no work started;
- demo switch refused;
- path-traversal ids → 404;
- examples never expose hidden tests;
- full queue → 429;
- per-user hourly limit;
- interrupted runs after a restart;
- `/healthz` + a **real `/readyz`** (spawns the MCP server) + `/api/status` + security headers;
- production auth: missing token, wrong audience, wrong issuer, wrong signing key → 401, valid → 200, health checks need no login;
- users can't see each other's runs.

**Total so far: 57 tests passing (1 Linux-only test skipped on Windows).**

### Step 6: the web UI (replaces Streamlit's UI, D1)
- **Design chosen by the user from three mockups: "Two voices".**
  - Each round of a run is shown as a conversation in three columns: the generator (left), the reviewer (right) and, between them, the **evidence and rulings**: test results, lint results and the orchestrator's decisions (fix kept, rolled back, disputed, late objection).
  - This makes the core idea (two models disagree; objective evidence and fixed rules settle it) visible at a glance. The Streamlit version showed the same data as separate tables.
  - The conversation is built from each finding's history, which already records who changed its status in which round and why.
- **Files:** `api/static/index.html`, `app.css`, `app.js`. Plain HTML/CSS/JS served by FastAPI, with no framework and no build step. System fonts only, nothing loaded from other sites (which the strict Content-Security-Policy enforces).
- **Pages:**
  - new review: task box, example tasks, round limit, and the demo switch only where it's allowed;
  - my runs;
  - a run page with live progress (polls every 2 s while queued or running), the verdict, the conversation, and tabs for final code, changes per round, all findings with their full trail, and MCP tool calls;
  - benchmark (headline numbers + table, each task opening its recorded run).
- **The user sees failures clearly.** Each error type has a plain-language explanation and what to do next, e.g. `provider_auth`: "A model provider rejected our API key. This needs an operator." Technical details and the run id are one click away for support. Disputed findings show as "Needs a human decision".
- **The operator's view is in every page header:** provider health (green/amber/red from the circuit breakers), queue, tokens used today against the budget, and the running version.
- **Security:** everything from users or models is inserted with `textContent`, never parsed as HTML. A review finding containing `<script>` is displayed, not executed. This matters because this app shows LLM output, which is untrusted.
- **Quality floor:** light and dark mode, stacks to one column on phones, visible keyboard focus, reduced-motion respected.
- **Removed `app.py`** (Streamlit).
- **Test:** the UI is served with the strict CSP header.

### Step 7: containerisation
**`Dockerfile` (multi-stage).**
- *Build stage:* installs exactly `uv.lock` (`uv sync --frozen --no-dev`) into a virtualenv.
- *Runtime stage:* copies only that virtualenv and the source. No uv, compilers or dev tools.
- **Base images pinned by digest.** These are multi-arch indexes, so the same pin works on the Windows PC (amd64) and the MacBook (arm64): `python:3.13-slim`, plus `uv` for the build stage.
- **Non-root:** runs as uid 10001. The source is owned by root, so the app can read its code but not modify it.
- **Image defaults are production:** `APP_ENV=production`, `DATA_DIR=/data` (a volume). `APP_VERSION` is a build argument, set to the git SHA.
- **`HEALTHCHECK` on `/healthz`.** The deploy script checks `/readyz` separately.

**`.dockerignore` is an allow-list.** Only `pyproject.toml`, `uv.lock`, the code, the benchmark tasks, the coding standard and the committed benchmark results are sent to the build. `.env`, secrets, `.data/`, PDFs, docs, tests and `.git` can't end up in the image, even by accident. Verified: the built image has no `.env`.

**`deploy/compose.yaml` (production, one host).**
- **app:**
  - image pinned to a tag (the git SHA) from GitHub's container registry;
  - non-secret settings from `.env.prod`;
  - secrets as Compose secret files under `/run/secrets`, never environment variables;
  - **read-only filesystem**, with only `/tmp` (tmpfs, 256 MB) and the `/data` volume writable;
  - **all Linux capabilities dropped**, `no-new-privileges`;
  - **1 GB memory, 1 CPU, 256 processes** (fork-bomb protection);
  - port published on **127.0.0.1 only**;
  - `restart: unless-stopped`;
  - log rotation.
- **cloudflared:** the Cloudflare Tunnel connector, pinned by digest, with its token as a secret file (`TUNNEL_TOKEN_FILE`), hardened the same way, and starting only once the app is healthy. It sits in a `tunnel` profile so the app can be started alone for local checks.
- **`deploy/compose.local.yaml`** builds the image from the checkout instead of pulling it. **`deploy/secrets/README.md`** documents each secret, where to get it, permissions and rotation.

**Verified locally (Docker Desktop, production mode, dummy keys, no LLM calls):**
- the container becomes healthy and `/readyz` reports the MCP server starting inside the read-only container;
- the API refuses unauthenticated requests (401);
- writing to `/app` fails (read-only) while `/data` is writable;
- the process has zero capabilities;
- the MCP self-test runs the sandbox and ruff inside the container;
- **the Linux-only sandbox tests pass, including the memory-bomb limit**;
- logs are JSON with no key material;
- **with an empty `groq_key` the container exits with code 2 and one line naming `GROQ_KEY`**, and keeps restarting unhealthy. `deploy.sh` will detect that and roll back.

**Small fix:** uvicorn adds a colour-coded duplicate of each message (`color_message`) to its log records; it is now dropped from our JSON logs.

### Step 8: CI/CD
**`.github/workflows/ci.yml`.** Round 2 had no CI.

| Job | Runs on | What |
|---|---|---|
| `checks` | every push and PR | `uv sync --frozen` → `ruff check` (incl. bandit security rules) → `pytest` (fakes only: no keys, no quota) → `pip-audit` on the exact locked runtime dependencies (hash-checked) |
| `image` | after `checks` | `docker build` → `scripts/smoke.sh`: runs the container as production does (read-only, no capabilities, secret files). It must become healthy and ready, refuse the API without a login, keep keys out of its logs, and **refuse to start with an empty key** (exit 2, naming the setting) |
| `publish` | pushes to `main` and `v*` tags only | multi-arch image (amd64 + arm64 via QEMU) pushed to GitHub's container registry, tagged with the **short commit SHA** (+ `main` / version), with provenance and an SBOM. The run summary prints the deploy command |

- **Supply chain.** Every action is pinned to a full commit SHA (a tag like `v4` can be moved by whoever controls that repository). The workflow's default permission is read-only; only `publish` gets `packages: write`, using the run's short-lived `GITHUB_TOKEN`. **CI never sees a real API key.**
- **`.github/dependabot.yml`** opens weekly update PRs for Python packages, the digest-pinned base images, cloudflared and the actions. Each goes through the full pipeline.
- **`.gitattributes`** keeps shell scripts and the Dockerfile on LF line endings, so a Windows checkout can't break them.
- *Trade-off:* the arm64 image is built under QEMU emulation on an amd64 runner. That is slower than native arm64 runners plus a manifest merge, but it is one job instead of three. Our dependencies are all pre-built wheels, so emulation costs little.

### Step 9: deployment and rollback
**`deploy/deploy.sh <sha>`** (D3, pull-based):
1. records which version is serving;
2. pulls the CI-built image for `<sha>`;
3. `docker compose up -d`;
4. waits up to 90 s for `/readyz` to answer 200 **and report that exact version**, so an old container still answering can't count as success.
- On success it records the new version (and the previous one, for `rollback.sh`).
- On failure it prints the app's last log lines (a crash loop's repeated line collapsed), **redeploys the previous version**, waits for it to be ready, and exits 1: "failed, rolled back".
- Exit 2 means it could not recover (nothing to roll back to, or the rollback also failed).

**`deploy/rollback.sh`** redeploys the previous good version on demand, for a release that passed readiness but misbehaves in use.

**Verified locally with two images.**
- A good build deployed, and became ready in 5 s.
- Then a build whose configuration is invalid on this host was deployed. It crash-looped with `GROQ_DAILY_TOKEN_BUDGET: Input should be greater than 0`; deploy.sh printed that line, rolled back, and the good version was serving again 6 s later.
- **Finding:** settings in `.env.prod` override the image's own environment variables. A realistic bad deployment is therefore a release that *needs* something the host doesn't provide, which is exactly the configuration-drift demo (D6).
- **First published image verified:** `3a92541` (the merge of PR #1) is public on GHCR with amd64 and arm64 builds. `deploy.sh 3a92541` pulled it and it was ready in about 40 s.

### Step 10: a release that needs new configuration (`OPERATOR_CONTACT`)
- **What:** production now requires `OPERATOR_CONTACT`, the person users should contact when a run fails. The run page's error panel shows it; `/api/status` exposes it.
- **Why it's a real feature:** the error messages for `provider_auth` and `internal` say "this needs an operator" without saying who that is.
- **Why it doubles as the bad-deployment demo (D6):**
  - the release is real and its CI is green, because the smoke test provides the new setting;
  - but a production host whose `.env.prod` predates it refuses to start the new version ("OPERATOR_CONTACT is required in production");
  - `deploy.sh` sees readiness fail and rolls back automatically to the previous version;
  - the fix is the normal operational one: add the setting to `.env.prod` and deploy the same SHA again.
- **Files:** `reviewer_loop/config.py`, `api/main.py`, `api/static/app.js`, `.env.example`, `deploy/.env.prod.example`, `scripts/smoke.sh`.
- **Test:** production without `OPERATOR_CONTACT` refuses to load its configuration.

### Incident: the first real drift rehearsal left production down (fixed)
**What happened.**
- On the MacBook, `./deploy.sh e0bb0c4` was run with a `.env.prod` that lacked `OPERATOR_CONTACT`.
- The new app crash-looped as intended, but **no rollback happened** and crosscheck.zeinshehab.com went down (Cloudflare 502).
- Production was restored by deploying the previous version by hand (`./deploy.sh 3a92541`).

**Cause.**
- With the tunnel profile, Compose starts `cloudflared` only after the app is healthy. So when the new app never became healthy, `docker compose up` **itself returned an error**.
- `deploy.sh` runs with `set -e`, so it stopped at that error, *before* its readiness check and rollback.
- The script had been tested locally only with `TUNNEL=0` (no tunnel token on the development PC), where that dependency doesn't exist. **The test environment didn't match production.**

**Fix (`deploy/deploy.sh`).**
- Pull first: a missing image now stops the deploy with nothing changed.
- Replace only the app container (`up -d --no-deps app`).
- Wait for readiness, but **detect a crash loop early** (two or more container restarts) instead of waiting out the timeout.
- Start the tunnel only once the app is ready.
- Result: a broken release is now detected and rolled back in **about 15 s** (the first fix attempt took about 3.5 minutes, mostly Docker health-check retries).

**Prevention (`scripts/test_deploy.sh`, new CI step).**
- CI now runs the real `deploy.sh` **with the tunnel profile**, in a temporary copy of `deploy/` with dummy config: a good release must deploy, then a broken release must roll back automatically and the good one must still be serving.
- Run against the old `deploy.sh`, this test fails with the same error seen in production, so it would have caught the bug.

**Lesson:** test operational scripts in the same configuration production uses. A deploy script with an untested failure path is worse than none, because it gives false confidence.

### Step 11: documentation
- **README rewritten** for the production version: setup, architecture, CI/CD from repository to production, deployment, rollback, security, monitoring (with suggested alert rules), failure handling (what is retried, and the cost bounds), evaluation, known limitations.
- **Architecture diagram** `assets/architecture.svg`: drawn from the actual solution, light and dark.
- **`TECHNICAL_NOTE.md`:** the five questions plus "what would worry you most".
- **Stopped tracking local design-tool context** (`PRODUCT.md`, `.impeccable/`): it isn't part of the deliverable.

### Step 12: landing page fixes from a design critique
A structured critique of the "New review" screen (usability heuristics plus an automated design detector) scored it
26/40. Its top problem for a live demo: **picking an example silently replaced whatever you had typed.**
- **Examples come first.** "Start from an example (optional)" now sits above the task box; it is the quickest way
  in. The labels read `render_table: HTML injection, no escaping` instead of nested parentheses.
- **Your text is protected.** Loading an example over text you wrote shows "The example replaced the text you
  wrote. Put my text back" (an undo, rather than a confirmation dialog).
- **Examples load as flowing text.** The prompt files' fixed-width line breaks are joined, as the run page already
  did.
- **Options are explained and in the right order.**
  - "Review rounds, at most" says what a round is.
  - The demo checkbox sits in an Options group *before* the Start button (it used to come after it, visually and
    in keyboard order), with a larger click target.
- **The submit row sets expectations.** "Runs one at a time and usually takes 2 to 5 minutes". The button shows
  "Starting…" while the request is in flight, and Ctrl/⌘+Enter also starts a run.
- **The landing previews the product's idea.**
  - The grey description paragraph is replaced by the run page's own three-party header: *Generator* (indigo),
    *Evidence and rulings* (grey, with dashed edges), *Reviewer* (teal), with one line per party.
  - The middle column carries the thesis at full strength: fixed rules settle disagreements, and neither model can
    overrule a failing test.
  - The critique found the first screen gave no hint of the generator-versus-reviewer story the panel is there to
    judge. It now shows the same structure a run does, with no new colours or styles.
  - `/api/status` reports the configured model names, so the strip never goes stale.
- **Legible on a projector** (the demo is mirrored or screen-shared).
  - **Type is one step larger everywhere:** body text 16 px, small text 13–15 px, up from 12–14 px. The run page,
    where the demo spends most of its time, benefits too.
  - **The light theme's grey text is a shade darker.** Measured contrast for the status strip, hints and secondary
    text is now 6–7:1 in both themes; WCAG AA asks for 4.5:1.
  - **`color-scheme: light dark`:** dropdowns, checkboxes, the number spinner and scrollbars now turn dark in dark mode.
  - **Clearer status labels:** "0 of 190k generator tokens today" (was "190.0k tokens") and "version <sha>" (was "v").
- **Fix found along the way: UI files are now served with `Cache-Control: no-cache`.** Without it, browsers kept the
  old `app.js` and `app.css` after a deploy and ran the old UI against the new API. A test checks the header.

### Step 13: colour that encodes meaning
A colour audit of the UI. The palette was already in place: the generator is indigo, the reviewer teal, plus pass,
fail and warning colours. Some places that carry meaning were grey, or used the wrong colour:
- **Benchmark table:**
  - draft and after-review scores are now chips, green only when every hidden test passes;
  - outcomes are coloured: *defect fixed* green, *made worse* / *defect missed* red, *draft passed* grey.
  - The two tasks the review actually fixed now stand out (`0/16 → 16/16`, `3/4 → 4/4`); before, they looked like
    every other row.
- **Finding states stop using red for things that aren't failures:**
  - *accepted* = indigo (in progress);
  - *open*, *declined*, *disputed* = amber (still needs attention);
  - *reverted* stays red, and *fixed* / *withdrawn* stay green.
- **"Needs a human decision" is amber, not the error red.** Escalating a dispute is a designed outcome, not a
  failure.
- **Deliberately unchanged:** the primary button and the active tab stay neutral. The two brand hues mean
  *generator* and *reviewer*, and using one for "Start review" would blur that.
- **Checks:** every colour is paired with the word it encodes. Measured contrast is 4.6–8.8:1 in both themes (WCAG
  AA asks for 4.5:1).

### Step 14: light/dark theme toggle
- **A toggle in the header switches between the light and dark themes.** Before, the theme could only follow the
  operating system.
  - Until the visitor clicks it, the page still follows the system.
  - The choice is remembered in the browser and overrides the system theme from then on.
  - The button shows the theme it switches to (a moon in light, a sun in dark; drawn SVG icons), with a matching
    label for screen readers, and a 44 px target on touch screens.
- **No flash of the wrong theme.** A small `theme.js` loads in the page head before the first paint and applies the
  saved choice. It is a separate file, not an inline script, because the Content-Security-Policy forbids inline
  scripts.
- **Each colour is now defined once, as a light/dark pair (CSS `light-dark()`).** Before, the dark values were a
  second copy inside a system-only media query. The toggle just pins `color-scheme`, so dropdowns, checkboxes and
  scrollbars switch with it.
  - It needs a 2024-or-newer browser (Safari 17.5+, Chrome 123+, Firefox 120+).
- **Tried and dropped:** a "settled by the evidence" summary with a one-time settle animation on converged runs. It
  passed review for normal motion, but the reduced-motion path could not be captured as evidence; the user chose
  the theme toggle instead.

## 4. Removed or deliberately not built

**Removed:**
- Streamlit (`app.py`) and `requirements.txt`, replaced by the API/UI and `uv.lock`.

**Deliberately not built** (see TECHNICAL_NOTE.md for the reasoning and what comes next):
- **Cloud infrastructure:** Kubernetes, Terraform, managed platforms (D2).
- **A running Prometheus/Grafana stack and alert delivery.** The metrics and rules exist (D8).
- **A database, a shared queue, multiple instances.** Correct for one instance only.
- **Staging, blue/green deploys, continuous deployment.** Promotion is a deliberate `deploy.sh` (D3).
- **A separate sandbox service, a secrets manager, image signing.**
- **Load testing, SSO groups, audit trails.**
