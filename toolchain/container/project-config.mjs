// Project config files in the repository (owner-approved 2026-12-09):
// oxypages.json > vercel.json > netlify.toml. The builder reads only the BUILD
// settings here (install/build command, output folder, Node.js major) and
// carries the file into the build output, where the API's finalize compiles its
// redirects, rewrites, headers, spa and notFound (api lib/project-config.ts -
// keep the key names in sync). Pure and dependency-free so it can be tested.

import { existsSync } from "node:fs";
import { copyFile, readFile } from "node:fs/promises";
import path from "node:path";

export const CONFIG_FILES = ["oxypages.json", "vercel.json", "netlify.toml"];
const MAX_BYTES = 128 * 1024;

const str = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);

/** netlify.toml: just [build] command/publish/base and [build.environment] NODE_VERSION. */
export function netlifyBuild(text) {
  const out = {};
  let table = "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const t = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (t) {
      table = t[1].replace(/\s/g, "");
      continue;
    }
    if (line.startsWith("[[")) {
      table = "";
      continue;
    }
    const m = /^([A-Za-z0-9_."-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*$/.exec(line);
    if (!m) continue;
    const key = m[1].replace(/"/g, "");
    const value = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
    if (table === "build" && ["command", "publish", "base"].includes(key)) out[key] = value;
    else if (table === "build" && key === "environment.NODE_VERSION") out.NODE_VERSION = value;
    else if (table === "build.environment" && key === "NODE_VERSION") out.NODE_VERSION = value;
  }
  return out;
}

function nodeMajor(v) {
  const m = /^v?(\d{2})(?:\.|$|\.x)/.exec(String(v ?? "").trim());
  return m ? m[1] : undefined;
}

function safeOutput(o) {
  if (!o) return undefined;
  if (o.startsWith("/") || o.split(/[\\/]/).includes("..")) return undefined;
  return o.replace(/^\.\/+/, "").replace(/\/+$/, "") || ".";
}

/**
 * Pure: the file's name and text -> { build, warnings }. build has only the
 * keys the file set: installCommand, buildCommand, outputDir, nodeVersion.
 */
export function buildSettingsFrom(name, text) {
  const warnings = [];
  const build = {};
  if (name === "netlify.toml") {
    const b = netlifyBuild(text);
    if (str(b.command)) build.buildCommand = str(b.command);
    const out = safeOutput(str(b.publish));
    if (out) build.outputDir = out;
    else if (str(b.publish)) warnings.push(`netlify.toml: the publish folder "${b.publish}" must be inside the project; ignored.`);
    if (nodeMajor(b.NODE_VERSION)) build.nodeVersion = nodeMajor(b.NODE_VERSION);
    if (str(b.base)) warnings.push("netlify.toml: build.base is ignored; set the Root Directory under Git & Build instead.");
    return { build, warnings };
  }
  let j;
  try {
    j = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return { build, warnings: [`${name} is not valid JSON; its build settings were ignored.`] };
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { build, warnings };
  const src = name === "oxypages.json" ? (j.build && typeof j.build === "object" ? j.build : {}) : j;
  const keys = name === "oxypages.json" ? { install: "installCommand", command: "command", output: "outputDirectory" } : { install: "installCommand", command: "buildCommand", output: "outputDirectory" };
  if (str(src[keys.install])) build.installCommand = str(src[keys.install]);
  if (str(src[keys.command])) build.buildCommand = str(src[keys.command]);
  const out = safeOutput(str(src[keys.output]));
  if (out) build.outputDir = out;
  else if (str(src[keys.output])) warnings.push(`${name}: the output folder "${src[keys.output]}" must be inside the project; ignored.`);
  if (name === "oxypages.json" && nodeMajor(src.nodeVersion)) build.nodeVersion = nodeMajor(src.nodeVersion);
  return { build, warnings };
}

/** The first config file present in dir, or null. */
export async function findConfig(dir) {
  for (const name of CONFIG_FILES) {
    const p = path.join(dir, name);
    if (!existsSync(p)) continue;
    const text = await readFile(p, "utf8").catch(() => null);
    if (text === null || Buffer.byteLength(text) > MAX_BYTES) return { name, path: p, text: null };
    return { name, path: p, text };
  }
  return null;
}

/** Preset with the file's build settings applied; logs what changed. */
export function applyBuildSettings(preset, cfg, log) {
  if (!cfg || cfg.text === null) return preset;
  const { build, warnings } = buildSettingsFrom(cfg.name, cfg.text);
  for (const w of warnings) log(`[oxypages] Warning: ${w}`);
  const next = { ...preset };
  const said = [];
  if (build.installCommand) {
    next.installCommand = build.installCommand;
    said.push(`install "${build.installCommand}"`);
  }
  if (build.buildCommand) {
    next.buildCommand = build.buildCommand;
    said.push(`build "${build.buildCommand}"`);
  }
  if (build.outputDir) {
    next.outputDir = build.outputDir;
    said.push(`output "${build.outputDir}"`);
  }
  if (build.nodeVersion) {
    next.nodeVersion = build.nodeVersion;
    said.push(`Node.js ${build.nodeVersion}`);
  }
  if (said.length) log(`[oxypages] Build settings from ${cfg.name}: ${said.join(", ")} (they override the Git & Build settings).`);
  return next;
}

/** Carries the config file into the output root (unless the output has its own) so finalize applies its rules. */
export async function carryConfigIntoOutput(cfg, outDir) {
  if (!cfg) return false;
  if (CONFIG_FILES.some((n) => existsSync(path.join(outDir, n)))) return false;
  if (path.resolve(path.dirname(cfg.path)) === path.resolve(outDir)) return false;
  await copyFile(cfg.path, path.join(outDir, cfg.name));
  return true;
}
