import { applyEdits, modify } from "jsonc-parser";
import { isDeepStrictEqual } from "node:util";
import {
  SERVICE_ROUTES,
  isProblemBody,
  problemProjection,
  readResponseBody,
  readResponseBytes,
  sendRequest,
  serviceEndpoint,
} from "./api-response.js";
import { SketchError } from "./sketch-capture.js";

/** @typedef {{stylesheet:string,fonts:{id:string,version:string}[],origin:string}} CaptureTheme */
/** @param {any} value */
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {string} source @param {string} origin @param {string} project_id @param {typeof fetch} fetchFunction @param {()=>void} [throwIfStopped] @returns {Promise<{source:string, theme?:CaptureTheme, includeLinks?:boolean, includeSelectors?:boolean}>} */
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
  let descriptor = await readResponseBody(get);
  if (get.status === 404) {
    const problem = descriptor;
    if (problem?.code === "project_not_found" && isProblemBody(get, problem))
      throw new SketchError(
        "First Draft could not find this Project.",
        404,
        problemProjection(problem),
      );
    if (!authored?.overrides) return { source };
    throw new SketchError(
      "This service does not support rendering authored web theme overrides.",
      404,
    );
  }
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
  const captureOptions =
    get.headers.get("FirstDraft-Screen-Manifest-Version") === "2"
      ? {
          includeLinks: true,
          includeSelectors:
            get.headers.get("FirstDraft-Screen-Element-Selectors") === "1",
        }
      : {};
  if (descriptor.overrides === null && authored === undefined)
    return { source, ...captureOptions };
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
  const chosen =
    descriptor.overrides === null
      ? authored
      : { ...base, overrides: descriptor.overrides };
  const hostedTheme =
    descriptor.overrides === null
      ? descriptor.web_theme
      : { ...descriptor.web_theme, overrides: descriptor.overrides };
  if (!isDeepStrictEqual(chosen, hostedTheme)) {
    const preview = await sendRequest(
      fetchFunction,
      serviceEndpoint(SERVICE_ROUTES.previewReviewTheme, origin, {
        project_id,
      }),
      {
        ...options,
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ web_theme: chosen }),
      },
    );
    throwIfStopped?.();
    descriptor = await readResponseBody(preview);
    if (preview.status !== 200)
      throw new SketchError(
        "First Draft could not render the working Plan’s web theme.",
        preview.status,
        isProblemBody(preview, descriptor)
          ? problemProjection(descriptor)
          : undefined,
      );
  }
  if (
    typeof descriptor?.stylesheet !== "string" ||
    !Array.isArray(descriptor.fonts) ||
    descriptor.fonts.some(
      (/** @type {any} */ font) =>
        !record(font) ||
        typeof font.id !== "string" ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(font.id) ||
        typeof font.version !== "string" ||
        !/^[0-9]+\.[0-9]+\.[0-9]+$/.test(font.version),
    )
  )
    throw new SketchError("Unexpected review theme stylesheet or fonts.");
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
  return {
    source,
    ...captureOptions,
    theme: /** @type {CaptureTheme} */ ({
      origin,
      stylesheet: descriptor.stylesheet,
      fonts: descriptor.fonts,
    }),
  };
}

/** @param {CaptureTheme} theme @param {typeof fetch} [publicFetch] */
export async function captureFonts(theme, publicFetch = globalThis.fetch) {
  /** @type {Map<string,Buffer>} */
  const sheets = new Map();
  /** @type {Map<string,import("./api-response.js").ServiceEndpoint>} */
  const allowed = new Map();
  /** @param {import("./api-response.js").ServiceEndpoint} endpoint */
  async function download(endpoint) {
    const response = await sendRequest(publicFetch, endpoint, {
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (response.status !== 200)
      throw new SketchError(
        "First Draft could not load the selected review font.",
        response.status,
      );
    return readResponseBytes(response, 8 * 1024 * 1024);
  }
  for (const { id, version } of theme.fonts) {
    /** @param {string} asset */
    const endpoint = (asset) =>
      serviceEndpoint(SERVICE_ROUTES.reviewFontAsset, theme.origin, {
        family: id,
        version,
        asset,
      });
    const sheet = endpoint("family.css");
    const name = sheet.url.pathname;
    if (sheets.has(name)) continue;
    const css = await download(sheet);
    sheets.set(name, css);
    for (const match of css
      .toString()
      .matchAll(
        /url\(\s*["']?\.\/files\/([a-zA-Z0-9_.-]+\.woff2?)["']?\s*\)/g,
      )) {
      if (match[1]?.startsWith(id + "-")) {
        const file = endpoint("files/" + match[1]);
        allowed.set(file.url.pathname, file);
      }
    }
  }
  /** @type {Map<string,Promise<Buffer>>} */
  const binaries = new Map();
  return {
    sheets,
    /** @param {string} name */
    file(name) {
      const endpoint = allowed.get(name);
      if (!endpoint) return;
      if (!binaries.has(name)) binaries.set(name, download(endpoint));
      return binaries.get(name);
    },
  };
}
