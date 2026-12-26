# Code Intelligence: When to Ask the Server

A code-intelligence server knows which code uses a symbol. Text search only knows where a word appears.

## 1. Find the server (once per session)
**Your brief names a server and its kind: go straight to section 2.** Otherwise ask the broker.

`<broker-cli>` is the absolute path to `scripts/ignis-broker.mjs`: from this file's folder, `../../../scripts/ignis-broker.mjs`.
```bash
node "<broker-cli>" code-intelligence --json
```
- `server: null`, or the command fails: search text and skip the rest of this file.
- Otherwise `server` is the name to call and `kind` tells which tools it has. Section 3 is for `mcpls`, section 5 for the others.

## 2. Server or text search
| Question | Use |
| --- | --- |
| Who calls or uses this symbol? Above all when its name is common (`get`, `run`, `load`) | server |
| What implements this interface or method? | server |
| Where is the symbol at this position defined? | server |
| Did my edit break the types in this file? | server, then the project's own check |
| Where is the code about a topic, or the file that defines a name? | text search |
| Rename in many files | text search; the server can list the uses first |
| Comments, strings, configuration, documentation | text search |

## 3. The calls (`mcpls`)
| To get | Tool | Arguments |
| --- | --- | --- |
| Callers and uses | `get_references` | `file_path`, `symbol_name`, `context: "enclosing_symbol"` |
| Implementations | `go_to_implementation` | `file_path`, `symbol_name` |
| Definition | `get_definition` | `file_path`, `line`, `character` of a use |
| Errors in a file | `get_diagnostics` | `file_path` |
| Symbols by name | `workspace_symbol_search` | `query`; only after another call has started the language |

- `file_path` is absolute, with `/` also on Windows. `line` and `character` start at 1, in the arguments and in the answers: report the line of an answer as it is.
- `symbol_name` works only in the file that **defines** the symbol. Find that file by text search, or give `line` and `character` of any use instead.
- Several symbols with the same name: add `container` (the class or module) or `symbol_kind`.

With the broker tool:
```text
broker_call({ server: "<server>", tool: "get_references", cwd: "<worktree>",
  arguments: { file_path: "<worktree>/src/a.ts", symbol_name: "load", context: "enclosing_symbol" } })
```
With a shell only (keep `--stdin`: older PowerShell breaks the quotes of `--args`; it also breaks accents, so write them as `\u00e7`):
```bash
echo '{"file_path":"<worktree>/src/a.ts","symbol_name":"load","context":"enclosing_symbol"}' | node "<broker-cli>" call "<server>" get_references --cwd "<worktree>" --stdin
```

## 4. Rules
- **`cwd` is always your own worktree**, never the main checkout: each worktree has its own index.
- The first question can take about 10 seconds. On `indexing_in_progress: true` the answer is incomplete: wait a few seconds and ask again.
- An empty answer is no proof that nothing uses the symbol. Check with a text search before you delete or change it. `truncated: true` means that there are more.
- After one failure of the server, go back to text search. Wrong arguments are not such a failure: correct them once.

## 5. Other servers
Read the arguments first with `broker_describe` (shell: `describe <server> <tool>`).
- **Memtrace:** `get_symbol_context` for callers and callees, `get_impact` before a change, `find_code` for a topic. Its index can be older than your worktree: read the file before you edit it.
- **Serena:** `find_referencing_symbols` for callers, `find_symbol` for a definition. It must be registered with `--project-from-cwd` and per workspace; otherwise it can answer about another project.
- **Any other:** `broker_list` with its name shows the tools (shell: `list <server>`).
