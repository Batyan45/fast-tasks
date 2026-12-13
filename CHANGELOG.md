# Change Log

All notable changes to the "Fast Tasks" extension will be documented in this file.

## [0.3.1] - 2026-12-13

### Changed
- Updated the README with section links, new screenshots and refreshed GIFs showing how to select, run and stop tasks.

## [0.3.0] - 2026-12-13

### Added
- Group tasks with `view.parentLabel` or nest them under another task with `view.parentId`. Each source has its own groups and identifiers. [#20](https://github.com/Batyan45/fast-tasks/pull/20)
- Load extra JSONC files for shell and process tasks with `fast-tasks.includeAdditionalTasksFiles`. This is off by default. [#19](https://github.com/Batyan45/fast-tasks/pull/19)
- Documented how to run multiple tasks in order using `dependsOn`. [#11](https://github.com/Batyan45/fast-tasks/issues/11)

### Fixed
- **Stop Task** now shows `Stopped` when the process ends, even if it returns zero. An older execution finishing after a restart no longer overwrites the new status. [#21](https://github.com/Batyan45/fast-tasks/issues/21)
- **Edit Task** finds tasks defined inside user `settings.json`. Tasks with matching labels in different folders keep their own icons, visibility and edit targets. [#6](https://github.com/Batyan45/fast-tasks/issues/6)

## [0.2.5] - 2026-10-03

### Added
- A theme-aware checklist icon for the Tasks view when moved from Explorer to the Activity Bar. ([#18](https://github.com/Batyan45/fast-tasks/issues/18))

## [0.2.4] - 2026-07-05

### Fixed
- Custom task icons and `hide` flags could be missing until a manual Refresh when the tasks configuration (user tasks.json in particular) finished loading after the extension had already activated — seen on slow startups and VS Code forks. The view now reloads icons and re-fetches the task list automatically when the tasks configuration becomes available or changes, with a lazy retry on render as a fallback. ([#6](https://github.com/Batyan45/fast-tasks/issues/6))
- Edits to task definitions (workspace `.vscode/tasks.json`, user tasks.json, the `tasks` section of `settings.json` or `.code-workspace`) are now picked up automatically, without pressing Refresh.

## [0.2.1] - 2026-06-11

### Fixed
- Custom task `icon` (id/color) and the `hide` flag now work for User tasks and tasks defined in the `tasks` section of `settings.json`, not just `.vscode/tasks.json`. Icons and hide flags are now read through the VS Code configuration model, so they also work across distributions (Insiders, VSCodium), profiles, and remote setups (WSL/SSH). ([#6](https://github.com/Batyan45/fast-tasks/issues/6))
- "Edit Task" on a User task no longer fails with "Task definition not found"; it falls back to opening the user tasks file when the exact location is unavailable.

### Changed
- Trimmed the published package: CI workflows and stray internal files are no longer bundled into the `.vsix`.

## [0.2.0] - 2026-04-04

### Added
- Support for Workspace and Global scoped tasks in Grouped mode. These tasks are now displayed at the top level of the tree, before individual workspace folders.

### Fixed
- Fixed task parsing logic tests that were incorrectly calculating task counts.
- Fixed linter warnings related to missing curly braces in `if` statements.

## [0.1.7] - 2025-11-23

### Added
- Support for tasks defined in `.code-workspace` files (both standard `tasks` property and `settings.tasks` property)

## [0.1.6] - 2025-11-09

### Changed
- In multi-root workspaces, hide workspace folders that do not contain any tasks.

## [0.1.5] - 2025-11-01

### Changed
- Stop action now performs a soft stop (sends Ctrl+C to the task terminal) to keep the terminal open and preserve output.
- Re-running a task from the Fast Tasks view first attempts a soft stop with a brief wait, then starts a new run, avoiding VS Code's default kill/restart that closes the terminal.

### Added
- Respect `tasks.json` `hide` flag: hidden tasks are not shown by default.
- New setting `fast-tasks.ignoreHide` to show all tasks and ignore `hide`.

## [0.1.4] - 2025-09-05

### Fixed
- Executing tasks with identical names across different workspace folders always ran the first match. Now the exact task from the clicked workspace is executed by:
  - Using a unique key `workspaceName:taskName` for selection and status tracking
  - Passing the actual `vscode.Task` object to execution instead of only the name

## [0.1.3] - 2025-09-02

### Added
- Quick Pick: show workspace folder name as a small description next to each task when multiple workspace folders are open

## [0.1.2] - 2025-09-01

### Changed
- Update GitHub Actions to use Node.js 20.x

## [0.1.1] - 2025-09-01

### Added
- Multi-root workspace support:
  - Grouped view by workspace folders (default when multiple folders)
  - Setting `fast-tasks.flatList` to show a single flat list
  - Prefix `Folder / Task` only in flat mode
  - Always flat when only one workspace folder

## [0.1.0] - 2025-06-06

### Added
- Edit Task button - inline icon to open task definition in tasks.json

## [0.0.13] - 2025-05-19

### Fixed
- Support comments in tasks.json via jsonc-parser (contributed by mitchellaha)

## [0.0.12] - 2025-05-16

### Added
- Custom icons support for tasks in tasks.json
- New icon for "run" tasks

## [0.0.11] - 2024-12-10

### Added
- Task caching mechanism to improve performance
- Better error handling with detailed error messages
- Enhanced exit code reporting in task status


## [0.0.10] - 2024-11-27

### Fixed
- Task selection now shows all available workspace tasks instead of only previously selected ones

## [0.0.9] - 2024-11-27

### Changed
- Code style
- Enhanced task tooltips with more detailed information

## [0.0.8] - 2024-11-26

### Changed
- Updated build process with automated GitHub releases

## [0.0.7] - 2024-11-26

### Added
- Stop button for running tasks

## [0.0.6] - 2024-11-26

### Added

- Visual indication for running tasks with a spinning icon
- Task status messages displaying 'Success' or 'Failed' upon completion
- Option to clear task statuses when refreshing the task list

## [0.0.5] - 2024-11-25

### Added
- Extension marketplace icon

## [0.0.4] - 2024-11-25

### Fixed
- Task filtering functionality improvements

### Added
- New icon for publish tasks

## [0.0.3] - 2024-11-24

### Changed
- Added color coding for different task types (npm, shell, typescript, etc.)
- Added specific icons based on task names (build, test, launch, etc.)
- Reduced required vscode version

## [0.0.2] - 2024-11-24

### Added
- Task selection functionality
- Persistent task selection storage
- Task filtering based on selection

## [0.0.1] - 2024-11-24

### Added
- Initial release of Fast Tasks
- Task list view in explorer sidebar
- One-click task execution
- Task refresh functionality
