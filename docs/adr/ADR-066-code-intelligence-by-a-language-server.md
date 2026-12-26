---
id: ADR-066
title: "Code Intelligence Comes from the Server the User Has, or from mcpls"
status: accepted
date: 2026-12-26
superseded_by: null
issues: [AGYSWM-354]
scope: [scripts/lib/code-intelligence.mjs, scripts/broker/code-intelligence-setup.mjs, scripts/broker/onboarding.mjs, scripts/broker/supervisor.mjs, scripts/ignis-broker.mjs, scripts/ignis-project.mjs, hooks/session-start.mjs, scripts/workers/settings-service.mjs, ui/setup.js, ui/settings.js, skills/ignis-broker/references/code-intelligence.md]
---

# ADR-066: Code Intelligence Comes from the Server the User Has, or from mcpls

**Refines ADR-004 and ADR-061.**

## Context
- An agent finds the callers of a function by text search. For a common name the result has many false matches, and in a small study the precision was 0.76 against 1.00 for a language server.
- The same studies show the limits. Agents seldom use such a tool when it is only offered, navigation tools alone lowered the success of two models by about 5 points, and text search is better for a rename in many files. None of them tested Antigravity or `/swarm`.
- Antigravity ignores a language server that a plugin declares. The way in is an MCP server behind the broker.
- The onboarding knew one server by name, Memtrace. A user with another server had no support, and a user with none had no option.
- A language server is a program of the computer, not of the project. The project only decides which languages matter, and the general onboarding does not look at a project.

## Options Considered
1. **Write a language-server client in the broker (rejected):** much protocol code for a gain that is not measured yet.
2. **Install language servers for the user (rejected):** the plugin installs nothing by itself, and a wrong global install is hard to undo.
3. **Ask for the languages in the general onboarding (rejected):** it does not know the projects.
4. **Use the server the user has, or help to set up one MCP server, `mcpls`, and check the languages per project (chosen).**

`mcpls` was chosen because it is one program without a runtime, it starts a language server only when a file of its language is asked for, it can offer a short list of tools, and it has a check that prints JSON.

## Decision
- `onboarding.json` has a section `codeIntelligence: { server }`, `null` for none. The choices are a server that was found (Memtrace, Serena, `mcpls` or another language-server MCP), `mcpls` set up by the plugin, or none. An older setup with Memtrace on reads as Memtrace.
- The plugin downloads and installs nothing. It shows the commands, and the user runs them. For `mcpls` on Windows the command is our own: the installer of the project stops at the checksum files of its releases ([bug-ops/mcpls#1181](https://github.com/bug-ops/mcpls/issues/1181)). It downloads the same release, compares the checksum and unpacks it in the same folder.
- For `mcpls` the plugin writes `mcpls.toml` in the folder of the broker, with five read-only tools and every known language started on demand. It registers the server with one instance per workspace, so each worktree of a worker has its own index. A server the user registered is never overwritten, and its configuration is theirs. When the program of the registration is gone or the registration is turned off, `mcpls` counts as not set up, and the user is offered to set it up again. A failed set-up leaves the files as they were.
- The languages are checked per project, only when the server is the one the plugin set up: in the project setup, after the approval of a plan for a new project or of one that adds a language, and once at a session start when a new language appears. The notice at session start waits until the onboarding is done or skipped, so a first session shows one request at a time. The answers are kept in `project.json`. Nothing waits for an installation.
- The check starts the language servers in an empty folder. A language server can run code of the project it opens, so a check never opens the project. Session start only looks for the programs.
- One reference tells the agents when to ask the server and when to search text. The skills and the brief of a worker point to it.
- The broker counts the calls per server and tool since it started, without arguments, so it can be seen whether the agents use it.

## Consequences
- The gain is not proved for this plugin. A trial with fixed tasks, with and without the server, decides whether the step stays.
- When the user agrees to a language server, it runs with the rights of the user, and some of them run build scripts of the project. The setup says so.
- `mcpls` is young and has one main maintainer. The choice is one section and one module, so another server can take its place.
- The commands and the names of the programs are kept in a list, and a new language needs a new entry.
- "Ready" means that the language server started. It can still need the dependencies of the project to answer well.
