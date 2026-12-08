import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  SERVICE_ROUTES,
  isProblemBody,
  problemProjection,
  readResponseBody,
  responseMediaType,
  sendRequest,
  serviceEndpoint,
} from "../api-response.js";
import { isFileSystemError, isPortableComponent } from "../file-system.js";
import { readPlanState } from "../plan-state.js";
import {
  digest,
  isScreenFilePath,
  ScreenError,
  validateBoard,
} from "../screen-sources.js";
import { resolveApiUrl } from "./plan-push.js";

const incompatibleNames =
  "This filesystem cannot store all reviewed filenames exactly. Use a filesystem that supports their spellings, or rename the conflicting files in the original planning folder and publish a new review.";
const MiB = 1024 * 1024;
const privateFile = { flag: "wx", mode: 0o600 };

/** @param {{cwd:string, apiUrl?:string, review:string, output:string, fetchFunction:typeof fetch, throwIfStopped?:()=>void}} options */
export async function fetchScreens({
  cwd,
  apiUrl,
  review,
  output,
  fetchFunction,
  throwIfStopped,
}) {
  const state = readPlanState({ cwd });
  if (!state.api_url)
    throw new ScreenError(
      "Run screens fetch in the original planning folder with its saved Project origin.",
    );
  const origin = resolveApiUrl(apiUrl, state.api_url);
  const { target, parentIdentity } = outputTarget(cwd, output);
  const response = await sendRequest(
    fetchFunction,
    serviceEndpoint(SERVICE_ROUTES.fetchScreenSource, origin, {
      project_id: state.project_id,
      revision_id: review,
    }),
    {
      headers: { Accept: "application/json, application/problem+json" },
      redirect: "error",
      signal: AbortSignal.timeout(120000),
    },
  );
  throwIfStopped?.();
  // The JSON response may escape characters that were literal in the submitted Plan.
  const body = await readResponseBody(
    response,
    response.ok ? 32 * MiB : undefined,
  );
  if (!response.ok) {
    throw new ScreenError(
      "First Draft could not return this review's source. Check the review ID and that the service supports screens fetch (API 0.11.1).",
      response.status,
      isProblemBody(response, body) ? problemProjection(body) : undefined,
    );
  }
  const plan = body?.plan_source;
  if (
    response.status !== 200 ||
    responseMediaType(response) !== "application/json" ||
    body?.project?.id !== state.project_id ||
    body?.review?.id !== review ||
    typeof plan !== "string" ||
    Buffer.byteLength(plan) > MiB ||
    Buffer.from(plan).toString() !== plan ||
    body?.review?.plan_sha256 !== digest(plan) ||
    body.manifest?.plan_sha256 !== body.review.plan_sha256 ||
    body.manifest?.version !== 4
  )
    throw new ScreenError(
      "Unexpected review identity, Plan digest or source format in the response.",
    );
  const { board, files } = reviewedBoard(body.manifest);
  const current = outputTarget(cwd, output);
  if (
    current.target !== target ||
    current.parentIdentity.dev !== parentIdentity.dev ||
    current.parentIdentity.ino !== parentIdentity.ino
  )
    throw new ScreenError(
      "The review output parent changed during the request.",
    );
  writeSnapshot(target, plan, board, files);
  return {
    project: { id: state.project_id },
    review: { id: review, plan_sha256: body.review.plan_sha256 },
    output: {
      path: target,
      source_file_count: files.size,
      board_reconstructed: true,
    },
  };
}

/** @param {Record<string,any>} manifest */
function reviewedBoard(manifest) {
  if (
    !Array.isArray(manifest.files) ||
    manifest.files.length < 1 ||
    manifest.files.length > 512 ||
    !Array.isArray(manifest.screens) ||
    manifest.screens.length < 1 ||
    manifest.screens.length > 32
  )
    throw new ScreenError(
      "The review source manifest has an invalid file or screen count.",
    );

  /** @type {Map<string, Buffer>} */
  const files = new Map();
  const hashes = new Map();
  let remaining = 18 * MiB;
  for (const file of manifest.files) {
    const name = file?.path;
    if (!isScreenFilePath(name) || files.has(name))
      throw new ScreenError(
        "The review contains an invalid or repeated source path.",
      );
    if (
      process.platform === "win32" &&
      !name.split("/").every(isPortableComponent)
    )
      throw new ScreenError(incompatibleNames);
    if (
      typeof file.bytes_base64 !== "string" ||
      file.bytes_base64.length > 4 * Math.ceil(remaining / 3)
    )
      throw new ScreenError(
        "The review contains invalid or oversized source bytes.",
      );
    const bytes = Buffer.from(file.bytes_base64, "base64");
    remaining -= bytes.length;
    const sha = digest(bytes);
    if (
      remaining < 0 ||
      bytes.toString("base64") !== file.bytes_base64 ||
      sha !== file.sha256
    )
      throw new ScreenError(
        "A reviewed file does not match its encoded source and digest.",
      );
    files.set(name, bytes);
    hashes.set(name, sha);
  }
  const screens = manifest.screens.map((screen) => {
    if (
      !screen ||
      !Array.isArray(screen.plan_subjects) ||
      !Array.isArray(screen.sample_keys) ||
      !hashes.has(screen.source) ||
      hashes.get(screen.source) !== screen.source_sha256
    )
      throw new ScreenError(
        "A reviewed screen does not match its declared source.",
      );
    const { id, name, source, sample_keys, plan_subjects } = screen;
    return { id, name, source, sample_keys, plan_subjects };
  });
  const htmlPaths = new Set(screens.map(({ source }) => source));
  const board = {
    screens,
    assets: [...files.keys()].filter((name) => !htmlPaths.has(name)),
  };
  validateBoard(board, false);
  if (
    htmlPaths.size !== screens.length ||
    board.assets.some((name) => name.endsWith(".html"))
  )
    throw new ScreenError(
      "HTML files must match the declared screens exactly.",
    );
  return { board, files };
}

/** @param {string} cwd @param {string} output */
function outputTarget(cwd, output) {
  const requested = path.resolve(cwd, output);
  const parent = realpathSync.native(path.dirname(requested));
  const target = path.join(parent, path.basename(requested));
  const protectedNames = [
    ".firstdraft",
    ".firstdraft-root-output",
    ".git",
    "screens",
    "sketches",
  ];
  const invalid =
    "Choose a new output directory outside the Project's planning files.";
  if (lstatSync(target, { throwIfNoEntry: false }))
    throw new ScreenError(invalid);
  const project = statSync(cwd, { bigint: true });
  const protectedDirectories = protectedNames
    .map((name) =>
      statSync(path.join(cwd, name), { bigint: true, throwIfNoEntry: false }),
    )
    .filter((stat) => stat?.isDirectory());
  let child = path.basename(target);
  let ancestor = parent;
  const parentIdentity = statSync(parent, { bigint: true });
  let identity = parentIdentity;
  // Firmlinks and mount aliases can give the same directory different real paths.
  for (;;) {
    if (
      protectedDirectories.some(
        (stat) =>
          stat && stat.dev === identity.dev && stat.ino === identity.ino,
      ) ||
      (project.dev === identity.dev &&
        project.ino === identity.ino &&
        protectedNames.includes(child.toLowerCase()))
    )
      throw new ScreenError(invalid);
    const next = path.dirname(ancestor);
    if (next === ancestor) break;
    child = path.basename(ancestor);
    ancestor = next;
    identity = statSync(ancestor, { bigint: true });
  }
  return { target, parentIdentity };
}

/** @param {string} target @param {string} plan @param {import("../screen-sources.js").Board} board @param {Map<string,Buffer>} files */
function writeSnapshot(target, plan, board, files) {
  const parent = path.dirname(target);
  const staging = mkdtempSync(path.join(parent, ".firstdraft-fetch-"));
  try {
    const state = path.join(staging, ".firstdraft");
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(path.join(state, "foundation-plan.json"), plan, privateFile);
    const screens = path.join(staging, "screens");
    mkdirSync(screens, { mode: 0o700 });
    writeFileSync(
      path.join(screens, "board.json"),
      JSON.stringify(board, null, 2) + "\n",
      privateFile,
    );
    writeScreenFiles(screens, files);
    // Windows refuses renames onto an existing directory. POSIX would replace
    // an empty directory, so exclusively reserve its name before the rename.
    if (process.platform === "win32") renameSync(staging, target);
    else {
      mkdirSync(target, { mode: 0o700 });
      try {
        renameSync(staging, target);
      } catch (error) {
        // Preserve any concurrent writer's contents.
        if (
          isFileSystemError(error) &&
          !["ENOTEMPTY", "EEXIST"].includes(error.code)
        )
          rmdirSync(target);
        throw error;
      }
    }
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }
}

/** @typedef {Map<string, CreatedDirectories>} CreatedDirectories */
/** @param {string} root @param {Map<string,Buffer>} files */
function writeScreenFiles(root, files) {
  /** @type {CreatedDirectories} */
  const directories = new Map();
  try {
    for (const [name, bytes] of files) {
      const parts = name.split("/");
      const leaf = /** @type {string} */ (parts.pop());
      let directory = root;
      let siblings = directories;
      for (const part of parts) {
        directory = path.join(directory, part);
        let children = siblings.get(part);
        if (!children) {
          // Reserve each exact spelling once. The actual output volume decides whether
          // another spelling aliases an existing directory or can coexist with it.
          mkdirSync(directory, { mode: 0o700 });
          children = new Map();
          siblings.set(part, children);
        }
        siblings = children;
      }
      writeFileSync(path.join(directory, leaf), bytes, privateFile);
    }
  } catch (error) {
    if (
      isFileSystemError(error) &&
      ["EEXIST", "ENOTDIR", "EISDIR", "ENAMETOOLONG", "EINVAL"].includes(
        error.code,
      )
    )
      throw new ScreenError(incompatibleNames);
    throw error;
  }
}
