# First Draft CLI

Publish a Foundation Plan, review the Analysis and download the Compiled app.

Follow the [local guide](https://firstdraft.github.io/firstdraft/docs/guides/local-app.html).
Publish the Plan with `firstdraft revision publish`. Include `--screens` or `--decisions` for the files
the owner wants to share. Run `firstdraft revision status --wait`. After the owner
[approves the pair](docs/commands.md#compile-the-current-plan), run
`firstdraft compile --revision <uuid> --analysis <uuid>`. Output defaults to the current folder.
No GitHub push is required. [Drawing Board](https://github.com/firstdraft/drawing-board#build-an-app-with-first-draft)
is the Codespaces fallback.

## What this repository owns

- local Plan initialization, UUIDs, application keys, and source hashing;
- conditional Revision publication and conflict reporting;
- analysis polling and complete GapSet output;
- Compile and [optional live previews](docs/commands.md#share-a-live-preview) for sample apps;
- retained Compilation inspection, cancellation, and artifact download;
- terminal output, exit status, and recovery contracts;
- the npm package with live screen publication; and
- package provenance and publication.

The Service owns Foundation Plan meaning and server-side lifecycle. Skills own the agent conversation. This
repository owns the exact command and transport behavior between them.

## Start with the right document

| Task                                 | Read first                                                                                                            |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Change the CLI                       | [Agent instructions](https://github.com/firstdraft/cli/blob/main/AGENTS.md), then [documentation map](docs/README.md) |
| Find a command or output contract    | [Command reference](docs/commands.md)                                                                                 |
| Interpret an error or recover safely | [Errors and recovery](docs/errors.md)                                                                                 |
| Commit, review, or land a change     | [Contributing guide](https://github.com/firstdraft/cli/blob/main/CONTRIBUTING.md)                                     |
| Prepare or publish a package         | [Release runbook](https://github.com/firstdraft/cli/blob/main/RELEASING.md)                                           |
| See what changed in a version        | [Changelog](https://github.com/firstdraft/cli/blob/main/CHANGELOG.md)                                                 |
| Report a vulnerability               | [Security policy](SECURITY.md)                                                                                        |

Run firstdraft --help or a command group's --help for concise terminal syntax.

## Repository layout

| Path     | Responsibility                                               |
| -------- | ------------------------------------------------------------ |
| bin/     | Published executable entrypoint                              |
| src/     | Commands, API client, local Plan state, and output contracts |
| test/    | Command, protocol, recovery, and package tests               |
| scripts/ | Test runner, package checks, and version sync                |
| docs/    | Documentation map and command and error references           |

## Development

Development uses the Node.js and npm versions pinned in `.tool-versions`. Follow
[Work on the repository](docs/README.md#work-on-the-repository) for the complete install, audit, and check sequence.

```sh
npm run check
```

The complete check runs type checking, ESLint, Prettier verification, tests, package allowlist validation, and a
smoke installation of the packed tarball. Use the narrower scripts while iterating:

```sh
npm run typecheck
npm run lint
npm test
npm run pack:check
npm run pack:smoke
```

To exercise the checkout directly:

```sh
node bin/firstdraft.js --help
```

Remote commands default to production. Run `firstdraft login` (or `firstdraft --staging login`) once, or set
`FIRSTDRAFT_API_TOKEN` / `FIRSTDRAFT_STAGING_API_TOKEN`. Existing Projects retain their saved origin. See
[environment selection](docs/commands.md#select-an-environment-and-authenticate) for custom URLs and credential
isolation. Keep tokens out of arguments, shell history, fixtures, snapshots, and logs.

## Package contract

The published CLI supports Node.js 22 or newer. Direct automation callers can install the stable package with:

```sh
npm install --global @firstdraft.com/cli
```

Pin an exact compatible version when a repeatable installation matters. The
[changelog](https://github.com/firstdraft/cli/blob/main/CHANGELOG.md) describes each version.

The published package:

- installs the firstdraft executable;
- runs JavaScript directly. Preview adds a Rack file and a digest-checked frpc download;
- publishes declared HTML and assets without a browser installation;
- sends nothing in the background or beyond the command the caller runs. [What the CLI sends](docs/commands.md#what-the-cli-sends)
  lists each command's requests and their `FirstDraft-Client` header: CLI and plugin versions, agent, and operating
  system. `report` and `note` read the account first and, only with reports on, print their exact body and then send it;
- makes no update check of its own: its update line comes from First Draft's answer to the command;
- reads Bearer credentials from the environment or its private `firstdraft login` credentials file; and
- carries npm provenance linking registry bytes to its GitHub workflow and commit.

The package includes this README, the documentation map, the command and error references, and the security
policy. Repository files for maintainers stay out of it: `AGENTS.md`, the release runbook, the changelog, and the
source-only `release/compatibility.json`. Inspect the packed file list whenever a source or documentation path moves.
