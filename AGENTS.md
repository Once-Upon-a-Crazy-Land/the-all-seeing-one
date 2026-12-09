# Dashboard controls

Use the dashboard's styled buttons and switches. Avoid browser-default button styles and visible native checkboxes. Keep switches keyboard accessible.

Display editable text as entered, preserving uppercase and lowercase letters.
Keep scrollbars hidden in editable text fields, including multiline fields. Keep overflow text reachable through normal editing and scrolling.

Save edits to existing dashboard settings automatically. Use Done for editors that need a closing action, and finish any pending save before closing.
Use the shared dashboard popup for save confirmations and errors. Keep these messages out of the form layout.

# Bot message formatting

Use bold, normal-sized headings for embedded bot messages and Components V2 containers. Place a native separator immediately after the heading in Components V2 containers, before the body. In Tools, the divider is optional for Components V2 and unavailable for regular embeds. Do not use Markdown heading prefixes.

All moderation DMs are description-only embeds with color #f45f77: no heading, separator, icon, case number, or internal error details. Warning DMs read "You were warned in [server] for [reason]", with an optional message link below. Clear-case DMs read "Warning '[original warning reason]' has been cleared from you".

Use neutral gray (ButtonStyle.Secondary) for Discord message buttons; do not use colored button styles.

Save edited files as UTF-8. Prefer ASCII apostrophes and hyphens in interface strings to avoid encoding substitutions.

Keep moderation logs concise: case/action, user and moderator names, reason, and relevant duration or message link. Omit routine success details such as DM delivery and log delivery. Report failures only to moderators and admin logs.

Keep all embedded bot messages clean and simple. Use short, direct wording and only information needed for the action. Omit redundant status lines, technical details, and routine delivery confirmations. Preserve the heading, DM, color, and button rules above.

Moderation log-channel messages also use description-only embeds with color #f45f77, without headings, icons, separators, or bold labels. Keep action, username, moderator, reason, and relevant details concise.


# Project instructions

## Project overview

This is a minimal TypeScript library for demonstrating AI-assisted code quality rules.

- Runtime source code lives in `src/`.
- Tests live in `tests/`.
- Configuration files include `package.json`, `tsconfig.json`, and `.eslintrc.json`.

## Development commands

- Install dependencies — `npm install`
- Run unit tests — `npm test`
- Run linting — `npm run lint`
- Run type checking — `npm run typecheck`
- Run the build check — `npm run build`
- Run the formatter check — `npm run format`

## Working in this codebase

- Read the relevant code and project instructions before editing. Trace how the feature is called and how callers use its result.
- Follow the project's existing structure, naming, formatting, and tooling.
- Preserve behavior that existing users and callers rely on unless the task calls for changing it.
- Preserve my uncommitted changes. Ask before discarding work, deleting user data, or deploying.
- Make reasonable assumptions for small, reversible decisions. Mention any assumption that affects the result in your final summary.

## Code style

- Use strict TypeScript typing. Use `any` only when there is a clear, documented reason.
- Keep new functions small and focused. Use descriptive names and write comments when they explain a decision that would otherwise be hard to understand.
- Prefer existing code and helpers when they fit the task.
- Keep runtime code in `src/` and tests in `tests/`.
- Use ES module imports and `.js` extensions in relative runtime imports under the project's `module: ESNext` configuration.

## Reuse features and styling

- Before building a feature, find a similar one in the project. Reuse existing components, helpers, validation, and APIs where they fit.
- When the project has a UI, use the closest existing screen as a reference. Reuse shared layouts, buttons, inputs, and dialogs, and follow existing patterns for loading, empty, error, and success states.
- Use existing theme values for colors, spacing, typography, and border radii. Check shared styles, CSS variables, or theme configuration before adding new values.
- Share logic or styling when it serves the same purpose and should change together. Keep page-specific behavior in the page.
- When changing a shared component or helper, check its existing callers and preserve the behavior they rely on.
- Use only monotones and Crazyland signature color #f45f77.

## Dead code

- Clean up imports, variables, helpers, and styles that your change makes obsolete. Follow the confirmation rule below if cleanup requires deleting an entire file.
- Before deleting code that appears unused, check applicable indirect references such as package exports, configuration, routes, templates, event handlers, and external callers.
- If usage is unclear, leave the code in place and flag it in your summary.
- Keep unrelated dead-code cleanup outside the current task.

## Testing rules

- Add tests in `tests/` for new functionality.
- For a bug fix, add a regression test that fails before the fix and passes after it.
- Add or update tests for relevant edge cases when changing behavior.
- Remove an existing test only when it is clearly obsolete. Document the reason in the change description.
- Verify the change through the feature's normal entry point and run the full test suite with `npm test`.

## Git workflow

- Never commit directly to `main`.
- Create or use a feature branch for every change.
- Keep pull requests small and focused.
- Resolve failures in tests, linting, type checking, and build checks before marking a task complete.
- Explain why each file changed in the final summary.

## Scope control

- Change or add only files directly related to the task. Avoid unrelated refactors and changes to unrelated directories.
- Keep bug fixes focused. Ask before making architectural changes, changing module boundaries, or reorganizing the project.
- Do not rename public functions, routes, components, or exported types unless explicitly requested.
- If a change requires touching more than five files, explain why and get confirmation before editing.

## Security rules

- Keep secrets, API keys, tokens, passwords, and private credentials out of source code, commits, and logs. Use the project's existing environment variable setup.
- Keep sensitive input and user data out of logs.
- Keep authentication and authorization checks active when fixing tests.
- Preserve type safety and runtime checks.

## Dependency rules

- Check whether existing project code or a current dependency already provides the functionality.
- Before adding any dependency, ask for explicit confirmation. Explain its purpose, why it is necessary, and which alternatives you considered.

## Completion checklist

Before saying the task is complete:

- [ ] Review the changed files.
- [ ] Run `npm test`.
- [ ] Run `npm run lint`.
- [ ] Run `npm run typecheck`.
- [ ] Run `npm run build`.
- [ ] Run `npm run format`.
- [ ] Confirm that no unrelated files were changed.
- [ ] Confirm that no secrets were added.
- [ ] Summarize what changed and why, including the purpose of each changed file.
- [ ] Report which checks passed, failed, or could not run.
- [ ] If you introduced a pattern or tool that's new to the project, explain why it fits and where to find it.

## When unsure

- Ask for clarification before changing architecture, module boundaries, public APIs, or the project structure.
- If a requirement is ambiguous, propose a short plan before editing code.
- If a test fails and you cannot determine the cause, report the failure and what you checked.
- Ask for explicit confirmation before deleting files, altering `main`, or adding dependencies.