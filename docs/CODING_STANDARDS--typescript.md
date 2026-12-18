---
description: TypeScript and TSX-specific conventions (formatting, types, modules, async). Read before editing any .ts or .tsx file.
inject:
  - event: PreToolUse
    matcher: "Edit|Write|NotebookEdit"
---

# TypeScript Coding Standards

Conventions for every TypeScript and TSX file in this project. For the language-agnostic rules → see [`CODING_STANDARDS.md`](./CODING_STANDARDS.md). Framework-specific conventions (a UI library, a server runtime) belong in that framework's own section at the bottom of this file, added only when the project adopts one.

## Compiler

- `strict` is on and stays on. Prefer also enabling `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, and `erasableSyntaxOnly` so the code type-checks the same way it runs.
- Target the newest ECMAScript the runtime supports. No down-leveling for environments the project does not ship to.
- ES modules only (`"type": "module"`). No CommonJS, no `require`.
- Type-check as part of the test gate (`tsc --noEmit`). A type error is a failing build.

## Formatting

Use one formatter for the whole repository, configured once at the root, and run it before every commit. Never hand-format against it. Which formatter is the project's call → record it in the root config, not here.

## Naming

| Construct                  | Convention           | Example                       |
| -------------------------- | -------------------- | ----------------------------- |
| Types, interfaces, classes | PascalCase           | `PlayerState`, `WorldArea`    |
| Functions and variables    | camelCase            | `advancePlayer`, `isResting`  |
| Exported constants         | SCREAMING_SNAKE_CASE | `MAX_PLAYER_NAME`             |
| Module-private constants   | SCREAMING_SNAKE_CASE | `TRAVEL_MIN_MS`               |
| Enum-like string unions    | PascalCase type      | `type Phase = "work" \| "rest"` |

Name for precision over brevity → `elapsedMs` beats `t`, `startTravel` beats `go`. Put units in names that carry them → `durationMs`, `ratePerSecond`, `distanceInMapWidths`.

## File Naming

Use **kebab-case** for every file and directory.

- Modules → `engine.ts`, `world-validation.ts`
- Tests → `engine.test.ts` (beside the code or in a sibling `test/` directory, whichever the package already does)
- Types that deserve their own module → `player-types.ts`

## Modules and Exports

- One module, one responsibility. A module exports the interface its spec documents and nothing else → internal helpers stay unexported.
- Use **named exports**. Default exports only where a framework or tool requires them, and say so in a comment.
- Export a type from the module that owns the data. Import it elsewhere → never re-declare a shape.
- Use `import type` / `export type` for anything that exists only at the type level, so erasure is explicit.
- Import with the file extension the runtime needs (`./engine.ts` under `allowImportingTsExtensions`, `./engine.js` for emitted output). Pick one per package and keep it.

### Import Order

Group imports, separated by a blank line, in this order:

1. Node or platform built-ins (`node:fs`, `node:test`)
2. External packages
3. Workspace packages (`@scope/package`)
4. Relative modules (`./`, `../`)

```ts
import { test } from "node:test";
import assert from "node:assert/strict";

import { advance, createPlayer } from "@scope/engine";

import { fixtureWorld } from "./fixtures.ts";
```

## Types

- Prefer `interface` for object shapes that may be extended or implemented. Use `type` for unions, intersections, tuples, and mapped or conditional types.
- No `any`. Reach for `unknown` at boundaries and narrow it. If a cast is unavoidable, isolate it in one function with a comment saying why the type system cannot express the truth.
- Model state with discriminated unions, not optional fields. `{ kind: "travel", ... } | { kind: "combat", ... }` beats `{ travel?: ..., combat?: ... }`.
- Make illegal states unrepresentable where the cost is reasonable. Prefer branded or opaque types for identifiers that must not be mixed (`AreaId`, `ItemId`).
- Prefer `readonly` on properties and `ReadonlyArray` / `readonly T[]` on inputs that a function must not mutate. Pure functions take and return immutable shapes.
- Return types on exported functions are explicit. Inference is fine for locals and private helpers.

## Functions

- Pure by default → same inputs, same outputs, no ambient time, randomness, or I/O. Inject clocks, random generators, and ports as parameters so callers and tests control them.
- Never mutate an argument. Return a new value. Where performance demands in-place mutation, the function's name and doc comment say so.
- Prefer small named functions over long anonymous closures. A function longer than a screen is a candidate for splitting.
- Guard preconditions at the boundary and throw a specific `Error` with an actionable message. Do not re-check inside internals what the boundary already guaranteed.

## Async

- Use `async` / `await` exclusively. No raw `.then()` chains, no callback APIs where a promise version exists.
- Every `await` is inside a `try` that can do something useful, or the error propagates. No swallowed rejections.
- Prefer `Promise.all` for independent work. Never `await` in a loop when the iterations do not depend on each other.

```ts
// Good.
const [world, save] = await Promise.all([loadWorld(), loadSave()]);

// Bad.
loadWorld().then((world) => { /* ... */ });
```

## Errors

- Throw `Error` subclasses (or `Error` with a `cause`) → never strings or plain objects.
- Preserve the original cause when wrapping → `new Error("Could not bake world.", { cause })`.
- Error messages are complete sentences ending in a period, and name the thing that failed.

## Comments

- Comments explain **why** → the rule, the spec section, the trade-off. The code already says what.
- Reference the governing spec by file name (`spec 60`, `docs/specs/60-engine.md`) rather than restating it.
- Complete sentences with periods, including single-line comments.
- No commented-out code. No TODOs without an owner and a reason → prefer an issue or a spec open question.

## Testing

- Use the runtime's built-in runner where one exists (`node --test`) before adding a test framework.
- Test files import the real module → no mocking of the unit under test. Inject fakes through the same parameters production uses (a fixed clock, a seeded RNG).
- A test name states the behavior → `"clamps a backwards clock to zero elapsed"`, not `"test advance"`.
- Determinism is mandatory → seeded randomness, fixed timestamps, no network, no real filesystem outside a temp directory the test creates and removes.

## Framework-Specific Sections

Add a section here only when the project adopts the framework, and keep it to the conventions that framework forces (required default exports, file-based routing, component-per-file). Nothing above this line assumes a UI library, a server runtime, or a bundler.
