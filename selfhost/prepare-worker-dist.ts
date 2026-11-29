// Prepare the built account service for the Docker account service (see
// selfhost/Dockerfile.auth-api). Run from the repository root after
// `cd apps/auth-api && bun run build`:
//
//   bun selfhost/prepare-worker-dist.ts [apps/auth-api]
//
// It does two things the Cloudflare deploy path does for us:
// 1. Appends a scheduled-events shim to the built worker. `wrangler dev
//    --test-scheduled` injects its middleware while bundling, and a pre-built
//    worker skips that step, so the shim serves GET /__scheduled?cron=... itself.
// 2. Writes dist/server/.dev.vars with the worker secrets from
//    selfhost/.env.server-secrets. Locally the dev server reads them from this
//    file instead of the Cloudflare secret store.

import { existsSync, readFileSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const selfhostRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(selfhostRoot, "..");
const apiRootArg = process.argv[2]?.trim();
const apiRoot = apiRootArg ? join(repoRoot, apiRootArg) : join(repoRoot, "apps", "auth-api");
const distServer = join(apiRoot, "dist", "server");

function fail(message: string): never {
  console.error(`prepare-worker-dist: ${message}`);
  process.exit(1);
}

if (!existsSync(join(distServer, "wrangler.json"))) {
  fail(`no built worker at ${distServer}/wrangler.json. Run the build first (selfhost/README.md).`);
}

// 1. The scheduled shim. The entry exports a handler object as default, so its
// fetch property can be wrapped in place and the isolate keeps seeing it.
const shimMarker = "/* selfhost scheduled shim */";
const entry = join(distServer, "index.js");
const code = readFileSync(entry, "utf8");
if (code.includes(shimMarker)) {
  console.log("prepare-worker-dist: scheduled shim already present.");
} else {
  const shim = `
${shimMarker}
// The entry exports its handler object as the default binding, so wrapping the
// fetch property in place is visible to the isolate.
(() => {
  const handler = worker_entry_default;
  if (!handler || typeof handler.fetch !== "function" || typeof handler.scheduled !== "function") return;
  const innerFetch = handler.fetch;
  handler.fetch = async (request, env, ctx) => {
    const url = new URL(request.url);
    if (url.pathname === "/__scheduled") {
      const cron = url.searchParams.get("cron") ?? "";
      const controller = { cron, scheduledTime: Date.now(), noRetry() {} };
      await handler.scheduled(controller, env, ctx);
      return new Response("Ran scheduled event");
    }
    return innerFetch.call(handler, request, env, ctx);
  };
})();
`;
  await appendFile(entry, shim);
  console.log("prepare-worker-dist: appended the scheduled shim to index.js.");
}

// 2. The dev secrets.
// Optional arguments: the auth settings file (argv[3], for EMAIL_SMTP_PASSWORD)
// and the secrets file (argv[4]) of the customer to build for.
const secretsPath = process.argv[4]?.trim()
  ? join(selfhostRoot, process.argv[4].trim())
  : join(selfhostRoot, ".env.server-secrets");
if (!existsSync(secretsPath)) fail(`${secretsPath} is missing. Run the secrets step first.`);
const wanted = [
  "SKILLS_ADMIN_TOKEN",
  "SITE_REPORT_HASH_SECRET",
  "REMOTE_TICKET_PRIVATE_JWK",
  "REMOTE_TICKET_PUBLIC_JWKS",
  "REMOTE_AUTH_WEBHOOK_SECRET",
  "EMAIL_DELIVERY_WEBHOOK_SECRET",
  // The operator route for server claims (login --claim) checks this token.
  // It has to be in the config's secrets list as well, or the built worker
  // never sees it (see write-wrangler-config.ts).
  "SERVER_CLAIMS_ADMIN_TOKEN",
];
const lines: string[] = [];
for (const line of readFileSync(secretsPath, "utf8").split("\n")) {
  const at = line.indexOf("=");
  if (at <= 0) continue;
  const key = line.slice(0, at).trim();
  if (!wanted.includes(key)) continue;
  const value = line
    .slice(at + 1)
    .trim()
    .replace(/^["']|["']$/gu, "");
  if (value) lines.push(`${key}=${value}`);
}
// In SMTP mode the Worker also needs the SMTP password, which deploy.sh keeps
// in the auth settings (selfhost/.env.auth-api), not in the secrets file.
const authEnvPath = process.argv[3]?.trim()
  ? join(selfhostRoot, process.argv[3].trim())
  : join(selfhostRoot, ".env.auth-api");
if (existsSync(authEnvPath)) {
  for (const line of readFileSync(authEnvPath, "utf8").split("\n")) {
    if (!line.startsWith("EMAIL_SMTP_PASSWORD=")) continue;
    const value = line.slice(line.indexOf("=") + 1).trim();
    if (value) lines.push(`EMAIL_SMTP_PASSWORD=${value}`);
  }
}
const missing = wanted.filter((key) => !lines.some((line) => line.startsWith(`${key}=`)));
if (missing.length) fail(`missing secrets in ${secretsPath}: ${missing.join(", ")}`);
await writeFile(join(distServer, ".dev.vars"), `${lines.join("\n")}\n`, { mode: 0o600 });
console.log(`prepare-worker-dist: wrote ${distServer}/.dev.vars (${lines.length} secrets).`);
