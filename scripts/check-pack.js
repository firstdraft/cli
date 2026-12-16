import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  isExternalTarget,
  markdownLinkTargets,
} from "./markdown-documentation.js";

const npmCli = process.env.npm_execpath;
assert(npmCli, "npm_execpath is required; run this check through npm");

const result = spawnSync(
  process.execPath,
  [npmCli, "pack", "--dry-run", "--json", "--ignore-scripts"],
  { encoding: "utf8" },
);

if (result.status !== 0) {
  process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;
} else {
  /** @type {{files: {path: string}[]}[]} */
  const manifests = JSON.parse(result.stdout);
  const [manifest] = manifests;
  assert(manifest, "npm pack did not return a manifest");
  const paths = manifest.files.map(({ path }) => path).sort();

  assert.deepEqual(paths, [
    "LICENSE",
    "README.md",
    "SECURITY.md",
    "bin/firstdraft.js",
    "docs/README.md",
    "docs/commands.md",
    "docs/errors.md",
    "package.json",
    "src/agent-sentences.js",
    "src/api-authentication.js",
    "src/api-response.js",
    "src/application-identity.js",
    "src/cli.js",
    "src/commands/account.js",
    "src/commands/compilation.js",
    "src/commands/login.js",
    "src/commands/logout.js",
    "src/commands/maintain.js",
    "src/commands/note.js",
    "src/commands/plan-check.js",
    "src/commands/plan-compile.js",
    "src/commands/plan-fetch.js",
    "src/commands/plan-init.js",
    "src/commands/plan-migrate.js",
    "src/commands/plan-setup.js",
    "src/commands/plan-status.js",
    "src/commands/preview.js",
    "src/commands/report.js",
    "src/commands/revision-fetch.js",
    "src/commands/revision-publish.js",
    "src/commands/start.js",
    "src/compilation-artifact.js",
    "src/credentials.js",
    "src/file-system.js",
    "src/oauth.js",
    "src/plan-compile-progress.js",
    "src/plan-migration-state.js",
    "src/plan-state.js",
    "src/preview-runtime.js",
    "src/preview-state.js",
    "src/preview.ru",
    "src/review-theme.js",
    "src/root-output.js",
    "src/screen-sources.js",
    "src/service-client.js",
    "src/uuid-v7.js",
    "src/version.js",
  ]);

  const packagePaths = new Set(paths);

  for (const markdownPath of paths.filter((filePath) =>
    filePath.endsWith(".md"),
  )) {
    const source = readFileSync(markdownPath, "utf8");

    for (const target of markdownLinkTargets(source)) {
      if (isExternalTarget(target)) continue;

      const [rawPath] = target.split("#", 1);
      if (rawPath === undefined || rawPath === "") continue;

      const targetPath = path.posix.normalize(
        path.posix.join(
          path.posix.dirname(markdownPath),
          decodeURIComponent(rawPath),
        ),
      );
      assert.equal(
        packagePaths.has(targetPath),
        true,
        `${markdownPath} links to unpackaged ${target}`,
      );
    }
  }
}
