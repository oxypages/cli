// oxypages.json > vercel.json > netlify.toml at the project root (owner-approved
// 2026-12-09). The CLI uses its build command and output folder when no
// --build-command / --output is given, and uploads the file with the build
// output so OxyPages applies its redirects, rewrites, headers, spa and
// notFound (the server compiles it; the file is never served).

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const CONFIG_FILES = ["oxypages.json", "vercel.json", "netlify.toml"];

const str = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** The first config file at root: { name, abs, size } or null. */
export function findProjectConfig(root) {
  for (const name of CONFIG_FILES) {
    const abs = join(root, name);
    if (existsSync(abs) && statSync(abs).isFile()) return { name, abs, size: statSync(abs).size };
  }
  return null;
}

/** { buildCommand?, output? } from the config file's text. */
export function buildFromConfig(name, text) {
  if (name === "netlify.toml") {
    const out = {};
    let table = "";
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/\s+#.*$/, "").trim();
      const t = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
      if (t) {
        table = t[1].replace(/\s/g, "");
        continue;
      }
      const m = /^(command|publish)\s*=\s*(?:"([^"]*)"|'([^']*)')$/.exec(line);
      if (m && table === "build") out[m[1] === "command" ? "buildCommand" : "output"] = m[2] ?? m[3];
    }
    return out;
  }
  let j;
  try {
    j = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return {};
  }
  if (!j || typeof j !== "object") return {};
  const b = name === "oxypages.json" ? (j.build && typeof j.build === "object" ? j.build : {}) : j;
  const out = {};
  const cmd = str(name === "oxypages.json" ? b.command : b.buildCommand);
  const output = str(b.outputDirectory);
  if (cmd) out.buildCommand = cmd;
  if (output && !output.startsWith("/") && !output.split(/[\\/]/).includes("..")) out.output = output.replace(/^\.\/+/, "").replace(/\/+$/, "");
  return out;
}

export function readBuildFromConfig(cfg) {
  if (!cfg) return {};
  try {
    return buildFromConfig(cfg.name, readFileSync(cfg.abs, "utf8"));
  } catch {
    return {};
  }
}

/** Adds the root config file to a build output's file list (unless the output has its own). */
export function withConfigFile(files, cfg, outputIsRoot) {
  if (!cfg || outputIsRoot) return files;
  if (files.some((f) => CONFIG_FILES.includes(f.rel))) return files;
  return [...files, { rel: cfg.name, abs: cfg.abs, size: cfg.size }].sort((a, b) => a.rel.localeCompare(b.rel));
}
