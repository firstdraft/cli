import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isUuidV7, readLocalFile } from "./plan-state.js";

export class ScreenError extends Error {
  /** @param {string} message @param {number} [status] @param {unknown} [response] */
  constructor(message, status, response) {
    super(message);
    this.status = status;
    this.response = response;
  }
}
/** @param {string|Buffer} bytes */
export function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

const stableKey = /^[a-zA-Z0-9][-a-zA-Z0-9_]{0,79}$/;
const media = new Map(
  Object.entries({
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
  }),
);
/** @param {unknown} name @returns {name is string} */
export function isScreenFilePath(name) {
  return (
    typeof name === "string" &&
    name.length <= 2048 &&
    name
      .split("/")
      .every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)) &&
    media.has(path.extname(name))
  );
}

/** @typedef {{id:string,name:string,source:string,sample_keys:string[],plan_subjects:string[]}} BoardScreen */
/** @typedef {{screens: BoardScreen[], assets:string[]}} Board */

/** @param {string} cwd */
export function loadSources(cwd, publishing = false) {
  const root = realpathSync(path.join(cwd, "screens"));
  if (root !== path.join(realpathSync(cwd), "screens"))
    throw new ScreenError("Use a local screens directory.");
  let bytesRemaining = 18 * 1024 * 1024;
  /** @param {string} name */
  function load(name) {
    if (
      typeof name !== "string" ||
      !name
        .split("/")
        .every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))
    )
      throw new ScreenError("Screen paths must be relative to screens/.");
    const file = path.join(root, name);
    const stat = lstatSync(file);
    if (realpathSync(file) !== file || !stat.isFile())
      throw new ScreenError(
        "Screen sources must be regular files inside screens/.",
      );
    if (publishing && name !== "board.json") {
      bytesRemaining -= stat.size;
      if (bytesRemaining < 0)
        throw new ScreenError(
          "The review bundle exceeds 24 MiB. Reduce the size of the declared source files.",
        );
    }
    return readFileSync(file);
  }
  const boardBytes = load("board.json");
  /** @type {Board} */
  const board = JSON.parse(boardBytes.toString());
  validateBoard(board, publishing);
  const files = new Map([["board.json", boardBytes]]);
  for (const name of [
    ...board.assets,
    ...board.screens.map((screen) => screen.source),
  ]) {
    if (!media.has(path.extname(name)))
      throw new ScreenError(
        "Use HTML, CSS, images or WOFF2 fonts for screen sources.",
      );
    files.set(name, load(name));
  }
  return { board, files };
}

/** @param {Board} board @param {boolean} publishing */
export function validateBoard(board, publishing) {
  if (
    !board ||
    !Array.isArray(board.screens) ||
    board.screens.length < 1 ||
    board.screens.length > 32 ||
    !Array.isArray(board.assets) ||
    !board.assets.every((asset) => typeof asset === "string")
  )
    throw new ScreenError(
      "board.json requires 1–32 screens and an assets array.",
    );
  const ids = new Set();
  for (const screen of board.screens) {
    if (
      !screen ||
      typeof screen.id !== "string" ||
      !stableKey.test(screen.id) ||
      typeof screen.name !== "string" ||
      !screen.name.trim() ||
      Buffer.byteLength(screen.name) > 256 ||
      screen.name.includes("\0") ||
      typeof screen.source !== "string" ||
      !screen.source.endsWith(".html") ||
      ids.has(screen.id)
    )
      throw new ScreenError(
        "Each screen needs a unique id, a name and an HTML source.",
      );
    for (const field of /** @type {const} */ ([
      "sample_keys",
      "plan_subjects",
    ])) {
      if (screen[field] === undefined) screen[field] = [];
      const references = screen[field];
      if (
        !Array.isArray(references) ||
        references.length > 256 ||
        !references.every(isUuidV7)
      )
        throw new ScreenError(
          "sample_keys and plan_subjects must be arrays of Plan subject UUIDs.",
        );
    }
    ids.add(screen.id);
  }
  if (publishing) {
    const names = [
      ...board.assets,
      ...board.screens.map(({ source }) => source),
    ];
    if (names.length > 512)
      throw new ScreenError("Declare at most 512 screen and asset files.");
    if (new Set(names.map((name) => name.toLowerCase())).size !== names.length)
      throw new ScreenError(
        "Declare each screen and asset path exactly once, with distinct names regardless of case.",
      );
    if (board.assets.some((name) => path.extname(name) === ".html"))
      throw new ScreenError(
        "Declare each HTML file as a screen. Use CSS, images or WOFF2 fonts in assets.",
      );
  }
}

/** @param {ReturnType<typeof loadSources>} sources @param {string} plan */
export function sourceManifest({ board, files }, plan) {
  const entries = [...files]
    .filter(([name]) => name !== "board.json")
    .map(([path, bytes]) => ({
      path,
      sha256: digest(bytes),
      bytes_base64: bytes.toString("base64"),
    }));
  const hashes = new Map(entries.map(({ path, sha256 }) => [path, sha256]));
  return {
    version: 4,
    plan_sha256: digest(plan),
    screens: board.screens.map(
      ({ id, name, source, sample_keys, plan_subjects }) => ({
        id,
        name,
        source,
        source_sha256: hashes.get(source),
        sample_keys,
        plan_subjects,
      }),
    ),
    files: entries,
  };
}

/** @param {string} file */
export function readReviewFile(file) {
  if (!lstatSync(file, { throwIfNoEntry: false })) return null;
  /** @type {{id:string,plan_sha256:string,files:Record<string,string>}} */
  const receipt = JSON.parse(readLocalFile(file, 1024 * 1024).toString());
  if (
    !receipt ||
    !isUuidV7(receipt.id) ||
    !receipt.files ||
    !/^[a-f0-9]{64}$/.test(receipt.plan_sha256)
  )
    throw new ScreenError("Invalid local screen review receipt.");
  return receipt;
}
