import { ApiAuthenticationRequiredError } from "../api-authentication.js";
import { isUtf8 } from "node:buffer";
import {
  mkdirSync,
  existsSync,
  readFileSync,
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
  PlanStateLocalError,
  readPlanState,
  isUuidV7,
  readLocalFile,
} from "../plan-state.js";
import { resolveApiUrl } from "./plan-push.js";
import {
  digest,
  readReviewFile,
  sourceManifest,
  loadSources,
  ScreenError,
} from "../screen-sources.js";
import { acknowledgePlanBase } from "../plan-migration-state.js";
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
  const response = await sendRequest(
    fetchFunction,
    serviceEndpoint(SERVICE_ROUTES.startProject, origin, {
      project_id: state.project_id,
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
  const url = new URL("/projects/" + state.project_id, origin).href;
  if (
    responseMediaType(response) !== "application/json" ||
    body?.project?.id !== state.project_id ||
    ![url, "/projects/" + state.project_id].includes(body.project.url)
  )
    throw new ScreenError("Unexpected Project identity in the response.");
  return { project: { id: state.project_id, url } };
}

/** @param {string} cwd @param {string} [revision] */
function readReview(cwd, revision) {
  const file = revision
    ? path.join(cwd, ".firstdraft", "screen-reviews", revision + ".json")
    : path.join(cwd, ".firstdraft", "screen-review.json");
  return readReviewFile(file);
}

/** @typedef {Options & {throwIfStopped?:()=>void, after?:string, head?:string}} PublishOptions */
/** @param {PublishOptions} options */
export async function publishScreens(options) {
  return withPlanStateLock(path.join(options.cwd, ".firstdraft"), () =>
    publishCurrentScreens(options),
  );
}

/** @param {PublishOptions} options */
async function publishCurrentScreens({
  cwd,
  apiUrl,
  fetchFunction,
  hasTokenFor,
  throwIfStopped,
  after,
  head,
}) {
  const dir = path.join(cwd, ".firstdraft");
  const state = readPlanState({ cwd });
  if (!state.reserved && !(state.api_url && state.foundation_plan_etag))
    throw new ScreenError(
      "Start a hosted Project or push this Plan once before publishing screens.",
    );
  const origin = resolveApiUrl(apiUrl, state.api_url);
  if (hasTokenFor && !hasTokenFor(origin))
    throw new ApiAuthenticationRequiredError();
  const pendingFile = path.join(dir, "screen-pending.json");
  const replay = existsSync(pendingFile);
  const planFile = path.join(dir, "foundation-plan.json");
  if (!replay) {
    const localReview =
      readReview(cwd) ?? readReviewFile(path.join(dir, "sketch-review.json"));
    const previous = after === "none" ? null : (after ?? localReview?.id);
    const planBytes = readLocalFile(planFile, 1024 * 1024);
    if (!isUtf8(planBytes))
      throw new ScreenError("The Foundation Plan must contain valid UTF-8.");
    const { source: plan_source } = await publicationTheme(
      planBytes.toString("utf8"),
      origin,
      state.project_id,
      fetchFunction,
      throwIfStopped,
    );
    if (Buffer.byteLength(plan_source) > 1024 * 1024)
      throw new ScreenError(
        "The working Foundation Plan exceeds 1 MiB after applying its theme.",
      );
    const sources = loadSources(cwd, true);
    const manifest = sourceManifest(sources, plan_source);
    throwIfStopped?.();
    const body = JSON.stringify({
      previous_revision_id: previous ?? null,
      expected_plan_sha256:
        head === "none"
          ? null
          : (head ?? state.foundation_plan_etag?.slice(8, -1) ?? null),
      plan_source,
      manifest,
    });
    if (Buffer.byteLength(body) > 24 * 1024 * 1024)
      throw new ScreenError("The review bundle exceeds 24 MiB.");
    if (!readLocalFile(planFile, 1024 * 1024).equals(planBytes))
      throw new ScreenError(
        "The working Plan changed during publication. Publish the current draft again.",
      );
    save(
      pendingFile,
      {
        id: generateUuidV7(),
        local_etag: state.foundation_plan_etag,
        local_review_id: localReview?.id ?? null,
        ...(plan_source !== planBytes.toString("utf8")
          ? { plan_before_sha256: digest(planBytes) }
          : {}),
        body,
        files: Object.fromEntries(
          [...sources.files].map(([name, bytes]) => [name, digest(bytes)]),
        ),
      },
      true,
    );
  }
  const pending = JSON.parse(
    readLocalFile(pendingFile, 52 * 1024 * 1024).toString(),
  );
  if (!isUuidV7(pending.id))
    throw new ScreenError("The pending review ID is invalid.");
  const request = JSON.parse(pending.body);
  if (
    after &&
    (request.previous_revision_id !== (after === "none" ? null : after) ||
      request.expected_plan_sha256 !== (head === "none" ? null : head))
  )
    throw new ScreenError(
      "The pending publication has different preconditions. Run screens publish without options to replay it.",
    );
  const response = await sendRequest(
    fetchFunction,
    serviceEndpoint(SERVICE_ROUTES.publishScreens, origin, {
      project_id: state.project_id,
      revision_id: pending.id,
    }),
    {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/vnd.firstdraft.screen-review+json",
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
          (rejection.code === "invalid_screen_review" &&
            response.status === 422) ||
          (rejection.code === "screen_quota_reached" &&
            response.status === 413))) ||
        ("diagnostics" in rejection && response.status === 422));
    if (refusedThisRequest && (!replay || resolvedRevision))
      unlinkSync(pendingFile);
    throw new ScreenError(
      "First Draft declined the screen review. Inspect the current review and repair the draft.",
      response.status,
      rejection,
    );
  }
  const sha = request.manifest.plan_sha256;
  const etag = response.headers.get("etag");
  if (
    responseMediaType(response) !== "application/json" ||
    etag !== '"sha256:' + sha + '"' ||
    body?.project?.id !== state.project_id ||
    body?.review?.id !== pending.id ||
    body?.review?.plan_sha256 !== sha ||
    body?.foundation_plan?.source_sha256 !== sha
  )
    throw new ScreenError(
      "Unexpected review identity. Retry the same publication.",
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
  const latest = readPlanState({ cwd });
  const knownHead = latest.foundation_plan_etag?.slice(8, -1) ?? null;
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
      foundation_plan_etag: etag,
    });
  }
  const receipt = { id: pending.id, plan_sha256: sha, files: pending.files };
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
      "This folder already records a newer Screen publication. The replayed review is available in the archive.";
  else if (localPlanChanged)
    nextStep =
      "The working Plan changed after publication began. Reconcile published_web_theme with application.appearance.web_theme in the current draft, then run firstdraft screens publish again.";
  else {
    try {
      reviewedSources(cwd, pending.id);
    } catch (error) {
      if (!(
        error instanceof ScreenError || error instanceof PlanStateLocalError
      ))
        throw error;
      nextStep =
        "The current planning files differ from this review. Run firstdraft screens publish again to publish the current draft.";
    }
  }
  return {
    project: {
      id: state.project_id,
      url: new URL("/projects/" + state.project_id, origin).href,
    },
    review: { id: pending.id, plan_sha256: sha },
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

/** @param {string} cwd @param {string|undefined} revision @param {boolean} [retained] */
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

/** @param {string} cwd @param {string|undefined} revision @param {boolean} [retained] */
function loadReviewedSources(cwd, revision, retained) {
  const receipt =
    (retained && isUuidV7(revision) ? readReview(cwd, revision) : null) ??
    readReview(cwd);
  if (!receipt && !revision) {
    if (
      !retained &&
      existsSync(path.join(cwd, ".firstdraft", "state.json")) &&
      readPlanState({ cwd }).reserved
    )
      throw new ScreenError(
        "Publish the screens and obtain approval for the revision before Compile.",
      );
    return;
  }
  if (!receipt || receipt.id !== revision)
    throw new ScreenError(
      retained
        ? "Restore the local receipt for this Compilation’s screen revision in the planning folder before downloading."
        : "Compile with --revision followed by the approved screen revision ID.",
    );
  const sources = loadSources(cwd);
  if (
    digest(
      readFileSync(path.join(cwd, ".firstdraft", "foundation-plan.json")),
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
    return {
      diagnostics: body.diagnostics.map(({ code, message, severity }) => ({
        code,
        message,
        severity,
      })),
    };
  return undefined;
}
