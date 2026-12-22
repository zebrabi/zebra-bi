// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * write_project, reading the source folder: the limits and fixed values, names, the delimited-file reader, column typing and the constants of a DATATABLE row.
 * project.js holds the tool and describes the whole write.
 */

const fs = require("fs");
const path = require("path");
const ps = require("./profile-source.js");
const enc = require("./encoders.js");

const { EncodeError } = enc;
const need = (cond, msg) => { if (!cond) throw new EncodeError(msg); };

// --- limits and fixed values ----------------------------------------------------------------

/**
 * The size ceiling. The largest embedded tables the authoring references record as opening and
 * refreshing are 39,409 rows by 5 columns and 18,760 rows by 15 columns, both about 1.1 MB of
 * DATATABLE text. The ceiling sits above both and below anything not yet measured.
 */
const LIMITS = Object.freeze({
  cells: 300000,
  datatableBytes: 2 * 1024 * 1024,
  sourceFileBytes: 64 * 1024 * 1024,
  pathLength: 240,
});

// 1600 opens on older Desktop builds, and a higher level refuses to open there; a project handed to
// someone else should open on their Desktop. Desktop raises the level in memory when it opens.
const COMPATIBILITY_LEVEL = 1600;
const BASE_THEME = "CY23SU08";
const CALENDAR = "Calendar";

const SCHEMA_URL = {
  pbip: "https://developer.microsoft.com/json-schemas/fabric/pbip/pbipProperties/1.0.0/schema.json",
  pbir: "https://developer.microsoft.com/json-schemas/fabric/item/report/definitionProperties/2.0.0/schema.json",
  report: "https://developer.microsoft.com/json-schemas/fabric/item/report/definition/report/3.0.0/schema.json",
  pbism: "https://developer.microsoft.com/json-schemas/fabric/item/semanticModel/definitionProperties/1.0.0/schema.json",
};

const CODES = ["AC", "PL", "FC", "PY"];
const CODE_NAMES = [
  [/^(ac|act|actual|actuals)$/i, "AC"],
  [/^(pl|plan|budget|bu|bud|target)$/i, "PL"],
  [/^(fc|forecast|outlook|estimate|fcst)$/i, "FC"],
  [/^(py|prior ?year|previous ?year|ly|last ?year)$/i, "PY"],
];
/** A scenario value as the measure's filter compares it: trimmed, and without case. */
const memberKey = (v) => String(v === undefined || v === null ? "" : v).trim().toLowerCase();
const codeOf = (label) => {
  const s = String(label).trim();
  for (const [re, code] of CODE_NAMES) if (re.test(s)) return code;
  return null;
};

/** Table names that load and then break, or do not load at all; and the calendar this tool owns. */
const RESERVED_TABLE_NAMES = new Set(["measures", "measure", "goal", "calculations", "kpi", "calendar"]);
/** File names Windows refuses whatever their extension. */
const DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** The words of a column name: split on separators and on camelCase, lower-cased. */
const words = (s) => String(s).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9%]+/).filter(Boolean);
// A column whose name says it is not an additive amount is not summed by default. Matched on whole
// words, so "generation" is not read as "ratio".
const NOT_ADDITIVE_WORDS = new Set(["rate", "rates", "ratio", "percent", "percentage", "pct", "%", "share",
  "price", "average", "avg", "mean", "index", "score", "rank", "level", "age"]);
const notAdditive = (s) => words(s).some((w) => NOT_ADDITIVE_WORDS.has(w) || w.includes("%"));
const DATE_PART = /^(year|yr|month|month ?no|month ?num(ber)?|day|week|quarter|qtr|period|fy|fiscal.*|calendar ?year|semester)$/i;
const KEY_WORDS = new Set(["key", "id", "code", "no", "nr", "number"]);
const keyish = (s) => { const w = words(s); return w.length > 0 && KEY_WORDS.has(w[w.length - 1]); };
const AMOUNT_HINT = /amount|value|sales|revenue|cost|expense|qty|quantity|units|count|total|net|gross|profit|generation|volume|spend|income|balance|budget|actual|forecast/i;

const INPUT_KEYS = new Set(["name", "outPath", "source", "tables", "date", "scenarios", "metrics", "order", "pages"]);
const ORDER_KEYS = new Set(["column", "values"]);
const TABLE_KEYS = new Set(["source", "name", "role", "types", "hidden", "columns"]);
const SCENARIO_KEYS = new Set(["form", "column", "members", "columns", "py"]);
const METRIC_KEYS = new Set(["name", "column", "columns", "agg", "format", "numerator", "denominator"]);

function knownKeys(obj, allowed, what) {
  const unknown = Object.keys(obj).filter((k) => !allowed.has(k) && obj[k] !== undefined);
  need(!unknown.length, `unknown ${what} field(s): ${unknown.join(", ")}. Known fields: `
    + `${[...allowed].join(", ")}. A field this tool does not read would be silently ignored.`);
}

// --- names ---------------------------------------------------------------------------------

/**
 * One deterministic rule for every table and column name taken from a source. Characters that need
 * escaping in TMDL, in a DAX string, in a DAX bracket or in a Windows file name become a space;
 * runs of space collapse. Letters and digits of any script are kept.
 */
function cleanName(raw, fallback) {
  const s = String(raw == null ? "" : raw)
    .replace(/[\u0000-\u001f\u007f﻿.'"`\[\]{}=:;,\/\\|<>?*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s || fallback;
}

/** Makes `name` unique against `taken` (lower-cased keys), case-insensitively, as DAX compares. */
function uniqueName(name, taken) {
  let n = name, i = 2;
  while (taken.has(n.toLowerCase())) n = `${name} ${i++}`;
  taken.add(n.toLowerCase());
  return n;
}

/** A TMDL object name: bare when it is a plain identifier, single-quoted otherwise. */
const tmdlName = (n) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) ? n : `'${n.replace(/'/g, "''")}'`);
/** A DAX table reference, always quoted. */
const daxTable = (n) => `'${n.replace(/'/g, "''")}'`;
/** A DAX column or measure reference body. */
const daxBracket = (n) => `[${n.replace(/]/g, "]]")}]`;
const daxCol = (t, c) => `${daxTable(t)}${daxBracket(c)}`;
/** A DAX string literal. */
const daxString = (s) => `"${String(s).replace(/"/g, "\"\"")}"`;

// --- reading the source ---------------------------------------------------------------------

/**
 * Splits delimited text into records, honouring double quotes, so a quoted cell may hold a line
 * break. `profile_source` reads line by line, which is right for a profile and wrong for a writer:
 * a quoted line break would split one row into two and shift every column after it.
 */
function splitRecords(raw) {
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\"") { q = !q; cur += ch; continue; }
    if (ch === "\n" && !q) { out.push(cur.endsWith("\r") ? cur.slice(0, -1) : cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur.length) out.push(cur.endsWith("\r") ? cur.slice(0, -1) : cur);
  return out.filter((r) => r.length);
}

function readDelimited(file, notes) {
  let raw = fs.readFileSync(file, "utf8");
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const records = splitRecords(raw);
  if (!records.length) return { header: [], rows: [] };
  const delimiter = ps.sniffDelimiter(records.slice(0, Math.min(25, records.length)));
  const first = ps.splitLine(records[0], delimiter);
  // The same header test profile_source applies, so both tools agree on what a header is.
  const headerless = first.every((c) => c === "" || ps.NUM_RE.test(c) || ps.toIsoDate(c, false))
    || new Set(first).size !== first.length;
  const header = headerless ? first.map((_, i) => `col${i + 1}`) : first.map((h) => h.trim());
  const rows = [];
  let padded = 0;
  for (let i = headerless ? 0 : 1; i < records.length; i++) {
    const r = ps.splitLine(records[i], delimiter);
    if (r.length === 1 && r[0].trim() === "") continue;
    if (r.length !== header.length) {
      need(!/\n/.test(records[i]) && r.length < header.length,
        `${path.basename(file)}: record ${i + 1} has ${r.length} field(s) and the header has `
        + `${header.length}. ${/\n/.test(records[i]) ? "A double quote that is never closed makes the "
        + "rest of the file one record. " : ""}Fix the file so every row has the header's field `
        + "count; the tool does not guess which field moved.");
      while (r.length < header.length) r.push("");
      padded++;
    }
    rows.push(r);
  }
  if (padded) notes.push(`${path.basename(file)}: ${padded} row(s) had fewer fields than the header; the missing trailing fields were read as blank.`);
  return { header, rows, delimiter, headerless };
}

function readSource(root, overrides) {
  need(typeof root === "string" && root.length, "source.path is required: an absolute path to a "
    + "folder of flat files (CSV, TSV, pipe or semicolon text, or JSON arrays) or to one file.");
  need(path.isAbsolute(root), `source.path must be absolute, not '${root}'.`);
  need(fs.existsSync(root), `source.path ${root} does not exist.`);
  const isFolder = fs.statSync(root).isDirectory();
  const files = ps.listFiles(root);
  need(files.length, `no .csv, .txt, .tsv, .psv or .json file was found under ${root}.`);
  const notes = [];
  const tables = [];
  // Every file that is not loaded, with the reason. Nothing is left out in silence.
  const skipped = [];
  // A file is named by its path below source.path, so two files with one name stay apart.
  const relOf = (f) => (isFolder ? path.relative(root, f).split(path.sep).join("/") : path.basename(f));
  const skip = (file, reason) => skipped.push({ file: relOf(file), reason });
  for (const o of overrides) {
    const hits = files.filter((f) => sameSource(o.source, f, relOf(f)));
    need(hits.length, `tables: no source file matches '${o.source}'. Files read: ${files.map(relOf).join(", ")}`);
    need(hits.length === 1, `tables: '${o.source}' matches ${hits.length} files (${hits.map(relOf).join(", ")}). `
      + "Name the file by its path below source.path, for example \"archive/sales.csv\".");
  }
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    const stem = path.basename(file, ext);
    const ov = overrides.find((o) => sameSource(o.source, file, relOf(file)));
    if (ov && ov.role === "skip") { skip(file, "skipped as asked (role: skip)"); continue; }
    // A file the caller named, or the one file source.path points at, must load or refuse; any other
    // file in a folder that cannot be read as a table is skipped with the reason.
    const required = Boolean(ov) || !isFolder;
    if (/^\.(xlsx|xls|xlsb|parquet|pbix|accdb)$/.test(ext)) {
      need(!required, `${path.basename(file)} is a binary file; export it to CSV.`);
      skip(file, "a binary file; export it to CSV to include it");
      continue;
    }
    const size = fs.statSync(file).size;
    need(size <= LIMITS.sourceFileBytes,
      `${path.basename(file)} is ${size} bytes, above the ${LIMITS.sourceFileBytes}-byte source limit, `
      + "and its rows could not fit under the model's size ceiling anyway. Pre-aggregate it, or point "
      + "source.path at the files you need and skip this one with tables: [{source, role: \"skip\"}].");
    let t;
    if (ext === ".json") {
      // JSON numbers are read as doubles, so an integer beyond 2^53 would change its last digits.
      const outsideStrings = fs.readFileSync(file, "utf8").replace(/"(?:[^"\\]|\\.)*"/g, "\"\"");
      const big = (outsideStrings.match(/-?\d{16,}(?![\d.eE])/g) || []).find((d) => BigInt(d.replace("-", "")) > BigInt(Number.MAX_SAFE_INTEGER));
      if (big) {
        const why = `holds the integer ${big}, beyond 2^53, which JSON parsing would change; export such numbers as strings, or the file as CSV`;
        need(!required, `${relOf(file)} ${why}.`);
        skip(file, why);
        continue;
      }
      t = ps.readJsonTable(file);
      if (t.unreadable) {
        need(!required, `${path.basename(file)} was not read: ${t.unreadable}.`);
        skip(file, `not a table: ${t.unreadable}`);
        continue;
      }
    } else {
      try { t = readDelimited(file, notes); } catch (e) {
        if (required) throw e;
        skip(file, `not readable as a table: ${e.message}`);
        continue;
      }
    }
    if (!t.rows.length) { skip(file, "no data rows"); continue; }
    tables.push({ file: relOf(file), stem, header: t.header, rows: t.rows, override: ov || null,
      headerless: Boolean(t.headerless), required });
  }
  // Two files with one name would share one table's profile and joins; refused, never merged.
  const byStem = new Map();
  for (const t of tables) {
    const k = t.stem.toLowerCase();
    need(!byStem.has(k), `${byStem.get(k)} and ${t.file} have the same name, so they would be one table. `
      + `Skip one with tables: [{source: "${t.file}", role: "skip"}], rename one, or point source.path at one folder.`);
    byStem.set(k, t.file);
  }
  need(tables.length, `nothing readable was found under ${root}.${skipped.length ? ` ${skipped.map((s) => `${s.file}: ${s.reason}`).join("; ")}` : ""}`);
  return { tables, notes, skipped, isFolder };
}

/** An override names a file by its path below source.path, its file name, or its name without extension. */
function sameSource(name, file, rel) {
  if (typeof name !== "string") return false;
  const n = name.replace(/\\/g, "/").toLowerCase();
  if (rel && n === rel.toLowerCase()) return true;
  const b = path.basename(file).toLowerCase();
  return n === b || n === path.basename(file, path.extname(file)).toLowerCase();
}

// --- column typing --------------------------------------------------------------------------

const DECIMAL_COMMA = /^[+-]?(\d{1,3}(\.\d{3})+|\d+),\d+$|^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/;
const LEADING_ZERO = /^[+-]?0\d+$/;
const TIME_PART = /[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?Z?$/;
const SLASH_DMY = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const isBlank = (v) => v === "" || v.toUpperCase() === "NULL" || v === "NaN";

/**
 * Decides one column's kind (text, integer, number, date) from its values, and refuses a column
 * whose values would be changed or lost by any kind it could be given. The profile's type is a 98%
 * vote, which is right for describing a file and wrong for writing one: the other 2% would be lost.
 */
function decideKind(table, colName, values, profileType, forced, assumptions) {
  const where = `${table}[${colName}]`;
  const filled = values.filter((v) => !isBlank(v));
  const blanks = values.length - filled.length;
  const firstBad = (test) => filled.find((v) => !test(v));
  const forcedNote = `, or pass tables: [{source: "${table}", types: {"${colName}": "text"}}] to load it as text`;

  if (forced) {
    need(["text", "integer", "number", "date"].includes(forced),
      `${where}: type '${forced}' is not one of text, integer, number, date.`);
    if (forced === "text") return { kind: "text", blanks };
    if (forced === "integer") {
      const bad = firstBad((v) => ps.INT_RE.test(v));
      need(bad === undefined, `${where} was given type integer but holds '${bad}'.`);
      return { kind: "integer", blanks };
    }
    if (forced === "number") {
      const bad = firstBad((v) => ps.NUM_RE.test(v));
      need(bad === undefined, `${where} was given type number but holds '${bad}'.`);
      return { kind: "number", blanks };
    }
    return dateKind(where, filled, blanks, assumptions, values);
  }

  if (!filled.length) return { kind: "text", blanks };

  if (profileType === "date") return dateKind(where, filled, blanks, assumptions, values);
  if (profileType === "integer" || profileType === "dateKey" || profileType === "number") {
    const bad = firstBad((v) => ps.NUM_RE.test(v));
    need(bad === undefined, `${where} is a mixed-type column: mostly numbers, but it also holds `
      + `'${bad}'. Clean the source${forcedNote}.`);
    if (profileType !== "number" && filled.some((v) => LEADING_ZERO.test(v))) {
      assumptions.push(`${where} holds values with leading zeros (such as '${filled.find((v) => LEADING_ZERO.test(v))}'), so it is kept as text.`);
      return { kind: "text", blanks };
    }
    // The profile calls a column integer (or a yyyymmdd key) from most of its values; one decimal
    // among them would be written into an INTEGER column, so the column is loaded as a number.
    const fraction = profileType !== "number" ? firstBad((v) => ps.INT_RE.test(v)) : undefined;
    if (fraction !== undefined) {
      assumptions.push(`${where} holds a value that is not a whole number ('${fraction}'), so it is loaded as a decimal number.`);
      return { kind: "number", blanks };
    }
    if (profileType !== "number" && filled.some((v) => v.replace(/^[+-]/, "").length > 18)) {
      assumptions.push(`${where} holds integers longer than 18 digits, so it is kept as text.`);
      return { kind: "text", blanks };
    }
    return { kind: profileType === "number" ? "number" : "integer", blanks };
  }

  // A text column. Three shapes in it would be silently wrong as text or as a number, so they are
  // refused with the column named.
  const share = (test) => filled.filter(test).length / filled.length;
  if (share((v) => DECIMAL_COMMA.test(v)) >= 0.8) {
    need(false, `${where} holds numbers written with a comma (such as '${filled.find((v) => DECIMAL_COMMA.test(v))}'), `
      + "which is either a decimal comma or a thousands separator and cannot be read safely. "
      + `Export the file with '.' as the decimal separator and no thousands separator${forcedNote}.`);
  }
  if (share((v) => ps.NUM_RE.test(v)) >= 0.8) {
    need(false, `${where} is a mixed-type column: mostly numbers, but it also holds `
      + `'${filled.find((v) => !ps.NUM_RE.test(v))}'. Clean the source${forcedNote}.`);
  }
  if (share((v) => ps.toIsoDate(v.trim(), false) !== null) >= 0.8) {
    need(false, `${where} is mostly dates, but '${filled.find((v) => ps.toIsoDate(v.trim(), false) === null)}' `
      + `is not a date this tool can read (ISO yyyy-mm-dd, yyyy/mm/dd, or a slash form with a four-digit year)${forcedNote}.`);
  }
  return { kind: "text", blanks };
}

function dateKind(where, filled, blanks, assumptions, rowsOf = filled) {
  // Day-first or month-first, decided from the whole column the way profile_source does, and
  // refused when the column gives no evidence either way or evidence both ways.
  let dayFirst = 0, monthFirst = 0, slash = 0;
  for (const v of filled) {
    const m = SLASH_DMY.exec(v);
    if (!m) continue;
    slash++;
    if (+m[1] > 12) dayFirst++;
    if (+m[2] > 12) monthFirst++;
  }
  need(!(dayFirst && monthFirst), `${where} mixes day-first and month-first slash dates. Export the `
    + "dates as ISO yyyy-mm-dd.");
  need(!(slash && !dayFirst && !monthFirst), `${where} holds slash dates whose day and month are all `
    + "12 or less, so the order cannot be told apart. Export the dates as ISO yyyy-mm-dd.");
  const df = dayFirst > 0;
  const bad = filled.find((v) => ps.toIsoDate(v, df) === null);
  const row = bad === undefined ? -1 : rowsOf.indexOf(bad) + 1;
  need(bad === undefined, `${where} is a date column, but '${bad}' (data row ${row}) is not a date this tool can read, or is a day past the end of its month `
    + "(ISO yyyy-mm-dd, yyyy/mm/dd, or a slash form with a four-digit year). Fix the value, or pass "
    + `types: {"${where.replace(/^.*\[|\]$/g, "")}": "text"} to load the column as text.`);
  const timed = filled.find((v) => {
    const m = TIME_PART.exec(v);
    return m && (+m[1] || +m[2] || +(m[3] || 0) || +(m[4] || 0));
  });
  if (timed) assumptions.push(`${where} carries a time of day (such as '${timed}'); only the date is kept.`);
  if (slash) assumptions.push(`${where} is read ${df ? "day-first" : "month-first"} (${df ? "d/m/yyyy" : "m/d/yyyy"}), from values whose ${df ? "first" : "second"} part is above 12.`);
  return { kind: "date", blanks, dayFirst: df };
}

// --- constants in DATATABLE rows -------------------------------------------------------------

/** A number from the source, as a culture-invariant DAX constant, digits kept exactly. */
function plainNumber(s) {
  let t = s.trim().replace(/^\+/, "");
  // Power BI holds a number as a double. Past its range the constant would be a different number, and
  // expanding a huge exponent digit by digit would build a string of that many characters, or throw.
  need(Number.isFinite(Number(t)), `'${s.trim()}' is too large to be a number in Power BI (beyond about 1.8e308). Fix the value in the source, or load the column as text.`);
  const m = /^(-?)(\d*)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(t);
  if (m) {
    const digits = (m[2] || "") + (m[3] || "");
    if (!/[1-9]/.test(digits)) return "0";
    need(Number(t) !== 0, `'${s.trim()}' is too small to be a number in Power BI (it would read as 0). Fix the value in the source, or load the column as text.`);
    const point = (m[2] || "").length + Number(m[4]);
    let intPart, frac;
    if (point <= 0) { intPart = "0"; frac = "0".repeat(-point) + digits; }
    else if (point >= digits.length) { intPart = digits + "0".repeat(point - digits.length); frac = ""; }
    else { intPart = digits.slice(0, point); frac = digits.slice(point); }
    intPart = intPart.replace(/^0+(?=\d)/, "");
    frac = frac.replace(/0+$/, "");
    t = `${m[1]}${intPart}${frac ? `.${frac}` : ""}`;
  } else {
    if (/^-?\./.test(t)) t = t.replace(/^(-?)\./, "$10.");
    t = t.replace(/\.$/, "");
    t = t.replace(/^(-?)0+(?=\d)/, "$1");
  }
  if (/^-0(\.0*)?$/.test(t)) t = "0";
  return t;
}

/** Text as a DAX string constant. Line breaks and tabs become one space each; see assumptions. */
function textConstant(v, stats) {
  let s = v.replace(/﻿/g, "");
  if (/[\r\n\t]/.test(s)) { stats.lineBreaks++; s = s.replace(/\r\n|[\r\n\t]/g, " "); }
  return daxString(s);
}

/**
 * A cell as a member of its column: as the embedded row writes it (textConstant drops a byte-order
 * mark and writes a line break or tab as one space), then as Power BI compares text (trimmed, without
 * case, and in one Unicode normal form, so "Stroški" typed precomposed and decomposed is one member).
 * A blank is "".
 */
function orderKey(v) {
  const raw = String(v === undefined || v === null ? "" : v).trim();
  return isBlank(raw) ? "" : memberKey(raw.replace(/﻿/g, "").replace(/\r\n|[\r\n\t]/g, " ").normalize("NFC"));
}

module.exports = {
  LIMITS, COMPATIBILITY_LEVEL, BASE_THEME, CALENDAR, SCHEMA_URL, CODES, memberKey, codeOf,
  RESERVED_TABLE_NAMES, DEVICE_NAMES, words, notAdditive, DATE_PART, keyish, AMOUNT_HINT,
  INPUT_KEYS, ORDER_KEYS, TABLE_KEYS, SCENARIO_KEYS, METRIC_KEYS, knownKeys, cleanName, uniqueName,
  tmdlName, daxTable, daxBracket, daxCol, daxString, splitRecords, readSource, isBlank, decideKind,
  plainNumber, textConstant, orderKey,
};
