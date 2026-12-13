import { readPlanState } from "../plan-state.js";
import { reviewedSources } from "./screens.js";
import {
  compileAndDownload,
  CompilationLocalStateError,
} from "./compilation.js";
import { etagDigest } from "../plan-migration-state.js";
import {
  prepareCompilationOutputTarget,
  releaseCompilationOutputTarget,
} from "../compilation-artifact.js";
import {
  FirstDraftNetworkError,
  FirstDraftProtocolError,
} from "../api-response.js";
import { resolveApiUrl } from "./plan-push.js";
import {
  PlanStatusChangedError,
  PlanStatusNotPushedError,
  readPlanStatus,
} from "./plan-status.js";

export class PlanCompileAnalysisRejectedError extends Error {
  /**
   * @param {{status: number, responseKind: "problem" | null, body: Record<string, unknown> | null}} result
   */
  constructor(result) {
    super("First Draft rejected the analysis status request.");
    this.result = result;
  }
}

export class PlanCompileAnalysisNotValidError extends Error {
  /** @param {import("./plan-status.js").AnalysisResponse} current */
  constructor(current) {
    super("The current Foundation Plan analysis is not valid.");
    this.current = current;
  }
}

export class PlanCompileAnalysisUnavailableError extends Error {
  /** @param {number | undefined} status */
  constructor(status) {
    super("The current analysis status is unavailable.");
    this.status = status;
  }
}

export class PlanCompileAnalysisInvalidError extends Error {
  /** @param {number} status */
  constructor(status) {
    super("The current analysis status response is invalid.");
    this.status = status;
  }
}

/**
 * @typedef {object} CompilePlanOptions
 * @property {string} cwd
 * @property {string} output
 * @property {string} revision
 * @property {string} analysis
 * @property {string} [apiUrl]
 * @property {() => void} [throwIfStopped]
 * @property {typeof globalThis.fetch} [fetchFunction]
 * @property {import("../plan-state.js").PlanStateFileSystem} [fileSystem]
 * @property {(timeoutMs: number) => AbortSignal} [createRequestSignal]
 * @property {(delayMs: number) => Promise<void>} [compilationSleep]
 * @property {() => number} [compilationNow]
 * @property {(progress: import("../plan-compile-progress.js").PlanCompileProgress) => void} [onProgress]
 * @property {typeof readPlanStatus} [readStatus]
 * @property {typeof compileAndDownload} [compile]
 */

/** @param {CompilePlanOptions} options */
export async function compilePlanToDirectory({
  cwd,
  output,
  revision,
  analysis,
  apiUrl,
  fetchFunction,
  fileSystem,
  createRequestSignal,
  throwIfStopped,
  compilationSleep,
  compilationNow,
  onProgress = () => {},
  readStatus = readPlanStatus,
  compile = compileAndDownload,
}) {
  const outputTarget = prepareCompilationOutputTarget({ cwd, output });
  try {
    const state = readPlanState({ cwd, fileSystem });
    resolveApiUrl(apiUrl, state.api_url);
    if (!state.foundation_plan_etag) {
      throw new PlanStatusNotPushedError("Publish the Plan before review.");
    }
    const publishedDigest = etagDigest(state.foundation_plan_etag);
    if (publishedDigest === null) {
      throw new CompilationLocalStateError(
        "The saved ETag cannot identify the published Plan.",
      );
    }
    onProgress({ phase: "analysis", status: "waiting" });
    let status;
    try {
      status = await readStatus({
        cwd,
        fetchFunction,
        fileSystem,
        createRequestSignal,
        throwIfStopped,
      });
    } catch (error) {
      if (error instanceof FirstDraftNetworkError) {
        throw new PlanCompileAnalysisUnavailableError(error.status);
      }
      if (error instanceof FirstDraftProtocolError) {
        throw new PlanCompileAnalysisInvalidError(error.status);
      }
      throw error;
    }
    if ("responseKind" in status)
      throw new PlanCompileAnalysisRejectedError(status);
    const body = status.body;
    if (
      body.project.id !== state.project_id ||
      body.project.revision?.id !== revision ||
      body.analysis.id !== analysis ||
      body.analysis.head_source_sha256 !== publishedDigest
    ) {
      throw new PlanStatusChangedError(body);
    }
    if (body.analysis.status !== "valid") {
      throw new PlanCompileAnalysisNotValidError(body);
    }
    onProgress({ phase: "analysis", status: "valid" });
    const hasScreens = body.project.revision.has_screens;
    const reviewed = hasScreens ? reviewedSources(cwd, revision) : undefined;
    if (reviewed && reviewed.planSha256 !== body.analysis.head_source_sha256) {
      throw new PlanStatusChangedError(body);
    }
    return await compile({
      cwd,
      screenFiles: reviewed?.files,
      expectedEtag: state.foundation_plan_etag,
      expected: {
        projectId: body.project.id,
        graphVersion: body.project.graph_version,
        headSourceSha256: body.analysis.head_source_sha256,
        revisionId: revision,
        analysisRunId: analysis,
        hasScreens,
        compilerRelease: body.analysis.compiler_release,
        target: body.analysis.target,
      },
      output,
      outputTarget,
      fetchFunction,
      fileSystem,
      createRequestSignal,
      sleep: compilationSleep,
      now: compilationNow,
      onProgress,
    });
  } finally {
    releaseCompilationOutputTarget(outputTarget);
  }
}
