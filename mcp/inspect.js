// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * inspect_report: read an existing .pbip report and say what is in it, writing nothing.
 *
 * The writers build files from a spec and the validator checks a project, but nothing reads a
 * report that already exists into the form the writers take. This does: per page and visual it
 * returns the type, position and bindings in the `write_visual` spec form, which property groups
 * the visual carries, a sha256 of each file, and two probes that say how safe an edit would be:
 *
 *   roundTrip          would parsing the file and writing it back with two-space JSON change a
 *                      byte (a BOM, CRLF, a trailing newline, other indentation)? An editor that
 *                      patches the parsed tree needs `exact`; anything else has to splice text.
 *   writeVisualRewrite what `write_visual` would produce if it regenerated this visual from the
 *                      spec read here, and which paths of the original it would not carry.
 *
 * It also reads how the report registers its custom visuals and whether each Zebra type it uses
 * is registered that way.
 *
 * Read-only by construction: the only calls into `fs` are existsSync, readdirSync and readFileSync,
 * and the module loads no network or process module, which the checker's offline gate enforces.
 * It resolves the project itself rather than through server.js, so it reads the bytes on disk
 * (the hash is of those bytes) and cannot create a require cycle with the server.
 *
 * Not read here: the semantic model (whether a bound field exists), Power BI Desktop's unsaved
 * state (it lives behind a local named pipe, which a network-free module cannot open), and the
 * values of large blobs (a visual's `includeSpec` carries them whole).
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const wr = require("./writers.js");

const MAX_LISTED = 25;   // paths listed per difference kind before "and N more"

// --- reading ------------------------------------------------------------------------------------

function readFile(abs) {
  const buf = fs.readFileSync(abs);
  const hadBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = buf.toString("utf8").replace(/^﻿/, "");
  let parsed = null, parseError = null;
  try { parsed = JSON.parse(text); } catch (e) { parseError = e.message; }
  return {
    abs, text, parsed, parseError, hadBom, bytes: buf.length,
    sha256: crypto.createHash("sha256").update(buf).digest("hex"),
  };
}

/** Plain directory entries only: a symlink or junction is not followed, as in the validator. */
function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isSymbolicLink());
  } catch { return []; }
}
const subdirs = (dir) => listDir(dir).filter((e) => e.isDirectory()).map((e) => e.name).sort();

/** Does parse-and-serialise reproduce the bytes? `reasons` names every difference found. */
function roundTripProbe(file) {
  if (file.parseError) return { status: "unreadable", reasons: [`not valid JSON: ${file.parseError}`] };
  const reasons = [];
  if (file.hadBom) reasons.push("starts with a byte order mark");
  if (file.text.includes("\r\n")) reasons.push("uses CRLF line endings");
  if (file.text.endsWith("\n")) reasons.push("ends with a newline");
  const rewritten = wr.serialise(file.parsed);
  const normalised = file.text.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (normalised !== rewritten) {
    reasons.push("the text differs from two-space JSON of the same content (indentation, spacing, number or escape forms, or key order)");
  }
  return rewritten === file.text && !file.hadBom
    ? { status: "exact", reasons: [] }
    : { status: "reformatted", reasons };
}

// --- classifying a visual -----------------------------------------------------------------------

const GUID_TO_ALIAS = {};
for (const [alias, guid] of Object.entries({ ...wr.INSTALLED, ...wr.FILE_IMPORTED })) GUID_TO_ALIAS[guid] = alias;

// The same lists as writers.js (isZebraType, PAGE_FURNITURE, LICENCE_GROUPS), which does not export them.
const ZEBRA_PREFIXES = ["ZebraBITables", "ZebraBICharts", "zebraBiCards"];
const isZebraType = (t = "") => ZEBRA_PREFIXES.some((p) => t.startsWith(p)) || /^waterfall[0-9A-F]{32}/i.test(t);
const LICENCE_GROUPS = ["licenseSettings", "license"];
const PAGE_FURNITURE = new Set(["textbox", "slicer", "actionButton", "shape", "image", "pageNavigator"]);
const isCustomType = (t) => typeof t === "string" && /[0-9A-F]{32}$/i.test(t);

function productClass(visualType) {
  if (typeof visualType !== "string") return "unknown";
  if (GUID_TO_ALIAS[visualType]) return `zebra:${GUID_TO_ALIAS[visualType]}`;
  if (isZebraType(visualType)) return "zebra:other-version";
  if (PAGE_FURNITURE.has(visualType)) return `furniture:${visualType}`;
  return isCustomType(visualType) ? `custom:${visualType}` : `native:${visualType}`;
}

// --- comparing a rewrite with the original ------------------------------------------------------

/**
 * Paths (dotted, arrays collapsed to `[]`) that the original has and the rewrite lacks or holds a
 * different value for. Descends objects and arrays; capped so a large visual does not flood.
 */
function diffPaths(orig, regen, at, out) {
  if (orig === regen) return;
  const isObj = (v) => v !== null && typeof v === "object";
  if (!isObj(orig) || !isObj(regen) || Array.isArray(orig) !== Array.isArray(regen)) {
    out.changed.push(at);
    return;
  }
  if (Array.isArray(orig)) {
    if (orig.length !== regen.length) { out.changed.push(`${at}[] (length ${orig.length} to ${regen.length})`); return; }
    orig.forEach((v, i) => diffPaths(v, regen[i], `${at}[${i}]`, out));
    return;
  }
  for (const k of Object.keys(orig)) {
    const here = at ? `${at}.${k}` : k;
    if (!Object.prototype.hasOwnProperty.call(regen, k)) out.missing.push(here);
    else diffPaths(orig[k], regen[k], here, out);
  }
  for (const k of Object.keys(regen)) {
    if (!Object.prototype.hasOwnProperty.call(orig, k)) out.added.push(at ? `${at}.${k}` : k);
  }
}

const capped = (list) => (list.length > MAX_LISTED
  ? [...list.slice(0, MAX_LISTED), `and ${list.length - MAX_LISTED} more`] : list);

/** What `write_visual` would write for the spec read from this file, against the file itself. */
function rewriteProbe(file, spec) {
  let regenerated;
  try {
    regenerated = JSON.parse(wr.writeVisual(spec).content);
  } catch (e) {
    return { status: "refused", reason: String(e && e.message).slice(0, 300) };
  }
  const d = { missing: [], changed: [], added: [] };
  diffPaths(file.parsed, regenerated, "", d);
  const status = d.missing.length || d.changed.length || d.added.length ? "differs" : "identical";
  return {
    status,
    ...(d.missing.length ? { notCarried: capped(d.missing) } : {}),
    ...(d.changed.length ? { changed: capped(d.changed) } : {}),
    ...(d.added.length ? { added: capped(d.added) } : {}),
  };
}

/** The spec without the licence groups, which hold the customer's key. A copy; the probe keeps the whole spec. */
function withoutLicence(spec) {
  const out = { ...spec };
  const drop = (o) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !LICENCE_GROUPS.includes(k.split(".")[0])));
  if (out.properties) out.properties = drop(out.properties);
  if (out.rawObjects) out.rawObjects = drop(out.rawObjects);
  for (const k of ["properties", "rawObjects"]) if (out[k] && !Object.keys(out[k]).length) delete out[k];
  return out;
}

// --- one visual ---------------------------------------------------------------------------------

/** Group name -> the property names it carries, and whether the writer models its shape. */
function describeGroups(objects) {
  const out = [];
  for (const [group, entries] of Object.entries(objects || {})) {
    const list = Array.isArray(entries) ? entries : [];
    const modelled = list.length === 1 && list[0] && Object.keys(list[0]).length === 1 && !!list[0].properties;
    out.push({
      group,
      entries: list.length,
      properties: modelled ? Object.keys(list[0].properties) : [],
      ...(modelled ? {} : { note: "has a selector, several entries or another shape: write_visual takes it as rawObjects" }),
    });
  }
  return out;
}

function inspectVisual(abs, relPath, dirName, includeSpec) {
  const file = readFile(abs);
  const base = { name: dirName, path: relPath, sha256: file.sha256, bytes: file.bytes };
  if (file.parseError || !file.parsed || typeof file.parsed !== "object") {
    return { ...base, readable: false, error: file.parseError || "not a JSON object" };
  }
  const f = file.parsed;
  const v = f.visual || {};
  const derived = wr.deriveVisualSpec(f);
  const spec = derived.spec;
  const groups = describeGroups(v.objects);
  const out = {
    ...base,
    readable: true,
    id: f.name,
    visualType: v.visualType,
    class: productClass(v.visualType),
    position: f.position,
    bindings: spec.bindings || {},
    groups,
    licenceGroups: groups.map((g) => g.group).filter((g) => LICENCE_GROUPS.includes(g)),
    bookkeepingGroups: derived.skippedGroups,
    hasFilterConfig: f.filterConfig !== undefined,
    ...(v.visualContainerObjects ? { containerGroups: Object.keys(v.visualContainerObjects) } : {}),
    ...(spec.queryExtras ? { queryExtras: Object.keys(spec.queryExtras) } : {}),
    roundTrip: roundTripProbe(file),
    writeVisualRewrite: rewriteProbe(file, spec),
  };
  if (includeSpec) {
    out.spec = withoutLicence(spec);
    if (out.licenceGroups.length) {
      out.specLeavesOut = "the licence groups (" + out.licenceGroups.join(", ") + "): a licence key is a credential and is never returned. "
        + "write_visual with existingVisualPath carries them from the file; do not write them back from a spec.";
    }
  }
  return out;
}

// --- registration -------------------------------------------------------------------------------

const GUIDISH = (s) => String(s).replace(/_OrgStore$/i, "").replace(/\.pbiviz(\.json)?$/i, "").toLowerCase();

function readRegistration(reportDir, reportJson) {
  const r = (reportJson && reportJson.parsed) || {};
  const publicNames = Array.isArray(r.publicCustomVisuals) ? r.publicCustomVisuals.map(String) : [];
  const embedded = [], orgStore = [];
  for (const pkg of Array.isArray(r.resourcePackages) ? r.resourcePackages : []) {
    for (const item of (pkg && Array.isArray(pkg.items)) ? pkg.items : []) {
      const nm = item && (item.name || item.path);
      if (!nm) continue;
      if (pkg.type === "OrganizationalStoreCustomVisual") orgStore.push(String(nm));
      else if (pkg.type === "CustomVisual") embedded.push(String(nm));
    }
  }
  const orgListed = Array.isArray(r.organizationCustomVisuals) ? r.organizationCustomVisuals.map(String) : [];
  const payloads = subdirs(path.join(reportDir, "CustomVisuals"));
  const mechanisms = [];
  if (publicNames.length) mechanisms.push("publicCustomVisuals");
  if (embedded.length) mechanisms.push("embedded");
  if (orgStore.length || orgListed.length) mechanisms.push("organizational-store");
  return {
    mechanisms,
    mixed: mechanisms.length > 1,
    publicCustomVisuals: publicNames,
    embedded, organizationalStore: [...orgStore, ...orgListed],
    customVisualPayloadFolders: payloads,
    registered: new Set([...publicNames, ...embedded, ...orgStore, ...orgListed, ...payloads].map(GUIDISH)),
  };
}

// --- pages --------------------------------------------------------------------------------------

function readPageOrder(pagesJson) {
  const p = pagesJson && pagesJson.parsed;
  if (!p || typeof p !== "object") return { order: null, active: null };
  if (Array.isArray(p.pageOrder)) return { order: p.pageOrder.map(String), active: p.activePageName ?? null };
  // The older shape, pages: [{name, ordinal}], which hand-built projects still carry.
  if (Array.isArray(p.pages)) {
    const sorted = p.pages.map((x, i) => ({ n: x && x.name, o: typeof (x && x.ordinal) === "number" ? x.ordinal : i }))
      .filter((x) => typeof x.n === "string").sort((a, b) => a.o - b.o).map((x) => x.n);
    return { order: sorted, active: p.activePageName ?? null };
  }
  return { order: null, active: p.activePageName ?? null };
}

// --- the tool -----------------------------------------------------------------------------------

function inspectReport(args = {}) {
  const projectPath = args && args.projectPath;
  if (typeof projectPath !== "string" || !projectPath || !path.isAbsolute(projectPath)) {
    return { ok: false, error: "projectPath must be the absolute path of the folder holding the .pbip." };
  }
  if (!fs.existsSync(projectPath)) return { ok: false, error: `No such directory: ${projectPath}` };
  const only = args.pages === undefined ? null : args.pages;
  if (only !== null && !(Array.isArray(only) && only.every((x) => typeof x === "string"))) {
    return { ok: false, error: "pages must be an array of page names (the directory names, not the tab labels)." };
  }

  const entries = listDir(projectPath);
  const pbips = entries.filter((e) => e.isFile() && e.name.endsWith(".pbip")).map((e) => e.name).sort();
  const reportDirs = entries.filter((e) => e.isDirectory() && e.name.endsWith(".Report")).map((e) => e.name).sort();
  if (!reportDirs.length) {
    return { ok: false, error: `No *.Report directory in ${projectPath}, so there is no report to inspect. `
      + "If the path is right, check that it is not a symlink or a Windows directory junction." };
  }

  // The .pbip names the report it opens; fall back to the first when it names none that exists.
  let reportName = reportDirs[0];
  let pbipInfo = null;
  if (pbips.length) {
    const pf = readFile(path.join(projectPath, pbips[0]));
    const named = pf.parsed && Array.isArray(pf.parsed.artifacts)
      ? pf.parsed.artifacts.map((a) => a && a.report && a.report.path).find((p) => typeof p === "string") : null;
    if (named && reportDirs.includes(path.basename(named))) reportName = path.basename(named);
    pbipInfo = { file: pbips[0], sha256: pf.sha256, reportPath: named || null };
  }
  const reportDir = path.join(projectPath, reportName);
  const defDir = path.join(reportDir, "definition");

  const notInspected = [
    "Whether a bound field exists in the semantic model (validate_report checks the model).",
    "Power BI Desktop's unsaved state: it is held behind a local named pipe, which this offline tool does not open. "
      + "Close Desktop, or save and reload, before any write.",
    "Rendering: whether a visual draws, and what numbers it shows.",
  ];
  const warnings = [];
  if (reportDirs.length > 1) {
    warnings.push(`This folder holds ${reportDirs.length} .Report directories (${reportDirs.join(", ")}); `
      + `only ${reportName} was read.`);
  }
  if (pbips.length > 1) warnings.push(`This folder holds ${pbips.length} .pbip files; only ${pbips[0]} was read.`);

  // Files outside pages that an edit must keep byte for byte, each with its hash.
  const files = {};
  const fileRel = (name) => `${reportName}/${name}`;
  const track = (key, abs, rel) => {
    if (!fs.existsSync(abs)) { files[key] = { path: rel, present: false }; return null; }
    const f = readFile(abs);
    files[key] = { path: rel, present: true, sha256: f.sha256, bytes: f.bytes,
      ...(f.parseError ? { readable: false, error: f.parseError } : {}) };
    return f;
  };
  track("definition.pbir", path.join(reportDir, "definition.pbir"), fileRel("definition.pbir"));
  track("version.json", path.join(defDir, "version.json"), fileRel("definition/version.json"));
  const reportJson = track("report.json", path.join(defDir, "report.json"), fileRel("definition/report.json"));
  const pagesJson = track("pages.json", path.join(defDir, "pages", "pages.json"), fileRel("definition/pages/pages.json"));

  if (!files["pages.json"].present) {
    warnings.push("definition/pages/pages.json is missing, so the page order is the directory order and Desktop may open the report without its pages"
      + (fs.existsSync(path.join(defDir, "pages.json")) ? " (a pages.json sits in definition/ itself, one level too high)" : "") + ".");
  }
  const registration = readRegistration(reportDir, reportJson);
  const { order, active } = readPageOrder(pagesJson);
  const pageRoot = path.join(defDir, "pages");
  const onDisk = subdirs(pageRoot);
  const names = order ? [...order, ...onDisk.filter((n) => !order.includes(n))] : onDisk;
  const unknownPages = only ? only.filter((n) => !names.includes(n)) : [];

  const usedTypes = new Map();
  const tally = (visualType) => {
    const u = usedTypes.get(visualType) || { visualType, class: productClass(visualType), count: 0 };
    u.count++;
    usedTypes.set(visualType, u);
  };
  const pages = [];
  names.forEach((name, i) => {
    const listed = order ? order.includes(name) : null;
    const dir = path.join(pageRoot, name);
    const pageRel = `${reportName}/definition/pages/${name}`;
    if (!fs.existsSync(dir)) {
      pages.push({ name, order: i, onDisk: false, listedInPagesJson: true,
        note: "pages.json lists this page and its directory is missing" });
      return;
    }
    const selected = !only || only.includes(name);
    const pj = fs.existsSync(path.join(dir, "page.json")) ? readFile(path.join(dir, "page.json")) : null;
    const pg = (pj && pj.parsed) || {};
    const visDirs = subdirs(path.join(dir, "visuals"));
    const entry = {
      name,
      order: i,
      displayName: pg.displayName ?? null,
      listedInPagesJson: listed,
      ...(pj ? { pageJson: { path: `${pageRel}/page.json`, sha256: pj.sha256, bytes: pj.bytes,
        ...(pj.parseError ? { readable: false, error: pj.parseError } : {}) } }
        : { pageJson: { path: `${pageRel}/page.json`, present: false } }),
      ...(pg.width !== undefined ? { width: pg.width } : {}),
      ...(pg.height !== undefined ? { height: pg.height } : {}),
      ...(pg.displayOption !== undefined ? { displayOption: pg.displayOption } : {}),
      ...(pg.type !== undefined ? { type: pg.type } : {}),
      ...(pg.visibility !== undefined ? { visibility: pg.visibility } : {}),
      hasPageBinding: pg.pageBinding !== undefined,
      hasFilterConfig: pg.filterConfig !== undefined,
      hasVisualInteractions: pg.visualInteractions !== undefined,
      visualCount: visDirs.length,
    };
    if (!selected) {
      // Not listed in detail, but its visual types still count towards which custom visuals are in use.
      for (const vd of visDirs) {
        const vAbs = path.join(dir, "visuals", vd, "visual.json");
        if (!fs.existsSync(vAbs)) continue;
        const t = (readFile(vAbs).parsed || {}).visual;
        if (t && typeof t.visualType === "string") tally(t.visualType);
      }
      pages.push({ ...entry, inspected: false });
      return;
    }
    entry.visuals = [];
    for (const vd of visDirs) {
      const vAbs = path.join(dir, "visuals", vd, "visual.json");
      const vRel = `${pageRel}/visuals/${vd}/visual.json`;
      if (!fs.existsSync(vAbs)) {
        entry.visuals.push({ name: vd, path: vRel, present: false, note: "directory has no visual.json" });
        continue;
      }
      const iv = inspectVisual(vAbs, vRel, vd, args.includeSpec === true);
      entry.visuals.push(iv);
      if (iv.readable && typeof iv.visualType === "string") tally(iv.visualType);
    }
    pages.push(entry);
  });

  const types = [...usedTypes.values()].filter((u) => isCustomType(u.visualType)).map((u) => ({
    ...u,
    registered: registration.registered.has(GUIDISH(u.visualType)),
  }));
  const { registered: _registeredSet, ...registrationOut } = registration;
  const unregistered = types.filter((t) => !t.registered);
  if (unregistered.length) {
    warnings.push(`${unregistered.length} custom visual type(s) in use are not named in report.json or `
      + `CustomVisuals/: ${unregistered.map((t) => t.visualType).join(", ")}. A new Zebra visual on this `
      + "report needs the report's own registration mechanism, never a second one.");
  }
  if (registration.mixed) {
    warnings.push(`report.json registers custom visuals through more than one mechanism (${registration.mechanisms.join(", ")}). `
      + "Copy the existing shape; do not add another.");
  }

  const visuals = pages.flatMap((p) => p.visuals || []).filter((x) => x.readable);
  const totals = {
    pages: pages.length,
    visuals: pages.reduce((n, p) => n + (p.visualCount || 0), 0),
    zebra: visuals.filter((x) => String(x.class).startsWith("zebra:")).length,
    native: visuals.filter((x) => String(x.class).startsWith("native:")).length,
    furniture: visuals.filter((x) => String(x.class).startsWith("furniture:")).length,
    roundTripExact: visuals.filter((x) => x.roundTrip.status === "exact").length,
    roundTripReformatted: visuals.filter((x) => x.roundTrip.status === "reformatted").length,
  };

  return {
    ok: true,
    projectPath,
    report: reportName,
    ...(pbipInfo ? { pbip: pbipInfo } : { pbip: null }),
    totals,
    files,
    activePageName: active,
    pagesJsonShape: pagesJson && pagesJson.parsed
      ? (Array.isArray(pagesJson.parsed.pageOrder) ? "pageOrder" : Array.isArray(pagesJson.parsed.pages) ? "pages[]" : "unrecognised")
      : "absent",
    pages,
    ...(unknownPages.length ? { unknownPages } : {}),
    registration: { ...registrationOut, customTypesInUse: types },
    ...(warnings.length ? { warnings } : {}),
    notInspected,
    next: "Nothing was written. The sha256 values identify the files as read here, so a later write can tell whether the file changed in between. "
      + "write_visual with existingVisualPath replaces a file from a spec and keeps only the licence groups: writeVisualRewrite.notCarried lists what that would lose.",
  };
}

const INSPECT_REPORT = {
  name: "inspect_report",
  description:
    "Read an existing Power BI report (.pbip) into the form the writers take, and write nothing. "
    + "Returns, per page, its name, tab label, order and page.json hash, and per visual: its directory "
    + "name, visualType and product class (zebra:tables+, zebra:charts+, zebra:cards, native:pivotTable, "
    + "furniture:slicer), position, bindings in the write_visual spec form, which property groups it "
    + "carries (names only; includeSpec: true returns the whole derived spec with every value except licence groups, which are never returned), the "
    + "licence groups present, the sha256 of the file, and two probes: roundTrip (would parsing the "
    + "file and writing it back with two-space JSON change a byte: exact or reformatted, with the "
    + "reasons) and writeVisualRewrite (what write_visual would produce from the spec read here, and "
    + "which paths of the file it would not carry, since write_visual with existingVisualPath keeps "
    + "only the licence groups). Also reports how report.json registers custom visuals "
    + "(publicCustomVisuals, embedded or the organizational store, and whether the mechanisms are "
    + "mixed), whether each custom visual type in use is registered, and the hashes of report.json, "
    + "pages.json, version.json and definition.pbir. It does not read the semantic model, does not "
    + "see Power BI Desktop's unsaved state and does not render; notInspected says so. Use it "
    + "before changing a customer's report, and before write_visual on an existing path.",
  inputSchema: {
    type: "object",
    properties: {
      projectPath: { type: "string", description: "Absolute path of the folder holding the .pbip." },
      pages: { type: "array", items: { type: "string" },
        description: "Page names (directory names) to read in full. Default: every page. Other pages are still listed, with their visual counts." },
      includeSpec: { type: "boolean",
        description: "Also return each visual's whole derived write_visual spec, with every property value except the licence groups, which are never returned. Large on a real report. Default false." },
    },
    required: ["projectPath"],
  },
};

module.exports = { inspectReport, INSPECT_REPORT, productClass, roundTripProbe };
