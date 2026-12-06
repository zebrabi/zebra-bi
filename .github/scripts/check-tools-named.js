#!/usr/bin/env node
"use strict";

// Every tool the local checker server lists has to be named at least once in a shipped skill, so
// that an agent reading the skills can find it. A tool no skill names exists in tools/list and is
// reached only by an agent that happens to try it.
//
// WHAT IS READ
//
//   - The tool list: mcp/server.js, through its own `listTools()`, which is what `tools/list`
//     answers. Nothing is hard-coded here, so a tool added to the server is covered the day it is
//     added. Requiring server.js starts nothing (the stdio loop runs only when it is the main
//     module).
//   - The shipped skills: every .md file under skills/ (SKILL.md and references/). A name counts
//     only as a whole token, so `write_measures` is not found inside `write_measures_v2` and
//     `write_page` is not found inside `write_pages`.
//
// ALLOW-LIST
//
//   A tool in ALLOWED is exempt, with a reason. The list only shrinks: an entry for a tool that is
//   now named, or that the server no longer lists, fails, so the entry is removed in the change that
//   makes it unnecessary.
//
// Fails closed: no server.js, an empty tool list, or no skills to read is a failure, not a pass.
//
// Run with --self-test to plant each fault in a throwaway tree and assert it is refused.
// ZBI_TOOLS_ROOT points the gate at another tree (the self-test uses it).

const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = process.env.ZBI_TOOLS_ROOT
  ? path.resolve(process.env.ZBI_TOOLS_ROOT)
  : path.resolve(__dirname, "..", "..");

// tool name -> why no shipped skill names it yet
const ALLOWED = {
  write_measures: "named in report-authoring after the single-source cutover",
};

function markdownUnder(dir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...markdownUnder(p));
    else if (e.isFile() && e.name.endsWith(".md")) out.push(p);
  }
  return out;
}

function toolNames(problems) {
  const serverFile = path.join(ROOT, "mcp", "server.js");
  if (!fs.existsSync(serverFile)) {
    problems.push("mcp/server.js: not found, so the tool list cannot be read");
    return [];
  }
  let names;
  try {
    names = require(serverFile).listTools().map((t) => t.name);
  } catch (e) {
    problems.push(`mcp/server.js: listTools() failed (${e.message})`);
    return [];
  }
  if (!names.length || names.some((n) => typeof n !== "string" || !n)) {
    problems.push("mcp/server.js: listTools() returned no tools, or a tool without a name");
    return [];
  }
  return names;
}

function check() {
  const problems = [];
  const tools = toolNames(problems);
  const files = markdownUnder(path.join(ROOT, "skills"));
  if (!files.length) problems.push("skills/: no markdown files to read");
  if (problems.length) return problems;

  const text = files.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const named = (name) => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(text);

  for (const name of tools) {
    const isNamed = named(name);
    if (name in ALLOWED) {
      if (isNamed) problems.push(`${name}: now named in a skill, so its ALLOWED entry ("${ALLOWED[name]}") is stale; remove it`);
    } else if (!isNamed) {
      problems.push(`${name}: listed by mcp/server.js and named in no skill under skills/`);
    }
  }
  for (const name of Object.keys(ALLOWED)) {
    if (!tools.includes(name)) problems.push(`${name}: in ALLOWED but not listed by mcp/server.js; remove the entry`);
  }
  return problems;
}

// --- self-test ---------------------------------------------------------------------------------

function cleanTree() {
  const tools = ["alpha_tool", "beta_tool", "write_measures"];
  return {
    "mcp/server.js": `module.exports = { listTools: () => ${JSON.stringify(tools.map((name) => ({ name })))} };\n`,
    "skills/one/SKILL.md": "Call `alpha_tool` first.\n",
    "skills/one/references/more.md": "Then beta_tool, and later (beta_tool).\n",
    // write_measures is allow-listed, so a tree that does not name it is clean.
  };
}

function selfTest() {
  const cases = [
    ["a clean tree", () => {}, false],
    ["a tool named only in a reference file", (t) => { delete t["skills/one/SKILL.md"]; t["skills/one/references/more.md"] = "alpha_tool beta_tool\n"; }, false],
    ["a tool named in no skill", (t) => { t["skills/one/SKILL.md"] = "Nothing named.\n"; t["skills/one/references/more.md"] = "beta_tool\n"; }, true],
    ["a tool named only as part of a longer name", (t) => { t["skills/one/SKILL.md"] = "alpha_tool_two\n"; }, true],
    ["a tool named only as the tail of a longer name", (t) => { t["skills/one/SKILL.md"] = "my_alpha_tool\n"; }, true],
    ["a tool named only outside skills/", (t) => { t["skills/one/SKILL.md"] = "x\n"; t["README.md"] = "alpha_tool\n"; }, true],
    ["a tool named only in a non-markdown file under skills/", (t) => { t["skills/one/SKILL.md"] = "x\n"; t["skills/one/scripts/a.js"] = "alpha_tool\n"; }, true],
    ["an allow-listed tool that is now named", (t) => { t["skills/one/references/more.md"] += "write_measures writes the model.\n"; }, true],
    ["a new tool nobody named", (t) => { t["mcp/server.js"] = `module.exports = { listTools: () => [{ name: "alpha_tool" }, { name: "beta_tool" }, { name: "write_measures" }, { name: "gamma_tool" }] };\n`; }, true],
    ["an allow-listed tool the server no longer lists", (t) => { t["mcp/server.js"] = `module.exports = { listTools: () => [{ name: "alpha_tool" }, { name: "beta_tool" }] };\n`; }, true],
    ["an empty tool list", (t) => { t["mcp/server.js"] = "module.exports = { listTools: () => [] };\n"; }, true],
    ["a server that throws", (t) => { t["mcp/server.js"] = "module.exports = { listTools: () => { throw new Error('x'); } };\n"; }, true],
    ["no server.js", (t) => { delete t["mcp/server.js"]; }, true],
    ["no skills", (t) => { delete t["skills/one/SKILL.md"]; delete t["skills/one/references/more.md"]; }, true],
  ];
  let failed = 0;
  for (const [name, mutate, shouldFail] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zbi-tools-"));
    const tree = cleanTree();
    mutate(tree);
    for (const [rel, body] of Object.entries(tree)) {
      const target = path.join(dir, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
    }
    const r = require("child_process").spawnSync(
      process.execPath, [__filename], { env: { ...process.env, ZBI_TOOLS_ROOT: dir }, encoding: "utf8" });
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

if (process.env.ZBI_TOOLS_ROOT) console.log(`  (reading ZBI_TOOLS_ROOT=${process.env.ZBI_TOOLS_ROOT})`);
const problems = check();
if (problems.length) {
  console.error(`\ntools named FAILED — ${problems.length} problem(s)\n`);
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
}
console.log(`tools named ok — every tool mcp/server.js lists is named in a skill (${Object.keys(ALLOWED).length} allow-listed: ${Object.keys(ALLOWED).join(", ")})`);
