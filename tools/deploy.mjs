#!/usr/bin/env node
// Deploys readings-mcp to its LXC (readings-mcp.localdomain), on papers-mcp's pattern: SSH as the
// shared `authoring` login, one `sudo -S` call per step with the password piped on stdin, a release
// directory per deploy, a health check, and rollback to the previous release on failure.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOST = process.env.READINGS_DEPLOY_HOST ?? "authoring@readings-mcp.localdomain";
const ASKPASS = path.join(root, "tools", "askpass.mjs");
const ENV_NAMES = [
  "READINGS_ZOTERO_API",
  "READINGS_ZOTERO_LIBRARY",
  "READINGS_ZOTERO_API_KEY",
  "READINGS_HOLDINGS_URL",
  "READINGS_QUOTE_MCP_URL",
  "READINGS_ZOTERO_MCP_URL",
  "READINGS_UPLOAD_DIR",
  "READINGS_STAGING_COLLECTION",
  "READINGS_PAPERLESS_URL",
  "READINGS_PAPERLESS_TOKEN",
  "READINGS_PAPERLESS_TAG",
  "READINGS_PAPERLESS_DOC_TYPE",
  "READINGS_PANDOC_PATH",
  "READINGS_OCR_PATH",
  "READINGS_OCR_LANG",
  "READINGS_GEMINI_API_KEY",
  "GEMINI_API_KEY",
  "READINGS_GEMINI_MODEL",
  "READINGS_GEMINI_BASE_URL",
  "READINGS_REFRESH_SECONDS",
  "READINGS_PUBLIC",
  "READINGS_PUBLIC_TITLE",
  "READINGS_PUBLIC_URL",
  "READINGS_PUBLIC_HOLDINGS",
  "READINGS_SITE_LINKS",
  "READINGS_PUBLIC_DB",
  "READINGS_PUBLIC_PORT",
  "READINGS_EXCLUDE_TAGS",
  "READINGS_ARCHIVE_URL",
  "ACCESS_TEAM_DOMAIN",
];

const USAGE = `Usage: npm run deploy -- [--provision | --env] [--skip-tests]

  (no flag)        build, test, install this checkout as a new release, restart, health-check, roll back
                   on failure, and record the branch and commit in /var/lib/readings-mcp/deployed.json
  --provision      one-time setup of the LXC (Node 22, build tools, Pandoc >= 3.1, readings user, directories)
  --env            copy the server's settings from .env into /etc/readings-mcp/env (mode 0640) and restart:
                   ${ENV_NAMES.join(", ")}.
                   Only those set in .env are replaced; the server's others are left as they are
  --skip-tests     deploy without running the test suite first

Needs AUTHORING_DEPLOY_PASSWORD in .env.`;

const password = process.env.AUTHORING_DEPLOY_PASSWORD;
const sshOptions = ["-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10"];
const sshEnv = () => ({ ...process.env, SSH_ASKPASS: ASKPASS, SSH_ASKPASS_REQUIRE: "force", DISPLAY: process.env.DISPLAY || "readings-deploy" });
const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

function runAsRoot(script) {
  const encoded = Buffer.from(script).toString("base64");
  const command = `sudo -S -p '' bash -c "$(printf %s '${encoded}' | base64 -d)"`;
  return new Promise((resolve, reject) => {
    const ssh = spawn("ssh", [...sshOptions, HOST, command], { env: sshEnv(), stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    ssh.stdout.on("data", (chunk) => {
      out += chunk;
      process.stdout.write(chunk);
    });
    ssh.stdin.end(`${password}\n`);
    ssh.on("error", reject);
    ssh.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`${HOST}: remote script exited with ${code}`))));
  });
}

const HEALTH = `
for i in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:$READINGS_PORT/health"; then echo; exit_ok=1; break; fi
  sleep 1
done
[ -n "\${exit_ok:-}" ] || { journalctl -u readings-mcp.service -n 20 --no-pager || true; echo "readings-mcp didn't answer /health within 30 seconds." >&2; false; }`;

async function provision() {
  await runAsRoot(fs.readFileSync(path.join(root, "deploy", "provision.sh"), "utf8"));
  console.log("\nProvisioned. Next: npm run deploy -- --env (if needed), then npm run deploy");
}

async function pushEnv() {
  const names = ENV_NAMES.filter((n) => process.env[n]?.trim());
  if (!names.length) throw new Error(`None of ${ENV_NAMES.join(", ")} is set in .env.`);
  console.log(`Setting ${names.join(", ")} on the server; leaving ${ENV_NAMES.filter((n) => !names.includes(n)).join(", ") || "nothing else"} as it is.`);
  const unsafe = names.find((n) => /['\\\n\r]/.test(process.env[n].trim()));
  if (unsafe) throw new Error(`${unsafe} contains a quote, backslash, or line break, which /etc/readings-mcp/env can't hold safely.`);
  const encoded = Buffer.from(`${names.map((n) => `${n}='${process.env[n].trim()}'`).join("\n")}\n`).toString("base64");
  await runAsRoot(`
set -euo pipefail
f=/etc/readings-mcp/env
grep -v ${names.map((n) => `-e '^${n}='`).join(" ")} "$f" > "$f.new" || true
printf %s ${shellQuote(encoded)} | base64 -d >> "$f.new"
chown root:readings "$f.new" && chmod 0640 "$f.new" && mv "$f.new" "$f"
cut -d= -f1 "$f" | tr '\\n' ' '; echo
systemctl is-active --quiet readings-mcp.service || exit 0
systemctl restart readings-mcp.service
set -a; . "$f"; set +a
${HEALTH}`);
}

function git(args) {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

async function deploy({ skipTests }) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const local = Object.entries(lock.packages ?? {}).find(([name, p]) => name.startsWith("node_modules/") && p.link);
  if (local) throw new Error(`${local[0].slice("node_modules/".length)} is installed from a local folder, which the server can't reach: install its release tarball first.`);
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  if (!skipTests) execFileSync("npm", ["test"], { cwd: root, stdio: "inherit" });

  const id = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const tarball = path.join(os.tmpdir(), `readings-mcp-${id}.tgz`);
  execFileSync("tar", ["czf", tarball, "-C", root, "dist", "deploy", "package.json", "package-lock.json"]);
  execFileSync("scp", [...sshOptions, tarball, `${HOST}:/tmp/`], { env: sshEnv(), stdio: "inherit" });
  fs.rmSync(tarball);

  await runAsRoot(`
set -euo pipefail
release=/opt/readings-mcp/releases/${id}
mkdir -p "$release"
tar xzf /tmp/readings-mcp-${id}.tgz -C "$release"
rm -f /tmp/readings-mcp-${id}.tgz
cd "$release"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
set -a; . /etc/readings-mcp/env; set +a
previous=$(readlink /opt/readings-mcp/current || true)
echo "previous=$previous"
install_units() {
  install -m 0644 "$1/deploy/readings-mcp.service" "$1/deploy/readings-backup.service" "$1/deploy/readings-backup.timer" /etc/systemd/system/ \\
    && install -m 0755 "$1/deploy/readings-mcp" /usr/local/bin/readings-mcp \\
    && systemctl daemon-reload
}
rollback() {
  status=$?
  [ "$status" -eq 0 ] && return
  journalctl -u readings-mcp.service -n 20 --no-pager || true
  if [ -n "$previous" ]; then
    ln -sfn "$previous" /opt/readings-mcp/current
    install_units "$previous" && systemctl restart readings-mcp.service && echo "rolled_back=$previous" || echo "rollback_incomplete=$previous"
  fi
  exit "$status"
}
trap rollback EXIT
ln -sfn "$release" /opt/readings-mcp/current.new && mv -T /opt/readings-mcp/current.new /opt/readings-mcp/current
install_units "$release"
systemctl enable --quiet readings-mcp.service readings-backup.timer
systemctl start readings-backup.timer
systemctl restart readings-mcp.service
${HEALTH}
echo "installed=${id}"
trap - EXIT
ls -1dt /opt/readings-mcp/releases/* | tail -n +4 | xargs -r rm -rf
`);
  const record = {
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]) ?? "untracked",
    commit: git(["rev-parse", "HEAD"]) ?? "uncommitted",
    local: true,
    dirty: (git(["status", "--porcelain"]) ?? "") !== "",
    at: new Date().toISOString(),
  };
  const encoded = Buffer.from(JSON.stringify(record)).toString("base64");
  const file = "/var/lib/readings-mcp/deployed.json";
  await runAsRoot(`printf %s ${shellQuote(encoded)} | base64 -d > ${file}.new && chmod 0644 ${file}.new && mv ${file}.new ${file} && echo`);
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return console.log(USAGE);
  const known = new Set(["--provision", "--env", "--skip-tests"]);
  const unknown = argv.find((a) => !known.has(a));
  if (unknown) throw new Error(`Unknown argument ${unknown}.\n\n${USAGE}`);
  if (!password) throw new Error(`AUTHORING_DEPLOY_PASSWORD is not set.\n\n${USAGE}`);
  if (argv.includes("--provision")) return provision();
  if (argv.includes("--env")) return pushEnv();
  return deploy({ skipTests: argv.includes("--skip-tests") });
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
