import { ApiAuthenticationRequiredError } from "../api-authentication.js";
import { isUtf8 } from "node:buffer";
import {
  mkdirSync,
  existsSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { isFileSystemError, writePrivateJson as save } from "../file-system.js";
import path from "node:path";
import {
  SERVICE_ROUTES,
  serviceEndpoint,
  sendRequest,
  readResponseBody,
  isProblemBody,
  reviewConflict,
  problemProjection,
  responseMediaType,
  isDiagnostic,
} from "../api-response.js";
import { generateUuidV7 } from "../uuid-v7.js";
import {
  withPlanStateLock,
  resolveApiUrl,
  normalizeApiUrl,
  PlanStateLocalError,
  readPlanState,
  isUuidV7,
  readLocalFile,
} from "../plan-state.js";

import {
  digest,
  readReviewFile,
  sourceManifest,
  loadSources,
  ScreenError,
} from "../screen-sources.js";
import {
  acknowledgePlanBase,
  etagDigest,
  readSourceBases,
} from "../plan-migration-state.js";
import { publicationTheme } from "../review-theme.js";
export { ScreenError };
const privateWrite = { flag: "wx", mode: 0o600, flush: true };
/** @typedef {{cwd:string,apiUrl?:string,fetchFunction:typeof globalThis.fetch,hasTokenFor?:(origin:string)=>boolean}} Options */
/** @param {Options} options */
export async function startProject({
  cwd,
  apiUrl,
  fetchFunction,
  hasTokenFor,
}) {
  const dir = path.join(cwd, ".firstdraft");
  const existing = existsSync(dir) ? readPlanState({ cwd }) : null;
  const origin = resolveApiUrl(apiUrl, existing?.api_url);
  if (hasTokenFor && !hasTokenFor(origin))
    throw new ApiAuthenticationRequiredError();
  if (!existing) {
    const temp = mkdtempSync(path.join(cwd, ".firstdraft-start-"));
    try {
      writeFileSync(path.join(temp, ".gitignore"), "*\n", privateWrite);
      save(path.join(temp, "state.json"), {
        format: "firstdraft.cli-state/1",
        project_id: generateUuidV7(),
        reserved: true,
        api_url: origin,
      });
      renameSync(temp, dir);
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  }
  const state = existing ?? readPlanState({ cwd });
  if (!state.reserved)
    throw new ScreenError(
      "This planning directory already has a Plan. Resume its existing workflow.",
    );
  return reserve(state.project_id, origin, fetchFunction);
}

/**
 * @param {{cwd: string, apiUrl?: string, fetchFunction: typeof fetch, requestId?: string, browserCode?: string}} options
 */
export async function reviewInBrowser({
  cwd,
  apiUrl,
  fetchFunction,
  requestId,
  browserCode,
}) {
  const state = readPlanState({ cwd });
  const origin = resolveApiUrl(apiUrl, state.api_url);
  const project_id = state.project_id;
  const endpoint = requestId
    ? serviceEndpoint(SERVICE_ROUTES.confirmProjectReview, origin, {
        project_id,
        request_id: requestId,
      })
    : serviceEndpoint(SERVICE_ROUTES.startProjectReview, origin, {
        project_id,
      });
  const response = await sendRequest(fetchFunction, endpoint, {
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(requestId ? { browser_code: browserCode } : {}),
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  const body = await readResponseBody(response);
  if (response.status !== (requestId ? 200 : 201)) {
    const { status } = response;
    const code = isProblemBody(response, body)
      ? problemProjection(body).code
      : null;
    const recognized =
      (status === 401 && code === "authentication_required") ||
      (status === 403 && code === "agreement_required") ||
      (status === 404 && code === "project_not_found") ||
      (status === 409 && code === "review_session_unavailable");
    throw new ScreenError(
      "Could not pair this browser. Start a fresh request in the same Project or share its ordinary link.",
      status,
      recognized ? { status, code } : undefined,
    );
  }
  if (
    responseMediaType(response) !== "application/json" ||
    body?.project_id !== project_id ||
    !isUuidV7(body.request_id) ||
    (requestId && body.request_id !== requestId) ||
    body.confirmed !== Boolean(requestId)
  )
    throw new ScreenError("Unexpected browser review response.");

  const request_id = body.request_id;
  if (requestId) return { project_id, request_id, confirmed: true };
  const url = new URL(
    `/projects/${project_id}/review-sessions/${request_id}`,
    origin,
  ).href;
  return { project_id, request_id, confirmed: false, url };
}

/** @param {string} project_id @param {string} origin @param {typeof fetch} fetchFunction */
async function reserve(project_id, origin, fetchFunction) {
  const response = await sendRequest(
    fetchFunction,
    serviceEndpoint(SERVICE_ROUTES.startProject, origin, {
      project_id: project_id,
    }),
    {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    },
  );
  const body = await readResponseBody(response);
  if (![200, 201].includes(response.status))
    throw new ScreenError(
      "First Draft could not open the Project. Check the service URL and retry in this directory.",
      response.status,
      problem(response, body),
    );
  const url = new URL("/projects/" + project_id, origin).href;
  if (
    responseMediaType(response) !== "application/json" ||
    body?.project?.id !== project_id ||
    ![url, "/projects/" + project_id].includes(body.project.url)
  )
    throw new ScreenError("Unexpected Project identity in the response.");
  return { project: { id: project_id, url } };
}

/** @param {string} cwd @param {string} [revision] */
function readReview(cwd, revision) {
  const file = revision
    ? path.join(cwd, ".firstdraft", "screen-reviews", revision + ".json")
    : path.join(cwd, ".firstdraft", "screen-review.json");
  return readReviewFile(file);
}

/** @param {string} directory */
function decisionDocument(directory) {
  const bytes = readLocalFile(
    path.join(directory, "decisions.json"),
    128 * 1024,
  );
  if (!isUtf8(bytes))
    throw new ScreenError("Decisions must contain valid UTF-8.");
  const document = JSON.parse(bytes.toString());
  if (!document || typeof document !== "object" || Array.isArray(document))
    throw new ScreenError("Decisions must be a JSON object.");
  return { document, sha: digest(bytes) };
}

/** @typedef {Options & {throwIfStopped?:()=>void, after?:string, head?:string,screens?:boolean,decisions?:boolean}} PublishOptions */
/** @param {PublishOptions} options */
export async function publishRevision(options) {
  return withPlanStateLock(path.join(options.cwd, ".firstdraft"), () =>
    publishCurrentRevision(options),
  );
}

/** @param {PublishOptions} options */
async function publishCurrentRevision({
  cwd,
  apiUrl,
  fetchFunction,
  hasTokenFor,
  throwIfStopped,
  after,
  head,
  screens = false,
  decisions = false,
}) {
  const dir = path.join(cwd, ".firstdraft");
  let state = readPlanState({ cwd });
  const pendingFile = path.join(dir, "screen-pending.json");
  const replay = existsSync(pendingFile);
  const saved = replay
    ? JSON.parse(readLocalFile(pendingFile, 52 * 1024 * 1024).toString())
    : null;
  const origin = resolveApiUrl(
    apiUrl,
    state.api_url ??
      (saved?.api_url === undefined
        ? undefined
        : normalizeApiUrl(saved.api_url)),
  );
  if (hasTokenFor && !hasTokenFor(origin))
    throw new ApiAuthenticationRequiredError();
  const planFile = path.join(dir, "foundation-plan.json");
  if (!replay) {
    const planBytes = readLocalFile(planFile, 1024 * 1024);
    if (!isUtf8(planBytes))
      throw new ScreenError("The Foundation Plan must contain valid UTF-8.");
    const reports = decisions ? decisionDocument(dir) : null;
    if (screens && !state.api_url) {
      state = { ...state, api_url: origin, reserved: true };
      save(path.join(dir, "state.json"), state);
      await reserve(state.project_id, origin, fetchFunction);
      throwIfStopped?.();
    }
    const localReview =
      readReview(cwd) ?? readReviewFile(path.join(dir, "sketch-review.json"));
    const base = state.api_url
      ? readSourceBases(dir, origin, state.project_id)
      : null;
    const previous =
      after === "none" ? null : (after ?? base?.review_id ?? null);
    const expected =
      head === "none" ? null : (head ?? etagDigest(base?.plan_etag));
    const original = planBytes.toString("utf8");
    const { source: plan_source } =
      screens || state.api_url
        ? await publicationTheme(
            original,
            origin,
            state.project_id,
            fetchFunction,
            throwIfStopped,
          )
        : { source: original };
    if (Buffer.byteLength(plan_source) > 1024 * 1024)
      throw new ScreenError(
        "The working Foundation Plan exceeds 1 MiB after applying its theme.",
      );
    const sources = screens ? loadSources(cwd, true) : null;
    const manifest = sources ? sourceManifest(sources, plan_source) : null;
    throwIfStopped?.();
    const body = JSON.stringify({
      previous_revision_id: previous,
      expected_plan_sha256: expected,
      plan_source,
      manifest,
      ...(reports ? { decisions: reports.document } : {}),
    });
    if (Buffer.byteLength(body) > 24 * 1024 * 1024)
      throw new ScreenError("The review bundle exceeds 24 MiB.");
    if (
      !readLocalFile(planFile, 1024 * 1024).equals(planBytes) ||
      (reports && reports.sha !== decisionDocument(dir).sha)
    )
      throw new ScreenError(
        "The working Plan or Decisions changed during publication. Publish the current draft again.",
      );
    save(
      pendingFile,
      {
        id: generateUuidV7(),
        api_url: origin,
        project_id: state.project_id,
        ...(reports ? { decisions_sha256: reports.sha } : {}),
        local_etag: state.foundation_plan_etag,
        local_review_id: localReview?.id ?? null,
        ...(plan_source !== planBytes.toString("utf8")
          ? { plan_before_sha256: digest(planBytes) }
          : {}),
        body,
        files: sources
          ? Object.fromEntries(
              [...sources.files].map(([name, bytes]) => [name, digest(bytes)]),
            )
          : localReview && localReview.id === previous
            ? localReview.files
            : {},
      },
      true,
    );
  }
  const pending =
    saved ??
    JSON.parse(readLocalFile(pendingFile, 52 * 1024 * 1024).toString());
  if (
    !isUuidV7(pending?.id) ||
    (pending.api_url !== undefined &&
      (pending.api_url !== origin ||
        pending.project_id !== state.project_id)) ||
    (!pending.api_url && !state.api_url)
  )
    throw new ScreenError("The pending review ID is invalid.");
  const request = JSON.parse(pending.body);
  if (
    typeof request?.plan_source !== "string" ||
    typeof pending.body !== "string" ||
    Buffer.byteLength(pending.body) > 24 * 1024 * 1024 ||
    Buffer.byteLength(request.plan_source) > 1024 * 1024 ||
    !pending.files ||
    (request.manifest !== null &&
      request.manifest?.plan_sha256 !== digest(request.plan_source))
  )
    throw new ScreenError(
      "The pending publication is incomplete. Restore this Project's original journal.",
    );
  if (
    (screens && !request.manifest) ||
    (decisions && !request.decisions) ||
    (after &&
      (request.previous_revision_id !== (after === "none" ? null : after) ||
        request.expected_plan_sha256 !== (head === "none" ? null : head)))
  )
    throw new ScreenError(
      "The pending publication has different inputs or preconditions. Run revision publish without options to replay it.",
    );
  const response = await sendRequest(
    fetchFunction,
    serviceEndpoint(SERVICE_ROUTES.publishRevision, origin, {
      project_id: state.project_id,
      revision_id: pending.id,
    }),
    {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/vnd.firstdraft.revision+json",
        ...(state.reserved ? { "FirstDraft-Require-Project": "true" } : {}),
      },
      body: pending.body,
      redirect: "error",
      signal: AbortSignal.timeout(120000),
    },
  );
  const body = await readResponseBody(response);
  if (![200, 201].includes(response.status)) {
    const rejection = problem(response, body);
    const refusedThisRequest =
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408;
    // A refused retry resolves the original ambiguity only after the Service
    // has looked up its revision ID. Authorization and quotas on the endpoint
    // itself run before that lookup.
    const resolvedRevision =
      rejection &&
      (("code" in rejection &&
        ((rejection.code === "invalid_screen_review" &&
          response.status === 422) ||
          (rejection.code === "screen_review_conflict" &&
            response.status === 409) ||
          (rejection.code === "compilation_active" &&
            response.status === 409) ||
          (rejection.code === "screen_quota_reached" &&
            response.status === 413))) ||
        ("diagnostics" in rejection && response.status === 422));
    if (refusedThisRequest && (!replay || resolvedRevision))
      unlinkSync(pendingFile);
    throw new ScreenError(
      refusedThisRequest && (!replay || resolvedRevision)
        ? "First Draft declined the Revision. Inspect the current publication and repair the draft."
        : "First Draft declined or did not confirm this attempt. Keep the pending request and retry revision publish in this folder.",
      response.status,
      rejection,
    );
  }
  const sha = digest(request.plan_source);
  const url = new URL("/projects/" + state.project_id, origin).href;
  const etag = response.headers.get("etag");
  if (
    responseMediaType(response) !== "application/json" ||
    etag !== '"sha256:' + sha + '"' ||
    body?.project?.id !== state.project_id ||
    ![url, "/projects/" + state.project_id].includes(body.project.url) ||
    body?.revision?.id !== pending.id ||
    body.revision.plan_sha256 !== sha ||
    typeof body.revision.has_screens !== "boolean" ||
    (request.manifest && !body.revision.has_screens) ||
    body?.foundation_plan?.source_sha256 !== sha
  )
    throw new ScreenError(
      "Unexpected review identity. Retry the same publication.",
    );
  const latest = readPlanState({ cwd });
  if (
    latest.project_id !== state.project_id ||
    (latest.api_url && latest.api_url !== origin)
  )
    throw new ScreenError(
      "This folder now identifies a different Project. Restore the original folder before retrying.",
    );
  const previous = readReview(cwd);
  const latestReview =
    previous ?? readReviewFile(path.join(dir, "sketch-review.json"));
  // A lost acknowledgement can be replayed after this folder acquired a later review.
  // Older pending files recorded the hosted --after precondition but not the local receipt.
  const newerReview =
    Object.hasOwn(pending, "local_review_id") &&
    latestReview &&
    latestReview.id !== pending.local_review_id &&
    latestReview.id !== pending.id;
  let localPlanChanged = false;
  if (pending.plan_before_sha256 && !newerReview) {
    const temp = planFile + "." + generateUuidV7() + ".tmp";
    writeFileSync(temp, request.plan_source, privateWrite);
    try {
      const current = existsSync(planFile)
        ? digest(readLocalFile(planFile, 1024 * 1024))
        : null;
      if (current === pending.plan_before_sha256) renameSync(temp, planFile);
      else localPlanChanged = current !== sha;
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }
  const knownHead = etagDigest(latest.foundation_plan_etag);
  if (
    !newerReview &&
    (knownHead === request.expected_plan_sha256 ||
      latest.foundation_plan_etag === pending.local_etag)
  ) {
    acknowledgePlanBase(
      dir,
      origin,
      state.project_id,
      latest.foundation_plan_etag,
      etag,
    );
    save(path.join(dir, "state.json"), {
      ...latest,
      api_url: origin,
      foundation_plan_etag: etag,
    });
  }
  const revision = {
    id: pending.id,
    plan_sha256: sha,
    has_screens: body.revision.has_screens,
  };
  const receipt = {
    ...revision,
    files: revision.has_screens ? pending.files : {},
    ...(pending.decisions_sha256
      ? { decisions_sha256: pending.decisions_sha256 }
      : {}),
  };
  const archive = path.join(dir, "screen-reviews");
  mkdirSync(archive, { recursive: true, mode: 0o700 });
  if (previous) {
    const oldFile = path.join(archive, previous.id + ".json");
    if (!existsSync(oldFile)) save(oldFile, previous);
  }
  save(path.join(archive, pending.id + ".json"), receipt);
  if (!newerReview) save(path.join(dir, "screen-review.json"), receipt);
  unlinkSync(pendingFile);
  let nextStep;
  if (newerReview)
    nextStep =
      "This folder already records a newer Revision. The replayed review is available in the archive.";
  else if (localPlanChanged)
    nextStep =
      "The working Plan changed after publication began. Reconcile published_web_theme with application.appearance.web_theme in the current draft, then run firstdraft revision publish again with the intended upload options.";
  else {
    try {
      if (request.manifest) reviewedSources(cwd, pending.id);
      else if (revision.has_screens && !receipt.files?.["board.json"])
        nextStep =
          "Fetch this Revision into a new folder to recover the retained Screens before Compile.";
      if (
        digest(readLocalFile(planFile, 1024 * 1024)) !== sha ||
        (pending.decisions_sha256 &&
          digest(
            readLocalFile(path.join(dir, "decisions.json"), 128 * 1024),
          ) !== pending.decisions_sha256)
      )
        nextStep =
          "The working files changed during publication. Reconcile them before publishing another Revision.";
    } catch (error) {
      if (!(
        error instanceof ScreenError || error instanceof PlanStateLocalError
      ))
        throw error;
      nextStep =
        "The current planning files differ from this review. Run firstdraft revision publish again with the intended upload options to publish the current draft.";
    }
  }
  return {
    project: {
      id: state.project_id,
      url,
    },
    revision,
    ...(nextStep ? { next_step: nextStep } : {}),
    ...(localPlanChanged
      ? {
          published_web_theme: JSON.parse(request.plan_source).application
            .appearance.web_theme,
        }
      : {}),
    foundation_plan: { source_sha256: sha },
  };
}

/** @param {string} cwd @param {string} revision @param {boolean} [retained] */
export function reviewedSources(cwd, revision, retained = false) {
  try {
    return loadReviewedSources(cwd, revision, retained);
  } catch (error) {
    if (!isFileSystemError(error) && !(error instanceof SyntaxError))
      throw error;
    throw new ScreenError(
      "Restore the approved board, source files and local review receipt before Compile.",
    );
  }
}

/** @param {string} cwd @param {string} revision @param {boolean} [retained] */
function loadReviewedSources(cwd, revision, retained) {
  const receipt =
    (retained && isUuidV7(revision) ? readReview(cwd, revision) : null) ??
    readReview(cwd);
  if (!receipt || receipt.id !== revision)
    throw new ScreenError(
      retained
        ? "Restore the local receipt for this Compilation’s screen revision in the planning folder before downloading."
        : "Restore the matching local Screen review receipt and sources before compiling the approved Revision and Analysis.",
    );
  const sources = loadSources(cwd);
  if (
    digest(
      readLocalFile(
        path.join(cwd, ".firstdraft", "foundation-plan.json"),
        1024 * 1024,
      ),
    ) !== receipt.plan_sha256 ||
    sources.files.size !== Object.keys(receipt.files).length ||
    [...sources.files].some(
      ([name, bytes]) => digest(bytes) !== receipt.files[name],
    )
  )
    throw new ScreenError(
      "The Plan or screen sources changed since review. Publish and review the changes before Compile.",
    );
  return { files: sources.files, planSha256: receipt.plan_sha256 };
}

/** @param {Response} response @param {Record<string,any>|null} body */
function problem(response, body) {
  if (!body) return;
  const conflict = reviewConflict(response, body);
  if (conflict) return conflict;
  if (isProblemBody(response, body)) return problemProjection(body);
  if (
    response.status === 422 &&
    Array.isArray(body.diagnostics) &&
    body.diagnostics.every(isDiagnostic)
  )
    return { diagnostics: body.diagnostics };
  return undefined;
}
