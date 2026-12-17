import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  renameSync,
} from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  readResponseBytes,
  serviceEndpoint,
  SERVICE_ROUTES,
} from "./api-response.js";

import { PreviewError, acquire } from "./preview-state.js";

const RELAY = "https://tunnel.firstdraft.build";
const CONNECTORS = {
  x64: "ff9b49e525437cd048a449eeb05cceef0e0242048772ce264d96aa71c7049542",
  arm64: "2c191a30884ff935a076814e2948b5684d33cdcf0f5d8f5d826b6468c24adb35",
};
const RACKUP = fileURLToPath(new URL("./preview.ru", import.meta.url));
const appFailure =
  "The development app could not start. Check bundle install, the development database, assets and log/development.log.";
const startFailure =
  "Could not start the preview. Check HTTPS and WebSocket access to tunnel.firstdraft.build, the login and the local runtime, then run 'firstdraft preview' again.";
const appStopped =
  "The development app stopped. Check log/development.log and run 'firstdraft preview' again.";
const routeRecovered =
  "The preview route is responding again. Verify any interrupted save before retrying.";
const connectionFailure =
  "The live connection ended. Check the Project, workspace and login before restarting. Verify any interrupted save before retrying.";

/** @typedef {Awaited<ReturnType<typeof import("./commands/preview.js").registerPreview>>} Registration */

export function connectorDigest() {
  if (
    process.platform !== "linux" ||
    (process.arch !== "x64" && process.arch !== "arm64")
  ) {
    throw new PreviewError(
      "Live previews require a Linux x64 or arm64 coding workspace. For local development, use the app's own server.",
    );
  }
  if (
    [process.env.RAILS_ENV, process.env.RACK_ENV].some(
      (mode) => mode && mode !== "development",
    )
  ) {
    throw new PreviewError("Use a development workspace with sample data.");
  }
  if (
    process.env.DATABASE_URL ||
    process.env.DB_HOST ||
    process.env.PGHOSTADDR ||
    (process.env.PGHOST && !process.env.PGHOST.startsWith("/"))
  ) {
    throw new PreviewError(
      "Use a local development database on a Unix socket, with no DATABASE_URL, DB_HOST or remote PGHOST.",
    );
  }
  return CONNECTORS[process.arch];
}

/**
 * Early Node 22 can collect a timeout behind AbortSignal.any while fetch is waiting.
 * @template T
 * @param {AbortSignal} signal @param {number} ms @param {(request:AbortSignal)=>Promise<T>} run
 */
async function withDeadline(signal, ms, run) {
  signal.throwIfAborted();
  const request = new AbortController();
  const stop = () => request.abort();
  const timer = setTimeout(stop, ms);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await run(request.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    stop();
  }
}

/** @param {typeof fetch} network @param {string} digest @param {AbortSignal} signal */
export async function downloadConnector(network, digest, signal) {
  const { url, method } = serviceEndpoint(
    SERVICE_ROUTES.downloadConnector,
    RELAY,
    { sha256: digest },
  );
  return withDeadline(signal, 60000, async (request) => {
    const response = await network(url, {
      method,
      redirect: "error",
      credentials: "omit",
      signal: request,
    });
    if (response.status !== 200)
      throw new PreviewError(
        "The required preview connector is unavailable from tunnel.firstdraft.build.",
      );
    const bytes = await readResponseBytes(response, 24 * 1024 * 1024, request);
    request.throwIfAborted();
    if (createHash("sha256").update(bytes).digest("hex") !== digest) {
      throw new PreviewError(
        "The preview connector failed its integrity check. No downloaded code ran.",
      );
    }
    return bytes;
  });
}

/** @param {string[]} fields */
function environment(fields) {
  return Object.fromEntries(
    fields
      .filter((name) => process.env[name] !== undefined)
      .map((name) => [name, process.env[name]]),
  );
}

/** @param {string} host */
export function appEnvironment(host) {
  return {
    ...environment([
      "PATH",
      "HOME",
      "LANG",
      "LC_ALL",
      "TZ",
      "ASDF_DIR",
      "ASDF_DATA_DIR",
      "ASDF_RUBY_VERSION",
      "GEM_HOME",
      "GEM_PATH",
      "BUNDLE_PATH",
      "BUNDLE_FROZEN",
      "PGHOST",
      "PGPORT",
      "PGUSER",
      "RAILS_MAX_THREADS",
    ]),
    RAILS_ENV: "development",
    RACK_ENV: "development",
    WEB_CONCURRENCY: "0",
    FIRSTDRAFT_PREVIEW_HOST: host,
  };
}

/** @param {string} socketPath @param {string} host @param {AbortSignal} signal */
export function appReady(socketPath, host, signal) {
  return new Promise((resolve) => {
    const probe = request(
      {
        socketPath,
        path: "/ready",
        agent: false,
        signal,
        headers: { Host: host, "X-Forwarded-Proto": "https" },
      },
      (response) => {
        response.destroy();
        resolve(response.statusCode === 200);
      },
    );
    const timer = setTimeout(
      () => probe.destroy(new Error("Readiness probe timed out.")),
      3000,
    );
    probe.once("close", () => clearTimeout(timer));
    probe.on("error", () => resolve(false));
    probe.end();
  });
}

/**
 * @param {string} command @param {string[]} args
 * @param {string} cwd @param {NodeJS.ProcessEnv} env
 * @param {()=>void} ended
 */
function start(command, args, cwd, env, ended) {
  const child = spawn(
    "setpriv",
    ["--pdeathsig", "KILL", "--", command, ...args],
    {
      cwd,
      env,
      stdio: "ignore",
    },
  );
  const done = new Promise((resolve) => {
    child.once("error", ended);
    child.once("close", () => {
      ended();
      resolve(true);
    });
  });
  return {
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid)
        return;
      child.kill("SIGTERM");
      if (!(await Promise.race([done, delay(3000, false, { ref: false })]))) {
        child.kill("SIGKILL");
        await done;
      }
    },
  };
}

/** @param {string} cwd */
export function prepareDatabase(cwd) {
  if (
    [".env", ".env.local", ".env.development", ".env.development.local"].some(
      (name) => existsSync(join(cwd, name)),
    )
  ) {
    throw new PreviewError(
      "Use a sample workspace without development .env files. Keep personal and production credentials out of the preview.",
    );
  }
  const runtime = process.env.FIRSTDRAFT_PREVIEW_RUNTIME;
  if (!runtime) return;
  try {
    const helper = join(runtime, "db");
    const stat = lstatSync(runtime);
    if (
      !/^\/tmp\/fdstarter\.[a-zA-Z0-9]{8}$/.test(runtime) ||
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      realpathSync(helper) !== helper ||
      !/^\/tmp\/fdstarter-pg\.[a-zA-Z0-9]{8}$/.test(process.env.PGHOST ?? "") ||
      readFileSync(join(runtime, "cluster"), "utf8").trim() !==
        process.env.PGHOST
    ) {
      throw new PreviewError(
        "Activate the original prepared workshop runtime before resuming.",
      );
    }
    execFileSync("bash", [helper, "start"], {
      cwd: runtime,
      env: environment(["PATH", "HOME", "LANG"]),
      timeout: 30000,
      stdio: "ignore",
    });
  } catch (error) {
    throw new PreviewError(
      "The workshop database could not start. Activate the original runtime and check its database log. Leave existing data intact.",
      { cause: error },
    );
  }
}

/** @param {string} directory @param {string} digest @param {typeof fetch} network @param {AbortSignal} signal */
async function connector(directory, digest, network, signal) {
  const file = join(directory, "frpc-" + digest);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      stat.size > 24 * 1024 * 1024 ||
      createHash("sha256").update(readFileSync(file)).digest("hex") !== digest
    ) {
      throw new PreviewError(
        "The cached preview connector failed its integrity check. Remove it from the private previews directory before retrying.",
      );
    }
    return file;
  }
  const bytes = await downloadConnector(network, digest, signal);
  const temporary = file + "." + process.pid;
  writeFileSync(temporary, bytes, { flag: "wx", mode: 0o700 });
  renameSync(temporary, file);
  return file;
}

/** @param {string} socket @param {string} host */
export function clientConfig(socket, host) {
  return {
    serverAddr: "tunnel.firstdraft.build",
    serverPort: 443,
    // frps can wait for the previous Ping longer than frpc waits for Login.
    // Each connector gets the same bounded waitForRoute window.
    loginFailExit: false,
    transport: {
      protocol: "wss",
      tls: { useSystemCa: true, serverName: "tunnel.firstdraft.build" },
      tcpMuxKeepaliveInterval: 10,
      heartbeatInterval: 8,
      heartbeatTimeout: 30,
    },
    metadatas: { proof: "{{ .Envs.FIRSTDRAFT_PREVIEW_PROOF }}" },
    proxies: [
      {
        name: host.slice(0, 34),
        type: "http",
        customDomains: [host],
        plugin: { type: "unix_domain_socket", unixPath: socket },
      },
    ],
  };
}

/** @param {string} host @param {typeof fetch} network @param {AbortSignal} signal */
async function routeReady(host, network, signal) {
  const { url, method } = serviceEndpoint(
    SERVICE_ROUTES.previewConnection,
    RELAY,
    { name: host.slice(0, 34) },
  );
  try {
    return await withDeadline(signal, 4000, async (request) => {
      const reply = await network(url, {
        method,
        credentials: "omit",
        redirect: "error",
        signal: request,
      });
      await reply.body?.cancel();
      return reply.status === 204;
    });
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof DOMException))
      throw error;
    return false;
  }
}

/**
 * A second launch can take over if the previous owner is still shutting down.
 * @param {string} host @param {typeof fetch} network @param {AbortSignal} signal
 * @param {string} [claim] Grant to claim unless a running preview is already healthy.
 */
export async function waitForRoute(host, network, signal, claim) {
  // Allow frpc to retry a conflicting registration after its 30-second backoff.
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (claim) {
      const release = await acquire(claim);
      if (release) return release;
    }
    if (await routeReady(host, network, signal)) return null;
    await delay(500, undefined, { signal });
  }
  throw new PreviewError(
    "The public preview route did not reach the app. Check tunnel.firstdraft.build access, then run 'firstdraft preview' again.",
  );
}

/**
 * frpc reconnects on its own. After startup a missed probe is diagnostic.
 * @param {string} host @param {typeof fetch} network @param {AbortSignal} signal
 * @param {(message:string)=>void} notify
 * @param {{pause?:(ms:number)=>Promise<void>}} [options]
 */
export async function watchRoute(
  host,
  network,
  signal,
  notify,
  { pause = (ms) => delay(ms, undefined, { signal }) } = {},
) {
  let online = true;
  for (;;) {
    signal.throwIfAborted();
    await pause(20000);
    const ready = await routeReady(host, network, signal);
    signal.throwIfAborted();
    if (ready !== online) {
      notify(
        ready
          ? routeRecovered
          : "The preview route is unavailable. Check the app and network. The connector can recover while the task runs.",
      );
      online = ready;
    }
  }
}

/**
 * @param {{registration: Registration, cwd:string, digest:string, ready:()=>void,
 *   state:ReturnType<typeof import("./preview-state.js").previewState>,
 *   notify?:(message:string)=>void, network?:typeof globalThis.fetch}} options
 */
export async function runLivePreview({
  registration,
  cwd,
  digest,
  ready,
  state,
  notify = () => {},
  network = globalThis.fetch,
}) {
  const { host, proof, id } = registration;
  const task = new AbortController();
  const tunnel = new AbortController();
  const signal = AbortSignal.any([task.signal, tunnel.signal]);
  const pause = () => task.abort("paused");
  function checkGrant() {
    try {
      const saved = state.read();
      if (saved?.grant?.id !== id || saved.stopping) tunnel.abort("stopped");
    } catch (error) {
      task.abort(error);
    }
  }
  const check = setInterval(checkGrant, 250);
  process.on("SIGTERM", pause);
  process.on("SIGINT", pause);
  process.on("SIGHUP", pause);

  /** @type {string|undefined} */
  let directory;
  /** @type {ReturnType<typeof start>|undefined} */
  let app;
  let served = false;

  /** @param {string} file @param {string} folder @param {()=>void} onLaunch */
  async function runConnector(file, folder, onLaunch) {
    const exited = new AbortController();
    const connected = AbortSignal.any([signal, exited.signal]);
    const client = startConnector(file, folder, proof, () => exited.abort());
    try {
      await waitForRoute(host, network, connected);
      checkGrant();
      connected.throwIfAborted();
      onLaunch();
      await watchRoute(host, network, connected, notify);
    } catch (error) {
      if (!exited.signal.aborted || signal.aborted) throw error;
      if (!served) throw new PreviewError(startFailure, { cause: error });
    } finally {
      await client.stop();
    }
  }

  async function publish() {
    // The public route can answer a second Start before the original task
    // has confirmed readiness and committed to keeping Rails alive.
    const opening = await acquire("launch-" + id);
    if (!opening)
      throw new PreviewError(
        "A preview is already starting. Wait for its link or retry in a moment.",
      );
    let release;
    try {
      release = await waitForRoute(host, network, signal, id);
      checkGrant();
      signal.throwIfAborted();
      if (!release) {
        ready();
        return;
      }
      prepareDatabase(cwd);
      const file = await connector(state.directory, digest, network, signal);
      signal.throwIfAborted();
      directory = mkdtempSync("/tmp/firstdraft-preview-");
      const socket = join(directory, "app.sock");
      writeFileSync(
        join(directory, "frpc.json"),
        JSON.stringify(clientConfig(socket, host)),
        { flag: "wx", mode: 0o600 },
      );
      app = start(
        "bundle",
        [
          "exec",
          "puma",
          "--no-config",
          "-e",
          "development",
          "-b",
          "unix://" + socket,
          RACKUP,
        ],
        cwd,
        appEnvironment(host),
        () => task.abort("app"),
      );
      const deadline = Date.now() + 45000;
      while (!(await appReady(socket, host, signal))) {
        if (Date.now() >= deadline) throw new PreviewError(appFailure);
        await delay(250, undefined, { signal });
      }
      checkGrant();
      signal.throwIfAborted();

      await runConnector(file, directory, () => {
        state.publishLocal(socket, ready);
        served = true;
        opening();
      });

      // frpc retries network failures. Replace a crashed process once,
      // on the same socket, without extending the grant.
      checkGrant();
      signal.throwIfAborted();
      notify("The connector exited. Reconnecting to the running app.");
      try {
        const replacement = await connector(
          state.directory,
          digest,
          network,
          signal,
        );
        checkGrant();
        signal.throwIfAborted();
        await runConnector(replacement, directory, () =>
          notify(routeRecovered),
        );
      } catch (error) {
        signal.throwIfAborted();
        notify(
          error instanceof PreviewError
            ? error.message
            : "Could not restart the preview connector.",
        );
      }
      tunnel.abort("connector");
    } catch (error) {
      if (signal.reason === "paused") return;
      if (signal.reason === "app")
        throw new PreviewError(served ? appStopped : appFailure);
      if (signal.reason instanceof Error) throw signal.reason;
      if (tunnel.signal.aborted) {
        if (served) return;
        throw new PreviewError("The preview was stopped during startup.");
      }
      if (error instanceof PreviewError) throw error;
      throw new PreviewError(served ? connectionFailure : startFailure, {
        cause: error,
      });
    } finally {
      if (!served) opening();
      release?.();
    }
  }

  try {
    try {
      await publish();
    } finally {
      clearInterval(check);
    }
    if (served && directory && !task.signal.aborted) {
      const socket = join(directory, "app.sock");
      const reason =
        signal.reason === "stopped"
          ? "The local tunnel closed."
          : "The connector exited. Run 'firstdraft preview' again to reconnect.";
      notify(
        reason +
          " Rails is still running on " +
          socket +
          ". End this task to stop Rails.",
      );
      // A new hostname must use a new Rails process with its own Host and Cable origin.
      const replaced = setInterval(() => {
        try {
          if (!state.ownsLocal(socket)) pause();
        } catch (error) {
          task.abort(error);
        }
      }, 500);
      try {
        if (!task.signal.aborted) await once(task.signal, "abort");
      } finally {
        clearInterval(replaced);
      }
    }
    if (task.signal.reason === "app") throw new PreviewError(appStopped);
    if (task.signal.reason instanceof Error) throw task.signal.reason;
  } finally {
    await app?.stop();
    if (directory) rmSync(directory, { recursive: true, force: true });
    process.off("SIGTERM", pause);
    process.off("SIGINT", pause);
    process.off("SIGHUP", pause);
  }
}

/** @param {string} file @param {string} directory @param {string} proof @param {()=>void} ended */
function startConnector(file, directory, proof, ended) {
  return start(
    file,
    ["-c", "frpc.json"],
    directory,
    {
      ...environment(["PATH", "SSL_CERT_FILE", "SSL_CERT_DIR"]),
      http_proxy:
        process.env.https_proxy ||
        process.env.HTTPS_PROXY ||
        process.env.http_proxy ||
        process.env.HTTP_PROXY,
      FIRSTDRAFT_PREVIEW_PROOF: proof,
    },
    ended,
  );
}
