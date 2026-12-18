#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { api, VERSION } from "../src/api.js";
import { clearToken, currentToken, readLink, removeLink } from "../src/config.js";
import { deploy } from "../src/deploy.js";
import { buildProject } from "../src/build.js";
import { loginWithBrowser, loginWithToken, openBrowser } from "../src/login.js";

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = wrap("1");
const dim = wrap("2");
const green = wrap("32");
const yellow = wrap("33");
const red = wrap("31");

const ui = {
  log: (s = "") => console.log(s),
  step: (s) => console.log(`${dim("·")} ${s}`),
  ok: (s) => console.log(`${green("✓")} ${s}`),
  warn: (s) => console.log(`${yellow("!")} ${s}`),
  bold,
  dim,
};

const HELP = `${bold("oxypages")} ${dim(`v${VERSION}`)}  Deploy websites and built apps to OxyPages.

${bold("Usage")}
  oxypages [deploy] [folder]   Build (if it has a build script) and deploy. Default: this folder.
                               A Next.js app that needs a server is built on OxyPages from its source.
  oxypages build [folder]      Build on this computer only, using oxypages.json / vercel.json / netlify.toml
                               (a Next.js app that needs a server builds with the OxyPages toolchain)
  oxypages --prebuilt          Deploy the output of the last  oxypages build  without building again
  oxypages login               Sign in or create a free account in your browser
  oxypages logout              Forget the sign-in on this computer
  oxypages projects            List your projects
  oxypages open                Open this folder's project in the browser
  oxypages unlink              Forget which project this folder deploys to

${bold("Deploy options")}
  --temporary          Deploy without an account even if you're signed in (expires unless claimed)
  --name <name>        Name for a new project (default: package.json name or the folder name)
  --project <id|sub>   Deploy to this project instead of the linked one
  --no-build           Don't run the build; upload what's already there
  --prebuilt           Upload the last  oxypages build  output (or --output) and never build
  --build-command <c>  Run this instead of "npm run build"
  --output <folder>    The build's output folder, if it isn't found automatically
  --root <file.html>   The page to serve at / when there's no index.html
  --json               Print the result as JSON (for scripts and agents)
  --token <oxy_...>    Use this API key (or set OXYPAGES_TOKEN)

${bold("Without an account")}
  Deploys are temporary: they go live at once and expire after 30 minutes
  unless you open the claim link. Limits: 25 MB and 500 files.

${bold("With an account")} (oxypages login)
  The first deploy creates a project and links this folder to it (.oxypages/);
  every deploy after that updates the same project.
  Want builds on every push instead? Connect the repo with GitHub:
  https://app.oxypages.com/new
  A project connected to GitHub takes these deploys too: with
  "git": { "deploymentEnabled": false } in oxypages.json, pushes build nothing
  and you release with  oxypages build  +  oxypages --prebuilt.

Docs: https://oxypages.com/cli`;

function fail(msg, json) {
  if (json) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error(`${red("Error:")} ${msg}`);
  process.exit(1);
}

async function main() {
  const argv = process.argv.slice(2);
  const commands = new Set(["deploy", "build", "login", "logout", "projects", "ls", "open", "unlink", "help"]);
  const cmd = argv[0] && commands.has(argv[0]) ? argv.shift() : "deploy";

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        temporary: { type: "boolean" },
        name: { type: "string" },
        project: { type: "string" },
        "no-build": { type: "boolean" },
        prebuilt: { type: "boolean" },
        "build-command": { type: "string" },
        output: { type: "string" },
        root: { type: "string" },
        json: { type: "boolean" },
        token: { type: "string" },
        "no-install": { type: "boolean" },
        "no-open": { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (e) {
    fail(`${e.message}\nRun  oxypages --help  for the options.`);
  }
  const { values: o, positionals } = parsed;
  if (o.version) return console.log(VERSION);
  if (o.help || cmd === "help") return console.log(HELP);

  try {
    switch (cmd) {
      case "deploy": {
        const result = await deploy(
          {
            dir: positionals[0] || ".",
            temporary: !!o.temporary,
            name: o.name,
            project: o.project,
            build: !o["no-build"],
            prebuilt: !!o.prebuilt,
            install: !o["no-install"],
            buildCommand: o["build-command"],
            output: o.output,
            root: o.root,
            token: o.token,
            json: !!o.json,
          },
          o.json ? { ...ui, log: (s) => console.error(s ?? ""), step: () => {}, ok: () => {}, warn: () => {} } : ui,
        );
        if (o.json && result) console.log(JSON.stringify({ ok: true, ...result }, null, 2));
        return;
      }
      case "build": {
        const toStderr = (s) => console.error(s ?? "");
        const built = await buildProject(
          resolve(positionals[0] || "."),
          { buildCommand: o["build-command"], output: o.output, install: !o["no-install"], quiet: !!o.json, token: currentToken(o.token) },
          o.json ? toStderr : ui.log,
          o.json ? toStderr : ui.step,
        );
        if (o.json) return console.log(JSON.stringify({ ok: true, ...built }, null, 2));
        if (built.configName) ui.step(`Build settings from ${built.configName}`);
        const kind = built.ssr ? "server-rendered, " : built.rendering === "static" ? "static export, " : "";
        ui.ok(`Built. Output: ${ui.bold(built.output + "/")}${built.framework ? ui.dim(`  (${kind}${built.framework})`) : ""}`);
        ui.log(ui.dim("Deploy it without building again:  oxypages --prebuilt"));
        return;
      }
      case "login": {
        if (o.token) {
          await loginWithToken(o.token);
        } else {
          await loginWithBrowser({ log: ui.log, noOpen: !!o["no-open"] });
        }
        ui.ok("Signed in. Deploys from this computer now go to your account.");
        return;
      }
      case "logout": {
        clearToken();
        ui.ok("Signed out on this computer.");
        ui.log(dim("The key still shows under Account Settings -> API Keys until you revoke it; signing in again replaces it."));
        return;
      }
      case "projects":
      case "ls": {
        const token = currentToken(o.token);
        if (!token) fail("You're not signed in. Run  oxypages login  first.");
        const { sites } = await api("/v1/sites", { token });
        if (o.json) return console.log(JSON.stringify(sites, null, 2));
        if (!sites?.length) return ui.log("No projects yet. Run  oxypages  in a project folder to deploy one.");
        for (const s of sites) {
          const host = s.url || (s.subdomain ? `https://${s.subdomain}.myoxypages.com` : "");
          ui.log(`${bold(s.name)}  ${dim(s.kind === "app" ? "app" : "site")}  ${host}`);
        }
        return;
      }
      case "open": {
        const link = readLink(resolve(positionals[0] || "."));
        if (!link?.url && !link?.subdomain) fail("This folder isn't linked to a project yet. Deploy it first.");
        const url = link.url || `https://${link.subdomain}.myoxypages.com`;
        ui.log(url);
        openBrowser(url);
        return;
      }
      case "unlink": {
        removeLink(resolve(positionals[0] || "."));
        ui.ok("Unlinked. The next deploy creates a new project (or use --project).");
        return;
      }
    }
  } catch (e) {
    fail(e?.message || String(e), o.json);
  }
}

main();
