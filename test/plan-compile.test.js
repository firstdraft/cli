import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { run } from "../src/cli.js";
import {
  ARTIFACT_MEDIA_TYPE,
  FOUNDATION_PLAN_FORMAT,
  RAILS_TARGET_PROFILE,
} from "../src/compilation-artifact.js";
import { ROOT_TRANSACTION_NAME } from "../src/root-output.js";
import { loadSources, sourceManifest } from "../src/screen-sources.js";

const PROJECT_ID = "01900000-0000-7000-8000-000000002001";
const ANALYSIS_ID = "01900000-0000-7000-8000-000000002002";
const STALE_ANALYSIS_ID = "01900000-0000-7000-8000-000000002005";
const REVISION_ID = "01900000-0000-7000-8000-000000002011";
const COMPILE = [
  "compile",
  "--revision",
  REVISION_ID,
  "--analysis",
  ANALYSIS_ID,
];
const COMPILATION_ID = "01900000-0000-7000-8000-000000002003";
const API_TOKEN = `fd_${"a".repeat(43)}`;
const PLAN_SOURCE = Buffer.from(
  '{"format":"firstdraft.foundation-plan/0.25","application":{"key":"movie_catalog","name":"Movie Catalog"}}\n',
);
const HEAD_SHA256 = sha256(PLAN_SOURCE);
const ETAG = `"sha256:${HEAD_SHA256}"`;
const STARTED_AT = "2026-08-04T12:00:01.000Z";
const COMPLETED_AT = "2026-08-04T12:00:02.000Z";
const ANALYZER_RELEASE =
  "foundation-plan-rails/application-2026-11-25-application-mail";
const COMPILER_RELEASE =
  "foundation-plan-rails/compiler-application-2026-11-27-project-setup";
const TARGET = { id: "rails", profile: RAILS_TARGET_PROFILE };
const PLAN_COMPILE_HELP = `First Draft CLI

Usage:
  firstdraft compile --revision <uuid> --analysis <uuid> [--output <absent-directory|.>]

Options:
      --revision <uuid>              Approved Project Revision ID
      --analysis <uuid>              Approved Analysis run ID
      --output <absent-directory|.>  Materialize here (default: .)
      --staging                      Use staging; reject a different saved origin
  -h, --help                         Show help

Environment:
  FIRSTDRAFT_API_TOKEN          Authenticate production or custom API origins
  FIRSTDRAFT_STAGING_API_TOKEN  Authenticate staging.firstdraft.com
  FIRSTDRAFT_API_URL            Must match the saved API origin when set

Publish first with revision publish. Run revision status --wait.
Show the owner project.revision.id and analysis.id with the reviewed work.
After approval, pass those exact IDs, including for a Plan without Screens.
Compile checks the local Plan and any selected Screens. It never publishes
edits or switches to a newer pair. Default output preserves existing files
under .firstdraft/design. Progress is written to stderr.
`;

test("staging compilation keeps its own credential through analysis, start, and artifact", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://staging.firstdraft.com",
    foundation_plan_etag: ETAG,
  });
  const artifact = directArtifactFixture();
  const token = "canary-staging-token";
  const responses = [
    jsonResponse(analysisBody("valid")),
    jsonResponse(directCompilationBody("succeeded", artifact), 202, {
      Location: directCompilationPath(),
    }),
    new Response(artifact.source, {
      headers: {
        "Content-Type": ARTIFACT_MEDIA_TYPE,
        "Content-Length": String(artifact.source.byteLength),
        "Cache-Control": "no-store, no-transform",
        ETag: `"sha256:${artifact.sha256}"`,
      },
    }),
  ];
  const result = await invoke(
    [...COMPILE, "--staging", "--output", "application"],
    {
      cwd,
      stagingApiToken: token,
      fetchFunction: async (
        /** @type {string | URL | Request} */ input,
        /** @type {RequestInit | undefined} */ init,
      ) => {
        assert.equal(
          new URL(String(input)).origin,
          "https://staging.firstdraft.com",
        );
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          `Bearer ${token}`,
        );
        const response = responses.shift();
        assert(response);
        return response;
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(responses.length, 0);
  assert.equal(
    readFileSync(path.join(cwd, "application", "README.md"), "utf8"),
    "Movie Catalog\n",
  );
  assert.doesNotMatch(result.stdout + result.stderr, /canary/);
});

test("compile --output pins both IDs without publishing in the HTTP journey", async (context) => {
  /** @type {{method: string | undefined, url: string | undefined, headers: import("node:http").IncomingHttpHeaders, body: Buffer}[]} */
  const requests = [];
  const artifact = directArtifactFixture();
  let compilationReads = 0;
  const server = createServer(async (request, response) => {
    const body = await readRequestBody(request);
    requests.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      body,
    });

    if (request.method === "GET" && request.url === analysisPath()) {
      respondJson(response, 200, analysisBody("valid"));
      return;
    }
    if (
      request.method === "POST" &&
      request.url === compilationCollectionPath()
    ) {
      respondJson(response, 202, directCompilationBody("queued"), {
        Location: directCompilationPath(),
      });
      return;
    }
    if (request.method === "GET" && request.url === directCompilationPath()) {
      compilationReads += 1;
      respondJson(
        response,
        200,
        compilationReads === 1
          ? directCompilationBody("running")
          : directCompilationBody("succeeded", artifact),
      );
      return;
    }
    if (request.method === "GET" && request.url === directArtifactPath()) {
      response.writeHead(200, {
        "Content-Type": ARTIFACT_MEDIA_TYPE,
        "Content-Length": artifact.source.byteLength,
        "Cache-Control": "no-store, no-transform",
        ETag: `"sha256:${artifact.sha256}"`,
      });
      response.end(artifact.source);
      return;
    }
    response.writeHead(404).end();
  });
  const apiUrl = await listen(context, server);
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: apiUrl,
    foundation_plan_etag: ETAG,
  });
  const result = await invoke([...COMPILE, "--output", "./application"], {
    cwd,
    apiUrl,
    compilationSleep: async () => {},
  });

  assert.equal(result.status, 0);
  assert.deepEqual(
    requests.map(({ method, url }) => [method, url]),
    [
      ["GET", analysisPath()],
      ["POST", compilationCollectionPath()],
      ["GET", directCompilationPath()],
      ["GET", directCompilationPath()],
      ["GET", directArtifactPath()],
    ],
  );
  assert.equal(requests[1]?.body.byteLength, 0);
  assert.equal(requests[1]?.headers["if-match"], ETAG);
  assert.equal(requests[1]?.headers["firstdraft-revision"], REVISION_ID);
  assert.equal(requests[1]?.headers["firstdraft-analysis-run"], ANALYSIS_ID);
  assert.equal(requests[1]?.headers["firstdraft-screen-revision"], undefined);
  assert(
    requests.every(
      ({ headers }) => headers.authorization === `Bearer ${API_TOKEN}`,
    ),
  );
  const printed = JSON.parse(result.stdout);
  assert.equal(printed.compilation.id, COMPILATION_ID);
  assert.equal(printed.compilation.revision_id, REVISION_ID);
  assert.equal(printed.compilation.analysis_run_id, ANALYSIS_ID);
  assert.equal(printed.compilation.status, "succeeded");
  assert.equal(printed.output.path, path.join(cwd, "application"));
  assert.equal(
    readFileSync(path.join(cwd, "application", "README.md"), "utf8"),
    "Movie Catalog\n",
  );
  // Reports and notes from the Project's directory name this Compilation.
  const record = path.join(cwd, ".firstdraft", "compilation.json");
  assert.equal(
    readFileSync(record, "utf8"),
    `{\n  "format": "firstdraft.cli-compilation/1",\n  "compilation_id": "${COMPILATION_ID}"\n}\n`,
  );
  if (process.platform !== "win32") {
    assert.equal(statSync(record).mode & 0o777, 0o600);
  }
  assert.equal(
    existsSync(
      path.join(cwd, "application", ".firstdraft", "compilation.json"),
    ),
    false,
  );
  assert.equal(
    result.stderr,
    `First Draft: Checking the approved Revision and Analysis...\nFirst Draft: Foundation Plan analysis valid.\nFirst Draft: Compiling application...\nFirst Draft: Application compiled.\n`,
  );
});

test("compile --output checks a valid analysis before compiling", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  const output = path.join(cwd, "application");
  /** @type {unknown[]} */
  const order = [];
  const directResult = {
    project: { id: PROJECT_ID, graph_version: 1 },
    compilation: { id: COMPILATION_ID, status: "succeeded" },
    output: {
      path: output,
      file_count: 264,
      manifest_sha256: "9".repeat(64),
    },
  };
  const result = await invoke([...COMPILE, "--output", "./application"], {
    cwd,
    planCompileReadStatus: async () => {
      order.push("analysis");
      return { status: 200, body: analysisBody("valid") };
    },
    planCompileDownload: async (
      /** @type {{expectedEtag: string, expected: Record<string, unknown>, output: string, onProgress: (progress: unknown) => void}} */ options,
    ) => {
      order.push("compilation");
      assert.equal(options.expectedEtag, ETAG);
      assert.deepEqual(options.expected, {
        projectId: PROJECT_ID,
        graphVersion: 1,
        headSourceSha256: HEAD_SHA256,
        revisionId: REVISION_ID,
        hasScreens: false,
        analysisRunId: ANALYSIS_ID,
        compilerRelease: COMPILER_RELEASE,
        target: TARGET,
      });
      assert.equal(options.output, "./application");
      options.onProgress({ phase: "compilation", status: "waiting" });
      options.onProgress({ phase: "compilation", status: "succeeded" });
      return directResult;
    },
  });

  assert.equal(result.status, 0);
  assert.deepEqual(order, ["analysis", "compilation"]);
  assert.deepEqual(JSON.parse(result.stdout), directResult);
  assert.equal(
    result.stderr,
    `First Draft: Checking the approved Revision and Analysis...\nFirst Draft: Foundation Plan analysis valid.\nFirst Draft: Compiling application...\nFirst Draft: Application compiled.\n`,
  );
});

test("a Compilation record that cannot be written leaves the result and says so", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  // A directory in the record's place makes the rename fail.
  mkdirSync(path.join(cwd, ".firstdraft", "compilation.json"));
  const directResult = {
    project: { id: PROJECT_ID, graph_version: 1 },
    compilation: { id: COMPILATION_ID, status: "succeeded" },
    output: { path: path.join(cwd, "application"), file_count: 1 },
  };
  const result = await invoke([...COMPILE, "--output", "./application"], {
    cwd,
    planCompileReadStatus: async () => ({
      status: 200,
      body: analysisBody("valid"),
    }),
    planCompileDownload: async () => directResult,
  });

  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), directResult);
  assert.equal(
    result.stderr,
    `First Draft: Checking the approved Revision and Analysis...\nFirst Draft: Foundation Plan analysis valid.\n` +
      `First Draft: the code is in place, but the CLI could not record Compilation ${COMPILATION_ID}, so later reports and notes may name an earlier Compilation or none. Name it in each: put it right after 'report progress' or 'report failure', and pass it with --compilation-id to a note about generated code.\n`,
  );
});

test("compile root output locks before checking status and releases after invalid analysis", async (context) => {
  if (process.platform === "win32") return context.skip();
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  writeFileSync(path.join(cwd, "notes.md"), "design notes\n");
  let compilations = 0;
  const result = await invoke([...COMPILE, "--output", "."], {
    cwd,
    planCompileReadStatus: async () => {
      assert.equal(existsSync(path.join(cwd, ROOT_TRANSACTION_NAME)), true);
      return { status: 200, body: analysisBody("issues_found") };
    },
    planCompileDownload: async () => {
      compilations += 1;
      throw new Error("Compilation must remain untouched");
    },
  });

  assertHandledFailure(result, "plan_not_valid");
  assert.equal(compilations, 0);
  assert.equal(existsSync(path.join(cwd, ROOT_TRANSACTION_NAME)), false);
  assert.equal(
    readFileSync(path.join(cwd, "notes.md"), "utf8"),
    "design notes\n",
  );
});

for (const outputArgs of [[], ["--output", "."]]) {
  test(`compile ${outputArgs.join(" ")} materializes root output`, async (context) => {
    if (process.platform === "win32") return context.skip();
    const cwd = localDirectory(context, PLAN_SOURCE, {
      api_url: "https://api.example.test",
      foundation_plan_etag: ETAG,
    });
    writeFileSync(path.join(cwd, "product-notes.md"), "Design notes\n");
    const artifact = directArtifactFixture(true);
    /** @type {{input: string | URL | Request, init: RequestInit}[]} */
    const calls = [];
    const result = await invoke([...COMPILE, ...outputArgs], {
      cwd,
      planCompileReadStatus: async () => ({
        status: 200,
        body: analysisBody("valid"),
      }),
      fetchFunction: sequenceFetch(
        [
          jsonResponse(directCompilationBody("succeeded", artifact), 202, {
            Location: directCompilationPath(),
          }),
          new Response(artifact.source, {
            status: 200,
            headers: {
              "Content-Type": ARTIFACT_MEDIA_TYPE,
              "Content-Length": String(artifact.source.byteLength),
              "Cache-Control": "no-store, no-transform",
              ETag: `"sha256:${artifact.sha256}"`,
            },
          }),
        ],
        calls,
      ),
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      calls.map((call) => [call.init.method, String(call.input)]),
      [
        ["POST", `https://api.example.test${compilationCollectionPath()}`],
        ["GET", `https://api.example.test${directArtifactPath()}`],
      ],
    );
    assert.equal(
      readFileSync(path.join(cwd, "README.md"), "utf8"),
      "Movie Catalog\n",
    );
    assert.equal(
      readFileSync(
        path.join(cwd, ".firstdraft/design/product-notes.md"),
        "utf8",
      ),
      "Design notes\n",
    );
    assert.equal(
      readFileSync(
        path.join(cwd, ".firstdraft/design/.firstdraft/foundation-plan.json"),
        "utf8",
      ),
      PLAN_SOURCE.toString("utf8"),
    );
    assert.equal(existsSync(path.join(cwd, ROOT_TRANSACTION_NAME)), false);
    const output = JSON.parse(result.stdout).output;
    assert.equal(output.path, realpathSync(cwd));
    assert.equal(
      output.root_adoption.design_path,
      path.join(realpathSync(cwd), ".firstdraft/design"),
    );
    assert.equal(output.root_adoption.moved_entry_count, 2);
    assert.equal(
      readFileSync(
        path.join(cwd, ".firstdraft/submitted-foundation-plan.json"),
        "utf8",
      ),
      PLAN_SOURCE.toString("utf8"),
    );
    assert.equal(
      readFileSync(path.join(cwd, ".firstdraft/gaps.json"), "utf8"),
      '{"gaps":[]}\n',
    );
    assert.equal(existsSync(path.join(cwd, ".firstdraft/state.json")), false);
    assert.equal(existsSync(path.join(cwd, "design")), false);
  });
}

test("Compile requires a prior publication, including in a reserved Project", async (context) => {
  for (const state of [
    {},
    { api_url: "https://api.example.test", reserved: true },
  ]) {
    const cwd = localDirectory(context, PLAN_SOURCE, state);
    const result = await invoke([...COMPILE, "--output", "application"], {
      cwd,
      fetchFunction: async () =>
        assert.fail("an unpublished Plan must stay local"),
    });
    assertHandledFailure(result, "project_not_pushed");
    assert.equal(existsSync(path.join(cwd, "application")), false);
  }
});

test("compile rechecks an absent destination after analysis", async (context) => {
  /** @type {string | undefined} */
  let cwd;
  let compilationStarts = 0;
  const server = createServer(async (request, response) => {
    await readRequestBody(request);
    if (request.method === "GET" && request.url === analysisPath()) {
      assert(cwd);
      mkdirSync(path.join(cwd, "application"));
      respondJson(response, 200, analysisBody("valid"));
      return;
    }
    if (
      request.method === "POST" &&
      request.url === compilationCollectionPath()
    ) {
      compilationStarts += 1;
    }
    response.writeHead(500).end();
  });
  const apiUrl = await listen(context, server);
  cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: apiUrl,
    foundation_plan_etag: ETAG,
  });

  const result = await invoke([...COMPILE, "--output", "./application"], {
    cwd,
    apiUrl,
  });

  assertHandledFailure(result, "invalid_output_path", 2);
  assert.equal(errorEnvelope(result.stderr).reason, "destination_exists");
  assert.equal(compilationStarts, 0);
});

test("compile --output rechecks local Plan bytes before starting work", async (context) => {
  /** @type {string | undefined} */
  let cwd;
  let compilationStarts = 0;
  const server = createServer(async (request, response) => {
    await readRequestBody(request);
    if (request.method === "GET" && request.url === analysisPath()) {
      assert(cwd);
      writeFileSync(planFilePath(cwd), Buffer.from('{"changed":true}\n'));
      respondJson(response, 200, analysisBody("valid"));
      return;
    }
    if (
      request.method === "POST" &&
      request.url === compilationCollectionPath()
    ) {
      compilationStarts += 1;
    }
    response.writeHead(500).end();
  });
  const apiUrl = await listen(context, server);
  cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: apiUrl,
    foundation_plan_etag: ETAG,
  });
  const output = path.join(cwd, "application");
  const result = await invoke([...COMPILE, "--output", "./application"], {
    cwd,
    apiUrl,
  });

  assertHandledFailure(result, "local_plan_changed");
  assert.equal(compilationStarts, 0);
  assert.equal(existsSync(output), false);
});

test("an opaque ETag cannot identify the published Plan", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: '"opaque"',
  });
  const result = await invoke([...COMPILE, "--output", "application"], {
    cwd,
    fetchFunction: async () =>
      assert.fail("an invalid saved ETag cannot start a request"),
  });
  assertHandledFailure(result, "invalid_configuration", 2);
});

test("a mismatched or unpinned 202 cannot authorize polling or output", async (context) => {
  for (const change of [
    { revision_id: undefined },
    { revision_id: null },
    { revision_id: COMPILATION_ID },
    { analysis_run_id: STALE_ANALYSIS_ID },
    { screen_revision_id: REVISION_ID },
  ]) {
    const cwd = localDirectory(context, PLAN_SOURCE, {
      api_url: "https://api.example.test",
      foundation_plan_etag: ETAG,
    });
    const started = directCompilationBody("queued");
    /** @type {{input:string|URL|Request,init:RequestInit}[]} */
    const calls = [];
    const result = await invoke([...COMPILE, "--output", "application"], {
      cwd,
      fetchFunction: sequenceFetch(
        [
          jsonResponse(analysisBody("valid")),
          jsonResponse(
            { ...started, compilation: { ...started.compilation, ...change } },
            202,
            { Location: directCompilationPath() },
          ),
        ],
        calls,
      ),
    });
    assertHandledFailure(result, "request_outcome_unknown");
    assert.equal(errorEnvelope(result.stderr).phase, "compilation");
    assert.deepEqual(
      calls.map((call) => call.init.method),
      ["GET", "POST"],
    );
    assert.equal(existsSync(path.join(cwd, "application")), false);
  }
});

test("compile --output never retries an ambiguous Compilation start", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  let requests = 0;
  const result = await invoke([...COMPILE, "--output", "./application"], {
    cwd,
    planCompileReadStatus: async () => ({
      status: 200,
      body: analysisBody("valid"),
    }),
    fetchFunction: async () => {
      requests += 1;
      throw new Error("network failure");
    },
  });

  assertHandledFailure(result, "request_outcome_unknown");
  assert.equal(errorEnvelope(result.stderr).phase, "compilation");
  assert.equal(requests, 1);
  assert.equal(existsSync(path.join(cwd, "application")), false);
});

test("direct Compilation start maps rejection and ambiguity without retrying", async (context) => {
  const cases = [
    {
      name: "validated 408 problem",
      response: problemResponse(408, "request_timeout", "Try later."),
      error: "request_outcome_unknown",
      status: 408,
      responseCode: "request_timeout",
    },
    {
      name: "validated 503 problem",
      response: problemResponse(503, "service_unavailable", "Try later."),
      error: "request_outcome_unknown",
      status: 503,
      responseCode: "service_unavailable",
    },
    {
      name: "unvalidated 503 body",
      response: jsonResponse({ secret: "start-response-canary" }, 503),
      error: "request_outcome_unknown",
      status: 503,
    },
    {
      name: "authentication rejection",
      response: problemResponse(
        401,
        "authentication_required",
        "Provide a token.",
      ),
      error: "authentication_required",
      status: 401,
      responseCode: "authentication_required",
    },
    ...[
      { status: 400, code: "invalid_precondition" },
      { status: 428, code: "precondition_required" },
      { status: 412, code: "precondition_failed" },
      { status: 412, code: "screen_review_changed" },
    ].map(({ status, code }) => ({
      name: code,
      response: problemResponse(status, code, "Check the approved inputs."),
      error: "compilation_start_rejected",
      status,
      responseCode: code,
    })),
    {
      name: "validated client rejection",
      response: problemResponse(422, "compilation_rejected", "Fix the Plan."),
      error: "compilation_start_rejected",
      status: 422,
      responseCode: "compilation_rejected",
    },
  ];

  for (const example of cases) {
    const cwd = localDirectory(context, PLAN_SOURCE, {
      api_url: "https://api.example.test",
      foundation_plan_etag: ETAG,
    });
    /** @type {unknown[]} */
    const calls = [];
    const result = await invoke([...COMPILE, "--output", "./application"], {
      cwd,
      planCompileReadStatus: async () => ({
        status: 200,
        body: analysisBody("valid"),
      }),
      fetchFunction: sequenceFetch([example.response], calls),
    });

    const envelope = errorEnvelope(result.stderr);
    assert.equal(result.status, 1, example.name);
    assert.equal(result.stdout, "", example.name);
    assert.equal(
      envelope.error,
      example.error,
      `${example.name}: ${JSON.stringify(envelope)}`,
    );
    assert.equal(envelope.status, example.status, example.name);
    assert.equal(calls.length, 1, example.name);
    if (example.status === 412)
      assert.match(envelope.detail, /approval for the exact pair/);
    if (example.error === "request_outcome_unknown") {
      assert.equal(envelope.phase, "compilation", example.name);
    }
    if (example.responseCode === undefined) {
      assert.equal("response" in envelope, false, example.name);
    } else {
      assert.equal(envelope.response.code, example.responseCode, example.name);
    }
    assert.doesNotMatch(
      result.stderr,
      /start-response-canary|fd_[a-z]+/,
      example.name,
    );
    assert.equal(existsSync(path.join(cwd, "application")), false);
  }
});

test("post-start failures retain one recoverable Compilation identity", async (context) => {
  const artifact = directArtifactFixture();
  const queued = directCompilationBody("queued");
  const succeeded = directCompilationBody("succeeded", artifact);
  /** @type {{name: string, initial: ReturnType<typeof directCompilationBody>, response: (output: string) => Promise<Response>, error: string, command?: string, status: string}[]} */
  const cases = [
    {
      name: "status unavailable",
      initial: queued,
      response: async () =>
        problemResponse(503, "status_unavailable", "Try later."),
      error: "compilation_status_unavailable",
      command: "compilation status",
      status: "queued",
    },
    {
      name: "status invalid",
      initial: queued,
      response: async () => jsonResponse({ secret: "status-response-canary" }),
      error: "invalid_compilation_status",
      command: "current.compilation.id",
      status: "queued",
    },
    {
      name: "status authentication",
      initial: queued,
      response: async () =>
        problemResponse(401, "authentication_required", "Provide a token."),
      error: "authentication_required",
      status: "queued",
    },
    {
      name: "artifact unavailable",
      initial: succeeded,
      response: async () =>
        problemResponse(503, "artifact_unavailable", "Try later."),
      error: "artifact_unavailable",
      command: "compilation download",
      status: "succeeded",
    },
    {
      name: "artifact authentication",
      initial: succeeded,
      response: async () =>
        problemResponse(401, "authentication_required", "Provide a token."),
      error: "authentication_required",
      status: "succeeded",
    },
    {
      name: "artifact invalid",
      initial: succeeded,
      response: async () =>
        new Response(artifact.source, {
          status: 200,
          headers: {
            "Content-Type": ARTIFACT_MEDIA_TYPE,
            "Content-Length": String(artifact.source.byteLength),
            ETag: `"sha256:${artifact.sha256}"`,
          },
        }),
      error: "invalid_artifact",
      command: "current.compilation.id",
      status: "succeeded",
    },
    {
      name: "materialization failure",
      initial: succeeded,
      response: async (output) => {
        mkdirSync(output);
        return new Response(artifact.source, {
          status: 200,
          headers: {
            "Content-Type": ARTIFACT_MEDIA_TYPE,
            "Content-Length": String(artifact.source.byteLength),
            "Cache-Control": "no-store, no-transform",
            ETag: `"sha256:${artifact.sha256}"`,
          },
        });
      },
      error: "materialization_failed",
      command: "compilation download",
      status: "succeeded",
    },
  ];

  for (const example of cases) {
    const cwd = localDirectory(context, PLAN_SOURCE, {
      api_url: "https://api.example.test",
      foundation_plan_etag: ETAG,
    });
    const output = path.join(cwd, "application");
    /** @type {unknown[]} */
    const calls = [];
    const next = () => example.response(output);
    const result = await invoke([...COMPILE, "--output", "./application"], {
      cwd,
      planCompileReadStatus: async () => ({
        status: 200,
        body: analysisBody("valid"),
      }),
      fetchFunction: sequenceFetch(
        [
          jsonResponse(example.initial, 202, {
            Location: directCompilationPath(),
          }),
          next,
        ],
        calls,
      ),
      compilationSleep: async () => {},
    });

    const envelope = errorEnvelope(result.stderr);
    assert.equal(result.status, 1, example.name);
    assert.equal(result.stdout, "", example.name);
    assert.equal(
      envelope.error,
      example.error,
      `${example.name}: ${JSON.stringify(envelope)}`,
    );
    assert.equal(envelope.current.compilation.id, COMPILATION_ID, example.name);
    assert.equal(
      envelope.current.compilation.status,
      example.status,
      example.name,
    );
    assert.equal(calls.length, 2, example.name);
    if (example.command !== undefined) {
      assert.match(envelope.detail, new RegExp(example.command), example.name);
    }
    assert.doesNotMatch(
      result.stderr,
      /status-response-canary|fd_[a-z]+/,
      example.name,
    );
  }
});

test("direct Compilation timeout names read-only retained-ID recovery", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  const queued = directCompilationBody("queued");
  /** @type {unknown[]} */
  const calls = [];
  let now = 0;
  const result = await invoke([...COMPILE, "--output", "./application"], {
    cwd,
    planCompileReadStatus: async () => ({
      status: 200,
      body: analysisBody("valid"),
    }),
    fetchFunction: sequenceFetch(
      [
        jsonResponse(queued, 202, {
          Location: directCompilationPath(),
        }),
      ],
      calls,
    ),
    compilationNow: () => now,
    compilationSleep: async () => {
      now = 600_000;
    },
  });

  assertHandledFailure(result, "compilation_wait_timed_out");
  const envelope = errorEnvelope(result.stderr);
  assert.equal(envelope.current.compilation.id, COMPILATION_ID);
  assert.equal(envelope.current.compilation.status, "queued");
  assert.match(envelope.detail, /firstdraft compilation status/);
  assert.match(envelope.detail, /do not rerun 'firstdraft compile'/);
  assert.equal(calls.length, 1);
});

test("Compile does not wait for an unfinished Analysis to become reviewable", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  const processing = analysisBody("processing");
  /** @type {{input:string|URL|Request,init:RequestInit}[]} */
  const calls = [];
  const result = await invoke([...COMPILE, "--output", "application"], {
    cwd,
    fetchFunction: sequenceFetch([jsonResponse(processing)], calls),
  });
  assertHandledFailure(result, "plan_not_valid");
  assert.deepEqual(errorEnvelope(result.stderr).current, processing);
  assert.deepEqual(
    calls.map((call) => call.init.method),
    ["GET"],
  );
});

test("Compile refuses a stale or missing approved pair without following a replacement", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  const current = analysisBody("valid");
  for (const body of [
    analysisBody("valid", 1, STALE_ANALYSIS_ID),
    {
      ...current,
      project: {
        ...current.project,
        revision: { id: COMPILATION_ID, has_screens: false },
      },
    },
    { ...current, project: { ...current.project, revision: null } },
  ]) {
    /** @type {{input:string|URL|Request,init:RequestInit}[]} */
    const calls = [];
    const result = await invoke([...COMPILE, "--output", "application"], {
      cwd,
      fetchFunction: sequenceFetch([jsonResponse(body)], calls),
    });
    assertHandledFailure(result, "analysis_changed");
    assert.deepEqual(errorEnvelope(result.stderr).current, body);
    assert.deepEqual(
      calls.map((c) => c.init.method),
      ["GET"],
    );
    assert.equal(existsSync(path.join(cwd, "application")), false);
  }
});

test("compile rejects an older Head at the accepted graph version", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  const olderHead = "0".repeat(64);
  let compilations = 0;
  const result = await invoke([...COMPILE, "--output", "application"], {
    cwd,
    fetchFunction: sequenceFetch([
      jsonResponse(analysisBody("valid", 1, ANALYSIS_ID, olderHead)),
    ]),
    planCompileDownload: async () => {
      compilations += 1;
      return compiledResult(cwd);
    },
  });

  assertHandledFailure(result, "analysis_changed");
  assert.equal(
    errorEnvelope(result.stderr).current.analysis.head_source_sha256,
    olderHead,
  );
  assert.equal(compilations, 0);
});

test("Compile preserves unpublished local edits, including invalid and whitespace-only edits", async (context) => {
  for (const source of [
    Buffer.from("{"),
    Buffer.concat([PLAN_SOURCE, Buffer.from("\n")]),
  ]) {
    const cwd = localDirectory(context, source, {
      api_url: "https://api.example.test",
      foundation_plan_etag: ETAG,
    });
    /** @type {{input:string|URL|Request,init:RequestInit}[]} */
    const calls = [];
    const result = await invoke([...COMPILE, "--output", "application"], {
      cwd,
      fetchFunction: sequenceFetch(
        [jsonResponse(analysisBody("valid"))],
        calls,
      ),
    });
    assertHandledFailure(result, "local_plan_changed");
    assert.deepEqual(
      calls.map((c) => c.init.method),
      ["GET"],
    );
    assert.deepEqual(readFileSync(planFilePath(cwd)), source);
    assert.equal(existsSync(path.join(cwd, "application")), false);
  }
});

test("semantic and failed analysis stop before Compilation with structured status", async (context) => {
  for (const status of ["issues_found", "analysis_failed"]) {
    const cwd = localDirectory(context, PLAN_SOURCE, {
      api_url: "https://api.example.test",
      foundation_plan_etag: ETAG,
    });
    let compilations = 0;
    const current = analysisBody(status);
    const result = await invoke([...COMPILE, "--output", "application"], {
      cwd,
      planCompileReadStatus: async () => ({ status: 200, body: current }),
      planCompileDownload: async () => {
        compilations += 1;
        return compiledResult(cwd);
      },
    });

    assertHandledFailure(result, "plan_not_valid");
    assert.deepEqual(errorEnvelope(result.stderr).current, current);
    assert.equal(compilations, 0);
  }
});

test("recurring diagnostics remain repairable and never start a Compilation", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  let compilations = 0;
  const current = analysisBody("issues_found");
  const options = {
    cwd,
    planCompileReadStatus: async () => ({ status: 200, body: current }),
    planCompileDownload: async () => {
      compilations += 1;
      return compiledResult(cwd);
    },
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await invoke(
      [...COMPILE, "--output", "application"],
      options,
    );
    assertHandledFailure(result, "plan_not_valid");
    assert.equal(
      errorEnvelope(result.stderr).current.analysis.diagnostics[0].code,
      "reference_missing",
    );
  }
  assert.equal(compilations, 0);
});

test("analysis failures and rejected reads have distinct errors", async (context) => {
  /** @type {[Response | (() => Promise<Response>), string][]} */
  const analysisFailures = [
    [
      async () => {
        throw new TypeError("analysis network failure");
      },
      "analysis_status_unavailable",
    ],
    [
      new Response('{"canary":"invalid"}', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
      "invalid_analysis_status",
    ],
    [
      problemResponse(503, "analysis_unavailable", "Try later."),
      "analysis_status_rejected",
    ],
  ];
  for (const [response, error] of analysisFailures) {
    const cwd = localDirectory(context, PLAN_SOURCE, {
      api_url: "https://api.example.test",
      foundation_plan_etag: ETAG,
    });
    const result = await invoke([...COMPILE, "--output", "application"], {
      cwd,
      apiUrl: "https://api.example.test",
      fetchFunction: sequenceFetch([response]),
    });
    assertHandledFailure(result, error);
    assert.doesNotMatch(result.stderr, /canary|network failure/);
  }
});

test("local output preflight rejects an existing directory before reading Plan state", async (context) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "firstdraft-output-preflight-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, "existing"));
  const result = await invoke([...COMPILE, "--output", "existing"], {
    cwd,
    fetchFunction: async () => assert.fail("No request should be sent"),
  });
  assertHandledFailure(result, "invalid_output_path", 2);
});

test("help and invalid direct-output syntax have no prerequisites", async () => {
  const inaccessible = () => {
    throw new Error("dependency must remain inaccessible");
  };
  for (const argv of [
    ["compile", "--help"],
    ["compile", "-h"],
    ["compile", "--help", "--help"],
  ]) {
    const help = await invoke(argv, {
      cwd: process.cwd(),
      apiToken: undefined,
      getCwd: inaccessible,
      fetchFunction: inaccessible,
    });
    assert.deepEqual(
      { status: help.status, stdout: help.stdout, stderr: help.stderr },
      { status: 0, stdout: PLAN_COMPILE_HELP, stderr: "" },
    );
  }

  for (const argv of [
    ["compile"],
    ["compile", "--output", "application"],
    ["compile", "--revision", REVISION_ID],
    ["compile", "--analysis", ANALYSIS_ID],
    [
      "compile",
      "--revision",
      "01900000-0000-7000-8000-00000000201A",
      "--analysis",
      ANALYSIS_ID,
    ],
    [
      "compile",
      "--revision",
      REVISION_ID,
      "--analysis",
      "01900000-0000-4000-8000-000000002003",
    ],
    [...COMPILE, "--analysis", ANALYSIS_ID],
    [...COMPILE, "--revision", REVISION_ID],
    [...COMPILE, "--output"],
    [...COMPILE, "--output", "one", "--output", "two"],
    [...COMPILE, "application"],
    [...COMPILE, "--github"],
    [...COMPILE, "canary-secret"],
    [...COMPILE, "--canary-secret"],
  ]) {
    const invalid = await invoke(argv, {
      cwd: process.cwd(),
      apiToken: undefined,
      getCwd: inaccessible,
      fetchFunction: inaccessible,
    });
    assertHandledFailure(invalid, "invalid_arguments", 2);
    assert.doesNotMatch(invalid.stderr, /canary-secret/);
  }
});

/** @param {string} cwd */
function compiledResult(cwd) {
  return {
    project: { id: PROJECT_ID, graph_version: 1 },
    compilation: { id: COMPILATION_ID, status: "succeeded" },
    output: { path: path.join(cwd, "application"), file_count: 1 },
  };
}

/** @param {string} status @param {number} [graphVersion] @param {string} [analysisId] @param {string} [headSourceSha256] */
function analysisBody(
  status,
  graphVersion = 1,
  analysisId = ANALYSIS_ID,
  headSourceSha256 = HEAD_SHA256,
) {
  const gapSet =
    status === "valid" ? emptyGapSet({ graphVersion, headSourceSha256 }) : null;
  return {
    project: {
      id: PROJECT_ID,
      graph_version: graphVersion,
      revision: { id: REVISION_ID, has_screens: false },
    },
    analysis: {
      id: analysisId,
      graph_version: graphVersion,
      head_source_sha256: headSourceSha256,
      analyzer_release: ANALYZER_RELEASE,
      compiler_release: COMPILER_RELEASE,
      target: TARGET,
      status,
      diagnostics:
        status === "issues_found"
          ? [structuredDiagnostic("reference_missing")]
          : status === "analysis_failed"
            ? [structuredDiagnostic("analysis_failed")]
            : [],
      gap_set: gapSet,
      gap_set_sha256:
        gapSet === null
          ? null
          : sha256(Buffer.from(`${JSON.stringify(gapSet, null, 2)}\n`)),
      started_at: STARTED_AT,
      completed_at: status === "processing" ? null : COMPLETED_AT,
    },
  };
}

/** @param {{graphVersion: number, headSourceSha256: string}} identity */
function emptyGapSet({ graphVersion, headSourceSha256 }) {
  return {
    format: "firstdraft.foundation-gaps/2",
    source: { sha256: headSourceSha256 },
    project: { id: PROJECT_ID, graph_version: graphVersion },
    analysis: { release: ANALYZER_RELEASE },
    compiler_release: COMPILER_RELEASE,
    target: TARGET,
    gaps: [],
  };
}

/** @param {string} status @param {ReturnType<typeof directArtifactFixture>} [artifact] */
function directCompilationBody(status, artifact) {
  const terminal = ["succeeded", "failed", "cancelled"].includes(status);
  return {
    project: { id: PROJECT_ID, graph_version: 1 },
    compilation: {
      id: COMPILATION_ID,
      revision_id: REVISION_ID,
      analysis_run_id: ANALYSIS_ID,
      graph_version: 1,
      head_source_sha256: HEAD_SHA256,
      status,
      compiler_release: COMPILER_RELEASE,
      target: TARGET,
      status_path: directCompilationPath(),
      cancel_path: `${directCompilationPath()}/cancel`,
      artifact:
        status === "succeeded" && artifact
          ? {
              path: directArtifactPath(),
              sha256: artifact.sha256,
              media_type: ARTIFACT_MEDIA_TYPE,
              byte_size: artifact.source.byteLength,
            }
          : null,
      failure:
        status === "failed"
          ? {
              phase: "render",
              code: "render_failed",
              message: "Rendering failed.",
            }
          : null,
      created_at: "2026-08-04T12:00:00.000000Z",
      started_at: status === "queued" ? null : "2026-08-04T12:00:01.000000Z",
      completed_at: terminal ? "2026-08-04T12:00:02.000000Z" : null,
    },
  };
}

/** @param {boolean} [withContext] */
function directArtifactFixture(withContext = false) {
  const contents = Buffer.from("Movie Catalog\n");
  const file = {
    path: "README.md",
    sha256: sha256(contents),
    mode: 0o644,
    owner: "renderer:readme",
    source_subject_uuids: [],
    contents_base64: contents.toString("base64"),
  };
  const files = [file];
  if (withContext) {
    for (const [filePath, source] of [
      [".firstdraft/gaps.json", Buffer.from('{"gaps":[]}\n')],
      [".firstdraft/submitted-foundation-plan.json", PLAN_SOURCE],
    ]) {
      const contents = /** @type {Buffer} */ (source);
      files.push({
        ...file,
        path: String(filePath),
        sha256: sha256(contents),
        contents_base64: contents.toString("base64"),
      });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  const metadata = {
    files: files.map(({ path, sha256, mode, owner, source_subject_uuids }) => ({
      path,
      sha256,
      mode,
      owner,
      source_subject_uuids,
    })),
  };
  const body = {
    format: "firstdraft.compilation-artifact/1",
    provenance: {
      compilation_id: COMPILATION_ID,
      project_id: PROJECT_ID,
      graph_version: 1,
      head_source_sha256: HEAD_SHA256,
      foundation_plan: {
        format: FOUNDATION_PLAN_FORMAT,
        sha256: HEAD_SHA256,
      },
      analysis: { id: ANALYSIS_ID, release: ANALYZER_RELEASE },
      compiler_release: COMPILER_RELEASE,
      target: TARGET,
      core: {
        repository: "firstdraft/foundation-rails-core",
        revision: "2".repeat(40),
        sha256: "3".repeat(64),
      },
    },
    manifest_sha256: sha256(Buffer.from(JSON.stringify(metadata))),
    files,
  };
  const source = Buffer.from(JSON.stringify(body));
  return { source, sha256: sha256(source) };
}

/** @param {string} code */
function structuredDiagnostic(code) {
  return {
    code,
    severity: "error",
    message: "Resolve the referenced subject.",
    location: { source_pointer: "/entities/0" },
    subject: null,
    related_locations: [],
    suggestions: [],
  };
}

function analysisPath() {
  return `/v1/projects/${PROJECT_ID}/analysis`;
}

function compilationCollectionPath() {
  return `/v1/projects/${PROJECT_ID}/compilations`;
}

function directCompilationPath() {
  return `${compilationCollectionPath()}/${COMPILATION_ID}`;
}

function directArtifactPath() {
  return `${directCompilationPath()}/artifact`;
}

/** @param {import("node:test").TestContext} context @param {Buffer} source @param {Record<string, unknown>} [extraState] */
function localDirectory(context, source, extraState = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), "firstdraft-plan-compile-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".firstdraft"));
  writeFileSync(
    path.join(cwd, ".firstdraft", "state.json"),
    `${JSON.stringify({ format: "firstdraft.cli-state/1", project_id: PROJECT_ID, ...extraState }, null, 2)}\n`,
    { mode: 0o600 },
  );
  writeFileSync(planFilePath(cwd), source);
  return cwd;
}

/** @param {string} cwd */
function planFilePath(cwd) {
  return path.join(cwd, ".firstdraft", "foundation-plan.json");
}

/** @param {readonly string[]} argv @param {Record<string, unknown>} [options] */
async function invoke(argv, options = {}) {
  /** @type {string[]} */
  const stdoutWrites = [];
  let stderr = "";
  const status = await run({
    argv,
    stdout: { write: (text) => stdoutWrites.push(text) },
    stderr: { write: (text) => (stderr += text) },
    apiToken: API_TOKEN,
    ...options,
  });
  return { status, stdout: stdoutWrites.join(""), stdoutWrites, stderr };
}

/** @param {{status: number, stdout: string, stderr: string}} result @param {string} error @param {number} [status] */
function assertHandledFailure(result, error, status = 1) {
  assert.equal(result.status, status);
  assert.equal(result.stdout, "");
  assert.equal(errorEnvelope(result.stderr).error, error);
}

/** @param {string} stderr */
function errorEnvelope(stderr) {
  const structured = stderr
    .split("\n")
    .filter((line) => !line.startsWith("First Draft: "))
    .join("\n");
  return JSON.parse(structured);
}

/** @param {(Response | (() => Promise<Response>))[]} responses @param {unknown[]} [calls] */
function sequenceFetch(responses, calls = []) {
  return async (
    /** @type {string | URL | Request} */ input,
    /** @type {RequestInit} */ init,
  ) => {
    calls.push({ input, init });
    const response = responses.shift();
    assert(response, "unexpected request");
    return typeof response === "function" ? response() : response;
  };
}

/** @param {unknown} body @param {number} [status] @param {Record<string, string>} [headers] */
function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** @param {number} status @param {string} code @param {string} detail */
function problemResponse(status, code, detail) {
  return new Response(
    JSON.stringify({
      type: "about:blank",
      title: "Service Unavailable",
      status,
      code,
      detail,
    }),
    { status, headers: { "Content-Type": "application/problem+json" } },
  );
}

/** @param {import("node:http").ServerResponse} response @param {number} status @param {unknown} body @param {Record<string, string>} [headers] */
function respondJson(response, status, body, headers = {}) {
  const source = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": source.byteLength,
    ...headers,
  });
  response.end(source);
}

/** @param {import("node:http").IncomingMessage} request */
async function readRequestBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** @param {import("node:test").TestContext} context @param {import("node:http").Server} server */
async function listen(context, server) {
  await new Promise((/** @type {(value?: void) => void} */ resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  context.after(
    () =>
      new Promise((/** @type {(value?: void) => void} */ resolve) => {
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

/** @param {Buffer} value */
function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** @param {import("node:test").TestContext} context */
function publishedBoard(context) {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
    reserved: true,
  });
  const screensDirectory = path.join(cwd, "screens");
  mkdirSync(screensDirectory);
  const sources = {
    "ballot.html":
      "<link rel='stylesheet' href='theme.css'><button>Submit</button>",
    "theme.css": "button{color:purple}",
    "board.json": JSON.stringify({
      assets: ["theme.css"],
      screens: [{ id: "ballot", name: "Ballot", source: "ballot.html" }],
    }),
  };
  for (const [name, source] of Object.entries(sources))
    writeFileSync(path.join(screensDirectory, name), source);
  writeFileSync(
    path.join(cwd, ".firstdraft", "screen-review.json"),
    JSON.stringify({
      id: REVISION_ID,
      plan_sha256: HEAD_SHA256,
      files: Object.fromEntries(
        Object.entries(sources).map(([name, source]) => [
          name,
          sha256(Buffer.from(source)),
        ]),
      ),
    }),
  );
  const current = analysisBody("valid");
  current.project.revision.has_screens = true;
  return { cwd, sources, current };
}

test("a Screen Revision requires a matching receipt, Plan and local board at start", async (context) => {
  for (const change of [
    "missing receipt",
    "different receipt",
    "Plan",
    "board",
    "HTML",
    "asset",
  ]) {
    const { cwd, current } = publishedBoard(context);
    const receipt = path.join(cwd, ".firstdraft", "screen-review.json");
    /** @type {string[]} */
    const calls = [];
    const result = await invoke([...COMPILE, "--output", "application"], {
      cwd,
      fetchFunction: async (
        /** @type {string | URL | Request} */ _input,
        /** @type {RequestInit|undefined} */ init,
      ) => {
        calls.push(String(init?.method));
        if (change === "missing receipt") rmSync(receipt);
        else if (change === "different receipt") {
          const stored = JSON.parse(readFileSync(receipt, "utf8"));
          writeFileSync(
            receipt,
            JSON.stringify({ ...stored, id: COMPILATION_ID }),
          );
        } else if (change === "Plan") writeFileSync(planFilePath(cwd), "{}");
        else if (change === "board")
          writeFileSync(path.join(cwd, "screens/board.json"), "{}");
        else
          writeFileSync(
            path.join(
              cwd,
              "screens",
              change === "HTML" ? "ballot.html" : "theme.css",
            ),
            "edited",
          );
        return jsonResponse(current);
      },
    });
    assertHandledFailure(result, "screen_review_failed");
    assert.deepEqual(calls, ["GET"], change);
    assert.equal(existsSync(path.join(cwd, "application")), false);
  }
});

test("a Screen start must echo the selected board as well as the approved pair", async (context) => {
  for (const screen_revision_id of [undefined, COMPILATION_ID]) {
    const { cwd, current } = publishedBoard(context);
    const started = directCompilationBody("queued");
    const result = await invoke([...COMPILE, "--output", "application"], {
      cwd,
      fetchFunction: sequenceFetch([
        jsonResponse(current),
        jsonResponse(
          {
            ...started,
            compilation: { ...started.compilation, screen_revision_id },
          },
          202,
          { Location: directCompilationPath() },
        ),
      ]),
    });
    assertHandledFailure(result, "request_outcome_unknown");
    assert.equal(errorEnvelope(result.stderr).phase, "compilation");
  }
});

for (const outputName of [".", "application"]) {
  test(`Compile pins the reviewed pair and preserves its selected source in ${outputName}`, async (context) => {
    if (process.platform === "win32" && outputName === ".")
      return context.skip();
    const { cwd, sources, current } = publishedBoard(context);
    const artifact = directArtifactFixture(true);
    /** @type {{input:string|URL|Request,init:RequestInit}[]} */
    const calls = [];
    const selectedCompilation = directCompilationBody("succeeded", artifact);
    const linkedCompilation = {
      ...selectedCompilation,
      compilation: {
        ...selectedCompilation.compilation,
        screen_revision_id: REVISION_ID,
      },
    };
    const responses = [
      jsonResponse(current),
      jsonResponse(linkedCompilation, 202, {
        Location: directCompilationPath(),
      }),
      new Response(artifact.source, {
        headers: {
          "Content-Type": ARTIFACT_MEDIA_TYPE,
          "Content-Length": String(artifact.source.byteLength),
          "Cache-Control": "no-store, no-transform",
          etag: '"sha256:' + artifact.sha256 + '"',
        },
      }),
    ];
    const result = await invoke([...COMPILE, "--output", outputName], {
      cwd,
      fetchFunction: sequenceFetch(responses, calls),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      calls.map((call) => call.init.method),
      ["GET", "POST", "GET"],
    );
    const headers = new Headers(calls[1]?.init.headers);
    assert.equal(headers.get("FirstDraft-Revision"), REVISION_ID);
    assert.equal(headers.get("FirstDraft-Analysis-Run"), ANALYSIS_ID);
    assert.equal(headers.has("FirstDraft-Screen-Revision"), false);
    assert.equal(headers.get("If-Match"), ETAG);
    for (const [name, source] of Object.entries(sources))
      assert.equal(
        readFileSync(
          path.join(cwd, outputName, ".firstdraft", "design", "screens", name),
          "utf8",
        ),
        source,
      );
  });
}

test("a lost start reuses its request ID for the approved pair across sessions, including a terminal replay", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  const artifact = directArtifactFixture();
  /** @type {string[]} */
  const keys = [];
  /** @param {string} analysis @param {string} output @param {boolean} [recover] */
  async function attempt(analysis, output, recover = false) {
    return invoke(
      [
        "compile",
        "--revision",
        REVISION_ID,
        "--analysis",
        analysis,
        "--output",
        output,
      ],
      {
        cwd,
        fetchFunction: async (
          /** @type {string|Request|URL} */ input,
          /** @type {RequestInit|undefined} */ init,
        ) => {
          if (init?.method === "POST") {
            const headers = new Headers(init.headers);
            const key = headers.get("FirstDraft-Request-Id");
            assert(key);
            assert.match(
              key,
              /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
            );
            keys.push(key);
            if (!recover) throw Error("response lost");
            return jsonResponse(
              directCompilationBody("succeeded", artifact),
              202,
              { Location: directCompilationPath() },
            );
          }
          if (String(input).endsWith("/analysis"))
            return jsonResponse(analysisBody("valid", 1, analysis));
          assert.equal(new URL(String(input)).pathname, directArtifactPath());
          return new Response(artifact.source, {
            headers: {
              "Content-Type": ARTIFACT_MEDIA_TYPE,
              "Content-Length": String(artifact.source.byteLength),
              "Cache-Control": "no-store, no-transform",
              ETag: '"sha256:' + artifact.sha256 + '"',
            },
          });
        },
      },
    );
  }
  assertHandledFailure(
    await attempt(ANALYSIS_ID, "app"),
    "request_outcome_unknown",
  );
  assertHandledFailure(
    await attempt(STALE_ANALYSIS_ID, "app"),
    "request_outcome_unknown",
  );
  const recovered = await attempt(ANALYSIS_ID, "app", true);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).compilation.id, COMPILATION_ID);
  assertHandledFailure(
    await attempt(ANALYSIS_ID, "new-app"),
    "request_outcome_unknown",
  );
  assert.equal(keys.length, 4);
  assert.equal(keys[0], keys[2]);
  assert.notEqual(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[3]);
});

test("a pinned fetch can recover an earlier Screen-linked download with a newer dirty draft", async (context) => {
  const { cwd, sources } = publishedBoard(context);
  const manifest = sourceManifest(
    loadSources(cwd, true),
    PLAN_SOURCE.toString(),
  );
  const decisions = {
    reports: [],
    highlights: [{ question: "How does voting work?" }],
  };
  const revision = {
    id: REVISION_ID,
    plan_sha256: HEAD_SHA256,
    has_screens: true,
  };
  const artifact = directArtifactFixture(true);
  const old = directCompilationBody("succeeded", artifact);
  const retained = {
    ...old,
    compilation: { ...old.compilation, screen_revision_id: REVISION_ID },
  };
  const dirty = "unfinished";
  writeFileSync(planFilePath(cwd), dirty);
  writeFileSync(path.join(cwd, "screens", "ballot.html"), dirty);
  writeFileSync(
    path.join(cwd, ".firstdraft", "screen-review.json"),
    JSON.stringify({
      ...revision,
      id: "01900000-0000-7000-8000-000000002012",
      files: {},
    }),
  );
  const fetched = path.join(cwd, "recovered");
  /** @type {{input:string|URL|Request,init:RequestInit}[]} */
  const calls = [];
  const fetchFunction = sequenceFetch(
    [
      jsonResponse({
        project: { id: PROJECT_ID },
        revision,
        plan_source: PLAN_SOURCE.toString(),
        manifest,
        decisions,
      }),
      jsonResponse(retained),
      new Response(artifact.source, {
        headers: {
          "Content-Type": ARTIFACT_MEDIA_TYPE,
          "Content-Length": String(artifact.source.byteLength),
          "Cache-Control": "no-store, no-transform",
          ETag: '"sha256:' + artifact.sha256 + '"',
        },
      }),
    ],
    calls,
  );
  const result = await invoke(
    ["revision", "fetch", "--revision", REVISION_ID, "--output", fetched],
    { cwd, fetchFunction },
  );
  assert.equal(result.status, 0, result.stderr);
  const downloaded = await invoke(
    ["compilation", "download", COMPILATION_ID, "--output", "app"],
    { cwd: fetched, fetchFunction },
  );
  assert.equal(downloaded.status, 0, downloaded.stderr);
  assert.deepEqual(
    calls.map((c) => c.init.method),
    ["GET", "GET", "GET"],
  );
  assert.equal(
    readFileSync(
      path.join(
        fetched,
        "app",
        ".firstdraft",
        "design",
        "screens",
        "ballot.html",
      ),
      "utf8",
    ),
    sources["ballot.html"],
  );
  assert.deepEqual(
    JSON.parse(
      readFileSync(path.join(fetched, ".firstdraft", "decisions.json"), "utf8"),
    ),
    decisions,
  );
  assert.equal(readFileSync(planFilePath(cwd), "utf8"), dirty);
  assert.equal(
    readFileSync(path.join(cwd, "screens", "ballot.html"), "utf8"),
    dirty,
  );
});

test("a damaged Compile journal is preserved and identified before another start", async (context) => {
  const cwd = localDirectory(context, PLAN_SOURCE, {
    api_url: "https://api.example.test",
    foundation_plan_etag: ETAG,
  });
  const argv = [...COMPILE, "--output", "recovered-app"];
  const failed = await invoke(argv, {
    cwd,
    fetchFunction: sequenceFetch([
      jsonResponse(analysisBody("valid")),
      async () => {
        throw Error("lost");
      },
    ]),
  });
  assertHandledFailure(failed, "request_outcome_unknown");
  const dir = path.join(cwd, ".firstdraft");
  const name = readdirSync(dir).find((name) =>
    name.startsWith("compile-request-"),
  );
  assert(name);
  const journal = path.join(dir, name);
  for (const damaged of ["{", "{}", "x".repeat(4097)]) {
    writeFileSync(journal, damaged);
    /** @type {{init:RequestInit}[]} */
    const calls = [];
    const attempt = await invoke(argv, {
      cwd,
      fetchFunction: sequenceFetch(
        [jsonResponse(analysisBody("valid"))],
        calls,
      ),
    });
    assertHandledFailure(attempt, "local_input_unreadable");
    assert.match(
      errorEnvelope(attempt.stderr).detail,
      /Compile request.*Preserve the planning folder/,
    );
    assert.deepEqual(
      calls.map((c) => c.init.method),
      ["GET"],
    );
    assert.equal(readFileSync(journal, "utf8"), damaged);
  }
});
