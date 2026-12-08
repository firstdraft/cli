import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import {
  SERVICE_ROUTES,
  serviceEndpoint,
  sendRequest,
  readResponseBody,
  isProblemBody,
  problemProjection,
  responseMediaType,
} from "../api-response.js";
import {
  FOUNDATION_PLAN_FORMAT,
  RAILS_TARGET_PROFILE,
} from "../compilation-artifact.js";
import { isFileSystemError, writePrivateJson } from "../file-system.js";
import {
  PlanRecoveryError,
  isPlanDigest,
  etagDigest,
  nullableReview,
  readPrivateJson,
  readSourceBases,
  recordSourceBases,
} from "../plan-migration-state.js";
import { isUuidV7, withPlanStateLock } from "../plan-state.js";

/** @typedef {{stateDirectory:string, apiUrl:string, projectId:string, fetchFunction:typeof fetch, apply?:string, recordBase?:string, review?:string, throwIfStopped:()=>void}} Options */
/** @param {Options} options */
export async function migratePlan(options) {
  const { stateDirectory, apiUrl, projectId, apply, recordBase, review } =
    options;
  const local_base = readSourceBases(stateDirectory, apiUrl, projectId);
  if (recordBase) {
    return withPlanStateLock(stateDirectory, async () => {
      checkPendingPublication(stateDirectory);
      const current = await requestMigration(options);
      const reviewId = review === "none" ? null : review;
      if (
        current?.status !== "current" ||
        current.head_etag !== recordBase ||
        current.review_id !== reviewId
      )
        throw new PlanRecoveryError(
          "The hosted Head or latest review differs from the nominated reconciled base. Fetch the current sources and reconcile again.",
        );
      recordSourceBases(
        stateDirectory,
        apiUrl,
        projectId,
        recordBase,
        current.review_id,
      );
      return {
        ...current,
        local_base: readSourceBases(stateDirectory, apiUrl, projectId),
      };
    });
  }
  if (!apply) {
    const result = await requestMigration(options);
    if (result.status === "current") return { ...result, local_base };
    const file = previewPath(stateDirectory, result.preview_sha256, true);
    saveReceipt(file, { api_url: apiUrl, preview: result, local_base });
    return { ...result, local_base, receipt: file };
  }
  checkPendingPublication(stateDirectory);
  const file = previewPath(stateDirectory, apply);
  if (!lstatSync(file, { throwIfNoEntry: false }))
    throw new PlanRecoveryError(
      "No saved preview matches --apply. Run firstdraft plan migrate in the original planning folder and inspect its preview.",
    );
  const saved = readPrivateJson(file);
  const preview = projectPreview(saved?.preview, projectId);
  if (saved?.api_url !== apiUrl || !preview || preview.preview_sha256 !== apply)
    throw new PlanRecoveryError(
      "The saved preview is invalid or belongs to another origin or Project. Reopen the matching planning folder.",
    );
  const request = {
    previous_head_sha256: preview.previous_head_sha256,
    previous_review_id: preview.previous_review_id,
    preview_sha256: apply,
  };
  const body = await requestMigration(options, request);
  if (
    !(body.status === "migrated" || body.status === "already_migrated") ||
    body.project_id !== projectId ||
    body.previous_head_sha256 !== request.previous_head_sha256 ||
    body.previous_review_id !== request.previous_review_id ||
    body.preview_sha256 !== apply ||
    body.converted_sha256 !== preview.converted_sha256 ||
    etagDigest(body.head_etag) !== preview.converted_sha256 ||
    typeof body.version_id !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(body.version_id) ||
    body.graph_version !== preview.previous_graph_version + 1 ||
    !isUuidV7(body.analysis_run_id) ||
    !nullableReview(body.review_id) ||
    (body.review_id === null) !== (request.previous_review_id === null)
  )
    throw new PlanRecoveryError(
      "The migration response does not match the saved preview. Retry the same --apply digest to verify its outcome.",
      200,
    );
  return {
    status: body.status,
    project_id: projectId,
    ...request,
    converted_sha256: body.converted_sha256,
    version_id: body.version_id,
    head_etag: body.head_etag,
    graph_version: body.graph_version,
    review_id: body.review_id,
    analysis_run_id: body.analysis_run_id,
    receipt: file,
    local_base,
  };
}

/** @param {Options} options @param {{previous_head_sha256:string, previous_review_id:string|null, preview_sha256:string}} [request] */
async function requestMigration(
  { apiUrl, projectId, fetchFunction, throwIfStopped },
  request,
) {
  const route = request
    ? SERVICE_ROUTES.applyPlanMigration
    : SERVICE_ROUTES.previewPlanMigration;
  const response = await sendRequest(
    fetchFunction,
    serviceEndpoint(route, apiUrl, { project_id: projectId }),
    {
      headers: {
        Accept: "application/json, application/problem+json",
        ...(request ? { "Content-Type": "application/json" } : {}),
      },
      redirect: "error",
      signal: AbortSignal.timeout(120000),
      ...(request ? { body: JSON.stringify(request) } : {}),
    },
  );
  const body = await readResponseBody(response);
  if (!response.ok) {
    const problem = isProblemBody(response, body)
      ? problemProjection(body)
      : undefined;
    const detail = problem
      ? String(problem.detail)
      : "Could not confirm the migration response. Check that this service supports plan migrate.";
    throw new PlanRecoveryError(detail, response.status, problem);
  }
  if (
    response.status !== 200 ||
    responseMediaType(response) !== "application/json" ||
    body?.project_id !== projectId
  )
    throw new PlanRecoveryError(
      "Invalid migration response for this Project.",
      response.status,
    );
  if (request) return body;
  throwIfStopped();
  if (
    body.status === "current" &&
    isPlanDigest(body.head_sha256) &&
    etagDigest(body.head_etag) === body.head_sha256 &&
    nullableReview(body.review_id)
  )
    return {
      status: body.status,
      project_id: projectId,
      head_sha256: body.head_sha256,
      head_etag: body.head_etag,
      review_id: body.review_id,
    };
  const preview = projectPreview(body, projectId);
  if (!preview)
    throw new PlanRecoveryError(
      "Invalid migration preview for this Project.",
      response.status,
    );
  return preview;
}

/** @param {Record<string,any>|null} body @param {string} projectId */
function projectPreview(body, projectId) {
  if (
    body?.status !== "preview" ||
    body.project_id !== projectId ||
    !isPlanDigest(body.preview_sha256) ||
    !isPlanDigest(body.previous_head_sha256) ||
    !isPlanDigest(body.converted_sha256) ||
    !nullableReview(body.previous_review_id) ||
    !(body.previous_review_id === null
      ? body.converted_screen_request_sha256 === null
      : isPlanDigest(body.converted_screen_request_sha256)) ||
    !Number.isSafeInteger(body.previous_graph_version) ||
    body.previous_graph_version < 1 ||
    body.format !== FOUNDATION_PLAN_FORMAT ||
    body.profile !== RAILS_TARGET_PROFILE ||
    ![
      "firstdraft.foundation-plan.sketch/0.23",
      "firstdraft.foundation-plan.sketch/0.24",
    ].includes(body.previous_format) ||
    typeof body.previous_profile !== "string" ||
    !body.previous_profile ||
    body.previous_profile.length > 255 ||
    !Array.isArray(body.removed_prose_keys) ||
    !body.removed_prose_keys.every(
      (/** @type {unknown} */ s) =>
        typeof s === "string" && /^[a-z_]{1,64}$/.test(s),
    )
  )
    return null;
  const {
    status,
    project_id,
    previous_head_sha256,
    previous_review_id,
    previous_graph_version,
    previous_format,
    previous_profile,
    format,
    profile,
    converted_sha256,
    converted_screen_request_sha256,
    removed_prose_keys,
    preview_sha256,
  } = body;
  return {
    status,
    project_id,
    previous_head_sha256,
    previous_review_id,
    previous_graph_version,
    previous_format,
    previous_profile,
    format,
    profile,
    converted_sha256,
    converted_screen_request_sha256,
    removed_prose_keys,
    preview_sha256,
  };
}

/** @param {string} directory @param {string} sha @param {boolean} [create] */
function previewPath(directory, sha, create = false) {
  const archive = path.join(directory, "plan-migrations");
  if (create) mkdirSync(archive, { recursive: true, mode: 0o700 });
  const entry = lstatSync(archive, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory())
    throw new PlanRecoveryError(
      "The migration receipt archive must be a real directory inside this Project.",
    );
  return path.join(archive, sha + ".json");
}

/** @param {string} file @param {{api_url:string,preview:NonNullable<ReturnType<typeof projectPreview>>,local_base:ReturnType<typeof readSourceBases>}} receipt */
function saveReceipt(file, receipt) {
  const { preview } = receipt;
  try {
    writePrivateJson(file, receipt, true);
  } catch (error) {
    if (!(isFileSystemError(error) && error.code === "EEXIST")) throw error;
    const saved = readPrivateJson(file);
    if (
      saved?.api_url !== receipt.api_url ||
      JSON.stringify(projectPreview(saved.preview, preview.project_id)) !==
        JSON.stringify(preview)
    )
      throw new PlanRecoveryError(
        "A different local receipt already uses this preview digest. Preserve it and check the Project and origin.",
      );
  }
}

/** @param {string} directory */
function checkPendingPublication(directory) {
  if (
    ["screen-pending.json", "sketch-pending.json"].some((name) =>
      lstatSync(path.join(directory, name), { throwIfNoEntry: false }),
    )
  )
    throw new PlanRecoveryError(
      "A Screens publication is pending in this folder. Resolve its outcome before migrating or recording the reconciled base.",
    );
}
