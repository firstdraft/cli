import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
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
import {
  readPinnedOrApplicationProject,
  maintenanceProjectFile,
  PlanStateConfigurationError,
  PlanStateLocalError,
  isUuidV7,
} from "../plan-state.js";

const REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_ENVIRONMENT = "production";
export const RESOLUTION_REASONS = Object.freeze([
  "pull_request",
  "host_change",
  "not_a_bug",
  "duplicate",
  "stopped_occurring",
]);
// What caused the error: code First Draft generated, code written since,
// configuration or the host, data, a dependency, nothing wrong, or unknown
// when the agent looked and could not tell.
export const RESOLUTION_CAUSES = Object.freeze([
  "generated_code",
  "later_code",
  "configuration_or_host",
  "data",
  "dependency",
  "not_a_bug",
  "unknown",
]);
// The Service's Project::Environment::NAME_PATTERN. Checking it locally also
// keeps a name from adding path segments to the request URL.
const ENVIRONMENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
// Item IDs are UUIDs of any version, unlike the UUIDv7 Project IDs.
const ITEM_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The Service's Project::Environment::Item::GITHUB_ISSUE_URL.
const GITHUB_ISSUE_URL_PATTERN =
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/issues\/[1-9][0-9]{0,9}$/;
const KINDS = new Set(["agent_fixable"]);
const SEVERITIES = new Set(["fatal", "error", "warning", "info", "debug"]);
const ENVIRONMENT_KEYS = ["project_id", "name"];
const INDEX_KEYS = ["environment", "items", "next_page"];
const ITEM_RESPONSE_KEYS = ["environment", "item"];
const SUMMARY_KEYS = [
  "id",
  "kind",
  "severity",
  "title",
  "occurrences",
  "first_seen_at",
  "last_seen_at",
  "last_release",
  "status",
  "resolution_reason",
  "resolution_cause",
  "issue_url",
];

const DEFERRAL_KEYS = ["id", "deferred_until"];
const OWNER_QUESTION_KEYS = ["id", "owner_asked_at"];
const EVIDENCE_KEYS = [
  "occurred_at",
  "release",
  "exceptions",
  "request",
  "untrusted",
  "note",
];
const EXCEPTION_KEYS = ["type", "message", "frames"];
const FRAME_KEYS = ["file", "line", "function"];
const REQUEST_KEYS = ["method", "host", "path"];
const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/;

export class MaintainRejectedError extends Error {
  /**
   * @param {number} status
   * @param {Record<string, unknown>} response
   */
  constructor(status, response) {
    super("First Draft rejected the maintenance request.");
    this.status = status;
    this.response = response;
  }
}

export class MaintainUnavailableError extends Error {
  /**
   * @param {number | undefined} status
   * @param {Record<string, unknown> | null} [response]
   */
  constructor(status, response = null) {
    super("The maintenance request could not be completed.");
    this.status = status;
    this.response = response;
  }
}

export class MaintainResponseInvalidError extends Error {
  /** @param {number} status */
  constructor(status) {
    super("The maintenance response is invalid.");
    this.status = status;
  }
}

/** @param {unknown} value @returns {value is string} */
export function isEnvironmentName(value) {
  return typeof value === "string" && ENVIRONMENT_NAME_PATTERN.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isItemId(value) {
  return typeof value === "string" && ITEM_ID_PATTERN.test(value);
}

/** @param {unknown} value @returns {value is string} */
export function isResolutionReason(value) {
  return (
    typeof value === "string" &&
    /** @type {readonly string[]} */ (RESOLUTION_REASONS).includes(value)
  );
}

/** @param {unknown} value @returns {value is string} */
export function isResolutionCause(value) {
  return (
    typeof value === "string" &&
    /** @type {readonly string[]} */ (RESOLUTION_CAUSES).includes(value)
  );
}

/** @typedef {{project_id:string, project_name:string|null, name:string, repository:string|null}} Target */

export class MaintenanceTargetRequired extends Error {
  /** @param {Target[]} targets */
  constructor(targets) {
    super(
      targets.length > 1
        ? "Several Projects match this repository. Choose a URL with --project."
        : "No matching Project was found. Run 'firstdraft maintain --targets' and pass an Environment URL with --project.",
    );
    this.targets = targets;
  }
}

/** @param {string} cwd */
function githubOrigin(cwd) {
  if (!existsSync(path.join(cwd, ".git"))) return null;
  const remote = spawnSync(
    "git",
    ["config", "--local", "--get", "remote.origin.url"],
    { cwd, encoding: "utf8", timeout: 5000 },
  );
  if (remote.status !== 0) return null;
  const match =
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+\/[a-z0-9_.-]+?)\/?$/i.exec(
      remote.stdout.trim(),
    );
  return match?.[1]?.replace(/\.git$/i, "").toLowerCase() ?? null;
}

/** @param {unknown} target @returns {target is Target} */
function validTarget(target) {
  return (
    hasExactKeys(target, [
      "project_id",
      "project_name",
      "name",
      "repository",
    ]) &&
    isUuidV7(target.project_id) &&
    isNullableString(target.project_name) &&
    isEnvironmentName(target.name) &&
    isNullableString(target.repository)
  );
}

/** @param {{apiUrl:string,fetchFunction:typeof globalThis.fetch,createRequestSignal?:(timeoutMs:number)=>AbortSignal}} options */
export async function maintenanceTargets({
  apiUrl,
  fetchFunction,
  createRequestSignal = (ms) => AbortSignal.timeout(ms),
}) {
  /** @type {Target[]} */
  const targets = [];
  let page = 1;
  while (true) {
    const endpoint = serviceEndpoint(
      SERVICE_ROUTES.listMaintenanceTargets,
      apiUrl,
      {},
    );
    endpoint.url.searchParams.set("page", String(page));
    const { status, body } = await request(fetchFunction, endpoint, {
      createRequestSignal,
    });
    if (
      !hasExactKeys(body, ["targets", "next_page"]) ||
      !Array.isArray(body.targets) ||
      !body.targets.every(validTarget) ||
      !(body.next_page === null || body.next_page === page + 1)
    )
      throw new MaintainResponseInvalidError(status);
    targets.push(...body.targets);
    if (body.next_page === null)
      return targets.map((target) => ({
        ...target,
        url:
          apiUrl +
          "/projects/" +
          target.project_id +
          "/environments/" +
          target.name,
      }));
    page++;
  }
}

/**
 * @param {{cwd:string,fileSystem?:import("../plan-state.js").PlanStateFileSystem,selectOrigin:()=>string,project?:string,environment?:string,fetchFunction:typeof globalThis.fetch,createRequestSignal?:(timeoutMs:number)=>AbortSignal}} options
 * @returns {Promise<MaintainContext & {environment:string}>}
 */
export async function readMaintainContext({
  cwd,
  fileSystem,
  selectOrigin,
  project,
  environment,
  fetchFunction,
  createRequestSignal,
}) {
  let local;
  /** @type {string|null} */
  let file = ".firstdraft";
  try {
    file = maintenanceProjectFile(cwd, fileSystem);
    if (file)
      local = readPinnedOrApplicationProject({ cwd, fileSystem, selectOrigin });
  } catch (error) {
    if (!(error instanceof PlanStateLocalError)) throw error;
    throw new PlanStateLocalError(
      "Could not read " +
        file +
        ". Preserve the file and restore a valid copy before retrying. No request was made.",
    );
  }
  const apiUrl = local?.apiUrl ?? selectOrigin();
  if (project !== undefined) {
    const url = URL.canParse(project) ? new URL(project) : null;
    const match = url?.pathname.match(
      /^\/projects\/([^/]+)(?:\/environments\/([^/]+))?\/?$/,
    );
    if (
      !url ||
      url.username ||
      url.password ||
      url.origin !== apiUrl ||
      !match ||
      !isUuidV7(match[1]) ||
      (local && local.projectId !== match[1]) ||
      (match[2] !== undefined &&
        (!isEnvironmentName(match[2]) ||
          (environment !== undefined && environment !== match[2])))
    ) {
      throw new PlanStateConfigurationError(
        "Use a Project or Environment URL matching this origin, local Project and --environment. No request was made.",
      );
    }
    return {
      apiUrl,
      projectId: match[1],
      environment: match[2] ?? environment ?? DEFAULT_ENVIRONMENT,
      fromApplication: false,
    };
  }
  const name = environment ?? DEFAULT_ENVIRONMENT;
  if (local) return { ...local, environment: name };
  const repository = githubOrigin(cwd);
  if (!repository) throw new MaintenanceTargetRequired([]);
  const targets = await maintenanceTargets({
    apiUrl,
    fetchFunction,
    createRequestSignal,
  });
  const matches = targets.filter(
    (t) => t.repository?.toLowerCase() === repository && t.name === name,
  );
  if (matches.length !== 1 || !matches[0])
    throw new MaintenanceTargetRequired(matches);
  return {
    apiUrl,
    projectId: matches[0].project_id,
    environment: name,
    fromApplication: false,
  };
}

/**
 * @typedef {object} MaintainContext
 * @property {string} apiUrl
 * @property {string} projectId
 * @property {boolean} fromApplication true when the Project came from the
 *   application's files, so the origin is not pinned
 */

/**
 * @typedef {object} MaintainRequestOptions
 * @property {MaintainContext} context
 * @property {string} environment
 * @property {typeof globalThis.fetch} [fetchFunction]
 * @property {(timeoutMs: number) => AbortSignal} [createRequestSignal]
 */

/**
 * Read one page of an Environment's open items, most severe first.
 *
 * @param {MaintainRequestOptions & {page: number}} options
 */
export async function listMaintenanceItems({
  context,
  environment,
  page,
  fetchFunction = globalThis.fetch,
  createRequestSignal = (timeoutMs) => AbortSignal.timeout(timeoutMs),
}) {
  const { apiUrl, projectId } = context;
  const endpoint = serviceEndpoint(
    SERVICE_ROUTES.listMaintenanceItems,
    apiUrl,
    {
      project_id: projectId,
      environment_name: environment,
    },
  );
  endpoint.url.searchParams.set("page", String(page));
  const { status, body } = await request(fetchFunction, endpoint, {
    createRequestSignal,
  });

  if (
    !hasExactKeys(body, INDEX_KEYS) ||
    !isEnvironment(body.environment, projectId, environment) ||
    !Array.isArray(body.items) ||
    !body.items.every((item) => isSummary(item) && item.status === "open") ||
    !(
      body.next_page === null ||
      (Number.isSafeInteger(body.next_page) && Number(body.next_page) > page)
    )
  ) {
    throw new MaintainResponseInvalidError(status);
  }

  return {
    environment: copyEnvironment(body.environment),
    items: body.items.map(copySummary),
    next_page: body.next_page,
  };
}

/** @param {MaintainRequestOptions} options */
export async function summarizeMaintenanceItems(options) {
  const seen = new Set();
  /** @type {Map<string,{severity:string,items:Record<string,unknown>[]}>} */
  const groups = new Map();
  const severityOrder = [...SEVERITIES];
  let page = 1;
  while (true) {
    const result = await listMaintenanceItems({ ...options, page });
    for (const item of result.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const observation = item.observation;
      const dependency = isRecord(observation) ? observation.dependency : null;
      const severity = String(item.severity);
      if (!isRecord(dependency)) {
        groups.set(String(item.id), { severity, items: [item] });
        continue;
      }
      const {
        ecosystem,
        package: packageName,
        manifest,
        advisory,
      } = dependency;
      const key = JSON.stringify([ecosystem, packageName, manifest]);
      const group = groups.get(key) ?? {
        ecosystem,
        package: packageName,
        manifest,
        severity,
        items: /** @type {Record<string,unknown>[]} */ ([]),
      };
      if (
        severityOrder.indexOf(severity) < severityOrder.indexOf(group.severity)
      )
        group.severity = severity;
      group.items.push({
        id: item.id,
        advisory,
        severity,
        url: isRecord(observation) ? observation.url : null,
      });
      groups.set(key, group);
    }
    if (result.next_page === null)
      return {
        environment: result.environment,
        total: seen.size,
        groups: [...groups.values()]
          .map((group) => ({ ...group, count: group.items.length }))
          .sort(
            (a, b) =>
              severityOrder.indexOf(a.severity) -
              severityOrder.indexOf(b.severity),
          ),
      };
    page = Number(result.next_page);
  }
}

/**
 * Read one item with its latest evidence and what done means.
 *
 * @param {MaintainRequestOptions & {itemId: string}} options
 */
export async function showMaintenanceItem({
  context,
  environment,
  itemId,
  fetchFunction = globalThis.fetch,
  createRequestSignal = (timeoutMs) => AbortSignal.timeout(timeoutMs),
}) {
  const { apiUrl, projectId } = context;
  const endpoint = serviceEndpoint(SERVICE_ROUTES.readMaintenanceItem, apiUrl, {
    project_id: projectId,
    environment_name: environment,
    item_id: itemId,
  });
  const { status, body } = await request(fetchFunction, endpoint, {
    createRequestSignal,
  });
  const item = isRecord(body) ? body.item : null;

  if (
    !hasExactKeys(body, ITEM_RESPONSE_KEYS) ||
    !isEnvironment(body.environment, projectId, environment) ||
    !isRecord(item) ||
    !hasExactKeys(item, [...summaryKeys(item), "evidence", "done_when"]) ||
    !isSummary(pick(item, summaryKeys(item))) ||
    item.id !== itemId ||
    !(item.evidence === null || isEvidence(item.evidence)) ||
    typeof item.done_when !== "string"
  ) {
    throw new MaintainResponseInvalidError(status);
  }

  return {
    environment: copyEnvironment(body.environment),
    item: {
      ...copySummary(item),
      evidence: item.evidence === null ? null : copyEvidence(item.evidence),
      done_when: item.done_when,
    },
  };
}

/**
 * Resolve one open item. The Service refuses to resolve an item that is still
 * resolved, but a recurrence reopens it, so an unconfirmed outcome must be
 * checked with `maintain show` before resolving again.
 *
 * @param {MaintainRequestOptions & {itemId: string, reason: string, cause: string, detail?: string}} options
 */
export async function resolveMaintenanceItem({
  context,
  environment,
  itemId,
  reason,
  cause,
  detail,
  fetchFunction = globalThis.fetch,
  createRequestSignal = (timeoutMs) => AbortSignal.timeout(timeoutMs),
}) {
  const { apiUrl, projectId } = context;
  const endpoint = serviceEndpoint(
    SERVICE_ROUTES.resolveMaintenanceItem,
    apiUrl,
    {
      project_id: projectId,
      environment_name: environment,
      item_id: itemId,
    },
  );
  const { status, body } = await request(fetchFunction, endpoint, {
    createRequestSignal,
    json: { reason, cause, ...(detail === undefined ? {} : { detail }) },
  });
  const item = isRecord(body) ? body.item : null;

  if (
    !hasExactKeys(body, ITEM_RESPONSE_KEYS) ||
    !isEnvironment(body.environment, projectId, environment) ||
    !isSummary(item) ||
    item.id !== itemId ||
    item.status !== "resolved" ||
    item.resolution_reason !== reason ||
    item.resolution_cause !== cause
  ) {
    throw new MaintainResponseInvalidError(status);
  }

  return {
    environment: copyEnvironment(body.environment),
    item: copySummary(item),
  };
}

/**
 * Set one open item aside until a time, which First Draft accepts only within
 * the next 90 days. Until then the index leaves the item out and escalation
 * passes it over.
 *
 * @param {MaintainRequestOptions & {itemId: string, until: string}} options
 */
export async function deferMaintenanceItem({
  context,
  environment,
  itemId,
  until,
  fetchFunction = globalThis.fetch,
  createRequestSignal = (timeoutMs) => AbortSignal.timeout(timeoutMs),
}) {
  const { apiUrl, projectId } = context;
  const endpoint = serviceEndpoint(
    SERVICE_ROUTES.deferMaintenanceItem,
    apiUrl,
    {
      project_id: projectId,
      environment_name: environment,
      item_id: itemId,
    },
  );
  const { status, body } = await request(fetchFunction, endpoint, {
    createRequestSignal,
    json: { until },
  });
  const item = isRecord(body) ? body.item : null;

  // First Draft writes the time back without fractional seconds.
  if (
    !hasExactKeys(body, ITEM_RESPONSE_KEYS) ||
    !isEnvironment(body.environment, projectId, environment) ||
    !hasExactKeys(item, DEFERRAL_KEYS) ||
    item.id !== itemId ||
    !isTimestamp(item.deferred_until) ||
    wholeSeconds(item.deferred_until) !== wholeSeconds(until)
  ) {
    throw new MaintainResponseInvalidError(status);
  }

  return {
    environment: copyEnvironment(body.environment),
    item: pick(item, DEFERRAL_KEYS),
  };
}

/**
 * Record a question for the owner on one open item; a later question replaces
 * it. Whether the index shows the item does not change.
 *
 * @param {MaintainRequestOptions & {itemId: string, question: string}} options
 */
export async function askMaintenanceOwner({
  context,
  environment,
  itemId,
  question,
  fetchFunction = globalThis.fetch,
  createRequestSignal = (timeoutMs) => AbortSignal.timeout(timeoutMs),
}) {
  const { apiUrl, projectId } = context;
  const endpoint = serviceEndpoint(SERVICE_ROUTES.askMaintenanceOwner, apiUrl, {
    project_id: projectId,
    environment_name: environment,
    item_id: itemId,
  });
  const { status, body } = await request(fetchFunction, endpoint, {
    createRequestSignal,
    json: { question },
  });
  const item = isRecord(body) ? body.item : null;

  if (
    !hasExactKeys(body, ITEM_RESPONSE_KEYS) ||
    !isEnvironment(body.environment, projectId, environment) ||
    !hasExactKeys(item, OWNER_QUESTION_KEYS) ||
    item.id !== itemId ||
    !isTimestamp(item.owner_asked_at)
  ) {
    throw new MaintainResponseInvalidError(status);
  }

  return {
    environment: copyEnvironment(body.environment),
    item: pick(item, OWNER_QUESTION_KEYS),
  };
}

/**
 * @param {typeof globalThis.fetch} fetchFunction
 * @param {import("../api-response.js").ServiceEndpoint} endpoint
 * @param {{createRequestSignal: (timeoutMs: number) => AbortSignal, json?: Record<string, string>}} options
 */
async function request(fetchFunction, endpoint, { createRequestSignal, json }) {
  let response;
  let body;
  try {
    response = await sendRequest(fetchFunction, endpoint, {
      headers: {
        Accept: "application/json, application/problem+json",
        "FirstDraft-Maintenance": "observations",
        ...(json === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      redirect: "error",
      signal: createRequestSignal(REQUEST_TIMEOUT_MS),
    });
    body = await readResponseBody(response);
  } catch (error) {
    if (error instanceof FirstDraftNetworkError) {
      throw new MaintainUnavailableError(error.status);
    }
    // Only an oversized success breaks the contract; an oversized error body
    // is as unconfirmed as any other failed response.
    if (error instanceof FirstDraftProtocolError) {
      throw error.status >= 200 && error.status < 300
        ? new MaintainResponseInvalidError(error.status)
        : new MaintainUnavailableError(error.status);
    }

    throw error;
  }

  if (response.status !== 200) {
    if (response.ok) throw new MaintainResponseInvalidError(response.status);

    const problem = safeProblem(response, body);
    if (problem !== null && response.status !== 408 && response.status < 500) {
      throw new MaintainRejectedError(response.status, problem);
    }
    throw new MaintainUnavailableError(response.status, problem);
  }

  if (responseMediaType(response) !== "application/json") {
    throw new MaintainResponseInvalidError(response.status);
  }

  return { status: response.status, body };
}

/**
 * @param {unknown} value
 * @param {string} projectId
 * @param {string} name
 * @returns {value is Record<string, unknown>}
 */
function isEnvironment(value, projectId, name) {
  return (
    hasExactKeys(value, ENVIRONMENT_KEYS) &&
    value.project_id === projectId &&
    value.name === name
  );
}

/** @param {unknown} value */
function validSourceUrl(value) {
  return (
    value === null ||
    (typeof value === "string" &&
      /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/[^\s]+$/.test(
        value,
      ))
  );
}

/** @param {unknown} value */
function validObservation(value) {
  if (
    !hasExactKeys(value, [
      "source",
      "signal",
      "url",
      "state",
      "checked_at",
      "recovered_at",
      "recovery_url",
      "failure_times",
      "dependency",
    ])
  )
    return false;
  const dep = value.dependency;
  return (
    typeof value.source === "string" &&
    typeof value.signal === "string" &&
    typeof value.state === "string" &&
    ["unknown", "active", "passing", "merged", "closed"].includes(
      value.state,
    ) &&
    validSourceUrl(value.url) &&
    validSourceUrl(value.recovery_url) &&
    (value.checked_at === null || isTimestamp(value.checked_at)) &&
    (value.recovered_at === null || isTimestamp(value.recovered_at)) &&
    Array.isArray(value.failure_times) &&
    value.failure_times.every(isTimestamp) &&
    (dep === null ||
      (value.source === "github" &&
        value.signal === "dependabot_alert" &&
        hasExactKeys(dep, ["ecosystem", "package", "manifest", "advisory"]) &&
        typeof dep.package === "string" &&
        typeof dep.ecosystem === "string" &&
        typeof dep.advisory === "string" &&
        isNullableString(dep.manifest)))
  );
}

/** @param {Record<string,unknown>} item */
function summaryKeys(item) {
  return Object.hasOwn(item, "observation")
    ? [...SUMMARY_KEYS, "observation"]
    : SUMMARY_KEYS;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isSummary(value) {
  if (!isRecord(value) || !hasExactKeys(value, summaryKeys(value)))
    return false;
  if (
    Object.hasOwn(value, "observation") &&
    !validObservation(value.observation)
  )
    return false;

  return (
    isItemId(value.id) &&
    typeof value.kind === "string" &&
    KINDS.has(value.kind) &&
    typeof value.severity === "string" &&
    SEVERITIES.has(value.severity) &&
    typeof value.title === "string" &&
    Number.isSafeInteger(value.occurrences) &&
    Number(value.occurrences) >= 0 &&
    isTimestamp(value.first_seen_at) &&
    isTimestamp(value.last_seen_at) &&
    isNullableString(value.last_release) &&
    (value.issue_url === null ||
      (typeof value.issue_url === "string" &&
        GITHUB_ISSUE_URL_PATTERN.test(value.issue_url))) &&
    ((value.status === "open" &&
      value.resolution_reason === null &&
      value.resolution_cause === null) ||
      (value.status === "resolved" &&
        isResolutionReason(value.resolution_reason) &&
        isResolutionCause(value.resolution_cause)))
  );
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isEvidence(value) {
  return (
    hasExactKeys(value, EVIDENCE_KEYS) &&
    (value.occurred_at === null || isTimestamp(value.occurred_at)) &&
    isNullableString(value.release) &&
    Array.isArray(value.exceptions) &&
    value.exceptions.every(isException) &&
    (value.request === null || isRequest(value.request)) &&
    Array.isArray(value.untrusted) &&
    value.untrusted.every((field) => typeof field === "string") &&
    typeof value.note === "string"
  );
}

/** @param {unknown} value */
function isException(value) {
  return (
    hasExactKeys(value, EXCEPTION_KEYS) &&
    isNullableString(value.type) &&
    typeof value.message === "string" &&
    Array.isArray(value.frames) &&
    value.frames.every(isFrame)
  );
}

/** @param {unknown} value */
function isFrame(value) {
  return (
    hasExactKeys(value, FRAME_KEYS) &&
    isNullableString(value.file) &&
    (value.line === null || Number.isSafeInteger(value.line)) &&
    isNullableString(value.function)
  );
}

/** @param {unknown} value */
function isRequest(value) {
  return (
    hasExactKeys(value, REQUEST_KEYS) &&
    isNullableString(value.method) &&
    isNullableString(value.host) &&
    isNullableString(value.path)
  );
}

/** @param {Record<string, unknown>} environment */
function copyEnvironment(environment) {
  return { project_id: environment.project_id, name: environment.name };
}

/** @param {Record<string, unknown>} item */
function copySummary(item) {
  return pick(item, summaryKeys(item));
}

/** @param {Record<string, unknown>} evidence */
function copyEvidence(evidence) {
  const exceptions = /** @type {Record<string, unknown>[]} */ (
    evidence.exceptions
  );
  const request = /** @type {Record<string, unknown> | null} */ (
    evidence.request
  );
  return {
    occurred_at: evidence.occurred_at,
    release: evidence.release,
    exceptions: exceptions.map((exception) => ({
      type: exception.type,
      message: exception.message,
      frames: /** @type {Record<string, unknown>[]} */ (exception.frames).map(
        (frame) => pick(frame, FRAME_KEYS),
      ),
    })),
    request: request === null ? null : pick(request, REQUEST_KEYS),
    untrusted: [.../** @type {string[]} */ (evidence.untrusted)],
    note: evidence.note,
  };
}

/** @param {Response} response @param {unknown} body */
function safeProblem(response, body) {
  if (!isRecord(body) || !isProblemBody(response, body)) return null;

  return {
    ...(body.type === "about:blank" ? { type: body.type } : {}),
    title: body.title,
    status: body.status,
    code: body.code,
    detail: body.detail,
  };
}

/**
 * An ISO 8601 date and time with its offset, the form of every time in a
 * maintenance response and of a deferral's `--until`.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export function isTimestamp(value) {
  if (typeof value !== "string") return false;

  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) return false;

  const [year, month, day, hour, minute, second] = match
    .slice(1, 7)
    .map(Number);
  const offsetHour = match[7] === undefined ? 0 : Number(match[7]);
  const offsetMinute = match[8] === undefined ? 0 : Number(match[8]);
  return (
    year !== undefined &&
    month !== undefined &&
    day !== undefined &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    Number(hour) <= 23 &&
    Number(minute) <= 59 &&
    Number(second) <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59
  );
}

/** @param {string} timestamp a value isTimestamp accepts */
function wholeSeconds(timestamp) {
  return Math.floor(Date.parse(timestamp) / 1000);
}

/** @param {number} year @param {number} month */
function daysInMonth(year, month) {
  if (month === 2) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }

  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** @param {unknown} value */
function isNullableString(value) {
  return value === null || typeof value === "string";
}

/** @param {Record<string, unknown>} value @param {string[]} keys */
function pick(value, keys) {
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

/**
 * @param {unknown} value
 * @param {string[]} keys
 * @returns {value is Record<string, unknown>}
 */
function hasExactKeys(value, keys) {
  return (
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
