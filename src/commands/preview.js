import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
        : problem?.code === "preview_retired"
          ? "This login cannot resume the saved link. Confirm 'firstdraft preview stop' as the owner before requesting a new link."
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

/** @param {Options["state"]} state @param {string} id */
function checkResume(state, id) {
  const current = state.read();
  if (current?.grant?.id !== id || current.stopping)
    throw new PreviewError("The preview was stopped during startup.");
}

/** @param {Options} options @param {()=>void} releaseOnResume */
export async function registerPreview(options, releaseOnResume) {
  const { cwd, projectId, apiUrl, compilationId, state } = options;
  const digest = originalGapSetDigest(cwd, projectId);
  const endpoint = serviceEndpoint(SERVICE_ROUTES.registerPreview, apiUrl, {
    project_id: projectId,
  });
  let saved = state.read();
  if (!saved) {
    saved = { proof: randomBytes(32).toString("hex") };
    state.write(saved);
  }
  if (saved.stopping) {
    throw new PreviewError(
      "This preview is stopping. Retry 'firstdraft preview stop' to confirm retirement before starting a new link.",
    );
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
  // A resume never writes the grant. Let Stop interrupt a slow recheck.
  if (saved.grant) releaseOnResume();
  const body = await exchange(options, endpoint, {
    fingerprint,
    gap_set_sha256: digest,
    compilation_id: selected,
    preview_id: saved.grant?.id,
  }).catch((error) => {
    if (
      error instanceof PreviewRegistrationError &&
      error.status === 409 &&
      error.problem?.code === "preview_retired"
    ) {
      if (saved.grant) {
        checkResume(state, saved.grant.id);
        throw error;
      }
      // The original receipt never arrived. No saved grant exists for stop.
      state.clear();
      throw new PreviewError(
        "The pending registration was retired. Run 'firstdraft preview' again for a new link.",
      );
    }
    throw error;
  });
  if (
    !isUuidV7(body?.id) ||
    !isUuidV7(body?.compilation_id) ||
    (selected && selected !== body.compilation_id) ||
    (saved.grant && saved.grant.id !== body.id)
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
  };
  if (!saved.grant) state.write({ proof: saved.proof, grant });
  else checkResume(state, grant.id);
  return {
    ...grant,
    host,
    proof: saved.proof,
    receipt: {
      project_id: projectId,
      compilation_id: grant.compilation_id,
      preview_url: "https://" + host,
    },
  };
}

/**
 * The launcher holds the grant lock until frpc exits. Record Stop before
 * waiting so neither it nor a late registration can reconnect on a retry.
 * @param {Options["state"]} state
 * @param {typeof import("../preview-state.js").acquire} acquire
 */
export async function disconnectPreview(state, acquire) {
  const saved = state.read();
  if (!saved?.grant)
    throw new PreviewError(
      "No saved preview was found here. Use the same workspace and CLI configuration.",
    );
  if (!saved.stopping) state.write({ ...saved, stopping: true });
  const deadline = Date.now() + 5000;
  do {
    const release = await acquire(saved.grant.id);
    if (release) {
      release();
      return { id: saved.grant.id, disconnected: true };
    }
    await delay(100);
  } while (Date.now() < deadline);
  return { id: saved.grant.id, disconnected: false };
}

/** @param {Options} options @param {Awaited<ReturnType<typeof disconnectPreview>>} local */
export async function stopPreview(options, local) {
  const { projectId, apiUrl, state } = options;
  const endpoint = serviceEndpoint(SERVICE_ROUTES.stopPreview, apiUrl, {
    project_id: projectId,
    id: local.id,
  });
  const body = await exchange(options, endpoint, {}, true);
  if (body?.id !== local.id || body?.stopped !== true) throw invalid();
  if (!local.disconnected)
    throw new PreviewError(
      "First Draft retired the link. The local connector may still be running. End the preview task and retry 'firstdraft preview stop'.",
    );
  try {
    state.clear();
  } catch (error) {
    if (!(error instanceof PreviewError)) throw error;
    throw new PreviewError(
      "First Draft retired the link. The CLI could not clear the saved Stop. Check permissions in the private First Draft configuration directory and retry 'firstdraft preview stop'.",
      { cause: error },
    );
  }
  return { project_id: projectId, stopped: true };
}
