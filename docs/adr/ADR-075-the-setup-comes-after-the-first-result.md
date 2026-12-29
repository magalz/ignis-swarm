---
id: ADR-075
title: "The Setup Comes After the First Result"
status: accepted
date: 2026-12-29
superseded_by: null
issues: [AGYSWM-415, AGYSWM-418]
scope: [hooks/session-start.mjs, skills/ignis-onboarding, skills/ignis-project-setup, rules/AGENTS.md]
---

# ADR-075: The Setup Comes After the First Result

**Refines ADR-004 (decision 4) and ADR-017 (section 7).**

## Context
The session-start notice told the agent to load the setup before the user's request. On a clean install of 2.3.0 in Antigravity 2.43, the request "review my uncommitted changes" got a long text and a form with seven questions, and no review. The review ran only after "Skip the setup". It then found the bug that was planted in the test project, with the default reviewer.

The seven questions are not needed for that. Without an `onboarding.json` the state already loads with safe defaults: the review chain is `agy/gemini-4-neon-high`, and plugin workers, update alerts, the plan review and external CLIs are off.

The notice about the project setup had the same order: "Before the user's request, offer it".

## Decision
- **The request first.** Both notices tell the agent to do the user's request first. The first-run notice adds: with the current settings, and with no setup question before the result.
- **One offer, after the result, in one sentence.** The setup skills load only when the user accepts the offer or asks for the setup; the project setup also loads for "never", which it records. For the first-run setup, a refusal runs `onboarding --skip`, so the offer does not come back. When a stored setting is damaged, that command refuses to save: the agent shows the error and never resets by itself.
- **The reviewer is named.** The notice asks the agent to say which reviewer did a review.
- **The tag of the notice** is now `[First-Run Setup Pending]`; "Required" said the opposite of this decision.

What counts as done (ADR-004), the questions of the wizard and the panel's **Start setup** stay as they are. A damaged `onboarding.json` still leaves the review unconfigured, and the runners still refuse to run (ADR-027). When the file cannot be read, a notice of its own, `[Setup File Unreadable]`, says so and offers the repair after the result.

## Rejected
- Saving the defaults at the first session: it would write a choice that the user did not make, and the setup would never be offered.
- A shorter wizard before the request: any question before the result has the same cost for a person who is trying the plugin.

## Consequences
- The order depends on the model following the notice. The hook can only add text.
- While the setup is pending and the user ignores the offer, it comes back in the next session, once.

## Verification & Links
- **Code / Contracts:** `hooks/session-start.mjs` (`buildOnboardingNotice`, `buildUnreadableSetupNotice`, `buildProjectNotices`), `skills/ignis-plan/references/mode-adaptation.md`
- **Tests:** `tests/session-start.test.mjs`; default chain without a file: `tests/blind-review-runner.test.mjs`, `tests/acceptance-review-runner.test.mjs`, `tests/subagent-gate.test.mjs`
- **Tracker:** AGYSWM-415, AGYSWM-418
