import { applyEdits, modify } from "jsonc-parser";
import { isDeepStrictEqual } from "node:util";
import {
  SERVICE_ROUTES,
  responseMediaType,
  isProblemBody,
  problemProjection,
  readResponseBody,
  sendRequest,
  serviceEndpoint,
} from "./api-response.js";
import { readPlanState, resolveApiUrl, isUuidV7 } from "./plan-state.js";
import { isPlanDigest } from "./plan-migration-state.js";
import { ScreenError } from "./screen-sources.js";

/** @param {any} value */
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {{cwd:string,apiUrl?:string,fetchFunction:typeof fetch,throwIfStopped?:()=>void}} options */
export async function projectStatus({
  cwd,
  apiUrl,
  fetchFunction,
  throwIfStopped,
}) {
  const state = readPlanState({ cwd });
  return readProject(
    resolveApiUrl(apiUrl, state.api_url),
    state.project_id,
    fetchFunction,
    throwIfStopped,
  );
}

/** @param {string} origin @param {string} project_id @param {typeof fetch} fetchFunction @param {()=>void} [throwIfStopped] */
async function readProject(origin, project_id, fetchFunction, throwIfStopped) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const options = {
    headers,
    redirect: /** @type {const} */ ("error"),
    signal: AbortSignal.timeout(30000),
  };
  const get = await sendRequest(
    fetchFunction,
    serviceEndpoint(SERVICE_ROUTES.readProject, origin, { project_id }),
    options,
  );
  throwIfStopped?.();
  const descriptor = await readResponseBody(get);
  if (get.status === 404) {
    const problem = descriptor;
    if (problem?.code === "project_not_found" && isProblemBody(get, problem))
      throw new ScreenError(
        "First Draft could not find this Project.",
        404,
        problemProjection(problem),
      );
  }
  if (
    get.status === 404 ||
    (get.status === 200 &&
      get.headers.get("FirstDraft-Screen-Source-Files") !== "1")
  )
    throw new ScreenError(
      "Update the First Draft service to API 0.12.0 or a later 0.12.x version that supports live screen files, then publish again.",
    );
  if (get.status !== 200)
    throw new ScreenError(
      "First Draft could not read the Project.",
      get.status,
      isProblemBody(get, descriptor)
        ? problemProjection(descriptor)
        : undefined,
    );

  const url = new URL("/projects/" + project_id, origin).href;
  const revision = descriptor?.revision;
  const analysis = descriptor?.analysis;
  if (
    responseMediaType(get) !== "application/json" ||
    descriptor?.project?.id !== project_id ||
    ![url, "/projects/" + project_id].includes(descriptor.project.url) ||
    !(
      revision === null ||
      (isUuidV7(revision?.id) &&
        isPlanDigest(revision.plan_sha256) &&
        typeof revision.has_screens === "boolean")
    ) ||
    !(
      descriptor.head_sha256 === null || isPlanDigest(descriptor.head_sha256)
    ) ||
    !(
      analysis === null ||
      (isUuidV7(analysis?.id) &&
        [
          "processing",
          "valid",
          "issues_found",
          "analysis_failed",
          "superseded",
        ].includes(analysis.status))
    ) ||
    !record(descriptor.web_theme) ||
    !(descriptor.overrides === null || record(descriptor.overrides))
  )
    throw new ScreenError("Unexpected Project status response.");
  return {
    project: { id: project_id, url },
    revision: revision && {
      id: revision.id,
      plan_sha256: revision.plan_sha256,
      has_screens: revision.has_screens,
    },
    head_sha256: descriptor.head_sha256,
    analysis: analysis && { id: analysis.id, status: analysis.status },
    web_theme: descriptor.web_theme,
    overrides: descriptor.overrides,
  };
}

/** @param {string} source @param {string} origin @param {string} project_id @param {typeof fetch} fetchFunction @param {()=>void} [throwIfStopped] @returns {Promise<{source:string}>} */
export async function publicationTheme(
  source,
  origin,
  project_id,
  fetchFunction,
  throwIfStopped,
) {
  let plan;
  try {
    plan = JSON.parse(source);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new ScreenError(
      "The working Foundation Plan must contain valid JSON.",
    );
  }
  const authored = plan?.application?.appearance?.web_theme;
  const descriptor = await readProject(
    origin,
    project_id,
    fetchFunction,
    throwIfStopped,
  );
  if (descriptor.overrides === null) return { source };
  if (
    !record(plan?.application) ||
    (plan.application.appearance !== undefined &&
      !record(plan.application.appearance)) ||
    (authored !== undefined && !record(authored))
  )
    throw new ScreenError(
      "Check the application appearance in the working Foundation Plan.",
    );
  const presetKeys = ["brand", "typography", "corners"];
  /** @param {Record<string,unknown>} base */
  const validPreset = (base) =>
    Object.keys(base).length === 0 ||
    (Object.keys(base).length === presetKeys.length &&
      presetKeys.every((key) => typeof base[key] === "string"));
  if (!record(descriptor.web_theme) || !validPreset(descriptor.web_theme))
    throw new ScreenError("Unexpected review theme preset.");
  const authoredBase = Object.fromEntries(
    Object.entries(authored ?? {}).filter(([key]) => key !== "overrides"),
  );
  if (!validPreset(authoredBase))
    throw new ScreenError(
      "Use all three preset values or omit them from the working Plan’s web theme.",
    );
  const base = Object.keys(authoredBase).length
    ? authoredBase
    : descriptor.web_theme;
  const chosen = { ...base, overrides: descriptor.overrides };
  if (!isDeepStrictEqual(authored, chosen)) {
    const location = ["application", "appearance", "web_theme"];
    const onlyOverrides = authored && isDeepStrictEqual(base, authoredBase);
    if (onlyOverrides) location.push("overrides");
    source = applyEdits(
      source,
      modify(source, location, onlyOverrides ? chosen.overrides : chosen, {}),
    );
    if (
      !isDeepStrictEqual(
        JSON.parse(source).application?.appearance?.web_theme,
        chosen,
      )
    )
      throw new ScreenError(
        "Check the working Plan for duplicate appearance properties.",
      );
  }
  return { source };
}
