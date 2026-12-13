import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "../src/cli.js";

import { digest } from "../src/screen-sources.js";

const origin = "https://firstdraft.example";
const project = "01900000-0000-7000-8000-000000000001";
const oldReview = "01900000-0000-7000-8000-000000000002";
const newReview = "01900000-0000-7000-8000-000000000003";
const runId = "01900000-0000-7000-8000-000000000004";
const dirty = '{"application":{"name":"unpublished résumé"}}\r\n';
const published = digest(dirty);
const converted = digest("hosted conversion");
const token = "b".repeat(64);
/** @param {string} sha */
const tag = (sha) => '"sha256:' + sha + '"';
const preview = {
  status: "preview",
  project_id: project,
  previous_head_sha256: "8".repeat(64),
  previous_review_id: oldReview,
  previous_graph_version: 3,
  previous_format: "firstdraft.foundation-plan.sketch/0.23",
  previous_profile: "rails-sketch/2026-11",
  format: "firstdraft.foundation-plan/0.25",
  profile: "rails/2026-12-04",
  converted_sha256: converted,
  converted_screen_request_sha256: "e".repeat(64),
  removed_prose_keys: ["palette"],
  preview_sha256: token,
};
const current = {
  status: "current",
  project_id: project,
  head_sha256: converted,
  head_etag: tag(converted),
  review_id: newReview,
};
const applied = {
  ...preview,
  status: "migrated",
  head_etag: tag(converted),
  review_id: newReview,
  graph_version: 4,
  version_id: "79e3f176-c528-465d-a105-9dd1de426751",
  analysis_run_id: runId,
};

function projectStatus() {
  return Response.json(
    {
      project: { id: project, url: "/projects/" + project },
      revision: { id: newReview, plan_sha256: converted, has_screens: false },
      head_sha256: converted,
      analysis: null,
      web_theme: {},
      overrides: null,
    },
    { headers: { "FirstDraft-Screen-Source-Files": "1" } },
  );
}

/** @param {import("node:test").TestContext} t */
function folder(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "fd-migrate-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, ".firstdraft");
  mkdirSync(dir);
  const state = {
    format: "firstdraft.cli-state/1",
    project_id: project,
    api_url: origin,
    foundation_plan_etag: tag(published),
  };
  writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(path.join(dir, "foundation-plan.json"), dirty);
  const receipt = JSON.stringify({
    id: oldReview,
    plan_sha256: "1".repeat(64),
    files: { "page.html": "f".repeat(64) },
  });
  writeFileSync(path.join(dir, "sketch-review.json"), receipt);
  mkdirSync(path.join(dir, "sketch-reviews"));
  writeFileSync(path.join(dir, "sketch-reviews", oldReview + ".json"), receipt);
  mkdirSync(path.join(cwd, "sketches"));
  writeFileSync(path.join(cwd, "sketches/page.html"), "unfinished HTML");
  /** @param {string[]} args @param {typeof fetch} fetchFunction */
  async function invoke(args, fetchFunction) {
    let stdout = "",
      stderr = "";
    const status = await run({
      cwd,
      argv: args[0] === "publish" ? ["revision", ...args] : ["plan", ...args],
      apiToken: "test",
      env: {},
      fetchFunction,
      stdout: { write: (s) => (stdout += s) },
      stderr: { write: (s) => (stderr += s) },
    });
    return { status, stdout, stderr, body: JSON.parse(stdout || stderr) };
  }
  return { cwd, dir, state, receipt, invoke };
}

test("two sessions replay the same pinned preview after an unconfirmed apply, preserving dirty drafts and legacy receipts", async (t) => {
  const first = folder(t),
    second = folder(t);
  for (const f of [first, second]) {
    const result = await f.invoke(["migrate"], async (input, init) => {
      assert.equal(
        String(input),
        origin + "/v1/projects/" + project + "/foundation-plan/migration",
      );
      assert.equal(init?.method, "GET");
      return Response.json(preview);
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.body.local_base.plan_etag, tag(published));
    assert.equal(result.body.local_base.review_id, oldReview);
    assert.deepEqual(result.body.removed_prose_keys, ["palette"]);
    if (process.platform !== "win32")
      assert.equal(statSync(result.body.receipt).mode & 0o777, 0o600);
  }
  const receiptPath = path.join(first.dir, "plan-migrations", token + ".json");
  const receipt = readFileSync(receiptPath, "utf8");
  assert.equal(JSON.parse(receipt).local_base.plan_etag, tag(published));
  assert.equal(JSON.parse(receipt).local_base.review_id, oldReview);
  const replay = ["migrate", "--apply", token];
  let committed = false;
  /** @type {typeof fetch} */
  const lost = async (input, init) => {
    assert.equal(init?.method, "POST");
    assert.equal(new URL(String(input)).origin, origin);
    assert.deepEqual(JSON.parse(String(init?.body)), {
      previous_head_sha256: preview.previous_head_sha256,
      previous_review_id: oldReview,
      preview_sha256: token,
    });
    if (committed)
      return Response.json({ ...applied, status: "already_migrated" });
    committed = true;
    throw new Error("connection closed after commit");
  };
  const ambiguous = await first.invoke(replay, lost);
  assert.equal(ambiguous.status, 1);
  assert.equal(ambiguous.body.preview_sha256, token);
  for (const f of [second, first]) {
    const result = await f.invoke(replay, lost);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.body.status, "already_migrated");
    assert.equal(result.body.version_id, applied.version_id);
    assert.equal(result.body.review_id, newReview);
    assert.equal(
      readFileSync(path.join(f.dir, "foundation-plan.json"), "utf8"),
      dirty,
    );
    assert.equal(
      readFileSync(path.join(f.dir, "state.json"), "utf8"),
      JSON.stringify(f.state),
    );
    assert.equal(
      readFileSync(path.join(f.dir, "sketch-review.json"), "utf8"),
      f.receipt,
    );
    assert.equal(
      readFileSync(
        path.join(f.dir, "sketch-reviews", oldReview + ".json"),
        "utf8",
      ),
      f.receipt,
    );
    assert.equal(
      readFileSync(path.join(f.cwd, "sketches/page.html"), "utf8"),
      "unfinished HTML",
    );
  }
  const stale = await first.invoke(replay, async () =>
    Response.json(
      {
        status: 409,
        code: "plan_migration_stale",
        title: "Conflict",
        detail: "A later push changed the Head.",
      },
      { status: 409, headers: { "Content-Type": "application/problem+json" } },
    ),
  );
  assert.equal(stale.body.response.code, "plan_migration_stale");
  assert.match(stale.body.next_step, /converted_sha256/);
  assert.equal(readFileSync(receiptPath, "utf8"), receipt);
});

test("recording a reconciled base verifies current sources and independently supersedes each source on publication", async (t) => {
  const f = folder(t);
  const record = [
    "migrate",
    "--record-base",
    tag(converted),
    "--review",
    newReview,
  ];
  const newer = {
    ...current,
    head_sha256: published,
    head_etag: tag(published),
  };
  assert.equal(
    (await f.invoke(record, async () => Response.json(newer))).status,
    1,
  );
  assert(!readdirSync(f.dir).includes("reconciled-base.json"));
  assert.equal(
    (await f.invoke(record, async () => Response.json(current))).status,
    0,
  );
  const reported = await f.invoke(["migrate"], async () =>
    Response.json(current),
  );
  assert.deepEqual(reported.body.local_base, {
    plan_etag: tag(converted),
    review_id: newReview,
    published_plan_etag: tag(published),
    published_review_id: oldReview,
  });
  const fetch = await f.invoke(
    ["fetch", "--base", "--output", "scratch-plan"],
    async (input) => {
      assert.equal(
        new URL(String(input)).searchParams.get("sha256"),
        converted,
      );
      return new Response("hosted conversion", {
        headers: {
          ETag: tag(converted),
          "Content-Type": "application/vnd.firstdraft.foundation-plan+json",
        },
      });
    },
  );
  assert.equal(fetch.status, 0, fetch.stderr);

  // Returning to the identical previously published Plan still supersedes the reconciled base.
  const push = await f.invoke(["publish"], async (input, init) => {
    if (init?.method === "GET") return projectStatus();
    const request = JSON.parse(String(init?.body));
    assert.equal(request.plan_source, dirty);
    assert.equal(request.previous_revision_id, newReview);
    assert.equal(request.expected_plan_sha256, converted);
    return Response.json(
      {
        project: { id: project, url: "/projects/" + project },
        revision: {
          id: String(input).split("/").at(-1),
          plan_sha256: published,
          has_screens: false,
        },
        foundation_plan: { source_sha256: published },
      },
      { headers: { etag: tag(published) } },
    );
  });
  assert.equal(push.status, 0, push.stderr);
  const after = await f.invoke(["migrate"], async () => Response.json(newer));
  assert.equal(after.body.local_base.plan_etag, tag(published));
  assert.equal(after.body.local_base.review_id, push.body.revision.id);
  const latest = "01900000-0000-7000-8000-000000000005";
  writeFileSync(
    path.join(f.dir, "screen-review.json"),
    JSON.stringify({ id: latest, plan_sha256: published, files: {} }),
  );
  const next = await f.invoke(["migrate"], async () =>
    Response.json({ ...newer, review_id: latest }),
  );
  assert.equal(next.body.local_base.review_id, latest);
  assert.equal(
    readFileSync(path.join(f.dir, "sketch-review.json"), "utf8"),
    f.receipt,
  );
});

test("replay completes an accepted Revision after a local receipt write failure", async (t) => {
  const f = folder(t);
  const result = await f.invoke(
    ["migrate", "--record-base", tag(converted), "--review", newReview],
    async () => Response.json(current),
  );
  assert.equal(result.status, 0, result.stderr);
  const bytes = '{"application":{"name":"new edit"}}';
  const sha = digest(bytes);
  writeFileSync(path.join(f.dir, "foundation-plan.json"), bytes);
  const archive = path.join(f.dir, "screen-reviews");
  writeFileSync(archive, "do not overwrite");
  const response = /** @param {unknown} input */ (input) =>
    Response.json(
      {
        project: { id: project, url: "/projects/" + project },
        revision: {
          id: String(input).split("/").at(-1),
          plan_sha256: sha,
          has_screens: false,
        },
        foundation_plan: { source_sha256: sha },
      },
      { headers: { etag: tag(sha) } },
    );
  const failed = await f.invoke(["publish"], async (input, init) =>
    init?.method === "GET" ? projectStatus() : response(input),
  );
  assert.equal(failed.body.error, "revision_failed");
  const pending = JSON.parse(
    readFileSync(path.join(f.dir, "screen-pending.json"), "utf8"),
  );
  assert.equal(readFileSync(archive, "utf8"), "do not overwrite");
  rmSync(archive);
  const recovered = await f.invoke(["publish"], async (input) =>
    response(input),
  );
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.body.revision.id, pending.id);
  const next = await f.invoke(["migrate"], async () =>
    Response.json({ ...current, head_sha256: sha, head_etag: tag(sha) }),
  );
  assert.equal(next.body.local_base.plan_etag, tag(sha));
  assert.equal(next.body.local_base.review_id, pending.id);
});

test("a reserved Project can read what another session published without guessing the folder's Plan base", async (t) => {
  const f = folder(t);
  const stateFile = path.join(f.dir, "state.json");
  writeFileSync(
    stateFile,
    JSON.stringify({
      format: f.state.format,
      project_id: project,
      api_url: origin,
      reserved: true,
    }),
  );
  const noRequest = () => assert.fail("no request");
  assert.equal(
    (await f.invoke(["fetch", "--base", "--output", "unknown.json"], noRequest))
      .body.error,
    "plan_fetch_failed",
  );
  const fetched = await f.invoke(
    ["fetch", "--output", "published.json"],
    async () =>
      new Response(dirty, {
        headers: {
          ETag: tag(published),
          "Content-Type": "application/vnd.firstdraft.foundation-plan+json",
        },
      }),
  );
  assert.equal(fetched.status, 0, fetched.stderr);
  const available = await f.invoke(["migrate"], async () =>
    Response.json(preview),
  );
  assert.equal(available.status, 0, available.stderr);
  assert.equal(available.body.local_base.plan_etag, null);
  assert.equal(available.body.local_base.review_id, oldReview);
  const marked = await f.invoke(
    ["migrate", "--record-base", tag(converted), "--review", newReview],
    async () => Response.json(current),
  );
  assert.equal(marked.body.local_base.plan_etag, tag(converted));
  assert.equal(marked.body.local_base.published_plan_etag, null);
  writeFileSync(
    stateFile,
    JSON.stringify({ format: f.state.format, project_id: project }),
  );
  const fresh = await f.invoke(["migrate"], noRequest);
  assert.equal(fresh.body.error, "project_not_pushed");
  assert.match(fresh.body.detail, /existing Project’s planning folder/);
});

test("a preview outside this CLI's migration formats never prepares an apply", async (t) => {
  const f = folder(t);
  for (const wrong of [
    { format: "firstdraft.foundation-plan/9" },
    { profile: "other/1" },
    { previous_format: "unrecognized" },
  ]) {
    const result = await f.invoke(["migrate"], async () =>
      Response.json({ ...preview, ...wrong }),
    );
    assert.equal(result.status, 1);
    assert(!readdirSync(f.dir).includes("plan-migrations"));
  }
});

test("missing, foreign or conflicting receipts and pending publications cannot authorize apply", async (t) => {
  const f = folder(t);
  const noRequest = () => assert.fail("no request");
  const replay = ["migrate", "--apply", token];
  assert.equal((await f.invoke(replay, noRequest)).status, 1);
  const fresh = await f.invoke(["migrate"], async () => Response.json(preview));
  assert.equal(fresh.status, 0, fresh.stderr);
  const file = fresh.body.receipt;
  const original = readFileSync(file, "utf8");
  for (const altered of [
    { ...JSON.parse(original), api_url: "https://unrelated.example" },
    { api_url: origin, preview: { ...preview, project_id: oldReview } },
  ]) {
    writeFileSync(file, JSON.stringify(altered));
    assert.equal((await f.invoke(replay, noRequest)).status, 1);
    assert.equal(
      (await f.invoke(["migrate"], async () => Response.json(preview))).status,
      1,
    );
    assert.equal(readFileSync(file, "utf8"), JSON.stringify(altered));
  }
  writeFileSync(file, original);
  writeFileSync(path.join(f.dir, "sketch-pending.json"), "{}");
  assert.equal((await f.invoke(replay, noRequest)).status, 1);
  assert.equal(
    (await f.invoke(["migrate", "--apply", "invalid"], noRequest)).status,
    2,
  );
});

test("Plan-only current and refused conversions leave every draft in place", async (t) => {
  const f = folder(t);
  rmSync(path.join(f.dir, "sketch-review.json"));
  const planOnly = {
    ...preview,
    previous_review_id: null,
    converted_screen_request_sha256: null,
  };
  const first = await f.invoke(["migrate"], async () =>
    Response.json(planOnly),
  );
  assert.equal(first.body.local_base.review_id, null);
  const result = await f.invoke(
    ["migrate", "--apply", token],
    async (_url, req) => {
      assert.equal(JSON.parse(String(req?.body)).previous_review_id, null);
      return Response.json({
        ...applied,
        previous_review_id: null,
        review_id: null,
      });
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const recorded = await f.invoke(
    ["migrate", "--record-base", tag(converted), "--review", "none"],
    async () => Response.json({ ...current, review_id: null }),
  );
  assert.equal(recorded.body.local_base.review_id, null);
  for (const code of [
    "plan_migration_refused",
    "plan_migration_busy",
    "project_not_found",
  ]) {
    const status = code === "project_not_found" ? 404 : 409;
    const fail = await f.invoke(["migrate"], async () =>
      Response.json(
        { title: "Refused", status, code, detail: "detail" },
        { status, headers: { "Content-Type": "application/problem+json" } },
      ),
    );
    assert.equal(fail.status, 1);
    assert.equal(fail.body.response.code, code);
  }
  const old = await f.invoke(
    ["migrate"],
    async () => new Response("missing", { status: 404 }),
  );
  assert.equal(old.status, 1);
  assert.match(old.body.detail, /supports plan migrate/);
  assert.equal(
    readFileSync(path.join(f.dir, "foundation-plan.json"), "utf8"),
    dirty,
  );
});
