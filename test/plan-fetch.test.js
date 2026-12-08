import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "../src/cli.js";

const id = "01900000-0000-7000-8000-000000000001";
const origin = "https://firstdraft.example";
const source = Buffer.from('{"title":"Piñata"}\r\n');
const sha = createHash("sha256").update(source).digest("hex");
const etag = '"sha256:' + sha + '"';

test("fetch verifies Head, historic and folder-base bytes without changing draft or private state", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "fd-fetch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, ".firstdraft");
  mkdirSync(dir);
  const draft = path.join(dir, "foundation-plan.json");
  const state = path.join(dir, "state.json");
  writeFileSync(draft, "unfinished local edit");
  const saved = JSON.stringify({
    format: "firstdraft.cli-state/1",
    project_id: id,
    api_url: origin,
    foundation_plan_etag: etag,
  });
  writeFileSync(state, saved);
  /** @param {string[]} args @param {typeof fetch} fetchFunction */
  async function invoke(args, fetchFunction) {
    let stdout = "",
      stderr = "";
    const status = await run({
      cwd,
      argv: ["plan", "fetch", ...args],
      apiUrl: origin,
      apiToken: "test",
      env: {},
      fetchFunction,
      stdout: { write: (s) => (stdout += s) },
      stderr: { write: (s) => (stderr += s) },
    });
    return { stdout, stderr, status };
  }
  for (const [i, args] of [[], ["--sha256", sha], ["--base"]].entries()) {
    const output = "source-" + i;
    const result = await invoke(
      [...args, "--output", output],
      async (url, req) => {
        assert.equal(
          new URL(String(url)).pathname,
          "/v1/projects/" + id + "/foundation-plan/source",
        );
        assert.equal(
          new URL(String(url)).searchParams.get("sha256"),
          i === 0 ? null : sha,
        );
        assert.equal(req?.method, "GET");
        return new Response(source, {
          headers: {
            ETag: etag,
            "Content-Type": "application/vnd.firstdraft.foundation-plan+json",
          },
        });
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).etag, etag);
    assert.deepEqual(readFileSync(path.join(cwd, output)), source);
  }
  const noRequest = () => assert.fail("no request");
  for (const name of [draft, state, "source-0", ".firstdraft/absent"]) {
    const result = await invoke(["--output", name], noRequest);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).error, "plan_fetch_failed");
  }
  const invalid = await invoke(
    ["--base", "--sha256", sha, "--output", "x"],
    noRequest,
  );
  assert.equal(invalid.status, 2);
  const bad = await invoke(
    ["--output", "bad"],
    async () =>
      new Response(source, {
        headers: {
          "Content-Type": "application/vnd.firstdraft.foundation-plan+json",
          ETag: '"wrong"',
        },
      }),
  );
  assert.equal(bad.status, 1);
  assert.equal(existsSync(path.join(cwd, "bad")), false);
  assert.equal(readFileSync(draft, "utf8"), "unfinished local edit");
  assert.equal(readFileSync(state, "utf8"), saved);
  assert.deepEqual(readdirSync(dir).sort(), [
    "foundation-plan.json",
    "state.json",
  ]);
});
