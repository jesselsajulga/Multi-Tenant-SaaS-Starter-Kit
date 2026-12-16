# Workflow: which skills, tools and agents to use

Standing instruction from the project owner. Pick by task size; the smallest set that fits.
Project rules (CLAUDE.md) win over any skill: no commits, pushes, branches or destructive
operations without explicit approval, and tests never touch the dev database unguarded.

## By task

| Task | Use |
|---|---|
| New feature or behavior change (e.g. a roadmap phase) | `superpowers:brainstorming` → `superpowers:writing-plans` (plan file, owner approves) → `superpowers:test-driven-development` while coding |
| Bug, failing test, unexpected behavior | `superpowers:systematic-debugging` before any fix |
| Small fix or one-file change | Ponytail only (no brainstorming or plan) |
| Any code change, before calling it done | `superpowers:verification-before-completion`, then `ponytail:ponytail-review` |
| Repo-wide audit | `ponytail:ponytail-audit`; security focus: `security-reviewer` agent |
| Frontend pages and components | `agent-skills:frontend-ui-engineering`; Next.js docs in `apps/web/node_modules/next/dist/docs/` |
| Library or API docs | ctx7 (see `context7.md`) |
| Symbol-level code reading or edits | Serena (`initial_instructions` once per session) |
| Code relationships | Graphify, only if fresh; otherwise Serena |
| Large output (logs, test runs, big files) | Context Mode `ctx_execute` |
| Commit split or git questions | `agent-skills:git-workflow-and-versioning` (propose; owner approves) |

## Agents (standing approval to use them for these)

- `Explore`: wide searches across many files when only the conclusion is needed.
- `security-reviewer` / `agent-skills:code-reviewer`: independent review of a finished phase.
- `superpowers:dispatching-parallel-agents`: two or more independent, read-only research tasks.

Agents cannot run shell commands here (guardrails), so tests, migrations and database work
stay in the main session. Do not use agents for small tasks.

## Roadmap tracking

After finishing work on a `ROADMAP.md` item, update it in the same turn: `[x]` when done and
verified, `[~]` when partly done (say what is left on the item), and adjust its note if the
outcome differs from the plan. Add items discovered along the way to the right phase. Update the
"Last updated" date and the "You are here" line when a phase changes. Never tick an item that is
untested or only proposed.

## Reporting

End each task with one line: skills and agents used, and any that applied but were skipped (and why).
