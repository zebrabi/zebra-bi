// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * write_project, the report: the project's small files, the proposed pages, the reporting window and the order of statement rows.
 * project.js holds the tool and describes the whole write.
 */

const wr = require("./writers.js");
const ps = require("./profile-source.js");
const prof = require("./profile.js");
const propose = require("./propose.js");
const tmdl = require("./tmdl.js");
const enc = require("./encoders.js");
const {
  BASE_THEME, CALENDAR, SCHEMA_URL, memberKey, words, ORDER_KEYS, knownKeys, uniqueName, isBlank,
  orderKey,
} = require("./project-source.js");

const { EncodeError } = enc;
const need = (cond, msg) => { if (!cond) throw new EncodeError(msg); };

// --- the report -----------------------------------------------------------------------------

function pbipText(name) {
  return wr.serialise({ $schema: SCHEMA_URL.pbip, version: "1.0",
    artifacts: [{ report: { path: `${name}.Report` } }], settings: { enableAutoRecovery: true } });
}
function pbirText(name) {
  return wr.serialise({ $schema: SCHEMA_URL.pbir, version: "4.0",
    datasetReference: { byPath: { path: `../${name}.SemanticModel` } } });
}
function pbismText() {
  return wr.serialise({ $schema: SCHEMA_URL.pbism, version: "4.2", settings: {} });
}
/** report.json with publicCustomVisuals taken from the visual types the written pages use. */
function reportJsonText(customVisuals) {
  const r = {
    $schema: SCHEMA_URL.report,
    themeCollection: { baseTheme: { name: BASE_THEME,
      reportVersionAtImport: { visual: "2.11.0", page: "2.1.0", report: "3.0.0" }, type: "SharedResources" } },
  };
  if (customVisuals.length) r.publicCustomVisuals = customVisuals;
  return wr.serialise(r);
}
/** A custom visual's type ends in a 32-digit hex id; built-in types (textbox, slicer) do not. */
const isCustomVisualType = (t) => typeof t === "string" && /[0-9A-F]{32}$/i.test(t);

/** Every binding in a spec must name a table and a column or measure the written model has. */
function checkBindings(spec, modelIndex) {
  const problems = [];
  for (const p of spec.pages || []) {
    for (const v of (p && p.visuals) || []) {
      for (const [role, list] of Object.entries((v && v.bindings) || {})) {
        for (const b of Array.isArray(list) ? list : []) {
          let ref;
          try { ref = typeof b === "string" ? wr.splitRef(b) : { ...b }; } catch (e) { problems.push(`${p.name}/${v.name} ${role}: ${e.message}`); continue; }
          const kind = ref.kind || wr.ROLE_FIELD_KIND[role] || "Measure";
          const t = modelIndex.get(String(ref.entity).toLowerCase());
          if (!t) { problems.push(`${p.name}/${v.name} ${role}: no table '${ref.entity}'`); continue; }
          const has = (kind === "Column" ? t.columns : t.measures).has(String(ref.property).toLowerCase());
          if (!has) problems.push(`${p.name}/${v.name} ${role}: ${ref.entity} has no ${kind.toLowerCase()} '${ref.property}'`);
        }
      }
    }
  }
  return problems;
}

/** The model as profile_project sees it, built from the texts in memory, before anything is written. */
function modelFromTexts(files) {
  const model = { present: true, files: [], sources: [], tables: [] };
  for (const [rel, text] of Object.entries(files)) {
    if (!rel.endsWith(".tmdl")) continue;
    model.files.push(rel);
    model.sources.push({ rel, hadBom: false, text, lines: tmdl.classifyLines(text), tree: tmdl.TREE.parseTree(text) });
    for (const tb of tmdl.parseTmdl(text).tables) model.tables.push({ ...tb, file: rel });
  }
  return model;
}

function proposeSpec(model, fact, metrics, sc, rels, assumptions) {
  // Every question is ranked here, not the top 25 propose_pages sees, because the narrowing below
  // would otherwise start from a list that key and date-part columns have already filled.
  const profile = prof.profileProject({ model }, { rankLimit: 1e6 });
  if (!profile.ok) return { error: profile.error };
  assumptions.push("Pages: profile_project ran on the model text in memory, before anything was written; the same files are on disk now.");
  // Pages cut by the actuals: keep the questions that rank an AC source column, and never use the
  // scenario column, or a table it relates to, as a page's category.
  const acCols = new Set(metrics.filter((m) => !m.ratio).map((m) => `${fact.name}[${(m.column || m.columns.AC).name}]`));
  const scenarioDim = sc.form === "long" ? `${fact.name}[${sc.column.name}]` : null;
  const scenarioTables = new Set(sc.form === "long" ? rels.filter((x) => x.fromTable === fact.name && x.fromColumn === sc.column.name).map((x) => x.toTable.toLowerCase()) : []);
  const ranked = (profile.signal && profile.signal.ranked) || [];
  const keep = ranked.filter((q) => q.dimension !== scenarioDim && !scenarioTables.has(q.dimension.replace(/\[.*$/, "").toLowerCase()));
  const onActuals = keep.filter((q) => acCols.has(q.measureColumn));
  profile.signal = { ...profile.signal, ranked: onActuals.length ? onActuals : keep, rankedCount: (onActuals.length ? onActuals : keep).length };
  assumptions.push(`Pages: before propose_pages, the ranked questions were narrowed to those on the actuals (${[...acCols].join(", ")})`
    + `${scenarioDim ? `, leaving out ${scenarioDim}${scenarioTables.size ? ` and the columns of ${[...scenarioTables].join(", ")}` : ""} as page categories` : ""}; a direct propose_pages call does not narrow them.`);
  const r = propose.proposePages(profile, {});
  if (!r.ok) return { error: r.error };
  assumptions.push(`Pages: proposed from the written model, ${r.spec.pages.length} page(s) of ${r.subjectMeasure}`
    + `${r.comparisonBound ? ` against ${[r.comparisonBound.plan, r.comparisonBound.previousYear].filter(Boolean).join(" and ")}` : " with no comparison"}, ordered by measured effect.`);
  return { spec: r.spec, rationale: r.rationale };
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ym = (iso) => iso.slice(0, 7);
const shiftMonths = (m, k) => { const [y, mo] = m.split("-").map(Number); const t = y * 12 + (mo - 1) + k; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`; };

/**
 * The reporting window of a proposed page: from the start of the latest year that has actuals (the
 * fiscal year when one is set) to the last month with actuals. All scenarios on the page are then
 * read over the same months; previous year is the same months a year earlier. Returns the months,
 * a label, and a line for each bound comparison that does not cover the whole window.
 */
function reportingWindow(fact, sc, dateCol, fiscalStart, bound) {
  const di = dateCol.index;
  const monthsWhere = (pred) => new Set(fact.rows.filter(pred)
    .map((r) => String(r[di] || "").trim()).filter((v) => !isBlank(v)).map((v) => ym(ps.toIsoDate(v, dateCol.dayFirst))));
  const val = (r, c) => String(r[c.index] === undefined ? "" : r[c.index]).trim();
  const memberOf = {};
  if (sc.form === "long") for (const [v, code] of Object.entries(sc.members)) memberOf[code] = v;
  const covers = (code) => {
    if (sc.form === "long") return memberOf[code] === undefined ? null : monthsWhere((r) => memberKey(val(r, sc.column)) === memberKey(memberOf[code]));
    if (sc.form === "wide") return sc.columns[code] ? monthsWhere((r) => !isBlank(val(r, sc.columns[code]))) : null;
    return code === "AC" ? monthsWhere(() => true) : null;
  };
  const ac = covers("AC");
  if (!ac || !ac.size) return null;
  const actualDates = fact.rows.filter((r) => sc.form !== "long" || memberKey(val(r, sc.column)) === memberKey(memberOf.AC))
    .map((r) => String(r[di] || "").trim()).filter((v) => !isBlank(v)).map((v) => ps.toIsoDate(v, dateCol.dayFirst)).sort();
  const lastDate = actualDates[actualDates.length - 1];
  const last = ym(lastDate);
  const [ly, lm] = last.split("-").map(Number);
  const startYear = lm >= fiscalStart ? ly : ly - 1;
  const start = `${startYear}-${String(fiscalStart).padStart(2, "0")}`;
  const months = [];
  for (let m = start; m <= last; m = shiftMonths(m, 1)) months.push(m);
  const limits = [];
  for (const role of bound) {
    let have;
    // Exact by month: the PY measure counts each prior date in its next-year date, which is always in
    // the same month a year later (29 February in 28 February), so prior month m covers month m + 12.
    if (role === "PY" && sc.py === "timeIntelligence") have = new Set([...ac].map((m) => shiftMonths(m, 12)));
    else have = covers(role);
    if (!have) continue;
    const missing = months.filter((m) => !have.has(m));
    if (missing.length) limits.push(`${role} has no rows for ${missing.join(", ")}${role === "PY" ? " (a year earlier)" : ""}, so those months compare against nothing`);
  }
  const monthStartsOnly = actualDates.every((d) => d.endsWith("-01"));
  const lastDay = new Date(Date.UTC(ly, lm, 0)).getUTCDate();
  if (!monthStartsOnly && Number(lastDate.slice(8, 10)) < lastDay) {
    limits.push(`the actuals stop on ${lastDate}, so ${last} is a part month; previous year follows the same days through the calendar, plan does not`);
  }
  const name = (m) => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
  const label = months.length === 1 ? name(months[0]) : `${name(months[0])} to ${name(months[months.length - 1])}`;
  return { months, label, limits, fiscal: fiscalStart !== 1 };
}

/** A native slicer on the calendar's YearMonth, preset to the window, in the double-nested form. */
function windowSlicer(window) {
  return {
    name: "periodSlicer", visualType: "slicer",
    position: { x: 16, y: 16, z: 2000, width: 260, height: 64, tabOrder: 0 },
    bindings: { Values: [{ entity: CALENDAR, property: "YearMonth", kind: "Column" }] },
    properties: {
      "data.mode": "Dropdown", "data.textSize": 10, "general.orientation": 0, "slicerHeader.show": true,
      "general.filter": { __raw: { filter: {
        Version: 2,
        From: [{ Name: "c", Entity: CALENDAR, Type: 0 }],
        Where: [{ Condition: { In: {
          Expressions: [{ Column: { Expression: { SourceRef: { Source: "c" } }, Property: "YearMonth" } }],
          Values: window.months.map((m) => [{ Literal: { Value: `'${m}'` } }]),
        } } }],
      } } },
    },
    visualContainerObjects: { "title.show": false },
  };
}

/** Adds the period slicer to every proposed page and names the window in each table's title. */
function applyReportingWindow(spec, fact, sc, dateInfo, fiscalStart, assumptions) {
  if (!dateInfo) return null;
  const roles = new Set();
  for (const p of spec.pages || []) for (const v of p.visuals || []) {
    if (v.bindings && v.bindings.Plan) roles.add("PL");
    if (v.bindings && v.bindings.PreviousYear) roles.add("PY");
    if (v.bindings && v.bindings.Forecast) roles.add("FC");
  }
  const w = reportingWindow(fact, sc, dateInfo.col, fiscalStart, [...roles]);
  if (!w) return null;
  for (const p of spec.pages || []) {
    for (const v of p.visuals || []) {
      if (v.position) { v.position = { ...v.position, y: 96, height: 608 }; }
      if (v.properties && typeof v.properties["titleSettings.text"] === "string") {
        v.properties["titleSettings.text"] = `${v.properties["titleSettings.text"]}, ${w.label}`;
      }
    }
    p.visuals = [windowSlicer(w), ...(p.visuals || [])];
  }
  assumptions.push(`Period: each proposed page opens on ${w.label} (${w.fiscal ? "fiscal" : "calendar"} year to date, ending with the last month that has actuals), set as the default of a slicer on ${CALENDAR}[YearMonth] that the reader can change; ${[...roles].length ? `${[...roles].join(" and ")} ${[...roles].length > 1 ? "are" : "is"} read over the same months` : "no comparison is bound"}. With nothing selected the page would add up every year in the data.`);
  for (const l of w.limits) assumptions.push(`Period: ${l}.`);
  assumptions.push(`Period: the table titles name ${w.label}; a title does not follow the slicer when the reader changes it, and Tables+ may draw its own automatic title instead (see warnings), so the slicer is where the window shows for certain.`);
  return w;
}

/** A column that gives the order of the rows of a statement: Sort, Order, LineNo, AccountSort. */
const ORDER_LAST_WORDS = new Set(["sort", "order", "ordinal", "sequence", "seq", "position"]);
function isOrderName(name) {
  const w = words(name);
  if (!w.length) return false;
  if (ORDER_LAST_WORDS.has(w[w.length - 1])) return true;
  return w.length === 2 && w[0] === "line" && ["no", "nr", "number", "num"].includes(w[1]);
}

/**
 * Statement order. For each proposed table whose category's own table carries an order column, that
 * column is bound as the category's sortByColumn in the model and the table sorts by the model's
 * order (sortSettings.categorySort 0) instead of by value. An order column counts only when every
 * category value has exactly one order value. Without one the sort is left as proposed and said.
 * Returns the models it changed and whether any category was left sorted by value.
 */
function applyStatementOrder(spec, models, assumptions) {
  const touched = new Set();
  let byValue = false;
  for (const page of spec.pages || []) {
    for (const v of page.visuals || []) {
      const cat = v.bindings && v.bindings.Category && v.bindings.Category[0];
      if (!cat || typeof cat !== "object") continue;
      const m = models.find((x) => x.name === cat.entity);
      const c = m && m.cols.find((x) => x.name === cat.property);
      if (!c) continue;
      if (c.explicitOrder) {
        // The order passed in `order` is already the category's sortByColumn; the page sorts by it.
        touched.add(m);
        delete v.properties["sortSettings.columnName"];
        v.properties["sortSettings.categorySort"] = 0;
        v.properties["sortSettings.chartSort"] = 0;
        assumptions.push(`Pages: the rows of ${m.name}[${c.name}] on page ${page.displayName} follow the order passed in order (${m.name}[${c.explicitOrder.name}], sortByColumn in the model; the table sorts by the model's order, categorySort and chartSort 0), not value.`);
        continue;
      }
      const cands = m.cols.filter((x) => x !== c && !x.generated && (x.kind === "integer" || x.kind === "number") && isOrderName(x.source));
      let order = null;
      for (const o of cands) {
        const seen = new Map();
        let ok = true;
        for (const r of m.rows) {
          // Members as Power BI compares them: 'Revenue' and 'revenue' are one member, which takes one order.
          const k = orderKey(r[c.index]);
          const val = String(r[o.index] === undefined ? "" : r[o.index]).trim();
          if (seen.has(k) && seen.get(k) !== val) { ok = false; break; }
          seen.set(k, val);
        }
        if (ok) { order = o; break; }
        assumptions.push(`Pages: ${m.name}[${o.name}] reads like an order column, but some ${c.name} values carry two different orders in it, so it is not used.`);
      }
      if (!order) {
        byValue = true;
        assumptions.push(`Pages: the rows of ${m.name}[${c.name}] on page ${page.displayName} are sorted by value, as propose_pages sorts them; ${m.name} has no order column (such as Sort, Order or LineNo) to keep a statement order.`);
        continue;
      }
      c.sortBy = order.name;
      touched.add(m);
      delete v.properties["sortSettings.columnName"];
      v.properties["sortSettings.categorySort"] = 0;
      v.properties["sortSettings.chartSort"] = 0;
      assumptions.push(`Pages: the rows of ${m.name}[${c.name}] on page ${page.displayName} follow ${m.name}[${order.name}] (sortByColumn in the model; the table sorts by the model's order, categorySort and chartSort 0), not value.`);
    }
  }
  return { touched: [...touched], byValue };
}


/**
 * The `order` input: for each named text column, the position of every member, checked before
 * anything is built. Power BI sorts a column by another only when each member has exactly one sort
 * value, so a listed value that never occurs, a value listed twice, and two listed values that
 * Power BI compares as one member (they differ only in case or surrounding spaces) are refused.
 * Members not listed take the positions after the listed ones, in the order they first appear in
 * the source.
 */
function resolveOrders(input, models) {
  if (input === undefined) return [];
  need(Array.isArray(input) && input.length, "order must be a non-empty array: [{\"column\": \"<column>\", "
    + "\"values\": [\"<first member>\", \"<second member>\", ...]}], one entry per column whose rows keep a fixed order.");
  const out = [];
  for (const [i, o] of input.entries()) {
    need(o && typeof o === "object" && !Array.isArray(o), `order[${i}] must be an object: {column, values}.`);
    knownKeys(o, ORDER_KEYS, `order[${i}]`);
    need(typeof o.column === "string" && o.column.trim(), `order[${i}].column is required: 'Column' or 'Table[Column]'.`);
    need(Array.isArray(o.values) && o.values.length && o.values.every((v) => typeof v === "string"),
      `order[${i}].values must be a non-empty array of the column's members, as text, in the order the rows take.`);
    const ref = o.column.trim();
    const mm = /^(.+)\[(.+)\]$/.exec(ref);
    const tname = mm ? mm[1].replace(/^'|'$/g, "").replace(/''/g, "'").toLowerCase() : null;
    const cname = (mm ? mm[2] : ref).toLowerCase();
    const pool = tname ? models.filter((x) => x.stem.toLowerCase() === tname || x.name.toLowerCase() === tname) : models;
    need(pool.length, `order[${i}].column '${ref}' names a table that is not loaded. Tables: ${models.map((x) => x.name).join(", ")}.`);
    const hits = pool.flatMap((x) => {
      const c = x.cols.find((y) => y.source.toLowerCase() === cname) || x.cols.find((y) => y.name.toLowerCase() === cname);
      return c ? [{ mt: x, c }] : [];
    });
    need(hits.length, `order[${i}].column '${ref}' is not a column of ${pool.length === 1 ? pool[0].name : "any loaded table"}. `
      + `Columns: ${pool.map((x) => `${x.name}: ${x.cols.map((y) => y.source).join(", ")}`).join("; ")}.`);
    need(hits.length === 1, `order[${i}].column '${ref}' is a column of ${hits.map((h) => h.mt.name).join(" and ")}. `
      + `Name the table, for example '${hits[0].mt.name}[${hits[0].c.source}]'.`);
    const { mt, c } = hits[0];
    need(c.kind === "text", `order[${i}]: ${mt.name}[${c.name}] is a ${c.kind === "date" ? "date" : "number"} column, which sorts by its own value. `
      + "An order applies to a text column, such as the account or line of a statement.");
    const twice = out.find((x) => x.c === c);
    need(!twice, `order names ${mt.name}[${c.name}] in entries ${twice && twice.at} and ${i}. Give each column one order.`);
    // The members as Power BI compares them, in the order they first appear in the source.
    const members = new Map();
    for (const r of mt.rows) {
      const raw = String(r[c.index] === undefined ? "" : r[c.index]).trim();
      const k = orderKey(raw);
      if (!members.has(k)) members.set(k, { shown: isBlank(raw) ? "(blank)" : raw, variants: new Set() });
      if (!isBlank(raw)) members.get(k).variants.add(raw);
    }
    const positions = new Map();
    const listedAs = new Map();
    o.values.forEach((v, j) => {
      const k = orderKey(v);
      const prev = listedAs.get(k);
      need(prev === undefined, prev === v
        ? `order[${i}].values lists '${v}' twice. Power BI sorts ${mt.name}[${c.name}] by one value per member, so each member takes one position: list it once.`
        : `order[${i}].values lists '${prev}' and '${v}', which Power BI compares as one member of ${mt.name}[${c.name}] (text is compared without case or surrounding spaces). `
          + "Power BI sorts a column by one value per member, so that member cannot take two positions: list it once.");
      need(members.has(k), `order[${i}].values lists '${v}', which never occurs in ${mt.name}[${c.name}]. `
        + `Members: ${[...members.values()].map((x) => x.shown).slice(0, 40).join(", ")}.`);
      listedAs.set(k, v);
      positions.set(k, j + 1);
    });
    const unlisted = [...members.entries()].filter(([k]) => !positions.has(k));
    unlisted.forEach(([k], j) => positions.set(k, o.values.length + j + 1));
    out.push({ at: i, mt, c, positions, values: o.values, members, unlisted: unlisted.map(([, x]) => x.shown) });
  }
  return out;
}

/**
 * Adds each resolved order as a hidden whole-number column of the same table, written into the
 * embedded rows, and makes it the category's sortByColumn. Called after the metrics, measures and
 * relationships are settled, so the new column is never read as an amount, a key or a scenario.
 */
function attachOrders(orders, assumptions) {
  const say = (list) => (list.length > 30 ? `${list.slice(0, 30).join(", ")}, ...` : list.join(", "));
  for (const o of orders) {
    const { mt, c } = o;
    for (const x of mt.measures) mt.taken.add(x.name.toLowerCase());
    const name = uniqueName(`${c.name} Order`, mt.taken);
    const col = { source: name, index: -1, name, kind: "integer", blanks: 0, hidden: true, generated: true,
      orderOf: { index: c.index, positions: o.positions } };
    mt.cols.push(col);
    c.sortBy = name;
    c.explicitOrder = col;
    assumptions.push(`Order: ${mt.name}[${c.name}] is sorted by ${mt.name}[${name}] (sortByColumn), a hidden whole-number column `
      + `written into the embedded rows: ${say(o.values.map((v, j) => `${v} ${j + 1}`))}.`);
    if (o.unlisted.length) {
      assumptions.push(`Order: ${o.unlisted.length} member(s) of ${mt.name}[${c.name}] are not listed in order and go last, in the order they first `
        + `appear in the source: ${say(o.unlisted)}.`);
    }
    for (const [, x] of o.members) {
      if (x.variants.size > 1) assumptions.push(`Order: ${[...x.variants].join(", ")} are one member of ${mt.name}[${c.name}] to Power BI, which compares text without case, so they take one position.`);
    }
    const detected = mt.cols.filter((x) => x !== c && !x.generated && (x.kind === "integer" || x.kind === "number") && isOrderName(x.source));
    if (detected.length) {
      assumptions.push(`Order: ${detected.map((x) => `${mt.name}[${x.name}]`).join(", ")} ${detected.length > 1 ? "read" : "reads"} like an order column; `
        + `${mt.name}[${c.name}] follows the order passed in order instead.`);
    }
    // A column that groups this one (each member in one group) is the outer level of a two-level
    // category such as group then account, and sorts by its own sortByColumn, not by this one.
    for (const g of mt.cols) {
      if (g === c || g.generated || g.kind !== "text" || orders.some((x) => x.c === g)) continue;
      const groupOf = new Map();
      let nested = true;
      for (const r of mt.rows) {
        const k = orderKey(r[c.index]);
        const gv = String(r[g.index] === undefined ? "" : r[g.index]).trim();
        if (groupOf.has(k) && orderKey(groupOf.get(k)) !== orderKey(gv)) { nested = false; break; }
        if (!groupOf.has(k)) groupOf.set(k, gv);
      }
      const groups = new Set([...groupOf.values()].map(orderKey));
      if (!nested || groups.size < 2 || groups.size >= groupOf.size) continue;
      const suggested = [];
      for (const k of [...groupOf.keys()].sort((a, b) => o.positions.get(a) - o.positions.get(b))) {
        const gv = groupOf.get(k);
        if (!suggested.some((s) => orderKey(s) === orderKey(gv))) suggested.push(gv);
      }
      assumptions.push(`Order: each ${c.name} belongs to one ${g.name}. A two-level category (${g.name}, then ${c.name}) sorts each level by its own `
        + `sortByColumn, so ${g.name} keeps the model's default order, alphabetical, unless order has an entry for it too, for example `
        + `${JSON.stringify({ column: g.source, values: suggested })}.`);
    }
  }
}

module.exports = {
  pbipText, pbirText, pbismText, reportJsonText, isCustomVisualType, checkBindings, modelFromTexts,
  proposeSpec, applyReportingWindow, applyStatementOrder, resolveOrders, attachOrders,
};
