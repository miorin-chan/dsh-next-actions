# Agent Guidelines

Bundle-specific rules for `@miorin/dsh-next-actions`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, `plugins/AGENTS.md`, and `.agents/skills/`.

## Scope

Keep this plugin minimal: before adding a mechanism, confirm that it serves the core path
of a glance, a click, and an edit in the composer.
When the implementation falls short of the product design, record the gap and propose a fix;
changing a product goal needs user authorization.

## Documentation and locales

- Read [DESIGN.md](DESIGN.md) before changing product behavior, and index implementation notes
  and verification records in [docs/README.md](docs/README.md).
- Write design and development documents in Chinese.
  Module roles and rendering are in the [implementation notes](docs/IMPLEMENTATION.md); installation, build,
  test, release, and pending UI checks are in the [development guide](docs/development.md).

## Structure and boundaries

- The build inlines `src/lib/normalize.ts` into the Host bundle and adds the `window.__ModuleLoader__` envelope;
  the client source exports only `inject` and `apply`.
- Import DSH packages as types only; the artifacts have no `@deepseek-ai/*` runtime dependency.
- Normalization tests import `src/lib/normalize.ts` directly; Host, Client, and contract tests load the built artifacts.
- Confine dependencies on DSH-internal shapes (event payloads, slot services, Chat snapshot slices,
  and the input facade) to local structural types, mark them as internal where they are used,
  and recheck them after a DSH upgrade.
- Name things by what callers care about: one meaning per word within a module,
  the same word for the same meaning across modules, and transitional states after the event they wait for.
  Keep the original spelling of external protocol fields and terms.

## Build, check, and format

- For UI changes, check common actions, keyboard focus, window sizes, and state recovery in a running DSH Web,
  and restore temporary state and test viewports afterwards.
- Keep the development source, the profile’s `link:` installation, and the running app separate.
