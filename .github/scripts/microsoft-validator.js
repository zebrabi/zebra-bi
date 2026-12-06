#!/usr/bin/env node
// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
// Runs Microsoft's Power BI report validator (@microsoft/powerbi-report-authoring-cli, MIT) over two
// projects and prints what it finds as GitHub warning annotations. It is advisory: findings never
// change the exit code. The job is the second opinion on what the plugin writes, because the plugin's
// own rules and Microsoft's schema checks overlap only a little.
//
// Inputs
//   1. A project written by the plugin's own write_project tool (mcp/cli.js) from a small synthetic
//      sales table, with the proposed pages (which include a native slicer).
//   2. mcp/fixtures/sales-variance-dashboard.json, materialised into a temp folder the way
//      mcp/test-real-project.js does it.
//
// Exit codes
//   0  the validator ran on both inputs. Findings, if any, are warnings.
//   1  something that must not be silent failed: the package could not be installed or run, its output
//      was not a validator report, the allow-list is malformed, or write_project failed.
//
// The package is fetched with npx into a temp folder at run time. Nothing is added to the repository:
// no package.json and no lockfile (a checker job fails on both).
//
// Usage: VALIDATOR_PACKAGE=@microsoft/powerbi-report-authoring-cli@0.5.0 node .github/scripts/microsoft-validator.js
// The allow-list is .github/microsoft-validator-allowlist.json: one reason per code.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..", "..");
const ALLOWLIST = path.join(ROOT, ".github", "microsoft-validator-allowlist.json");
const FIXTURE = path.join(ROOT, "mcp", "fixtures", "sales-variance-dashboard.json");
const CLI = path.join(ROOT, "mcp", "cli.js");
const PACKAGE = process.env.VALIDATOR_PACKAGE || "";
// Extra flags for `validate`, for example --no-schema to stay off the network. Default: none.
const VALIDATE_FLAGS = (process.env.VALIDATOR_FLAGS || "").split(/\s+/).filter(Boolean);
const WINDOWS = process.platform === "win32";

const fail = (message) => {
  console.log(`::error title=Microsoft validator did not run::${escapeData(message)}`);
  console.error(message);
  process.exit(1);
};
function escapeData(s) {
  return String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function escapeProperty(s) {
  return escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

// An exact version only: a range would let the job change under a pull request that did not touch it.
if (!/^@[a-z0-9-]+\/[a-z0-9-]+@\d+\.\d+\.\d+$/.test(PACKAGE)) {
  fail(`VALIDATOR_PACKAGE must be a scoped package pinned to an exact version, as in `
    + `@microsoft/powerbi-report-authoring-cli@0.5.0 (got "${PACKAGE}")`);
}

function readAllowlist() {
  let list;
  try { list = JSON.parse(fs.readFileSync(ALLOWLIST, "utf8")); } catch (err) {
    fail(`cannot read ${path.relative(ROOT, ALLOWLIST)}: ${err.message}`);
  }
  const allow = list && list.allow;
  if (!allow || typeof allow !== "object" || Array.isArray(allow)) fail("the allow-list has no \"allow\" object");
  for (const [code, entry] of Object.entries(allow)) {
    if (!entry || typeof entry.reason !== "string" || entry.reason.trim().length < 20) {
      fail(`allow-list entry ${code} has no reason; every allowed code states why`);
    }
  }
  return allow;
}

// --- inputs ---------------------------------------------------------------------------------

/** Invented data: two regions, three products, Actual 2024 to Jun 2025, Budget for 2025. */
function syntheticCsv() {
  const rows = [["Date", "Region", "Product", "Scenario", "Amount"]];
  for (let y = 2024; y <= 2025; y++) {
    for (let m = 1; m <= 12; m++) {
      const d = `${y}-${String(m).padStart(2, "0")}-01`;
      ["North", "South"].forEach((region, ri) => ["Alpha", "Beta", "Gamma"].forEach((product, pi) => {
        const base = 100 * (ri + 1) + 37 * pi + m + (y === 2025 ? 3 : 0);
        if (y === 2024 || m <= 6) rows.push([d, region, product, "Actual", base]);
        if (y === 2025) rows.push([d, region, product, "Budget", base + 5]);
      }));
    }
  }
  return rows.map((r) => r.join(",")).join("\n") + "\n";
}

function writeProjectInput(work) {
  const src = path.join(work, "synthetic-source");
  const out = path.join(work, "write-project");
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, "sales.csv"), syntheticCsv());
  const argsFile = path.join(work, "write-project-args.json");
  fs.writeFileSync(argsFile, JSON.stringify({ name: "Synthetic", outPath: out, source: { path: src }, pages: "propose" }));
  const r = spawnSync(process.execPath, [CLI, "write_project", "@" + argsFile], { encoding: "utf8" });
  if (r.status !== 0) fail(`write_project failed (exit ${r.status}): ${(r.stdout || "").slice(0, 400)} ${(r.stderr || "").slice(0, 400)}`);
  return out;
}

function fixtureInput(work) {
  const spec = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
  const out = path.join(work, "fixture");
  for (const [rel, content] of Object.entries(spec.files)) {
    const full = path.resolve(out, rel);
    if (!full.startsWith(out + path.sep)) fail(`the fixture names a file outside its folder: ${rel}`);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return out;
}

// --- the validator --------------------------------------------------------------------------

function validate(projectPath, work) {
  const quote = (s) => (WINDOWS ? `"${s}"` : s);
  const args = ["--yes", PACKAGE, "validate", quote(projectPath), "--format", "json", ...VALIDATE_FLAGS];
  // cwd is a temp folder, so npx finds no package.json of ours and writes nothing into the repository.
  const r = spawnSync(WINDOWS ? "npx.cmd" : "npx", args, {
    cwd: work, encoding: "utf8", shell: WINDOWS, maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000,
    env: { ...process.env, npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" },
  });
  if (r.error) fail(`npx could not run ${PACKAGE}: ${r.error.message}`);
  if (r.signal) fail(`npx ${PACKAGE} was stopped by ${r.signal}`);
  // The validator exits 1 when it has errors to report, so the exit code alone says nothing. What
  // counts is a JSON report on stdout.
  let report;
  try { report = JSON.parse(r.stdout); } catch {
    fail(`${PACKAGE} did not print a JSON report (exit ${r.status}). stdout: ${(r.stdout || "").slice(0, 400)} `
      + `stderr: ${(r.stderr || "").slice(0, 600)}`);
  }
  const data = report && report.data;
  if (!data || typeof data.result !== "string" || !data.diagnostics || typeof data.diagnostics !== "object") {
    fail(`${PACKAGE} printed JSON that is not a validator report: ${JSON.stringify(report).slice(0, 400)}`);
  }
  return data;
}

// --- report ---------------------------------------------------------------------------------

const inputs = [];
const work = fs.mkdtempSync(path.join(os.tmpdir(), "zbi-ms-validator-"));
const allow = readAllowlist();
inputs.push({ label: "write_project output", dir: writeProjectInput(work) });
inputs.push({ label: "sales-variance-dashboard fixture", dir: fixtureInput(work) });

const seenAllowed = new Set();
const summary = [`### Microsoft validator (advisory), ${PACKAGE}`, "",
  "| Input | Code | Severity | Count | Status |", "| --- | --- | --- | --- | --- |"];
let warned = 0;

for (const input of inputs) {
  const data = validate(input.dir, work);
  const relativise = (s) => String(s).split(input.dir).join(`<${input.label}>`)
    .split(input.dir.replace(/\\/g, "/")).join(`<${input.label}>`);
  console.log(`::group::${input.label}: ${data.result}, ${data.errorCount} error(s), ${data.warningCount} warning(s)`);
  const codes = Object.entries(data.diagnostics);
  if (!codes.length) console.log("no findings");
  for (const [code, d] of codes) {
    const items = Array.isArray(d.items) ? d.items : [];
    const allowed = Object.prototype.hasOwnProperty.call(allow, code);
    if (allowed) seenAllowed.add(code);
    const shown = items.slice(0, 5).map((i) => "  " + relativise(i.message || JSON.stringify(i)));
    console.log(`${allowed ? "[allowed] " : ""}${code} (${d.severity}, ${items.length}):\n${shown.join("\n")}`
      + (items.length > shown.length ? `\n  ... and ${items.length - shown.length} more` : ""));
    summary.push(`| ${input.label} | ${code} | ${d.severity} | ${items.length} | ${allowed ? "allowed" : "warning"} |`);
    if (allowed) continue;
    warned += 1;
    const message = `${items.length} ${d.severity} finding(s) in the ${input.label}:\n${shown.join("\n")}`
      + (items.length > shown.length ? `\n  ... and ${items.length - shown.length} more` : "");
    console.log(`::warning title=${escapeProperty(`Microsoft validator ${code}`)}::${escapeData(message)}`);
  }
  console.log("::endgroup::");
}

for (const code of Object.keys(allow)) {
  if (!seenAllowed.has(code)) {
    console.log(`::notice title=Microsoft validator allow-list::${escapeData(`${code} did not appear in either input; `
      + "the entry may be stale and can be removed")}`);
  }
}
summary.push("", warned ? `${warned} code(s) reported as warnings. They do not fail this job.` : "No findings beyond the allow-list.");
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n") + "\n");
console.log(`${warned} non-allowed code(s) reported; advisory, exit 0`);

try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* temp folder, the runner discards it */ }
