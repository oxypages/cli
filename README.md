# OxyPages CLI

Deploy websites and built apps to [OxyPages](https://oxypages.com) from your terminal. No account needed to start.

```sh
npx oxypages
```

Run it in a project folder. If the project has a build script, the CLI installs dependencies and runs the build on your computer, then uploads the output folder (`dist`, `build` or `out`). A plain folder of HTML is uploaded as it is, without the files your `.gitignore` hides (`--include-ignored` uploads those too).

## Without an account

You get a live address and a claim link. The deployment is temporary: it expires after 30 minutes unless you open the claim link and keep it in a free account. Anyone with the claim link can claim the project, so don't share it.

Limits without an account: 25 MB and 500 files.

## With an account

```sh
npx oxypages login   # opens your browser; sign in or create a free account
npx oxypages         # first deploy creates a project and links this folder to it
```

The link lives in `.oxypages/project.json` (added to `.gitignore`). Every deploy after the first updates the same project. Only new or changed files are uploaded: files the project already has are reused on the server, so a redeploy of a large site sends just what changed. How much one deployment can upload, the largest file and the total storage depend on your plan: see https://oxypages.com/help/publishing/upload-limits In CI, set `OXYPAGES_TOKEN` to an API key from Account Settings → API Keys instead of signing in; a key limited to one project is enough for deploys. Install and build commands don't get to see it.

Want OxyPages to build on every push instead? Connect the repository with GitHub: https://app.oxypages.com/new/import

## Build here, deploy the build (like `vercel build` + `vercel deploy --prebuilt`)

```sh
npx oxypages build        # runs the build with oxypages.json / vercel.json / netlify.toml settings
npx oxypages --prebuilt   # uploads that output (only new or changed files) without building again
```

`oxypages build` records where the output went in `.oxypages/output.json`; `--prebuilt` deploys exactly that folder (or `--output <folder>`), and stops with a clear message if there is no build output yet. This works on projects connected to GitHub too. To keep the repository connected but stop pushes from building, put this in `oxypages.json` (or `vercel.json`):

```json
{ "git": { "deploymentEnabled": false } }
```

or per branch: `{ "git": { "deploymentEnabled": { "main": false, "feature/*": true } } }`. The file is read from the pushed commit and wins over the dashboard's Auto Deploy switch.

### Server-rendered Next.js

**Simplest (like `vercel deploy`):** run `npx oxypages` in the app folder while signed in. The CLI uploads the source (it honours `.gitignore`, also the one at the top of your repository, and always leaves out `node_modules`, `.next`, `.open-next`, `.vercel`, `.git`, `.oxypages` and `.env*` files) and OxyPages builds it on its own machines, exactly like a Git push, then prints the live address. Variables come from the project's Environment Variables. It uses build minutes like any build, and shows as "Direct Upload" in the history.

**Build on this computer instead (like `vercel build` + `vercel deploy --prebuilt`):**

For a Next.js app that is not `output: "export"`, `oxypages build` runs the same build OxyPages runs for a Git push: the same pinned OpenNext and Wrangler versions, the same settings and the same checks (server code size, startup time). The output goes to `.oxypages/output/`. The first build downloads that toolchain once into `~/.cache/oxypages` (`OXYPAGES_CACHE_DIR` to move it). It never touches your `package.json` or `node_modules`. It needs macOS or Linux (WSL on Windows) and Node.js 20, 22 or 24.

- **Variables:** the build reads the project's variable names from OxyPages, but OxyPages never sends their values to the CLI. Values come from this computer: the shell, then `.env.production.local`, `.env.local`, `.env.production`, `.env`. A missing `NEXT_PUBLIC_` value stops the build, because it would be baked into the pages. Any other missing value is a warning.
- **Deploy:** `npx oxypages --prebuilt` uploads the build (it needs `oxypages login`). OxyPages checks it like a build from its own machines, then publishes it. Nothing is built again, so no build minutes are used. It shows as "Prebuilt Upload" in the project's history, and it can be rolled back like any deployment.
- **Versions:** each CLI release carries one build toolchain. When OxyPages moves to a newer one, a build made with an older CLI is refused with a message to run `npx oxypages@latest build` again.

## Commands

| Command | What it does |
| --- | --- |
| `oxypages [deploy] [folder]` | Build (if needed) and deploy. Default: this folder |
| `oxypages build [folder]` | Build on this computer only and record the output folder |
| `oxypages login` | Sign in in your browser (`--token oxy_...` to paste a key) |
| `oxypages logout` | Forget the sign-in on this computer |
| `oxypages projects` | List your projects |
| `oxypages open` | Open this folder's project |
| `oxypages unlink` | Forget which project this folder deploys to |
| `oxypages env ls\|add\|update\|rm\|link\|unlink` | Environment variables, also shared ones (see below) |
| `oxypages functions new\|deploy\|list\|logs` | Edge Functions (see below) |
| `oxypages cron ls\|add\|update\|run\|runs\|pause\|resume\|rm` | Cron Jobs (see below) |

## Environment variables

Like `vercel env`. They apply to the project this folder deploys to; use `--project <id or subdomain>` for another project, or `--function <name>` for an Edge Function's secrets.

```sh
npx oxypages env ls                       # names, kinds and when they changed
npx oxypages env add STRIPE_SECRET_KEY    # asks for the value; nothing you type is shown
printf %s "$STRIPE_SECRET_KEY" | npx oxypages env add STRIPE_SECRET_KEY   # or pipe it in (CI)
npx oxypages env add API_URL preview --kind plain
npx oxypages env update STRIPE_SECRET_KEY # replace the value
npx oxypages env rm STRIPE_SECRET_KEY --yes
```

- Environments are `production` (default) and `preview`.
- `--kind secret|plain|build`: secret by default; names with a public prefix such as `NEXT_PUBLIC_` default to build.
- Values are write-only: nothing can read them back, so there is no `env pull`. A value is never a command-line argument (your shell history would keep it).
- Live server code sees a change within about a minute; build variables apply from the next deploy.
- Needs a key with the Environment Variables permissions (the one `oxypages login` makes has them). Every change shows in your account's Audit Log with the key's name.

### Shared variables

Set a value once on your account and use it in many projects and Edge Functions (like Vercel's shared environment variables). A project's own variable with the same name wins.

```sh
npx oxypages env ls --shared                          # names, kinds and where each is used
npx oxypages env add STRIPE_SECRET_KEY --shared --link all          # every project, including new ones
npx oxypages env add RESEND_API_KEY --shared --link shop,newsletter # or pick projects / Edge Functions
npx oxypages env update STRIPE_SECRET_KEY --shared    # replace the value everywhere
npx oxypages env link RESEND_API_KEY                  # use it in this folder's project (or --project / --function)
npx oxypages env unlink RESEND_API_KEY --yes
npx oxypages env rm RESEND_API_KEY --shared --yes     # delete it from every project that uses it
```

- A shared variable applies to `production` and `preview` unless you name one.
- Values follow the same rules as above: write-only, never an argument, live server code sees a change within about a minute.
- Needs a key that works across the whole account (the one `oxypages login` makes does). Keys limited to some projects are refused.

## Edge Functions

Standalone functions at their own address (`https://function-xxxxxxxx.myoxypages.com`) that any site, app or server can call, like Supabase Edge Functions. Each one is a single JavaScript file of up to 1 MB with no imports.

```sh
npx oxypages functions new hello        # writes functions/hello/index.js
npx oxypages functions deploy hello     # creates it on the first deploy, then a new version each time
npx oxypages functions deploy           # every folder in functions/
npx oxypages functions list
npx oxypages functions logs hello --level error
```

`--file <path>` deploys another file under a function's name. Set its secrets with `oxypages env add NAME --function <name>`; connected databases and buckets, keys and allowed websites are set on the function's page at https://app.oxypages.com/functions. Needs an account (`oxypages login` or `OXYPAGES_TOKEN`).

## Cron Jobs

Call an https URL on a schedule, like cron-job.org: one of your `api/` routes, an Edge Function or any other service. Jobs belong to your account, not to a project, and are the same jobs as on the dashboard's Functions > Cron Jobs tab.

```sh
npx oxypages cron add https://my-shop.myoxypages.com/api/daily-report \
  --title "Daily report" --schedule "0 9 * * *" --tz Asia/Singapore \
  --header Authorization                  # asks for the value hidden: type "Bearer <your secret>"
npx oxypages cron ls                      # schedule, next run, last result, your plan's limits
npx oxypages cron run "Daily report"      # run it now and print the answer
npx oxypages cron runs "Daily report"     # the last runs
npx oxypages cron update "Daily report" --schedule @hourly
npx oxypages cron pause "Daily report"    # resume turns it back on
npx oxypages cron rm "Daily report" --yes
```

- A job is named by its title or its id.
- `--schedule`: five cron fields (`"*/15 * * * *"`, `"0 9 * * 1-5"`) or `@hourly`, `@daily`, `@weekly`, `@monthly`. `--tz` sets the time zone (default: this computer's). Your Functions plan sets how many jobs you can have and how often they may run; `cron ls` shows both.
- `--method GET|POST|PUT|PATCH|DELETE|HEAD` (default GET), `--body '{"task":"digest"}'` or `--body-file <path>` with `--body-type json|form|text`, `--timeout <seconds>`, `--notify none|all|switch-off,failure,recovery`.
- **Protect your endpoint** with your own secret header and check it in your code. `--header Authorization` asks for the value at a hidden prompt; in CI pipe one value in: `printf %s "Bearer $CRON_SECRET" | npx oxypages cron add ... --header Authorization`. Header values are never shown again. `--header "X-Task: digest"` works for headers that aren't secret; names that look secret (Authorization, keys, tokens, cookies) must use the prompt. `--remove-header <Name>` drops one; an update keeps the saved values of headers you don't name.
- Success is any 2xx or 3xx answer (redirects aren't followed). 3 failures in a row switch a job off; fix it, `cron run` it, then `cron resume`.
- Each run counts as one Functions request on your account. Needs an account (`oxypages login` or `OXYPAGES_TOKEN`).

## Deploy options

| Option | |
| --- | --- |
| `--temporary` | Deploy without an account even when signed in |
| `--name <name>` | Name for a new project |
| `--project <id or subdomain>` | Deploy to this project instead of the linked one |
| `--no-build` | Skip the build; upload what's there |
| `--prebuilt` | Upload the last `oxypages build` output (or `--output`); never build |
| `--build-command <cmd>` | Run this instead of `npm run build` |
| `--output <folder>` | The build output folder, if it isn't found automatically |
| `--root <file.html>` | The page served at `/` when there's no `index.html` |
| `--include-ignored` | Also upload the files `.gitignore` hides, when the folder itself is uploaded |
| `--json` | Print the result as JSON (for scripts and AI agents) |

Supported: anything that builds to static files - Vite (React, Vue, Svelte), Create React App, Astro, SvelteKit (static adapter), Nuxt generate, Gatsby, Angular, Eleventy, Docusaurus, VitePress and Next.js with `output: "export"`.

Never uploaded: `node_modules`, `.git` and other dot folders, `.env` files, source maps, and (for a plain folder) `package.json`, lock files and files your `.gitignore` hides. A build output folder always uploads in full, also when `.gitignore` hides it. A plain folder with a JSON file that holds a private key is refused, because every uploaded file is public.

Requires Node.js 18.17 or newer. Docs: https://oxypages.com/cli

## License

MIT
