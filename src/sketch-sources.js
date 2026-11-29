import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isUuidV7 } from "./plan-state.js";

export class SketchError extends Error {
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
/** @param {string} cwd */
export function loadSources(cwd, publishing = false) {
  const root = realpathSync(path.join(cwd, "sketches"));
  if (root !== path.join(realpathSync(cwd), "sketches"))
    throw new SketchError("Use a local sketches directory.");
  let bytesRemaining = 18 * 1024 * 1024;
  /** @param {string} name */
  function load(name) {
    if (
      typeof name !== "string" ||
      !name
        .split("/")
        .every((part) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part))
    )
      throw new SketchError("Screen paths must be relative to sketches/.");
    const file = path.join(root, name);
    const stat = lstatSync(file);
    if (realpathSync(file) !== file || !stat.isFile())
      throw new SketchError(
        "Screen sources must be regular files inside sketches/.",
      );
    if (publishing && name !== "board.json") {
      bytesRemaining -= stat.size;
      if (bytesRemaining < 0)
        throw new SketchError(
          "The review bundle exceeds 24 MiB. Reduce the size of the declared source files.",
        );
    }
    return readFileSync(file);
  }
  const boardBytes = load("board.json");
  /** @type {{screens:{id:string,name:string,source:string,sample_keys:string[],plan_subjects:string[]}[],assets:string[]}} */
  const board = JSON.parse(boardBytes.toString());
  if (
    !board ||
    !Array.isArray(board.screens) ||
    board.screens.length < 1 ||
    board.screens.length > 32 ||
    !Array.isArray(board.assets) ||
    !board.assets.every((asset) => typeof asset === "string")
  )
    throw new SketchError(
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
      throw new SketchError(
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
        throw new SketchError(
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
      throw new SketchError("Declare at most 512 screen and asset files.");
    if (new Set(names.map((name) => name.toLowerCase())).size !== names.length)
      throw new SketchError(
        "Declare each screen and asset path exactly once, with distinct names regardless of case.",
      );
    if (board.assets.some((name) => path.extname(name) === ".html"))
      throw new SketchError(
        "Declare each HTML file as a screen. Use CSS, images or WOFF2 fonts in assets.",
      );
  }
  const files = new Map([["board.json", boardBytes]]);
  for (const name of [
    ...board.assets,
    ...board.screens.map((screen) => screen.source),
  ]) {
    if (!media.has(path.extname(name)))
      throw new SketchError(
        "Use HTML, CSS, images or WOFF2 fonts for screen sources.",
      );
    files.set(name, load(name));
  }
  return { board, files };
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
