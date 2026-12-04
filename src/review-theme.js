import { applyEdits, modify } from "jsonc-parser";
import { isDeepStrictEqual } from "node:util";
import {
  SERVICE_ROUTES,
  isProblemBody,
  problemProjection,
  readResponseBody,
  sendRequest,
  serviceEndpoint,
} from "./api-response.js";
import { SketchError } from "./sketch-sources.js";

/** @param {any} value */
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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
    throw new SketchError(
      "The working Foundation Plan must contain valid JSON.",
    );
  }
  const authored = plan?.application?.appearance?.web_theme;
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
    serviceEndpoint(SERVICE_ROUTES.readReviewTheme, origin, { project_id }),
    options,
  );
  throwIfStopped?.();
  const descriptor = await readResponseBody(get);
  if (get.status === 404) {
    const problem = descriptor;
    if (problem?.code === "project_not_found" && isProblemBody(get, problem))
      throw new SketchError(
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
    throw new SketchError(
      "Update the First Draft service to API 0.11.0 or a later 0.11.x version that supports live screen files, then publish again.",
    );
  if (get.status !== 200)
    throw new SketchError(
      "First Draft could not read the selected review theme.",
      get.status,
      isProblemBody(get, descriptor)
        ? problemProjection(descriptor)
        : undefined,
    );
  if (
    !record(descriptor) ||
    !(descriptor.overrides === null || record(descriptor.overrides))
  )
    throw new SketchError("Unexpected review theme response.");
  if (descriptor.overrides === null) return { source };
  if (
    !record(plan?.application) ||
    (plan.application.appearance !== undefined &&
      !record(plan.application.appearance)) ||
    (authored !== undefined && !record(authored))
  )
    throw new SketchError(
      "Check the application appearance in the working Foundation Plan.",
    );
  const presetKeys = ["brand", "typography", "corners"];
  /** @param {Record<string,unknown>} base */
  const validPreset = (base) =>
    Object.keys(base).length === 0 ||
    (Object.keys(base).length === presetKeys.length &&
      presetKeys.every((key) => typeof base[key] === "string"));
  if (!record(descriptor.web_theme) || !validPreset(descriptor.web_theme))
    throw new SketchError("Unexpected review theme preset.");
  const authoredBase = Object.fromEntries(
    Object.entries(authored ?? {}).filter(([key]) => key !== "overrides"),
  );
  if (!validPreset(authoredBase))
    throw new SketchError(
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
      throw new SketchError(
        "Check the working Plan for duplicate appearance properties.",
      );
  }
  return { source };
}
