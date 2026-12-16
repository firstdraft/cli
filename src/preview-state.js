import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join, sep } from "node:path";
import { credentialsPath } from "./credentials.js";
import { isUuidV7 } from "./plan-state.js";

export class PreviewError extends Error {}

/** @param {string} value */
export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * A Linux abstract socket disappears with its process even on SIGKILL.
 * @param {string} name
 * @returns {Promise<(() => void) | null>}
 */
export function acquire(name) {
  return new Promise((resolve, reject) => {
    const server = createServer((connection) => connection.destroy());
    server.once("error", (error) => {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "EADDRINUSE")
        resolve(null);
      else
        reject(
          new PreviewError("Could not reserve the preview workspace.", {
            cause: error,
          }),
        );
    });
    server.listen("\0firstdraft-" + name, () => resolve(() => server.close()));
  });
}

/** @typedef {{proof:string, grant?:{id:string, compilation_id:string, expires:number}}} State */

/** @param {string} file @returns {State|undefined} */
function load(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    stat.size > 1024
  ) {
    throw new PreviewError(
      "The saved preview needs a private file owned by this user.",
    );
  }
  const data = JSON.parse(readFileSync(file, "utf8"));
  if (
    typeof data?.proof !== "string" ||
    !/^[0-9a-f]{64}$/.test(data.proof) ||
    (data.grant !== undefined &&
      (!isUuidV7(data.grant?.id) ||
        !isUuidV7(data.grant.compilation_id) ||
        !Number.isSafeInteger(data.grant.expires)))
  ) {
    throw new PreviewError(
      "The saved preview is unreadable. Check this workspace's First Draft configuration.",
    );
  }
  return data;
}

/** @param {string} file @param {State} value */
function save(file, value) {
  const temp = file + "." + randomBytes(8).toString("hex");
  writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  renameSync(temp, file);
}

/** @param {{cwd:string,apiUrl:string,projectId:string,credentials?:import("./credentials.js").CredentialStore}} options */
export function previewState({ cwd, apiUrl, projectId, credentials }) {
  const app = realpathSync(cwd);
  const directory = join(dirname(credentialsPath(credentials)), "previews");
  const key = sha256(JSON.stringify([apiUrl, projectId, app]));
  const file = join(directory, key + ".json");
  const failure =
    "Keep preview state in a private First Draft configuration directory outside the app.";
  /** @template T @param {() => T} action @returns {T} */
  function local(action) {
    try {
      return action();
    } catch (error) {
      if (error instanceof PreviewError) throw error;
      throw new PreviewError(failure, { cause: error });
    }
  }
  local(() => {
    if (directory === app || directory.startsWith(app + sep))
      throw new PreviewError(failure);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      realpathSync(directory) === app ||
      realpathSync(directory).startsWith(app + sep)
    )
      throw new PreviewError(failure);
  });
  return {
    key,
    directory,
    read: () => local(() => load(file)),
    /** @param {State} value */
    write: (value) => local(() => save(file, value)),
    clear: () => local(() => rmSync(file, { force: true })),
  };
}
