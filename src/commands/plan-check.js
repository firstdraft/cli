import { isUtf8 } from "node:buffer";
import path from "node:path";
import {
  SERVICE_ROUTES,
  serviceEndpoint,
  sendRequest,
  readResponseBody,
  responseMediaType,
  isProblemBody,
  problemProjection,
  isDiagnostic,
} from "../api-response.js";
import { readPlanState, resolveApiUrl, readLocalFile } from "../plan-state.js";
import { digest, ScreenError } from "../screen-sources.js";
import {
  MAX_PLAN_STATUS_RESPONSE_BYTES,
  parsePlanCheck,
} from "./plan-status.js";

/** @param {{cwd:string,apiUrl?:string,fetchFunction:typeof fetch}} options */
export async function checkPlan({ cwd, apiUrl, fetchFunction }) {
  const state = readPlanState({ cwd });
  const origin = resolveApiUrl(apiUrl, state.api_url);
  const bytes = readLocalFile(
    path.join(cwd, ".firstdraft", "foundation-plan.json"),
    1024 * 1024,
  );
  if (!isUtf8(bytes))
    throw new ScreenError("The Foundation Plan must contain valid UTF-8.");
  const sha = digest(bytes);
  const response = await sendRequest(
    fetchFunction,
    serviceEndpoint(SERVICE_ROUTES.checkPlan, origin, {
      project_id: state.project_id,
    }),
    {
      headers: {
        Accept: "application/json, application/problem+json",
        "Content-Type": "application/vnd.firstdraft.foundation-plan+json",
      },
      body: bytes,
      redirect: "error",
      signal: AbortSignal.timeout(120000),
    },
  );
  const body = await readResponseBody(response, MAX_PLAN_STATUS_RESPONSE_BYTES);
  if (responseMediaType(response) === "application/json") {
    if (
      response.status === 422 &&
      body?.source_sha256 === sha &&
      Array.isArray(body.diagnostics) &&
      body.diagnostics.every(isDiagnostic) &&
      body.diagnostics.some((/** @type {any} */ d) => d.severity === "error")
    )
      throw new ScreenError("Repair the local Plan and check again.", 422, {
        source_sha256: sha,
        diagnostics: body.diagnostics,
      });
    if (response.status === 200 && body?.project?.id === state.project_id) {
      const check = parsePlanCheck(body.check, state.project_id, sha);
      if (check) return { project: { id: state.project_id }, check };
    }
  }
  throw new ScreenError(
    "First Draft could not verify this private Plan check.",
    response.status,
    isProblemBody(response, body) ? problemProjection(body) : undefined,
  );
}
