import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { run } from "../src/cli.js";

const project_id = "01900000-0000-7000-8000-000000008001";
const request_id = "01900000-0000-7000-8000-000000008002";
const code = "3".repeat(64);
const confirm = ["--confirm", request_id, "--browser-code", code];
const origin = "https://firstdraft.com";
const token = "cli-token-canary";

/** @param {import("node:test").TestContext} t */
function folder(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "firstdraft-browser-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".firstdraft"));
  writeFileSync(
    path.join(cwd, ".firstdraft/state.json"),
    JSON.stringify({
      format: "firstdraft.cli-state/1",
      project_id,
      reserved: true,
      api_url: origin,
    }),
  );
  return cwd;
}

/** @param {string} cwd @param {string[]} args @param {typeof fetch} [fetchFunction] */
async function invoke(
  cwd,
  args,
  fetchFunction = () => assert.fail("Unexpected request"),
) {
  let stdout = "",
    stderr = "";
  const status = await run({
    argv: ["project", "browser", ...args],
    cwd,
    apiToken: token,
    fetchFunction,
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
    env: { XDG_CONFIG_HOME: path.join(cwd, "config") },
  });
  return { status, stdout, stderr };
}

test("browser help and invalid or incomplete pairs never contact the service", async (t) => {
  const cwd = folder(t);
  assert.match((await invoke(cwd, ["--help"])).stdout, /read-only review/);
  for (const args of [
    confirm.slice(0, 2),
    confirm.slice(2),
    [...confirm, "--confirm", request_id],
    ["--confirm", "../other", "--browser-code", code],
    ["--confirm", request_id, "--browser-code", "unsafe"],
    ["--screens"],
  ]) {
    const result = await invoke(cwd, args);
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stderr).error, "invalid_arguments");
  }
});

test("only the CLI sends its token and the browser URL always comes from the pinned origin", async (t) => {
  const cwd = folder(t);
  const file = path.join(cwd, ".firstdraft/state.json");
  const before = readFileSync(file);
  for (const confirmed of [false, true]) {
    const result = await invoke(
      cwd,
      confirmed ? confirm : [],
      async (url, init) => {
        const endpoint =
          origin + "/v1/projects/" + project_id + "/review-sessions";
        assert.equal(
          String(url),
          confirmed ? endpoint + "/" + request_id + "/confirm" : endpoint,
        );
        assert.ok(init);
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        assert.equal(
          new Headers(init.headers).get("authorization"),
          "Bearer " + token,
        );
        assert.deepEqual(
          JSON.parse(String(init.body)),
          confirmed ? { browser_code: code } : {},
        );
        return Response.json(
          {
            project_id,
            request_id,
            confirmed,
            url: "https://untrusted.invalid",
            token,
          },
          { status: confirmed ? 200 : 201 },
        );
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const url =
      origin + "/projects/" + project_id + "/review-sessions/" + request_id;
    assert.deepEqual(JSON.parse(result.stdout), {
      project_id,
      request_id,
      confirmed,
      ...(confirmed ? {} : { url }),
    });
    assert.ok(!result.stderr.includes(token));
    assert.deepEqual(readFileSync(file), before);
  }
});

test("pairing never prints credentials reflected by a problem response", async (t) => {
  const cwd = folder(t);
  for (const [status, problem, error] of /** @type {const} */ ([
    [401, "authentication_required", "authentication_required"],
    [403, "agreement_required", "project_failed"],
    [404, "project_not_found", "project_failed"],
    [409, "review_session_unavailable", "project_failed"],
    [409, token, "project_failed"],
    [429, "rate_limited", "rate_limited"],
  ])) {
    const result = await invoke(cwd, confirm, async () =>
      Response.json(
        { status, code: problem, title: token, detail: code },
        { status, headers: { "content-type": "application/problem+json" } },
      ),
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(token));
    assert.ok(!result.stderr.includes(code));
    const body = JSON.parse(result.stderr);
    assert.equal(body.status, status);
    assert.equal(body.error, error);
    if (problem !== token && status !== 429)
      assert.deepEqual(body.response, { status, code: problem });
    else assert.equal(body.response, undefined);
  }
});

test("foreign, expired and malformed browser requests never confirm a review", async (t) => {
  const cwd = folder(t);
  for (const response of [
    Response.json({ project_id: request_id, request_id, confirmed: true }),
    Response.json({ project_id, request_id: project_id, confirmed: true }),
    Response.json({ project_id, request_id, confirmed: false }),
    new Response("expired", { status: 409 }),
    new Response("no route", { status: 404 }),
  ]) {
    const result = await invoke(cwd, confirm, async () => response);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error, "project_failed");
    assert.ok(!result.stderr.includes(code));
  }
});
