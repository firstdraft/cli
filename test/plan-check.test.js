import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { digest } from "../src/screen-sources.js";
import { generateUuidV7 } from "../src/uuid-v7.js";

const id = generateUuidV7();
const origin = "https://firstdraft.example";
const plan =
  '{\r\n"application":{"name":"Café","sample":9007199254740993}}\r\n';
const sha = digest(plan);
const initial = { format: "firstdraft.cli-state/1", project_id: id };
const reports = {
  reports: [],
  highlights: [{ question: "Keep the private queue?" }],
};
const project = { id, url: "/projects/" + id };

/** @param {import("node:test").TestContext} t */
function planning(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "firstdraft-revision-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, ".firstdraft");
  mkdirSync(dir);
  const state = path.join(dir, "state.json");
  const source = path.join(dir, "foundation-plan.json");
  const decisions = path.join(dir, "decisions.json");
  const pending = path.join(dir, "screen-pending.json");
  writeFileSync(state, JSON.stringify(initial));
  writeFileSync(source, plan);
  writeFileSync(decisions, JSON.stringify(reports));
  mkdirSync(path.join(cwd, "screens"));
  writeFileSync(
    path.join(cwd, "screens", "board.json"),
    "private invalid board",
  );
  /** @param {string[]} argv @param {typeof fetch} [fetchFunction] @param {string} [apiUrl] */
  async function invoke(
    argv,
    fetchFunction = () => assert.fail("unexpected request"),
    apiUrl = origin,
  ) {
    let stdout = "",
      stderr = "";
    const status = await run({
      cwd,
      argv,
      stdout: { write: (s) => (stdout += s) },
      stderr: { write: (s) => (stderr += s) },
      apiToken: "canary",
      apiUrl,
      fetchFunction,
    });
    return { status, stdout, stderr };
  }
  return { invoke, dir, state, source, decisions, pending, cwd };
}

/** @param {unknown} input @param {string} [source] */
function accepted(input, source = plan) {
  const plan_sha256 = digest(source);
  const revision = {
    id: String(input).split("/").at(-1),
    plan_sha256,
    has_screens: false,
  };
  return Response.json(
    { project, revision, foundation_plan: { source_sha256: plan_sha256 } },
    { status: 201, headers: { etag: '"sha256:' + plan_sha256 + '"' } },
  );
}

test("private check sends only exact Plan bytes and leaves the offline Project untouched", async (t) => {
  const f = planning(t);
  const diagnostic = {
    code: "invalid",
    message: "Fix field",
    severity: "error",
    location: { source_pointer: "/application" },
    subject: null,
    related_locations: [],
    suggestions: [],
  };
  const check = {
    source_sha256: sha,
    status: "issues_found",
    diagnostics: [diagnostic],
    gap_set: null,
    gap_set_sha256: null,
  };
  const result = await f.invoke(["plan", "check"], async (url, init) => {
    assert.equal(
      String(url),
      origin + "/v1/projects/" + id + "/foundation-plan/check",
    );
    assert.equal(init?.method, "POST");
    assert.deepEqual(init.body, Buffer.from(plan));
    const headers = new Headers(init.headers);
    assert.equal(
      headers.get("content-type"),
      "application/vnd.firstdraft.foundation-plan+json",
    );
    assert(!headers.has("if-match") && !headers.has("if-none-match"));
    return Response.json({ project: { id }, check });
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { project: { id }, check });
  const rejected = await f.invoke(["plan", "check"], async () =>
    Response.json(
      {
        source_sha256: sha,
        diagnostics: [{ ...diagnostic, secret: "canary" }],
      },
      { status: 422 },
    ),
  );
  assert.equal(
    JSON.parse(rejected.stderr).response.diagnostics[0].code,
    "invalid",
  );
  assert.doesNotMatch(rejected.stderr, /canary/);
  for (const body of [
    { project: { id: generateUuidV7() }, check },
    { project: { id }, check: { ...check, source_sha256: "0".repeat(64) } },
    { project: { id }, check: { ...check, status: "valid" } },
    { project: { id }, check: { ...check, diagnostics: [] } },
  ]) {
    const invalid = await f.invoke(["plan", "check"], async () =>
      Response.json(body),
    );
    assert.equal(JSON.parse(invalid.stderr).error, "plan_check_failed");
  }
  assert.deepEqual(readdirSync(f.dir).sort(), [
    "decisions.json",
    "foundation-plan.json",
    "state.json",
  ]);
  assert.equal(readFileSync(f.state, "utf8"), JSON.stringify(initial));
});

test("Plan-only publication preserves raw text and never opts into local files or a newer server base", async (t) => {
  const f = planning(t);
  const result = await f.invoke(
    ["revision", "publish"],
    async (input, init) => {
      assert.equal(init?.method, "PUT");
      assert.equal(init.redirect, "error");
      const headers = new Headers(init.headers);
      assert.equal(
        headers.get("content-type"),
        "application/vnd.firstdraft.revision+json",
      );
      assert(!headers.has("firstdraft-require-project"));
      assert.deepEqual(JSON.parse(String(init.body)), {
        previous_revision_id: null,
        expected_plan_sha256: null,
        plan_source: plan,
        manifest: null,
      });
      return accepted(input);
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const first = JSON.parse(result.stdout);
  assert.equal(first.project.url, origin + project.url);
  assert.equal(first.revision.has_screens, false);
  assert.equal(first.revision.plan_sha256, sha);
  assert.equal(
    JSON.parse(readFileSync(f.state, "utf8")).foundation_plan_etag,
    '"sha256:' + sha + '"',
  );
  if (process.platform !== "win32")
    assert.equal(statSync(f.state).mode & 0o777, 0o600);
  const later = {
    id: generateUuidV7(),
    plan_sha256: "9".repeat(64),
    has_screens: true,
  };
  /** @type {typeof fetch} */
  const readProject = async (input, init) => {
    assert.equal(init?.method, "GET");
    assert.equal(String(input), origin + "/v1/projects/" + id);
    return Response.json(
      {
        project,
        revision: later,
        head_sha256: later.plan_sha256,
        analysis: { id: generateUuidV7(), status: "valid" },
        web_theme: {},
        overrides: null,
      },
      { headers: { "FirstDraft-Screen-Source-Files": "1" } },
    );
  };
  const status = await f.invoke(["project", "status"], readProject);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(JSON.parse(status.stdout).revision, later);
  const conflict = await f.invoke(
    ["revision", "publish", "--decisions"],
    async (input, init) => {
      if (init?.method === "GET") return readProject(input, init);
      const request = JSON.parse(String(init?.body));
      assert.deepEqual(request, {
        previous_revision_id: first.revision.id,
        expected_plan_sha256: sha,
        plan_source: plan,
        manifest: null,
        decisions: reports,
      });
      assert(!String(input).endsWith(first.revision.id));
      return Response.json(
        {
          status: 409,
          title: "Conflict",
          code: "screen_review_conflict",
          detail: "Check base",
          current_review: later,
          head_sha256: later.plan_sha256,
          head_graph_version: 1,
        },
        {
          status: 409,
          headers: { "Content-Type": "application/problem+json" },
        },
      );
    },
  );
  assert.deepEqual(JSON.parse(conflict.stderr).response.current_review, later);
  assert(!existsSync(f.pending));
  assert.equal(
    JSON.parse(readFileSync(path.join(f.dir, "screen-review.json"), "utf8")).id,
    first.revision.id,
  );
});

test("an unconfirmed first publication replays the approved payload and origin with later local edits intact", async (t) => {
  const f = planning(t);
  let savedUrl = "",
    body = "";
  const missing = await f.invoke(
    ["revision", "publish", "--decisions"],
    async (input, init) => {
      savedUrl = String(input);
      body = String(init?.body);
      throw new Error("canary");
    },
  );
  assert.equal(JSON.parse(missing.stderr).error, "revision_failed");
  assert.doesNotMatch(missing.stderr, /canary/);
  assert.equal(
    JSON.parse(body).decisions.highlights[0].question,
    reports.highlights[0]?.question,
  );
  assert.equal(readFileSync(f.state, "utf8"), JSON.stringify(initial));
  assert(existsSync(f.pending));
  if (process.platform !== "win32")
    assert.equal(statSync(f.pending).mode & 0o777, 0o600);
  writeFileSync(f.source, "unpublished");
  writeFileSync(f.decisions, "changed privately");
  const redirected = await f.invoke(
    ["revision", "publish"],
    undefined,
    "https://other.test",
  );
  assert.equal(redirected.status, 2);
  const replay = await f.invoke(
    ["revision", "publish"],
    async (input, init) => {
      assert.equal(String(input), savedUrl);
      assert.equal(init?.body, body);
      const response = accepted(input);
      return new Response(response.body, {
        status: 200,
        headers: response.headers,
      });
    },
  );
  assert.equal(replay.status, 0, replay.stderr);
  assert.match(JSON.parse(replay.stdout).next_step, /changed/);
  assert.equal(readFileSync(f.source, "utf8"), "unpublished");
  assert.equal(readFileSync(f.decisions, "utf8"), "changed privately");
  assert(!existsSync(f.pending));
});

test("only a verified identity and strong Plan digest can advance local state", async (t) => {
  const f = planning(t);
  for (const change of [
    "revision",
    "project",
    "etag",
    "sha",
    "screens",
    "oversize",
    "wrong-type",
    "failure",
  ]) {
    const result = await f.invoke(["revision", "publish"], async (input) => {
      const response = accepted(input);
      const body = await response.json();
      if (change === "revision") body.revision.id = generateUuidV7();
      if (change === "project") body.project.id = generateUuidV7();
      if (change === "sha") body.foundation_plan.source_sha256 = "a".repeat(64);
      if (change === "screens") body.revision.has_screens = "false";
      if (change === "etag") response.headers.set("etag", 'W/"weak"');
      if (change === "oversize")
        response.headers.set("Content-Length", String(2 * 1024 * 1024 + 1));
      if (change === "wrong-type")
        response.headers.set("Content-Type", "text/plain");
      if (change === "failure") return new Response("canary", { status: 503 });
      return Response.json(body, { headers: response.headers });
    });
    assert.equal(result.status, 1, change);
    assert.doesNotMatch(result.stderr, /canary/);
    assert.equal(readFileSync(f.state, "utf8"), JSON.stringify(initial));
    assert(existsSync(f.pending));
  }
});

test("publication bounds local inputs and rejects links and insecure origins before uploading", async (t) => {
  const f = planning(t);
  for (const data of [
    "[]",
    "null",
    "1",
    "invalid",
    Buffer.from([0xff]),
    Buffer.alloc(128 * 1024 + 1),
  ]) {
    writeFileSync(f.decisions, data);
    assert.equal(
      (await f.invoke(["revision", "publish", "--decisions"])).status,
      1,
    );
    assert(!existsSync(f.pending));
  }
  for (const api of [
    "http://other.test",
    "https://user:pass@other.test",
    "https://foo.test/path",
    "bad",
  ]) {
    assert.equal(
      (await f.invoke(["revision", "publish"], undefined, api)).status,
      2,
    );
  }
  for (const bytes of [Buffer.from([0xff]), Buffer.alloc(1024 * 1024 + 1)]) {
    writeFileSync(f.source, bytes);
    for (const argv of [
      ["revision", "publish"],
      ["plan", "check"],
    ])
      assert.equal((await f.invoke(argv)).status, 1);
  }
  if (process.platform !== "win32") {
    rmSync(f.source);
    symlinkSync(f.decisions, f.source);
    assert.equal((await f.invoke(["revision", "publish"])).status, 1);
  }
  assert(!existsSync(f.pending));
});

test("publication options are explicit and retired paths never start requests", async (t) => {
  const f = planning(t);
  for (const args of [
    ["plan", "push"],
    ["plan", "status"],
    ["plan", "setup"],
    ["plan", "compile"],
    ["screens", "fetch"],
    ["screens", "publish"],
    ["project", "status", "--screens"],
    ["plan", "check", "--decisions"],
    ["revision", "publish", "--after", id],
    ["revision", "publish", "--head", sha],
    ["revision", "publish", "--screens", "--screens"],
    ["revision", "publish", "--decisions", "--decisions"],
    ["revision", "status", "--revision", "latest"],
  ]) {
    assert.equal((await f.invoke(args)).status, 2, args.join(" "));
  }
});

test("a reserved Project applies the owner's early theme without uploading Screens or adopting a base", async (t) => {
  const overrides = { light: { "--primary": "#123456" }, dark: {}, shared: {} };
  for (const flags of [[], ["--decisions"]]) {
    const f = planning(t);
    writeFileSync(
      f.state,
      JSON.stringify({ ...initial, api_url: origin, reserved: true }),
    );
    /** @type {(string|undefined)[]} */
    const calls = [];
    let published = "";
    const result = await f.invoke(
      ["revision", "publish", ...flags],
      async (input, init) => {
        calls.push(init?.method);
        if (init?.method === "GET") {
          assert.equal(String(input), origin + "/v1/projects/" + id);
          return Response.json(
            {
              project,
              revision: null,
              head_sha256: null,
              analysis: null,
              web_theme: {},
              overrides,
            },
            { headers: { "FirstDraft-Screen-Source-Files": "1" } },
          );
        }
        const request = JSON.parse(String(init?.body));
        assert.equal(
          new Headers(init?.headers).get("FirstDraft-Require-Project"),
          "true",
        );
        assert.equal(request.manifest, null);
        assert.equal(request.previous_revision_id, null);
        assert.equal(request.expected_plan_sha256, null);
        assert.deepEqual(request.decisions, flags.length ? reports : undefined);
        published = request.plan_source;
        assert.match(published, /9007199254740993/);
        assert.deepEqual(
          JSON.parse(published).application.appearance.web_theme,
          { overrides },
        );
        assert.equal(readFileSync(f.source, "utf8"), plan);
        return accepted(input, published);
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, ["GET", "PUT"]);
    assert.equal(readFileSync(f.source, "utf8"), published);
    assert.equal(
      JSON.parse(result.stdout).revision.plan_sha256,
      digest(published),
    );
  }
});
