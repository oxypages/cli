# OxyPages CLI

Deploy websites and built apps to [OxyPages](https://oxypages.com) from your terminal. No account needed to start.

```sh
npx oxypages
```

Run it in a project folder. If the project has a build script, the CLI installs dependencies and runs the build on your computer, then uploads the output folder (`dist`, `build` or `out`). A plain folder of HTML is uploaded as it is.

## Without an account

You get a live address and a claim link. The deployment is temporary: it expires after 30 minutes unless you open the claim link and keep it in a free account. Anyone with the claim link can claim the project, so don't share it.

Limits without an account: 25 MB and 500 files.

## With an account

```sh
npx oxypages login   # opens your browser; sign in or create a free account
npx oxypages         # first deploy creates a project and links this folder to it
```

The link lives in `.oxypages/project.json` (added to `.gitignore`). Every deploy after the first updates the same project. Only new or changed files are uploaded: files the project already has are reused on the server, so a redeploy of a large site sends just what changed. How much one deployment can upload, the largest file and the total storage depend on your plan: see https://oxypages.com/help/publishing/upload-limits In CI, set `OXYPAGES_TOKEN` to an API key from Profile → API Keys instead of signing in.

Want OxyPages to build on every push instead? Connect the repository with GitHub: https://app.oxypages.com/new/import

## Commands

| Command | What it does |
| --- | --- |
| `oxypages [deploy] [folder]` | Build (if needed) and deploy. Default: this folder |
| `oxypages login` | Sign in in your browser (`--token oxy_...` to paste a key) |
| `oxypages logout` | Forget the sign-in on this computer |
| `oxypages projects` | List your projects |
| `oxypages open` | Open this folder's project |
| `oxypages unlink` | Forget which project this folder deploys to |

## Deploy options

| Option | |
| --- | --- |
| `--temporary` | Deploy without an account even when signed in |
| `--name <name>` | Name for a new project |
| `--project <id or subdomain>` | Deploy to this project instead of the linked one |
| `--no-build` | Skip the build; upload what's there |
| `--build-command <cmd>` | Run this instead of `npm run build` |
| `--output <folder>` | The build output folder, if it isn't found automatically |
| `--root <file.html>` | The page served at `/` when there's no `index.html` |
| `--json` | Print the result as JSON (for scripts and AI agents) |

Supported: anything that builds to static files - Vite (React, Vue, Svelte), Create React App, Astro, SvelteKit (static adapter), Nuxt generate, Gatsby, Angular, Eleventy, Docusaurus, VitePress and Next.js with `output: "export"`.

Never uploaded: `node_modules`, `.git` and other dot folders, `.env` files, source maps, and (for a plain folder) `package.json` and lock files.

Requires Node.js 18.17 or newer. Docs: https://oxypages.com/cli

## License

MIT
