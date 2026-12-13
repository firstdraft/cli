import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import {
  startProject,
  publishRevision as pushPlan,
  reviewedSources,
} from "../src/commands/revision-publish.js";
import { digest, loadSources } from "../src/screen-sources.js";
import { FOUNDATION_PLAN_FORMAT } from "../src/compilation-artifact.js";
import { initializePlan } from "../src/commands/plan-init.js";
import { prepareRootOutput, releaseRootOutput } from "../src/root-output.js";

import { ApiAuthenticationRequiredError } from "../src/api-authentication.js";
import { reviewConflict } from "../src/api-response.js";
import { generateUuidV7 } from "../src/uuid-v7.js";

/** @param {unknown} input @param {object} selection */
function liveTheme(input, selection) {
  const id = String(input).split("/").at(-1);
  return Response.json(
    {
      project: { id, url: "/projects/" + id },
      revision: null,
      head_sha256: null,
      analysis: null,
      ...selection,
    },
    { headers: { "FirstDraft-Screen-Source-Files": "1" } },
  );
}

/** @param {Parameters<typeof pushPlan>[0]} options */
function publishWithTheme(options) {
  return pushPlan({ ...options, screens: true });
}

/** @param {Parameters<typeof publishWithTheme>[0]} options */
function publishRevision(options) {
  return publishWithTheme({
    ...options,
    fetchFunction: (input, request) =>
      request?.method === "GET"
        ? Promise.resolve(liveTheme(input, { overrides: null, web_theme: {} }))
        : options.fetchFunction(input, request),
  });
}

const apiUrl = "https://firstdraft.test";
/** @param {import("node:test").TestContext} t */
function directory(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "firstdraft-screens-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
/** @param {string} cwd */
function draw(cwd) {
  const screensDirectory = path.join(cwd, "screens");
  mkdirSync(screensDirectory);
  writeFileSync(
    path.join(screensDirectory, "board.json"),
    JSON.stringify({
      assets: ["theme.css"],
      screens: [
        {
          id: "ballot",
          name: "Guest ballot",
          source: "ballot.html",
          sample_keys: [],
          plan_subjects: [],
        },
      ],
    }),
  );
  writeFileSync(
    path.join(screensDirectory, "theme.css"),
    "button{margin-top:900px} @media(max-width:500px){button{margin-top:1100px}}",
  );
  writeFileSync(
    path.join(screensDirectory, "ballot.html"),
    '<!DOCTYPE html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="theme.css"><button data-screen-key="submit" data-plan-pointer="/application/name">Submit</button><img alt="avatar"><span data-screen-key="cafe">Café — Mira’s pick</span>',
  );
}

test("a reserved Project survives a lost start, Plan init and an ambiguous review publication", async (t) => {
  const cwd = directory(t);
  const opts = { cwd, apiUrl };
  await assert.rejects(
    startProject({
      ...opts,
      hasTokenFor: () => false,
      fetchFunction: async () => assert.fail("wrong origin requested"),
    }),
    ApiAuthenticationRequiredError,
  );
  assert(!existsSync(path.join(cwd, ".firstdraft")));
  await assert.rejects(
    startProject({
      ...opts,
      fetchFunction: async () => {
        throw Error("disconnect");
      },
    }),
  );
  const stateFile = path.join(cwd, ".firstdraft", "state.json");
  const original = JSON.parse(readFileSync(stateFile, "utf8"));
  assert(!existsSync(path.join(cwd, ".firstdraft", "foundation-plan.json")));
  const result = await startProject({
    ...opts,
    fetchFunction: async (input) => {
      assert.equal(
        String(input),
        apiUrl + "/v1/projects/" + original.project_id,
      );
      return Response.json({
        project: {
          id: original.project_id,
          url: "/projects/" + original.project_id,
        },
      });
    },
  });
  assert.equal(result.project.url, apiUrl + "/projects/" + original.project_id);
  const init = {
    cwd,
    applicationKey: "award_pool",
    name: "Awards",
    projectId: generateUuidV7(),
  };
  initializePlan(init);
  assert.throws(() => initializePlan(init));
  assert.equal(
    JSON.parse(readFileSync(stateFile, "utf8")).project_id,
    original.project_id,
  );
  assert.throws(
    () => reviewedSources(cwd, generateUuidV7()),
    /matching local Screen review receipt/,
  );
  if (process.platform !== "win32") {
    const adoption = prepareRootOutput({ root: cwd });
    try {
      await assert.rejects(
        pushPlan({
          ...opts,
          fetchFunction: async () => assert.fail("push overlapped adoption"),
        }),
        /Another command is updating/,
      );
      await assert.rejects(
        publishRevision({
          ...opts,
          fetchFunction: async () =>
            assert.fail("publication overlapped adoption"),
        }),
        /Another command is updating/,
      );
    } finally {
      releaseRootOutput(adoption);
    }
  }
  draw(cwd);
  for (const status of [400, 401, 403, 404, 410, 415, 429]) {
    let captures = 0;
    const screen = path.join(cwd, "screens", "ballot.html");
    const sourceBefore = readFileSync(screen, "utf8");
    for (const expectedSource of [sourceBefore, sourceBefore + "\n"]) {
      writeFileSync(screen, expectedSource);
      await assert.rejects(
        publishRevision({
          ...opts,
          fetchFunction: async (_url, req) => {
            captures++;
            const manifest = JSON.parse(String(req?.body)).manifest;
            const html = manifest.files.find(
              (/** @type {any} */ f) => f.path === "ballot.html",
            );
            assert.equal(
              Buffer.from(html.bytes_base64, "base64").toString(),
              expectedSource,
            );
            return new Response(null, { status });
          },
        }),
        /declined/,
      );
    }
    assert.equal(captures, 2);
  }
  await assert.rejects(
    publishRevision({
      ...opts,
      hasTokenFor: () => false,
      fetchFunction: async () => assert.fail("wrong origin requested"),
    }),
    ApiAuthenticationRequiredError,
  );
  assert(!existsSync(path.join(cwd, ".firstdraft", "screen-pending.json")));
  await assert.rejects(
    publishRevision({
      ...opts,
      fetchFunction: async () => {
        throw Error("invalid review response lost");
      },
    }),
  );
  await assert.rejects(
    publishRevision({
      ...opts,
      fetchFunction: async () =>
        Response.json(
          {
            title: "Invalid screen review",
            status: 422,
            code: "invalid_screen_review",
            detail: "Unknown Plan reference",
          },
          {
            status: 422,
            headers: { "Content-Type": "application/problem+json" },
          },
        ),
    }),
    /declined/,
  );
  assert(!existsSync(path.join(cwd, ".firstdraft", "screen-pending.json")));
  let sent = "";
  await assert.rejects(
    publishRevision({
      ...opts,
      fetchFunction: async (_input, request) => {
        sent = String(request?.body);
        throw Error("response lost");
      },
    }),
  );
  for (const status of [401, 403, 404, 429]) {
    await assert.rejects(
      publishRevision({
        ...opts,
        fetchFunction: async (_input, request) => {
          assert.equal(request?.body, sent);
          return new Response(null, { status });
        },
      }),
      /declined/,
    );
    assert(existsSync(path.join(cwd, ".firstdraft", "screen-pending.json")));
  }
  /** @type {typeof fetch} */
  const accepted = async (input, request) => {
    assert.equal(String(request?.body), sent);
    const { manifest, previous_revision_id, expected_plan_sha256 } =
      JSON.parse(sent);
    assert.equal(previous_revision_id, null);
    assert.equal(expected_plan_sha256, null);
    return Response.json(
      {
        project: {
          id: original.project_id,
          url: "/projects/" + original.project_id,
        },
        revision: {
          has_screens: true,
          id: String(input).split("/").at(-1),
          plan_sha256: manifest.plan_sha256,
        },
        foundation_plan: { source_sha256: manifest.plan_sha256 },
      },
      {
        status: 201,
        headers: { etag: '"sha256:' + manifest.plan_sha256 + '"' },
      },
    );
  };
  let releaseDelayedResponse = () => {};
  const delayedResponse = new Promise((resolve) => {
    releaseDelayedResponse = () => resolve(undefined);
  });
  let markInFlight = () => {};
  const inFlight = new Promise((resolve) => {
    markInFlight = () => resolve(undefined);
  });
  const delayed = publishRevision({
    ...opts,
    fetchFunction: async (input, request) => {
      const response = await accepted(input, request);
      markInFlight();
      await delayedResponse;
      return response;
    },
  });
  await inFlight;
  if (process.platform !== "win32")
    assert.throws(() => prepareRootOutput({ root: cwd }), {
      reason: "root_busy",
    });

  await assert.rejects(
    publishRevision({
      ...opts,
      fetchFunction: async () => assert.fail("busy retry sent a request"),
    }),
    /Another command is updating/,
  );
  releaseDelayedResponse();
  const review = await delayed;
  const files = reviewedSources(cwd, review.revision.id);
  // Pilot checkouts have only the current receipt when upgraded.
  rmSync(
    path.join(
      cwd,
      ".firstdraft",
      "screen-reviews",
      review.revision.id + ".json",
    ),
  );
  assert(files?.files.has("theme.css"));
  assert.throws(() => reviewedSources(cwd, generateUuidV7()));
  assert.throws(
    () => reviewedSources(cwd, generateUuidV7(), true),
    /Restore the local receipt/,
  );
  writeFileSync(
    path.join(cwd, "screens", "theme.css"),
    "body{color:darkgreen}",
  );
  assert.throws(() => reviewedSources(cwd, review.revision.id), /changed/);
  await assert.rejects(
    publishRevision({
      ...opts,
      fetchFunction: async (_input, request) => {
        const draft = JSON.parse(String(request?.body));
        assert.equal(draft.previous_revision_id, review.revision.id);
        assert.equal(draft.expected_plan_sha256, review.revision.plan_sha256);
        return Response.json(
          { code: "screen_review_conflict" },
          { status: 409 },
        );
      },
    }),
    /declined/,
  );
  const latestId = generateUuidV7();
  const latestHead = "1".repeat(64);
  const rebase = { ...opts, after: latestId, head: latestHead };
  await assert.rejects(
    publishRevision({
      ...rebase,
      fetchFunction: async () => {
        throw Error("lost rebase response");
      },
    }),
  );
  await assert.rejects(
    publishRevision({
      ...rebase,
      after: generateUuidV7(),
      fetchFunction: accepted,
    }),
    /different inputs or preconditions/,
  );
  const theme = path.join(cwd, "screens", "theme.css");
  const currentTheme = readFileSync(theme);
  writeFileSync(theme, "button{color:blue}");
  const replacement = await publishRevision({
    ...opts,
    after: latestId,
    head: latestHead,
    fetchFunction: async (input, request) => {
      const draft = JSON.parse(String(request?.body));
      assert.equal(draft.previous_revision_id, latestId);
      assert.equal(draft.expected_plan_sha256, latestHead);
      const id = String(input).split("/").at(-1);
      return Response.json(
        {
          project: {
            id: original.project_id,
            url: "/projects/" + original.project_id,
          },
          revision: {
            has_screens: true,
            id,
            plan_sha256: draft.manifest.plan_sha256,
          },
          foundation_plan: { source_sha256: draft.manifest.plan_sha256 },
        },
        { headers: { etag: '"sha256:' + draft.manifest.plan_sha256 + '"' } },
      );
    },
  });
  assert.match(
    replacement.next_step ?? "",
    /Run firstdraft revision publish again/,
  );
  const approvedTheme = files?.files.get("theme.css");
  assert(approvedTheme);
  writeFileSync(theme, approvedTheme);
  assert(reviewedSources(cwd, review.revision.id, true));
  assert.throws(() => reviewedSources(cwd, review.revision.id));
  writeFileSync(theme, currentTheme);
  assert(reviewedSources(cwd, replacement.revision.id));
  const planPath = path.join(cwd, ".firstdraft", "foundation-plan.json");
  const source = readFileSync(planPath);
  const nextSource = Buffer.concat([source, Buffer.from(" ")]);
  const newHead = digest(nextSource);
  await publishRevision({
    ...opts,
    fetchFunction: async (input) => {
      writeFileSync(planPath, nextSource);
      await assert.rejects(
        pushPlan({
          ...opts,
          fetchFunction: async () => assert.fail("busy push sent a request"),
        }),
        /Another command is updating/,
      );
      return Response.json(
        {
          project: {
            id: original.project_id,
            url: "/projects/" + original.project_id,
          },
          revision: {
            has_screens: true,
            id: String(input).split("/").at(-1),
            plan_sha256: digest(source),
          },
          foundation_plan: { source_sha256: digest(source) },
        },
        { headers: { etag: '"sha256:' + digest(source) + '"' } },
      );
    },
  });
  assert.equal(
    JSON.parse(readFileSync(stateFile, "utf8")).foundation_plan_etag,
    '"sha256:' + digest(source) + '"',
  );
  await pushPlan({
    ...opts,
    fetchFunction: async (input, init) => {
      if (init?.method === "GET")
        return liveTheme(input, { web_theme: {}, overrides: null });
      await assert.rejects(
        publishRevision({
          ...opts,
          fetchFunction: async () =>
            assert.fail("busy publication sent a request"),
          after: replacement.revision.id,
          head: newHead,
        }),
        /Another command is updating/,
      );
      return Response.json(
        {
          project: {
            id: original.project_id,
            url: "/projects/" + original.project_id,
          },
          revision: {
            id: String(input).split("/").at(-1),
            has_screens: true,
            plan_sha256: newHead,
          },
          foundation_plan: { format: "test", source_sha256: newHead },
          diagnostics: [],
        },
        { headers: { etag: '"sha256:' + newHead + '"' } },
      );
    },
  });
  assert.equal(
    JSON.parse(readFileSync(stateFile, "utf8")).foundation_plan_etag,
    '"sha256:' + newHead + '"',
  );
  writeFileSync(planPath, Buffer.from([0x22, 0xff, 0x22]));
  await assert.rejects(
    publishRevision({
      ...opts,
      fetchFunction: accepted,
    }),
    /UTF-8/,
  );
  assert(!existsSync(path.join(cwd, ".firstdraft", "screen-pending.json")));
});

test("review conflicts preserve both service preconditions, including an empty Head", () => {
  for (const [status, code] of /** @type {const} */ ([
    [409, "screen_review_conflict"],
    [412, "screen_review_changed"],
  ])) {
    for (const current_review of [
      null,
      { id: generateUuidV7(), plan_sha256: "2".repeat(64) },
    ]) {
      const body = {
        status,
        code,
        detail: "Reopen the Project.",
        current_review,
        head_sha256: current_review?.plan_sha256 ?? null,
      };
      const response = Response.json(body, {
        status,
        headers: { "Content-Type": "application/problem+json" },
      });
      assert.deepEqual(reviewConflict(response, body), body);
      const versioned = {
        ...body,
        head_graph_version: current_review ? 4 : 0,
        current_review: current_review && {
          ...current_review,
          graph_version: 2,
        },
      };
      assert.deepEqual(reviewConflict(response, versioned), versioned);
      assert.deepEqual(
        reviewConflict(response, {
          ...versioned,
          head_graph_version: -1,
          current_review: current_review && {
            ...current_review,
            graph_version: "bad",
          },
        }),
        body,
      );
      assert.equal(
        reviewConflict(response, { ...body, head_sha256: "invalid" }),
        null,
      );
    }
  }
});

test("a selected theme reaches the Plan and the replayed revision", async (t) => {
  const cwd = directory(t);
  const projectId = generateUuidV7();
  await startProject({
    cwd,
    apiUrl,
    fetchFunction: async (input) => {
      const id = String(input).split("/").at(-1);
      return Response.json({ project: { id, url: "/projects/" + id } });
    },
  });
  initializePlan({
    cwd,
    projectId,
    applicationKey: "ballot",
    name: "Ballot",
  });
  draw(cwd);
  const planFile = path.join(cwd, ".firstdraft", "foundation-plan.json");
  const preset = { brand: "lake", typography: "serif", corners: "soft" };
  const font = readFileSync(
    new URL("./fixtures/triangle.woff2", import.meta.url),
  );
  const boardFile = path.join(cwd, "screens", "board.json");
  const board = JSON.parse(readFileSync(boardFile, "utf8"));
  board.assets.push("triangle.woff2");
  writeFileSync(boardFile, JSON.stringify(board));
  writeFileSync(path.join(cwd, "screens", "triangle.woff2"), font);
  const overrides = {
    light: { "--primary": "#123456" },
    dark: {},
    shared: {},
  };
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  plan.application.appearance = { web_theme: preset };
  const sample = '"sample": 9007199254740993,';
  writeFileSync(planFile, JSON.stringify(plan).replace("{", "{" + sample));
  /** @type {(string|undefined)[]} */
  const calls = [];
  let authorizedId = "";
  let previousBody = "";
  /** @type {typeof fetch} */
  const fetchFunction = async (input, request) => {
    const url = new URL(String(input));
    calls.push(request?.method);
    if (request?.method === "GET") {
      authorizedId = url.pathname.split("/")[3] ?? "";
      assert.equal(request.body, undefined);
      return liveTheme(input, {
        overrides,
        web_theme: { ...preset, brand: "berry" },
      });
    }
    const source = String(request?.body);
    const body = JSON.parse(source);
    const digestValue = digest(body.plan_source);
    assert.deepEqual(
      JSON.parse(readFileSync(planFile, "utf8")).application.appearance
        .web_theme,
      preset,
    );
    assert(body.plan_source.includes(sample));
    assert.equal(JSON.parse(body.plan_source).format, FOUNDATION_PLAN_FORMAT);
    assert.deepEqual(
      JSON.parse(body.plan_source).application.appearance.web_theme,
      { ...preset, overrides },
    );
    assert.equal(body.manifest.plan_sha256, digestValue);
    const html = readFileSync(path.join(cwd, "screens", "ballot.html"));
    const css = readFileSync(path.join(cwd, "screens", "theme.css"));
    assert.deepEqual(body.manifest, {
      version: 4,
      plan_sha256: digestValue,
      screens: [
        {
          id: "ballot",
          name: "Guest ballot",
          source: "ballot.html",
          source_sha256: digest(html),
          sample_keys: [],
          plan_subjects: [],
        },
      ],
      files: [
        {
          path: "theme.css",
          sha256: digest(css),
          bytes_base64: css.toString("base64"),
        },
        {
          path: "triangle.woff2",
          sha256: digest(font),
          bytes_base64: font.toString("base64"),
        },
        {
          path: "ballot.html",
          sha256: digest(html),
          bytes_base64: html.toString("base64"),
        },
      ],
    });
    if (!previousBody) {
      previousBody = source;
      throw Error("lost publication response");
    }
    assert.equal(source, previousBody);
    return Response.json(
      {
        project: { id: authorizedId, url: "/projects/" + authorizedId },
        revision: {
          has_screens: true,
          id: url.pathname.split("/").at(-1),
          plan_sha256: digestValue,
        },
        foundation_plan: { source_sha256: digestValue },
      },
      { headers: { etag: '"sha256:' + digestValue + '"' } },
    );
  };
  await assert.rejects(
    publishWithTheme({ cwd, apiUrl, fetchFunction }),
    /request failed/,
  );
  const result = await publishWithTheme({
    cwd,
    apiUrl,
    fetchFunction,
  });
  assert.deepEqual(calls, ["GET", "PUT", "PUT"]);
  assert.equal(
    reviewedSources(cwd, result.revision.id)?.planSha256,
    digest(readFileSync(planFile)),
  );
});

test("a concurrent edit during publication survives and no publication is sent", async (t) => {
  const cwd = directory(t);
  const projectId = generateUuidV7();
  await startProject({
    cwd,
    apiUrl,
    fetchFunction: async (input) => {
      const id = String(input).split("/").at(-1);
      return Response.json({ project: { id, url: "/projects/" + id } });
    },
  });
  initializePlan({ cwd, projectId, applicationKey: "ballot", name: "Ballot" });
  draw(cwd);
  const file = path.join(cwd, ".firstdraft", "foundation-plan.json");
  const edited = readFileSync(file, "utf8") + "\n";
  await assert.rejects(
    publishWithTheme({
      cwd,
      apiUrl,
      fetchFunction: async (input, init) => {
        assert.equal(init?.method, "GET");
        writeFileSync(file, edited);
        return liveTheme(input, {
          overrides: { light: {}, dark: {}, shared: {} },
          web_theme: { brand: "lake", typography: "serif", corners: "soft" },
          stylesheet: "body{color:black}",
          fonts: [],
        });
      },
    }),
    /changed during publication/,
  );
  assert.equal(readFileSync(file, "utf8"), edited);
  assert.equal(
    existsSync(path.join(cwd, ".firstdraft", "screen-pending.json")),
    false,
  );
});

test("a pushed Plan-only Project publishes its first screen against its pinned Head", async (t) => {
  const cwd = directory(t);
  const projectId = generateUuidV7();
  initializePlan({
    cwd,
    projectId,
    applicationKey: "reading",
    name: "Reading group",
  });
  const source = readFileSync(
    path.join(cwd, ".firstdraft", "foundation-plan.json"),
  );
  const head = digest(source);
  const etag = '"sha256:' + head + '"';
  const opts = { cwd, apiUrl };
  const initial = await pushPlan({
    ...opts,
    fetchFunction: async (input) =>
      Response.json(
        {
          project: { id: projectId, url: "/projects/" + projectId },
          revision: {
            id: String(input).split("/").at(-1),
            plan_sha256: head,
            has_screens: false,
          },
          foundation_plan: { source_sha256: head },
        },
        { status: 201, headers: { etag } },
      ),
  });
  draw(cwd);
  const result = await publishWithTheme({
    cwd,
    fetchFunction: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, apiUrl);
      if (init?.method === "GET")
        return liveTheme(input, {
          web_theme: {},
          overrides: { light: {}, dark: {}, shared: {} },
          stylesheet: "body{color:black}",
          fonts: [],
        });
      const req = JSON.parse(String(init?.body));
      assert.deepEqual(
        JSON.parse(req.plan_source).application.appearance.web_theme,
        { overrides: { light: {}, dark: {}, shared: {} } },
      );
      assert.equal(req.previous_revision_id, initial.revision.id);
      assert.equal(req.expected_plan_sha256, head);
      await assert.rejects(
        pushPlan({
          ...opts,
          fetchFunction: () =>
            assert.fail("push overlapped first screen publication"),
        }),
        /Another command is updating/,
      );
      const sha = req.manifest.plan_sha256;
      assert.notEqual(sha, head);
      return Response.json(
        {
          project: { id: projectId, url: "/projects/" + projectId },
          revision: {
            has_screens: true,
            id: url.pathname.split("/").at(-1),
            plan_sha256: sha,
          },
          foundation_plan: { source_sha256: sha },
        },
        { status: 201, headers: { etag: '"sha256:' + sha + '"' } },
      );
    },
  });
  assert.equal(
    reviewedSources(cwd, result.revision.id)?.planSha256,
    result.revision.plan_sha256,
  );
});

test("a refused themed publication preserves the authored Plan when the owner clears the selection", async (t) => {
  const cwd = directory(t);
  let projectId = "";
  await startProject({
    cwd,
    apiUrl,
    fetchFunction: async (input) => {
      projectId = String(input).split("/").at(-1) ?? "";
      return Response.json({
        project: { id: projectId, url: "/projects/" + projectId },
      });
    },
  });
  initializePlan({
    cwd,
    projectId,
    name: "Reading",
    applicationKey: "reading",
  });
  draw(cwd);
  const file = path.join(cwd, ".firstdraft", "foundation-plan.json");
  const authored = readFileSync(file, "utf8");
  let selected = true;
  /** @type {typeof fetch} */
  const fetchFunction = async (input, init) => {
    if (init?.method === "GET")
      return liveTheme(input, {
        web_theme: { brand: "lake", typography: "sans", corners: "soft" },
        overrides: selected ? { light: {}, dark: {}, shared: {} } : null,
        stylesheet: "body{color:black}",
        fonts: [],
      });
    const { plan_source } = JSON.parse(String(init?.body));
    if (selected) {
      assert.notEqual(plan_source, authored);
      return new Response(null, { status: 413 });
    }
    assert.equal(plan_source, authored);
    const sha = digest(authored);
    return Response.json(
      {
        project: { id: projectId, url: "/projects/" + projectId },
        revision: {
          has_screens: true,
          id: String(input).split("/").at(-1),
          plan_sha256: sha,
        },
        foundation_plan: { source_sha256: sha },
      },
      { headers: { etag: '"sha256:' + sha + '"' } },
    );
  };
  const options = { cwd, apiUrl, fetchFunction };
  await assert.rejects(publishWithTheme(options), /declined/);
  assert.equal(readFileSync(file, "utf8"), authored);
  assert.equal(
    existsSync(path.join(cwd, ".firstdraft", "screen-pending.json")),
    false,
  );
  selected = false;
  const review = await publishWithTheme(options);
  assert(reviewedSources(cwd, review.revision.id));
});

test("a service stop after reading theme selection prevents publication journaling", async (t) => {
  const cwd = directory(t);
  let projectId = "";
  await startProject({
    cwd,
    apiUrl,
    fetchFunction: async (input) => {
      projectId = String(input).split("/").at(-1) ?? "";
      return Response.json({
        project: { id: projectId, url: "/projects/" + projectId },
      });
    },
  });
  initializePlan({
    cwd,
    projectId,
    name: "Reading",
    applicationKey: "reading",
  });
  await assert.rejects(
    publishWithTheme({
      cwd,
      apiUrl,
      throwIfStopped: () => {
        throw Error("service stopped");
      },
      fetchFunction: async (input, init) => {
        assert.equal(init?.method, "GET");
        return liveTheme(input, { overrides: null, web_theme: {} });
      },
    }),
    /service stopped/,
  );
  assert.equal(
    existsSync(path.join(cwd, ".firstdraft", "screen-pending.json")),
    false,
  );
});

test("publication returns the accepted theme for reconciliation when an editor changes the working Plan during the PUT", async (t) => {
  const cwd = directory(t);
  let projectId = "";
  await startProject({
    cwd,
    apiUrl,
    fetchFunction: async (input) => {
      projectId = String(input).split("/").at(-1) ?? "";
      return Response.json({
        project: { id: projectId, url: "/projects/" + projectId },
      });
    },
  });
  initializePlan({
    cwd,
    projectId,
    name: "Reading",
    applicationKey: "reading",
  });
  draw(cwd);
  const file = path.join(cwd, ".firstdraft", "foundation-plan.json");
  const updated = readFileSync(file, "utf8").replace(
    '"Reading"',
    '"My own title"',
  );
  const overrides = { light: { "--primary": "#123456" }, dark: {}, shared: {} };
  const result = await publishWithTheme({
    cwd,
    apiUrl,
    fetchFunction: async (input, init) => {
      if (init?.method === "GET")
        return liveTheme(input, {
          web_theme: {},
          overrides,
          stylesheet: "body{color:#123456}",
          fonts: [],
        });
      const sha = JSON.parse(String(init?.body)).manifest.plan_sha256;
      writeFileSync(file, updated);
      return Response.json(
        {
          project: { id: projectId, url: "/projects/" + projectId },
          revision: {
            has_screens: true,
            id: String(input).split("/").at(-1),
            plan_sha256: sha,
          },
          foundation_plan: { source_sha256: sha },
        },
        { headers: { etag: '"sha256:' + sha + '"' } },
      );
    },
  });
  assert.equal(readFileSync(file, "utf8"), updated);
  assert.match(result.next_step ?? "", /published_web_theme/);
  assert.deepEqual(result.published_web_theme, { overrides });
});

test("publication rejects ambiguous paths, HTML outside the screen list, unsupported resources and oversized bundles", (t) => {
  const cwd = directory(t);
  draw(cwd);
  const file = path.join(cwd, "screens", "board.json");
  const original = JSON.parse(readFileSync(file, "utf8"));
  for (const [board, message] of /** @type {const} */ ([
    [
      {
        ...original,
        screens: [...original.screens, { ...original.screens[0], id: "other" }],
      },
      /exactly once/,
    ],
    [{ ...original, assets: ["theme.css", "THEME.CSS"] }, /exactly once/],
    [{ ...original, assets: ["other.html"] }, /HTML file as a screen/],
    [{ ...original, assets: ["script.js"] }, /images or WOFF2/],
    [
      {
        ...original,
        assets: Array.from({ length: 512 }, (_, i) => i + ".css"),
      },
      /at most 512/,
    ],
  ])) {
    writeFileSync(file, JSON.stringify(board));
    assert.throws(() => loadSources(cwd, true), message);
  }
  writeFileSync(file, JSON.stringify(original));
  writeFileSync(
    path.join(cwd, "screens", "theme.css"),
    Buffer.alloc(18 * 1024 * 1024),
  );
  assert.throws(() => loadSources(cwd, true), /exceeds 24 MiB/);
});

test("retry sends persisted version 1 through 3 requests byte for byte with their original IDs", async (t) => {
  const cwd = directory(t);
  const { project } = await startProject({
    cwd,
    apiUrl,
    fetchFunction: async (input) => {
      const id = String(input).split("/").at(-1);
      return Response.json({ project: { id, url: "/projects/" + id } });
    },
  });
  initializePlan({
    cwd,
    projectId: project.id,
    applicationKey: "reading",
    name: "Reading",
  });
  draw(cwd);
  const plan_source = readFileSync(
    path.join(cwd, ".firstdraft", "foundation-plan.json"),
    "utf8",
  );
  const sha = digest(plan_source);
  const files = Object.fromEntries(
    [...loadSources(cwd).files].map(([name, bytes]) => [name, digest(bytes)]),
  );
  for (const version of [1, 2, 3]) {
    const id = generateUuidV7();
    const body = JSON.stringify(
      {
        plan_source,
        manifest: { version, plan_sha256: sha, screens: [] },
        previous_revision_id: null,
        expected_plan_sha256: null,
      },
      null,
      2,
    );
    writeFileSync(
      path.join(cwd, ".firstdraft", "screen-pending.json"),
      JSON.stringify({ id, files, body }),
    );
    const result = await publishWithTheme({
      cwd,
      apiUrl,
      fetchFunction: async (input, init) => {
        assert.equal(init?.method, "PUT");
        assert.equal(init.body, body);
        assert(String(input).endsWith("/" + id));
        return Response.json(
          {
            project: { id: project.id, url: "/projects/" + project.id },
            revision: { has_screens: true, id, plan_sha256: sha },
            foundation_plan: { source_sha256: sha },
          },
          { headers: { etag: '"sha256:' + sha + '"' } },
        );
      },
    });
    assert.equal(result.revision.id, id);
    assert(reviewedSources(cwd, id, true)?.files.has("board.json"));
  }
});

test("a service without live screen support leaves the Plan untouched and creates no pending publication", async (t) => {
  const cwd = directory(t);
  const { project } = await startProject({
    cwd,
    apiUrl,
    fetchFunction: async (input) => {
      const id = String(input).split("/").at(-1);
      return Response.json({ project: { id, url: "/projects/" + id } });
    },
  });
  initializePlan({
    cwd,
    projectId: project.id,
    applicationKey: "reading",
    name: "Reading",
  });
  const file = path.join(cwd, ".firstdraft", "foundation-plan.json");
  const authored = readFileSync(file);
  for (const response of [
    new Response(null, { status: 404 }),
    Response.json(
      { overrides: {}, web_theme: {} },
      { headers: { "FirstDraft-Screen-Manifest-Version": "2" } },
    ),
  ]) {
    await assert.rejects(
      publishWithTheme({
        cwd,
        apiUrl,
        fetchFunction: async (input, init) => {
          assert.equal(init?.method, "GET");
          return response;
        },
      }),
      /Update the First Draft service/,
    );
    assert.deepEqual(readFileSync(file), authored);
    assert(!existsSync(path.join(cwd, ".firstdraft", "screen-pending.json")));
  }
});

test("the first Screens publication uses the last CLI 0.12.x receipt as its revision precondition", async (t) => {
  const cwd = directory(t);
  const projectId = generateUuidV7();
  initializePlan({ cwd, projectId, applicationKey: "my_app", name: "My app" });
  const dir = path.join(cwd, ".firstdraft"),
    legacyReview = generateUuidV7(),
    head = "a".repeat(64);
  writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({
      format: "firstdraft.cli-state/1",
      project_id: projectId,
      api_url: apiUrl,
      foundation_plan_etag: '"sha256:' + head + '"',
    }),
  );
  writeFileSync(
    path.join(dir, "sketch-review.json"),
    JSON.stringify({
      id: legacyReview,
      plan_sha256: head,
      files: { "board.json": digest("{}") },
    }),
  );
  draw(cwd);
  await assert.rejects(
    publishRevision({
      cwd,
      apiUrl,
      fetchFunction: async (input, request) => {
        assert.match(String(input), /revisions\//);
        const body = JSON.parse(String(request?.body));
        assert.equal(body.previous_revision_id, legacyReview);
        assert.equal(body.expected_plan_sha256, head);
        return Response.json(
          {
            title: "Conflict",
            status: 409,
            code: "screen_review_conflict",
            detail: "The current review changed.",
            current_review: null,
            head_sha256: head,
          },
          {
            status: 409,
            headers: { "content-type": "application/problem+json" },
          },
        );
      },
    }),
    /declined/,
  );
  assert(existsSync(path.join(dir, "sketch-review.json")));
  assert(!existsSync(path.join(dir, "screen-review.json")));
  assert(!existsSync(path.join(dir, "screen-pending.json")));
});

test("replaying a migrated publication preserves a later local review even when the Plan digest repeats", async (t) => {
  const cwd = directory(t),
    dir = path.join(cwd, ".firstdraft");
  const id = generateUuidV7();
  initializePlan({
    cwd,
    projectId: id,
    applicationKey: "ballot",
    name: "Ballot",
  });
  draw(cwd);
  const source = readFileSync(path.join(dir, "foundation-plan.json"));
  const sha = digest(source),
    etag = '"sha256:' + sha + '"';
  const originalReview = generateUuidV7(),
    migratedReview = generateUuidV7(),
    laterReview = generateUuidV7();
  writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({
      format: "firstdraft.cli-state/1",
      api_url: apiUrl,
      project_id: id,
      foundation_plan_etag: etag,
    }),
  );
  const legacy = { id: originalReview, plan_sha256: sha, files: {} };
  writeFileSync(path.join(dir, "sketch-review.json"), JSON.stringify(legacy));
  writeFileSync(
    path.join(dir, "reconciled-base.json"),
    JSON.stringify({
      api_url: apiUrl,
      project_id: id,
      plan_etag: etag,
      review_id: migratedReview,
      published_plan_etag: etag,
      published_review_id: originalReview,
    }),
  );
  await assert.rejects(
    publishRevision({
      cwd,
      apiUrl,
      after: migratedReview,
      head: sha,
      fetchFunction: async () => {
        throw new Error("lost acknowledgement");
      },
    }),
  );
  const latest = { ...legacy, id: laterReview };
  writeFileSync(path.join(dir, "screen-review.json"), JSON.stringify(latest));
  const stateBefore = readFileSync(path.join(dir, "state.json"));
  const result = await publishRevision({
    cwd,
    apiUrl,
    fetchFunction: async (input, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.previous_revision_id, migratedReview);
      return Response.json(
        {
          project: { id, url: "/projects/" + id },
          revision: {
            has_screens: true,
            id: String(input).split("/").at(-1),
            plan_sha256: sha,
          },
          foundation_plan: { source_sha256: sha },
        },
        { headers: { etag } },
      );
    },
  });
  assert.match(result.next_step ?? "", /newer Revision/);
  assert.equal(
    readFileSync(path.join(dir, "screen-review.json"), "utf8"),
    JSON.stringify(latest),
  );
  assert.deepEqual(readFileSync(path.join(dir, "state.json")), stateBefore);
  assert(
    existsSync(path.join(dir, "screen-reviews", result.revision.id + ".json")),
  );
});

test("a 0.13.1 pending --after replay advances the folder's older receipt", async (t) => {
  const cwd = directory(t),
    dir = path.join(cwd, ".firstdraft");
  const id = generateUuidV7(),
    localId = generateUuidV7(),
    hostedId = generateUuidV7();
  initializePlan({
    cwd,
    projectId: id,
    applicationKey: "ballot",
    name: "Ballot",
  });
  draw(cwd);
  const sha = digest(readFileSync(path.join(dir, "foundation-plan.json")));
  const previousHead = "1".repeat(64);
  writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({
      format: "firstdraft.cli-state/1",
      api_url: apiUrl,
      project_id: id,
      foundation_plan_etag: '"sha256:' + previousHead + '"',
    }),
  );
  writeFileSync(
    path.join(dir, "screen-review.json"),
    JSON.stringify({ id: localId, plan_sha256: previousHead, files: {} }),
  );
  await assert.rejects(
    publishRevision({
      cwd,
      apiUrl,
      after: hostedId,
      head: previousHead,
      fetchFunction: async () => {
        throw new Error("lost response");
      },
    }),
  );
  const journal = path.join(dir, "screen-pending.json");
  const pending = JSON.parse(readFileSync(journal, "utf8"));
  delete pending.local_review_id;
  writeFileSync(journal, JSON.stringify(pending));
  const replay = await publishRevision({
    cwd,
    apiUrl,
    fetchFunction: async (input, init) => {
      assert.equal(String(input).split("/").at(-1), pending.id);
      const request = JSON.parse(String(init?.body));
      assert.equal(request.previous_revision_id, hostedId);
      return Response.json(
        {
          project: { id, url: "/projects/" + id },
          revision: { has_screens: true, id: pending.id, plan_sha256: sha },
          foundation_plan: { source_sha256: sha },
        },
        { headers: { etag: '"sha256:' + sha + '"' } },
      );
    },
  });
  assert.equal(replay.next_step, undefined);
  assert.equal(
    JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8"))
      .foundation_plan_etag,
    '"sha256:' + sha + '"',
  );
  assert.equal(
    JSON.parse(readFileSync(path.join(dir, "screen-review.json"), "utf8")).id,
    pending.id,
  );
  assert(reviewedSources(cwd, pending.id));
  assert(existsSync(path.join(dir, "screen-reviews", localId + ".json")));
});

test("an offline Plan reserves its own stable URL only when first publishing the declared Screens", async (t) => {
  const cwd = directory(t);
  const id = generateUuidV7();
  initializePlan({ cwd, projectId: id, applicationKey: "app", name: "App" });
  draw(cwd);
  const project = { id, url: "/projects/" + id };
  const endpoint = apiUrl + "/v1/projects/" + id;
  /** @type {string[]} */
  const calls = [];
  const initial = await pushPlan({
    cwd,
    apiUrl,
    screens: true,
    fetchFunction: async (input, init) => {
      calls.push(init?.method + " " + String(input));
      if (String(input) === endpoint)
        return init?.method === "PUT"
          ? Response.json({ project }, { status: 201 })
          : liveTheme(input, { web_theme: {}, overrides: null });
      assert.equal(
        new Headers(init?.headers).get("FirstDraft-Require-Project"),
        "true",
      );
      const plan_sha256 = JSON.parse(String(init?.body)).manifest.plan_sha256;
      return Response.json(
        {
          project,
          revision: {
            id: String(input).split("/").at(-1),
            has_screens: true,
            plan_sha256,
          },
          foundation_plan: { source_sha256: plan_sha256 },
        },
        { status: 201, headers: { ETag: '"sha256:' + plan_sha256 + '"' } },
      );
    },
  });
  assert.deepEqual(calls, [
    "PUT " + endpoint,
    "GET " + endpoint,
    "PUT " + endpoint + "/revisions/" + initial.revision.id,
  ]);
  const { plan_sha256 } = initial.revision;
  const next = await pushPlan({
    cwd,
    fetchFunction: async (input, init) => {
      if (init?.method === "GET")
        return liveTheme(input, {
          web_theme: {},
          overrides: null,
          revision: initial.revision,
          head_sha256: plan_sha256,
        });
      const payload = JSON.parse(String(init?.body));
      assert.equal(payload.manifest, null);
      assert.equal(payload.previous_revision_id, initial.revision.id);
      return Response.json(
        {
          project,
          revision: {
            id: String(input).split("/").at(-1),
            has_screens: true,
            plan_sha256,
          },
          foundation_plan: { source_sha256: plan_sha256 },
        },
        { status: 201, headers: { ETag: '"sha256:' + plan_sha256 + '"' } },
      );
    },
  });
  assert.notEqual(next.revision.id, initial.revision.id);
  assert(reviewedSources(cwd, next.revision.id).files.has("ballot.html"));
});
