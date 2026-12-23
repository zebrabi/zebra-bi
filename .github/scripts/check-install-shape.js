#!/usr/bin/env node
"use strict";

// The marketplace and the plugin manifests have to keep installing on GitHub Copilot CLI as well
// as on Claude Code. The two hosts read one marketplace file differently, and the repository has
// already shipped the difference once. This gate refuses the shapes that are known to break an
// install, and nothing it cannot support with a source.
//
// WHAT IS ENCODED, AND WHERE EACH RULE COMES FROM
//
//   1. No `pluginRoot` anywhere in .claude-plugin/marketplace.json (metadata or top level).
//      Recorded failure: the 1.2.0 CHANGELOG ("the marketplace file carried a `pluginRoot` that
//      Copilot applied twice"), and the 6 Sep 2026 install report that, with a plugin-root
//      setting, Copilot CLI installed and Claude Code silently installed nothing, no message and
//      no cache. The Copilot CLI docs list `pluginRoot` under `metadata` without describing it, so
//      the docs neither support nor forbid it; the recorded failure is the whole basis.
//
//   2. Every plugin entry's `source` is the string "./" (the plugin is the repository root).
//      Sources: GitHub Docs, "GitHub Copilot CLI plugin reference"
//        https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
//      says `source` is a path relative to the root of the repository and that a leading "./" is
//      optional ("./plugins/x" and "plugins/x" resolve alike). Claude Code's marketplace
//      reference, https://code.claude.com/docs/en/plugin-marketplaces , says a relative source
//      must start with "./" (or be "."), resolved from the marketplace root. "./" is the one
//      spelling both read, and it is the value INSTALL.md records as installed on Copilot CLI
//      1.0.108 and 1.0.114 (Windows, 2026-11-22). The docs do not say a root plugin MUST be
//      written "./", so this pins the verified value rather than quoting a rule; changing it
//      means installing on both hosts first and then changing this line.
//
//   3. The marketplace file is where Copilot CLI looks and nothing earlier shadows it. The docs
//      give the search order: marketplace.json, .plugin/marketplace.json,
//      .github/plugin/marketplace.json, .claude-plugin/marketplace.json (first found wins). A
//      file at an earlier path would make Copilot CLI ignore the one Claude Code reads.
//
//   4. Required fields (docs): marketplace `name`, `owner`, `plugins`; plugin entry `name` and
//      `source`. Names are kebab-case, at most 64 characters (dots are also accepted for Agent
//      Plugins 1.0).
//
//   5. The plugin the entry points at is the repository root, and its manifests agree with the
//      entry: plugin.json at the root carries an Agent Plugins `$schema` (docs: "Agent Plugins
//      requires the manifest at the plugin root"; a manifest without a recognised schema value
//      is read as the legacy format) and the same `name` as the entry; so does
//      .claude-plugin/plugin.json, which Claude Code reads. The JSON Schema itself is validated
//      by validate.yml, not here.
//
//   6. INSTALL.md agrees with the manifests. The docs reference a plugin as PLUGIN@MARKETPLACE and
//      take the marketplace name from its `name` field, not from the repository name. INSTALL.md
//      (verified on Copilot CLI 1.0.108 and 1.0.114) also names the install folder
//      installed-plugins/<marketplace>/<plugin>. A rename of either name that skips INSTALL.md
//      leaves commands that install nothing.
//
// Fails closed: a missing or unreadable marketplace file, or an INSTALL.md with no
// `copilot plugin install` line, is a failure, not a pass.
//
// Run with --self-test to plant each fault in a throwaway tree and assert it is refused.
// ZBI_INSTALL_ROOT points the gate at another tree (the self-test uses it).

const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = process.env.ZBI_INSTALL_ROOT
  ? path.resolve(process.env.ZBI_INSTALL_ROOT)
  : path.resolve(__dirname, "..", "..");

const AGENT_PLUGINS_SCHEMA = /^https:\/\/agent-plugins\.org\/schemas\/1\.[01]\.0\/plugin\.schema\.json$/;
const NAME = /^[a-z0-9]+(?:[-.][a-z0-9]+)*$/;
// Locations Copilot CLI checks before .claude-plugin/marketplace.json, in its search order.
const SHADOWING = ["marketplace.json", ".plugin/marketplace.json", ".github/plugin/marketplace.json"];

function readJson(rel, problems) {
  const file = path.join(ROOT, rel);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    problems.push(`${rel}: cannot be read (${e.code || e.message})`);
    return null;
  }
  try {
    return JSON.parse(text.replace(/^﻿/, ""));
  } catch (e) {
    problems.push(`${rel}: is not valid JSON (${e.message})`);
    return null;
  }
}

function findKey(value, key, trail, out) {
  if (Array.isArray(value)) {
    value.forEach((v, i) => findKey(v, key, `${trail}[${i}]`, out));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      const here = trail ? `${trail}.${k}` : k;
      if (k === key) out.push(here);
      findKey(v, key, here, out);
    }
  }
  return out;
}

function validName(n) {
  return typeof n === "string" && n.length <= 64 && NAME.test(n);
}

function check() {
  const problems = [];
  const MARKET = ".claude-plugin/marketplace.json";

  for (const rel of SHADOWING) {
    if (fs.existsSync(path.join(ROOT, rel))) {
      problems.push(`${rel}: Copilot CLI reads this before ${MARKET}, so it would ignore the file Claude Code reads. Remove it or move the marketplace there.`);
    }
  }

  const market = readJson(MARKET, problems);
  let marketName = null;
  const pluginNames = [];
  if (market && typeof market === "object") {
    if (!validName(market.name)) {
      problems.push(`${MARKET}: "name" must be a kebab-case name of at most 64 characters (got ${JSON.stringify(market.name)})`);
    } else {
      marketName = market.name;
    }
    if (!market.owner || typeof market.owner !== "object" || !market.owner.name) {
      problems.push(`${MARKET}: "owner" with a "name" is required by Copilot CLI`);
    }
    for (const where of findKey(market, "pluginRoot", "", [])) {
      problems.push(`${MARKET}: "${where}" is set. Copilot CLI applied it twice and Claude Code silently installed nothing (CHANGELOG 1.2.0). Remove it and give each entry its own source.`);
    }
    if (!Array.isArray(market.plugins) || market.plugins.length === 0) {
      problems.push(`${MARKET}: "plugins" must be a non-empty list`);
    } else {
      market.plugins.forEach((p, i) => {
        const at = `${MARKET}: plugins[${i}]`;
        if (!p || typeof p !== "object") { problems.push(`${at} is not an object`); return; }
        if (!validName(p.name)) {
          problems.push(`${at}: "name" must be a kebab-case name of at most 64 characters (got ${JSON.stringify(p.name)})`);
        } else {
          pluginNames.push(p.name);
        }
        if (p.source !== "./") {
          problems.push(`${at}: "source" must be the string "./" (the plugin is the repository root), got ${JSON.stringify(p.source)}. "./" is the spelling both Copilot CLI and Claude Code read and the one verified on both.`);
        }
      });
    }
  }

  // The plugin the entry points at: the repository root.
  const rootManifest = readJson("plugin.json", problems);
  if (rootManifest && typeof rootManifest === "object") {
    if (!AGENT_PLUGINS_SCHEMA.test(String(rootManifest.$schema || ""))) {
      problems.push(`plugin.json: "$schema" must be an Agent Plugins 1.0.0 or 1.1.0 schema URL; without one Copilot CLI reads the file as the legacy format`);
    }
    if (pluginNames.length && !pluginNames.includes(rootManifest.name)) {
      problems.push(`plugin.json: name ${JSON.stringify(rootManifest.name)} is not the marketplace entry's name (${pluginNames.map((n) => JSON.stringify(n)).join(", ")})`);
    }
  }
  const claudeManifest = readJson(".claude-plugin/plugin.json", problems);
  if (claudeManifest && typeof claudeManifest === "object" && pluginNames.length
      && !pluginNames.includes(claudeManifest.name)) {
    problems.push(`.claude-plugin/plugin.json: name ${JSON.stringify(claudeManifest.name)} is not the marketplace entry's name (${pluginNames.map((n) => JSON.stringify(n)).join(", ")})`);
  }

  // INSTALL.md agrees with the manifests.
  let install = null;
  try {
    install = fs.readFileSync(path.join(ROOT, "INSTALL.md"), "utf8");
  } catch (e) {
    problems.push(`INSTALL.md: cannot be read (${e.code || e.message})`);
  }
  if (install !== null && marketName && pluginNames.length) {
    const commands = [...install.matchAll(/copilot plugin install\s+([^\s@`]+)@([^\s`]+)/g)];
    if (!commands.length) {
      problems.push("INSTALL.md: no `copilot plugin install <plugin>@<marketplace>` line found; the Copilot CLI section is the contract this gate checks");
    }
    for (const m of commands) {
      if (!pluginNames.includes(m[1]) || m[2] !== marketName) {
        problems.push(`INSTALL.md: \`copilot plugin install ${m[1]}@${m[2]}\` does not match the manifests (${pluginNames[0]}@${marketName})`);
      }
    }
    for (const m of install.matchAll(/installed-plugins[\\/]+([^\\/\s"'`]+)[\\/]+([^\\/\s"'`]+)/g)) {
      if (m[1] !== marketName || !pluginNames.includes(m[2])) {
        problems.push(`INSTALL.md: install folder installed-plugins/${m[1]}/${m[2]} does not match the manifests (installed-plugins/${marketName}/${pluginNames[0]})`);
      }
    }
  }

  return problems;
}

// --- self-test ---------------------------------------------------------------------------
// Plants each fault in a throwaway tree built from a clean one and asserts the gate refuses it,
// then asserts the clean tree and a harmless variation pass. A gate only ever seen to pass cannot
// be told from one that reads nothing.
function cleanTree() {
  return {
    ".claude-plugin/marketplace.json": JSON.stringify({
      name: "acme",
      owner: { name: "Acme" },
      plugins: [{ name: "widget", source: "./", description: "d" }],
    }, null, 2),
    ".claude-plugin/plugin.json": JSON.stringify({ name: "widget", version: "1.0.0" }),
    "plugin.json": JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "widget", version: "1.0.0",
    }),
    "INSTALL.md": [
      "copilot plugin marketplace add acme/widget",
      "copilot plugin install widget@acme",
      "copilot mcp add x -- node \"$HOME/.copilot/installed-plugins/acme/widget/mcp/server.js\"",
      "node \"$HOME\\.copilot\\installed-plugins\\acme\\widget\\mcp\\server.js\"",
    ].join("\n") + "\n",
  };
}

function withMarket(mutate) {
  return (t) => {
    const m = JSON.parse(t[".claude-plugin/marketplace.json"]);
    mutate(m);
    t[".claude-plugin/marketplace.json"] = JSON.stringify(m);
  };
}

function selfTest() {
  const cases = [
    ["a clean tree", () => {}, false],
    ["extra harmless entry fields", withMarket((m) => { m.plugins[0].version = "1.0.0"; m.metadata = { description: "x" }; }), false],
    ["pluginRoot under metadata", withMarket((m) => { m.metadata = { pluginRoot: "./plugins" }; }), true],
    ["pluginRoot at the top level", withMarket((m) => { m.pluginRoot = "."; }), true],
    ["source of a subfolder", withMarket((m) => { m.plugins[0].source = "./plugins/widget"; }), true],
    ["source without the ./", withMarket((m) => { m.plugins[0].source = "widget"; }), true],
    ["source written as a dot", withMarket((m) => { m.plugins[0].source = "."; }), true],
    ["source as an object", withMarket((m) => { m.plugins[0].source = { source: "github", repo: "acme/widget" }; }), true],
    ["source missing", withMarket((m) => { delete m.plugins[0].source; }), true],
    ["plugins empty", withMarket((m) => { m.plugins = []; }), true],
    ["owner missing", withMarket((m) => { delete m.owner; }), true],
    ["marketplace name in capitals", withMarket((m) => { m.name = "Acme"; }), true],
    ["plugin name over 64 characters", withMarket((m) => { m.plugins[0].name = "w".repeat(65); }), true],
    ["marketplace file is not JSON", (t) => { t[".claude-plugin/marketplace.json"] = "{ not json"; }, true],
    ["marketplace file absent", (t) => { delete t[".claude-plugin/marketplace.json"]; }, true],
    ["a marketplace at the path Copilot reads first", (t) => { t[".github/plugin/marketplace.json"] = t[".claude-plugin/marketplace.json"]; }, true],
    ["root plugin.json absent", (t) => { delete t["plugin.json"]; }, true],
    ["root plugin.json without a schema", (t) => { t["plugin.json"] = JSON.stringify({ name: "widget" }); }, true],
    ["root plugin.json with another name", (t) => { t["plugin.json"] = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", name: "gadget" }); }, true],
    ["root plugin.json on schema 1.1.0", (t) => { t["plugin.json"] = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json", name: "widget" }); }, false],
    [".claude-plugin/plugin.json with another name", (t) => { t[".claude-plugin/plugin.json"] = JSON.stringify({ name: "gadget" }); }, true],
    ["INSTALL.md names another marketplace", (t) => { t["INSTALL.md"] = t["INSTALL.md"].replace("widget@acme", "widget@other"); }, true],
    ["INSTALL.md names another plugin", (t) => { t["INSTALL.md"] = t["INSTALL.md"].replace("widget@acme", "gadget@acme"); }, true],
    ["INSTALL.md install folder is stale", (t) => { t["INSTALL.md"] = t["INSTALL.md"].replace("installed-plugins/acme/widget", "installed-plugins/old/widget"); }, true],
    ["INSTALL.md Windows install folder is stale", (t) => { t["INSTALL.md"] = t["INSTALL.md"].replace("installed-plugins\\acme\\widget", "installed-plugins\\acme\\old"); }, true],
    ["INSTALL.md has no install line", (t) => { t["INSTALL.md"] = "Nothing here.\n"; }, true],
    ["INSTALL.md absent", (t) => { delete t["INSTALL.md"]; }, true],
  ];
  let failed = 0;
  for (const [name, mutate, shouldFail] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zbi-install-"));
    const tree = cleanTree();
    mutate(tree);
    for (const [rel, body] of Object.entries(tree)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
    }
    const r = require("child_process").spawnSync(
      process.execPath, [__filename], { env: { ...process.env, ZBI_INSTALL_ROOT: dir }, encoding: "utf8" });
    fs.rmSync(dir, { recursive: true, force: true });
    const didFail = r.status !== 0;
    const ok = didFail === shouldFail;
    if (!ok) failed++;
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${name} — ${shouldFail ? "must be refused" : "must pass"}`
      + (ok ? "" : `, but exit was ${r.status}\n${r.stdout}${r.stderr}`));
  }
  console.log(`\n${cases.length - failed}/${cases.length} self-test(s) passed`);
  process.exit(failed ? 1 : 0);
}

if (process.argv.includes("--self-test")) selfTest();

if (process.env.ZBI_INSTALL_ROOT) console.log(`  (reading ZBI_INSTALL_ROOT=${process.env.ZBI_INSTALL_ROOT})`);
const problems = check();
if (problems.length) {
  console.error(`\ninstall shape FAILED — ${problems.length} problem(s)\n`);
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
}
console.log("install shape ok — marketplace source \"./\", no pluginRoot, manifests and INSTALL.md agree on names");
