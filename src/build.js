// `oxypages build` and `oxypages --prebuilt` (2026-12-09): the vercel build /
// vercel deploy --prebuilt pair. Build once on this machine (or in CI), record
// where the output went, then upload exactly that output without building
// again - the way a project whose Git builds are turned off releases.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { insideProject, prepare } from "./project.js";
import { findProjectConfig, readBuildFromConfig } from "./project-config.js";
import { ignoreOxypagesDir } from "./config.js";
import { OUTPUT_FILES, buildWithToolchain, usesServerToolchain } from "./ssr-build.js";

const MARKER = join(".oxypages", "output.json");

function configSha(cfg) {
  if (!cfg) return null;
  try {
    return createHash("sha256").update(readFileSync(cfg.abs)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Runs the build with the config file's settings and records the output folder.
 * A Next.js app without output: "export" builds with the OxyPages toolchain instead
 * (src/ssr-build.js, 2026-12-19): the same build the OxyPages build machine runs.
 */
export async function buildProject(root, opts, log, step = log) {
  const config = findProjectConfig(root);
  if (!opts.output && usesServerToolchain(root)) {
    const built = await buildWithToolchain(root, { buildCommand: opts.buildCommand, token: opts.token }, log, step);
    const marker = {
      output: built.output,
      framework: built.framework,
      ssr: built.ssr,
      toolchain: built.buildInfo.toolchain,
      configFile: config?.name ?? null,
      configSha: configSha(config),
      builtAt: built.buildInfo.built_at,
    };
    writeFileSync(join(root, MARKER), JSON.stringify(marker, null, 2) + "\n");
    ignoreOxypagesDir(root);
    return { ...marker, built: true, configName: config?.name ?? null, rendering: built.buildInfo.rendering };
  }
  const fromConfig = readBuildFromConfig(config);
  const buildCommand = opts.buildCommand || fromConfig.buildCommand;
  const preferredOutput = fromConfig.output && fromConfig.output !== "." ? fromConfig.output : undefined;
  const prepared = prepare(root, { build: true, buildCommand, output: undefined, preferredOutput, install: opts.install, quiet: opts.quiet }, log);
  const output = opts.output || prepared.label;
  if (opts.output && !existsSync(resolve(root, opts.output))) throw new Error(`The output folder ${opts.output} does not exist after the build.`);
  const marker = {
    output,
    framework: prepared.framework?.name ?? null,
    configFile: config?.name ?? null,
    configSha: configSha(config),
    builtAt: new Date().toISOString(),
  };
  mkdirSync(join(root, ".oxypages"), { recursive: true });
  writeFileSync(join(root, MARKER), JSON.stringify(marker, null, 2) + "\n");
  ignoreOxypagesDir(root);
  return { ...marker, built: prepared.built, configName: config?.name ?? null };
}

export function readBuildMarker(root) {
  const p = join(root, MARKER);
  if (!existsSync(p)) return null;
  try {
    const m = JSON.parse(readFileSync(p, "utf8"));
    return m && typeof m.output === "string" ? m : null;
  } catch {
    return null;
  }
}

/**
 * Where --prebuilt uploads from: --output, else the last `oxypages build`,
 * else the config file's output folder. Never builds. Returns
 * { output, framework, warning? } or throws with what to do.
 */
export function prebuiltOutput(root, opts) {
  // resolve, not join: an absolute --output (a build in another folder) stays absolute.
  const check = (rel) => existsSync(resolve(root, rel)) && statSync(resolve(root, rel)).isDirectory();
  if (opts.output) {
    if (!check(opts.output)) throw new Error(`The output folder ${opts.output} does not exist. Run  oxypages build  first.`);
    return { output: opts.output, framework: null };
  }
  const marker = readBuildMarker(root);
  if (marker) {
    if (!check(marker.output)) throw new Error(`The last build's output folder (${marker.output}) is gone. Run  oxypages build  again.`);
    // The marker sits in the project folder, so a cloned repository can bring its own.
    if (!insideProject(root, resolve(root, marker.output))) {
      throw new Error(`The last build's output folder (${marker.output}) is outside this project. If that is right, deploy it with  oxypages --prebuilt --output ${marker.output}`);
    }
    if (marker.ssr === true && marker.output !== OUTPUT_FILES.split(sep).join("/")) throw new Error("The last build's record is not valid. Run  oxypages build  again.");
    const cfg = findProjectConfig(root);
    const now = configSha(cfg);
    const warning =
      (cfg?.name ?? null) !== marker.configFile || now !== marker.configSha
        ? `${cfg?.name ?? "The project config file"} changed since the last  oxypages build  - run it again if that matters.`
        : undefined;
    return { output: marker.output, framework: marker.framework ? { name: marker.framework } : null, warning, ssr: marker.ssr === true };
  }
  const fromConfig = readBuildFromConfig(findProjectConfig(root));
  if (fromConfig.output && fromConfig.output !== "." && check(fromConfig.output) && insideProject(root, resolve(root, fromConfig.output))) return { output: fromConfig.output, framework: null };
  throw new Error("No build output to deploy. Run  oxypages build  first (or pass  --output <folder>).");
}
