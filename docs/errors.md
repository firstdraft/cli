# First Draft CLI errors and recovery

This page owns handled-error interpretation, retry safety, and recovery guidance. Read the
[command reference](commands.md) for successful command behavior.

## Handled output contract

Every handled subcommand failure ends with exactly one JSON object on standard error. Any network command may first
write one [update or stop line](commands.md#update-line-and-refusals), and `compile` and `preview` may write progress lines;
both begin with the exact `First Draft: ` prefix, so machine consumers can remove only those lines and parse the
remaining JSON document. `login` may first write its human-readable authorization instructions; its JSON object
starts on the line after them. `report` and `note` print what they send on standard output before sending it, so
standard output may hold that preview when they fail. `start`, `login --no-wait`, and `login --finish` print their plain
sentences for the agent on standard output, which holds them when the command fails. Branch on the stable `error`
value rather than the human-readable `detail`.

Handled errors omit local Plan bytes, raw artifact bytes, raw filesystem or network errors, and unvalidated
response bodies. A failed migration apply can include its validated preview digest so the same request can be replayed. Root-level and command-group usage failures
remain human-readable text on standard error with exit 2. Unexpected programming defects remain loud.

## Screen review recovery

If the service does not advertise live screen files, update it to API 0.12.0 or a later patch on that API line. The CLI
stops before uploading a new board. A pending publication replays its saved request.

`project_failed` describes a Project start, status or browser pairing problem. Run `project start` in the same directory after an interrupted reservation, including one started by `revision publish --screens`.
If the browser request expired or you lost its confirmation, start a fresh request in the same directory.
Pairing errors omit service-provided messages. Use the HTTP status and recognized error code when present.
For an older service, a different signed-in account or a pending agreement, use the ordinary Project link
and leave sign-in and agreement to the owner.
`plan_check_failed` leaves the draft and publication base intact. For a 422, inspect `response.diagnostics`,
correct the local Plan and check again. A check cannot replace the published Analysis for approval.
`revision_failed` covers publication and fetch. `screen_review_failed` covers a local Screen handoff at Compile
or retained download. A fresh publication refused with a client error other than an HTTP 408 clears its
pending request. Correct the rejected draft or login, or wait for the rate limit, then publish again.

After a timeout or another unknown outcome, the CLI retains the exact request privately. Run the same publish
command to settle that revision before sending edits. A refusal before the service can check the revision, such as
a 400 for an invalid ID, an access refusal, a size limit or a rate limit, retains the journal on replay. Restore
access or correct the service configuration and retry. A verified conflict, active Compilation, Project storage
quota, invalid review or Plan diagnostics after the revision check clears a refused replay. If local sources have
changed, a successful replay returns the recovered revision ID and a `next_step` to publish the current draft.

If replay keeps timing out or returning a server error, keep the planning folder and its pending request intact.
Reopen the Project URL to inspect the hosted board and continue the walkthrough using local HTML. If the
owner chooses a separate Project before the original submission is resolved, first recover the latest available
hosted Plan and Screen sources and [reconcile them with the working files](commands.md#preserve-and-reconcile-local-edits).
Ask the owner about irrecoverable sources or uncertain differences. Start a separate Project with `project start`
in a fresh folder. Bring over the reconciled Plan and Screens, publish, share the new Project URL and obtain
approval for its new revision. Keep the original Project, working folder and pending request available for recovery.

Revision publication and root adoption reserve the planning folder while they run. Wait for the
active command to finish and retry. After a killed hosted writer, check the PID in
`.firstdraft-root-output/hosted-writer.pid`. Once the process has exited, remove that file and the empty directory.
A stopped command can leave an empty reservation or an empty PID file. First ensure every writer, Compile and
download using this folder has stopped. If the directory is empty, remove it with `rmdir .firstdraft-root-output`.
If its only entry is an empty `hosted-writer.pid`, remove that file first. Preserve all journal or artifact files.
For a root-output journal, follow the root-adoption recovery instructions below.

The service problem appears in `response` when the CLI can verify its shape:

- `409 screen_review_conflict` in `revision_failed` means the submitted revision conflicts with the hosted
  Project. Fetch `response.current_review.id` with `firstdraft revision fetch --revision <id> --output <new-directory>`
  and compare its sources with your working files. If the Head differs from the review's Plan digest, inspect the
  signed-in Head download at `/projects/<project-id>/foundation-plan?download=1` before reconciling the Plan. Then run
  `firstdraft revision publish --after <current-review-id> --head <current-head-sha256>` using the identities
  returned in `response.current_review.id` and `response.head_sha256`. Use `none` for a missing review or Head.
  Include `--screens` or `--decisions` for each intended upload. An interrupted publication accepts the same options on replay.
  If both bases already match, check `project status` for a theme selection that changed during publication.
  The next fresh publication reads that choice. If it changes a Plan with a board, reconcile the Screens and
  include `--screens` with the owner's permission.
- `412 screen_review_changed` in `compilation_start_rejected` means the service declined to start Compile for the
  requested review and Plan. Inspect the current revision and Head, reconcile and publish any changes, and obtain
  approval for both the Revision and the matching Analysis. When graph versions differ, the Plan
  passed through another generation even if its current bytes match an older review.
- `422 invalid_screen_review` in `revision_failed` means the service rejected the review bundle. Read
  `response.detail`. If a file is missing, add the referenced local asset to `screens/board.json` or correct the
  path in the indicated screen or stylesheet. Correct the draft and publish again. A rejected Plan can instead return `response.diagnostics`; use those to fix the Plan.
- `413 screen_quota_reached` in `revision_failed` means the Project reached its stored review limit. A
  smaller source bundle may fit if only the stored byte budget is limiting it. At the revision-count limit, continue
  the walkthrough using local HTML.

A failed `revision fetch` is safe to retry in a fresh output directory. If the destination filesystem cannot
preserve every submitted name exactly (for example, two directories differing only in case, or a reserved
Windows device name), choose a compatible volume or rename the files and references in the original planning
folder and publish a new review. For a 404, check the Project and revision ID;
the fetch endpoint requires API 0.12.0. A 422 with `screen_review_source_unavailable` means the service cannot
supply the complete original bundle, including for historical capture-only reviews. Use the original planning
folder or reconstruct the board and submit it for a new review. A fetched board has its own local receipt and can recover a retained download in that separate folder. When an older service lacks
the hosted endpoint, use local HTML for the walkthrough until the service and CLI are matched.

## Project setup recovery

`plan_setup_unavailable` means the read failed. Retry after a network interruption or a temporary service error.
For `404 setup_not_found`, verify the Project and `revision.id` from `revision publish`. Publish the first
Revision if needed. Plan-only Projects can also pin their setup with `--revision`.
If a fresh application clone returns `404 project_not_found`, check the origin selected for login and use
`--staging` when the app belongs to staging.

`invalid_server_response` means a success response could not identify the requested review, context, analysis
state and steps.
Stop the walkthrough and report the mismatch. Retrying the unchanged response cannot repair it.

## Preview recovery

`preview_unavailable` can follow an earlier successful receipt if Rails exits.
Check the last JSON on standard error. A registration timeout can be retried in the same workspace.
A missing route requires API contract `0.12.2` or a later patch on that line. `preview_disabled` requires an enabled
account. For `preview_source_mismatch` restore the original GapSet and use `--compilation` with the
original ID if necessary. A build without a reviewed Revision cannot be previewed. Never guess
between Compilations. For `preview_retired` run `preview stop`
with the owner login before requesting a fresh link. If a pending registration was retired before you got
a receipt, the CLI clears that pending request. Run `firstdraft preview` again.

Check the original runtime, local database, app log, built assets and outbound network. Use the
[same command](commands.md#run-a-live-preview) after fixing the cause. A paused VM may leave an
unavailable page, even while someone is using the app. Preserve unsaved edits. Check whether an
interrupted submission reached the database before submitting again. Never reset a database to resume.

A new login for the same account can retire a saved link but cannot resume it. If the workspace was lost,
the owner can revoke the original login on `/api-tokens`. This affects every task using that login.
Run `firstdraft preview stop` in the original workspace even if signed out. If it fails:

- `local_disconnected: true` means the connector is gone from this workspace. Unless the message confirms
  retirement, restore the owner login or service and retry Stop. If First Draft retired the link but the
  CLI could not clear the saved Stop, fix the configuration directory permissions and retry Stop.
- With `local_disconnected: false`, end the original preview task too. The connector could still be running
  even if the message confirms the service retired the link.
- A service version or rate limit refusal can report the local outcome in a preceding `First Draft:` line.
  Without a local result, check the folder, Project and CLI configuration. End the original task if needed.

If startup reports the preview was stopped, check the concurrent Stop's result. A later preview may
already be running. Repeating a successful Stop could retire that new link.

An unconfirmed Stop blocks resuming that link. Retry Stop in place before requesting another preview.
An offline page alone cannot prove retirement. After a confirmed Stop, the next launch gets a fresh link.

## Environment and credential errors

`invalid_configuration` stops before a request when `--staging` conflicts with `FIRSTDRAFT_API_URL` or a Project's
saved origin. Publication, `project status`, `plan check` and Compile also reject any URL override that differs
from that pin. Unset the conflicting override or use a separate project directory for the other environment.
Revision status, retained download and cancel commands continue using their pin.

`authentication_required` means the selected environment's token is missing or rejected with `401`. Staging uses
`FIRSTDRAFT_STAGING_API_TOKEN`, including old staging Projects with no flag. Production and custom origins use
`FIRSTDRAFT_API_TOKEN`. When that variable is unset, the token saved by `firstdraft login` for the exact origin is
used. The CLI never substitutes one environment's credential for another's. Run `firstdraft login` for the same
environment (with `--staging` or the same `FIRSTDRAFT_API_URL`), or refresh the environment token, then follow the
command's recovery instructions below. If a saved login is rejected, run `firstdraft login` again.

From `start`, `authentication_required` means it is not ready: no token exists for the origin, so it made no
request, or First Draft rejected the token it sent. Its standard output says which and names the next step: the
[agent's two login steps](commands.md#log-in-from-an-agent), or, for a rejected environment token, asking the person
to replace or unset it. No handled error from `start` carries `response`, so none repeats text First Draft wrote.

## Login and logout errors

`login` and `logout` never print a token. A local credential failure can occur after the server has issued or revoked a token.

- `authorization_denied`: the approval was denied in the browser. Run `firstdraft login` again to retry. After
  `login --finish`, the person refused: ask them before starting another login with `login --no-wait`.
- `authorization_expired`: no loopback callback arrived within five minutes, or the device code expired before the
  CLI received a token. Run `firstdraft login` again. Use `--interactive` if no browser on this machine can reach the printed URL.
  After `login --finish`, start again with `login --no-wait`, which prints a new link and code.
- `authorization_pending`, from `login --finish`: First Draft has not confirmed an approval yet, and the CLI stopped after its
  short wait. The link and the code still work until the time it prints; when the person says they approved, run
  `login --finish` again.
- `login_not_started`, from `login --finish`: no waiting login started with `login --no-wait` exists for the
  selected origin, or it already ended. Run `firstdraft start` to see whether this computer is logged in.
- `login_failed`: the login could not be completed. `reason`, when present, is the server's OAuth error code (for
  example `invalid_grant` for a used, expired, or mismatched code), `loopback_unavailable` when the local listener
  could not start, `credentials_invalid` / `credentials_unavailable` when the credentials file could not be read or
  written, or `credentials_locked` when another command held its lock for 10 seconds. `status` is the HTTP status
  when one was received. Credentials failures include `credentials_path` and `phase`. With `phase: "read"`, no
  request was made; repair or remove the file and retry. With `phase: "write"`, First Draft issued a token but the
  CLI could not save it. Revoke that new token on the selected origin's `/api-tokens` page, then repair the
  credentials file and retry login. Any previously saved token remains unchanged when the replacement fails.
  `device_login_invalid` or `device_login_unavailable` means the waiting device login, `device-login.json` at
  `credentials_path`, was malformed or could not be read, written, or removed; it carries no `phase`. Remove that
  file, then run `firstdraft start` to see whether this computer is logged in. From `login --finish`, `reason`
  `invalid_grant` means the grant is spent and its file was removed: start again with `login --no-wait`. Any other
  poll failure, such as a network failure or a server error, keeps the file, so `login --finish` can run again.
- `logout_failed`: the credentials file could not be read or updated. It carries `reason`, `credentials_path`,
  and `phase`. With `phase: "read"`, no token was revoked or removed; repair or remove the file and retry. With
  `phase: "write"`, local removal failed after the revocation attempt. `revoked: true` means First Draft confirmed
  revocation; repair the file and retry logout to remove the stale entry. `revoked: false` means revocation was not
  confirmed, so the token may still be active; revoke it on the selected origin's `/api-tokens` page, then repair
  the file and retry logout. Preserve entries for other origins when repairing the file.
- With reason `credentials_locked`, from either command: wait for any other `firstdraft` command to finish and
  retry. If none is running, the lock was left by a command that exited mid-update; delete `credentials.json.lock`
  next to `credentials_path` instead of repairing the file, and retry. The CLI never removes the lock itself,
  because it cannot tell an abandoned lock from one another command has just taken.

`invalid_configuration` from `login` or `logout` means `--staging` conflicts with `FIRSTDRAFT_API_URL`, or the URL is
invalid. A logout whose server revocation is not confirmed still succeeds after removing the local entry. It
writes a note on standard error; revoke the token on `/api-tokens` if it may still be active.

## Update and limit errors

These errors replace a command's result when a First Draft response told the CLI to stop before the command
finished. The CLI finishes handling that response, so an accepted publication still saves its ETag, and then sends
nothing more. When the stopping response was the command's last, the command reports its own result instead, after
one `First Draft: ` line that names the required update ([update line and refusals](commands.md#update-line-and-refusals)).
`start` always reports the error, because a setup that must update is not ready.

- `update_required`: First Draft's `FirstDraft-Minimum-Plugin` is newer than this setup's plugin, or, when no plugin
  version is set, its `FirstDraft-Minimum-CLI` is newer than this CLI. `plugin_version` and `minimum_plugin_version`,
  or `minimum_cli_version`, name the versions, beside `cli_version`. Tell the person to update with the steps at `update_url` (`https://firstdraft.com/update`), then run the
  same command again with the same options; the CLI saved the ETag of any publication that First Draft accepted. When
  `current` is present, a Compilation had already started: follow `current.compilation.id` with
  `compilation status` instead of compiling again.
- `api_contract_unsupported`: First Draft serves an API contract outside `accepted_api_contract`. When `api_contract`
  is newer, update and continue as above. When it is older, the CLI is newer than that origin's Service; use the CLI
  that the origin supports.
- `rate_limited`: First Draft answered `429` because a limit was reached. The refused request did nothing.
  `response.code`, when present, names the limit: `compilation_limit_reached` or `project_limit_reached` for the Compilations or
  new Projects an account may start in a day, and `reports_rate_limited` for its reports in an hour.
  `response.detail` says when the next one can start, and `retry_at`, when present, is that UTC time from
  `Retry-After`. Wait until then and run the command again; without either, the detail says to wait a minute. `login --interactive` meets
  a limit shared by every CLI that starts a device login at once. When `current` is present, follow that Compilation
  as above instead.

A local failure while handling the stopping response, such as `revision_failed` or `materialization_failed`,
is reported as itself, with its recovery data, after the stop line.

## Plan source and migration recovery

`plan_fetch_failed` leaves the output absent or preserves the file already there. Choose a fresh filename in an
existing scratch directory. These routes require API 0.12.0. Check the service problem in `response.code`.

- `400 invalid_source_sha256` means the requested digest is malformed. Pass the 64 lowercase hexadecimal
  characters from the expected source’s SHA-256 to `--sha256`.
- `404 plan_source_not_found` means this Project has no Head, or no stored source matches the requested digest.
  Verify the Project and digest. Recover a local copy whose SHA-256 matches the expected digest, or ask the owner
  to identify the base.
- `409 plan_source_unavailable` means the stored bytes disagree with their recorded SHA-256. Treat that source as
  unverified and preserve the working files. Use a local copy only after verifying it against the expected digest,
  or contact First Draft support.

A `project_not_found` problem can mean the login or Project is different. Check the original folder and login.
A 404 without a service problem can come from an older origin without the route.

`plan_migration_failed` preserves the draft and existing preview. Check `response.code` and `response.detail`:

- `400 invalid_migration_receipt` means the service could not validate the apply receipt. Keep the saved receipt
  intact. With a CLI that matches the service, run `firstdraft plan migrate` in the original folder, check the
  fresh preview, and apply its returned `preview_sha256`.
- `plan_migration_busy` means Analysis or Compile is active. Wait, then retry.
- After a timeout, connection failure or invalid apply response, replay the identical `--apply <preview-digest>`.
  A successful read-back returns `already_migrated`. The same receipt works from two sessions for this owner.
- For `plan_migration_stale`, run `plan migrate`. If the profile is current, fetch the original preview's
  `converted_sha256`, the current Head, and the latest Screen review separately. Reconcile from each local
  source’s verified base before recording the new bases. If the service still offers a conversion, inspect
  the new preview, including its dropped settings, before applying it. A folder without the preview receipt can
  recover from the current Head and its own verified bases.
- `plan_migration_refused` includes the service's specific reason. Preserve the original Project, receipts and draft.
  If the owner chooses a new Project, first reconcile the recoverable Plan and Screen files with local edits in
  scratch. Use `project status` to look up the latest hosted Revision ID in `revision.id`.
  A reserved folder without a local publication receipt can instead read `review=<id>` from the **Download JSON**
  link on the signed-in Project’s Plan tab. Fetch that review separately from the current Head and resolve any
  missing sources. Use the reconciled files in a separate planning folder.

A pending `.firstdraft/screen-pending.json` can be replayed with `revision publish`. A folder created with the earlier sketches commands may instead
hold `.firstdraft/sketch-pending.json` from the retired publication route. Preserve the journal and the working files.
Read the journal’s `id`, then use `revision fetch --revision <that-id> --output <new-directory>` in the original folder.
A matching retrieved Plan and board establish which sources landed. Check the latest review with `revision setup` or
the Plan tab’s **Download JSON** link for a reserved folder, and check the independent Head with `plan fetch`. If the named revision is missing, verify the account, Project and the
current sources before deciding what remains unpublished. Settle uncertain sources with the owner or support.
Once the outcome is understood, archive the journal under a fresh private name and continue the reconciliation.
Both apply and recording a reconciled base require this folder’s pending publication to be resolved.

## Ambiguous mutations

After an interrupted `revision publish`, follow [publication recovery](#screen-review-recovery). Keep the
private journal intact even if the service accepted the request and saving the local receipt failed.

If `compile` returns `request_outcome_unknown` with `phase: "compilation"`, keep the planning folder, pending
request file, approved IDs and local inputs intact. Run the identical command in that folder. The CLI checks
the approved pair again and sends the saved `FirstDraft-Request-Id` if the inputs still match. First Draft
returns the original job even when it has finished. If the pair changed, stop for review. A 409
`request_id_conflict` means a request ID names different inputs. Preserve the journal and investigate the
mismatch. Do not delete it to force a fresh start.

If `compile` reports `local_input_unreadable` for the saved Compile request, this attempt sent no start.
Preserve `.firstdraft/compile-request-*.json`. Restore access to the original file or recover it from a trusted
backup before retrying. A previous attempt may already have started a Compilation.

Once a validated start gives you a Compilation ID, [recover that Compilation](#direct-compilation-recovery).
Starting another Compile can consume another daily Compilation.

## Read-only status failures

A network failure from `revision status` is safe to retry a bounded number of times because the command sends only
`GET` requests. If `status_unavailable` persists, inspect the API origin pinned in `.firstdraft/state.json`.
`invalid_server_response` instead means the response violated the CLI/server contract; retrying the unchanged read
will not repair it.

Only the lower-level `compilation status <compilation-id>` command is read-only. Its
`compilation_status_unavailable` result is safe to retry a bounded number of times;
`invalid_compilation_status` requires contract reconciliation. A wait stops rather than following a changed
analysis or Compilation identity. This read-only retry guidance does not apply to `compile`, which
starts a new Compilation after analysis.

## Direct Compilation recovery

Compile never publishes a Plan. Before a start, handle these results as follows.

- `project_not_pushed` means this folder has no saved publication. Publish with `revision publish`
  and follow the [review steps](commands.md#compile-the-current-plan).
- For `analysis_changed` or `plan_not_valid`, inspect `current` and run `revision status --wait`. A null Revision
  means there is no matching review. Check what was published and reconcile any changes. A different Analysis
  on the same Revision also requires fresh approval. Never substitute the newest IDs automatically.
- For `local_plan_changed` or `screen_review_failed`, preserve local edits. Restore the approved Plan and
  selected sources or publish the intended changes and review again.
- For `compilation_start_rejected`, inspect `status` and `response.code`. A 412 `precondition_failed` means
  the service could not match the approved inputs. A 412 `screen_review_changed` identifies a changed board.
  Read status again and reconcile before requesting approval. A 428 `precondition_required` or
  400 `invalid_precondition` indicates missing or malformed headers. Check CLI and service compatibility
  and that the request preserved all three preconditions before retrying.

After a validated start, recover by the retained Compilation ID. Rerunning `compile` creates new work.

If `request_outcome_unknown` reports `phase: "compilation"`, the start request did not yield a validated retained
ID. The CLI sent exactly one `POST` and did not retry it. Rerun `compile` once, as
[ambiguous mutations](#ambiguous-mutations) describes.

Once the start response has yielded a validated retained Compilation, later status, artifact, authentication, and
materialization failure envelopes include that last validated projection as `current`. Preserve
`current.compilation.id` and recover without creating duplicate work:

- after `compilation_status_unavailable`, use
  `firstdraft compilation status <current.compilation.id>`; this lower-level read is safe to retry boundedly;
- after `invalid_compilation_status` or `invalid_artifact`, preserve the retained ID and reconcile the CLI/Service
  contract instead of retrying the unchanged invalid read;
- after `artifact_unavailable`, wait if appropriate and use
  `firstdraft compilation download <current.compilation.id> --output <new-absent-path>`; and
- after `materialization_failed`, repair the destination condition, then use the same lower-level download command
  with a new absent path. A root-output attempt whose transaction fully rolled back may instead retry that retained
  download with `--output .`; `reason: "root_rollback_incomplete"` requires reconciliation of the retained
  `.firstdraft-root-output` journal before another root attempt. Only that reason requires manual reconciliation.

For an incomplete root rollback, preserve the journal and avoid Git restoration commands. Reconcile its recorded
identities with the current tree: some moves may already have been reversed. Restore the exact original index
through Git's index lock when applicable. Reverse the remaining `artifact_moves` in reverse recorded order, moving
each destination back to its source; only then reverse the remaining `design_moves` in reverse recorded order.
The recorded design destinations are inside transaction staging. While the generated `.firstdraft` remains at the
root, its archive is at `.firstdraft/design`; reversing that artifact move returns the archive to staging before the
original planning `.firstdraft` can return to the root. Do not merge or overwrite either directory. Verify the
original snapshot before removing the transaction directory. A journal whose phase records no irreversible
operation is safe to remove. After successful adoption, run retained status and later Plan commands from
`.firstdraft/design`, and ordinary Rails commands from the generated application root.

After `compilation_wait_timed_out`, retained work may still continue. Use
`firstdraft compilation status <current.compilation.id>` for one read-only status check; do not rerun
`compile`. If it stays `queued` or `running`, follow [stuck Compilation recovery](#stuck-compilation-recovery).
`compilation_failed`, `compilation_cancelled`, and `compilation_changed` already carry the
validated `current` projection appropriate to their stopping boundary. Authentication recovery may refresh the
credential, but it must continue from the retained ID rather than starting another Compilation.

## Stuck Compilation recovery

A `422 unsupported_plan_format` in `compilation_start_rejected` names the required Plan format in
`response.detail`. To continue editing a retired Plan, run `firstdraft plan migrate` as the signed-in owner in
the original planning folder. For an eligible Project, inspect the preview, resolve any dropped explicit reading
settings with the owner and apply its saved digest. If this Project is already current, use the returned Head and
latest review. In either case, [reconcile the working Plan and Screen sources with their published versions](commands.md#preserve-and-reconcile-local-edits).

If conversion is refused and the owner chooses a new Project, complete the same reconciliation in scratch first.
Resolve missing sources and overlapping edits with the owner. For hosted Screens, run `firstdraft project start`
in a fresh folder first. Run `firstdraft plan init --name <name>` and bring the reconciled Plan content into its
new format and target. Bring the reconciled board and files into `screens/`, use `data-screen-key` and
`data-screen-label` for element selection, and run `firstdraft revision publish --screens`. For a Plan-only Project,
run `firstdraft revision publish`. Check valid Analysis for that publication and obtain approval before compiling.
Use the approved Revision and Analysis IDs for every Project. The original Project and its published reviews remain available.

If `compilation download` encounters an artifact in an earlier Plan format, it reports `invalid_artifact`.
`compilation status` can still show the retained result. To generate a current artifact from a retired Project,
follow the migration or new-Project steps above.

A Project allows one active Compilation. While one is queued or running, First Draft can refuse a Revision publication
with `revision_failed` or a Compile with `compilation_start_rejected`. Both return the 409 `compilation_active`
problem and name the active Compilation in `response.detail`.

1. Read that Compilation once with `firstdraft compilation status <id>`. One that has reached `succeeded`, `failed`,
   or `cancelled` no longer blocks. Rerun the original Compile command, using the approved `--revision` and
   `--analysis` values and the same output options.
2. If it is still `queued` or `running` well after a Compilation normally finishes, for example after a
   `compile` wait timed out, cancel it with `firstdraft compilation cancel <id>`. Cancelling throws away any
   work it is still doing.
3. After the cancel succeeds, rerun that same command. If either ID has changed, obtain approval for
   the new pair before starting another Compile.

Cancel never changes a succeeded or failed Compilation, and repeating it is safe:

- `compilation_cancel_rejected` means First Draft refused and nothing was cancelled; `response.code` says why.
  `409 compilation_not_cancellable` means the Compilation already succeeded or failed, so it no longer blocks; check
  it with `compilation status`. `404 compilation_not_found` or `404 project_not_found` means First Draft found no
  such Compilation for this Project and account. Check the ID, the directory, and that the environment and login
  match the ones that started it.
- `compilation_cancel_unavailable` means a network failure, timeout, or server error left the outcome unconfirmed.
  Rerun `compilation cancel`, or check the result with `compilation status`.
- `invalid_compilation_status` means the response violated the Compilation contract, so the cancellation may or may
  not have happened. Check with `compilation status` rather than repeating the unchanged request.

## Report and note errors

`report progress`, `report failure`, and the `note` commands never stop an agent's work. Each reads the account first
and sends nothing unless it has reports on. With reports off, the command exits 0 with a line that says so; that is not
an error.

- `report_rejected`, `note_rejected`: First Draft refused the report or note and kept nothing. `response.code` says
  why, for example `compilation_not_found` when the Compilation is not in this Project, `compilation_not_succeeded`
  when it produced no code, or `invalid_report` or `invalid_note` when a field breaks its shape. Continue without it.
- `report_unavailable`, `note_unavailable`: a network failure, timeout, server error, or a success without First
  Draft's `201` acknowledgment left the outcome unconfirmed, and First Draft may hold the report or note. Continue
  without it rather than sending it again.
- `compilation_not_recorded`: a report, or a note about generated code, named no Compilation, and the CLI has none
  [recorded](commands.md#record-the-compilation-whose-code-was-written) for this Project, so nothing was sent. Name the
  Compilation the code came from: put `compilation.id` from `compile` right after `report progress` or
  `report failure`, or pass it to a note with `--compilation-id`.
- `note_incomplete` (exit 2): a field the note needs had nothing left after shaping, so nothing was sent. `detail` names
  each such field and why. Write the field again in plain words, or give a page or code in its shape.
- `account_unavailable`: `account` could not read the account. This read-only request is safe to retry.
  `invalid_server_response` from `account` means the response broke its contract. From a report or note command,
  either error means the account read failed, so nothing was sent; continue without it.

## Maintenance recovery

If `maintenance_target_required` includes several matches, choose one. Otherwise run `firstdraft maintain --targets`.
Pass the Environment URL as `--project <url>` on each command. For `local_input_unreadable`, preserve and repair the
named file first. An explicit URL never overrides damaged state.

The index and `show` only read, so they are safe to retry a bounded number of times. A deferral, a question, and a
resolution are not. After an unconfirmed deferral or question, run `maintain` and reassess the item before sending it
again: a deferred item is left out of the index, and an item that reopened since is back without its deferral or
question. When a resolution's result is unconfirmed, it may have succeeded, and a newer error may since have reopened
the item; repeating it would dismiss that recurrence. Run `maintain show` and reassess the item before resolving
again. First Draft refuses to resolve an item that is still resolved, with `maintain_rejected` and
`409 item_already_resolved`.

- `maintain_rejected` means First Draft refused and nothing changed; `response.code` says why.
  `404 environment_not_found` means this account has no Environment of that name in the Project: check
  `--environment`, the directory, and that the environment and login match the Project's. `404 item_not_found` means
  the Environment has no such item; take IDs from the index. `400 invalid_resolution_reason` names an unaccepted
  reason, `400 invalid_resolution_cause` an unaccepted cause, and `400 invalid_resolution_detail` a detail over
  1,000 characters. `400 invalid_deferral` means the `--until` time is past or more than 90 days ahead, and
  `400 invalid_owner_question` a question over 500 characters. `409 item_already_resolved` from `defer` or
  `ask-owner` means the item is resolved; read the index again.
- `maintain_unavailable` means a network failure, timeout, server error, or error response without a problem body
  left the result unconfirmed. Retry a read. After a deferral or a question, run `maintain` and reassess the item
  before sending it again. After a resolution, check the item with `maintain show` and reassess it before resolving
  again. A `404` with no `response` usually means the Service at the origin the command used has no maintenance
  routes: the pinned origin, or in a fresh clone the one `login` would select. Retrying will not help until that
  Service is upgraded.
- `invalid_maintain_response` means a success response violated the contract; retrying the unchanged request will
  not repair it. After a deferral or a question, check the index with `maintain`; after a resolution, check the
  item with `maintain show`.
- The index reads the account first. When that read fails, it reads no items and ends with `account_unavailable`,
  which is safe to retry, `invalid_server_response`, which retrying will not repair, or an error any request can give:
  `authentication_required`, `rate_limited`, or an update refusal.

## Error index

| Commands                                                   | `error`                                                                                            | Exit | Meaning                                                                                                                      |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ---: | ---------------------------------------------------------------------------------------------------------------------------- |
| `preview`, `preview stop`                                  | `local_input_unreadable`, `project_not_pushed`                                                     |    1 | Check the original app root, GapSet and Project state.                                                                       |
| `preview`, `preview stop`                                  | `preview_unavailable`                                                                              |    1 | Check the account, original Compile and workspace. See [preview recovery](#preview-recovery).                                |
| `project start`, `project status`, `project browser`       | `project_failed`                                                                                   |    1 | Check the Project ID and origin. Retry in the same folder.                                                                   |
| `plan check`                                               | `plan_check_failed`                                                                                |    1 | Inspect the private check diagnostics and correct the draft.                                                                 |
| `revision publish`, `revision fetch`                       | `revision_failed`                                                                                  |    1 | Preserve the working files and [recover](#screen-review-recovery).                                                           |
| Reviewed source handoff                                    | `screen_review_failed`                                                                             |    1 | Repair the Project, publication or source handoff ([recovery](#screen-review-recovery)).                                     |
| `plan fetch`                                               | `plan_fetch_failed`                                                                                |    1 | Read [Plan source and migration recovery](#plan-source-and-migration-recovery).                                              |
| `plan migrate`                                             | `plan_migration_failed`                                                                            |    1 | Inspect the problem or replay an unconfirmed apply ([recovery](#plan-source-and-migration-recovery)).                        |
| Any leaf command                                           | `invalid_arguments`                                                                                |    2 | Syntax was invalid; no request was made.                                                                                     |
| Network commands except `logout`                           | `update_required`, `api_contract_unsupported`                                                      |    1 | First Draft needs a newer plugin or CLI, or serves another API contract ([recovery](#update-and-limit-errors)).              |
| Network commands except `logout`                           | `rate_limited`                                                                                     |    1 | First Draft refused a request at a limit; `retry_at` says when to try again.                                                 |
| `plan init`                                                | `local_initialization_failed`                                                                      |    1 | Initialization failed without overwriting an existing path.                                                                  |
| Network commands                                           | `invalid_configuration`                                                                            |    2 | API origin or saved Head state is incompatible.                                                                              |
| `login`                                                    | `authorization_denied`, `authorization_expired`                                                    |    1 | The approval was denied, or the callback wait or device code ended before the CLI received a token.                          |
| `login --finish`                                           | `authorization_pending`, `login_not_started`                                                       |    1 | First Draft has not confirmed an approval yet, or no device login is waiting for the origin.                                 |
| `login`                                                    | `login_failed`                                                                                     |    1 | Nothing was saved; `phase: "write"` means a token was issued ([recovery](#login-and-logout-errors)).                         |
| `logout`                                                   | `logout_failed`                                                                                    |    1 | Check `phase` and `revoked`; revocation may have happened ([recovery](#login-and-logout-errors)).                            |
| Network commands                                           | `authentication_required`                                                                          |    1 | No environment or saved token exists for the origin, or First Draft rejected it.                                             |
| Plan, `compilation *`, `report`, `note`, `maintain`        | `local_input_unreadable`                                                                           |    1 | Required local Plan or private state, the Compilation record, or an application's `.firstdraft/gaps.json` could not be read. |
| Status, Compile, Compilation, `report`, `note`, `maintain` | `project_not_pushed`                                                                               |    1 | The local Project has no accepted Plan recorded.                                                                             |
| `compile`                                                  | `local_input_unreadable`                                                                           |    1 | Preserve the Plan, private state and any saved Compile request. See [ambiguous mutations](#ambiguous-mutations).             |
| `compile`                                                  | `request_outcome_unknown`                                                                          |    1 | The result is unknown. Compile reports `phase: "compilation"`.                                                               |
| `revision status`                                          | `server_rejected`                                                                                  |    1 | First Draft rejected the analysis status request with a validated non-authentication problem.                                |
| `revision setup`                                           | `plan_setup_unavailable`, `invalid_server_response`                                                |    1 | Check the selected review and origin or report an invalid response. See [Project setup recovery](#project-setup-recovery).   |
| `revision status`                                          | `status_unavailable`, `invalid_server_response`                                                    |    1 | The analysis read failed or violated its protocol.                                                                           |
| `compile`                                                  | `analysis_status_unavailable`, `invalid_analysis_status`, `analysis_status_rejected`               |    1 | The bounded analysis read failed, was invalid, or was rejected.                                                              |
| `revision status --wait`                                   | `wait_timed_out`                                                                                   |    1 | The pinned Analysis remained processing at the deadline.                                                                     |
| `revision status`, `compile`                               | `analysis_changed`                                                                                 |    1 | The reviewed pair changed or no longer matches the saved Head.                                                               |
| `compile`                                                  | `plan_not_valid`                                                                                   |    1 | The Analysis is not valid. `current` contains diagnostics and status.                                                        |
| `compile`                                                  | `local_plan_changed`                                                                               |    1 | Local bytes or saved state changed after acceptance, before the selected mutation.                                           |
| `compile`                                                  | `compilation_start_rejected`, `compilation_status_unavailable`, `invalid_compilation_status`       |    1 | Direct start was rejected or retained status failed; post-start errors include `current`.                                    |
| `compile`                                                  | `compilation_changed`, `compilation_wait_timed_out`, `compilation_failed`, `compilation_cancelled` |    1 | The pinned direct Compilation changed, timed out, failed, or was cancelled.                                                  |
| `compilation status`, `compilation download`               | `compilation_status_unavailable`, `invalid_compilation_status`                                     |    1 | The retained status could not be read or violated its exact contract.                                                        |
| `compilation status --wait`                                | `compilation_changed`, `compilation_wait_timed_out`                                                |    1 | Retained identity/provenance changed or the wait ended.                                                                      |
| `compilation download`                                     | `compilation_not_succeeded`                                                                        |    1 | Status was not `succeeded`; no artifact request was made.                                                                    |
| `compilation cancel`                                       | `compilation_cancel_rejected`                                                                      |    1 | Nothing was cancelled; `response.code` says why ([recovery](#stuck-compilation-recovery)).                                   |
| `compilation cancel`                                       | `compilation_cancel_unavailable`                                                                   |    1 | The cancellation could not be confirmed; repeating it is safe.                                                               |
| `compilation cancel`                                       | `invalid_compilation_status`                                                                       |    1 | The response violated the Compilation contract; check status before repeating.                                               |
| Download commands                                          | `artifact_unavailable`, `invalid_artifact`                                                         |    1 | Artifact transport or integrity validation failed; direct Compile post-start errors include `current`.                       |
| Download commands                                          | `invalid_output_path`                                                                              |    2 | The absent destination or root-adoption preconditions failed; `reason` identifies the stable refusal.                        |
| Download commands                                          | `materialization_failed`                                                                           |    1 | The output changed or its transaction failed; `reason` identifies incomplete rollback when applicable.                       |
| `account`, `start`, `maintain`                             | `account_unavailable`, `invalid_server_response`                                                   |    1 | The account read failed or violated its contract.                                                                            |
| `report progress`, `report failure`                        | `report_rejected`, `report_unavailable`, `account_unavailable`, `invalid_server_response`          |    1 | The report was refused or its outcome is unconfirmed, or the account read failed; continue without it.                       |
| `note <kind>`                                              | `note_rejected`, `note_unavailable`, `account_unavailable`, `invalid_server_response`              |    1 | The note was refused or its outcome is unconfirmed, or the account read failed; continue without it.                         |
| `report`, `note wrong_output`                              | `compilation_not_recorded`                                                                         |    1 | No Compilation was given or recorded; nothing was sent ([recovery](#report-and-note-errors)).                                |
| `note <kind>`                                              | `note_incomplete`                                                                                  |    2 | A field the note needs had nothing left after shaping; nothing was sent.                                                     |
| `maintain` commands                                        | `maintenance_target_required`                                                                      |    1 | Choose a Project with `--project` from `maintain --targets`.                                                                 |
| `maintain` commands                                        | `maintain_rejected`                                                                                |    1 | Refused with a validated problem; `response.code` says why ([recovery](#maintenance-recovery)).                              |
| `maintain` commands                                        | `maintain_unavailable`                                                                             |    1 | The request failed or its result is unconfirmed; retry a read, and reassess the item before any write again.                 |
| `maintain` commands                                        | `invalid_maintain_response`                                                                        |    1 | A success response violated the contract; retrying unchanged will not repair it.                                             |

Root-output `invalid_output_path.reason` values are `destination_exists`, `root_not_real`, `root_not_writable`,
`root_platform_unsupported`, `root_reserved_path`, `root_entry_unsupported`, `root_enclosing_worktree`,
`root_git_unavailable`, `root_git_unsupported`, `root_git_dirty`, `root_ignore_not_preserved`, and `root_busy`. Git
refusing discovery, including a `safe.directory` refusal, is `root_git_unavailable`; a discovered but unsupported
Git shape such as a submodule is `root_git_unsupported`. Root-output `materialization_failed.reason` values are
`output_changed`, `reviewed_sources_changed`, `root_artifact_collision`, `root_ignore_changed`, `root_transaction_failed`, and
`root_rollback_incomplete`.
