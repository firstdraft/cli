import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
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
 * frpc keeps retrying after a revoked login. Leave time for normal reconnection, then release both processes.
 * @param {string} host @param {typeof fetch} network @param {AbortSignal} signal
 * @param {()=>Promise<boolean>} locallyReady
 * @param {(ms:number)=>Promise<void>} [pause]
 */
export async function watchRoute(
  host,
  network,
  signal,
  locallyReady,
  pause = (ms) => delay(ms, undefined, { signal }),
) {
  let misses = 0;
  while (misses < 3) {
    await pause(20000);
    signal.throwIfAborted();
    // Both probes reach /ready. A pending migration can temporarily block both.
    const online = await routeReady(host, network, signal);
    misses = online || !(await locallyReady()) ? 0 : misses + 1;
  }
  throw new PreviewError(connectionFailure);
}

/**
 * @param {{registration: Registration, cwd:string, digest:string, ready:()=>void,
 *   state:ReturnType<typeof import("./preview-state.js").previewState>,
 *   network?:typeof globalThis.fetch}} options
 */
export async function runLivePreview({
  registration,
  cwd,
  digest,
  ready,
  state,
  network = globalThis.fetch,
}) {
  const { host, expires, proof, id } = registration;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const pause = () => lifetime.abort("paused");
  const timeout = setTimeout(
    () => lifetime.abort("expired"),
    Math.max(1, expires * 1000 - Date.now()),
  );
  const check = setInterval(() => {
    try {
      if (state.read()?.grant?.id !== id) pause();
    } catch (error) {
      lifetime.abort(error);
    }
  }, 1000);
  process.on("SIGTERM", pause);
  process.on("SIGINT", pause);
  process.on("SIGHUP", pause);
  let directory, app, client, release;
  let served = false;
  try {
    release = await waitForRoute(host, network, signal, id);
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
      () => lifetime.abort("app"),
    );
    const deadline = Date.now() + 45000;
    while (!(await appReady(socket, host, signal))) {
      if (Date.now() >= deadline) throw new PreviewError(appFailure);
      await delay(250, undefined, { signal });
    }
    signal.throwIfAborted();
    client = start(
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
      () => lifetime.abort("connector"),
    );
    await waitForRoute(host, network, signal);
    signal.throwIfAborted();
    served = true;
    ready();
    await watchRoute(host, network, signal, () =>
      appReady(socket, host, signal),
    );
  } catch (error) {
    if (signal.reason === "expired" && !served)
      throw new PreviewError(
        "The link expired during startup. Run 'firstdraft preview' again for a fresh link.",
      );
    if (signal.reason === "paused" || signal.reason === "expired") return;
    if (signal.reason === "app" && !served) throw new PreviewError(appFailure);
    if (error instanceof PreviewError) throw error;
    throw new PreviewError(
      served
        ? connectionFailure
        : "Could not start the preview. Check HTTPS and WebSocket access to tunnel.firstdraft.build, the login and the local runtime, then run 'firstdraft preview' again.",
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
    clearInterval(check);
    lifetime.abort("paused");
    await Promise.all([client?.stop(), app?.stop()]);
    if (directory) rmSync(directory, { recursive: true, force: true });
    release?.();
    process.off("SIGTERM", pause);
    process.off("SIGINT", pause);
    process.off("SIGHUP", pause);
  }
}
