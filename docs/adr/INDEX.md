# Architecture Decision Records (ADRs)

| ID | Title | Status | File | Date |
| :--- | :--- | :--- | :--- | :--- |
| ADR-001 | Zero-Dependency Node.js ESM Dual-Interface Broker Daemon | Accepted | [ADR-001-node-esm-broker-daemon-architecture.md](ADR-001-node-esm-broker-daemon-architecture.md) | 2026-11-26 |
| ADR-002 | Local-First Config Resolution with Automatic Global Fallback | Accepted | [ADR-002-local-first-config-with-global-fallback.md](ADR-002-local-first-config-with-global-fallback.md) | 2026-11-26 |
| ADR-003 | Per-Workspace Process Pooling and Cross-Platform Tree Cleanup | Accepted | [ADR-003-per-workspace-pooling-and-cross-platform-cleanup.md](ADR-003-per-workspace-pooling-and-cross-platform-cleanup.md) | 2026-11-26 |
| ADR-004 | Opt-In Onboarding and Deterministic Compaction Checkpoints | Accepted | [ADR-004-onboarding-and-compaction-checkpoints.md](ADR-004-onboarding-and-compaction-checkpoints.md) | 2026-11-26 |
| ADR-005 | Cross-Platform Headless Blind Review Runners | Accepted | [ADR-005-headless-blind-review-runners.md](ADR-005-headless-blind-review-runners.md) | 2026-11-26 |
| ADR-006 | Enforced Phase 4 Blind Review Routing, 2-Stage Onboarding QOL & Payload-Only Slash Handoffs | Accepted | [ADR-006-enforced-phase4-blind-review-routing.md](ADR-006-enforced-phase4-blind-review-routing.md) | 2026-11-26 |
| ADR-007 | Trust Gate for Repository-Local Broker Configs | Accepted | [ADR-007-local-config-trust.md](ADR-007-local-config-trust.md) | 2026-11-27 |
| ADR-008 | Per-Workspace Review State and Explicit Verdict Contract | Accepted | [ADR-008-per-workspace-review-state-and-verdict.md](ADR-008-per-workspace-review-state-and-verdict.md) | 2026-11-27 |
| ADR-009 | Node.js 22 Minimum and the CI Matrix | Accepted | [ADR-009-node-22-minimum.md](ADR-009-node-22-minimum.md) | 2026-11-27 |
| ADR-010 | Ephemeral Self-Ignored Workspace State (.ignis-swarm/) | Accepted | [ADR-010-ephemeral-workspace-state.md](ADR-010-ephemeral-workspace-state.md) | 2026-11-28 |
| ADR-011 | Adaptive Planning, Phase 0 Plan Review, and Mode Handoffs | Accepted | [ADR-011-adaptive-planning-plan-review-and-mode-handoffs.md](ADR-011-adaptive-planning-plan-review-and-mode-handoffs.md) | 2026-11-28 |
| ADR-012 | Stop-Gate Loop-Breaker by Observed Host Payloads and No File-Name Exemption | Accepted | [ADR-012-stop-gate-loop-breaker.md](ADR-012-stop-gate-loop-breaker.md) | 2026-11-29 |
| ADR-013 | Remove Mixed, Deep Review, Completed Status and Handoff Files, with Read-Accept and Write-Refuse | Accepted | [ADR-013-removed-planning-surface-read-accept-write-refuse.md](ADR-013-removed-planning-surface-read-accept-write-refuse.md) | 2026-11-29 |
| ADR-014 | Three Plan-Review Strategies and an Inert `--fallback` Flag | Accepted | [ADR-014-three-plan-review-strategies.md](ADR-014-three-plan-review-strategies.md) | 2026-11-29 |
| ADR-015 | Atomic Active-Plan Creation with `prepare` | Accepted | [ADR-015-atomic-plan-creation-with-prepare.md](ADR-015-atomic-plan-creation-with-prepare.md) | 2026-11-29 |
| ADR-016 | One Closure Step for Every Execution Mode and Single-Source Launch Payloads | Accepted | [ADR-016-one-closure-all-execution-modes.md](ADR-016-one-closure-all-execution-modes.md) | 2026-11-29 |
| ADR-017 | Project Brief in Native Rules, Deterministic Freshness and a Four-Step Closure | Accepted | [ADR-017-project-brief-in-native-rules.md](ADR-017-project-brief-in-native-rules.md) | 2026-11-30 |
| ADR-018 | Per-Project Tracker Binding and a Local Backlog | Accepted | [ADR-018-per-project-trackers-and-backlog.md](ADR-018-per-project-trackers-and-backlog.md) | 2026-11-30 |
| ADR-019 | Opt-In, Token-Minimal Plugin Update Alerts | Accepted | [ADR-019-opt-in-plugin-update-alerts.md](ADR-019-opt-in-plugin-update-alerts.md) | 2026-11-30 |
| ADR-020 | DeepSeek ACP Worker Pool, Loopback Gateway Shim, and MCP App Side Panel | Accepted | [ADR-020-deepseek-acp-workers-and-mcp-app-panel.md](ADR-020-deepseek-acp-workers-and-mcp-app-panel.md) | 2026-12-09 |
| ADR-021 | Configurable Review Fallback Chains | Accepted | [ADR-021-configurable-review-fallback-chains.md](ADR-021-configurable-review-fallback-chains.md) | 2026-12-10 |
| ADR-022 | Workspace Lifecycle Transitions and Archive Reason Validation | Accepted | [ADR-022-workspace-lifecycle-transitions-and-archive-validation.md](ADR-022-workspace-lifecycle-transitions-and-archive-validation.md) | 2026-12-10 |
| ADR-023 | Section-Isolated Tolerant Onboarding Load with Fail-Closed Review Routing and Diagnostics | Accepted | [ADR-023-section-isolated-onboarding-load-and-diagnostics.md](ADR-023-section-isolated-onboarding-load-and-diagnostics.md) | 2026-12-10 |
| ADR-024 | Local Broker Trust Servers Shape Guard and Single-Read Hash-Summary Binding | Accepted | [ADR-024-local-broker-trust-shape-guard-and-single-read-binding.md](ADR-024-local-broker-trust-shape-guard-and-single-read-binding.md) | 2026-12-10 |
| ADR-025 | Unified Swarm and Reviewer Mission Control Board | Accepted | [ADR-025-unified-swarm-and-reviewer-board.md](ADR-025-unified-swarm-and-reviewer-board.md) | 2026-12-10 |
| ADR-026 | Reviewer Model Policy: Neon or Carbon Among Gemini Models | Accepted | [ADR-026-reviewer-model-policy.md](ADR-026-reviewer-model-policy.md) | 2026-12-22 |
| ADR-027 | The Phase 4 Gate and Review Settings Fail Closed | Accepted | [ADR-027-phase4-gate-fails-closed.md](ADR-027-phase4-gate-fails-closed.md) | 2026-12-22 |
| ADR-028 | Strict Approval, Loose Rejection in the Review Verdict | Accepted | [ADR-028-strict-review-verdict.md](ADR-028-strict-review-verdict.md) | 2026-12-22 |
| ADR-029 | Resuming a Hybrid Review Chain | Accepted | [ADR-029-resume-hybrid-review-chain.md](ADR-029-resume-hybrid-review-chain.md) | 2026-12-22 |
| ADR-030 | Headless Reviewers Are Isolated from the Plugin Hooks | Accepted | [ADR-030-headless-reviewer-isolation.md](ADR-030-headless-reviewer-isolation.md) | 2026-12-22 |
| ADR-031 | Unsafe Paths Are Left Out of Suggested Commands | Accepted | [ADR-031-paths-in-suggested-commands.md](ADR-031-paths-in-suggested-commands.md) | 2026-12-22 |
| ADR-032 | DeepSeek Models, Thinking and Restored Reasoning | Accepted | [ADR-032-deepseek-models-thinking-and-restored-reasoning.md](ADR-032-deepseek-models-thinking-and-restored-reasoning.md) | 2026-12-22 |
| ADR-033 | A Tool Call Whose HTTP Answer Is Lost Is Not Repeated | Accepted | [ADR-033-lost-http-answer-not-repeated.md](ADR-033-lost-http-answer-not-repeated.md) | 2026-12-22 |
| ADR-034 | The Daemon Lock and a Newer Daemon | Accepted | [ADR-034-daemon-lock-and-newer-daemon.md](ADR-034-daemon-lock-and-newer-daemon.md) | 2026-12-22 |
| ADR-035 | Worker Settings and Cost | Accepted | [ADR-035-worker-settings-and-cost.md](ADR-035-worker-settings-and-cost.md) | 2026-12-22 |
| ADR-036 | What a DeepSeek Worker May Read, and Permissions That Cover One Request | Accepted | [ADR-036-worker-reads-and-one-time-permissions.md](ADR-036-worker-reads-and-one-time-permissions.md) | 2026-12-22 |
| ADR-037 | Failed Panel Actions and Finished Review Verdicts | Accepted | [ADR-037-failed-panel-actions-and-finished-verdicts.md](ADR-037-failed-panel-actions-and-finished-verdicts.md) | 2026-12-22 |
| ADR-038 | The Claude Acceptance Reviewer Has No Shell and Gets Its Tools From a Server Made for One Review | Accepted | [ADR-038-claude-reviewer-without-shell.md](ADR-038-claude-reviewer-without-shell.md) | 2026-12-22 |
| ADR-039 | Programs Are Looked Up in PATH, Not in the Working Folder | Accepted | [ADR-039-programs-only-from-path.md](ADR-039-programs-only-from-path.md) | 2026-12-22 |
| ADR-040 | Submodule Changes Are Always Shown to Reviewers | Accepted | [ADR-040-submodule-changes-always-shown.md](ADR-040-submodule-changes-always-shown.md) | 2026-12-22 |
| ADR-041 | JSON Messages End at a Newline Only | Accepted | [ADR-041-json-messages-end-at-newline.md](ADR-041-json-messages-end-at-newline.md) | 2026-12-22 |
| ADR-042 | Each Kind of Swarm Worker Has a Default Model | Accepted | [ADR-042-worker-models-by-kind.md](ADR-042-worker-models-by-kind.md) | 2026-12-22 |
| ADR-043 | A Swarm Worker Needs an Explicit Model | Accepted | [ADR-043-swarm-worker-explicit-model.md](ADR-043-swarm-worker-explicit-model.md) | 2026-12-22 |
| ADR-044 | The End of a DeepSeek Worker Is Reported as It Is | Accepted | [ADR-044-worker-ends-reported-as-they-are.md](ADR-044-worker-ends-reported-as-they-are.md) | 2026-12-23 |
| ADR-045 | On Windows a Child Is Ended Only While It Still Runs | Accepted | [ADR-045-end-children-only-while-they-run.md](ADR-045-end-children-only-while-they-run.md) | 2026-12-23 |
| ADR-046 | Git Is Asked Once for Facts That Are Needed Together | Accepted | [ADR-046-git-facts-asked-once.md](ADR-046-git-facts-asked-once.md) | 2026-12-23 |
| ADR-047 | The Stop Gate Lets the Turn End When Git Is Late | Accepted | [ADR-047-late-git-lets-the-turn-end.md](ADR-047-late-git-lets-the-turn-end.md) | 2026-12-23 |
| ADR-048 | Cancelling a Review Sends No Signal | Accepted | [ADR-048-cancel-sends-no-signal.md](ADR-048-cancel-sends-no-signal.md) | 2026-12-23 |
| ADR-049 | A Stop Wins Over the Start of a Worker | Accepted | [ADR-049-stop-wins-over-the-start-of-a-worker.md](ADR-049-stop-wins-over-the-start-of-a-worker.md) | 2026-12-23 |
| ADR-050 | A Change Cannot Keep Its Own Lines Out of the Review | Accepted | [ADR-050-newly-marked-files-are-shown-to-reviewers.md](ADR-050-newly-marked-files-are-shown-to-reviewers.md) | 2026-12-23 |
| ADR-051 | The Command Guard Reads Options After an Argument in Parentheses | Accepted | [ADR-051-parentheses-are-an-argument-of-git.md](ADR-051-parentheses-are-an-argument-of-git.md) | 2026-12-23 |
| ADR-052 | A Worker Session Is Marked by Its Environment | Accepted | [ADR-052-a-worker-session-is-marked-by-its-environment.md](ADR-052-a-worker-session-is-marked-by-its-environment.md) | 2026-12-23 |
| ADR-053 | A Continued Deletion Passes Only With Relative Targets | Accepted | [ADR-053-a-continued-deletion-passes-only-with-relative-targets.md](ADR-053-a-continued-deletion-passes-only-with-relative-targets.md) | 2026-12-23 |
| ADR-054 | Redirections Get a Second Reading | Accepted | [ADR-054-redirections-get-a-second-reading.md](ADR-054-redirections-get-a-second-reading.md) | 2026-12-23 |
| ADR-055 | A Tool Call Is Repeated Only When It Surely Did Not Run | Accepted | [ADR-055-a-tool-call-is-repeated-only-when-it-surely-did-not-run.md](ADR-055-a-tool-call-is-repeated-only-when-it-surely-did-not-run.md) | 2026-12-23 |
| ADR-056 | The Full Suite Runs Eight Files at a Time | Accepted | [ADR-056-the-full-suite-runs-eight-files-at-a-time.md](ADR-056-the-full-suite-runs-eight-files-at-a-time.md) | 2026-12-24 |
| ADR-057 | On macOS the Input of a Synchronous Child Reaches It as a File | Accepted | [ADR-057-on-macos-input-reaches-a-child-as-a-file.md](ADR-057-on-macos-input-reaches-a-child-as-a-file.md) | 2026-12-24 |
| ADR-058 | Worker Providers Behind One Contract, One Route per Worker, and a Cost That Can Be Unknown | Accepted | [ADR-058-worker-providers-behind-one-contract.md](ADR-058-worker-providers-behind-one-contract.md) | 2026-12-24 |
| ADR-059 | No Command of a Worker or a Reviewer Leaves the Sandbox | Accepted | [ADR-059-no-command-leaves-the-sandbox.md](ADR-059-no-command-leaves-the-sandbox.md) | 2026-12-25 |
| ADR-060 | Claude's Message Format in the Gateway, and Reviewers on the User's Own Keys | Accepted | [ADR-060-claude-format-and-reviewers-on-the-users-keys.md](ADR-060-claude-format-and-reviewers-on-the-users-keys.md) | 2026-12-25 |
| ADR-061 | The Panel Changes Settings, and Receives Keys Only Sealed | Accepted | [ADR-061-panel-settings-and-sealed-keys.md](ADR-061-panel-settings-and-sealed-keys.md) | 2026-12-25 |
| ADR-062 | A Codex Review Step May Have an Effort | Accepted | [ADR-062-codex-effort.md](ADR-062-codex-effort.md) | 2026-12-25 |
| ADR-063 | A Swarm Tab with the Posts of Every Worker | Accepted | [ADR-063-swarm-tab-and-feed.md](ADR-063-swarm-tab-and-feed.md) | 2026-12-25 |
| ADR-064 | A Review Says When a Key of the Environment May Pay, and Can Use the Plan Only | Accepted | [ADR-064-environment-keys-of-external-clis.md](ADR-064-environment-keys-of-external-clis.md) | 2026-12-26 |
| ADR-065 | HOL Plugin Scanner CI with a Pinned Action and a Read-Only Token | Accepted | [ADR-065-hol-plugin-scanner-ci.md](ADR-065-hol-plugin-scanner-ci.md) | 2026-12-26 |
| ADR-066 | Code Intelligence Comes from the Server the User Has, or from mcpls | Accepted | [ADR-066-code-intelligence-by-a-language-server.md](ADR-066-code-intelligence-by-a-language-server.md) | 2026-12-26 |
| ADR-067 | Claude Code Runs as a Worker on the User's Own Plan | Accepted | [ADR-067-claude-code-as-a-worker.md](ADR-067-claude-code-as-a-worker.md) | 2026-12-26 |

ADR-017 refines ADR-010 and ADR-016, ADR-018 refines the tracker part of ADR-004, ADR-019 extends ADR-004 and updates the wizard numbering in ADR-018, ADR-020 extends ADR-001, ADR-003, ADR-004, and ADR-009, ADR-021 refines ADR-005, ADR-006, ADR-008, ADR-011, and ADR-014, ADR-022 refines ADR-013 and ADR-015, ADR-023 refines ADR-014 and ADR-021, ADR-024 refines ADR-007, ADR-025 extends ADR-020 and ADR-021, ADR-026 refines ADR-021, ADR-027 refines ADR-005, ADR-006, ADR-019, and ADR-023, ADR-028 refines ADR-008, ADR-029 refines ADR-021 and extends ADR-008, ADR-030 refines ADR-005, ADR-012, and ADR-021, ADR-031 refines ADR-007, ADR-014, and ADR-017, ADR-032 refines ADR-020, ADR-033 refines ADR-002, ADR-034 refines ADR-001, ADR-035 refines ADR-020 and ADR-023, ADR-036 refines ADR-020, ADR-037 refines ADR-020 and ADR-025, ADR-038 refines ADR-005, ADR-021 and ADR-030, ADR-039 refines ADR-038, ADR-040 refines ADR-005, ADR-020 and ADR-021, ADR-041 refines ADR-001, ADR-020 and ADR-038, ADR-042 refines ADR-026, ADR-043 refines ADR-006 and ADR-026, ADR-044 refines ADR-020, ADR-045 refines ADR-003 and ADR-020, ADR-047 refines ADR-006 and ADR-012, ADR-048 refines ADR-025, ADR-049 refines ADR-020 and ADR-044, ADR-050 refines ADR-005, ADR-040 and ADR-047, ADR-051 refines ADR-006, ADR-052 refines ADR-020, ADR-053 refines ADR-006, ADR-054 refines ADR-006, ADR-055 refines ADR-002 and ADR-033, ADR-058 refines ADR-020, ADR-025, ADR-032 and ADR-035, ADR-059 refines ADR-030 and ADR-036, ADR-060 refines ADR-020, ADR-021, ADR-025, ADR-030, ADR-035 and ADR-058, ADR-061 refines ADR-020 and ADR-025, ADR-062 refines ADR-005, ADR-011, ADR-021 and ADR-061, ADR-063 refines ADR-025 and ADR-061, ADR-064 refines ADR-005, ADR-021 and ADR-061, ADR-066 refines ADR-004 and ADR-061, and ADR-067 refines ADR-005 and ADR-061; the later ADR wins where they differ.
