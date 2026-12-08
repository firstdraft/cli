import {
  SERVICE_ROUTES,
  isProblemBody,
  problemProjection,
  readResponseBody,
  readResponseBytes,
  responseMediaType,
  sendRequest,
  serviceEndpoint,
} from "../api-response.js";
import { sourceOutputTarget, writePrivateFile } from "../file-system.js";
import {
  PlanRecoveryError,
  etagDigest,
  readPlanBase,
} from "../plan-migration-state.js";
import { digest } from "../screen-sources.js";

/** @param {{cwd:string, stateDirectory:string, apiUrl:string, projectId:string, fetchFunction:typeof fetch, output:string, sha256?:string, base?:boolean, throwIfStopped:()=>void}} options */
export async function fetchPlanSource({
  cwd,
  stateDirectory,
  apiUrl,
  projectId,
  fetchFunction,
  output,
  sha256,
  base,
  throwIfStopped,
}) {
  const invalid = new PlanRecoveryError(
    "Choose a new output file outside the Project's planning files.",
  );
  const target = sourceOutputTarget(cwd, output, invalid);
  if (base) {
    const sha = etagDigest(
      readPlanBase(stateDirectory, apiUrl, projectId).plan_etag,
    );
    if (!sha)
      throw new PlanRecoveryError(
        "The folder's saved Plan base has no verified SHA-256. Recover its exact bytes before reconciling.",
      );
    sha256 = sha;
  }

  const endpoint = serviceEndpoint(SERVICE_ROUTES.fetchPlanSource, apiUrl, {
    project_id: projectId,
  });
  if (sha256) endpoint.url.searchParams.set("sha256", sha256);
  const media = "application/vnd.firstdraft.foundation-plan+json";
  const response = await sendRequest(fetchFunction, endpoint, {
    headers: { Accept: media + ", application/problem+json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  throwIfStopped();
  if (!response.ok) {
    const problem = await readResponseBody(response);
    throw new PlanRecoveryError(
      "Could not fetch the requested Plan. Check the Project, digest and whether this service supports plan fetch.",
      response.status,
      isProblemBody(response, problem) ? problemProjection(problem) : undefined,
    );
  }
  const source = await readResponseBytes(response, 1024 * 1024);
  const etag = response.headers.get("etag");
  const actual = digest(source);
  if (
    response.status !== 200 ||
    responseMediaType(response) !== media ||
    etagDigest(etag) !== actual ||
    (sha256 && actual !== sha256)
  )
    throw new PlanRecoveryError(
      "The Plan bytes, ETag or requested SHA-256 did not match.",
      response.status,
    );

  const current = sourceOutputTarget(cwd, output, invalid);
  if (
    current.target !== target.target ||
    current.parentIdentity.ino !== target.parentIdentity.ino ||
    current.parentIdentity.dev !== target.parentIdentity.dev
  )
    throw invalid;
  writePrivateFile(current.target, source, true);
  return {
    project_id: projectId,
    sha256: actual,
    etag,
    output: current.target,
  };
}
