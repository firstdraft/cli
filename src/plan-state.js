import { createHash, randomUUID } from "node:crypto";
import {
  unlinkSync,
  mkdirSync,
  rmdirSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { isFileSystemError } from "./file-system.js";
import { ROOT_TRANSACTION_NAME, HOSTED_WRITER_NAME } from "./root-output.js";

const STATE_FORMAT = "firstdraft.cli-state/1";
export const MAX_STATE_BYTES = 4096;
const MAX_ETAG_BYTES = 1024;
const PROJECT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STRONG_ETAG_PATTERN = /^"(?:[\x21\x23-\x7e\x80-\xff])*"$/;

/**
 * @typedef {object} PlanStateFileSystem
 * @property {typeof lstatSync} lstatSync
 * @property {typeof readFileSync} readFileSync
 */

/** @type {PlanStateFileSystem} */
const DEFAULT_FILE_SYSTEM = { lstatSync, readFileSync };

export class PlanStateConfigurationError extends Error {}
export class PlanStateLocalError extends Error {}
export class PlanStateBusyError extends PlanStateLocalError {}
export class PlanStateNotPushedError extends Error {}

/**
 * @param {object} options
 * @param {string} options.cwd
 * @param {PlanStateFileSystem} [options.fileSystem]
 */
export function readPlanState({ cwd, fileSystem = DEFAULT_FILE_SYSTEM }) {
  const directory = path.join(cwd, ".firstdraft");
  assertLocalDirectory(directory, fileSystem);
  const source = readLocalFile(
    path.join(directory, "state.json"),
    MAX_STATE_BYTES,
    fileSystem,
  );

  return parsePlanState(source);
}

/**
 * The Project and API origin that a successful revision publish pinned, read from
 * the Project's directory or, in an application that adopted the current
 * directory, from the planning state archived at .firstdraft/design.
 *
 * @param {object} options
 * @param {string} options.cwd
 * @param {PlanStateFileSystem} [options.fileSystem]
 * @param {boolean} [options.allowReserved] Also allow an origin pinned by project start, before the first local publication receipt.
 */
export function readPinnedProject({ cwd, fileSystem, allowReserved = false }) {
  const projectDirectory = pinnedProjectDirectory(cwd, fileSystem);
  const state = readPlanState({ cwd: projectDirectory, fileSystem });
  if (
    state.api_url === undefined ||
    (state.foundation_plan_etag === undefined &&
      !(allowReserved && state.reserved))
  ) {
    throw new PlanStateNotPushedError(
      "The local Foundation Plan has not been published.",
    );
  }

  return {
    apiUrl: state.api_url,
    projectId: state.project_id,
    stateDirectory: path.join(projectDirectory, ".firstdraft"),
  };
}

// Every Compilation writes its GapSet into the application as
// .firstdraft/gaps.json, and the GapSet's project.id is the Project's ID,
// which no recompile changes. The service caps a GapSet at 32 MiB.
const APPLICATION_GAP_SET = path.join(".firstdraft", "gaps.json");
const MAX_GAP_SET_BYTES = 32 * 1024 * 1024;
const GAP_SET_FORMAT_PREFIX = "firstdraft.foundation-gaps/";

/** @param {string} cwd @param {string} projectId */
export function originalGapSetDigest(cwd, projectId) {
  assertLocalDirectory(path.join(cwd, ".firstdraft"), DEFAULT_FILE_SYSTEM);
  const source = readLocalFile(
    path.join(cwd, APPLICATION_GAP_SET),
    MAX_GAP_SET_BYTES,
  );
  if (decodeGapSetProjectId(source) !== projectId) {
    throw new PlanStateLocalError(
      "The application does not belong to the pinned Project.",
    );
  }
  return createHash("sha256").update(source).digest("hex");
}

/**
 * The Project as readPinnedProject reads it, or, where there is no Project
 * state but the application's own .firstdraft/gaps.json names a Project, as
 * in a fresh clone of the application, that Project at `selectOrigin()`. The
 * application's files hold no origin and no Compilation record, so such a
 * Project has neither a pinned origin nor a state directory.
 *
 * @param {object} options
 * @param {string} options.cwd
 * @param {PlanStateFileSystem} [options.fileSystem]
 * @param {() => string} options.selectOrigin the origin `login` would use
 * @returns {{apiUrl: string, projectId: string, stateDirectory: string | null, fromApplication: boolean}}
 */
export function readPinnedOrApplicationProject({
  cwd,
  fileSystem = DEFAULT_FILE_SYSTEM,
  selectOrigin,
}) {
  const stateFile = path.join(
    pinnedProjectDirectory(cwd, fileSystem),
    ".firstdraft",
    "state.json",
  );
  const gapSetFile = path.join(cwd, APPLICATION_GAP_SET);
  if (isAbsent(stateFile, fileSystem) && !isAbsent(gapSetFile, fileSystem)) {
    assertLocalDirectory(path.join(cwd, ".firstdraft"), fileSystem);
    return {
      apiUrl: selectOrigin(),
      projectId: readGapSetProjectId(gapSetFile, fileSystem),
      stateDirectory: null,
      fromApplication: true,
    };
  }

  return { ...readPinnedProject({ cwd, fileSystem }), fromApplication: false };
}

/**
 * @param {string} filePath
 * @param {PlanStateFileSystem} fileSystem
 */
function readGapSetProjectId(filePath, fileSystem) {
  const source = readLocalFile(filePath, MAX_GAP_SET_BYTES, fileSystem);
  return decodeGapSetProjectId(source);
}

/** @param {Buffer} source */
function decodeGapSetProjectId(source) {
  /** @type {unknown} */
  let document;
  try {
    document = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(source),
    );
  } catch {
    throw new PlanStateLocalError(
      "The application's GapSet is not UTF-8 JSON.",
    );
  }
  const projectId =
    isRecord(document) &&
    typeof document.format === "string" &&
    document.format.startsWith(GAP_SET_FORMAT_PREFIX) &&
    isRecord(document.project)
      ? document.project.id
      : undefined;
  if (typeof projectId !== "string" || !PROJECT_ID_PATTERN.test(projectId)) {
    throw new PlanStateLocalError(
      "The application's GapSet names no First Draft Project.",
    );
  }

  return projectId;
}

/**
 * The directory whose .firstdraft holds the Project's state: `cwd`, or the
 * archive at .firstdraft/design when `cwd` is an adopted application root.
 *
 * @param {string} cwd
 * @param {PlanStateFileSystem} [fileSystem]
 */
function pinnedProjectDirectory(cwd, fileSystem) {
  // Only an adopted root, whose real .firstdraft holds no state.json, falls
  // back; any other local problem is reported for this directory.
  const adoptedRoot =
    isDirectory(path.join(cwd, ".firstdraft"), fileSystem) &&
    isAbsent(path.join(cwd, ".firstdraft", "state.json"), fileSystem) &&
    isDirectory(path.join(cwd, ".firstdraft", "design"), fileSystem);
  return adoptedRoot ? path.join(cwd, ".firstdraft", "design") : cwd;
}

/** @param {string} cwd @param {PlanStateFileSystem} [fileSystem] */
export function maintenanceProjectFile(cwd, fileSystem = DEFAULT_FILE_SYSTEM) {
  const directory = path.join(cwd, ".firstdraft");
  if (isAbsent(directory, fileSystem)) return null;
  assertLocalDirectory(directory, fileSystem);
  const base = pinnedProjectDirectory(cwd, fileSystem);
  const state = path.join(base, ".firstdraft", "state.json");
  if (!isAbsent(state, fileSystem)) return path.relative(cwd, state);
  if (!isAbsent(path.join(cwd, APPLICATION_GAP_SET), fileSystem))
    return APPLICATION_GAP_SET;
  if (base !== cwd || !isAbsent(path.join(directory, "design"), fileSystem)) {
    throw new PlanStateLocalError(
      "Check the archived .firstdraft/design directory.",
    );
  }
  return null;
}

// The Compilation whose code the CLI last recorded writing for the Project,
// kept in its own file beside state.json so the state format stays as it
// is. It moves with the planning state into an adopted root's archive.
const COMPILATION_RECORD_NAME = "compilation.json";
const COMPILATION_RECORD_FORMAT = "firstdraft.cli-compilation/1";

export class CompilationRecordWriteError extends Error {}
export class CompilationNotRecordedError extends Error {}

/**
 * Records `compilationId` as the Compilation whose code the CLI just wrote,
 * beside the state of the Project found from `cwd` as readPinnedProject
 * finds it, replacing any earlier record.
 *
 * @param {object} options
 * @param {string} options.cwd
 * @param {string} options.compilationId
 * @param {() => string} [options.createTemporaryId]
 * @returns {string} the record's path
 */
export function recordCompilation({
  cwd,
  compilationId,
  createTemporaryId = randomUUID,
}) {
  const recordPath = path.join(
    pinnedProjectDirectory(cwd),
    ".firstdraft",
    COMPILATION_RECORD_NAME,
  );
  const temporaryPath = `${recordPath}.${createTemporaryId()}.tmp`;
  const source = `${JSON.stringify(
    { format: COMPILATION_RECORD_FORMAT, compilation_id: compilationId },
    null,
    2,
  )}\n`;
  try {
    writeFileSync(temporaryPath, source, {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(temporaryPath, recordPath);
  } catch (error) {
    if (!isFileSystemError(error)) throw error;

    throw new CompilationRecordWriteError(
      "The Compilation record could not be written.",
      { cause: error },
    );
  }
  return recordPath;
}

/**
 * The Compilation that recordCompilation recorded in `stateDirectory`.
 *
 * @param {object} options
 * @param {string} options.stateDirectory from readPinnedProject
 * @param {PlanStateFileSystem} [options.fileSystem]
 * @returns {string}
 */
export function readRecordedCompilation({
  stateDirectory,
  fileSystem = DEFAULT_FILE_SYSTEM,
}) {
  const recordPath = path.join(stateDirectory, COMPILATION_RECORD_NAME);
  if (isAbsent(recordPath, fileSystem)) {
    throw new CompilationNotRecordedError(
      "No Compilation is recorded for this Project.",
    );
  }

  const source = readLocalFile(recordPath, MAX_STATE_BYTES, fileSystem);
  let record;
  try {
    record = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(source),
    );
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) {
      throw error;
    }

    throw new PlanStateLocalError("The Compilation record is invalid.", {
      cause: error,
    });
  }
  if (
    !isRecord(record) ||
    !arraysEqual(Object.keys(record).sort(), ["compilation_id", "format"]) ||
    record.format !== COMPILATION_RECORD_FORMAT ||
    !isUuidV7(record.compilation_id)
  ) {
    throw new PlanStateLocalError("The Compilation record is invalid.");
  }
  return record.compilation_id;
}

/** @param {string} value */
export function normalizeApiUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;

    throw new PlanStateConfigurationError("The API URL is invalid.", {
      cause: error,
    });
  }

  const loopbackHttp =
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" ||
      url.hostname === "localhost" ||
      url.hostname === "[::1]");
  if (
    (url.protocol !== "https:" && !loopbackHttp) ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new PlanStateConfigurationError("The API URL is invalid.");
  }

  return url.origin;
}

/**
 * @param {string} directory
 * @param {PlanStateFileSystem} [fileSystem]
 */
function isDirectory(directory, fileSystem = DEFAULT_FILE_SYSTEM) {
  try {
    return fileSystem.lstatSync(directory).isDirectory();
  } catch (error) {
    if (!isFileSystemError(error)) throw error;

    return false;
  }
}

/**
 * @param {string} filePath
 * @param {PlanStateFileSystem} [fileSystem]
 */
function isAbsent(filePath, fileSystem = DEFAULT_FILE_SYSTEM) {
  try {
    fileSystem.lstatSync(filePath);
    return false;
  } catch (error) {
    if (!isFileSystemError(error)) throw error;

    return error.code === "ENOENT";
  }
}

/** @param {unknown} value @returns {value is string} */
export function isUuidV7(value) {
  return typeof value === "string" && PROJECT_ID_PATTERN.test(value);
}

/**
 * @param {string} filePath
 * @param {number} maximumBytes
 * @param {PlanStateFileSystem} fileSystem
 */
export function readLocalFile(
  filePath,
  maximumBytes,
  fileSystem = DEFAULT_FILE_SYSTEM,
) {
  try {
    const stat = fileSystem.lstatSync(filePath);
    if (!stat.isFile() || stat.size > maximumBytes) {
      throw new PlanStateLocalError("A local First Draft file is invalid.");
    }

    const source = fileSystem.readFileSync(filePath);
    if (!Buffer.isBuffer(source) || source.byteLength > maximumBytes) {
      throw new PlanStateLocalError("A local First Draft file is invalid.");
    }

    return source;
  } catch (error) {
    if (error instanceof PlanStateLocalError) throw error;
    if (!isFileSystemError(error)) throw error;

    throw new PlanStateLocalError(
      "A local First Draft file could not be read.",
      { cause: error },
    );
  }
}

/**
 * @param {string} directory
 * @param {PlanStateFileSystem} fileSystem
 */
function assertLocalDirectory(directory, fileSystem) {
  try {
    if (!fileSystem.lstatSync(directory).isDirectory()) {
      throw new PlanStateLocalError(
        "The local First Draft directory is invalid.",
      );
    }
  } catch (error) {
    if (error instanceof PlanStateLocalError) throw error;
    if (!isFileSystemError(error)) throw error;

    throw new PlanStateLocalError(
      "The local First Draft directory could not be read.",
      { cause: error },
    );
  }
}

/** @param {Buffer} source */
function parsePlanState(source) {
  let state;

  try {
    state = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(source),
    );
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) {
      throw error;
    }

    throw new PlanStateLocalError("Local First Draft state is invalid.", {
      cause: error,
    });
  }

  if (!isRecord(state)) {
    throw new PlanStateLocalError("Local First Draft state is invalid.");
  }

  const keys = Object.keys(state).sort();
  const hasRemoteState =
    state.api_url !== undefined || state.foundation_plan_etag !== undefined;
  const expectedKeys = ["format", "project_id"];
  if (hasRemoteState) expectedKeys.push("api_url");
  if (
    hasRemoteState &&
    (state.reserved !== true || state.foundation_plan_etag !== undefined)
  )
    expectedKeys.push("foundation_plan_etag");
  if (state.reserved === true) expectedKeys.push("reserved");
  expectedKeys.sort();
  let storedApiUrl;

  if (typeof state.api_url === "string") {
    try {
      storedApiUrl = normalizeApiUrl(state.api_url);
    } catch (error) {
      if (!(error instanceof PlanStateConfigurationError)) throw error;

      throw new PlanStateLocalError("Local First Draft state is invalid.", {
        cause: error,
      });
    }
  }

  if (
    (state.reserved === true && !storedApiUrl) ||
    !arraysEqual(keys, expectedKeys) ||
    state.format !== STATE_FORMAT ||
    !isUuidV7(state.project_id) ||
    (hasRemoteState && storedApiUrl !== state.api_url) ||
    (state.foundation_plan_etag !== undefined &&
      !isStrongEtag(state.foundation_plan_etag))
  ) {
    throw new PlanStateLocalError("Local First Draft state is invalid.");
  }

  return {
    ...(state.reserved === true ? { reserved: true } : {}),
    format: state.format,
    project_id: state.project_id,
    ...(storedApiUrl ? { api_url: storedApiUrl } : {}),
    ...(typeof state.foundation_plan_etag === "string"
      ? { foundation_plan_etag: state.foundation_plan_etag }
      : {}),
  };
}

/** @param {unknown} value @returns {value is string} */
export function isStrongEtag(value) {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value) <= MAX_ETAG_BYTES &&
    STRONG_ETAG_PATTERN.test(value)
  );
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {string[]} left @param {string[]} right */
function arraysEqual(left, right) {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/**
 * Serialize hosted writes from source preparation through durable local receipt. A response
 * can arrive after a later writer commits, even when the Plan digest repeats.
 * @template T
 * @param {string} directory @param {() => Promise<T>} update
 */
export async function withPlanStateLock(directory, update) {
  assertLocalDirectory(directory, DEFAULT_FILE_SYSTEM);
  const transaction = path.join(path.dirname(directory), ROOT_TRANSACTION_NAME);
  try {
    mkdirSync(transaction, { mode: 0o700 });
  } catch (error) {
    if (isFileSystemError(error) && error.code === "EEXIST")
      throw new PlanStateBusyError(
        "Another command is updating this Project, or a root output transaction needs recovery. Retry after the active command finishes. See the CLI's Screen review recovery instructions if it stopped.",
      );
    if (isFileSystemError(error))
      throw new PlanStateLocalError(
        "Could not lock the local Project for writing.",
        { cause: error },
      );
    throw error;
  }
  const owner = path.join(transaction, HOSTED_WRITER_NAME);
  try {
    try {
      writeFileSync(owner, String(process.pid) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      rmSync(owner, { force: true });
      throw new PlanStateLocalError(
        "Could not record the hosted writer in the local Project reservation.",
        { cause: error },
      );
    }
    try {
      return await update();
    } finally {
      unlinkSync(owner);
    }
  } finally {
    rmdirSync(transaction);
  }
}

export const DEFAULT_API_URL = "https://firstdraft.com";

/** @param {string | undefined} configured @param {string | undefined} stored */
export function resolveApiUrl(configured, stored) {
  const configuredOrigin =
    configured === undefined ? undefined : normalizeApiUrl(configured);
  if (
    stored !== undefined &&
    configuredOrigin !== undefined &&
    stored !== configuredOrigin
  ) {
    throw new PlanStateConfigurationError(
      "The configured API URL does not match local state.",
    );
  }

  return stored ?? configuredOrigin ?? DEFAULT_API_URL;
}
