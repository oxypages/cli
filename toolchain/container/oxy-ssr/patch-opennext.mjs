// Runs after `npm ci` of the server-rendering toolchain (package.json postinstall), in the build
// image (/opt/oxy-ssr) and in the CLI's local toolchain copy alike. Each patch must match exactly
// once: when an OpenNext upgrade moves the code, the install fails here instead of shipping a
// toolchain without the fix.
//
// 1. keepNames in OpenNext's server bundle (upstream PR opennextjs/opennextjs-cloudflare#1541,
//    issues #1349 #1369). esbuild renames a top-level function that would shadow another module's
//    name (next/og's Satori `var sc`/`io` vs the app router component), React compares component
//    names when it resumes a partially prerendered page, and every Cache Components page with a
//    dynamic hole then failed its resume (React #419 in the browser; QA 19 Dec 2026). Drop this
//    patch once the OpenNext release we pin carries keepNames itself.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

const PATCHES = [
  {
    file: "node_modules/@opennextjs/cloudflare/dist/cli/build/bundle-server.js",
    find: "        minifyIdentifiers: false,\n",
    replace: "        minifyIdentifiers: false,\n        keepNames: true, // OxyPages patch (opennextjs-cloudflare#1541)\n",
    done: "keepNames: true, // OxyPages patch",
  },
];

for (const p of PATCHES) {
  const f = path.join(here, p.file);
  const src = readFileSync(f, "utf8");
  if (src.includes(p.done)) continue;
  const at = src.indexOf(p.find);
  if (at < 0 || src.indexOf(p.find, at + 1) >= 0) {
    console.error(`OxyPages toolchain: the OpenNext patch for ${p.file} no longer applies (OpenNext changed). Update container/oxy-ssr/patch-opennext.mjs.`);
    process.exit(1);
  }
  writeFileSync(f, src.slice(0, at) + p.replace + src.slice(at + p.find.length));
}
