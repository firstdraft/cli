import { randomBytes } from "node:crypto";
import {
  FirstDraftNetworkError,
  FirstDraftProtocolError,
  SERVICE_ROUTES,
  isProblemBody,
  readResponseBody,
  responseMediaType,
  sendRequest,
  serviceEndpoint,
} from "../api-response.js";
import { isUuidV7, originalGapSetDigest } from "../plan-state.js";
import { PreviewError, sha256 } from "../preview-state.js";

export class PreviewRegistrationError extends Error {
  /** @param {number} status @param {Record<string, unknown>|null} problem */
  constructor(status, problem) {
    super(
      problem?.code === "preview_source_mismatch"
        ? "Check the original .firstdraft/gaps.json. If multiple builds match, pass --compilation with the original Compilation ID."
        : "First Draft could not authorize this preview.",
    );
    this.status = status;
    this.problem = problem;
  }
}

/**
 * @typedef {{cwd:string, projectId:string, apiUrl:string,
 *   state:ReturnType<typeof import("../preview-state.js").previewState>,
 *   compilationId?:string, throwIfStopped:()=>void, fetchFunction: typeof globalThis.fetch,
 *   createRequestSignal?: (timeoutMs:number) => AbortSignal}} Options
 */

/** @param {Options} options @param {import("../api-response.js").ServiceEndpoint} endpoint @param {object} payload */
async function exchange(options, endpoint, payload, final = false) {
  async function send() {
    options.throwIfStopped();
    const signal = (options.createRequestSignal ?? AbortSignal.timeout)(15000);
    const response = await sendRequest(options.fetchFunction, endpoint, {
      headers: {
        Accept: "application/json, application/problem+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal,
    });
    try {
      if (!final) options.throwIfStopped();
      const body = await readResponseBody(response, 8192, signal);
      if (!response.ok) {
        const code = isProblemBody(response, body) ? body.code : null;
        throw new PreviewRegistrationError(
          response.status,
          [
            "preview_disabled",
            "preview_retired",
            "preview_source_mismatch",
            "authentication_required",
            "project_not_found",
            "invalid_preview",
          ].includes(code)
            ? { status: response.status, code }
            : null,
        );
      }
      if (
        response.status !== 200 ||
        responseMediaType(response) !== "application/json"
      ) {
        throw invalid(response.status);
      }
      return body;
    } catch (error) {
      if (!response.bodyUsed)
        await response.body?.cancel().catch(() => undefined);
      if (
        !signal.aborted ||
        error !== signal.reason ||
        !(error instanceof Error)
      )
        throw error;
      throw new FirstDraftNetworkError("The preview request timed out.", {
        cause: error,
        status: response.status,
      });
    }
  }
  // Both calls are idempotent. A lost response must not mint a second URL.
  return send().catch((error) => {
    if (!(error instanceof FirstDraftNetworkError)) throw error;
    return send();
  });
}

/** @param {number} [status] */
function invalid(status = 200) {
  return new FirstDraftProtocolError(
    "First Draft returned an invalid preview response.",
    { status },
  );
}

/** @param {Options} options */
export async function registerPreview(options) {
  const { cwd, projectId, apiUrl, compilationId, state } = options;
  const digest = originalGapSetDigest(cwd, projectId);
  const endpoint = serviceEndpoint(SERVICE_ROUTES.registerPreview, apiUrl, {
    project_id: projectId,
  });
  let saved = state.read();
  if (!saved || (saved.grant && saved.grant.expires * 1000 <= Date.now())) {
    saved = { proof: randomBytes(32).toString("hex") };
    state.write(saved);
  }
  if (
    saved.grant &&
    compilationId &&
    saved.grant.compilation_id !== compilationId
  )
    throw new PreviewError(
      "This link belongs to a different Compilation. Confirm 'firstdraft preview stop' before switching.",
    );
  const fingerprint = sha256(saved.proof);
  // A planning folder records the last download, which may have gone to a different app.
  const selected = compilationId ?? saved.grant?.compilation_id;
  const body = await exchange(options, endpoint, {
    fingerprint,
    gap_set_sha256: digest,
    compilation_id: selected,
  }).catch((error) => {
    if (
      error instanceof PreviewRegistrationError &&
      error.status === 409 &&
      error.problem?.code === "preview_retired" &&
      !saved.grant
    ) {
      // The original receipt never arrived. No saved grant exists for stop.
      state.clear();
      throw new PreviewError(
        "The pending registration was retired. Run 'firstdraft preview' again for a new link.",
      );
    }
    throw error;
  });
  const now = Math.floor(Date.now() / 1000);
  if (
    !isUuidV7(body?.id) ||
    !isUuidV7(body?.compilation_id) ||
    (selected && selected !== body.compilation_id) ||
    !Number.isSafeInteger(body.expires) ||
    body.expires <= now ||
    body.expires > now + 3660 ||
    (saved.grant &&
      (saved.grant.id !== body.id || saved.grant.expires !== body.expires))
  ) {
    throw invalid();
  }
  const host =
    "p-" +
    sha256("preview:" + body.id + ":" + fingerprint).slice(0, 32) +
    ".firstdraft.build";
  if (host !== body.host) throw invalid();
  const grant = {
    id: String(body.id),
    compilation_id: String(body.compilation_id),
    expires: Number(body.expires),
  };
  if (!saved.grant) state.write({ proof: saved.proof, grant });
  return {
    ...grant,
    host,
    proof: saved.proof,
    receipt: {
      project_id: projectId,
      compilation_id: grant.compilation_id,
      preview_url: "https://" + host,
      expires_at: new Date(grant.expires * 1000).toISOString(),
    },
  };
}

/** @param {Options} options */
export async function stopPreview(options) {
  const { projectId, apiUrl, state } = options;
  const grant = state.read()?.grant;
  if (!grant)
    throw new PreviewError(
      "No saved preview was found here. Use the same workspace and CLI configuration.",
    );
  const endpoint = serviceEndpoint(SERVICE_ROUTES.stopPreview, apiUrl, {
    project_id: projectId,
    id: grant.id,
  });
  const body = await exchange(options, endpoint, {}, true);
  if (body?.id !== grant.id || body?.stopped !== true) throw invalid();
  state.clear();
  return { project_id: projectId, stopped: true };
}
