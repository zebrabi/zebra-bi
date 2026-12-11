#!/usr/bin/env node
"use strict";
// Builds the use-case plugins from this repository: one folder per plugin under plugins/, and one
// entry for each in .claude-plugin/marketplace.json beside the generic zebra-bi plugin.
//
// use-cases/use-cases.json is the only hand-written input. The build reads skills/, scripts/,
// assets/, mcp/, the licence files and the root manifests, and never writes to them. Each plugin
// folder is a complete Claude plugin, because an installed plugin holds only its own folder:
//
//   .claude-plugin/plugin.json  name, displayName, description and keywords from use-cases.json;
//                               version, author, URLs, licence and icon from the root
//                               .claude-plugin/plugin.json, so a release bumps every plugin.
//   .mcp.json                   the hosted Zebra BI server at the root plugin's URL, with a static
//                               X-Zebra-Plugin header naming this plugin; the Power BI checker
//                               too when the plugin sets "checker". Header values never change
//                               once released: Claude Code keys a stored sign-in on the server
//                               name, URL and headers, so a new value signs every user out.
//   mcp.json                    the same hosted server and header in Agent Plugins form, for
//                               GitHub Copilot CLI, which reads a plugin's servers from mcp.json.
//   skills/<name>/              exact copies of the skills it lists.
//   scripts/, assets/, mcp/     copied only when a listed skill names ${CLAUDE_PLUGIN_ROOT}/<dir>,
//                               or, for mcp/, when the plugin sets "checker". Tests and fixtures
//                               are left out, as in the release ZIP.
//   README.md, LICENSE, LICENSE-ZEBRA-AGENT-SKILLS, NOTICE
//
// The build fails when a listed skill is missing, when a skill names another skill the plugin
// leaves out and use-cases.json gives no reason under "mayName", when a skill description is over
// 1,024 characters, or when a ${CLAUDE_PLUGIN_ROOT} path a skill names is not in the folder.
//
// Usage: node use-cases/build.js            write plugins/ and the marketplace entries
//        node use-cases/build.js --check    exit 1 if either differs from a fresh build (CI)
// Needs Node 20 or later; no dependencies, no network.

const fs = require("fs");
const path = require("path");

const HERE = __dirname;
const ROOT = path.resolve(HERE, "..");
const OUT = path.join(ROOT, "plugins");
const CONFIG = JSON.parse(fs.readFileSync(path.join(HERE, "use-cases.json"), "utf8"));
const SKILL_DESCRIPTION_LIMIT = 1024;
const LICENCE_FILES = ["LICENSE", "LICENSE-ZEBRA-AGENT-SKILLS", "NOTICE"];
// Left out of copied folders, matching the release ZIP's exclusions.
const EXCLUDE = { scripts: [/^tests(\/|$)/], mcp: [/^test-[^/]*\.js$/, /^fixtures(\/|$)/] };

class BuildError extends Error {}
const fail = (msg) => { throw new BuildError(msg); };

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const isBinary = (buf) => buf.includes(0);
// Text is kept with LF line ends whatever the checkout uses, so a Windows build matches CI.
const normal = (buf) => (isBinary(buf) ? buf : Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8"));

function walk(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

function copyTree(files, srcRel, dstRel, exclude = []) {
  const src = path.join(ROOT, srcRel);
  for (const rel of walk(src)) {
    if (exclude.some((re) => re.test(rel))) continue;
    if (rel.split("/").some((p) => p === "__pycache__" || p.endsWith(".pyc"))) continue;
    files.set(`${dstRel}/${rel}`, normal(fs.readFileSync(path.join(src, rel))));
  }
}

// The description as YAML reads it: a folded block (>- or >), a double-quoted string, or plain.
function skillDescription(text, skill) {
  const m = text.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) fail(`${skill}: SKILL.md has no frontmatter`);
  const lines = m[1].split("\n");
  const i = lines.findIndex((l) => /^description:/.test(l));
  if (i < 0) fail(`${skill}: SKILL.md has no description`);
  const rest = lines[i].slice("description:".length).trim();
  if (/^>-?$/.test(rest)) {
    const block = [];
    for (let j = i + 1; j < lines.length && /^\s+\S|^\s*$/.test(lines[j]); j++) block.push(lines[j].trim());
    return block.filter(Boolean).join(" ");
  }
  if (rest.startsWith('"')) return JSON.parse(rest);
  return rest;
}

function readme(plugin, carried) {
  const skills = plugin.skills.map((s) => `\`${s}\``).join(", ");
  return [
    `# ${plugin.displayName}`,
    "",
    plugin.readme,
    "",
    "## Install",
    "",
    "In Claude Code:",
    "",
    "```",
    "/plugin marketplace add zebrabi/zebra-bi",
    `/plugin install ${plugin.name}@zebrabi`,
    "```",
    "",
    `It carries the skills ${skills} and the Zebra BI connector${carried.checker ? ", and the Power BI checker (`zebra-bi-reports`)" : ""}. ` +
      "The complete Zebra BI plugin, `zebra-bi@zebrabi`, carries every skill; install both and Claude Code connects to Zebra BI once.",
    "",
    "Drawing a visual needs a Zebra BI sign-in with a Microsoft account. In Claude Code, run `/mcp` and choose `zebra-bi`.",
    "",
    "## What leaves your computer",
    "",
    "The figures and labels of each visual go to Zebra BI's chart service, `mcp.zebrabi.com`, each time one is drawn. " +
      `Each request names this plugin (\`${CONFIG.connector.pluginHeader}: ${plugin.id}\`), so Zebra BI can count use per plugin. ` +
      "The full list of what the Zebra BI plugin sends, saves and runs is in the repository README: https://github.com/zebrabi/zebra-bi#what-leaves-your-computer",
    "",
    "This folder is built by `use-cases/build.js` from `use-cases/use-cases.json` and `skills/`. Change those, not this folder.",
    "",
  ].join("\n");
}

function buildPlugin(plugin, root, rootMcp, allSkills) {
  for (const key of ["name", "id", "displayName", "description", "readme", "keywords", "skills"]) {
    if (!plugin[key] || (Array.isArray(plugin[key]) && !plugin[key].length)) fail(`${plugin.name || "?"}: "${key}" is missing`);
  }
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(plugin.name)) fail(`${plugin.name}: name must be kebab-case`);
  if (plugin.name === root.name) fail(`${plugin.name}: the generic plugin is the repository root, not a use case`);

  const files = new Map();
  const excluded = allSkills.filter((s) => !plugin.skills.includes(s));
  const dirs = new Set();
  for (const skill of plugin.skills) {
    if (!allSkills.includes(skill)) fail(`${plugin.name}: lists ${skill}, which is not in skills/`);
    copyTree(files, `skills/${skill}`, `skills/${skill}`);
    const desc = skillDescription(fs.readFileSync(path.join(ROOT, "skills", skill, "SKILL.md"), "utf8"), skill);
    if (desc.length > SKILL_DESCRIPTION_LIMIT) fail(`${skill}: description is ${desc.length} characters, over ${SKILL_DESCRIPTION_LIMIT}`);
    for (const rel of walk(path.join(ROOT, "skills", skill)).filter((f) => f.endsWith(".md"))) {
      const text = fs.readFileSync(path.join(ROOT, "skills", skill, rel), "utf8");
      for (const other of excluded) {
        if ((plugin.mayName || {})[other]) continue;
        if (new RegExp(`\\b${other}\\b`).test(text)) fail(`${plugin.name}: skills/${skill}/${rel} names ${other}, which this plugin leaves out; add it, or give the reason under "mayName"`);
      }
      for (const m of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_-]+)/g)) dirs.add(m[1]);
    }
  }
  if (plugin.checker) dirs.add("mcp");
  for (const dir of [...dirs].sort()) {
    if (dir === "skills") continue;
    if (!fs.existsSync(path.join(ROOT, dir))) fail(`${plugin.name}: a skill names \${CLAUDE_PLUGIN_ROOT}/${dir}, which is not in the repository`);
    copyTree(files, dir, dir, EXCLUDE[dir] || []);
  }
  if (!files.has("assets/icon.png")) files.set("assets/icon.png", fs.readFileSync(path.join(ROOT, "assets", "icon.png")));
  for (const f of LICENCE_FILES) files.set(f, normal(fs.readFileSync(path.join(ROOT, f))));

  const server = { type: "http", url: CONFIG.connector.url, headers: { [CONFIG.connector.pluginHeader]: plugin.id } };
  const mcpServers = { [CONFIG.connector.server]: server };
  if (plugin.checker) mcpServers["zebra-bi-reports"] = rootMcp.mcpServers["zebra-bi-reports"];
  files.set(".mcp.json", Buffer.from(json({ mcpServers })));
  const agentMcp = readJson("mcp.json");
  files.set("mcp.json", Buffer.from(json({
    $schema: agentMcp.$schema,
    mcpServers: { [CONFIG.connector.server]: { ...agentMcp.mcpServers[CONFIG.connector.server], headers: server.headers } },
  })));

  const manifest = {
    name: plugin.name,
    displayName: plugin.displayName,
    version: root.version,
    description: plugin.description,
    author: root.author,
    homepage: root.homepage,
    repository: root.repository,
    license: root.license,
    keywords: plugin.keywords,
    icon: "./assets/icon.png",
    documentationUrl: root.documentationUrl,
    supportUrl: root.supportUrl,
    privacyPolicyUrl: root.privacyPolicyUrl,
    termsOfServiceUrl: root.termsOfServiceUrl,
  };
  files.set(".claude-plugin/plugin.json", Buffer.from(json(manifest)));
  files.set("README.md", Buffer.from(readme(plugin, { checker: !!plugin.checker })));

  // Every ${CLAUDE_PLUGIN_ROOT} path a skill or .mcp.json names must be in the folder.
  const listed = new Set(files.keys());
  for (const [rel, buf] of files) {
    if (isBinary(buf) || !/(\.md|\.json)$/.test(rel)) continue;
    for (const m of buf.toString("utf8").matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_./-]+[A-Za-z0-9_-])/g)) {
      const p = m[1];
      if (!listed.has(p) && ![...listed].some((f) => f.startsWith(p + "/"))) fail(`${plugin.name}: ${rel} names \${CLAUDE_PLUGIN_ROOT}/${p}, which is not in the plugin folder`);
    }
  }

  const entry = { name: plugin.name, source: `./plugins/${plugin.name}`, description: plugin.description, keywords: plugin.keywords };
  return { files, entry };
}

function build() {
  const root = readJson(".claude-plugin/plugin.json");
  const rootMcp = readJson(".mcp.json");
  if (rootMcp.mcpServers[CONFIG.connector.server].url !== CONFIG.connector.url) {
    fail(`use-cases.json connector url ${CONFIG.connector.url} differs from .mcp.json's ${rootMcp.mcpServers[CONFIG.connector.server].url}`);
  }
  const allSkills = fs.readdirSync(path.join(ROOT, "skills")).filter((s) => fs.existsSync(path.join(ROOT, "skills", s, "SKILL.md"))).sort();
  const names = CONFIG.plugins.map((p) => p.name);
  const ids = CONFIG.plugins.map((p) => p.id);
  for (const list of [names, ids]) {
    const dup = list.find((v, i) => list.indexOf(v) !== i);
    if (dup) fail(`use-cases.json: ${dup} appears twice`);
  }
  const plugins = CONFIG.plugins.map((p) => ({ name: p.name, ...buildPlugin(p, root, rootMcp, allSkills) }));

  const market = readJson(".claude-plugin/marketplace.json");
  const generic = market.plugins.filter((e) => e.source === "./");
  if (generic.length !== 1 || market.plugins[0] !== generic[0]) fail("marketplace.json: the first entry must be the generic plugin with source ./");
  market.plugins = [generic[0], ...plugins.map((p) => p.entry)];
  return { plugins, marketplace: json(market) };
}

function check({ plugins, marketplace }) {
  const problems = [];
  const onDisk = fs.readFileSync(path.join(ROOT, ".claude-plugin", "marketplace.json"));
  if (!normal(onDisk).equals(Buffer.from(marketplace))) problems.push(".claude-plugin/marketplace.json");
  const expected = new Set(plugins.map((p) => p.name));
  if (fs.existsSync(OUT)) for (const d of fs.readdirSync(OUT)) if (!expected.has(d)) problems.push(`plugins/${d} (not in use-cases.json)`);
  for (const p of plugins) {
    const dir = path.join(OUT, p.name);
    const have = fs.existsSync(dir) ? walk(dir) : [];
    for (const rel of have) if (!p.files.has(rel)) problems.push(`plugins/${p.name}/${rel} (not built)`);
    for (const [rel, buf] of p.files) {
      const full = path.join(dir, rel);
      if (!fs.existsSync(full)) problems.push(`plugins/${p.name}/${rel} (missing)`);
      else if (!normal(fs.readFileSync(full)).equals(buf)) problems.push(`plugins/${p.name}/${rel} (differs)`);
    }
  }
  return problems;
}

function write({ plugins, marketplace }) {
  const expected = new Set(plugins.map((p) => p.name));
  if (fs.existsSync(OUT)) {
    const stray = fs.readdirSync(OUT).filter((d) => !expected.has(d));
    if (stray.length) fail(`plugins/ holds ${stray.join(", ")}, which use-cases.json does not list; remove it by hand if it is retired`);
  }
  for (const p of plugins) {
    const dir = path.join(OUT, p.name);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [rel, buf] of p.files) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), buf);
    }
    console.log(`plugins/${p.name}: ${p.files.size} files`);
  }
  fs.writeFileSync(path.join(ROOT, ".claude-plugin", "marketplace.json"), marketplace);
  console.log(`.claude-plugin/marketplace.json: ${plugins.length + 1} plugins`);
}

try {
  const built = build();
  if (process.argv.includes("--check")) {
    const problems = check(built);
    if (problems.length) {
      console.error(`plugins/ or marketplace.json is out of date; run node use-cases/build.js\n  ${problems.join("\n  ")}`);
      process.exit(1);
    }
    console.log(`use-case plugins up to date: ${built.plugins.map((p) => p.name).join(", ")}`);
  } else {
    write(built);
  }
} catch (e) {
  if (e instanceof BuildError) { console.error(`use-cases/build.js: ${e.message}`); process.exit(1); }
  throw e;
}
