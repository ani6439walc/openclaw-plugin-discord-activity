# Repository Guidelines

## Project Structure & Module Organization

This repository contains a TypeScript OpenClaw plugin that reports live tool activity in Discord. Runtime code lives in `src/`; tests are colocated as `src/*.test.ts`. Keep plugin assembly in `src/plugin.ts`, hook orchestration in `src/hooks.ts`, Discord message lifecycle in `src/session.ts`, REST behavior in `src/discord-api.ts`, and pure ANSI rendering in `src/render.ts`. SDK bridge modules (`src/api.ts`, `src/index.ts`, and `src/token.ts`) also live under `src/` so `dist/` stays flat. User-facing configuration is declared in `openclaw.plugin.json`.

For targeted discovery, prefer CodeGraph prompts such as:

```bash
codegraph explore "plugin lifecycle hooks rendering discord status"
codegraph explore "<target symbol or behavior> affected tests"
```

Load detailed source only as needed.

## Hindsight recall activity

For changes to the memory status row, follow the event from [src/hindsight-memory-status.ts](src/hindsight-memory-status.ts) through `onHindsightMemoryPipelineEvent` in [src/hooks.ts](src/hooks.ts) to the group header in [src/render.ts](src/render.ts). See [Hindsight automatic recall](README.md#hindsight-automatic-recall) for the displayed states.

- Keep distinct decision, recall, and summary entries for each `runId` and `recallId`. A terminal event can arrive without a start. A duplicate or late start must preserve an accepted terminal result. Carry a decision note only to completed recall and summary results for the same pair.
- Use the producer's `totalDurationMs` for a terminal summary header, including empty, failed, and cancelled summaries. Fall back to stage `durationMs` when the total is missing or invalid. A recall-only header uses its own `durationMs`.
- Render fixed labels and validated counts, timings, and probabilities. Keep recalled text, citations, provider errors, and private decision metadata out of renderable fields. Exercise the rendered header and result together in [src/hindsight-memory-status.test.ts](src/hindsight-memory-status.test.ts). Skill Harness uses the same Decision number validation and its own fallback reason allowlist.

## Build, Test, and Development Commands

The build and integration tests target the [OpenClaw `2026.12.21` plugin SDK](https://github.com/openclaw/openclaw/tree/65b513ad40242d1357f02104f3d2a30d1681f6d6/src/plugin-sdk). The compatibility suite checks the `plugin-entry` and `runtime-env` entrypoints and the version pins. This SDK alignment changes the package metadata and dependency graph.

- `pnpm install --frozen-lockfile` installs the pinned dependency graph.
- `pnpm run typecheck` runs strict TypeScript checks without emitting files.
- `pnpm run test` runs the complete Vitest suite.
- `pnpm run format` formats Markdown, JSON, and TypeScript with Prettier.
- `pnpm run build` cleans and compiles runtime files into `dist/`.
- `pnpm pack --dry-run` verifies the published package contents.

Run format, typecheck, and tests before handoff. Also run build and package checks for runtime, manifest, SDK, or release changes.

## Coding Style & Naming Conventions

Use Prettier defaults with two-space indentation. Keep TypeScript strict, prefer `unknown` plus narrowing over `any`, and use ESM imports with `.js` suffixes for local modules. Name functions and variables in `camelCase`, types in `PascalCase`, constants in `UPPER_SNAKE_CASE`, and files with descriptive kebab-case names. Keep rendering pure and Discord API calls out of hooks and renderers.

## Testing Guidelines

Tests use Vitest and follow `*.test.ts`. Add focused regression coverage beside the affected module; there is no numeric coverage threshold. Assert observable behavior, including failure and race-sensitive paths. Never delete or weaken tests to obtain a passing build.

## Commit & Pull Request Guidelines

Follow the repository’s summary-only conventional style, for example `fix: preserve direct reply routing` or `docs: clarify package checks`. Keep commits narrowly scoped. Pull requests should explain behavior, verification commands, and related issues; include screenshots only for visible Discord output changes. Confirm CI passes on supported Node versions before merging.

## Security & Configuration

Never commit Discord tokens or OpenClaw secrets. Keep public defaults synchronized across `src/config.ts`, `openclaw.plugin.json`, and `README.md`. Discord failures must remain fail-open so status reporting never blocks the agent reply.
