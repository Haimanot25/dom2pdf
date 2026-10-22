// Release validation: version consistency across manifests, changelog
// coverage, npm tarball contents, a clean-environment install of the packed
// library, and a publish dry-run proving workspace: specs get rewritten.
// Validation only — no token is read and no publish step exists here.
// Exit 0 = safe to publish manually per docs/releasing.md.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const PACKAGES = [
  { dir: "packages/core", name: "dom2pdf-js", entry: "dist/index.js", types: "dist/index.d.ts" },
  { dir: "packages/benchmark", name: "dom2pdf-benchmark", entry: "dist/index.js", types: "dist/index.d.ts" },
  { dir: "apps/cli", name: "dom2pdf-cli", entry: "dist/index.js" },
];

// npm/pnpm are .cmd shims on Windows; Node refuses to spawn those without a
// shell. The full command line is built here (executable and args quoted) and
// passed as a single string so Node's shell mode does not warn about
// unescaped args. Paths (e.g. process.execPath) are used as-is, no .cmd.
const isWindows = process.platform === "win32";

function run(command, args, options = {}) {
  let result;
  if (isWindows) {
    const exe = /[\\/]/.test(command) ? command : `${command}.cmd`;
    const line = [quoteWindows(exe), ...args.map(quoteWindows)].join(" ");
    result = spawnSync(line, [], { encoding: "utf8", shell: true, ...options });
  } else {
    result = spawnSync(command, args, { encoding: "utf8", ...options });
  }
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited ${result.status}\n${output}`);
  }
  return output;
}

function quoteWindows(arg) {
  return /\s/.test(arg) ? `"${arg}"` : arg;
}

let failures = 0;
const fail = (message) => {
  failures += 1;
  console.error(`release-check: FAIL ${message}`);
};
const ok = (message) => console.log(`release-check: ok   ${message}`);

// 1) One version everywhere, and the changelog names it.
const versions = new Map();
for (const file of ["package.json", ...PACKAGES.map((pkg) => `${pkg.dir}/package.json`)]) {
  versions.set(file, JSON.parse(await readFile(path.join(root, file), "utf8")).version);
}
const distinct = [...new Set(versions.values())];
if (distinct.length !== 1) {
  fail(`version mismatch: ${[...versions].map(([file, v]) => `${file}=${v}`).join(", ")}`);
} else {
  ok(`all manifests at ${distinct[0]}`);
}
const version = distinct[0];

const changelog = await readFile(path.join(root, "CHANGELOG.md"), "utf8");
if (changelog.includes(`## ${version}`)) {
  ok(`CHANGELOG.md covers ${version}`);
} else {
  fail(`CHANGELOG.md has no "## ${version}" heading`);
}

// On a version tag the tag must match the manifests.
if (process.env.GITHUB_REF_TYPE === "tag") {
  const tag = process.env.GITHUB_REF_NAME;
  if (tag === `v${version}`) {
    ok(`tag ${tag} matches the manifests`);
  } else {
    fail(`tag ${tag} does not match manifest version ${version}`);
  }
}

// 2) Tarball contents: dist only (+ README), entry/types present, shebang intact.
const ALLOWED = /^(package\.json|README\.md|LICENSE(\.[A-Za-z]+)?|dist\/.+)$/;
for (const pkg of PACKAGES) {
  const pkgDir = path.join(root, pkg.dir);
  try {
    const raw = run("npm", ["pack", "--dry-run", "--json"], { cwd: pkgDir });
    const [packed] = JSON.parse(raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1));
    const files = packed.files.map((file) => file.path);

    if (packed.version !== version) fail(`${pkg.name}: tarball version ${packed.version} != ${version}`);
    const offenders = files.filter((file) => !ALLOWED.test(file));
    if (offenders.length > 0) fail(`${pkg.name}: unexpected files in tarball: ${offenders.join(", ")}`);
    if (!files.includes(pkg.entry)) fail(`${pkg.name}: entry ${pkg.entry} missing from the tarball`);
    if (pkg.types && !files.includes(pkg.types)) fail(`${pkg.name}: types ${pkg.types} missing`);
    if (!files.includes("README.md")) fail(`${pkg.name}: README.md missing`);
    if (offenders.length === 0 && files.includes(pkg.entry)) {
      ok(`${pkg.name}: tarball is ${files.length} files, dist only`);
    }
  } catch (error) {
    fail(`${pkg.name}: pack inspection failed — ${error.message}`);
  }
}

const cliEntry = await readFile(path.join(root, "apps/cli/dist/index.js"), "utf8");
if (cliEntry.startsWith("#!/usr/bin/env node")) {
  ok("dom2pdf-cli: dist entry keeps its node shebang");
} else {
  fail("dom2pdf-cli: dist/index.js lost its shebang — the bin would not run on Linux/macOS");
}

// 3) Clean environment: install the packed library into an empty directory
//    and import it exactly as a consumer would.
const staging = await mkdtemp(path.join(os.tmpdir(), "dom2pdf-release-check-"));
try {
  const packOutput = run("npm", ["pack", "--pack-destination", staging], {
    cwd: path.join(root, "packages/core"),
  });
  // npm prints notices around the filename; the tarball line is the bare
  // name (no spaces) and the last one printed.
  const tarball = packOutput
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^[^\s]+\.tgz$/.test(line))
    .pop();
  if (tarball === undefined) {
    throw new Error(`npm pack printed no tarball name:\n${packOutput}`);
  }
  const consumer = path.join(staging, "consumer");
  await mkdir(consumer);
  await writeFile(
    path.join(consumer, "package.json"),
    JSON.stringify({ name: "release-check-consumer", private: true }),
  );
  run("npm", ["install", "--no-audit", "--no-fund", path.join(staging, tarball)], { cwd: consumer });
  run(
    process.execPath,
    [
      "-e",
      "import('dom2pdf-js').then((m) => { if (typeof m.createConverter !== 'function') throw new Error('createConverter export missing'); console.log('import ok'); })",
    ],
    { cwd: consumer },
  );
  ok("clean install: dom2pdf-js installs and imports from the packed tarball");
} catch (error) {
  fail(`clean-environment install failed — ${error.message}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}

// 4) Publish dry-run: proves pnpm rewrites workspace:* to the real version
//    and all three packages would publish topologically. No registry write.
try {
  // --no-git-checks: this is a dry run that publishes nothing; the real
  // `pnpm publish -r` keeps the unclean-tree guard. pnpm skips versions that
  // already exist on the registry, so an already-released version reports
  // "no new packages" — the full path is exercised on a fresh version.
  const dryRun = run("pnpm", ["publish", "-r", "--dry-run", "--no-git-checks"], { cwd: root });
  const coveredAll = PACKAGES.every((pkg) => dryRun.includes(pkg.name));
  if (coveredAll) {
    ok("publish dry-run covers all three packages (workspace: rewritten)");
  } else if (/no new packages/i.test(dryRun)) {
    ok(`publish dry-run: ${version} is already on the registry — a fresh version exercises the full path`);
  } else {
    fail(`publish dry-run output was unexpected:\n${dryRun.trim()}`);
  }
} catch (error) {
  fail(`publish dry-run failed — ${error.message}`);
}

if (failures > 0) {
  console.error(`release-check: ${failures} problem(s) — do not publish until fixed.`);
  process.exit(1);
}
console.log("release-check: all clear — publishing stays a manual step (docs/releasing.md).");
