import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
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
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { run } from "../src/cli.js";
import {
  appEnvironment,
  appReady,
  clientConfig,
  downloadConnector,
  prepareDatabase,
  runLivePreview,
  waitForRoute,
  watchRoute,
} from "../src/preview-runtime.js";
import {
  acquire,
  previewState,
  PreviewError,
  sha256,
} from "../src/preview-state.js";

const project = "01900000-0000-7000-8000-000000008001";
const compilation = "01900000-0000-7000-8000-000000008002";
const id = "01900000-0000-7000-8000-000000008003";
const origin = "https://firstdraft.com";
const route = origin + "/v1/projects/" + project + "/previews";
const gaps =
  JSON.stringify({
    format: "firstdraft.foundation-gaps/2",
    project: { id: project },
  }) + "\n";
const token = "fd_test_only";
const privateStore = { skip: typeof process.getuid !== "function" };
const runtime = {
  digest: () => "test",
  acquire: async () => () => {},
  /** @param {Parameters<typeof import("../src/preview-runtime.js").runLivePreview>[0]} options */
  async run({ ready, registration }) {
    assert.match(registration.proof, /^[a-f0-9]{64}$/);
    ready();
  },
};

/** @param {import("node:test").TestContext} t @param {boolean} [pinned] */
function app(t, pinned = false) {
  const root = mkdtempSync(join(tmpdir(), "firstdraft-preview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "app");
  const dir = join(cwd, ".firstdraft");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gaps.json"), gaps);
  if (pinned) {
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({
        format: "firstdraft.cli-state/1",
        project_id: project,
        api_url: origin,
        foundation_plan_etag: '"sha256:' + "a".repeat(64) + '"',
      }),
    );
    writeFileSync(
      join(dir, "compilation.json"),
      JSON.stringify({
        format: "firstdraft.cli-compilation/1",
        compilation_id: compilation,
      }),
    );
  }
  return cwd;
}

/** @param {string} cwd */
function state(cwd) {
  return previewState({
    cwd,
    projectId: project,
    apiUrl: origin,
    credentials: { env: { XDG_CONFIG_HOME: join(cwd, "..", "config") } },
  });
}

/** @param {string[]} args @param {Partial<import("../src/cli.js").RunOptions>} [options] */
async function invoke(args, options = {}) {
  let stdout = "",
    stderr = "";
  const status = await run({
    argv: ["preview", ...args],
    env: {
      XDG_CONFIG_HOME: join(options.cwd ?? "/nonexistent", "..", "config"),
    },
    stdout: { write: (s) => (stdout += s) },
    stderr: { write: (s) => (stderr += s) },
    apiToken: token,
    previewRuntime: runtime,
    fetchFunction: async () => assert.fail("Unexpected network request"),
    ...options,
  });
  return { status, stdout, stderr };
}

/** @param {RequestInit|undefined} init */
function reply(init, grantId = id) {
  const { fingerprint } = JSON.parse(String(init?.body));
  return {
    id: grantId,
    host:
      "p-" +
      sha256("preview:" + grantId + ":" + fingerprint).slice(0, 32) +
      ".firstdraft.build",
    compilation_id: compilation,
  };
}
/** @param {number} status @param {string} code */
function refusal(status, code) {
  return Response.json(
    { title: "Rejected", status, code, detail: token },
    { status, headers: { "Content-Type": "application/problem+json" } },
  );
}

test("help explains access and lifetime, no arbitrary local command, port or host is accepted", async () => {
  for (const args of [["--help"], ["stop", "-h"]]) {
    const result = await invoke(args);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Anyone with the link/);
    assert.match(result.stdout, /no time limit/);
    assert.doesNotMatch(result.stdout, /expir/i);
    assert.match(result.stdout, /firstdraft preview stop/);
  }
  for (const args of [
    ["--port", "3000"],
    ["share"],
    ["stop", "stop"],
    ["stop", "--compilation", compilation],
    ["--compilation", "bad"],
    ["--compilation", compilation, "--compilation", id],
  ]) {
    const result = await invoke(args);
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stderr).error, "invalid_arguments");
  }
});

test(
  "resume from a clone reuses the private proof and exact Compilation, even after a lost response",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    /** @type {string[]} */
    const bodies = [];
    /** @type {typeof fetch} */
    const fetchFunction = async (input, init) => {
      assert.equal(String(input), route);
      assert.equal(
        new Headers(init?.headers).get("Authorization"),
        "Bearer " + token,
      );
      assert.equal(init?.redirect, "error");
      bodies.push(String(init?.body));
      if (bodies.length === 1) throw new TypeError("lost receipt");
      return Response.json(reply(init));
    };
    const first = await invoke([], { cwd, fetchFunction });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0], bodies[1]);
    const saved = store.read();
    assert(saved?.grant);
    const request = {
      fingerprint: sha256(saved.proof),
      gap_set_sha256: sha256(gaps),
    };
    assert.deepEqual(JSON.parse(bodies[0] ?? ""), request);
    const response = reply({ body: bodies[0] });
    assert.deepEqual(JSON.parse(first.stdout), {
      project_id: project,
      compilation_id: compilation,
      preview_url: "https://" + response.host,
    });
    assert.deepEqual(saved.grant, { id, compilation_id: compilation });
    const later = Date.now() + 2 * 86400000;
    t.mock.method(Date, "now", () => later);
    const again = await invoke([], { cwd, fetchFunction });
    assert.deepEqual(again, first);
    assert.deepEqual(store.read(), saved);
    assert.deepEqual(JSON.parse(bodies[2] ?? ""), {
      ...request,
      compilation_id: compilation,
      preview_id: id,
    });
    assert(!JSON.stringify(first).includes(saved.proof));
    assert(!JSON.stringify(first).includes(token));
    assert.deepEqual(readdirSync(join(cwd, ".firstdraft")), ["gaps.json"]);
    const path = join(store.directory, store.key + ".json");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert(!readFileSync(path, "utf8").includes(token));
  },
);

test(
  "resume pins the grant, stop is authenticated and a new launch gets a different host",
  privateStore,
  async (t) => {
    const cwd = app(t, true);
    const store = state(cwd);
    /** @type {typeof fetch} */
    const success = async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.compilation_id, compilation);
      assert(!Object.hasOwn(body, "preview_id"));
      return Response.json(reply(init));
    };
    const first = await invoke(["--compilation", compilation], {
      cwd,
      fetchFunction: success,
    });
    assert.equal(first.status, 0, first.stderr);
    const saved = store.read();
    const conflict = await invoke(["--compilation", id], { cwd });
    assert.equal(conflict.status, 1);
    assert.match(JSON.parse(conflict.stderr).detail, /different Compilation/);
    const changed = await invoke([], {
      cwd,
      fetchFunction: async (_, init) =>
        Response.json(reply(init, "01900000-0000-7000-8000-000000008004")),
    });
    assert.equal(JSON.parse(changed.stderr).error, "invalid_server_response");
    const retired = await invoke([], {
      cwd,
      fetchFunction: async (_, init) => {
        assert.equal(JSON.parse(String(init?.body)).preview_id, id);
        return refusal(409, "preview_retired");
      },
    });
    assert.equal(retired.status, 1);
    assert.equal(retired.stdout, "");
    assert.match(JSON.parse(retired.stderr).detail, /firstdraft preview stop/);
    assert.deepEqual(store.read(), saved);
    const refused = await invoke(["stop"], {
      cwd,
      fetchFunction: async () => refusal(401, "authentication_required"),
    });
    assert.equal(JSON.parse(refused.stderr).error, "authentication_required");
    assert.deepEqual(store.read(), { ...saved, stopping: true });
    const stop = await invoke(["stop"], {
      cwd,
      fetchFunction: async (input, init) => {
        assert.equal(String(input), route + "/" + id + "/stop");
        assert.equal(String(init?.body), "{}");
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer " + token,
        );
        return Response.json({ id, stopped: true });
      },
    });
    assert.deepEqual(JSON.parse(stop.stdout), {
      project_id: project,
      stopped: true,
    });
    assert.equal(store.read(), undefined);
    const second = await invoke(["--compilation", compilation], {
      cwd,
      fetchFunction: success,
    });
    assert.equal(second.status, 0);
    assert.notEqual(
      JSON.parse(second.stdout).preview_url,
      JSON.parse(first.stdout).preview_url,
    );
  },
);

test(
  "the last download may belong to another app, so only an explicit choice breaks a tie",
  privateStore,
  async (t) => {
    const cwd = app(t, true);
    const original = "01900000-0000-7000-8000-000000008004";
    /** @type {(string|undefined)[]} */
    const sent = [];
    /** @type {typeof fetch} */
    const fetchFunction = async (_, init) => {
      const { compilation_id } = JSON.parse(String(init?.body));
      sent.push(compilation_id);
      if (compilation_id === original)
        return Response.json({ ...reply(init), compilation_id: original });
      return refusal(409, "preview_source_mismatch");
    };
    const ambiguous = await invoke([], { cwd, fetchFunction });
    assert.equal(ambiguous.status, 1);
    assert.match(JSON.parse(ambiguous.stderr).detail, /--compilation/);
    assert.equal(
      JSON.parse(ambiguous.stderr).response.code,
      "preview_source_mismatch",
    );
    assert(!ambiguous.stderr.includes(token));
    const rejected = await invoke(["--compilation", compilation], {
      cwd,
      fetchFunction,
    });
    assert.equal(rejected.status, 1);
    const first = await invoke(["--compilation", original], {
      cwd,
      fetchFunction,
    });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).compilation_id, original);
    assert.deepEqual(await invoke([], { cwd, fetchFunction }), first);
    assert.deepEqual(sent, [undefined, compilation, original, original]);
  },
);

test(
  "failed authorizations, an old server and malformed replies never launch the app",
  privateStore,
  async (t) => {
    const cwd = app(t);
    for (const [response, code] of /** @type {const} */ ([
      [refusal(403, "preview_disabled"), "preview_unavailable"],
      [refusal(409, "preview_retired"), "preview_unavailable"],
      [new Response("missing", { status: 404 }), "preview_unavailable"],
      [new Response(null, { status: 401 }), "preview_unavailable"],
      [
        Response.json({
          id,
          compilation_id: compilation,
          host: "example.test",
        }),
        "invalid_server_response",
      ],
      [Response.json({}), "invalid_server_response"],
      [
        Response.json({}, { headers: { "FirstDraft-API-Contract": "0.13.0" } }),
        "api_contract_unsupported",
      ],
    ])) {
      const result = await invoke([], {
        cwd,
        fetchFunction: async () => response,
        previewRuntime: { ...runtime, run: async () => assert.fail("launch") },
      });
      assert.equal(result.status, 1);
      assert.equal(JSON.parse(result.stderr).error, code, result.stderr);
      assert.equal(result.stdout, "");
      assert(!result.stderr.includes(token));
    }
  },
);

test(
  "reject wrong inputs and sensitive local state before networking",
  privateStore,
  async (t) => {
    const cwd = app(t, true);
    const busy = await invoke([], {
      cwd,
      previewRuntime: { ...runtime, acquire: async () => null },
    });
    assert.equal(JSON.parse(busy.stderr).error, "preview_unavailable");
    const inside = await invoke([], { cwd, env: { XDG_CONFIG_HOME: cwd } });
    assert.equal(JSON.parse(inside.stderr).error, "preview_unavailable");
    writeFileSync(join(cwd, ".env.local"), "CANARY=true");
    assert.throws(() => prepareDatabase(cwd), PreviewError);
    writeFileSync(
      join(cwd, ".firstdraft", "gaps.json"),
      gaps.replace(project, id),
    );
    const result = await invoke([], { cwd });
    assert.equal(JSON.parse(result.stderr).error, "local_input_unreadable");
  },
);

test("the client uses one local socket and never sends service credentials to the tunnel", async () => {
  const host = "p-" + "a".repeat(32) + ".firstdraft.build";
  const payload = Buffer.from("candidate binary");
  const digest = createHash("sha256").update(payload).digest("hex");
  /** @type {string[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const network = async (input, init) => {
    calls.push(String(input));
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("Authorization"), null);
    return calls.length === 1
      ? new Response(payload)
      : new Response(null, { status: 204 });
  };
  const signal = new AbortController().signal;
  assert.deepEqual(await downloadConnector(network, digest, signal), payload);
  await waitForRoute(host, network, signal);
  assert.deepEqual(calls, [
    "https://tunnel.firstdraft.build/clients/" + digest + "/frpc",
    "https://tunnel.firstdraft.build/ready/" + host.slice(0, 34),
  ]);
  await assert.rejects(
    downloadConnector(async () => new Response("wrong"), digest, signal),
    /integrity/,
  );
  const config = clientConfig("/tmp/socket", host);
  assert.equal(config.loginFailExit, false);
  assert.equal(config.transport.protocol, "wss");
  assert.equal(config.transport.tls.useSystemCa, true);
  assert.deepEqual(config.proxies, [
    {
      name: host.slice(0, 34),
      type: "http",
      customDomains: [host],
      plugin: { type: "unix_domain_socket", unixPath: "/tmp/socket" },
    },
  ]);
  assert(!("FIRSTDRAFT_API_TOKEN" in appEnvironment(host)));
  assert(!("FIRSTDRAFT_PREVIEW_PROOF" in appEnvironment(host)));
});

test(
  "the Linux workspace lock can be acquired again after its owner exits",
  { skip: process.platform !== "linux" },
  async () => {
    const name = sha256(String(process.pid));
    const release = await acquire(name);
    assert(release);
    assert.equal(await acquire(name), null);
    release();
    const next = await acquire(name);
    assert(next);
    next();
  },
);

test(
  "a partial registration times out and retries the same key unless already refused",
  privateStore,
  async (t) => {
    for (const status of [200, 429]) {
      let attempts = 0;
      let cancelled = 0;
      let first = "";
      const result = await invoke([], {
        cwd: app(t),
        createRequestSignal: (limit) => {
          assert.equal(limit, 15000);
          return AbortSignal.timeout(40);
        },
        fetchFunction: async (_, init) => {
          attempts++;
          if (attempts === 2) {
            assert.equal(String(init?.body), first);
            return Response.json(reply(init));
          }
          first = String(init?.body);
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"partial":'));
                const guard = setTimeout(() => controller.close(), 1000);
                t.after(() => clearTimeout(guard));
              },
              cancel() {
                cancelled++;
              },
            }),
            {
              status,
              headers:
                status === 429
                  ? {
                      "Content-Type": "application/problem+json",
                      "Retry-After": "60",
                    }
                  : { "Content-Type": "application/json" },
            },
          );
        },
      });
      assert.equal(cancelled, 1);
      if (status === 429) {
        assert.equal(attempts, 1);
        assert.equal(result.status, 1);
        const error = JSON.parse(result.stderr);
        assert.equal(error.error, "rate_limited");
        assert.ok(error.retry_at);
        assert.equal(error.response, undefined);
        assert.equal(result.stdout, "");
      } else {
        assert.equal(attempts, 2);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).compilation_id, compilation);
      }
    }
  },
);

test("an unfinished relay error response ends with the failed download", async () => {
  let closed = false;
  await assert.rejects(
    downloadConnector(
      async (_, init) => {
        init?.signal?.addEventListener("abort", () => {
          closed = true;
        });
        return new Response(new ReadableStream(), { status: 503 });
      },
      "test",
      new AbortController().signal,
    ),
    /connector is unavailable/,
  );
  assert.equal(closed, true);
});

test("cancelling a partial connector download releases its body reader", async () => {
  const stop = new AbortController();
  let cancelled = false;
  const partial = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array([1]));
      queueMicrotask(() => stop.abort());
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    downloadConnector(async () => new Response(partial), "test", stop.signal),
    { name: "AbortError" },
  );
  assert.ok(cancelled);
});

test(
  "a stalled readiness response cannot outlive its probe",
  { skip: process.platform === "win32" },
  async (t) => {
    const cwd = mkdtempSync("/tmp/fd-probe-");
    const socket = join(cwd, "app.sock");
    const host = "p-" + "a".repeat(32) + ".firstdraft.build";
    const server = createServer();
    const stop = new AbortController();
    const guard = setTimeout(() => stop.abort(), 8000);
    t.after(() => {
      clearTimeout(guard);
      server.closeAllConnections();
      server.close();
      rmSync(cwd, { recursive: true, force: true });
    });
    server.listen(socket);
    await once(server, "listening");
    const received = once(server, "request", { signal: stop.signal });
    const answer = appReady(socket, host, stop.signal);
    await received;
    assert.equal(await answer, false);
    assert.equal(stop.signal.aborted, false);
  },
);

test("a prolonged outage is diagnostic and the connector can recover on its own", async () => {
  const codes = [204, 503, 503, 503, 503, 503, 204];
  const stop = new AbortController();
  /** @type {string[]} */
  const messages = [];
  const watch = watchRoute(
    "p-" + "a".repeat(32) + ".firstdraft.build",
    async () => new Response(null, { status: codes.shift() }),
    stop.signal,
    (message) => messages.push(message),
    {
      pause: async (ms) => {
        assert.equal(ms, 20000);
        if (!codes.length) stop.abort();
      },
    },
  );
  await assert.rejects(watch, { name: "AbortError" });
  assert.equal(messages.length, 2);
  assert.match(messages[0] ?? "", /unavailable/);
  assert.match(messages[1] ?? "", /responding again/);
});

test("an exit during a readiness request reaches the launcher", async () => {
  for (const reason of [
    "app",
    new DOMException("Connector exited", "AbortError"),
  ]) {
    const controller = new AbortController();
    const watch = watchRoute(
      "p-" + "a".repeat(32) + ".firstdraft.build",
      async (_url, options) => {
        controller.abort(reason);
        assert(options?.signal?.aborted);
        throw new DOMException("Request cancelled", "AbortError");
      },
      controller.signal,
      () => assert.fail("an exit is not an outage"),
      { pause: async () => {} },
    );
    await assert.rejects(watch, (error) => error === reason);
  }
});

test(
  "a missing login cuts the local tunnel, blocks resume and allows a later authenticated Stop",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    const saved = {
      proof: "d".repeat(64),
      grant: { id, compilation_id: compilation },
    };
    store.write(saved);
    let attempts = 0;
    const result = await invoke(["stop"], {
      cwd,
      apiToken: "",
      previewRuntime: {
        ...runtime,
        acquire: async (key) => {
          if (key === id) {
            assert.equal(store.read()?.stopping, true);
            if (!attempts++) return null;
          }
          return () => {};
        },
      },
    });
    assert.equal(result.status, 1);
    assert.equal(attempts, 2);
    assert.equal(JSON.parse(result.stderr).error, "authentication_required");
    assert.equal(JSON.parse(result.stderr).local_disconnected, true);
    assert.deepEqual(store.read(), { ...saved, stopping: true });
    const repeat = await invoke([], { cwd });
    assert.equal(repeat.status, 1);
    assert.match(JSON.parse(repeat.stderr).detail, /preview stop/);
    const retry = await invoke(["stop"], {
      cwd,
      fetchFunction: async (input) => {
        assert.equal(String(input), route + "/" + id + "/stop");
        return Response.json({ id, stopped: true });
      },
    });
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(store.read(), undefined);
  },
);

test(
  "Stop preempts a pending resume and a late receipt cannot re-open it",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    store.write({
      proof: "d".repeat(64),
      grant: { id, compilation_id: compilation },
    });
    const locks = new Set();
    const previewRuntime = {
      ...runtime,
      /** @param {string} name */
      acquire: async (name) => {
        if (locks.has(name)) return null;
        locks.add(name);
        return () => {
          assert(locks.delete(name));
        };
      },
      run: async () => assert.fail("late launch"),
    };
    const resume = await invoke([], {
      cwd,
      previewRuntime,
      fetchFunction: async (_, init) => {
        const stop = await invoke(["stop"], {
          cwd,
          previewRuntime,
          fetchFunction: async () => Response.json({ id, stopped: true }),
        });
        assert.equal(stop.status, 0, stop.stderr);
        return Response.json(reply(init));
      },
    });
    assert.equal(resume.status, 1);
    assert.equal(resume.stdout, "");
    assert.match(JSON.parse(resume.stderr).detail, /stopped/);
    assert.equal(locks.size, 0);
    assert.equal(store.read(), undefined);
  },
);

test(
  "a late refusal after Stop must not recommend stopping a newer preview",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    store.write({
      proof: "d".repeat(64),
      grant: { id, compilation_id: compilation },
    });
    const next = {
      proof: "e".repeat(64),
      grant: {
        id: "01900000-0000-7000-8000-000000008004",
        compilation_id: compilation,
      },
    };
    const resume = await invoke([], {
      cwd,
      fetchFunction: async () => {
        const stop = await invoke(["stop"], {
          cwd,
          fetchFunction: async () => Response.json({ id, stopped: true }),
        });
        assert.equal(stop.status, 0, stop.stderr);
        store.write(next);
        return refusal(409, "preview_retired");
      },
    });
    assert.equal(resume.status, 1);
    assert.equal(resume.stdout, "");
    assert.match(JSON.parse(resume.stderr).detail, /stopped during startup/);
    assert.deepEqual(store.read(), next);
  },
);

test(
  "a lost Stop reply can only retry retirement of the same link",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    store.write({
      proof: "e".repeat(64),
      grant: { id, compilation_id: compilation },
    });
    let requests = 0;
    const result = await invoke(["stop"], {
      cwd,
      fetchFunction: async (input) => {
        assert.equal(store.read()?.stopping, true);
        assert.equal(String(input), route + "/" + id + "/stop");
        requests++;
        throw new TypeError("lost receipt");
      },
    });
    assert.equal(requests, 2);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stderr).local_disconnected, true);
    assert.equal(result.stdout, "");
    assert.equal(store.read()?.stopping, true);
    assert.equal((await invoke([], { cwd })).status, 1);
  },
);

test(
  "remote retirement alone cannot confirm local disconnection",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    store.write({
      proof: "e".repeat(64),
      grant: { id, compilation_id: compilation },
    });
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const result = await invoke(["stop"], {
      cwd,
      previewRuntime: {
        ...runtime,
        acquire: async (name) => {
          if (name !== id) return () => {};
          now += 5100;
          return null;
        },
      },
      fetchFunction: async () => Response.json({ id, stopped: true }),
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).local_disconnected, false);
    assert.match(JSON.parse(result.stderr).detail, /retired the link/);
    assert.equal(store.read()?.stopping, true);
  },
);

test(
  "stop requires confirmation and honors a confirmed final reply",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    const saved = {
      proof: "f".repeat(64),
      grant: { id, compilation_id: compilation },
    };
    store.write(saved);
    const failure = await invoke(["stop"], {
      cwd,
      fetchFunction: async () => Response.json({ id, stopped: false }),
    });
    assert.equal(failure.status, 1);
    assert.deepEqual(store.read(), { ...saved, stopping: true });
    const result = await invoke(["stop"], {
      cwd,
      fetchFunction: async () =>
        Response.json(
          { id, stopped: true },
          {
            headers: {
              "FirstDraft-Latest-CLI": "99.0.0",
              "FirstDraft-Minimum-CLI": "99.0.0",
            },
          },
        ),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).stopped, true);
    assert.match(result.stderr, /This command finished/);
    assert.equal(store.read(), undefined);
  },
);

test(
  "a cleanup failure still reports confirmed remote retirement",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    store.write({
      proof: "f".repeat(64),
      grant: { id, compilation_id: compilation },
    });
    const result = await invoke(["stop"], {
      cwd,
      fetchFunction: async () => {
        const file = join(store.directory, store.key + ".json");
        rmSync(file);
        mkdirSync(file);
        return Response.json({ id, stopped: true });
      },
    });
    assert.equal(result.status, 1);
    const error = JSON.parse(result.stderr);
    assert.equal(error.local_disconnected, true);
    assert.match(error.detail, /retired the link.*permissions/);
  },
);

test(
  "an interrupted registration retains the proof until the service confirms retirement",
  privateStore,
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    const interruption = await invoke([], {
      cwd,
      fetchFunction: async () => {
        throw new TypeError("lost response");
      },
    });
    assert.equal(interruption.status, 1);
    const saved = store.read();
    assert(saved && !saved.grant);
    const retired = await invoke([], {
      cwd,
      fetchFunction: async (_, init) => {
        assert.equal(
          JSON.parse(String(init?.body)).fingerprint,
          sha256(saved.proof),
        );
        return refusal(409, "preview_retired");
      },
    });
    assert.equal(retired.status, 1);
    assert.match(JSON.parse(retired.stderr).detail, /again/);
    assert.equal(store.read(), undefined);
    const fresh = await invoke([], {
      cwd,
      fetchFunction: async (_, init) => Response.json(reply(init)),
    });
    assert.equal(fresh.status, 0);
    assert.notEqual(saved.proof, store.read()?.proof);
  },
);

test(
  "Stop while waiting for the connector cannot yield a successful launch",
  { skip: process.platform !== "linux", timeout: 5000 },
  async (t) => {
    const cwd = app(t);
    const store = state(cwd);
    const proof = "1".repeat(64);
    const grant = {
      id,
      compilation_id: compilation,
    };
    const host = "p-" + "a".repeat(32) + ".firstdraft.build";
    store.write({ proof, grant });
    await assert.rejects(
      runLivePreview({
        cwd,
        state: store,
        digest: "test",
        ready: () => assert.fail("no receipt"),
        registration: {
          ...grant,
          host,
          proof,
          receipt: {
            project_id: project,
            compilation_id: compilation,
            preview_url: "https://" + host,
          },
        },
        network: async (_, init) =>
          new Promise((_, reject) => {
            store.write({ proof, grant, stopping: true });
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      }),
      /stopped during startup/,
    );
    const release = await acquire(id);
    assert(release);
    release();
  },
);

const linux = { skip: process.platform !== "linux", timeout: 12000 };

/** @param {import("node:test").TestContext} t */
function launcherFixture(t, exitEarly = false) {
  const cwd = app(t);
  const store = state(cwd);
  const proof = "3".repeat(64);
  const host = "p-" + "b".repeat(32) + ".firstdraft.build";
  const grant = { id, compilation_id: compilation };
  store.write({ proof, grant });
  const originalPath = process.env.PATH;
  const previous = process.env.FIRSTDRAFT_PREVIEW_RUNTIME;
  process.env.PATH = cwd + ":" + originalPath;
  delete process.env.FIRSTDRAFT_PREVIEW_RUNTIME;
  t.after(() => {
    process.env.PATH = originalPath;
    if (previous !== undefined)
      process.env.FIRSTDRAFT_PREVIEW_RUNTIME = previous;
  });
  writeFileSync(
    join(cwd, "bundle"),
    `#!/usr/bin/env node
const {writeFileSync}=require("node:fs");
const bind=process.argv[process.argv.indexOf("-b")+1].slice("unix://".length);
writeFileSync("test-app.pid",String(process.pid));
writeFileSync("test-app.socket",bind);
require("node:http").createServer((req,res)=>{
  if(req.url!=="/ready"||req.headers.host!==process.env.FIRSTDRAFT_PREVIEW_HOST||req.headers["x-forwarded-proto"]!=="https")process.exit(2);
  res.end("ready");
}).listen(bind);
`,
    { mode: 0o700 },
  );
  const executable = exitEarly
    ? "#!/bin/sh\nexit 1\n"
    : `#!/usr/bin/env node
const fs=require("node:fs");
const config=JSON.parse(fs.readFileSync("frpc.json","utf8"));
if (!fs.statSync(config.proxies[0].plugin.unixPath).isSocket())process.exit(2);
fs.writeFileSync(${JSON.stringify(join(cwd, "test-client.pid"))},String(process.pid));
setInterval(()=>{},1000);
`;
  const running = new AbortController();
  /** @type {Parameters<typeof runLivePreview>[0]} */
  const options = {
    cwd,
    state: store,
    digest: sha256(executable),
    registration: {
      ...grant,
      host,
      proof,
      receipt: {
        project_id: project,
        compilation_id: compilation,
        preview_url: "https://" + host,
      },
    },
    network: async (url) => {
      if (String(url).includes("/clients/")) return new Response(executable);
      return new Response(null, {
        status: readdirSync(cwd).includes("test-client.pid") ? 204 : 503,
      });
    },
    ready: () => running.abort(),
  };
  /** @param {"client" | "app"} kind */
  const pid = (kind) =>
    Number(readFileSync(join(cwd, "test-" + kind + ".pid"), "utf8"));
  async function launch() {
    const launcher = runLivePreview(options);
    await Promise.race([
      once(running.signal, "abort"),
      launcher.then(() => assert.fail("no receipt")),
    ]);
    const socket = readFileSync(join(cwd, "test-app.socket"), "utf8");
    return { launcher, socket };
  }
  return { store, cwd, host, options, launch, pid };
}

test(
  "a connector that exits before launch reports how to check network access",
  linux,
  async (t) => {
    const { options, pid } = launcherFixture(t, true);
    await assert.rejects(runLivePreview(options), /HTTPS and WebSocket access/);
    assert.throws(() => process.kill(pid("app"), 0), { code: "ESRCH" });
  },
);

test(
  "an invalid ownership path prevents a successful receipt",
  privateStore,
  (t) => {
    const store = state(app(t));
    mkdirSync(join(store.directory, store.key + ".local"));
    let printed = false;
    assert.throws(
      () =>
        store.publishLocal("new socket", () => {
          printed = true;
        }),
      PreviewError,
    );
    assert.equal(printed, false);
  },
);

test(
  "a failed receipt cleans up only the new launcher and preserves the previous Rails app",
  linux,
  async (t) => {
    const { options, pid, store, cwd, launch, host } = launcherFixture(t);
    const offline = new AbortController();
    options.notify = () => offline.abort();
    const { launcher, socket } = await launch();
    const saved = store.read();
    assert(saved);
    try {
      store.clear();
      await once(offline.signal, "abort");
      rmSync(join(cwd, "test-client.pid"));
      store.write(saved);
      await assert.rejects(
        runLivePreview({
          ...options,
          ready() {
            throw new Error("closed output");
          },
        }),
        /Could not start the preview/,
      );
      for (const kind of /** @type {const} */ (["app", "client"])) {
        assert.throws(() => process.kill(pid(kind), 0), { code: "ESRCH" });
      }
      assert(store.ownsLocal(socket));
      assert(await appReady(socket, host, AbortSignal.timeout(2000)));
    } finally {
      store.clear();
      store.publishLocal("replacement");
      await launcher;
    }
  },
);

test(
  "a second Start cannot issue a receipt while the original task is still probing",
  linux,
  async (t) => {
    const { options, cwd, store, launch } = launcherFixture(t);
    const probing = new AbortController();
    let allow = false;
    const download = options.network;
    assert(download);
    options.network = async (url) => {
      if (String(url).includes("/clients/")) return download(url);
      if (readdirSync(cwd).includes("test-client.pid")) probing.abort();
      return new Response(null, { status: allow ? 204 : 503 });
    };
    const pending = launch();
    await once(probing.signal, "abort");
    let announced = false;
    const duplicate = {
      ...options,
      ready() {
        announced = true;
      },
      network: async () => new Response(null, { status: 204 }),
    };
    await assert.rejects(runLivePreview(duplicate), /already starting/);
    assert.equal(announced, false);
    allow = true;
    const { launcher, socket } = await pending;
    try {
      await runLivePreview(duplicate);
      assert(announced);
      store.clear();
      await delay(500);
      assert(
        await appReady(
          socket,
          options.registration.host,
          AbortSignal.timeout(2000),
        ),
      );
    } finally {
      store.publishLocal("replacement");
      await launcher;
    }
  },
);

test(
  "a failed connector download during recovery leaves the local app running",
  linux,
  async (t) => {
    const { options, launch, store, pid, host } = launcherFixture(t);
    const offline = new AbortController();
    const download = options.network;
    assert(download);
    let unavailable = false;
    options.network = async (url) =>
      unavailable && String(url).includes("/clients/")
        ? new Response(null, { status: 503 })
        : download(url);
    options.notify = (message) => {
      if (message.includes("Rails is still running")) offline.abort();
    };
    const { launcher, socket } = await launch();
    const puma = pid("app");
    try {
      unavailable = true;
      rmSync(join(store.directory, "frpc-" + options.digest));
      process.kill(pid("client"), "SIGKILL");
      const signal = AbortSignal.timeout(4000);
      await Promise.race([once(offline.signal, "abort", { signal }), launcher]);
      assert(offline.signal.aborted);
      assert(await appReady(socket, host, signal));
      assert.equal(pid("app"), puma);
    } finally {
      store.clear();
      store.publishLocal("replacement");
      await launcher;
    }
  },
);

test(
  "the task replaces a crashed connector once on the same Rails socket",
  linux,
  async (t) => {
    const { options, pid, launch, store } = launcherFixture(t);
    const offline = new AbortController();
    options.notify = (message) => {
      if (message.includes("Rails is still running")) offline.abort();
    };
    const { launcher, socket } = await launch();
    const first = pid("client"),
      puma = pid("app");
    const saved = store.read();
    try {
      process.kill(first, "SIGKILL");
      const timeout = AbortSignal.timeout(4000);
      while (!pid("client") || pid("client") === first)
        await delay(20, undefined, { signal: timeout });
      assert.deepEqual(store.read(), saved);
      assert.equal(pid("app"), puma);
      assert(await appReady(socket, options.registration.host, timeout));
      process.kill(pid("client"), "SIGKILL");
      if (!offline.signal.aborted)
        await once(offline.signal, "abort", { signal: timeout });
      assert(await appReady(socket, options.registration.host, timeout));
      assert.equal(pid("app"), puma);
    } finally {
      store.clear();
      store.publishLocal("replacement");
      await launcher;
    }
  },
);

test(
  "a replacement that never connects gives up within the startup window and leaves Rails running",
  linux,
  async (t) => {
    const { options, launch, store, pid } = launcherFixture(t);
    let now = 0;
    t.mock.method(Date, "now", () => now);
    let recovering = false;
    const local = new AbortController();
    const network = options.network;
    assert(network);
    options.network = async (url, init) => {
      if (!recovering) return network(url, init);
      now += 46000;
      return new Response(null, { status: 503 });
    };
    options.notify = (message) => {
      if (message.includes("Rails is still running")) local.abort();
    };
    const { launcher, socket } = await launch();
    const puma = pid("app");
    try {
      recovering = true;
      process.kill(pid("client"), "SIGKILL");
      const timeout = AbortSignal.timeout(5000);
      await once(local.signal, "abort", { signal: timeout });
      assert.equal(pid("app"), puma);
      assert(await appReady(socket, options.registration.host, timeout));
      assert.throws(() => process.kill(pid("client"), 0), { code: "ESRCH" });
    } finally {
      store.clear();
      store.publishLocal("replacement");
      await launcher;
    }
  },
);

test(
  "elapsed time leaves the original connector and Rails server running",
  linux,
  async (t) => {
    const { options, pid, launch, store } = launcherFixture(t);
    const { launcher, socket } = await launch();
    try {
      const connector = pid("client");
      const later = Date.now() + 2 * 86400000;
      t.mock.method(Date, "now", () => later);
      await delay(600);
      assert.equal(pid("client"), connector);
      assert(process.kill(connector, 0));
      assert(
        await appReady(
          socket,
          options.registration.host,
          AbortSignal.timeout(2000),
        ),
      );
    } finally {
      store.clear();
      store.publishLocal("replacement");
      await launcher;
    }
  },
);

test(
  "a Linux Stop closes the connector before the request and keeps Rails alive through a failed retirement",
  linux,
  async (t) => {
    const { cwd, store, host, launch, pid } = launcherFixture(t);
    const { launcher, socket } = await launch();
    const client = pid("client");
    try {
      const stopped = await invoke(["stop"], {
        cwd,
        previewRuntime: { ...runtime, acquire },
        fetchFunction: async () => {
          assert.throws(() => process.kill(client, 0), { code: "ESRCH" });
          return new Response(null, { status: 503 });
        },
      });
      assert.equal(stopped.status, 1);
      assert.equal(JSON.parse(stopped.stderr).local_disconnected, true);
      assert.equal(store.read()?.stopping, true);
      assert.equal(
        await appReady(socket, host, AbortSignal.timeout(2000)),
        true,
      );
      const retired = await invoke(["stop"], {
        cwd,
        previewRuntime: { ...runtime, acquire },
        fetchFunction: async () => Response.json({ id, stopped: true }),
      });
      assert.equal(retired.status, 0, retired.stderr);
      assert.equal(store.read(), undefined);
      assert.equal(
        await appReady(socket, host, AbortSignal.timeout(2000)),
        true,
      );
    } finally {
      store.publishLocal("replacement");
      await launcher;
    }
    for (const name of ["test-app.pid", "test-client.pid"]) {
      const pid = Number(readFileSync(join(cwd, name), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  },
);

test(
  "a launch takes over the lock of a stopping preview",
  { skip: process.platform !== "linux" },
  async () => {
    const name = sha256("retiring:" + process.pid);
    const held = await acquire(name);
    assert(held);
    let attempts = 0;
    const release = await waitForRoute(
      "p-" + "b".repeat(32) + ".firstdraft.build",
      async () => {
        attempts++;
        held();
        return new Response(null, { status: 503 });
      },
      new AbortController().signal,
      name,
    );
    assert(release);
    release();
    assert.equal(attempts, 1);
  },
);

test("readiness permits an upstream registration retry after 30 seconds", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  await waitForRoute(
    "p-" + "b".repeat(32) + ".firstdraft.build",
    async () => {
      calls++;
      now += 31000;
      return new Response(null, { status: calls === 1 ? 503 : 204 });
    },
    new AbortController().signal,
  );
  assert.equal(calls, 2);
});

test(
  "an unanswered route probe is cancelled and the next one can succeed",
  { timeout: 9500 },
  async () => {
    let count = 0;
    await waitForRoute(
      "p-" + "a".repeat(32) + ".firstdraft.build",
      async (_, init) => {
        if (++count === 2) return new Response(null, { status: 204 });
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("timeout", "AbortError")),
          );
        });
      },
      new AbortController().signal,
    );
    assert.equal(count, 2);
  },
);
