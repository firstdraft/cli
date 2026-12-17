import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { run } from "../src/cli.js";
import { previewState } from "../src/preview-state.js";

const PRODUCTION = "https://firstdraft.com";
const STAGING = "https://staging.firstdraft.com";
const PROJECT_ID = "01900000-0000-7000-8000-000000008001";
const COMPILATION_ID = "01900000-0000-7000-8000-000000008002";
const ITEM_ID = "3f2c9a4e-8d1b-4c7a-9e5f-0a1b2c3d4e5f";
const PRODUCTION_TOKEN = "canary-production-token";
const STAGING_TOKEN = "canary-staging-token";
const CUSTOM = "http://127.0.0.1:4300";
const SAVED_PRODUCTION_TOKEN = "fd_canary-saved-production-token";
const SAVED_STAGING_TOKEN = "fd_canary-saved-staging-token";
const SAVED_CUSTOM_TOKEN = "fd_canary-saved-custom-token";
const REMOTE_COMMANDS = [
  ...(process.getuid ? [["preview"], ["preview", "stop"]] : []),
  ["project", "start"],
  ["project", "browser"],
  [
    "project",
    "browser",
    "--confirm",
    PROJECT_ID,
    "--browser-code",
    "a".repeat(64),
  ],
  ["revision", "publish"],
  ["revision", "fetch", "--revision", PROJECT_ID, "--output", "review-copy"],
  ["plan", "fetch", "--output", "plan-copy.json"],
  ["plan", "migrate"],
  ["project", "status"],
  ["plan", "check"],
  ["revision", "status"],
  ["revision", "setup"],
  [
    "compile",
    "--revision",
    "01900000-0000-7000-8000-000000008003",
    "--analysis",
    "01900000-0000-7000-8000-000000008004",
    "--output",
    "application",
  ],
  ["compilation", "status", COMPILATION_ID],
  ["compilation", "download", COMPILATION_ID, "--output", "application"],
  ["compilation", "cancel", COMPILATION_ID],
  ["report", "progress", COMPILATION_ID, "--step", "setup"],
  [
    "report",
    "failure",
    COMPILATION_ID,
    "--kind",
    "lint_failure",
    "--rerun",
    "bin/rubocop",
    "--error-class",
    "Rails/Delegate",
  ],
  ["note", "unstated_request", "--request", "A weekly digest email"],
  [
    "note",
    "wrong_output",
    "--source",
    "generated_code",
    "--expected",
    "Only the owner edits",
    "--actual",
    "Anyone edits",
  ],
  ["maintain"],
  ["maintain", "show", ITEM_ID],
  [
    "maintain",
    "resolve",
    ITEM_ID,
    "--reason",
    "not_a_bug",
    "--cause",
    "not_a_bug",
  ],
  ["maintain", "defer", ITEM_ID, "--until", "2026-12-09T15:00:00Z"],
  ["maintain", "ask-owner", ITEM_ID, "--question", "Keep the free plan?"],
];

/**
 * The REMOTE_COMMANDS entry for `group command`. Tests name the commands they
 * need instead of indexing the list, which shifts whenever a command is added
 * or removed.
 *
 * @param {string} group
 * @param {string} command
 */
function remoteCommand(group, command) {
  const argv = REMOTE_COMMANDS.find(
    ([candidateGroup, candidateCommand]) =>
      candidateGroup === group && candidateCommand === command,
  );
  assert(argv, `REMOTE_COMMANDS has no ${group} ${command}`);
  return argv;
}

test("production and staging credentials follow the pinned origin on every remote command", async (context) => {
  for (const argv of REMOTE_COMMANDS) {
    for (const [origin, token] of [
      [PRODUCTION, PRODUCTION_TOKEN],
      [STAGING, STAGING_TOKEN],
    ]) {
      const cwd = projectDirectory(context, origin, argv);
      let requests = 0;
      const result = await invoke(argv, {
        cwd,
        fetchFunction: async (input, init) => {
          requests += 1;
          assert.equal(new URL(String(input)).origin, origin);
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${token}`,
          );
          return authenticationProblem();
        },
      });
      assert.equal(requests, 1, argv.join(" "));
      assert.equal(result.status, 1);
      assert.equal(errorEnvelope(result.stderr).status, 401);
      assert.equal(
        errorEnvelope(result.stderr).error,
        "authentication_required",
      );
      assert.doesNotMatch(result.stderr, /canary/);
    }
  }
});

test("hosted commands distinguish a validated login refusal from an intermediary 401", async (context) => {
  for (const command of [
    ["project", "start"],
    ["revision", "publish"],
  ]) {
    const cwd = projectDirectory(context, PRODUCTION, command);
    const denied = await invoke(command, {
      cwd,
      fetchFunction: async () => authenticationProblem(),
    });
    const problem = errorEnvelope(denied.stderr);
    assert.equal(problem.error, "authentication_required");
    assert.equal(problem.response.code, "authentication_required");
    const unverified = await invoke(command, {
      cwd,
      fetchFunction: async () => new Response("Unauthorized", { status: 401 }),
    });
    assert.equal(
      errorEnvelope(unverified.stderr).error,
      command[0] === "project" ? "project_failed" : "revision_failed",
    );
  }
});

test("staging accepts a root or remote-command flag and a matching URL override", async (context) => {
  for (const command of REMOTE_COMMANDS) {
    for (const argv of [
      ["--staging", ...command],
      [...command, "--staging"],
    ]) {
      const cwd = projectDirectory(context, STAGING, command);
      let requests = 0;
      const result = await invoke(argv, {
        cwd,
        apiUrl: `${STAGING}/`,
        fetchFunction: async (input, init) => {
          requests += 1;
          assert.equal(new URL(String(input)).origin, STAGING);
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${STAGING_TOKEN}`,
          );
          return authenticationProblem();
        },
      });
      assert.equal(requests, 1);
      assert.equal(errorEnvelope(result.stderr).status, 401);
    }
  }
});

test("the first remote request defaults to production or explicitly selects staging", async (context) => {
  const command = remoteCommand("revision", "publish");
  for (const staging of [false, true]) {
    const cwd = projectDirectory(context);
    let requests = 0;
    const result = await invoke(staging ? ["--staging", ...command] : command, {
      cwd,
      fetchFunction: async (input, init) => {
        requests += 1;
        assert.equal(
          new URL(String(input)).origin,
          staging ? STAGING : PRODUCTION,
        );
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          `Bearer ${staging ? STAGING_TOKEN : PRODUCTION_TOKEN}`,
        );
        return authenticationProblem();
      },
    });
    assert.equal(requests, 1);
    assert.equal(errorEnvelope(result.stderr).status, 401);
  }
});

test("neither environment token substitutes for the other", async (context) => {
  for (const argv of REMOTE_COMMANDS) {
    for (const origin of [STAGING, PRODUCTION]) {
      const result = await invoke(argv, {
        cwd: projectDirectory(context, origin, argv),
        apiToken: origin === STAGING ? PRODUCTION_TOKEN : "",
        stagingApiToken: origin === PRODUCTION ? STAGING_TOKEN : "",
      });
      assert.equal(result.status, 1);
      assert.equal(
        errorEnvelope(result.stderr).error,
        "authentication_required",
      );
      assert.equal(errorEnvelope(result.stderr).status, undefined);
      assert.doesNotMatch(result.stderr, /canary/);
    }
  }
});

test("staging rejects a conflicting URL or pinned origin before any request", async (context) => {
  for (const command of REMOTE_COMMANDS) {
    for (const options of [
      {
        cwd: projectDirectory(context, STAGING, command),
        apiUrl: "https://canary-conflict.test",
      },
      { cwd: projectDirectory(context, PRODUCTION, command) },
      { cwd: projectDirectory(context, "http://localhost:3000", command) },
    ]) {
      const result = await invoke([...command, "--staging"], options);
      assert.equal(result.status, 2);
      assert.equal(errorEnvelope(result.stderr).error, "invalid_configuration");
      assert.doesNotMatch(result.stderr, /canary|token/);
      if (command[0] === "preview" && command[1] === "stop") {
        const { cwd } = options;
        const saved = previewState({
          cwd,
          projectId: PROJECT_ID,
          apiUrl: STAGING,
          credentials: { env: { XDG_CONFIG_HOME: cwd + "-config" } },
        }).read();
        assert.equal(saved?.grant?.id, PROJECT_ID);
        assert.equal(saved?.stopping, undefined);
      }
      if (options.apiUrl)
        assert.match(
          result.stderr,
          /--staging conflicts with FIRSTDRAFT_API_URL/,
        );
    }
  }
});

test("status, retained Compilation, and maintain commands ignore an initial URL override when selecting staging credentials", async (context) => {
  for (const argv of [
    remoteCommand("revision", "status"),
    ...REMOTE_COMMANDS.filter(
      ([group]) => group === "compilation" || group === "maintain",
    ),
  ]) {
    let requests = 0;
    const result = await invoke(argv, {
      cwd: projectDirectory(context, STAGING),
      apiUrl: "https://unused-origin.test",
      fetchFunction: async (input, init) => {
        requests += 1;
        assert.equal(new URL(String(input)).origin, STAGING);
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          `Bearer ${STAGING_TOKEN}`,
        );
        return authenticationProblem();
      },
    });
    assert.equal(requests, 1);
    assert.equal(errorEnvelope(result.stderr).status, 401);
  }
});

test("a custom initial origin retains explicit support and uses its own supplied token", async (context) => {
  const origin = "http://127.0.0.1:4300";
  let requests = 0;
  const result = await invoke(["revision", "publish"], {
    cwd: projectDirectory(context),
    apiUrl: origin,
    fetchFunction: async (input, init) => {
      requests += 1;
      assert.equal(new URL(String(input)).origin, origin);
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        `Bearer ${PRODUCTION_TOKEN}`,
      );
      return authenticationProblem();
    },
  });
  assert.equal(requests, 1);
  assert.equal(errorEnvelope(result.stderr).status, 401);
});

test("a saved login authenticates its exact origin when the environment has no token", async (context) => {
  for (const argv of REMOTE_COMMANDS) {
    for (const [origin, token] of [
      [PRODUCTION, SAVED_PRODUCTION_TOKEN],
      [STAGING, SAVED_STAGING_TOKEN],
      [CUSTOM, SAVED_CUSTOM_TOKEN],
    ]) {
      let requests = 0;
      const result = await invoke(argv, {
        cwd: projectDirectory(context, origin, argv),
        apiToken: "",
        stagingApiToken: undefined,
        env: savedLogins(context, {
          [PRODUCTION]: SAVED_PRODUCTION_TOKEN,
          [STAGING]: SAVED_STAGING_TOKEN,
          [CUSTOM]: SAVED_CUSTOM_TOKEN,
        }),
        fetchFunction: async (input, init) => {
          requests += 1;
          assert.equal(new URL(String(input)).origin, origin);
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${token}`,
          );
          return authenticationProblem();
        },
      });
      assert.equal(requests, 1, argv.join(" "));
      assert.equal(errorEnvelope(result.stderr).status, 401);
      assert.doesNotMatch(result.stdout + result.stderr, /canary/);
    }
  }
});

test("an environment token takes precedence over a saved login", async (context) => {
  for (const argv of REMOTE_COMMANDS) {
    for (const [origin, token] of [
      [PRODUCTION, PRODUCTION_TOKEN],
      [STAGING, STAGING_TOKEN],
    ]) {
      let requests = 0;
      await invoke(argv, {
        cwd: projectDirectory(context, origin, argv),
        env: savedLogins(context, {
          [PRODUCTION]: SAVED_PRODUCTION_TOKEN,
          [STAGING]: SAVED_STAGING_TOKEN,
        }),
        fetchFunction: async (_input, init) => {
          requests += 1;
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${token}`,
          );
          return authenticationProblem();
        },
      });
      assert.equal(requests, 1);
    }
  }
});

test("a saved login never authenticates a different origin", async (context) => {
  /** @type {[string, Record<string, string>][]} */
  const cases = [
    [
      PRODUCTION,
      { [STAGING]: SAVED_STAGING_TOKEN, [CUSTOM]: SAVED_CUSTOM_TOKEN },
    ],
    [STAGING, { [PRODUCTION]: SAVED_PRODUCTION_TOKEN }],
    [CUSTOM, { [PRODUCTION]: SAVED_PRODUCTION_TOKEN }],
  ];
  for (const argv of REMOTE_COMMANDS) {
    for (const [origin, saved] of cases) {
      const result = await invoke(argv, {
        cwd: projectDirectory(context, origin, argv),
        apiToken: "",
        stagingApiToken: "",
        env: savedLogins(context, saved),
      });
      assert.equal(result.status, 1);
      assert.deepEqual(errorEnvelope(result.stderr), {
        error: "authentication_required",
        ...(argv[0] === "preview" && argv[1] === "stop"
          ? { local_disconnected: true }
          : {}),
        detail:
          "First Draft authentication is required. Run 'firstdraft login' for the same environment, or set FIRSTDRAFT_API_TOKEN for production or custom origins, or FIRSTDRAFT_STAGING_API_TOKEN for staging.",
      });
      assert.doesNotMatch(result.stderr, /canary/);
    }
  }
});

test("an unreadable saved login file is treated as no saved login", async (context) => {
  const configHome = mkdtempSync(path.join(tmpdir(), "firstdraft-saved-"));
  context.after(() => rmSync(configHome, { recursive: true, force: true }));
  mkdirSync(path.join(configHome, "firstdraft"));
  writeFileSync(
    path.join(configHome, "firstdraft", "credentials.json"),
    `{"canary": "${SAVED_PRODUCTION_TOKEN}"`,
  );
  const result = await invoke(["revision", "publish"], {
    cwd: projectDirectory(context, PRODUCTION),
    apiToken: "",
    stagingApiToken: "",
    env: { XDG_CONFIG_HOME: configHome },
  });
  assert.equal(result.status, 1);
  assert.equal(errorEnvelope(result.stderr).error, "authentication_required");
  assert.doesNotMatch(result.stderr, /canary/);
});

/**
 * @param {import("node:test").TestContext} context
 * @param {Record<string, string>} tokens
 */
function savedLogins(context, tokens) {
  const configHome = mkdtempSync(path.join(tmpdir(), "firstdraft-saved-"));
  context.after(() => rmSync(configHome, { recursive: true, force: true }));
  mkdirSync(path.join(configHome, "firstdraft"));
  writeFileSync(
    path.join(configHome, "firstdraft", "credentials.json"),
    JSON.stringify({
      format: "firstdraft.cli-credentials/1",
      origins: Object.fromEntries(
        Object.entries(tokens).map(([origin, token]) => [
          origin,
          {
            access_token: token,
            token_type: "Bearer",
            created_at: "2026-09-29T12:00:00.000Z",
          },
        ]),
      ),
    }),
  );
  return { XDG_CONFIG_HOME: configHome };
}

/** @param {import("node:test").TestContext} context @param {string} [origin] @param {readonly string[]} [command] */
function projectDirectory(context, origin, command = []) {
  const cwd = mkdtempSync(path.join(tmpdir(), "firstdraft-environment-"));
  context.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(path.join(cwd, ".firstdraft"));
  writeFileSync(path.join(cwd, ".firstdraft", "foundation-plan.json"), "{}\n");
  writeFileSync(
    path.join(cwd, ".firstdraft", "state.json"),
    `${JSON.stringify({
      format: "firstdraft.cli-state/1",
      project_id: PROJECT_ID,
      ...(origin
        ? {
            ...(["project", "revision"].includes(command[0] ?? "")
              ? { reserved: true }
              : {}),
            api_url: origin,
            foundation_plan_etag: '"sha256:' + "1".repeat(64) + '"',
          }
        : {}),
    })}\n`,
  );
  if (command.includes("preview") || !command.length) {
    writeFileSync(
      path.join(cwd, ".firstdraft", "gaps.json"),
      JSON.stringify({
        format: "firstdraft.foundation-gaps/2",
        project: { id: PROJECT_ID },
      }),
    );
    context.after(() =>
      rmSync(cwd + "-config", { recursive: true, force: true }),
    );
  }
  return cwd;
}

/** @param {readonly string[]} argv @param {Partial<import("../src/cli.js").RunOptions>} [options] */
async function invoke(argv, options = {}) {
  let stdout = "";
  let stderr = "";
  const env = options.env ?? { XDG_CONFIG_HOME: options.cwd + "-config" };
  if (argv.includes("preview") && argv.includes("stop") && options.cwd) {
    const cwd = options.cwd;
    const credentials = { env };
    for (const apiUrl of [PRODUCTION, STAGING, CUSTOM]) {
      previewState({ cwd, projectId: PROJECT_ID, apiUrl, credentials }).write({
        proof: "f".repeat(64),
        grant: {
          id: PROJECT_ID,
          compilation_id: COMPILATION_ID,
        },
      });
    }
  }
  const status = await run({
    argv,
    stdout: { write: (text) => (stdout += text) },
    stderr: { write: (text) => (stderr += text) },
    apiToken: PRODUCTION_TOKEN,
    stagingApiToken: STAGING_TOKEN,
    previewRuntime: {
      digest: () => "fixture",
      acquire: async () => () => {},
      run: async () => assert.fail("Unexpected launcher"),
    },
    env: argv.includes("preview")
      ? env
      : { XDG_CONFIG_HOME: "/nonexistent/firstdraft-test-config" },
    fetchFunction: async () => assert.fail("No network request was expected"),
    ...options,
  });
  return { status, stdout, stderr };
}

/** @param {string} stderr */
function errorEnvelope(stderr) {
  return JSON.parse(
    stderr
      .split("\n")
      .filter((line) => !line.startsWith("First Draft: "))
      .join("\n"),
  );
}

function authenticationProblem() {
  return new Response(
    JSON.stringify({
      type: "about:blank",
      title: "Unauthorized",
      status: 401,
      code: "authentication_required",
      detail: "A valid token is required.",
    }),
    { status: 401, headers: { "Content-Type": "application/problem+json" } },
  );
}
