import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { reviewedSources } from "../src/commands/revision-publish.js";
import { run } from "../src/cli.js";
import { digest, loadSources } from "../src/screen-sources.js";
import { generateUuidV7 } from "../src/uuid-v7.js";

const project = generateUuidV7(),
  review = generateUuidV7(),
  origin = "https://example.test";
const plan = '{\r\n  "application": {"name":"Café"}\r\n}\r\n';
/** @param {string} path @param {Buffer} bytes */
function entry(path, bytes) {
  return {
    path,
    sha256: digest(bytes),
    bytes_base64: bytes.toString("base64"),
  };
}
/** @template T @param {T[]} array @param {number} index */
function required(array, index) {
  const item = array[index];
  assert(item);
  return item;
}
function source() {
  const html = entry("views/story.html", Buffer.from("<h1>Café</h1>\r\n"));
  const asset = entry("unused/photo.png", Buffer.from([0, 255, 27, 1]));
  const plan_sha256 = digest(plan);
  /** @type {string[]} */
  const plan_subjects = [project];
  return {
    project: { id: project },
    revision: { id: review, plan_sha256, has_screens: true },
    decisions: null,
    plan_source: plan,
    manifest: {
      version: 4,
      plan_sha256,
      screens: [
        {
          id: "story",
          name: "Story",
          source: html.path,
          source_sha256: html.sha256,
          sample_keys: [],
          plan_subjects,
        },
      ],
      files: [html, asset],
    },
  };
}
/** @param {import("node:test").TestContext} t */
function folder(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "screens-fetch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".firstdraft"));
  writeFileSync(
    path.join(cwd, ".firstdraft", "state.json"),
    JSON.stringify({
      format: "firstdraft.cli-state/1",
      project_id: project,
      api_url: origin,
      reserved: true,
    }),
  );
  return cwd;
}
/** @param {string} cwd @param {string[]} flags @param {typeof fetch} [fetchFunction] */
async function invoke(
  cwd,
  flags,
  fetchFunction = () => assert.fail("unexpected request"),
) {
  let stdout = "",
    stderr = "";
  const status = await run({
    argv: ["revision", "fetch", ...flags],
    cwd,
    stdout: { write: (s) => (stdout += s) },
    stderr: { write: (s) => (stderr += s) },
    apiToken: "test",
    fetchFunction,
  });
  return { status, stdout, stderr };
}
const flags = ["--revision", review, "--output", "copy"];

test("fetch needs a review and output, lists its usage and protects the pinned Project", async (t) => {
  const cwd = folder(t);
  assert.match(
    (await invoke(cwd, ["--help"])).stdout,
    /fetch --revision <uuid> --output <new-directory>/,
  );
  for (const invalid of [
    [],
    ["--output", "copy"],
    ["--revision", review],
    ["--revision", "../wrong", "--output", "copy"],
    [...flags, "--revision", review],
    [...flags, "--after", "none"],
    [...flags, "--output", "copy"],
    [...flags, "positional"],
  ])
    assert.equal(
      JSON.parse((await invoke(cwd, invalid)).stderr).error,
      "invalid_arguments",
    );
  const protectedOutputs = [
    ".",
    ".firstdraft",
    ".firstdraft/copy",
    "screens",
    "sketches",
    ".git",
  ];
  // On a case-insensitive volume a second spelling of cwd reaches the same state.
  const caseAlias = path.join(
    path.dirname(cwd),
    path.basename(cwd).toUpperCase(),
  );
  if (existsSync(caseAlias))
    protectedOutputs.push(path.join(caseAlias, ".firstdraft", "copy"));
  if (process.platform === "darwin") {
    const firmlink = path.join(
      "/System/Volumes/Data",
      realpathSync.native(cwd),
      ".firstdraft",
    );
    if (existsSync(firmlink))
      protectedOutputs.push(path.join(firmlink, "copy"));
  }
  if (process.platform !== "win32") {
    symlinkSync(path.join(cwd, ".firstdraft"), path.join(cwd, "alias"), "dir");
    protectedOutputs.push("alias/copy");
  }
  let requests = 0;
  for (const output of protectedOutputs) {
    const rejected = await invoke(
      cwd,
      ["--revision", review, "--output", output],
      async () => {
        requests++;
        return Response.json(source());
      },
    );
    assert.equal(JSON.parse(rejected.stderr).error, "revision_failed", output);
  }
  assert.equal(requests, 0);
});

test("a pinned fetch reconstructs a usable board and preserves every submitted byte and current local file", async (t) => {
  const cwd = folder(t),
    body = source();
  const state = path.join(cwd, ".firstdraft"),
    localFiles = [
      "state.json",
      "screen-review.json",
      "screen-pending.json",
      "foundation-plan.json",
    ];
  for (const local of localFiles.slice(1))
    writeFileSync(path.join(state, local), "working draft");
  const saved = localFiles.map((f) => readFileSync(path.join(state, f)));
  mkdirSync(path.join(cwd, "screens"));
  writeFileSync(path.join(cwd, "screens", "board.json"), "local work");
  const result = await invoke(cwd, flags, async (url, request) => {
    assert.equal(
      String(url),
      origin + "/v1/projects/" + project + "/revisions/" + review + "/source",
    );
    assert.equal(request?.method, "GET");
    assert.equal(request?.redirect, "error");
    assert.equal(
      new Headers(request?.headers).get("authorization"),
      "Bearer test",
    );
    return Response.json(body);
  });
  assert.equal(result.status, 0, result.stderr);
  const target = path.join(realpathSync.native(cwd), "copy");
  assert.deepEqual(JSON.parse(result.stdout), {
    project: body.project,
    revision: body.revision,
    output: { path: target, source_file_count: 2, board_reconstructed: true },
  });
  assert.deepEqual(
    readFileSync(path.join(target, ".firstdraft", "foundation-plan.json")),
    Buffer.from(plan),
  );
  assert.deepEqual(readdirSync(path.join(target, ".firstdraft")), [
    ".gitignore",
    "foundation-plan.json",
    "screen-review.json",
    "state.json",
  ]);
  assert.equal(reviewedSources(target, review, true).planSha256, digest(plan));
  const { files, board } = loadSources(target, true);
  assert.deepEqual(board.assets, ["unused/photo.png"]);
  assert.deepEqual(board.screens, [
    {
      id: "story",
      name: "Story",
      source: "views/story.html",
      sample_keys: [],
      plan_subjects: [project],
    },
  ]);
  for (const f of body.manifest.files)
    assert.deepEqual(files.get(f.path), Buffer.from(f.bytes_base64, "base64"));
  assert.deepEqual(
    localFiles.map((f) => readFileSync(path.join(state, f))),
    saved,
  );
  assert.equal(
    readFileSync(path.join(cwd, "screens", "board.json"), "utf8"),
    "local work",
  );
  assert.equal((await invoke(cwd, flags)).status, 1);
});

test("a refused or unverified response produces no partial destination", async (t) => {
  const cwd = folder(t);
  /** @type {Array<(b:ReturnType<typeof source>)=>unknown>} */
  const changes = [
    (b) => (b.project.id = review),
    (b) => (b.revision.id = project),
    (b) => (b.plan_source += " "),
    (b) => (b.manifest.plan_sha256 = "a".repeat(64)),
    (b) => (b.manifest.version = 3),
    (b) => b.manifest.files.splice(0),
    (b) => b.manifest.screens.push(...b.manifest.screens),
    (b) => (required(b.manifest.screens, 0).source_sha256 = "a".repeat(64)),
    (b) => (required(b.manifest.screens, 0).plan_subjects = ["invalid"]),
    (b) => b.manifest.files.push(entry("other.html", Buffer.from("unused"))),
    (b) => (required(b.manifest.files, 1).sha256 = "0".repeat(64)),
    (b) => (required(b.manifest.files, 1).bytes_base64 += " "),
    (b) => b.manifest.files.push(...Array(512).fill(b.manifest.files[1])),
    ...[
      "../escape.css",
      "/root.css",
      "bad\\file.css",
      "board.json/file.css",
      "views/story.html/file.css",
    ].map(
      (name) => (/** @type {ReturnType<typeof source>} */ b) =>
        (required(b.manifest.files, 1).path = name),
    ),
  ];
  for (const change of changes) {
    const body = source();
    change(body);
    const result = await invoke(cwd, flags, async () => Response.json(body));
    assert.equal(result.status, 1, change.toString());
    assert.equal(JSON.parse(result.stderr).error, "revision_failed");
    assert.deepEqual(readdirSync(cwd), [".firstdraft"]);
  }
  const failure = {
    title: "Unavailable",
    detail: "Original source unavailable",
    code: "screen_review_source_unavailable",
    status: 422,
  };
  const unavailable = await invoke(cwd, flags, async () =>
    Response.json(failure, {
      status: 422,
      headers: { "content-type": "application/problem+json" },
    }),
  );
  assert.equal(JSON.parse(unavailable.stderr).response.code, failure.code);
  assert.equal(
    (
      await invoke(
        cwd,
        flags,
        async () => new Response("old service", { status: 404 }),
      )
    ).status,
    1,
  );
  assert.equal(
    (
      await invoke(
        cwd,
        flags,
        async () =>
          new Response("{}", {
            headers: { "content-length": String(40 * 1024 * 1024) },
          }),
      )
    ).status,
    1,
  );
  assert.equal(existsSync(path.join(cwd, "copy")), false);
});

test("fetch preserves unusual accepted names wherever the output volume can represent them", async (t) => {
  const cwd = folder(t);
  mkdirSync(path.join(cwd, "probe"));
  const caseSensitive = !existsSync(path.join(cwd, "PROBE"));
  for (const [name, accepted] of /** @type {[string,boolean][]} */ ([
    ["aux.css", process.platform !== "win32"],
    ["v1./photo.png", process.platform !== "win32"],
    ["VIEWS/photo.png", caseSensitive],
    ["views/STORY.html", caseSensitive],
  ])) {
    const body = source();
    const asset = entry(name, Buffer.from("preserve this spelling"));
    body.manifest.files.push(asset);
    if (name.endsWith(".html"))
      body.manifest.screens.push({
        ...required(body.manifest.screens, 0),
        id: "two",
        source: name,
        source_sha256: asset.sha256,
      });
    const output =
      "copy-" +
      body.manifest.files.length +
      "-" +
      name.replace(/[^a-zA-Z0-9]/g, "-");
    const result = await invoke(
      cwd,
      ["--revision", review, "--output", output],
      async () => Response.json(body),
    );
    if (accepted) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        readFileSync(path.join(cwd, output, "screens", name), "utf8"),
        "preserve this spelling",
      );
    } else {
      assert.equal(result.status, 1, name);
      assert.match(JSON.parse(result.stderr).detail, /filesystem/);
      assert(!existsSync(path.join(cwd, output)));
    }
  }
});

test("concurrent output cannot overwrite another fetch, empty directory, or unrelated contents", async (t) => {
  const cwd = folder(t);
  for (const occupied of ["empty", "nonempty"]) {
    const output = path.join(cwd, occupied);
    const result = await invoke(
      cwd,
      ["--revision", review, "--output", occupied],
      async () => {
        mkdirSync(output);
        if (occupied === "nonempty")
          writeFileSync(path.join(output, "working"), "untouched");
        return Response.json(source());
      },
    );
    assert.equal(result.status, 1);
    assert.deepEqual(
      readdirSync(output),
      occupied === "empty" ? [] : ["working"],
    );
  }
  const two = await Promise.all([
    invoke(cwd, flags, async () => Response.json(source())),
    invoke(cwd, flags, async () => Response.json(source())),
  ]);
  assert.deepEqual(two.map(({ status }) => status).sort(), [0, 1]);
  assert.deepEqual(readdirSync(cwd).sort(), [
    ".firstdraft",
    "copy",
    "empty",
    "nonempty",
  ]);
});

test("a Plan-only Revision restores optional Decisions without inventing Screens or overwriting the working Plan", async (t) => {
  const cwd = folder(t);
  const decisions = {
    reports: [],
    highlights: [{ question: "Which of these records should be visible?" }],
  };
  const revision = {
    id: review,
    plan_sha256: digest(plan),
    has_screens: false,
  };
  const result = await invoke(cwd, flags, async () =>
    Response.json({
      project: { id: project },
      revision,
      manifest: null,
      plan_source: plan,
      decisions,
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  const local = path.join(cwd, "copy", ".firstdraft");
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(local, "decisions.json"), "utf8")),
    decisions,
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(local, "screen-review.json"), "utf8")).id,
    review,
  );
  assert.equal(
    readFileSync(path.join(local, "foundation-plan.json"), "utf8"),
    plan,
  );
  assert(!existsSync(path.join(cwd, "copy", "screens")));
  assert(!existsSync(path.join(cwd, ".firstdraft", "foundation-plan.json")));
});
