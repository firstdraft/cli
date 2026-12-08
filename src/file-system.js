import { randomUUID } from "node:crypto";
import {
  lstatSync,
  realpathSync,
  statSync,
  linkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import path from "node:path";

/**
 * @param {unknown} error
 * @returns {error is Error & {code: string}}
 */
export function isFileSystemError(error) {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    (error.code === "ERR_ACCESS_DENIED" || !error.code.startsWith("ERR_"))
  );
}

const WINDOWS_DEVICE_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** @param {string} component */
export function isPortableComponent(component) {
  return (
    component.length > 0 &&
    Buffer.byteLength(component) <= 255 &&
    component !== "." &&
    component !== ".." &&
    !component.endsWith(".") &&
    !WINDOWS_DEVICE_PATTERN.test(component.split(".", 1)[0] ?? "")
  );
}

/** @param {string} cwd @param {string} output @param {Error} invalid */
export function sourceOutputTarget(cwd, output, invalid) {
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
  if (lstatSync(target, { throwIfNoEntry: false })) throw invalid;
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
      throw invalid;
    const next = path.dirname(ancestor);
    if (next === ancestor) break;
    child = path.basename(ancestor);
    ancestor = next;
    identity = statSync(ancestor, { bigint: true });
  }
  return { target, parentIdentity };
}

/** @param {string} file @param {unknown} data @param {boolean} [exclusive] */
export function writePrivateJson(file, data, exclusive = false) {
  writePrivateFile(file, JSON.stringify(data) + "\n", exclusive);
}

/** @param {string} file @param {string|Buffer} bytes @param {boolean} exclusive */
export function writePrivateFile(file, bytes, exclusive) {
  const temp = path.join(
    path.dirname(file),
    ".firstdraft-" + randomUUID() + ".tmp",
  );
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (exclusive) linkSync(temp, file);
    else renameSync(temp, file);
  } finally {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
  }
}
