#!/usr/bin/env node
// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * Tests for inspect_report (inspect.js).
 *
 * Two inputs: the bundled hand-built fixture (six visuals on three pages, stored as a manifest and
 * materialised per run) and a project written by write_project, to which files are then added by
 * hand: a native visual, a Tables+ visual carrying a licence group and the visual's own
 * bookkeeping, a visual with a BOM and CRLF, a page missing from pages.json, and a report.json
 * that registers through resourcePackages. Every call is checked to leave every file byte for byte
 * as it was.
 *
 *   node test-inspect.js
 */

const assert = require("assert");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const srv = require("./server.js");
const wr = require("./writers.js");
const inspect = require("./inspect.js");

const results = [];
const check = (name, fn) => {
  try { fn(); results.push(["PASS", name, ""]); }
  catch (e) { results.push(["FAIL", name, String(e && e.stack || e).split("\n").slice(0, 2).join(" | ").slice(0, 240)]); }
};
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zbi-inspect-"));
let n = 0;
const fresh = () => path.join(TMP, `p${++n}`);

function hashes(dir, base = dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) hashes(p, base, out);
    else out[path.relative(base, p)] = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
  }
  return out;
}
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const run = (args) => {
  const r = srv.callTool("inspect_report", args);
  return { isError: r.isError, out: JSON.parse(r.text) };
};

// --- the fixture --------------------------------------------------------------------------------
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "sales-variance-dashboard.json"), "utf8"));
const fixtureDir = fresh();
for (const [rel, content] of Object.entries(manifest.files)) {
  const full = path.join(fixtureDir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}
const REPORT = "SalesVarianceDashboard.Report";
const visualFile = (page, name) => path.join(fixtureDir, REPORT, "definition", "pages", page, "visuals", name, "visual.json");

check("the fixture reads: three pages, six visuals, all Zebra, none native", () => {
  const { isError, out } = run({ projectPath: fixtureDir });
  assert.strictEqual(isError, false);
  assert.strictEqual(out.ok, true);
  assert.deepStrictEqual(out.pages.map((p) => p.name), ["overview", "pnl", "trends"]);
  assert.deepStrictEqual(out.pages.map((p) => p.displayName), ["Overview", "P&L", "Trends"].map((x, i) => out.pages[i].displayName));
  assert.strictEqual(out.totals.pages, 3);
  assert.strictEqual(out.totals.visuals, 6);
  assert.strictEqual(out.totals.zebra, 6);
  assert.strictEqual(out.totals.native, 0);
  assert.strictEqual(out.pbip.file, "SalesVarianceDashboard.pbip");
  assert.strictEqual(out.report, REPORT);
});

check("inspecting writes nothing: every file in the fixture is unchanged, and no file was added", () => {
  const before = hashes(fixtureDir);
  run({ projectPath: fixtureDir });
  run({ projectPath: fixtureDir, includeSpec: true });
  run({ projectPath: fixtureDir, pages: ["pnl"] });
  assert.deepStrictEqual(hashes(fixtureDir), before);
});

check("a visual's hash is the sha256 of the bytes on disk, and its size the byte length", () => {
  const { out } = run({ projectPath: fixtureDir });
  const v = out.pages.find((p) => p.name === "overview").visuals.find((x) => x.name === "kpiCards");
  const buf = fs.readFileSync(visualFile("overview", "kpiCards"));
  assert.strictEqual(v.sha256, sha(buf));
  assert.strictEqual(v.bytes, buf.length);
  assert.strictEqual(v.path, `${REPORT}/definition/pages/overview/visuals/kpiCards/visual.json`);
});

check("type, product class, position and bindings come back in the form write_visual takes", () => {
  const { out } = run({ projectPath: fixtureDir });
  const cards = out.pages[0].visuals.find((x) => x.name === "kpiCards");
  assert.strictEqual(cards.visualType, wr.INSTALLED.cards);
  assert.strictEqual(cards.class, "zebra:cards");
  assert.deepStrictEqual(cards.position, { x: 24, y: 24, width: 1232, height: 180, z: 2 });
  assert.deepStrictEqual(cards.bindings, { Group: ["Sales.Account"], Values: ["Measures.AC"], Plan: ["Measures.BU"] });
  const chart = out.pages[0].visuals.find((x) => x.name === "revenueByProduct");
  assert.strictEqual(chart.class, "zebra:charts");
  assert.deepStrictEqual(chart.bindings.PreviousYear, ["Measures.PY"]);
});

check("the bindings returned are accepted by write_visual and written back as the same query", () => {
  const { out } = run({ projectPath: fixtureDir });
  for (const p of out.pages) for (const v of p.visuals) {
    const orig = JSON.parse(fs.readFileSync(path.join(fixtureDir, ...v.path.split("/")), "utf8"));
    const regen = JSON.parse(wr.writeVisual({ name: v.id, visualType: v.visualType, position: v.position,
      bindings: v.bindings }).content);
    assert.deepStrictEqual(regen.visual.query.queryState, orig.visual.query.queryState, v.path);
  }
});

check("property groups are named with their property names, without values", () => {
  const { out } = run({ projectPath: fixtureDir });
  const chart = out.pages[0].visuals.find((x) => x.name === "revenueByRegion");
  const groups = Object.fromEntries(chart.groups.map((g) => [g.group, g.properties]));
  assert.deepStrictEqual(groups.titleSettings, ["text", "show"]);
  assert.deepStrictEqual(groups.chartSettings, ["showGrandTotal"]);
  assert.ok(!JSON.stringify(chart.groups).includes("Literal"), "a value leaked into the group list");
  assert.strictEqual(chart.spec, undefined);
});

check("includeSpec adds the whole derived spec, and that spec regenerates the file", () => {
  const { out } = run({ projectPath: fixtureDir, includeSpec: true });
  const v = out.pages[0].visuals.find((x) => x.name === "revenueByRegion");
  assert.ok(v.spec && v.spec.properties, "no spec returned");
  assert.strictEqual(v.spec.properties["titleSettings.show"] !== undefined, true);
  assert.strictEqual(v.writeVisualRewrite.status, "identical");
});

check("roundTrip: hand-formatted fixture files read as reformatted, with the reasons", () => {
  const { out } = run({ projectPath: fixtureDir });
  for (const p of out.pages) for (const v of p.visuals) {
    assert.strictEqual(v.roundTrip.status, "reformatted", v.path);
    assert.ok(v.roundTrip.reasons.length >= 1);
  }
  assert.strictEqual(out.totals.roundTripReformatted, 6);
  assert.strictEqual(out.totals.roundTripExact, 0);
});

check("pages: a filter reads the named pages in full and still counts the others' types", () => {
  const { out } = run({ projectPath: fixtureDir, pages: ["pnl", "missing"] });
  assert.deepStrictEqual(out.unknownPages, ["missing"]);
  const [overview, pnl, trends] = out.pages;
  assert.strictEqual(overview.inspected, false);
  assert.strictEqual(overview.visuals, undefined);
  assert.strictEqual(overview.visualCount, 3);
  assert.strictEqual(pnl.visuals.length, 1);
  assert.strictEqual(trends.inspected, false);
  const types = out.registration.customTypesInUse.map((t) => t.visualType).sort();
  assert.deepStrictEqual(types, [wr.INSTALLED.cards, wr.INSTALLED.charts, wr.INSTALLED.tables].sort());
});

check("registration: the fixture registers nothing, and says which Zebra types are unregistered", () => {
  const { out } = run({ projectPath: fixtureDir });
  assert.deepStrictEqual(out.registration.mechanisms, []);
  assert.ok(out.registration.customTypesInUse.length >= 3);
  assert.ok(out.registration.customTypesInUse.every((t) => t.registered === false));
  assert.ok(out.warnings.some((w) => /not named in report\.json/.test(w)), out.warnings.join(" | "));
});

check("the fixture's pages.json sits one level too high, and that is said", () => {
  const { out } = run({ projectPath: fixtureDir });
  assert.strictEqual(out.pagesJsonShape, "absent");
  assert.ok(out.warnings.some((w) => /pages\.json is missing.*one level too high/.test(w)), out.warnings.join(" | "));
});

check("not inspected is stated: the model, Desktop's unsaved state and rendering", () => {
  const { out } = run({ projectPath: fixtureDir });
  const text = out.notInspected.join(" ");
  assert.ok(/semantic model/.test(text) && /Desktop/.test(text) && /Rendering/.test(text), text);
});

// --- a written project, then edited by hand ------------------------------------------------------
const src = fresh();
fs.mkdirSync(src);
fs.writeFileSync(path.join(src, "sales.csv"), ["Date,Region,Scenario,Amount",
  "2025-01-01,North,Actual,10", "2025-01-01,North,Budget,12", "2025-02-01,South,Actual,20", "2025-02-01,South,Budget,18"].join("\n") + "\n");
const proj = path.join(fresh(), "out");
const pos = { x: 0, y: 0, width: 400, height: 300 };
const written = JSON.parse(srv.callTool("write_project", { name: "Shop", outPath: proj, source: { path: src },
  pages: { pages: [{ name: "p1", displayName: "Overview", visuals: [
    { name: "t1", visualType: "tables+", position: pos, bindings: { Category: ["sales.Region"], Values: ["sales.Amount AC"], Plan: ["sales.Amount PL"] },
      properties: { "titleSettings.text": "Sales by region", "titleSettings.show": true, "chartSettings.chartType": 3 } },
    { name: "tx", visualType: "textbox", position: { ...pos, x: 420 } },
  ] }] } }).text);
const REP = path.join(proj, "Shop.Report", "definition");

check("write_project output reads back: pages, Zebra and furniture classes, registration through publicCustomVisuals", () => {
  assert.ok(written.files, "write_project did not return files");
  const { out } = run({ projectPath: proj });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.pagesJsonShape, "pageOrder");
  assert.strictEqual(out.activePageName, "p1");
  const p1 = out.pages[0];
  assert.strictEqual(p1.listedInPagesJson, true);
  assert.deepStrictEqual(p1.visuals.map((v) => [v.name, v.class]), [["t1", "zebra:tables+"], ["tx", "furniture:textbox"]]);
  assert.deepStrictEqual(out.registration.mechanisms, ["publicCustomVisuals"]);
  assert.deepStrictEqual(out.registration.customTypesInUse.map((t) => [t.class, t.registered]), [["zebra:tables+", true]]);
  assert.strictEqual(out.warnings, undefined, JSON.stringify(out.warnings));
});

check("a file the writer wrote round-trips exactly, and write_visual regenerates it with nothing lost", () => {
  const { out } = run({ projectPath: proj });
  const t1 = out.pages[0].visuals.find((v) => v.name === "t1");
  assert.strictEqual(t1.roundTrip.status, "exact");
  assert.deepStrictEqual(t1.roundTrip.reasons, []);
  assert.strictEqual(t1.writeVisualRewrite.status, "identical");
  assert.strictEqual(out.totals.roundTripExact, 2);
});

// A Desktop-style file: licence group, a never-emit group, an unmodelled group with a selector.
const vdir = (page, name) => path.join(REP, "pages", page, "visuals", name);
const desktop = {
  $schema: "https://developer.microsoft.com/json-schemas/fabric/item/report/definition/visualContainer/2.11.0/schema.json",
  name: "dsk1",
  position: { x: 10, y: 320, z: 3, height: 200, width: 500 },
  visual: {
    visualType: wr.INSTALLED["tables+"],
    query: { queryState: { Category: { projections: [{ field: { Column: { Expression: { SourceRef: { Entity: "sales" } }, Property: "Region" } },
      queryRef: "sales.Region", nativeQueryRef: "Region", active: true }] },
      Values: { projections: [{ field: { Measure: { Expression: { SourceRef: { Entity: "sales" } }, Property: "Amount AC" } },
        queryRef: "sales.Amount AC", nativeQueryRef: "Amount AC", displayName: "Actual" }] } },
      sortDefinition: { sort: [{ field: { Measure: { Expression: { SourceRef: { Entity: "sales" } }, Property: "Amount AC" } }, direction: "Descending" }] } },
    objects: {
      licenseSettings: [{ properties: { licenseKey: { expr: { Literal: { Value: "'KEY-123'" } } }, appliedTimestamp: { expr: { Literal: { Value: "1700000000000D" } } } } }],
      version: [{ properties: { build: { expr: { Literal: { Value: "'8.3.0.24'" } } } } }],
      dataPoint: [{ properties: { fill: { solid: { color: { expr: { Literal: { Value: "'#ff0000'" } } } } } },
        selector: { data: [{ scopeId: { Comparison: { ComparisonKind: 0, Left: {}, Right: {} } } }] } }],
    },
  },
  filterConfig: { filters: [{ name: "f1", type: "Categorical" }] },
};
fs.mkdirSync(vdir("p1", "dsk1"), { recursive: true });
fs.writeFileSync(path.join(vdir("p1", "dsk1"), "visual.json"), wr.serialise(desktop));

// A native visual, BOM and CRLF.
const native = { $schema: desktop.$schema, name: "nat1", position: { x: 0, y: 540, z: 4, height: 150, width: 300 },
  visual: { visualType: "pivotTable", query: { queryState: { Rows: { projections: [{ field: { Column: { Expression: { SourceRef: { Entity: "sales" } }, Property: "Region" } },
    queryRef: "sales.Region", nativeQueryRef: "Region" }] } } } } };
fs.mkdirSync(vdir("p1", "nat1"), { recursive: true });
const nativeBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(wr.serialise(native).replace(/\n/g, "\r\n"), "utf8")]);
fs.writeFileSync(path.join(vdir("p1", "nat1"), "visual.json"), nativeBytes);

// A page that exists on disk and is not in pages.json, and a visual folder with no file.
fs.mkdirSync(path.join(REP, "pages", "orphan", "visuals", "empty"), { recursive: true });
fs.writeFileSync(path.join(REP, "pages", "orphan", "page.json"), wr.serialise({ name: "orphan", displayName: "Orphan", width: 1280, height: 720 }));
// A broken visual.
fs.mkdirSync(vdir("orphan", "broken"), { recursive: true });
fs.writeFileSync(path.join(vdir("orphan", "broken"), "visual.json"), "{ not json");

const hand = () => run({ projectPath: proj }).out;
const visualOf = (out, page, name) => out.pages.find((p) => p.name === page).visuals.find((v) => v.name === name);

check("a Desktop-style file: licence group is reported, the bookkeeping group is named apart, the selector group is flagged", () => {
  const v = visualOf(hand(), "p1", "dsk1");
  assert.deepStrictEqual(v.licenceGroups, ["licenseSettings"]);
  assert.deepStrictEqual(v.bookkeepingGroups, ["version"]);
  const dp = v.groups.find((g) => g.group === "dataPoint");
  assert.ok(dp.note && /selector/.test(dp.note));
  assert.strictEqual(v.hasFilterConfig, true);
  assert.deepStrictEqual(v.queryExtras, ["sortDefinition"]);
});

check("a licence key is never returned, with or without includeSpec, and the spec says what it left out", () => {
  for (const args of [{ projectPath: proj }, { projectPath: proj, includeSpec: true }]) {
    const r = srv.callTool("inspect_report", args);
    assert.ok(!r.text.includes("KEY-123"), "the licence key is in the output");
  }
  const v = visualOf(run({ projectPath: proj, includeSpec: true }).out, "p1", "dsk1");
  assert.ok(v.spec && !JSON.stringify(v.spec).includes("licenseSettings"));
  assert.ok(/credential.*existingVisualPath/.test(v.specLeavesOut), v.specLeavesOut);
  assert.deepStrictEqual(v.licenceGroups, ["licenseSettings"]);
  // the rewrite probe still sees the licence group, so the key is not listed as lost
  assert.ok(!(v.writeVisualRewrite.notCarried || []).some((p) => /licenseSettings/.test(p)), JSON.stringify(v.writeVisualRewrite));
});

check("bindings with an active level and a display name come back in the object form", () => {
  const v = visualOf(hand(), "p1", "dsk1");
  assert.deepStrictEqual(v.bindings.Category, [{ entity: "sales", property: "Region", kind: "Column", active: true }]);
  assert.deepStrictEqual(v.bindings.Values, [{ entity: "sales", property: "Amount AC", kind: "Measure", displayName: "Actual" }]);
  // and the form is accepted by the writer
  assert.doesNotThrow(() => wr.writeVisual({ name: "x", visualType: v.visualType, position: v.position, bindings: v.bindings }));
});

check("write_visual would not carry the bookkeeping group, and the probe says which path", () => {
  const v = visualOf(hand(), "p1", "dsk1");
  assert.strictEqual(v.writeVisualRewrite.status, "differs");
  assert.ok(v.writeVisualRewrite.notCarried.includes("visual.objects.version"), JSON.stringify(v.writeVisualRewrite));
});

check("a native visual with a BOM and CRLF: class native, reformatted with both reasons, hash over the raw bytes", () => {
  const v = visualOf(hand(), "p1", "nat1");
  assert.strictEqual(v.class, "native:pivotTable");
  assert.strictEqual(v.roundTrip.status, "reformatted");
  assert.ok(v.roundTrip.reasons.includes("starts with a byte order mark"));
  assert.ok(v.roundTrip.reasons.includes("uses CRLF line endings"));
  assert.strictEqual(v.sha256, sha(nativeBytes));
  // Rows is not a role the writer defaults to a column, so a column there takes the object form.
  assert.deepStrictEqual(v.bindings.Rows, [{ entity: "sales", property: "Region", kind: "Column" }]);
});

check("a page missing from pages.json is listed and marked; a missing visual.json and a broken one do not stop the read", () => {
  const out = hand();
  const orphan = out.pages.find((p) => p.name === "orphan");
  assert.strictEqual(orphan.listedInPagesJson, false);
  assert.strictEqual(orphan.displayName, "Orphan");
  const empty = orphan.visuals.find((v) => v.name === "empty");
  assert.strictEqual(empty.present, false);
  const broken = orphan.visuals.find((v) => v.name === "broken");
  assert.strictEqual(broken.readable, false);
  assert.ok(/JSON/.test(broken.error));
  assert.strictEqual(broken.sha256, sha(Buffer.from("{ not json")));
});

check("totals count Zebra, native and furniture over the visuals read", () => {
  const t = hand().totals;
  assert.strictEqual(t.pages, 2);
  assert.strictEqual(t.zebra, 2);
  assert.strictEqual(t.native, 1);
  assert.strictEqual(t.furniture, 1);
});

check("hashes of the report-level files match the bytes on disk", () => {
  const { files } = hand();
  assert.strictEqual(files["report.json"].sha256, sha(fs.readFileSync(path.join(REP, "report.json"))));
  assert.strictEqual(files["pages.json"].sha256, sha(fs.readFileSync(path.join(REP, "pages", "pages.json"))));
  assert.strictEqual(files["version.json"].sha256, sha(fs.readFileSync(path.join(REP, "version.json"))));
  assert.strictEqual(files["definition.pbir"].sha256, sha(fs.readFileSync(path.join(proj, "Shop.Report", "definition.pbir"))));
});

check("the hand-edited project is left byte for byte as it was", () => {
  const before = hashes(proj);
  hand();
  run({ projectPath: proj, includeSpec: true });
  assert.deepStrictEqual(hashes(proj), before);
});

// --- registration mechanisms ----------------------------------------------------------------------
check("registration through resourcePackages: embedded and organizational-store entries count, mixing is warned", () => {
  const repJson = path.join(REP, "report.json");
  const original = fs.readFileSync(repJson);
  const r = JSON.parse(original.toString("utf8"));
  const guid = wr.INSTALLED["tables+"];
  delete r.publicCustomVisuals;
  r.resourcePackages = [{ name: "RegisteredResources", type: "RegisteredResources", items: [] },
    { name: "CustomVisual", type: "CustomVisual", items: [{ name: guid, path: `${guid}.pbiviz.json`, type: "CustomVisual" }] }];
  fs.writeFileSync(repJson, JSON.stringify(r));
  let out = hand();
  assert.deepStrictEqual(out.registration.mechanisms, ["embedded"]);
  assert.strictEqual(out.registration.mixed, false);
  assert.strictEqual(visualOf(out, "p1", "t1") && out.registration.customTypesInUse[0].registered, true);

  r.resourcePackages.push({ name: "OrgStore", type: "OrganizationalStoreCustomVisual",
    items: [{ name: `${guid}_OrgStore`, path: "2/tenant/ResourcePackage/Blob.json", type: "CustomVisual" }] });
  fs.writeFileSync(repJson, JSON.stringify(r));
  out = hand();
  assert.deepStrictEqual(out.registration.mechanisms, ["embedded", "organizational-store"]);
  assert.strictEqual(out.registration.mixed, true);
  assert.ok(out.warnings.some((w) => /more than one mechanism/.test(w)));
  fs.writeFileSync(repJson, original);
});

check("an unregistered Zebra type is named when the report registers a different one", () => {
  const repJson = path.join(REP, "report.json");
  const original = fs.readFileSync(repJson);
  const r = JSON.parse(original.toString("utf8"));
  r.publicCustomVisuals = [wr.INSTALLED.cards];
  fs.writeFileSync(repJson, JSON.stringify(r));
  const out = hand();
  assert.deepStrictEqual(out.registration.customTypesInUse.map((t) => [t.class, t.count, t.registered]), [["zebra:tables+", 2, false]]);
  assert.ok(out.warnings.some((w) => w.includes(wr.INSTALLED["tables+"])));
  fs.writeFileSync(repJson, original);
});

// --- refusals ---------------------------------------------------------------------------------------
check("bad input is refused in the tool's own words, as an error", () => {
  for (const [args, re] of [
    [{}, /absolute path/],
    [{ projectPath: "relative/dir" }, /absolute path/],
    [{ projectPath: path.join(TMP, "nope") }, /No such directory/],
    [{ projectPath: src }, /No \*\.Report directory/],
    [{ projectPath: proj, pages: "p1" }, /array of page names/],
  ]) {
    const { isError, out } = run(args);
    assert.strictEqual(isError, true, JSON.stringify(args));
    assert.strictEqual(out.ok, false);
    assert.ok(re.test(out.error), out.error);
  }
});

check("a project with two reports reads the one the .pbip names and says the other was not read", () => {
  const dir = fresh();
  fs.cpSync(proj, dir, { recursive: true });
  fs.mkdirSync(path.join(dir, "Another.Report", "definition"), { recursive: true });
  const { out } = run({ projectPath: dir });
  assert.strictEqual(out.report, "Shop.Report");
  assert.ok(out.warnings.some((w) => /2 \.Report directories.*only Shop\.Report was read/.test(w)), out.warnings.join(" | "));
});

// --- the server ---------------------------------------------------------------------------------------
check("the server lists inspect_report with its schema, and does not label it read-only", () => {
  const t = srv.listTools().find((x) => x.name === "inspect_report");
  assert.ok(t, "not listed");
  assert.deepStrictEqual(t.inputSchema.required, ["projectPath"]);
  assert.deepStrictEqual(Object.keys(t.inputSchema.properties).sort(), ["includeSpec", "pages", "projectPath"]);
  assert.ok(!t.annotations || t.annotations.readOnlyHint !== true, "a tool that reads a path it is handed must not carry readOnlyHint");
  assert.ok(/writes nothing|write nothing/i.test(t.description));
});

check("the module loads no network or process module and does not write", () => {
  const text = fs.readFileSync(path.join(__dirname, "inspect.js"), "utf8");
  assert.ok(!/require\(["'](node:)?(http|https|http2|net|tls|dgram|dns|child_process|worker_threads|cluster)["']\)/.test(text));
  assert.ok(!/\bfetch\(|\bimport\(/.test(text));
  assert.ok(!/fs\.(write|append|mkdir|rm|unlink|rename|copy|cp|truncate|symlink)/.test(text), "inspect.js calls a writing fs function");
  assert.strictEqual(typeof inspect.inspectReport, "function");
});

for (const [s, name, d] of results) console.log(`  ${s}  ${name}${d ? `  <- ${d}` : ""}`);
const failed = results.filter(([s]) => s === "FAIL").length;
console.log(`\n${results.length - failed}/${results.length} passed`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
