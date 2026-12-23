# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.x` | Yes |
| `< 1.0` | No |

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub issues, discussions, or pull requests.**

Instead, use **GitHub Private Vulnerability Reporting** to submit a confidential report directly to the maintainer:

- **[Report a vulnerability privately](https://github.com/magalz/ignis-swarm/security/advisories/new)**

Please include:
- A clear description of the vulnerability and its potential impact.
- Exact steps to reproduce (or a minimal proof-of-concept).
- Affected file(s), OS/platform (macOS, Linux, Windows), and Node.js version.

### Response Timeline
- **Acknowledgement:** Within 72 hours.
- **Triage & Fix Plan:** Within 7 days for confirmed issues.
- **Coordinated Disclosure:** A patched release and advisory will be published once a fix is verified.

---

## Security Architecture & Scope

`ignis-swarm` bundles local lifecycle hooks, a localhost MCP broker daemon and a headless blind review runner. This section states what each protects, and where the protection stops.

### Broker daemon
- **Localhost only.** `ignis-broker` binds to `127.0.0.1` on an ephemeral port, authenticates every HTTP request with a per-run random Bearer token compared with `crypto.timingSafeEqual`, and caps request bodies at 16 MiB.
- **Folder and file permissions.** On POSIX the broker data directory, `audit/` and `spill/` are created with mode `0700`, and the files it writes (`servers.json`, `.env`, `onboarding.json`, trust records, audit logs, spill files, daemon info) are created with mode `0600` (an existing `servers.json` that you made wider keeps its mode); the data directory is tightened to `0700` if it was wider. On Windows these mode bits have no effect: the folders rely on the access control lists inherited from your user profile, so keep `~/.ignis-broker` inside it.
- **Shim execution.** Node/npm `.cmd` shims on Windows are unwrapped to `process.execPath` with `shell: false`; other `.cmd`/`.bat` invocations reject CR, LF, NUL and double quotes in the command and its arguments, and quote the remaining arguments for `cmd.exe`.
- **Program lookup on Windows.** Hooks and scripts set `NoDefaultCurrentDirectoryInExePath`, so a program named without a folder is taken from `PATH`, not from the working folder. Relative folders in your `PATH` are not covered (AGYSWM-235), and how Antigravity itself finds `node` for the hooks and the MCP server is not tested (AGYSWM-236). See [ADR-039](docs/adr/ADR-039-programs-only-from-path.md).

### Secrets
- **`import-mcp` and `register-mcp` move literal secrets to `.env`.** Literal `env` and header values go into `~/.ignis-broker/.env` (mode `0600` on POSIX) as `IGNIS_<SERVER>_<KEY>`, leaving a `${VAR}` reference in `servers.json`. `add-http-mcp --auth-env VAR` only writes a `${VAR}` reference and stores no value; a server you write into `servers.json` by hand keeps whatever you typed. A value containing CR or LF is rejected, because it cannot be stored safely in `.env`. `~/.gemini/config/mcp_config.json` is never modified.
- **`${VAR}` expansion is global-only.** References are expanded from `.env` or the process environment when the broker resolves the config for a call, in the global `servers.json` only. A repository-local config is never expanded.
- **Redaction.** Errors the broker returns (stdio, HTTP and MCP errors, fallback errors, and the errors and fallbacks shown by `status`) mask the expanded `${VAR}` values, header values (and the token after a scheme such as `Bearer`), URL credentials and URL query values, and every stdio `env` value of 4 or more characters, as `***`. Shorter values are not masked. The configs printed by `import-mcp --dry-run`, by `trust`, and by `onboarding --probe` (its `localBrokerConfig` servers) use one separate redactor (`discover-mcp` prints only server names and flags, and a real import prints only names): every `env` and header value becomes `***REDACTED***` whatever its length, and URL credentials, query and fragment are dropped. A JSON parse error in a local config reports only the line and column, never the file's text. A secret an upstream server echoes in a shape the broker does not know is not masked.
- **Audit log.** `PostToolUse` appends one JSON line per `edit_file`, `write_file` or `run_command` call (the matcher in `hooks.json`; other tools are not logged) to `audit/<conversation>.jsonl` in the broker data folder (`~/.ignis-broker/audit/` by default; `IGNIS_BROKER_DATA` or `IGNIS_BROKER_HOME` move it). The `run_command` text and the tool's `error` field are redacted by the same patterns (URL passwords, `Authorization` values, values after secret-looking keys or flags (with one or two dashes), also between backslash-escaped, backtick-escaped or doubled quotes, after `setx API_KEY`, after an index such as `env["DB_PASSWORD"] =` and after `-p` of a `login` command, arrays and objects under a secret-looking key of an error object, and well-known token shapes such as GitHub, GitLab, Slack, OpenAI-style and AWS keys, and JWTs), then the command is cut to 240 characters and the error to 1,000; a secret in another shape stays in the log. When a quoted value after a secret-looking key or flag has no closing quote, everything after its opening quote is redacted; for `Authorization`, only the first word after a known scheme (`Bearer`, `Basic`, `Digest`, `Negotiate`, `Token`) is masked, or the first two words of the value when there is no known scheme (a word ends at a space or a quote; a second word that starts with `--`, or that is a flag such as `-Password`, stays). An unquoted value ends at its first space, with two exceptions that are masked up to the first `;`, `&`, `|`, quote or line end: `Password=` or `Pwd=` in a connection string, after a field such as `Server=` or `User Id=`, and the first field of a quoted `-f`, `-F`, `-d`, `--form`, `--data`, `--field` or `--raw-field` argument (quote not escaped). Other forms of a value with spaces stay in the log, whole or in part. So do, for example, the later words of an `Authorization` value, `headers["Authorization"] = ...`, an array or object after a secret-looking key inside text such as a JSON body, `-Password (ConvertTo-SecureString "...")`, a value that starts with `-` after a one-dash flag, a value between `'\''` pairs inside a single-quoted shell string, and `-p` before the word `login` or after an unpaired quote. The tool's `Path` argument is stored as it is. At 5 MiB the log is renamed to `<conversation>.1.jsonl`, replacing any earlier `.1` file, and a new log starts.

### Repository-local broker configs
A `.agents/ignis-broker.json` can start processes, so it is untrusted by default.
- It is found only inside a git repository, and is **ignored until you run `ignis-broker trust --cwd <repo>`**. The broker stores the SHA-256 of the file's exact bytes; **any edit voids the trust** until you trust it again. Run `trust --list` to review (each entry is `trusted`, `changed` since you trusted it, or `missing` from disk) and `trust --revoke` to withdraw. A config you have not trusted is `untrusted`.
- `${VAR}` is never expanded in a local config, so a repository cannot make the broker read your `.env` or environment.
- A symlinked config, or one that resolves outside its own `.agents` folder, is refused both when you trust it and each time it is loaded.
- **Limits.** The hash covers the config file only: not the scripts or binaries a trusted command runs, which can change without voiding trust. A hard link to the config cannot be detected. Trust means "I accept what this file starts", so read the commands first.
- An agent that runs `node ... ignis-broker.mjs trust` always triggers a confirmation prompt (`force_ask`) from the command guard; only you can approve it.

### Project state and trackers
- **The tracker binding is never read from a committed file.** A project's trackers live in machine-local `.ignis-swarm/project.json`. If git tracks any file under `.ignis-swarm/` (in any letter case), the project state is refused. If git fails inside a git repository, the tracked state is unknown and is also refused. A cloned git repository therefore cannot point the agent at someone else's tracker.
- **The local-brief pointer needs git.** `SessionStart` points the agent at `.ignis-swarm/project-brief.md` only when the workspace has a `.git` entry and git confirms that nothing under `.ignis-swarm/` is tracked. In a folder without git, the local location is not offered and a brief there is not pointed at. Every command that writes project state refuses when the state is tracked or unknown.
- **`SessionStart` injects no project-file text.** The project notices carry fixed sentences, counts and the absolute CLI path only. A path goes into a suggested command only when it holds no control character, double quote (straight or curly), `$`, backtick, `%` or `!` and does not end in a backslash; otherwise `--cwd` is left out, and an unsafe plugin path is printed as `<plugin-root>/scripts/<file>`. A `project.json` or `backlog.json` that does not validate produces a static alert that names the file and never echoes its content.
- **Creating external issues needs confirmation.** A backlog item goes to an external tracker only after the user confirms one batch that names the tracker kind and `ref`, because the issues may be public. When the tracker call fails, the item goes to the local backlog and the agent says so.
- **The brief's secret patterns are a guard, not a guarantee.** The validator refuses a brief over 8 KB, with invalid frontmatter, or containing a known token pattern (private-key and certificate headers, AWS, GitHub, GitLab, Slack and OpenAI-style keys). The setup skill also forbids copying values from `.env` or config files and names a variable instead of its value. A secret in another shape can still be written, so review the brief before committing it.
- **Limits.** In a folder without a `.git` entry (for example an unpacked archive), `.ignis-swarm/project.json` is trusted, so its trackers apply. The safeguard is the external-issue confirmation: check the kind and `ref` before you confirm.

### Command guard (`hooks/command-rules.mjs`)
- **Denied:** `--no-verify` (and `commit -n`) or a `core.hooksPath` override on `commit`, `push`, `merge`, `rebase` and `cherry-pick`, plain force-pushes (`--force`, `-f` or a `+refspec`) whose refspec names `main` or `master`, and deleting those branches remotely, `git reset --hard`, and deleting a filesystem root or home directory.
- **Asks you first (`force_ask`):** other force-pushes (including a bare `git push --force`, and `--force-with-lease` or `--force-if-includes` to any branch, `main` included) and mirror pushes, `git clean` with force, `node ... ignis-broker.mjs trust`, `node ... ignis-update.mjs install`, and command lines nested or large enough that the parser stops analysing them.
- **Limits.** The guard reads the command words of the text the agent sends, through shells, `-c` payloads, pipes and a set of interpreters' expressions. It is not a sandbox: it does not watch what a program does once it runs, it cannot see a command assembled at run time or inside a script file, and a tool it does not know can still do harm. It may also deny a command whose text only mentions a guarded one. Treat it as a guardrail against common mistakes, not a security boundary against a hostile agent.

### Update checks and upgrades
- **Opt-in by default.** `updateAlerts.enabled` defaults to `false` in `~/.ignis-broker/onboarding.json`. When disabled, `SessionStart` makes no network request and injects no update notice.
- **Environment kill switch.** Setting `IGNIS_DISABLE_UPDATE_CHECK=1` (or `true`) disables all update checks and alerts regardless of saved onboarding preferences.
- **Bounded `HEAD`-only version check.** When enabled, `scripts/lib/update-check.mjs` sends a `HEAD` request (`redirect: "manual"`) to the GitHub releases endpoint and parses only a strict `MAJOR.MINOR.PATCH` semver from the `Location` redirect header. No response body is read, and no release notes or untrusted remote text are ever injected into `SessionStart`.
- **Confirmation required for upgrades.** Running `node ... ignis-update.mjs install` always triggers a confirmation prompt (`force_ask`) from the command guard so an agent cannot install or upgrade the plugin without explicit user approval.
- **Local checkout guard & daemon shutdown.** `ignis-update.mjs install` refuses to run when the plugin root is a local git checkout (`.git` present) to protect developer working trees, and stops the local `ignis-broker` daemon before invoking `agy plugin install`.
- **Marketplace `source` validation.** When `agy plugin list` reports a Marketplace installation, `ignis-update.mjs` validates the `source` slug strictly against `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/` before passing `ignis-swarm@<source>` to `agy plugin install`.

### Blind & acceptance review isolation
- **Untrusted input markers.** Every headless run puts the diff or plan between `BEGIN` and `END` lines that carry a random token made for that call, and tells the reviewer to treat that block as data.
- **Hook isolation.** An `agy` headless prompt starts with `[ignis-swarm:headless-review]`, so the plugin's `SessionStart`, `PostInvocation` and `Stop` hooks stand down in that session.
- **What isolation does not cover.** It covers prompts and stop checks only: the `PreToolUse` safety rules and the `PostToolUse` audit log still apply.
- **Headless blind & plan reviews (`scripts/run-blind-review.mjs`, `scripts/run-plan-review.mjs`):**
  - **Antigravity (`agy`):** Runs with `--disable-slash-commands`, an isolated empty temporary `cwd`, and a temporary `--settings` file (`mode 0600`) setting `toolPermission: "strict"`, `allowNonWorkspaceAccess: false`, and deny-all `permissions.deny` (`read_file(*)`, `write_file(*)`, `command(*)`, `read_url(*)`, `execute_url(*)`, `mcp(*)`), so the reviewer receives only the prompt and untrusted diff/plan payload.
  - **Claude Code (`claude`):** Runs with the diff/plan on standard input, no tools (`--tools ""`), no setting sources (`--setting-sources ""`), `--disable-slash-commands`, `--strict-mcp-config` with an empty MCP config, and `--no-session-persistence`.
  - **Codex CLI (`codex`):** Runs with `--sandbox read-only`, `-c approval_policy=never`, and an isolated empty temp `cwd` (with `--skip-git-repo-check`) for both plan reviews and blind reviews; its flags have not been verified against every release.
- **Headless acceptance reviews (`scripts/run-acceptance-review.mjs`):**
  - **Antigravity (`agy`):** Runs in the repository root with `--sandbox`, `--disable-slash-commands`, and a temporary `--settings` file (`mode 0600`) setting `toolPermission: "proceed-in-sandbox"`, `allowNonWorkspaceAccess: false`, `enableTerminalSandbox: true`, and `permissions.deny: ["write_file(*)", "mcp(*)", "execute_url(*)", "read_url(*)"]`.
  - **Claude Code (`claude`):** Runs with `--restricted` (Claude Code 2.1.248 or later), `--tools Read,Grep,Glob`, `--disallowedTools Edit,Write,NotebookEdit`, `--setting-sources ""`, `--disable-slash-commands`, `--strict-mcp-config` and `--no-session-persistence`. It has no shell. Its MCP config names one server made for that review, which gives `git_log`, `git_show` and, with `--checks <file>`, `run_check`. `--allowedTools` lists those and `Read,Grep,Glob`. If that server does not start, the step fails and the chain goes on.
  - **Known risk (Claude acceptance review).** A check runs code of the change under review with your rights and without a sandbox. The reviewer cannot type a command, but it can run any check you listed. The working-tree check catches a moved `HEAD` and changes to tracked or untracked files. It does not see git-ignored files, other branches, the `.git` folder, or anything outside the repository. Keep the checks file out of git: the runner refuses a tracked one, by name only. See [ADR-038](docs/adr/ADR-038-claude-reviewer-without-shell.md) for the other limits.
  - **Codex CLI (`codex`):** Runs with `--sandbox read-only` and `-c approval_policy=never`.
  - **Working-tree immutability enforcement:** Before and after every acceptance step, `snapshotWorkingTree` records `HEAD` SHA, `git status --porcelain=v1 -uall`, and a SHA-256 hash of the working-tree diff. Any working-tree or `HEAD` mutation triggers an immediate fatal abort (`mutatedWorkingTree: true`, `mutatedPaths`) without falling through to later fallback-chain steps.
  - **Submodule changes:** `ignore` settings in `.gitmodules` or git config do not hide a moved submodule, or a changed tracked file in one, from the reviewers. Limits: the diff shows `-dirty` and not the changed lines, a submodule inside a submodule can still hide a change, and a second change in an already dirty submodule is not noticed by the working-tree check (AGYSWM-237). See [ADR-040](docs/adr/ADR-040-submodule-changes-always-shown.md).
- **Native `/swarm` reviewer trade-offs (`swarmHandoff`):**
  - **`@blind-edge-hunter`:** When spawned as a native `/swarm` worker during an `agy` segment handoff, the blind barrier (staying strictly inside the diff without reading plans, trackers, or unrelated repository files) is prompt-enforced rather than OS-sandbox-enforced.
  - **`@acceptance-auditor`:** When spawned as a native `/swarm` worker during an `agy` segment handoff, it runs with `workspace: "inherit"` so it can inspect the live working tree, tests, and `docs/{adr,bdr}/`; read-only / working-tree immutability is prompt-enforced rather than sandbox-enforced.
- **Subagent fallback (`agents/blind-edge-hunter.md`):** Has `grep_search`, `find_by_name`, and `run_command` limited to `git diff`, with no file viewer and `inheritMcp: false`; staying inside the diff is prompt-enforced, and `PreToolUse` blocks un-routed `invoke_subagent` Phase 4 calls.

### DeepSeek ACP workers
- **Loopback gateway with ephemeral auth.** Opt-in DeepSeek Direct API workers route through a local gateway bound strictly to `127.0.0.1` on an ephemeral port, authenticated with a per-run random `Bearer` token compared with `crypto.timingSafeEqual`. Workers run unmodified `agy acp` against your own `DEEPSEEK_API_KEY` with zero OAuth extraction.
- **Strict allowlisted child environment.** `buildWorkerChildEnv` strips parent process environment variables (including `DEEPSEEK_API_KEY` and unrelated secrets) before spawning `agy acp` children, passing only an explicit OS/runtime allowlist plus the loopback gateway endpoint and ephemeral Bearer token. On Windows the allowlist includes `NoDefaultCurrentDirectoryInExePath`.
- **What the broker checks.** It answers the permission requests that `agy` sends. Outside `permissionMode: "full"`, a read, search or write that names a path outside the worker's workspace is refused, as are network requests, and a command is allowed only with the sandbox on (with `sandbox: false`, every command is refused). An approval covers one request. A path on another network share is refused before it is looked up. A path with a control character is refused.
- **What the broker does not check.** It sees only the requests that `agy` sends, and `agy` sends none for your temp folder. In tests with `agy` 1.6.2 on Windows it also sent none for reads inside the workspace. Search patterns are not inspected. `permissionMode: "full"` approves everything.
- **Residual risks.** The check is a filter, not an operating-system boundary. A link can change between the check and the use. A link in the workspace can point to a network share, and looking it up contacts that host. A workspace that is itself given in a rare device form of a share (`\\?\GLOBALROOT\...`) can also lead to a lookup on another host.
- **Accepted risk without OS sandboxing.** The broker does not confine what an approved command does. A command in the sandbox can still read other files of your user, such as `~/.ignis-broker/.env` or `daemon.json`. Keep `sandbox: true` and `isolation: "worktree"` to limit the damage a worker can do.
- **Forbidden permission and isolation pairing.** `permissionMode: "full"` combined with `isolation: "shared"` is rejected before spawning so an unrestricted worker cannot mutate the shared working tree directly.
- **MCP App UI hardening.** `ui/workers-panel.html` (`ui://ignis-swarm/workers.html`) contains zero external URLs and zero `innerHTML` calls (all DOM updates use `textContent` and `createElement`). Interactive controls emit fixed-template `ui/message` payloads to defend against prompt injection from untrusted worker output.

### Unified Workers & Swarm Mission Control
- **Read-only `.system_generated/swarm/` observer.** `scripts/workers/native-swarm.mjs` reads Antigravity's native `.system_generated/swarm/` files (`swarm.json`, `plan.json`, `board.jsonl`, and member state) strictly read-only. It never writes to host swarm state, never posts to the native board, and exposes no mutating control capabilities (`send`, `cancel`, `stop`, `applyDiff`) for native `/swarm` members.
- **Separate `brainDir` realpath containment vs. `member.workspace` validation.** Host metadata under `.system_generated/swarm/` and per-member `.system_generated/logs/transcript.jsonl` logs are resolved with `fs.realpathSync` and rejected unless strictly contained inside the canonical `brainDir` (blocking symlink escapes and path traversal). Worker checkouts referenced by `member.workspace` live outside `brainDir` and are validated separately: diff inspection runs only for `share` or `branch` workspace modes after verifying an existing directory and confirming a git worktree root via `gitToplevel` before running read-only `diffWorktree`.
- **Cooperative reviewer cancellation without signals.** Cancelling a running Level 2 review (`reviewer:<runId>`) writes an atomic `<runId>.cancel` marker file in `~/.ignis-broker/review-runs/` (mode `0600` on POSIX) that active review runners poll cooperatively to trigger their `AbortController` and tear down child processes. `cancelReviewRun` sends no signal on any system, because the process number in a run file can belong to another program once the runner is gone.
- **Secret redaction across native snapshots and review run files.** `redactSecretValues` redacts known explicit secret values (loaded from `~/.ignis-broker/.env` and `DEEPSEEK_API_KEY`, 4+ characters) across native `/swarm` snapshots (board messages, plan titles/summaries, and cached worktree diffs) and review run telemetry on both write and read paths (`~/.ignis-broker/review-runs/<runId>.json` and `<runId>.cancel`). The events and answers of a DeepSeek worker mask only the DeepSeek keys used since the broker started and the gateway token, not other values of `.env`. Its text events are redacted across pieces: an end that could be the start of one of these is held back until the next piece or the end of the turn, where 8 or more held characters become `***` and fewer are shown. A secret that is split by the end of a turn, or a new key that only extends an old one, can still show its last part. Secrets not present in those explicit sources are not masked by pattern matching. Native `/swarm` members and external/chain reviewers always report `estimatedCostUsd: null` so API cost estimates remain scoped exclusively to DeepSeek Direct API workers.

### In Scope
- Command injection, shell/argument breakout, or path traversal in `scripts/` or `hooks/`.
- Secret leakage in `discover-mcp`, `onboarding --probe`, broker status/logs, or spill files.
- Authentication bypass or unauthorized local access against `ignis-broker` HTTP endpoints.
- Guardrail bypasses in `hooks/command-rules.mjs` or `hooks/stop-gate.mjs` (the command guard is a guardrail, not a sandbox; a bypass is in scope when a documented deny or ask rule can be evaded).

### Out of Scope
- Vulnerabilities in third-party MCP servers or external CLIs (`claude`, `codex`, `memtrace`) configured by the user.
- Issues requiring pre-existing local arbitrary code execution as the same OS user.
