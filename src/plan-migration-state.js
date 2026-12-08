import { lstatSync } from "node:fs";
import path from "node:path";
import { writePrivateJson } from "./file-system.js";
import {
  isStrongEtag,
  isUuidV7,
  readPlanState,
  readLocalFile,
} from "./plan-state.js";
import { readReviewFile } from "./screen-sources.js";

export class PlanRecoveryError extends Error {
  /** @param {string} detail @param {number} [status] @param {Record<string, unknown>} [response] */
  constructor(detail, status, response) {
    super(detail);
    this.status = status;
    this.response = response;
  }
}

/** @param {unknown} value @returns {value is string} */
export function isPlanDigest(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** @param {unknown} etag */
export function etagDigest(etag) {
  if (typeof etag !== "string") return null;
  return /^"sha256:([a-f0-9]{64})"$/.exec(etag)?.[1] ?? null;
}

/** @param {unknown} id */
export function nullableReview(id) {
  return id === null || isUuidV7(id);
}

/** @param {string} file */
export function readPrivateJson(file) {
  try {
    return JSON.parse(readLocalFile(file, 1024 * 1024).toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new PlanRecoveryError(
      "The saved receipt contains invalid JSON. Restore it from this Project’s planning folder.",
    );
  }
}

/** @param {string} directory @param {string} apiUrl @param {string} projectId */
function markerFor(directory, apiUrl, projectId) {
  const file = path.join(directory, "reconciled-base.json");
  if (!lstatSync(file, { throwIfNoEntry: false })) return null;
  const marker = readPrivateJson(file);
  if (
    marker?.api_url !== apiUrl ||
    marker.project_id !== projectId ||
    !(marker.plan_etag === null || isStrongEtag(marker.plan_etag)) ||
    !nullableReview(marker.review_id) ||
    !nullableReview(marker.published_review_id) ||
    !(
      marker.published_plan_etag === null ||
      isStrongEtag(marker.published_plan_etag)
    )
  )
    throw new PlanRecoveryError(
      "The reconciled base is invalid or belongs to another origin or Project. Restore the matching receipt before continuing.",
    );
  return marker;
}

/** @param {string} directory @param {string} apiUrl @param {string} projectId */
export function readPlanBase(directory, apiUrl, projectId) {
  const state = readPlanState({ cwd: path.dirname(directory) });
  if (
    state.project_id !== projectId ||
    state.api_url !== apiUrl ||
    (!state.foundation_plan_etag && !state.reserved)
  )
    throw new PlanRecoveryError(
      "The local Project identity changed. Reopen the original planning folder.",
    );
  const marker = markerFor(directory, apiUrl, projectId);
  const published_plan_etag = state.foundation_plan_etag ?? null;
  const plan_etag =
    marker?.plan_etag && marker.published_plan_etag === published_plan_etag
      ? marker.plan_etag
      : published_plan_etag;
  return { plan_etag, published_plan_etag, marker };
}

/** @param {string} directory @param {string} apiUrl @param {string} projectId */
export function readSourceBases(directory, apiUrl, projectId) {
  const { plan_etag, published_plan_etag, marker } = readPlanBase(
    directory,
    apiUrl,
    projectId,
  );
  const publishedReview =
    readReviewFile(path.join(directory, "screen-review.json")) ??
    readReviewFile(path.join(directory, "sketch-review.json"));
  const published_review_id = publishedReview?.id ?? null;
  return {
    plan_etag,
    review_id:
      marker && marker.published_review_id === published_review_id
        ? marker.review_id
        : published_review_id,
    published_review_id,
    published_plan_etag,
  };
}

/** @param {string} directory @param {string} apiUrl @param {string} projectId @param {string} plan_etag @param {string|null} review_id */
export function recordSourceBases(
  directory,
  apiUrl,
  projectId,
  plan_etag,
  review_id,
) {
  const { published_plan_etag, published_review_id } = readSourceBases(
    directory,
    apiUrl,
    projectId,
  );
  writePrivateJson(path.join(directory, "reconciled-base.json"), {
    api_url: apiUrl,
    project_id: projectId,
    plan_etag,
    review_id,
    published_plan_etag,
    published_review_id,
  });
}

/** Record acceptance before replacing state.json. If that replacement fails,
 * the old publication witness still selects the acknowledged new Plan.
 * @param {string} directory @param {string} apiUrl @param {string} projectId
 * @param {string|undefined} previousEtag @param {string} acceptedEtag */
export function acknowledgePlanBase(
  directory,
  apiUrl,
  projectId,
  previousEtag,
  acceptedEtag,
) {
  const marker = markerFor(directory, apiUrl, projectId);
  if (marker) {
    writePrivateJson(path.join(directory, "reconciled-base.json"), {
      ...marker,
      plan_etag: acceptedEtag,
      published_plan_etag: previousEtag ?? null,
    });
  }
}
