/* global document, window */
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
  publishSketches as publishWithTheme,
  reviewedSources,
} from "../src/commands/sketches.js";
import {
  SketchError,
  bindPlanValues,
  captureBoard,
  digest,
  loadSources,
} from "../src/sketch-capture.js";
import { initializePlan } from "../src/commands/plan-init.js";
import { prepareRootOutput, releaseRootOutput } from "../src/root-output.js";
import { pushPlan } from "../src/commands/plan-push.js";
import { ApiAuthenticationRequiredError } from "../src/api-authentication.js";
import { reviewConflict } from "../src/api-response.js";
import { generateUuidV7 } from "../src/uuid-v7.js";

/** @param {Parameters<typeof publishWithTheme>[0]} options */
function publishSketches(options) {
  return publishWithTheme({
    ...options,
    fetchFunction: (input, request) =>
      String(input).endsWith("/review-theme")
        ? Promise.resolve(new Response(null, { status: 404 }))
        : options.fetchFunction(input, request),
  });
}

const chromeTest = {
  skip:
    !process.env.FIRSTDRAFT_CHROME_PATH &&
    ![
      "/Applications/Google Chrome.app",
      "/opt/google/chrome/chrome",
      ...[
        process.env.LOCALAPPDATA,
        process.env.PROGRAMFILES,
        process.env["PROGRAMFILES(X86)"],
      ]
        .filter((root) => root !== undefined)
        .map((root) =>
          path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        ),
    ].some((file) => existsSync(file)),
};
const apiUrl = "https://firstdraft.test";
/** @param {import("node:test").TestContext} t */
function directory(t) {
  const cwd = mkdtempSync(path.join(tmpdir(), "firstdraft-sketches-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}
/** @param {string} cwd */
function draw(cwd) {
  const sketches = path.join(cwd, "sketches");
  mkdirSync(sketches);
  writeFileSync(
    path.join(sketches, "board.json"),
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
    path.join(sketches, "theme.css"),
    "button{margin-top:900px} @media(max-width:500px){button{margin-top:1100px}}",
  );
  writeFileSync(
    path.join(sketches, "ballot.html"),
    '<!DOCTYPE html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="theme.css"><button data-sketch-key="submit" data-plan-pointer="/application/name">Submit</button><img alt="avatar"><span data-sketch-key="cafe">Café — Mira’s pick</span>',
  );
}

test(
  "published links use visible rectangles and board screen IDs on each device",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const sketches = path.join(cwd, "sketches");
    const board = JSON.parse(
      readFileSync(path.join(sketches, "board.json"), "utf8"),
    );
    board.screens.push({ id: "detail", name: "Detail", source: "post.html" });
    board.assets.push("cover.svg");
    writeFileSync(path.join(sketches, "board.json"), JSON.stringify(board));
    writeFileSync(
      path.join(sketches, "cover.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="150"><rect width="200" height="150"/></svg>',
    );
    writeFileSync(
      path.join(sketches, "post.html"),
      '<title>Post</title><a href="ballot.html"><img src="cover.svg" width="200" height="150" alt="Back"></a>',
    );
    writeFileSync(
      path.join(sketches, "ballot.html"),
      `<style>@media(max-width:500px){.desktop{display:none}}</style>
    <a href="./post.html">Post</a><a class="desktop" href="post.html">Read more</a>
    <a href="//other.example/post.html">Outside</a><a href="#">Here</a><a download href="post.html">Download</a>
    <div inert><a href="post.html">Inactive</a></div><a style="pointer-events:none" href="post.html">Disabled</a>`,
    );
    const manifest = await captureBoard(
      loadSources(cwd),
      "{}",
      undefined,
      undefined,
      true,
    );
    assert.equal(manifest.version, 2);
    const first = manifest.screens[0];
    assert(first);
    assert.equal(first.desktop.links?.length, 2);
    assert.equal(first.mobile.links?.length, 1);
    const detail = manifest.screens[1];
    assert(detail);
    for (const capture of [detail.desktop, detail.mobile]) {
      assert(
        capture.links?.some(
          (link) =>
            link.target === "ballot" &&
            link.width === 200 &&
            link.height >= 150,
        ),
      );
    }
    for (const link of first.desktop.links ?? []) {
      assert.deepEqual(Object.keys(link).sort(), [
        "height",
        "target",
        "width",
        "x",
        "y",
      ]);
      assert.equal(link.target, "detail");
      assert(link.width > 0 && link.height > 0);
    }
  },
);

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
  assert.throws(() => reviewedSources(cwd, undefined), /obtain approval/);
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
        publishSketches({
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
    const screen = path.join(cwd, "sketches", "ballot.html");
    const sourceBefore = readFileSync(screen, "utf8");
    for (const expectedSource of [sourceBefore, sourceBefore + "\n"]) {
      writeFileSync(screen, expectedSource);
      await assert.rejects(
        publishSketches({
          ...opts,
          capture: async (sources, plan) => {
            captures++;
            assert.equal(
              sources.files.get("ballot.html")?.toString(),
              expectedSource,
            );
            return { version: 1, plan_sha256: digest(plan), screens: [] };
          },
          fetchFunction: async () => new Response(null, { status }),
        }),
        /declined/,
      );
    }
    assert.equal(captures, 2);
  }
  await assert.rejects(
    publishSketches({
      ...opts,
      hasTokenFor: () => false,
      capture: async () => assert.fail("wrong origin captured"),
      fetchFunction: async () => assert.fail("wrong origin requested"),
    }),
    ApiAuthenticationRequiredError,
  );
  assert(!existsSync(path.join(cwd, ".firstdraft", "sketch-pending.json")));
  await assert.rejects(
    publishSketches({
      ...opts,
      capture: async (_sources, plan) => ({
        version: 1,
        plan_sha256: digest(plan),
        screens: [],
      }),
      fetchFunction: async () => {
        throw Error("invalid review response lost");
      },
    }),
  );
  await assert.rejects(
    publishSketches({
      ...opts,
      capture: async () => assert.fail("retry recaptured"),
      fetchFunction: async () =>
        Response.json(
          {
            title: "Invalid sketch review",
            status: 422,
            code: "invalid_sketch_review",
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
  assert(!existsSync(path.join(cwd, ".firstdraft", "sketch-pending.json")));
  let sent = "";
  /** @type {typeof captureBoard} */
  const capture = async (_sources, plan) => ({
    version: 1,
    plan_sha256: digest(plan),
    screens: [],
  });
  await assert.rejects(
    publishSketches({
      ...opts,
      capture,
      fetchFunction: async (_input, request) => {
        sent = String(request?.body);
        throw Error("response lost");
      },
    }),
  );
  for (const status of [401, 403, 404, 429]) {
    await assert.rejects(
      publishSketches({
        ...opts,
        capture: async () => assert.fail("retry recaptured"),
        fetchFunction: async (_input, request) => {
          assert.equal(request?.body, sent);
          return new Response(null, { status });
        },
      }),
      /declined/,
    );
    assert(existsSync(path.join(cwd, ".firstdraft", "sketch-pending.json")));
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
        project: { id: original.project_id },
        review: {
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
  const delayed = publishSketches({
    ...opts,
    capture,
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
    publishSketches({
      ...opts,
      capture: async () => assert.fail("busy retry recaptured"),
      fetchFunction: async () => assert.fail("busy retry sent a request"),
    }),
    /Another command is updating/,
  );
  releaseDelayedResponse();
  const review = await delayed;
  const files = reviewedSources(cwd, review.review.id);
  // Pilot checkouts have only the current receipt when upgraded.
  rmSync(
    path.join(cwd, ".firstdraft", "sketch-reviews", review.review.id + ".json"),
  );
  assert(files?.files.has("theme.css"));
  assert.throws(() => reviewedSources(cwd, generateUuidV7()));
  assert.throws(
    () => reviewedSources(cwd, generateUuidV7(), true),
    /Restore the local receipt/,
  );
  writeFileSync(
    path.join(cwd, "sketches", "theme.css"),
    "body{color:darkgreen}",
  );
  assert.throws(() => reviewedSources(cwd, review.review.id), /changed/);
  await assert.rejects(
    publishSketches({
      ...opts,
      capture,
      fetchFunction: async (_input, request) => {
        const draft = JSON.parse(String(request?.body));
        assert.equal(draft.previous_revision_id, review.review.id);
        assert.equal(draft.expected_plan_sha256, review.review.plan_sha256);
        return Response.json(
          { code: "sketch_review_conflict" },
          { status: 409 },
        );
      },
    }),
    /declined/,
  );
  const latestId = generateUuidV7();
  const latestHead = "1".repeat(64);
  const rebase = { ...opts, capture, after: latestId, head: latestHead };
  await assert.rejects(
    publishSketches({
      ...rebase,
      fetchFunction: async () => {
        throw Error("lost rebase response");
      },
    }),
  );
  await assert.rejects(
    publishSketches({
      ...rebase,
      after: generateUuidV7(),
      fetchFunction: accepted,
    }),
    /different preconditions/,
  );
  const theme = path.join(cwd, "sketches", "theme.css");
  const currentTheme = readFileSync(theme);
  writeFileSync(theme, "button{color:blue}");
  const replacement = await publishSketches({
    ...opts,
    capture,
    after: latestId,
    head: latestHead,
    fetchFunction: async (input, request) => {
      const draft = JSON.parse(String(request?.body));
      assert.equal(draft.previous_revision_id, latestId);
      assert.equal(draft.expected_plan_sha256, latestHead);
      const id = String(input).split("/").at(-1);
      return Response.json(
        {
          project: { id: original.project_id },
          review: { id, plan_sha256: draft.manifest.plan_sha256 },
          foundation_plan: { source_sha256: draft.manifest.plan_sha256 },
        },
        { headers: { etag: '"sha256:' + draft.manifest.plan_sha256 + '"' } },
      );
    },
  });
  assert.match(
    replacement.next_step ?? "",
    /Run firstdraft sketches publish again/,
  );
  const approvedTheme = files?.files.get("theme.css");
  assert(approvedTheme);
  writeFileSync(theme, approvedTheme);
  assert(reviewedSources(cwd, review.review.id, true));
  assert.throws(() => reviewedSources(cwd, review.review.id));
  writeFileSync(theme, currentTheme);
  assert(reviewedSources(cwd, replacement.review.id));
  const planPath = path.join(cwd, ".firstdraft", "foundation-plan.json");
  const source = readFileSync(planPath);
  const nextSource = Buffer.concat([source, Buffer.from(" ")]);
  const newHead = digest(nextSource);
  await publishSketches({
    ...opts,
    capture,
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
          project: { id: original.project_id },
          review: {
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
    fetchFunction: async () => {
      await assert.rejects(
        publishSketches({
          ...opts,
          capture,
          fetchFunction: async () =>
            assert.fail("busy publication sent a request"),
          after: replacement.review.id,
          head: newHead,
        }),
        /Another command is updating/,
      );
      return Response.json(
        {
          project: { id: original.project_id, graph_version: 2 },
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
    publishSketches({
      ...opts,
      capture: async () => assert.fail("invalid Plan reached capture"),
      fetchFunction: accepted,
    }),
    /UTF-8/,
  );
  assert(!existsSync(path.join(cwd, ".firstdraft", "sketch-pending.json")));
});

test("malformed Plan JSON produces a handled error without exposing source text", async (t) => {
  const cwd = directory(t);
  draw(cwd);
  await assert.rejects(
    captureBoard(loadSources(cwd), "private-example-record"),
    (error) => {
      assert(error instanceof SketchError);
      assert.equal(
        error.message,
        "The working Foundation Plan must contain valid JSON.",
      );
      assert.doesNotMatch(error.stack ?? "", /private-example-record/);
      return true;
    },
  );
});

test(
  "Chrome resolves only JSON object members and canonical array indices in Plan bindings",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const html = path.join(cwd, "sketches", "ballot.html");
    const plan = JSON.stringify({
      "a/b": { "~": [{ "": "Escaped label" }] },
      ["__proto__"]: "Own key",
      "~2": "bad escape",
      "~": "trailing escape",
      rows: [],
      name: "Mira",
    });
    writeFileSync(
      html,
      '<button data-sketch-key="valid" data-plan-pointer="/a~1b/~0/0/">Fallback</button><button data-sketch-key="own" data-plan-pointer="/__proto__">Fallback</button>',
    );
    const { screens } = await captureBoard(loadSources(cwd), plan);
    assert.deepEqual(
      screens[0]?.desktop.elements.map((e) => e.label),
      ["Escaped label", "Own key"],
    );
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      channel: "chrome",
      executablePath: process.env.FIRSTDRAFT_CHROME_PATH,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    for (const pointer of [
      "/~2",
      "/~",
      "/rows/length",
      "/name/length",
      "/name/0",
      "/a~1b/~0/00",
      "/rows/toString/name",
      "/toString/name",
    ]) {
      await page.setContent(
        `<button data-plan-pointer="${pointer}">Fallback</button>`,
      );
      assert.match(
        (await page.evaluate(bindPlanValues, plan)) ?? "",
        /data-plan-pointer/,
        pointer,
      );
    }
  },
);

test(
  "Chrome captures responsive long screens, matching Plan values and a readable thumbnail",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const board = await captureBoard(
      loadSources(cwd),
      JSON.stringify({ application: { name: "Mira’s ballot" } }),
    );
    const screen = board.screens[0];
    assert(screen);
    const { desktop, mobile } = screen;
    for (const [capture, width, height] of /** @type {const} */ ([
      [desktop, 1280, 800],
      [mobile, 390, 844],
    ])) {
      assert.equal(capture.width, width);
      assert.equal(capture.height, height);
      const png = Buffer.from(capture.png_base64, "base64");
      assert.equal(png.readUInt32BE(16), width);
      assert.equal(png.readUInt32BE(20), capture.content_height);
      assert(capture.elements[0]);
      assert(capture.content_height > height);
      assert(capture.elements[0].y > height);
      assert.equal(capture.elements[0].label, "Mira’s ballot");
      assert.equal(capture.elements[0].id, "submit");
      assert.equal(
        capture.elements.find((element) => element.id === "cafe")?.label,
        "Café — Mira’s pick",
      );
      assert.equal(
        Buffer.from(capture.thumbnail_base64, "base64").readUInt32BE(16),
        Math.min(480, width),
      );
    }
    assert(mobile.elements[0] && desktop.elements[0]);
    assert(mobile.elements[0].y > desktop.elements[0].y);
  },
);

test(
  "v3 screen selectors resolve on original HTML for both devices in paint order",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const file = path.join(cwd, "sketches", "ballot.html");
    const html = `<!doctype html><style>
  .front,.back{position:absolute;top:150px;left:50px}.front{z-index:2}
  .mobile{display:none}@media(max-width:500px){.mobile{display:block}.desktop{display:none}}
  </style><section data-sketch-key="thread"><article><button><span>Reply</span><i hidden>private</i></button></article></section>
  <div class="front" role="note">Foreground</div><div class="back">Background</div>
  <div class="front" aria-label="Transparent badge" style="pointer-events:none"><b style="pointer-events:auto">Badge action</b></div>
  <div inert><button>Inert action</button></div>
  <div class="mobile" data-sketch-key="switch">Mobile</div><div class="desktop" data-sketch-key="switch">Desktop</div>
  <label for="secret">Password</label><input id="secret" type="password" value="private"><textarea>private</textarea>
  <div style="width:50px"><span>Many short words wrap across lines</span></div>
  <div aria-label="${"é".repeat(129)}">Long label</div>
  <svg width="20" height="20" aria-label="Icon"><rect width="20" height="20"/></svg>
  <svg width="80" height="20" aria-label="Chart"><rect width="20" height="20" data-sketch-key="chart-bar"><title>Sales</title></rect>
  <rect x="20" width="20" height="20" data-sketch-key="transparent-bar" style="pointer-events:none"/>
  <rect width="20" height="20" fill="none" data-sketch-key="unpainted-bar"/>
  <g inert><rect x="40" width="20" height="20" data-sketch-key="inert-bar"/></g>
  <foreignObject x="60" width="20" height="20" data-sketch-key="chart-note"><div>Hi</div></foreignObject></svg>`;
    writeFileSync(file, html);
    const manifest = await captureBoard(
      loadSources(cwd),
      "{}",
      undefined,
      undefined,
      true,
      true,
    );
    assert.equal(manifest.version, 3);
    const screen = manifest.screens[0];
    assert(screen);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      channel: "chrome",
      executablePath: process.env.FIRSTDRAFT_CHROME_PATH,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(html);
    for (const [capture, variant] of /** @type {const} */ ([
      [screen.desktop, "Desktop"],
      [screen.mobile, "Mobile"],
    ])) {
      const elements = capture.elements;
      const reply = elements.find((e) => e.tag === "button");
      assert(reply);
      assert.equal(reply.label, "Reply");
      assert(
        !elements.some(
          (e) =>
            e.label === "Transparent badge" ||
            (e.tag === "button" && e.label === "Inert action"),
        ),
      );
      assert(elements.some((e) => e.tag === "b" && e.label === "Badge action"));
      assert.equal(reply?.anchor, "thread");
      assert.equal(reply?.id, undefined);
      assert.equal(
        reply?.selector,
        '[data-sketch-key="thread"] > article:nth-of-type(1) > button:nth-of-type(1)',
      );
      assert.equal(
        elements.find((e) => e.id === "thread")?.selector,
        '[data-sketch-key="thread"]',
      );
      assert(
        elements.findIndex((e) => e.tag === "span" && e.label === "Reply") >
          elements.indexOf(reply),
      );
      assert(
        elements.findIndex((e) => e.label === "Foreground") >
          elements.findIndex((e) => e.label === "Background"),
      );
      assert(
        elements.some(
          (e) =>
            e.label === variant && !e.id && e.selector?.startsWith("body >"),
        ),
      );
      assert(elements.some((e) => e.tag === "input" && e.label === "Password"));
      assert(elements.some((e) => e.tag === "svg"));
      assert(elements.some((e) => e.label === "é".repeat(128)));
      assert(
        elements.some((e) => e.role === "note" && e.label === "Foreground"),
      );
      assert(!elements.some((e) => e.label.includes("private")));
      const bar = elements.find((e) => e.id === "chart-bar");
      const icon = elements.find((e) => e.tag === "svg" && e.label === "Icon");
      const note = elements.find((e) => e.id === "chart-note");
      assert(bar?.selector && icon?.selector && note?.selector);
      assert.equal(bar.label, "Sales");
      assert.equal(note.tag, "foreignobject");
      assert.equal(bar.selector, '[data-sketch-key="chart-bar"]');
      assert.deepEqual(
        elements.filter((e) => e.tag === "rect").map((e) => e.id),
        ["chart-bar"],
      );
      await page.setViewportSize({
        width: capture.width,
        height: capture.height,
      });
      for (const target of [bar, icon, note]) {
        const x = target.x + target.width / 2,
          y = target.y + target.height / 2;
        const picked = elements.findLast(
          (e) =>
            e.x <= x && x < e.x + e.width && e.y <= y && y < e.y + e.height,
        );
        assert.equal(picked?.selector, target.selector);
        const sourceMatch = await page.evaluate(
          ({ x, y, selector }) => {
            const actual = document.elementFromPoint(x, y);
            const expected = document.querySelector(selector);
            if (expected?.localName === "foreignObject")
              return !!actual && expected.contains(actual);
            return (
              actual?.localName === "rect" &&
              (actual === expected ||
                (expected?.localName === "svg" &&
                  actual.closest("svg") === expected))
            );
          },
          { x, y, selector: target.selector ?? "" },
        );
        assert(sourceMatch);
      }
      assert(elements.some((e) => (e.rects?.length ?? 0) > 1));
      const resolved = await page.evaluate(
        (selectors) =>
          selectors.map((selector) => {
            const matches = document.querySelectorAll(selector);
            return matches.length === 1 && matches[0]?.localName.toLowerCase();
          }),
        elements.map((e) => e.selector ?? ""),
      );
      assert.deepEqual(
        resolved,
        elements.map((e) => e.tag),
      );
    }
    assert.equal(readFileSync(file, "utf8"), html);
    writeFileSync(file, html + '<div data-sketch-key="thread">Duplicate</div>');
    await assert.rejects(
      captureBoard(loadSources(cwd), "{}", undefined, undefined, true, true),
      /unique valid authored keys/,
    );
  },
);

test(
  "v3 flex and grid overlaps match Chrome's hit target",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const html =
      `<!doctype html><style>
    .row{display:flex;width:200px}.row button{width:80px}.front{order:1}.row .front{margin-left:-40px}
    .reverse{flex-direction:row-reverse}.reverse .front{margin:0 -40px 0 0}
    .grid{display:grid;width:100px}.grid button{grid-area:1/1}
  </style>` +
      ["row", "row reverse", "grid"]
        .map(
          (layout, i) =>
            `<div class="${layout}"><button data-sketch-key="front${i}" class="front">Front</button><button data-sketch-key="back${i}">Back</button></div>`,
        )
        .join("");
    writeFileSync(path.join(cwd, "sketches", "ballot.html"), html);
    const { screens } = await captureBoard(
      loadSources(cwd),
      "{}",
      undefined,
      undefined,
      true,
      true,
    );
    const screen = screens[0];
    assert(screen);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      channel: "chrome",
      executablePath: process.env.FIRSTDRAFT_CHROME_PATH,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(html);
    for (const capture of [screen.desktop, screen.mobile]) {
      await page.setViewportSize({
        width: capture.width,
        height: capture.height,
      });
      for (const i of [0, 1, 2]) {
        const front = capture.elements.find((e) => e.id === "front" + i);
        const back = capture.elements.find((e) => e.id === "back" + i);
        assert(front && back);
        const x =
          (Math.max(front.x, back.x) +
            Math.min(front.x + front.width, back.x + back.width)) /
          2;
        const y = front.y + front.height / 2;
        const chromeTarget = await page.evaluate(
          ({ x, y }) =>
            document.elementFromPoint(x, y)?.getAttribute("data-sketch-key"),
          { x, y },
        );
        assert(chromeTarget === front.id || chromeTarget === back.id);
        if (i !== 1) assert.equal(chromeTarget, front.id);
        const picked = capture.elements.findLast(
          (e) =>
            e.x <= x && x < e.x + e.width && e.y <= y && y < e.y + e.height,
        );
        assert.equal(picked?.id, chromeTarget);
      }
    }
  },
);

test(
  "v3 negative backdrops follow Chrome's hit stack at the document and inside stacking contexts",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const html = `<!doctype html><style>body{margin:0}.back{position:absolute;inset:0;z-index:-1}
    section{height:64px;width:250px;position:relative;margin:12px}.isolated{isolation:isolate}
    .layer{z-index:0;margin-top:1100px}</style>
    <div class="back" data-sketch-key="document-back"></div><button data-sketch-key="document-save">Save</button>
    <section class="isolated"><div class="back" data-sketch-key="isolated-back"></div><button data-sketch-key="isolated-save">Save</button></section>
    <section class="layer"><div class="back" data-sketch-key="layer-back"></div><button data-sketch-key="layer-save">Save</button></section>`;
    writeFileSync(path.join(cwd, "sketches", "ballot.html"), html);
    const { screens } = await captureBoard(
      loadSources(cwd),
      "{}",
      undefined,
      undefined,
      true,
      true,
    );
    const screen = screens[0];
    assert(screen);
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      channel: "chrome",
      executablePath: process.env.FIRSTDRAFT_CHROME_PATH,
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(html);
    for (const capture of [screen.desktop, screen.mobile]) {
      await page.setViewportSize({
        width: capture.width,
        height: capture.height,
      });
      for (const context of ["document", "isolated", "layer"]) {
        const save = capture.elements.find((e) => e.id === context + "-save");
        assert(save);
        for (const x of [save.x + save.width / 2, save.x + save.width + 10]) {
          const y = save.y + save.height / 2;
          const picked = capture.elements.findLast(
            (e) =>
              e.x <= x && x < e.x + e.width && e.y <= y && y < e.y + e.height,
          );
          assert(picked?.selector);
          const result = await page.evaluate(
            ({ selector, x, y }) => {
              window.scrollTo(0, Math.max(y - window.innerHeight / 2, 0));
              return (
                document.elementFromPoint(x, y - window.scrollY) ===
                document.querySelector(selector)
              );
            },
            { selector: picked.selector, x, y },
          );
          assert(result, context + " selected " + picked.selector);
        }
      }
    }
  },
);

test("review conflicts preserve both service preconditions, including an empty Head", () => {
  for (const [status, code] of /** @type {const} */ ([
    [409, "sketch_review_conflict"],
    [412, "sketch_review_changed"],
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

test(
  "Chrome captures lazy images and hit targets in the same settled, clipped layout as the PNG",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const root = path.join(cwd, "sketches");
    const html = `<!doctype html><style>
    *{box-sizing:border-box} body{margin:0;background:white}
    #move{height:20px;width:40px;background:red;transform:translateX(168px)}
    .animated{animation:slide 30s backwards}
    @keyframes slide{from{transform:translateX(0)}to{transform:translateX(168px)}}
    .panel{height:40px;overflow:auto;border:5px solid black}
    .partial{height:60px;background:blue}
  </style><div id="move" class="ANIMATION" data-sketch-key="move" aria-label="Move"></div>
  <div class="panel"><div class="partial" data-sketch-key="partial" aria-label="Partial"></div>
  <button data-sketch-key="hidden">Outside panel</button></div>
  <img src="sample.png" loading="lazy" style="display:block;margin-top:5000px" alt="Example"><button data-sketch-key="below">Save</button>`;
    writeFileSync(
      path.join(root, "ballot.html"),
      html
        .replace("ANIMATION", "animated")
        .replace("<style>", "<style>html,body{height:100%;overflow-x:hidden}"),
    );
    writeFileSync(
      path.join(root, "settled.html"),
      html.replace("ANIMATION", ""),
    );
    writeFileSync(
      path.join(root, "sample.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+k8AAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const sources = JSON.parse(
      readFileSync(path.join(root, "board.json"), "utf8"),
    );
    sources.assets.push("sample.png");
    sources.screens.push({
      ...sources.screens[0],
      id: "settled",
      source: "settled.html",
    });
    writeFileSync(path.join(root, "board.json"), JSON.stringify(sources));
    const { screens } = await captureBoard(loadSources(cwd), "{}");
    const [animated, settled] = screens;
    assert(animated && settled);
    for (const [actual, reference] of /** @type {const} */ ([
      [animated.desktop, settled.desktop],
      [animated.mobile, settled.mobile],
    ])) {
      assert(actual.content_height > 5000);
      assert.equal(actual.png_base64, reference.png_base64);
      assert.equal(
        actual.content_height,
        Buffer.from(actual.png_base64, "base64").readUInt32BE(20),
      );
      assert.equal(
        Buffer.from(actual.thumbnail_base64, "base64").readUInt32BE(20),
        Math.ceil(
          (actual.content_height * Math.min(480, actual.width)) / actual.width,
        ),
      );
      assert((actual.elements.find((e) => e.id === "below")?.y ?? 0) > 5000);
      assert.deepEqual(
        actual.elements.slice(0, 2).map((e) => [e.id, e.x, e.y, e.height]),
        [
          ["move", 168, 0, 20],
          ["partial", 5, 25, 30],
        ],
      );
    }
  },
);

test(
  "Chrome reports assets that CSP blocks before routing",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const page = path.join(cwd, "sketches", "ballot.html");
    for (const head of [
      '<link rel="stylesheet" href="https://unavailable.invalid/stylesheet.css">',
      '<script src="https://unavailable.invalid/framework.js"></script>',
      '<script src="app.js"></script>',
      '<img src="unlisted.png">',
      '<img src="https://unavailable.invalid/asset.png">',
      "<style>body{background-image:url(https://unavailable.invalid/image.png)}</style>",
      "<style>@font-face{font-family:External;src:url(https://unavailable.invalid/font.woff2)}body{font-family:External}</style>",
    ]) {
      writeFileSync(
        page,
        `<!doctype html>${head}<button data-sketch-key="submit">Submit</button>`,
      );
      await assert.rejects(
        captureBoard(loadSources(cwd), "{}"),
        /undeclared or external asset/,
      );
    }
  },
);

test(
  "Chrome attributes malformed paths and invalid visible images to the failing screen and device",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const root = path.join(cwd, "sketches");
    const html = path.join(root, "ballot.html");
    writeFileSync(html, '<!doctype html><img src="chart-50%.png">');
    await assert.rejects(
      captureBoard(loadSources(cwd), "{}"),
      /ballot \(1280 × 800\): .*invalid percent encoding/,
    );
    const board = JSON.parse(
      readFileSync(path.join(root, "board.json"), "utf8"),
    );
    board.assets.push("invalid.png");
    writeFileSync(path.join(root, "board.json"), JSON.stringify(board));
    writeFileSync(path.join(root, "invalid.png"), "not an image");
    writeFileSync(
      html,
      '<!doctype html><meta name="viewport" content="width=device-width"><style>@media(min-width:500px){img{display:none}}</style><img src="invalid.png">',
    );
    await assert.rejects(
      captureBoard(loadSources(cwd), "{}"),
      /ballot \(390 × 844\): Chrome could not decode a visible image/,
    );
  },
);

test(
  "a selected theme reaches both local viewports, the Plan, and the replayed revision",
  chromeTest,
  async (t) => {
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
        return Response.json({
          overrides,
          web_theme: { ...preset, brand: "berry" },
        });
      }
      if (request?.method === "POST") {
        assert.deepEqual(JSON.parse(String(request.body)), {
          web_theme: { ...preset, overrides },
        });
        return Response.json({
          overrides,
          web_theme: preset,
          stylesheet:
            'button{margin-top:72px!important;font-family:"Test Triangle"}',
          fonts: [{ id: "triangle", version: "1.0.0" }],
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
      assert.deepEqual(
        JSON.parse(body.plan_source).application.appearance.web_theme,
        { ...preset, overrides },
      );
      assert.equal(body.manifest.plan_sha256, digestValue);
      assert(!source.includes("<!DOCTYPE"));
      for (const viewport of ["desktop", "mobile"])
        assert(
          body.manifest.screens[0][viewport].elements.find(
            (/** @type {any} */ item) => item.id === "submit",
          ).y < 100,
        );
      if (!previousBody) {
        previousBody = source;
        throw Error("lost publication response");
      }
      assert.equal(source, previousBody);
      return Response.json(
        {
          project: { id: authorizedId },
          review: {
            id: url.pathname.split("/").at(-1),
            plan_sha256: digestValue,
          },
          foundation_plan: { source_sha256: digestValue },
        },
        { headers: { etag: '"sha256:' + digestValue + '"' } },
      );
    };
    /** @type {string[]} */
    const publicPaths = [];
    /** @type {typeof fetch} */
    const publicFetch = async (input, init) => {
      const url = new URL(String(input));
      publicPaths.push(url.pathname);
      assert.equal(url.origin, apiUrl);
      assert.equal(init?.credentials, "omit");
      assert.equal(new Headers(init?.headers).has("Authorization"), false);
      if (url.pathname.endsWith("/family.css"))
        return new Response(
          '@font-face{font-family:"Test Triangle";src:url(./files/triangle-latin.woff2)}',
        );
      return new Response(
        readFileSync(new URL("./fixtures/triangle.woff2", import.meta.url)),
      );
    };
    await assert.rejects(
      publishWithTheme({ cwd, apiUrl, fetchFunction, publicFetch }),
      /request failed/,
    );
    const result = await publishWithTheme({
      cwd,
      apiUrl,
      fetchFunction,
      publicFetch,
    });
    assert.deepEqual(publicPaths, [
      "/theme-fonts/triangle/1.0.0/family.css",
      "/theme-fonts/triangle/1.0.0/files/triangle-latin.woff2",
    ]);
    assert.deepEqual(calls, ["GET", "POST", "PUT", "PUT"]);
    assert.equal(
      reviewedSources(cwd, result.review.id)?.planSha256,
      digest(readFileSync(planFile)),
    );
  },
);

test(
  "Chrome publishes both viewports and the exact Plan for a selected no-op theme",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    const opened = await startProject({
      cwd,
      apiUrl,
      fetchFunction: async (input) => {
        const id = String(input).split("/").at(-1);
        return Response.json({ project: { id, url: "/projects/" + id } });
      },
    });
    initializePlan({
      cwd,
      projectId: opened.project.id,
      applicationKey: "ballot",
      name: "Ballot",
    });
    draw(cwd);
    const planFile = path.join(cwd, ".firstdraft", "foundation-plan.json");
    const original = readFileSync(planFile, "utf8");
    const selected = { light: {}, dark: {}, shared: {} };
    let acceptedSource = "";
    const result = await publishWithTheme({
      cwd,
      apiUrl,
      fetchFunction: async (input, init) => {
        if (init?.method === "GET")
          return Response.json(
            { web_theme: {}, overrides: selected, stylesheet: "", fonts: [] },
            {
              headers: {
                "FirstDraft-Screen-Manifest-Version": "2",
                "FirstDraft-Screen-Element-Selectors": "1",
              },
            },
          );
        assert.equal(init?.method, "PUT");
        assert.equal(readFileSync(planFile, "utf8"), original);
        const { plan_source, manifest } = JSON.parse(String(init.body));
        acceptedSource = plan_source;
        const sha = digest(plan_source);
        assert.equal(manifest.plan_sha256, sha);
        assert.deepEqual(
          JSON.parse(plan_source).application.appearance.web_theme,
          { overrides: selected },
        );
        assert.equal(manifest.version, 3);
        for (const [device, width] of Object.entries({
          desktop: 1280,
          mobile: 390,
        })) {
          const capture = manifest.screens[0][device];
          assert.equal(
            Buffer.from(capture.png_base64, "base64").readUInt32BE(16),
            width,
          );
          assert(
            capture.elements.some(
              (/** @type {any} */ element) => element.id === "submit",
            ),
          );
        }
        return Response.json(
          {
            project: { id: opened.project.id },
            review: { id: String(input).split("/").at(-1), plan_sha256: sha },
            foundation_plan: { source_sha256: sha },
          },
          { headers: { etag: '"sha256:' + sha + '"' } },
        );
      },
    });
    assert.equal(readFileSync(planFile, "utf8"), acceptedSource);
    assert.equal(result.review.plan_sha256, digest(acceptedSource));
    assert.equal(
      reviewedSources(cwd, result.review.id)?.planSha256,
      digest(acceptedSource),
    );
  },
);

test(
  "a font binary HTTP error retains its status and identifies the failing viewport",
  chromeTest,
  async (t) => {
    const cwd = directory(t);
    draw(cwd);
    const theme = {
      origin: apiUrl,
      stylesheet: 'button { font-family: "Test Triangle" }',
      fonts: [{ id: "triangle", version: "1.0.0" }],
    };
    await assert.rejects(
      captureBoard(
        loadSources(cwd),
        '{"application":{"name":"Ballot"}}',
        theme,
        async (url) =>
          String(url).endsWith("/family.css")
            ? new Response(
                '@font-face{font-family:"Test Triangle";src:url(./files/triangle-latin.woff2)}',
              )
            : new Response(null, { status: 503 }),
      ),
      (error) => {
        assert(error instanceof SketchError);
        assert.match(error.message, /ballot \(1280 × 800\): .*review font/);
        assert.equal(error.status, 503);
        return true;
      },
    );
  },
);

test("font capture downloads only files named in the selected catalog stylesheet with credentials omitted", async () => {
  const { captureFonts } = await import("../src/review-theme.js");
  /** @type {string[]} */
  const paths = [];
  const fonts = await captureFonts(
    {
      origin: apiUrl,
      stylesheet: "",
      fonts: [{ id: "lora", version: "1.2.3" }],
    },
    async (input, options) => {
      assert.equal(options?.redirect, "error");
      assert.equal(options?.credentials, "omit");
      assert.equal(options?.headers, undefined);
      paths.push(String(input));
      return new Response(
        String(input).endsWith(".css")
          ? "@font-face{src:url('./files/lora-latin-400.woff2')}"
          : "font",
      );
    },
  );
  const prefix = "/theme-fonts/lora/1.2.3/files/";
  assert.equal(fonts.file(prefix + "lora-other.woff2"), undefined);
  assert.equal(
    (await fonts.file(prefix + "lora-latin-400.woff2"))?.toString(),
    "font",
  );
  await fonts.file(prefix + "lora-latin-400.woff2");
  assert.deepEqual(paths, [
    apiUrl + "/theme-fonts/lora/1.2.3/family.css",
    apiUrl + prefix + "lora-latin-400.woff2",
  ]);
});

test("capture includes screen links only when the service advertises their format", async () => {
  const { publicationTheme } = await import("../src/review-theme.js");
  for (const version of [null, "1", "2", "3"])
    for (const selectors of [null, "1", "2"]) {
      const headers = new Headers();
      if (selectors)
        headers.set("FirstDraft-Screen-Element-Selectors", selectors);
      if (version) headers.set("FirstDraft-Screen-Manifest-Version", version);
      const result = await publicationTheme(
        "{}",
        apiUrl,
        generateUuidV7(),
        async () =>
          Response.json({ overrides: null, web_theme: {} }, { headers }),
      );
      assert.equal(result.includeLinks ?? false, version === "2");
      assert.equal(
        result.includeSelectors ?? false,
        version === "2" && selectors === "1",
      );
    }
});

test("the working Plan controls the capture theme when the owner has no pending selection", async () => {
  const { publicationTheme } = await import("../src/review-theme.js");
  const preset = { brand: "lake", typography: "serif", corners: "soft" };
  const overrides = { light: { "--primary": "#123456" }, dark: {}, shared: {} };
  const empty = { light: {}, dark: {}, shared: {} };
  const hostedCss = ":root{--primary:#235b85}";
  for (const { authored, css, preview } of [
    { authored: preset, css: hostedCss, preview: false },
    {
      authored: { ...preset, brand: "berry" },
      css: ":root{--primary:#893956}",
      preview: true,
    },
    {
      authored: { ...preset, overrides },
      css: ":root{--primary:#123456}",
      preview: true,
    },
    { authored: { overrides: empty }, css: "", preview: true },
  ]) {
    const source =
      JSON.stringify({ application: { appearance: { web_theme: authored } } }) +
      "  \n";
    /** @type {(string|undefined)[]} */
    const methods = [];
    const result = await publicationTheme(
      source,
      apiUrl,
      generateUuidV7(),
      async (_url, init) => {
        methods.push(init?.method);
        if (init?.method === "GET")
          return Response.json({
            web_theme: preset,
            overrides: null,
            stylesheet: hostedCss,
            fonts: [],
          });
        assert.deepEqual(JSON.parse(String(init?.body)), {
          web_theme: authored,
        });
        return Response.json({ stylesheet: css, fonts: [] });
      },
    );
    assert.equal(result.source, source);
    assert.deepEqual(result.theme, {
      origin: apiUrl,
      stylesheet: css,
      fonts: [],
    });
    assert.deepEqual(methods, preview ? ["GET", "POST"] : ["GET"]);
  }
  const source = JSON.stringify({
    application: { appearance: { web_theme: { ...preset, overrides } } },
  });
  await assert.rejects(
    publicationTheme(
      source,
      apiUrl,
      generateUuidV7(),
      async () => new Response(null, { status: 404 }),
    ),
    /does not support/,
  );
});

test("a concurrent edit during themed capture survives and no publication is sent", async (t) => {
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
      fetchFunction: async (_url, init) => {
        assert.equal(init?.method, "GET");
        return Response.json({
          overrides: { light: {}, dark: {}, shared: {} },
          web_theme: { brand: "lake", typography: "serif", corners: "soft" },
          stylesheet: "body{color:black}",
          fonts: [],
        });
      },
      capture: async (_sources, source) => {
        assert.equal(
          JSON.parse(source).application.appearance.web_theme.brand,
          "lake",
        );
        writeFileSync(file, edited);
        return { version: 1, plan_sha256: digest(source), screens: [] };
      },
    }),
    /changed during capture/,
  );
  assert.equal(readFileSync(file, "utf8"), edited);
  assert.equal(
    existsSync(path.join(cwd, ".firstdraft", "sketch-pending.json")),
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
  await assert.rejects(
    publishWithTheme({
      ...opts,
      fetchFunction: () => assert.fail("unbound Plan made a request"),
    }),
    /push this Plan once/,
  );
  await pushPlan({
    ...opts,
    fetchFunction: async () =>
      Response.json(
        {
          project: { id: projectId, graph_version: 1 },
          foundation_plan: { format: "test", source_sha256: head },
          diagnostics: [],
        },
        { status: 201, headers: { etag } },
      ),
  });
  draw(cwd);
  const result = await publishWithTheme({
    cwd,
    capture: async (_sources, plan) => ({
      version: 1,
      plan_sha256: digest(plan),
      screens: [],
    }),
    fetchFunction: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, apiUrl);
      if (init?.method === "GET")
        return Response.json({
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
      assert.equal(req.previous_revision_id, null);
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
          project: { id: projectId },
          review: { id: url.pathname.split("/").at(-1), plan_sha256: sha },
          foundation_plan: { source_sha256: sha },
        },
        { status: 201, headers: { etag: '"sha256:' + sha + '"' } },
      );
    },
  });
  assert.equal(
    reviewedSources(cwd, result.review.id)?.planSha256,
    result.review.plan_sha256,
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
  /** @type {typeof captureBoard} */
  const capture = async (_sources, source) => ({
    version: 1,
    plan_sha256: digest(source),
    screens: [],
  });
  /** @type {typeof fetch} */
  const fetchFunction = async (input, init) => {
    if (init?.method === "GET")
      return Response.json({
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
        project: { id: projectId },
        review: { id: String(input).split("/").at(-1), plan_sha256: sha },
        foundation_plan: { source_sha256: sha },
      },
      { headers: { etag: '"sha256:' + sha + '"' } },
    );
  };
  const options = { cwd, apiUrl, capture, fetchFunction };
  await assert.rejects(publishWithTheme(options), /declined/);
  assert.equal(readFileSync(file, "utf8"), authored);
  assert.equal(
    existsSync(path.join(cwd, ".firstdraft", "sketch-pending.json")),
    false,
  );
  selected = false;
  const review = await publishWithTheme(options);
  assert(reviewedSources(cwd, review.review.id));
});

test("a service stop after reading theme selection prevents capture and publication journaling", async (t) => {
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
      capture: () => assert.fail("stopped command captured"),
      fetchFunction: async (_url, init) => {
        assert.equal(init?.method, "GET");
        return Response.json({ overrides: null, web_theme: {} });
      },
    }),
    /service stopped/,
  );
  assert.equal(
    existsSync(path.join(cwd, ".firstdraft", "sketch-pending.json")),
    false,
  );
});

test("review-theme preview errors preserve the validated problem", async () => {
  const { publicationTheme } = await import("../src/review-theme.js");
  const web_theme = {
    brand: "lake",
    typography: "sans",
    corners: "soft",
    overrides: { light: {}, dark: {}, shared: {} },
  };
  const source = JSON.stringify({ application: { appearance: { web_theme } } });
  const problem = {
    title: "Authentication required",
    status: 401,
    code: "authentication_required",
    detail: "Log in first.",
  };
  await assert.rejects(
    publicationTheme(source, apiUrl, generateUuidV7(), async (_url, init) =>
      init?.method === "GET"
        ? Response.json({ overrides: null, web_theme: {} })
        : Response.json(problem, {
            status: 401,
            headers: { "Content-Type": "application/problem+json" },
          }),
    ),
    (e) =>
      e instanceof SketchError &&
      e.status === 401 &&
      e.response !== null &&
      typeof e.response === "object" &&
      "code" in e.response &&
      e.response.code === "authentication_required",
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
    capture: async (_sources, plan) => ({
      version: 1,
      plan_sha256: digest(plan),
      screens: [],
    }),
    fetchFunction: async (input, init) => {
      if (init?.method === "GET")
        return Response.json({
          web_theme: {},
          overrides,
          stylesheet: "body{color:#123456}",
          fonts: [],
        });
      const sha = JSON.parse(String(init?.body)).manifest.plan_sha256;
      writeFileSync(file, updated);
      return Response.json(
        {
          project: { id: projectId },
          review: { id: String(input).split("/").at(-1), plan_sha256: sha },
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
