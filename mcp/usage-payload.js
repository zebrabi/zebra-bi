// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * The usage event: what it may carry, and nothing else.
 *
 * Two pure functions, no I/O. usage-sender.js does the sending.
 *
 *   summariseResult(tool, result)  reads a tool's RESULT, never its arguments, and keeps only
 *                                  numbers and words from a fixed vocabulary: how many pages and
 *                                  visuals were written, how many findings and warnings came back,
 *                                  which rule ids fired, which kinds of visual were written.
 *   buildPayload(fields)           builds the event from an explicit allow-list of fields, each
 *                                  checked against the published contract. A field that does not
 *                                  pass is left out; a required field that does not pass means
 *                                  no event.
 *
 * Neither function sees a path, a file name, a table, column or measure name, a title, a data
 * value or a licence key. summariseResult is handed results that contain such strings, and copies
 * none of them: every value it returns is a count, a fixed visual kind, or a rule id from the
 * catalogue.
 */

const { VISUAL_ALIASES, FILE_IMPORTED } = require("./writers.js");

const MAX_BYTES = 4096;
const MAX_COUNT = 100000;
const MAX_DURATION_MS = 3600000;
const MAX_VISUAL_TYPES = 20;
const MAX_RULE_IDS = 50;
const COUNT_KEYS = ["pages", "visuals", "errors", "warnings"];

const TOOL = /^[a-z0-9_]{1,64}$/;
const PLUGIN_VERSION = /^[A-Za-z0-9.-]{1,32}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VISUAL_TYPE = /^[a-z0-9_-]{1,40}$/;
// The contract's limit. Two catalogue ids are longer (tmdl-security-filter-needs-both-directions,
// tmdl-calc-group-needs-discourage-implicit); the server refuses a whole event with a longer id,
// so those two are left out of rule_ids and the rest of the event is sent.
const RULE_ID = /^[A-Za-z0-9._-]{1,40}$/;
// The AI app names itself in initialize, in free text. Only a short name or version made of these
// characters is sent: no slash, backslash, colon or @, so a path or an address never fits. Anything
// else is left out of the event.
const CLIENT_NAME = /^[A-Za-z0-9 ._()+-]{1,64}$/;
const CLIENT_VERSION = /^[A-Za-z0-9.+_-]{1,32}$/;
// Certified Charts is `waterfall` followed by a 32-digit GUID (and a version suffix in some files).
// Power BI's own waterfall chart is `waterfallChart`, which is not a Zebra BI visual.
const CHARTS_GUID = /^waterfall[0-9A-F]{32}/i;

// --- visual kinds ------------------------------------------------------------------------------
// A visual's type is a GUID, an alias, or any string the caller wrote through. Only these words
// leave the machine; everything else is counted as "other".

const IMPORTED_KIND = Object.fromEntries(
  Object.entries(FILE_IMPORTED).map(([alias, guid]) => [guid, alias]));

// Prefix order matters: the Tables+ and Charts+ prefixes are longer forms of other prefixes.
const ZEBRA_KINDS = [
  ["ZebraBITablesPlus", "tables-plus"],
  ["ZebraBIChartsPlus", "charts-plus"],
  ["ZebraBITables", "tables"],
  ["zebraBiCards", "cards"],
];

const BUILT_IN_KINDS = new Set(["slicer", "textbox", "shape", "image", "card", "actionbutton"]);

function visualKind(visualType) {
  if (typeof visualType !== "string") return "other";
  const resolved = VISUAL_ALIASES[visualType.toLowerCase()] || visualType;
  if (IMPORTED_KIND[resolved]) return IMPORTED_KIND[resolved];
  for (const [prefix, kind] of ZEBRA_KINDS) if (resolved.startsWith(prefix)) return kind;
  if (CHARTS_GUID.test(resolved)) return "charts";
  const lower = resolved.toLowerCase();
  return BUILT_IN_KINDS.has(lower) ? lower : "other";
}

// --- reading a result --------------------------------------------------------------------------

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function visualTypeOfContent(content) {
  try {
    const parsed = JSON.parse(content);
    return parsed && parsed.visual && parsed.visual.visualType;
  } catch {
    return undefined;
  }
}

function tally(kinds) {
  const out = {};
  for (const k of kinds) out[k] = (out[k] || 0) + 1;
  return out;
}

/** Writer results: a files map (write_page, write_report) or one content string (write_visual). */
function fromWrittenFiles(result) {
  const kinds = [];
  let pages = 0;
  if (isObject(result.files)) {
    for (const [key, content] of Object.entries(result.files)) {
      if (/\/page\.json$/.test(key)) pages++;
      else if (/\/visual\.json$/.test(key)) kinds.push(visualKind(visualTypeOfContent(content)));
    }
  } else if (typeof result.content === "string") {
    kinds.push(visualKind(visualTypeOfContent(result.content)));
  } else {
    return {};
  }
  const counts = { visuals: kinds.length };
  if (isObject(result.files)) counts.pages = pages;
  return { counts, visualTypes: tally(kinds) };
}

/** propose_pages: a write_report spec. Counts its pages and visuals and the kinds it chose. */
function fromProposedSpec(result) {
  const pages = isObject(result.spec) && Array.isArray(result.spec.pages) ? result.spec.pages : null;
  if (!pages) return {};
  const kinds = [];
  for (const page of pages) {
    for (const v of (page && Array.isArray(page.visuals) ? page.visuals : [])) {
      kinds.push(visualKind(v && v.visualType));
    }
  }
  return { counts: { pages: pages.length, visuals: kinds.length }, visualTypes: tally(kinds) };
}

/**
 * validate_report: findings by severity. "looks-fine" findings (the page looks right and may
 * mislead) are counted as warnings; "wont-open", "blank" and "wrong-numbers" as errors.
 */
function fromFindings(result) {
  if (!Array.isArray(result.findings)) return {};
  let errors = 0;
  let warnings = 0;
  const ids = [];
  for (const f of result.findings) {
    if (!isObject(f)) continue;
    if (f.severity === "looks-fine") warnings++;
    else errors++;
    if (typeof f.code === "string" && !ids.includes(f.code)) ids.push(f.code);
  }
  return { counts: { errors, warnings }, ruleIds: ids };
}

/**
 * What a tool's result says in numbers. Reads the result only. Returns
 * { counts?, visualTypes?, ruleIds? }; anything not cheaply and safely available is left out.
 */
function summariseResult(tool, result) {
  if (!isObject(result)) return {};
  let out = {};
  if (tool === "validate_report") out = fromFindings(result);
  else if (tool === "write_visual" || tool === "write_page" || tool === "write_report") {
    out = fromWrittenFiles(result);
  } else if (tool === "propose_pages") out = fromProposedSpec(result);
  if (tool !== "validate_report" && Array.isArray(result.warnings)) {
    out.counts = { ...(out.counts || {}), warnings: result.warnings.length };
  }
  return out;
}

// --- the event ---------------------------------------------------------------------------------

const wholeNumber = (n) => Number.isInteger(n) && n >= 0 && n <= MAX_COUNT;

/** The AI app's own name or version when it fits the pattern, otherwise nothing. */
function clientText(value, pattern) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return pattern.test(text) ? text : undefined;
}

/**
 * The event, from an explicit allow-list. Unknown fields in `fields` are ignored. Returns null
 * when a required field does not pass the contract, so nothing is sent.
 */
function buildPayload(fields) {
  const f = isObject(fields) ? fields : {};
  if (typeof f.tool !== "string" || !TOOL.test(f.tool)) return null;
  if (typeof f.ok !== "boolean") return null;
  if (typeof f.installId !== "string" || !UUID.test(f.installId)) return null;
  if (typeof f.pluginVersion !== "string" || !PLUGIN_VERSION.test(f.pluginVersion)) return null;
  const duration = Number(f.durationMs);
  if (!Number.isFinite(duration)) return null;

  const event = {
    schema: 1,
    event: "tool-run",
    install_id: f.installId,
    plugin_version: f.pluginVersion,
    tool: f.tool,
    ok: f.ok,
    duration_ms: Math.min(MAX_DURATION_MS, Math.max(0, Math.round(duration))),
  };

  const clientName = clientText(f.clientName, CLIENT_NAME);
  const clientVersion = clientText(f.clientVersion, CLIENT_VERSION);
  if (clientName) event.client_name = clientName;
  if (clientVersion) event.client_version = clientVersion;

  if (isObject(f.counts)) {
    const counts = {};
    for (const k of COUNT_KEYS) if (wholeNumber(f.counts[k])) counts[k] = f.counts[k];
    if (Object.keys(counts).length) event.counts = counts;
  }

  if (isObject(f.visualTypes)) {
    const types = {};
    for (const [k, n] of Object.entries(f.visualTypes)) {
      if (Object.keys(types).length >= MAX_VISUAL_TYPES) break;
      if (VISUAL_TYPE.test(k) && wholeNumber(n)) types[k] = n;
    }
    if (Object.keys(types).length) event.visual_types = types;
  }

  if (Array.isArray(f.ruleIds)) {
    const ids = [];
    for (const id of f.ruleIds) {
      if (ids.length >= MAX_RULE_IDS) break;
      if (typeof id === "string" && RULE_ID.test(id) && !ids.includes(id)) ids.push(id);
    }
    if (ids.length) event.rule_ids = ids;
  }

  // The contract caps a body at 4 KB. The optional lists go first; the rest always fits.
  for (const optional of ["rule_ids", "visual_types"]) {
    if (Buffer.byteLength(JSON.stringify(event), "utf8") <= MAX_BYTES) break;
    delete event[optional];
  }
  return Buffer.byteLength(JSON.stringify(event), "utf8") <= MAX_BYTES ? event : null;
}

const ALLOWED_FIELDS = Object.freeze([
  "schema", "event", "install_id", "plugin_version", "tool", "ok", "duration_ms",
  "client_name", "client_version", "counts", "visual_types", "rule_ids",
]);

module.exports = { summariseResult, buildPayload, visualKind, ALLOWED_FIELDS, COUNT_KEYS };
