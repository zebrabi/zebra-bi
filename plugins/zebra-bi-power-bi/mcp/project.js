// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * write_project: a complete Power BI project on disk from a folder of flat files.
 *
 * The other writers return file content for the agent host to save. A semantic model with its rows
 * embedded is too large and too exacting for that route: every table, every DATATABLE row, the
 * calendar and every measure would pass through the conversation twice, and each one is a place for
 * a hand-written fault. This module takes a source path and a small structured spec, and writes the
 * project itself:
 *
 *   <name>.pbip
 *   <name>.Report/definition.pbir
 *   <name>.Report/definition/report.json, version.json, pages/...        (pages through writeReport)
 *   <name>.SemanticModel/definition.pbism
 *   <name>.SemanticModel/definition/database.tmdl, model.tmdl, relationships.tmdl, tables/*.tmdl
 *
 * The write is deliberately narrow. The target folder must not exist or must be empty; no file is
 * ever overwritten and nothing is deleted. Everything is computed and checked in memory first, so a
 * refusal writes nothing. The data never comes back in the result: the caller gets the list of files
 * with their sizes, the model's shape, the assumptions the tool made, and the result of running the
 * validator and the profilers over what it wrote.
 *
 * Every piece of text in the model comes from a template here. There is no free-form DAX input, so
 * every table reference is single-quoted, every DATATABLE row holds constants only, every column of
 * a calculated table binds by inferred name, and indentation is fixed.
 *
 * This file holds the write itself and the tool. What it builds from is in three files, read in this
 * order: project-source.js (the source folder and its columns), project-model.js (the semantic
 * model) and project-report.js (the report).
 */

const fs = require("fs");
const path = require("path");
const wr = require("./writers.js");
const ps = require("./profile-source.js");
const prof = require("./profile.js");
const enc = require("./encoders.js");
const {
  LIMITS, COMPATIBILITY_LEVEL, CALENDAR, memberKey, RESERVED_TABLE_NAMES, DEVICE_NAMES, keyish,
  INPUT_KEYS, TABLE_KEYS, knownKeys, cleanName, uniqueName, tmdlName, splitRecords, readSource,
  isBlank, plainNumber,
} = require("./project-source.js");
const {
  modelTable, layout, TMDL_TYPE, tableText, calendarText, findColumn, resolveScenarios,
  resolveMetrics, buildMeasures, buildRelationships, relationshipsText,
} = require("./project-model.js");
const {
  pbipText, pbirText, pbismText, reportJsonText, isCustomVisualType, checkBindings, modelFromTexts,
  proposeSpec, applyReportingWindow, applyStatementOrder, resolveOrders, attachOrders,
} = require("./project-report.js");

const { EncodeError } = enc;
const need = (cond, msg) => { if (!cond) throw new EncodeError(msg); };

// --- writing --------------------------------------------------------------------------------

function checkOutPath(outPath) {
  need(typeof outPath === "string" && outPath.length, "outPath is required: the absolute path of a "
    + "folder that does not exist yet, or is empty, to hold the project.");
  need(path.isAbsolute(outPath), `outPath must be absolute, not '${outPath}'.`);
  if (fs.existsSync(outPath)) {
    const st = fs.statSync(outPath);
    need(st.isDirectory(), `outPath ${outPath} exists and is not a folder. This tool never overwrites a file.`);
    const inside = fs.readdirSync(outPath);
    need(!inside.length, `outPath ${outPath} is not empty (${inside.slice(0, 5).join(", ")}${inside.length > 5 ? ", ..." : ""}). `
      + "This tool writes only into a new or empty folder and never overwrites or deletes a file. "
      + "Choose a new folder.");
  }
}

/**
 * Writes every file, or stops at the first one that cannot be written and says exactly what is on
 * disk. Nothing written is removed again: the tool never deletes a file.
 */
function writeAll(outPath, files, deps = {}) {
  const written = [];
  let current = null;
  try {
    fs.mkdirSync(outPath, { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      current = rel;
      const abs = path.join(outPath, ...rel.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const buf = Buffer.from(content, "utf8");
      if (deps.beforeWrite) deps.beforeWrite(rel, abs, written.length);
      // `wx` fails if the file exists, so nothing is ever overwritten.
      fs.writeFileSync(abs, buf, { flag: "wx" });
      written.push({ path: rel, bytes: buf.length });
    }
  } catch (e) {
    return { failed: { path: current, error: e.code ? `${e.code}: ${e.message}` : String(e.message || e) }, written };
  }
  return { written };
}

/** Paths that would be one file on a case-insensitive file system, and names Windows refuses. */
function checkFileNames(files) {
  const seen = new Map();
  for (const rel of Object.keys(files)) {
    const k = rel.toLowerCase();
    need(!seen.has(k), `${seen.get(k)} and ${rel} differ only in case, so on Windows they are one file and `
      + "the second write would fail. Give the pages, visuals or tables names that differ in more than case.");
    seen.set(k, rel);
    for (const part of rel.split("/")) {
      need(!DEVICE_NAMES.test(part.replace(/\.[^.]*$/, "")), `${rel}: '${part}' is a name Windows reserves for a device. Choose another name.`);
    }
  }
}

// --- the tool ------------------------------------------------------------------------------

/** Refuses a model above the cell ceiling. `dates` per table: date columns, written as three cells. */
function checkCells(list) {
  const cells = list.reduce((s, { t, dates, extra = 0 }) => s + t.rows.length * (t.header.length + 2 * dates + extra), 0);
  need(cells <= LIMITS.cells, `The tables hold ${cells} cells as embedded rows, above the ${LIMITS.cells}-cell `
    + "ceiling for a model that opens reliably. Pass a keep-list of the columns you need (tables: "
    + "[{source, columns: [...]}]), skip tables you do not need (role: \"skip\"), or pre-aggregate the "
    + `source. Rows per table: ${list.map(({ t }) => `${t.file} ${t.rows.length} x ${t.header.length}`).join(", ")}.`);
}

function writeProject(args = {}, deps = {}) {
  need(args && typeof args === "object" && !Array.isArray(args), "write_project takes an object of arguments.");
  knownKeys(args, INPUT_KEYS, "write_project");
  const name = args.name;
  need(typeof name === "string" && /^[A-Za-z0-9_-]{1,60}$/.test(name),
    "name is required and becomes <name>.pbip, <name>.Report and <name>.SemanticModel, so it must be "
    + "1 to 60 letters, digits, underscores or hyphens.");
  checkOutPath(args.outPath);
  const outPath = path.resolve(args.outPath);
  need(args.source && typeof args.source === "object" && !Array.isArray(args.source),
    "source is required: {\"path\": \"<absolute path to a folder of flat files, or one file>\"}.");
  knownKeys(args.source, new Set(["path"]), "source");

  const overrides = args.tables === undefined ? [] : args.tables;
  need(Array.isArray(overrides), "tables must be an array of overrides.");
  for (const [i, o] of overrides.entries()) {
    need(o && typeof o === "object", `tables[${i}] must be an object.`);
    knownKeys(o, TABLE_KEYS, `tables[${i}]`);
    need(typeof o.source === "string" && o.source, `tables[${i}].source is required: the file name, or its name without the extension.`);
    if (o.role !== undefined) need(["fact", "dimension", "skip"].includes(o.role), `tables[${i}].role must be fact, dimension or skip.`);
    if (o.types !== undefined) need(o.types && typeof o.types === "object" && !Array.isArray(o.types), `tables[${i}].types must be a map of column to type.`);
    if (o.hidden !== undefined) need(Array.isArray(o.hidden), `tables[${i}].hidden must be an array of column names.`);
    if (o.columns !== undefined) need(Array.isArray(o.columns) && o.columns.length, `tables[${i}].columns must be a non-empty array of the columns to keep.`);
    if (o.name !== undefined) need(typeof o.name === "string" && cleanName(o.name, ""), `tables[${i}].name must be a non-empty string.`);
  }
  if (args.date !== undefined) {
    need(args.date && typeof args.date === "object", "date must be an object: {column, fiscalYearStartMonth}.");
    knownKeys(args.date, new Set(["column", "fiscalYearStartMonth"]), "date");
    if (args.date.fiscalYearStartMonth !== undefined) {
      need(Number.isInteger(args.date.fiscalYearStartMonth) && args.date.fiscalYearStartMonth >= 1
        && args.date.fiscalYearStartMonth <= 12, "date.fiscalYearStartMonth must be a whole number from 1 to 12.");
    }
  }
  need(args.pages === undefined || args.pages === "propose" || (args.pages && typeof args.pages === "object" && !Array.isArray(args.pages)),
    "pages must be a write_report spec ({pages: [...]}), the string \"propose\", or left out.");

  const assumptions = [];
  const src = readSource(args.source.path, overrides);

  // Keep-lists, then the profile on what is kept.
  for (const t of src.tables) {
    const keep = t.override && t.override.columns;
    if (keep) {
      const idx = keep.map((k) => {
        const i = t.header.findIndex((h) => h.toLowerCase() === String(k).toLowerCase());
        need(i >= 0, `tables[${t.stem}].columns names '${k}', which is not a column of ${t.file}. Columns: ${t.header.join(", ")}.`);
        return i;
      });
      t.header = idx.map((i) => t.header[i]);
      t.rows = t.rows.map((r) => idx.map((i) => (r[i] === undefined ? "" : r[i])));
    }
  }
  // The size ceiling, first on the plain cell count so a source far too large is refused before it
  // is profiled; again below once each date counts as its three parts. A file named like a date
  // table is left out of this first count, because a date table is set aside by default.
  checkCells(src.tables.filter((t) => !/date|calendar|period|time/i.test(t.stem)
    || (t.override && t.override.role)).map((t) => ({ t, dates: 0 })));
  for (const t of src.tables) {
    const columns = ps.profileColumns(t.header, t.rows);
    const keyColumn = ps.keyColumnOf(t.stem, columns);
    const rec = { table: t.stem, file: t.file, header: t.header, rows: t.rows, columns, keyColumn };
    rec.role = ps.classifyFile(t.stem, columns, t.rows);
    if (rec.role === "fact") rec.keyColumn = keyColumn && columns.find((c) => c.name === keyColumn && c.unique) ? keyColumn : null;
    if (t.override && t.override.role) rec.role = t.override.role;
    t.rec = rec;
  }

  // A table's own key (ProductKey on product) that another file carries is the one side of a
  // relationship, and a one side must hold each key once. profile_source only joins a unique key, so a
  // duplicate would otherwise drop the relationship in silence, or skip the table with the wrong reason.
  for (const d of src.tables) {
    const base = d.stem.replace(/^(dim|d_)/i, "").toLowerCase();
    for (const c of d.rec.columns) {
      if (c.unique || !/(key|id)$/i.test(c.name) || c.name.toLowerCase().replace(/[\s_]?(key|id)$/i, "") !== base) continue;
      const others = src.tables.filter((o) => o !== d && o.rec.columns.some((x) => x.name.toLowerCase() === c.name.toLowerCase()));
      if (!others.length) continue;
      const i = d.header.indexOf(c.name);
      const seen = new Map();
      let dup = null;
      for (const r of d.rows) {
        const v = String(r[i] === undefined ? "" : r[i]).trim();
        if (isBlank(v)) continue;
        seen.set(v, (seen.get(v) || 0) + 1);
        if (seen.get(v) === 2 && dup === null) dup = v;
      }
      if (dup === null) continue;
      need(false, `${d.file}: ${c.name} is the key ${others.map((o) => o.file).join(" and ")} ${others.length > 1 ? "relate" : "relates"} to, and it holds `
        + `'${dup}' ${seen.get(dup)} times. The one side of a relationship needs each key once; a duplicate loads and then `
        + `fails. De-duplicate the file, or skip it with tables: [{source: "${d.file}", role: "skip"}].`);
    }
  }

  // From a folder, a file becomes a table only when it is plausibly data: it reads as a fact, has a
  // date or an amount column, or joins another file in the folder. A headerless file with one column
  // never is. A file the caller names in `tables` is always loaded.
  if (src.isFolder) {
    const joins0 = ps.joinSignals(src.tables.map((t) => t.rec));
    for (const t of src.tables) {
      if (t.required) continue;
      const r = t.rec;
      const hasDate = r.columns.some((c) => c.type === "date");
      const hasAmount = r.columns.some((c) => (c.type === "integer" || c.type === "number") && !keyish(c.name));
      // A join as profile_source finds one, or a key column this file shares with another file where
      // one side holds each key once (a small fact can hold its keys once too).
      const joined = joins0.some((j) => j.fromTable === r.table || j.toTable === r.table)
        || src.tables.some((o) => o !== t && o.rec.columns.some((x) => /(key|id)$/i.test(x.name)
          && r.columns.some((c) => c.name.toLowerCase() === x.name.toLowerCase() && (c.unique || x.unique))));
      let reason = null;
      if (t.headerless && t.header.length === 1) reason = "one column and no header row, so not a table of data";
      else if (r.role === "date") reason = null;                       // set aside below, with its own note
      else if (r.role === "fact" || hasDate || hasAmount || joined) reason = null;
      else reason = `reads as ${r.role === "unknown" ? "neither a fact nor a dimension" : `a ${r.role} table`}, joins no other file, and has no date or amount column`;
      if (reason) { t.notData = true; src.skipped.push({ file: t.file, reason: `${reason}; name it in tables to load it` }); }
    }
    src.tables = src.tables.filter((t) => !t.notData);
    need(src.tables.length, `no file under ${args.source.path} reads as data: ${src.skipped.map((s) => `${s.file}: ${s.reason}`).join("; ")}.`);
  }
  for (const t of src.tables) {
    if (t.headerless) src.notes.push(`${t.file} has no header row, so its columns are named col1..col${t.header.length}.`);
  }

  // Calendar-like source tables are set aside by default: the model's own Calendar replaces them.
  for (const t of src.tables) {
    if (t.rec.role === "date") {
      t.dropped = true;
      assumptions.push(`${t.file} reads as a date table and is left out: the model's Calendar replaces it. Pass tables: [{source: "${t.stem}", role: "dimension"}] to keep it.`);
      src.skipped.push({ file: t.file, reason: "a date table; the model's Calendar replaces it. Pass it with role: \"dimension\" to keep it" });
    }
  }
  const kept = src.tables.filter((t) => !t.dropped);

  // The size ceiling, on the cells as written (each date is three), before any text is built.
  checkCells(kept.map((t) => ({ t, dates: t.rec.columns.filter((c) => c.type === "date").length })));

  // Model names: cleaned, reserved names renamed, unique.
  const tableNames = new Set([CALENDAR.toLowerCase()]);
  const models = [];
  for (const t of kept) {
    const wanted = cleanName(t.override && t.override.name ? t.override.name : t.stem, "Table");
    let n = wanted;
    if (RESERVED_TABLE_NAMES.has(n.toLowerCase())) {
      n = `${wanted} Data`;
      assumptions.push(`Table ${wanted} is named ${n}: '${wanted}' is a name Power BI or DAX reserves${wanted.toLowerCase() === "calendar" ? ", or the model's own calendar uses" : ""}.`);
    }
    n = uniqueName(n, tableNames);
    if (n !== t.stem && !RESERVED_TABLE_NAMES.has(wanted.toLowerCase())) assumptions.push(`${t.file} is the table ${n}.`);
    models.push(modelTable(t, n, assumptions));
  }
  for (const m of models) m.rec = src.tables.find((t) => t.stem === m.stem).rec;
  // The order input is checked here, against the loaded tables, so a refusal writes nothing.
  const orders = resolveOrders(args.order, models);

  // The fact the measures live on.
  let dateRef = args.date && args.date.column;
  let dateTableHint = null;
  if (typeof dateRef === "string") {
    const mm = /^(.+)\[(.+)\]$/.exec(dateRef);
    if (mm) dateTableHint = mm[1].replace(/^'|'$/g, "").toLowerCase();
  }
  let facts = models.filter((m) => m.rec.role === "fact");
  if (!facts.length) {
    // profile_source reads a small table with a scenario-like column as a scenario list, and a
    // table without keys as unknown. With no fact found, the largest table that has a date and a
    // number is the fact, and the assumption says so.
    const numeric = (m) => m.cols.some((c) => (c.kind === "integer" || c.kind === "number") && !keyish(c.source));
    const cand = models.filter((m) => !(m.override && m.override.role === "dimension") && numeric(m)
      && m.cols.some((c) => c.kind === "date")).sort((a, b) => b.rows.length - a.rows.length);
    if (cand.length) {
      cand[0].rec.role = "fact";
      facts = [cand[0]];
      assumptions.push(`${cand[0].file} is the fact table: it has dates and amounts. Pass tables: [{source, role: "fact"}] to choose another.`);
    }
  }
  let fact;
  if (dateTableHint) fact = models.find((m) => m.stem.toLowerCase() === dateTableHint || m.name.toLowerCase() === dateTableHint);
  if (!fact) fact = facts.slice().sort((a, b) => (b.cols.some((c) => c.kind === "date") - a.cols.some((c) => c.kind === "date")) || (b.rows.length - a.rows.length))[0];
  need(fact, "No table reads as a fact table (amounts beside dates or keys). Name it: tables: "
    + `[{source: "<file>", role: "fact"}]. Tables read: ${models.map((m) => `${m.file} (${m.rec.role})`).join(", ")}.`);
  if (facts.length > 1) assumptions.push(`Measures live on ${fact.name}; the other fact table(s) ${facts.filter((f) => f !== fact).map((f) => f.name).join(", ")} are loaded with no measures and no calendar relationship.`);

  // The date column and the calendar.
  let dateCol = null;
  if (dateRef !== undefined) {
    const c = findColumn(fact, String(dateRef), "date.column");
    need(c.kind === "date", `date.column ${fact.name}[${c.source}] is ${c.kind}, not a date.`);
    dateCol = c;
  } else {
    dateCol = fact.cols.find((c) => c.kind === "date") || null;
    if (dateCol) assumptions.push(`Date: ${fact.name}[${dateCol.name}] relates to the Calendar.`);
  }
  let dateInfo = null;
  if (dateCol) {
    const isos = fact.rows.map((r) => String(r[dateCol.index] || "").trim()).filter((v) => !isBlank(v))
      .map((v) => ps.toIsoDate(v, dateCol.dayFirst)).sort();
    need(isos.length, `${fact.name}[${dateCol.source}] holds no dates.`);
    const months = new Set(isos.map((d) => d.slice(0, 7))).size;
    dateInfo = { col: dateCol, first: isos[0], last: isos[isos.length - 1], months };
    if (dateCol.blanks) assumptions.push(`${dateCol.blanks} row(s) of ${fact.name} have no ${dateCol.name}; they count in every total and sit under no calendar date.`);
  } else {
    assumptions.push("No date column on the fact table, so there is no Calendar and no time intelligence.");
  }

  // A fact is never the one side of a relationship, even a small one whose keys happen to be unique:
  // the relationship would run backwards and the dimension would filter nothing.
  fact.rec.role = "fact";
  for (const m of models) if (m.rec.role === "fact") m.rec.keyColumn = null;
  const joins = ps.joinSignals(models.map((m) => m.rec));
  const sc = resolveScenarios(args.scenarios, fact, models, joins, dateInfo, assumptions);
  const metrics = resolveMetrics(args.metrics, fact, sc, assumptions);

  let fiscalStart = 1;
  if (dateInfo) {
    if (args.date && args.date.fiscalYearStartMonth !== undefined) fiscalStart = args.date.fiscalYearStartMonth;
    else {
      const fs_ = ps.fiscalSignal(src.tables.map((t) => t.rec));
      if (fs_ && fs_.startMonth && fs_.startMonth !== 1) {
        fiscalStart = fs_.startMonth;
        assumptions.push(`Fiscal year: starts in ${fs_.startMonthName}, read from ${fs_.table}[${fs_.column}]. Pass date.fiscalYearStartMonth to change it.`);
      }
    }
    if (fiscalStart !== 1) assumptions.push(`Fiscal Year is named by the calendar year in which it ends (the fiscal year that starts in month ${fiscalStart} of 2025 is Fiscal Year 2026); Fiscal Period 1 is month ${fiscalStart}.`);
    assumptions.push(`Calendar: ${dateInfo.first.slice(0, 4)}-01-01 to ${dateInfo.last}, the last date in ${fact.name}[${dateCol.name}].`);
  }

  // Coverage per scenario, so a variance over unequal windows is stated rather than discovered.
  if (sc.form === "long" && dateInfo) {
    for (const [v, code] of Object.entries(sc.members)) {
      const ds = fact.rows.filter((r) => memberKey(r[sc.column.index]) === memberKey(v))
        .map((r) => String(r[dateCol.index] || "").trim()).filter((x) => !isBlank(x))
        .map((x) => ps.toIsoDate(x, dateCol.dayFirst)).sort();
      if (ds.length) assumptions.push(`${code} (${v}) covers ${ds[0]} to ${ds[ds.length - 1]}; a variance compares like periods only where both scenarios have rows.`);
    }
  }

  fact.measures = buildMeasures(fact, metrics, sc, dateInfo, assumptions);
  if (sc.py === "timeIntelligence") {
    assumptions.push("PY measures read the same days one year earlier: each date of the prior year counts in its date one year later (the Calendar's Next year date column, TREATAS, with the calendar filter removed), and 29 February counts in 28 February. A period that stops mid-month is compared with the same days a year earlier, and the months of previous year add up to its year.");
  }
  const rels = buildRelationships(models, joins, fact, dateInfo, assumptions);
  if (orders.length) {
    attachOrders(orders, assumptions);
    checkCells(kept.map((t) => ({ t, dates: t.rec.columns.filter((c) => c.type === "date").length,
      extra: orders.filter((o) => o.mt.stem === t.stem).length })));
  }

  // Column and cell encodings the reader must know.
  const stats = { lineBreaks: 0 };
  for (const m of models) {
    for (const c of m.cols) {
      if (c.blanks && (c.kind === "integer" || c.kind === "number")) assumptions.push(`${m.name}[${c.name}]: ${c.blanks} blank cell(s) are written as 0, because an embedded row takes constants only. Sums are unchanged; counts and averages include them.`);
      if (c.blanks && c.kind === "text") assumptions.push(`${m.name}[${c.name}]: ${c.blanks} blank cell(s) are written as empty text.`);
    }
  }

  // The files.
  const R = `${name}.Report`, S = `${name}.SemanticModel`;
  const modelFiles = {};
  modelFiles[`${S}/definition/database.tmdl`] = `database\n\tcompatibilityLevel: ${COMPATIBILITY_LEVEL}\n`;
  const order = [...models.map((m) => m.name), ...(dateInfo ? [CALENDAR] : [])];
  modelFiles[`${S}/definition/model.tmdl`] = ["model Model", "\tculture: en-US",
    "\tdefaultPowerBIDataSourceVersion: powerBI_V3", "\tsourceQueryCulture: en-US", "",
    "\tdataAccessOptions", "\t\tlegacyRedirects", "\t\treturnErrorValuesAsNull", "",
    ...order.map((n) => `ref table ${tmdlName(n)}`), ""].join("\n");
  if (rels.length) modelFiles[`${S}/definition/relationships.tmdl`] = relationshipsText(rels);
  const fileNames = new Set();
  const tableFile = (n) => uniqueName(DEVICE_NAMES.test(n) ? `${n}_table` : n, fileNames);
  let datatableBytes = 0;
  const modelSummary = [];
  for (const m of models) {
    const lay = layout(m, assumptions);
    const text = tableText(m, lay, stats);
    datatableBytes += Buffer.byteLength(text, "utf8");
    m.fileRel = `${S}/definition/tables/${tableFile(m.name)}.tmdl`;
    modelFiles[m.fileRel] = text;
    m.lay = lay;
    modelSummary.push({ name: m.name, source: m.file, role: m.rec.role === "fact" ? "fact" : "dimension",
      rows: m.rows.length, columns: lay.dt.length + lay.added.length, measures: m.measures.map((x) => x.name) });
  }
  need(datatableBytes <= LIMITS.datatableBytes, `The tables come to ${datatableBytes} bytes of TMDL, above `
    + `the ${LIMITS.datatableBytes}-byte ceiling for a model that opens reliably. Pass a keep-list of the `
    + "columns you need (tables: [{source, columns: [...]}]), skip tables you do not need, or pre-aggregate the source.");
  if (dateInfo) {
    modelFiles[`${S}/definition/tables/${tableFile(CALENDAR)}.tmdl`] = calendarText({
      first: dateInfo.first, last: dateInfo.last, fiscalStart, pyDate: sc.py === "timeIntelligence" });
    modelSummary.push({ name: CALENDAR, source: null, role: "calendar", rows: null, columns: null, measures: [] });
  }
  if (stats.lineBreaks) assumptions.push(`${stats.lineBreaks} text cell(s) held a line break or a tab, written as a space: a DAX string constant in an embedded row has no line-break escape.`);

  // Pages.
  const model = modelFromTexts(modelFiles);
  const index = new Map();
  for (const t of model.tables) {
    index.set(t.name.toLowerCase(), {
      columns: new Set(t.columns.map((c) => c.name.toLowerCase())),
      measures: new Set(t.measures.map((x) => x.name.toLowerCase())),
    });
  }
  let spec;
  let rationale;
  let reportWindow = null;
  let sortedByValue = false;     // a proposed page sorts a category by value for want of an order
  if (args.pages === undefined) {
    spec = { pages: [{ name: "p1", displayName: "Page 1" }] };
    assumptions.push("Pages: one empty page, so the project opens. Pass pages as a write_report spec, or \"propose\".");
  } else if (args.pages === "propose") {
    const p = proposeSpec(model, fact, metrics, sc, rels, assumptions);
    if (p.error) {
      spec = { pages: [{ name: "p1", displayName: "Page 1" }] };
      assumptions.push(`Pages: none could be proposed, so the report has one empty page. propose_pages said: ${p.error}`);
    } else {
      spec = p.spec;
      rationale = p.rationale;
      // A sortByColumn changes the category's table file, which is rebuilt before anything is written.
      const ordered = applyStatementOrder(spec, models, assumptions);
      for (const m of ordered.touched) modelFiles[m.fileRel] = tableText(m, m.lay, { lineBreaks: 0 });
      sortedByValue = ordered.byValue;
      reportWindow = applyReportingWindow(spec, fact, sc, dateInfo, fiscalStart, assumptions);
    }
  } else {
    spec = args.pages;
    const problems = checkBindings(spec, index);
    need(!problems.length, `pages binds fields the written model does not have, which renders `
      + `"Something's wrong with one or more fields": ${problems.slice(0, 8).join("; ")}. Measures are named `
      + `'<metric> AC', '<metric> PL' and so on; tables and columns as the model lists them: `
      + modelSummary.map((t) => t.name).join(", ") + ".");
  }
  need(!spec.existingReportPath, "pages.existingReportPath does not apply: write_project creates a new report.");
  const rep = wr.writeReport(spec);
  const customVisuals = [...new Set(Object.entries(rep.files)
    .filter(([p]) => p.endsWith("/visual.json"))
    .map(([, c]) => JSON.parse(c).visual && JSON.parse(c).visual.visualType)
    .filter(isCustomVisualType))].sort();

  const files = {};
  files[`${name}.pbip`] = pbipText(name);
  files[`${R}/definition.pbir`] = pbirText(name);
  files[`${R}/definition/report.json`] = reportJsonText(customVisuals);
  for (const [p, c] of Object.entries(rep.files)) files[`${R}/${p}`] = c;
  files[`${S}/definition.pbism`] = pbismText();
  Object.assign(files, modelFiles);

  // The path limit, on the deepest file, before anything is written.
  const longest = Object.keys(files).map((p) => path.join(outPath, ...p.split("/")))
    .sort((a, b) => b.length - a.length)[0];
  need(longest.length <= LIMITS.pathLength, `The deepest file would be ${longest.length} characters long `
    + `(${longest}), above the ${LIMITS.pathLength}-character limit past which Windows tools and Power BI `
    + "Desktop's Save As fail. Choose a shorter outPath or name.");
  checkFileNames(files);

  // The folder is checked again just before the first write: something else may have written into
  // it while the project was being built.
  if (deps.beforeFinalCheck) deps.beforeFinalCheck(outPath);
  checkOutPath(outPath);
  const w = writeAll(outPath, files, deps);
  if (w.failed) {
    return {
      ok: false,
      incomplete: true,
      outPath,
      error: `Writing ${w.failed.path} failed (${w.failed.error}), so the project in ${outPath} is INCOMPLETE `
        + `and will not open: ${w.written.length} of ${Object.keys(files).length} file(s) were written before it. `
        + "Nothing was deleted; the files listed under written are on disk. Write the project again into a new, "
        + "empty folder, and remove the incomplete folder yourself if you do not need it.",
      written: w.written,
      notWritten: Object.keys(files).filter((p) => !w.written.some((x) => x.path === p)),
    };
  }
  const written = w.written;

  // Self-check: the validator, then an independent read-back of what is on disk.
  const validateReport = deps.validateReport || require("./server.js").validateReport;
  const resolveProject = deps.resolveProject || require("./server.js").resolveProject;
  const v = validateReport({ projectPath: outPath });
  const findings = v.ok ? v.findings.slice() : [{ code: "validation-did-not-run", severity: "wont-open", location: outPath, message: v.error }];
  const back = prof.profileProject(resolveProject(outPath));
  const readBack = [];
  if (!back.ok) {
    findings.push({ code: "read-back-failed", severity: "wont-open", location: outPath, message: back.error });
  } else {
    for (const m of models) {
      const t = back.tables.find((x) => x.name === m.name);
      const want = [...m.lay.dt.map((d) => (d.part !== undefined ? "int64" : TMDL_TYPE[d.col.kind])),
        ...m.lay.added.map(() => "dateTime")];
      const got = t ? t.columns.map((c) => c.dataType) : [];
      const ok = t && t.rowCount === m.rows.length && JSON.stringify(got) === JSON.stringify(want);
      readBack.push({ table: m.name, rowsWritten: m.rows.length, rowsRead: t ? t.rowCount : null, ok: Boolean(ok) });
      if (!ok) {
        findings.push({ code: "read-back-mismatch", severity: "wrong-numbers", location: m.name,
          message: `The written table reads back as ${t ? `${t.rowCount} row(s) with column types ${got.join(", ")}` : "absent"}; `
            + `${m.rows.length} row(s) with ${want.join(", ")} were written.` });
      }
    }
  }
  const sev = (s) => findings.filter((f) => f.severity === s).length;

  return {
    ok: true,
    outPath,
    files: written,
    model: {
      tables: modelSummary,
      measures: fact.measures.map((m) => `${fact.name}[${m.name}]`),
      relationships: rels.map((r) => `${r.fromTable}[${r.fromColumn}] -> ${r.toTable}[${r.toColumn}]${r.active ? "" : " (inactive)"}`),
    },
    assumptions: [`Loaded as tables: ${models.map((m) => (m.name === m.stem ? m.file : `${m.file} as ${m.name}`)).join(", ")}.`,
      ...(src.skipped.length ? [`Not loaded: ${src.skipped.map((s) => s.file).join(", ")} (reasons under skipped).`] : []),
      ...src.notes, ...assumptions],
    skipped: src.skipped,
    ...(rationale ? { pageRationale: rationale } : {}),
    ...(reportWindow ? { period: { field: `${CALENDAR}[YearMonth]`, months: reportWindow.months, label: reportWindow.label } } : {}),
    ...(rep.warnings ? { warnings: rep.warnings } : {}),
    validation: {
      rulesRun: v.ok ? v.rulesRun : 0,
      wontOpen: sev("wont-open"), blank: sev("blank"),
      findings,
      readBack,
    },
    notChecked: [
      ...(v.ok ? v.notChecked : []),
      "Whether Power BI Desktop opens the project, computes every embedded table and draws the pages. Only a cold open, a refresh and a screenshot show that.",
    ],
    next: [
      `This project has not been rendered. Open ${name}.pbip in Power BI Desktop, refresh, and look at every page before you hand it over.`,
      "A changed model opens empty until refreshed and saved: after any change to the model, refresh in Power BI Desktop and save before the project is opened again or handed over.",
      ...(sev("wont-open") || sev("blank") ? ["Fix every wont-open and blank finding in validation before opening the project."] : []),
      ...(!sortedByValue ? [] : ["If the rows of a statement (a P&L, a cash flow) must keep a fixed order, write the project again into a new, empty folder "
        + "with order; this tool never edits a project it wrote, so measures added since with write_measures and any hand edits are "
        + "not carried over and must be added again. Do not add an order column by hand: a calculated order column that reads the "
        + "column it sorts is refused by Power BI as a circular dependency."]),
    ],
  };
}

module.exports = { writeProject, LIMITS, cleanName, plainNumber, splitRecords, isCustomVisualType };
