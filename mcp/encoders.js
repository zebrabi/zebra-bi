// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * Blob encoders.
 *
 * A "blob" is a Zebra property whose value is JSON inside a JSON string inside a quoted PBIR
 * literal. Three layers, and nothing else in the format stacks that way. Hand-writing one is
 * where the expensive mistakes live, so these exist to make the worst of them unreachable
 * rather than merely detectable.
 *
 * Two landmines carry the whole case, and both are eliminated by making one field mandatory:
 *
 *   An absent `filterContexts` KEY blanks the ENTIRE visual. Not the comment, the whole table.
 *   An empty array is fine. A missing key is not, and the two are one keystroke apart.
 *
 *   An `addedFormulas` row is swept into the grand total unless it is also excluded. The total
 *   renders in bold, looks entirely right, and is inflated by whatever the row contains.
 *
 * Eleven of the nineteen documented landmines are structurally preventable this way. The rest
 * are post-hoc, and these encoders do not pretend otherwise: where a caller can still get it
 * wrong, the return carries a `warnings` array or a `companion` instruction saying what else
 * must be true outside the blob.
 *
 * Every encoder returns the same shape:
 *
 *   { property, value, literal, companion?, warnings?, also? }
 *
 * `property` is the dotted path to write. `literal` is the PBIR expression object, ready to
 * splice in as-is. `value` is the inner string for inspection. `also` carries a second
 * property when one call must produce two, which is how the grand-total landmine is closed.
 */

/** The PBIR literal wrapper. Colour inside a blob is a plain hex string; outside it is this. */
const literalOf = (json) => ({ expr: { Literal: { Value: `'${json}'` } } });

class EncodeError extends Error {}
const need = (cond, msg) => { if (!cond) throw new EncodeError(msg); };

/**
 * Refused rather than escaped -- the same position writers.js takes, for the same reason. A PBIR
 * string literal is single-quoted, no file in the 511-report reference corpus contains a literal
 * with an apostrophe in either the raw or the doubled form, and one of the two is a silent
 * corruption. Until 2026-09-01 the encoders emitted the raw form without a word while the writer
 * refused it, and the skill told the agent to splice the encoder's literal in unchanged -- so a
 * category called `Women's wear` or a comment reading `doesn't` corrupted the visual on the path
 * the documentation recommends. The two workarounds are the writer's.
 */
function noApostrophe(json, property) {
  need(!json.includes("'"),
    `${property} contains an apostrophe (in a category, a comment or a label). An apostrophe `
    + `inside a PBIR literal can corrupt the visual in silence. Use the typographic apostrophe `
    + `U+2019 (’) in the text instead, or pass the literal yourself after checking it in a render.`);
  return json;
}

function emit(property, obj, extra = {}) {
  const value = noApostrophe(JSON.stringify(obj), property);
  return { property, value, literal: literalOf(value), ...extra };
}

/**
 * A stable id from the anchor rather than a random one.
 *
 * Zebra's own comment ids are v4, but a random id makes re-encoding the same input produce a
 * different blob every time, so an idempotent rebuild shows a spurious diff. This is a v4-shaped
 * digest of the anchor, which keeps the format and makes the output reproducible.
 */
function stableId(seed) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < seed.length; i++) {
    h1 = (h1 ^ seed.charCodeAt(i)) * 16777619 >>> 0;
    h2 = (h2 + seed.charCodeAt(i) * (i + 7)) * 2654435761 >>> 0;
  }
  // Coerce to unsigned before stringifying. `^` returns a SIGNED 32-bit int in JavaScript, and a
  // negative one stringifies with a leading "-", which lands a dash inside a segment and produces
  // a malformed id: 4b9b59dc-cb49-4-7f-a196-16e4ebdc-6f4 rather than 8-4-4-4-12.
  const hex = (n, len) => (n >>> 0).toString(16).padStart(8, "0").slice(0, len);
  const a = hex(h1, 8), b = hex(h2, 4), c = hex(h1 ^ h2, 3), d = hex(h2 >>> 3, 3),
        e = hex(h1 + h2 >>> 0, 8) + hex(h2 ^ 0x5bf03635, 4);
  return `${a}-${b}-4${c}-a${d}-${e}`;   // version 4, variant 10xx
}

// --- Tables: per-column settings -------------------------------------------------------------

/**
 * The key set a Desktop save writes for a column's `tableView`, with its default values. A table-mode
 * view object that lacks all of the numeric/visibility keys draws an empty table, so
 * `encodeTableColumns` starts from this and lets the caller's values win. `showAsTable` here is the
 * integer enum (0 not set, 1 number, 2 in-cell chart), not the boolean at `chartSettings`.
 */
const TABLE_VIEW_DEFAULTS = Object.freeze({
  bold: false, decimalPlaces: -1, displayUnits: "Default", textColor: "", backgroundFill: "",
  markerStyle: 5, border: "", showAsTable: 0, hidden: false, valueChart: 0, absoluteChart: 0,
  hiddenFromGroups: [], columnFixedWidth: 200,
});

/**
 * The per-column variance type, written as the column-level `format` integer. Only the three codes a
 * render has confirmed are offered: 0 plain value, 1 absolute variance (signed, red negatives), 2
 * relative variance (signed percent). `format` is not view-scoped, so it applies in either mode.
 */
const VARIANCE_TYPES = Object.freeze({ value: 0, absolute: 1, relative: 2 });

/**
 * Units a `conditionalVariance` band has rendered with: P (percent points), None (value units, for
 * an absolute column) and K (thousands, for a value column typed as a variance).
 */
const CONDITIONAL_VARIANCE_UNITS = ["P", "None", "K"];

/**
 * The per-column `conditionalVariance` block in the key order and with the defaults a Desktop save
 * writes. Only the thresholds and `unit` have a confirmed effect; the colour keys are written as
 * Desktop writes them and are not exposed, because the band's neutral colour is read from the
 * visual-level `designSettings.neutralVarianceColor`, not from the block.
 */
function conditionalVarianceBlock({ lower, upper, unit }) {
  return {
    cvLowerThreshold: lower, cvUpperThreshold: upper, unit, style: 0,
    positiveColor: "#7aca00", negativeColor: "#ff0000",
    neutralVarianceColor: "#dcdcdc", neutralColor: "#404040",
    markerColor: "#000", lineColor: "#404040", gridlineColor: "#ccc",
  };
}

// Tables and Tables+ carry per-column bands; on any other visual type a band is written with a warning. Aliases count too.
const isTablesType = (t) => /^(zebrabitables|tables)/i.test(String(t));

// Table-view keys a caller may set; the rest of the set keeps its default.
const TABLE_VIEW_PASSTHROUGH = ["decimalPlaces", "displayUnits", "border", "valueChart", "absoluteChart"];

/**
 * `chartSettings.columnSettings`.
 *
 * The full key set is always emitted on the view object. Dropping a key from `chartView` does
 * not fall back to a default: Zebra reads undefined where it expects an empty string and the
 * chart cells render solid black. So a partial view object is not accepted, it is completed.
 *
 * In table mode the view object is the full Desktop `tableView` key set (TABLE_VIEW_DEFAULTS). A
 * `tableView` that carries only the styling keys draws an EMPTY table (the numbers are in the page
 * and the table has no size), and the visual draws again once at least one of `decimalPlaces`,
 * `displayUnits`, `border`, `hidden`, `valueChart`, `absoluteChart` or `hiddenFromGroups` is
 * present. So the encoder writes every key and the caller's values replace the defaults.
 * `columnFixedWidth` is part of that set but does not set a column's width: the width comes from
 * the `categorySettings` width setting.
 *
 * `showAsTable` is never exposed. The same name is a BOOLEAN at `chartSettings` and an INTEGER
 * ENUM here, and the wrong type is silently ignored. The caller says `inCellChart` and the
 * encoder picks the type for the position it is writing. The enum is 0 not set, 1 number, 2
 * in-cell chart. 0 is the visual's default and a column left at 0 can still draw bars or pins, so
 * `inCellChart: "none"` writes 1 (the number alone) and `"bar"` writes 2.
 *
 * `hidden` is written inside the view object only. `hiddenFromGroups` is written there and at
 * column level (see the comment where they are written). `valueKeys` (or `roles`, from which the
 * scenario columns and the value column's header names are derived) lets the encoder warn when the hidden columns cover every numeric
 * Values column, which leaves Tables+ with nothing to draw.
 *
 * `varianceType` ("value", "absolute", "relative") types a column through the column-level
 * `format` integer (0, 1, 2). `conditionalVariance` ({lower, upper, unit}) writes the per-column
 * band block. It exists on Tables and Tables+ only, so with a `visualType` that is not a Table it is
 * written with a warning: Charts take the visual-wide `conditionalVarianceSettings` instead. A band on a
 * column typed as a plain value draws no colour, and the band is read in the chart view only, so
 * both cases are written with a warning naming the fix. Neither key is written unless asked for.
 */
function encodeTableColumns({ columns, mode, legalKeys, roles, valueKeys, visualType } = {}) {
  need(Array.isArray(columns) && columns.length, "columns is required and needs at least one entry");
  need(mode === "table" || mode === "chart",
    "mode must be 'table' or 'chart'. tableView is read only when chartSettings.showAsTable is "
    + "true, chartView only when it is false, so the encoder has to know which one you mean");

  const view = mode === "table" ? "tableView" : "chartView";
  const out = {};
  const warnings = [];

  // A band on a visual that has none draws nothing and changes no number, so it is written as asked
  // with an advisory warning; the caller may know something the encoder cannot see.
  const banded = columns.filter((c) => c && c.conditionalVariance !== undefined);
  if (banded.length && visualType !== undefined && !isTablesType(visualType)) {
    warnings.push(`conditionalVariance was set on ${banded.map((c) => `'${c.key}'`).join(", ")} for `
      + `visual type '${visualType}'. The per-column band exists on Tables and Tables+ only, so it `
      + `draws nothing here. On a Chart, set the visual-wide conditionalVarianceSettings together `
      + `with designSettings.style 4D instead.`);
  }

  for (const c of columns) {
    need(c && c.key, "every column needs a key: a scenario role or a measure name");
    if (legalKeys && !legalKeys.includes(c.key)) {
      // A `-percent` key is never fixed by listing it in calculations: that list holds comparison
      // pairs, and a `-percent` entry there fills a second variance slot with the same comparison.
      const pair = c.key.endsWith("-percent") ? c.key.slice(0, -"-percent".length) : null;
      warnings.push(`Column key '${c.key}' is not a column of the comparisons this table draws, so `
        + `it will be ignored. Legal: ${legalKeys.join(", ")}.`
        + (pair && COMPARISONS.includes(pair)
          ? ` It is the percent column of the comparison '${pair}': add '${pair}' to `
            + `calculations, and leave '${c.key}' out of it.`
          : ""));
    }
    if ("header" in c) {
      warnings.push("`header` was authored and dropped: it has no observed effect and the cause "
        + "is unknown, so emitting it would be a silent no-op.");
    }
    const col = {};
    if (typeof c.order === "number") col.order = c.order;
    for (const k of ["invert", "scaleGroup", "format", "useMeasureName", "suppressOthers",
                     "pbiFormatString"]) {
      if (k in c) col[k] = c[k];
    }
    if (c.varianceType !== undefined) {
      need(Object.hasOwn(VARIANCE_TYPES, c.varianceType),
        `Column '${c.key}': varianceType must be one of ${Object.keys(VARIANCE_TYPES).join(", ")}.`);
      const code = VARIANCE_TYPES[c.varianceType];
      need(!("format" in c) || c.format === code,
        `Column '${c.key}': varianceType '${c.varianceType}' writes format ${code}, but format `
        + `${c.format} was also given. Pass one of the two.`);
      col.format = code;
    }
    if (c.conditionalVariance !== undefined) {
      const b = c.conditionalVariance;
      need(b && typeof b === "object" && Number.isFinite(b.lower) && Number.isFinite(b.upper),
        `Column '${c.key}': conditionalVariance needs numeric lower and upper thresholds. The band `
        + `is the signed range [lower, upper]: write a negative lower bound for a symmetric tolerance.`);
      need(b.lower <= b.upper,
        `Column '${c.key}': conditionalVariance lower (${b.lower}) is above upper (${b.upper}).`);
      need(CONDITIONAL_VARIANCE_UNITS.includes(b.unit),
        `Column '${c.key}': conditionalVariance unit must be one of ${CONDITIONAL_VARIANCE_UNITS.join(", ")}: `
        + `P for a percent column, None for an absolute one in value units, K for thousands.`);
      col.conditionalVariance = conditionalVarianceBlock(b);
      if (col.format === 0) {
        warnings.push(`Column '${c.key}': conditionalVariance on a column typed as a plain value `
          + `draws no colour. Set varianceType 'absolute' or 'relative' on it.`);
      }
      if (mode === "table") {
        warnings.push(`Column '${c.key}': conditionalVariance is read in the chart view only, so `
          + `in table mode it draws no colour. Use mode 'chart' with chartSettings.showAsTable false.`);
      }
    }
    // `hidden` is written inside the view object only (`<view>.hidden`): a column-level `hidden`
    // does not hide the column, including under a licence. `hiddenFromGroups` is also kept at
    // column level, as before.
    const hiddenFromGroups = Array.isArray(c.hideFromGroups)
      // Preserve the caller's JS types. Stringifying a numeric group value is the suspected
      // cause of hiddenFromGroups working on one scenario and not another.
      ? { hiddenFromGroups: c.hideFromGroups } : {};
    Object.assign(col, hiddenFromGroups);
    // The full key set, always. Absent is not the same as empty here. `showAsTable` is the integer
    // enum: "none" is 1 (number only), because 0 (not set) can still draw bars or pins. With no
    // `inCellChart` the key stays 0, so the visual keeps its own default for that column.
    const styled = {
      showAsTable: c.inCellChart === "bar" ? 2 : c.inCellChart === "none" ? 1 : 0,
      backgroundFill: c.backgroundFill ?? "",
      textColor: c.textColor ?? "",
      markerStyle: c.markerStyle ?? "",
      bold: c.bold === true,
      ...(c.hidden === true ? { hidden: true } : {}),
      ...hiddenFromGroups,
    };
    if (mode === "table") {
      // Desktop's full set. The caller's values replace the defaults; a key the caller did not set
      // keeps the default (markerStyle 5, not the chart view's empty string).
      const set = { ...TABLE_VIEW_DEFAULTS, hiddenFromGroups: [] };
      for (const [k, v] of Object.entries(styled)) {
        if (k === "markerStyle" && c.markerStyle === undefined) continue;
        set[k] = v;
      }
      for (const k of TABLE_VIEW_PASSTHROUGH) if (c[k] !== undefined) set[k] = c[k];
      col[view] = set;
    } else {
      const ignored = TABLE_VIEW_PASSTHROUGH.filter((k) => c[k] !== undefined);
      if (ignored.length) {
        warnings.push(`Column '${c.key}': ${ignored.join(", ")} apply to the table view only and `
          + `were not written in chart mode. Use mode 'table' with chartSettings.showAsTable true.`);
      }
      col[view] = styled;
    }
    out[c.key] = col;
  }

  // Tables+ draws nothing, comment box included, when every numeric Values column is hidden.
  // Each numeric column is listed with every key that addresses it; it counts as hidden when any
  // of those keys is hidden.
  let numeric = null;
  if (Array.isArray(valueKeys)) numeric = valueKeys.map((k) => [k]);
  else if (roles != null) {
    need(typeof roles === "object", "roles must be an object of role counts or binding arrays, keyed by role");
    const { value, references } = tableReferences(roles);
    // The value column can also be keyed by its header name. When Values is a binding array, the
    // first binding's displayName, nativeQueryRef and property all name that column.
    const namesOf = (b) => (typeof b === "string" ? [b.slice(b.lastIndexOf(".") + 1)]
      : b && typeof b === "object" ? [b.displayName, b.nativeQueryRef, b.property] : [])
      .filter((n) => typeof n === "string" && n !== "");
    const valuesBound = value === "actual" ? roleCount(roles.Values) : 0;
    const bindings = Array.isArray(roles.Values) ? roles.Values : [];
    // Further Values measures are numeric columns too, keyed only by their names. Given as a bare
    // count they have no key at all, so they never count as hidden and the warning stays silent.
    const extra = Array.from({ length: Math.max(0, valuesBound - 1) }, (_, i) => namesOf(bindings[i + 1]));
    numeric = [...(value ? [[...new Set([value, ...namesOf(valuesBound ? bindings[0] : null)])]] : []),
      ...extra, ...references.map((r) => [r])];
  }
  const hiddenKey = (keys) => keys.find((k) => out[k] && out[k][view].hidden === true);
  if (numeric && numeric.length && numeric.every(hiddenKey)) {
    warnings.push(`The hidden columns cover every numeric Values column (${numeric.map(hiddenKey).join(", ")}). `
      + `Tables+ draws nothing when its numeric Values column is hidden. Keep one visible, drawn `
      + `in a colour that matches the background if it must not show, or drop the comparison instead.`);
  }

  return emit("chartSettings.columnSettings", out, {
    companion: `chartSettings.showAsTable must be ${mode === "table"} for ${view} to be read.`
      + (banded.length ? " A conditionalVariance band takes its neutral colour from the visual-level "
        + "designSettings.neutralVarianceColor, not from the block." : ""),
    ...(warnings.length ? { warnings } : {}),
  });
}

/**
 * `chartSettings.calculations` (Tables and Tables+): which comparison each variance slot draws.
 *
 * The visual reads the array by POSITION. Entry 0 sets the first variance slot (its absolute and
 * its percent column), entry 1 the second, and so on. Each entry is split on "-" and only the
 * first two parts are read, as a value scenario and a reference scenario. So the array holds
 * comparison PAIRS, never column keys: a `-percent` entry such as `actual-plan-percent` reads as
 * `actual-plan` and fills its slot with the comparison another slot already draws. With Actual,
 * Previous year and Plan bound, `["actual-plan","actual-plan-percent","actual-previousYear",
 * "actual-previousYear-percent"]` draws the plan variance twice and the previous-year variance
 * not at all.
 *
 * A slot the array does not set keeps its default, which comes from the bound roles (see
 * `tableReferences`). An entry naming a scenario that is not bound stops the reading there:
 * earlier slots keep what they were given, later slots keep their defaults. A null entry is
 * skipped. The scenario names are the visual's own: the eight below, where `plan2`/`plan3` and
 * `forecast2`/`forecast3` are the second and third measure bound to Plan or Forecast.
 */
const SCENARIO_KEYS = ["actual", "plan", "previousYear", "forecast"];
const TABLE_SCENARIOS = ["actual", "previousYear", "plan", "plan2", "plan3",
  "forecast", "forecast2", "forecast3"];
/**
 * Every pair the visual's parser accepts and labels: an ordered pair of two different scenario
 * names, `<value>-<reference>`. 56 names. The ones in shipped files are `actual-previousYear`,
 * `actual-plan`, `forecast-plan`, `plan-actual` and `plan2-actual`; the visual's own defaults
 * add `actual-forecast`.
 */
const COMPARISONS = TABLE_SCENARIOS.flatMap((a) =>
  TABLE_SCENARIOS.filter((b) => b !== a).map((b) => `${a}-${b}`));

const roleCount = (v) => (Array.isArray(v) ? v.length : typeof v === "number" ? v : 0);
// The visual names at most three measures per role (plan, plan2, plan3; forecast, forecast2, forecast3):
// `getScenarioFromName` knows no other name, and a fourth measure is given the base name again, so a
// list cannot address it. References are counted to three, the most a comparison can name.
const MAX_MEASURES_PER_ROLE = 3;
const numbered = (base, n, from = 0) =>
  Array.from({ length: Math.max(0, Math.min(n, MAX_MEASURES_PER_ROLE) - from) },
    (_, k) => (k + from ? `${base}${k + from + 1}` : base));

/**
 * The value scenario and the reference scenarios a Tables visual derives from its bound roles,
 * in slot order. Mirrors the visual's own role assignment: with Actual bound, the references are
 * Previous year, then the Plan measures, then the Forecast measures; with no Previous year and a
 * Forecast, the first Forecast comes first. `roles` takes counts or binding arrays, keyed by role.
 */
function tableReferences(roles = {}) {
  const V = roleCount(roles.Values), M = roleCount(roles.PreviousYear) > 0;
  const f = roleCount(roles.Plan), m = roleCount(roles.Forecast);
  const w = f > 0, C = m > 0;
  let value = null; const refs = [];
  const hasValue = V > 0 && (M || w || C || V <= 1);
  if (hasValue) {
    value = "actual";
    if (w) {
      if (M) refs.push("previousYear", ...numbered("plan", f), ...(C ? numbered("forecast", m) : []));
      else if (C) refs.push(...numbered("forecast", m), ...numbered("plan", f));
      else refs.push(...numbered("plan", f));
    } else if (C) {
      if (M) refs.push("previousYear", ...numbered("forecast", m));
      else refs.push(...numbered("forecast", m));
    } else if (M) refs.push("previousYear");
  } else if (w || C || M) {
    // No Actual: the first of Forecast, Previous year, Plan becomes the value scenario.
    if (C) { value = "forecast"; refs.push(...numbered("forecast", m, 1)); if (M) refs.push("previousYear"); if (w) refs.push(...numbered("plan", f)); }
    else if (M) { value = "previousYear"; refs.push(...numbered("plan", f)); }
    else { value = "plan"; refs.push(...numbered("plan", f, 1)); }
  }
  return { value, references: refs };
}

/**
 * What a Tables visual draws for a given `calculations` value and set of bound roles: one entry
 * per drawn variance slot, as a comparison pair, plus where the reading stopped and which drawn
 * slots repeat a comparison. Pure; the one simulation the checker rule and the writers also call.
 */
function tableComparisonSlots(roles, calculations) {
  const { value, references } = tableReferences(roles);
  const bound = new Set([value, ...references].filter(Boolean));
  const slots = references.map((ref) => ({ comparison: `${value}-${ref}`, setBy: null }));
  let stoppedAt = null;
  const entries = Array.isArray(calculations) ? calculations : [];
  for (let i = 0; i < entries.length; i++) {
    const t = entries[i];
    if (!t) continue;
    if (typeof t !== "string") { stoppedAt = i; break; }
    const [a, b] = t.split("-");
    if (!bound.has(a) || !bound.has(b)) { stoppedAt = i; break; }
    if (i < slots.length) slots[i] = { comparison: `${a}-${b}`, setBy: t };
  }
  const seen = new Map(); const repeats = [];
  slots.forEach((s, i) => {
    if (seen.has(s.comparison)) repeats.push({ comparison: s.comparison, slots: [seen.get(s.comparison) + 1, i + 1] });
    else seen.set(s.comparison, i);
  });
  const defaults = references.map((ref) => `${value}-${ref}`);
  const missing = defaults.filter((d) => !slots.some((s) => s.comparison === d));
  return { value, references, slots, stoppedAt, repeats, missing };
}

/**
 * The value to suggest in place of a refused list: the author's own list with the `-percent` tails and
 * the repeats removed, in the author's order, when that draws no comparison twice with these roles;
 * otherwise the default order for the roles.
 */
function suggestCalculations(list, roles) {
  const pairsOnly = [...new Set(list.filter((c) => typeof c === "string" && c)
    .map((c) => c.split("-").slice(0, 2).join("-")))];
  if (pairsOnly.length && !tableComparisonSlots(roles, pairsOnly).repeats.length) return pairsOnly;
  const { value, references } = tableReferences(roles);
  return references.map((r) => `${value}-${r}`);
}

/** The `-percent` and repeated entries of a calculations list, which never belong in it. */
function calculationsFaults(list) {
  const percent = [], repeated = [], seen = new Set();
  for (const c of list) {
    if (typeof c !== "string") continue;
    if (c.split("-").length > 2) percent.push(c);
    const pair = c.split("-").slice(0, 2).join("-");
    if (seen.has(pair)) repeated.push(c); else seen.add(pair);
  }
  return { percent, repeated };
}

function encodeTableCalculations({ comparisons, roles } = {}) {
  need(Array.isArray(comparisons) && comparisons.length,
    "comparisons is required: one comparison pair per variance slot, in the order the slots draw, "
    + "for example ['actual-previousYear','actual-plan'] for a table with Actual, Previous year "
    + "and Plan bound.");
  for (const c of comparisons) {
    need(typeof c === "string", `every comparison must be a string such as 'actual-plan', not ${JSON.stringify(c)}`);
    if (c.endsWith("-percent") && COMPARISONS.includes(c.slice(0, -"-percent".length))) {
      need(false, `'${c}' is a column, not a comparison. calculations takes one comparison pair per `
        + `variance slot, and each pair already brings its absolute column and its percent column. `
        + `The visual reads '${c}' as '${c.slice(0, -"-percent".length)}' and draws that comparison `
        + `a second time in the next slot. Pass '${c.slice(0, -"-percent".length)}' once; style its `
        + `percent column in columnSettings under '${c}'.`);
    }
  }
  const bad = comparisons.filter((c) => !COMPARISONS.includes(c));
  need(!bad.length, `unknown comparison(s): ${bad.join(", ")}. A comparison is '<value>-<reference>', `
    + `two different scenario names from: ${TABLE_SCENARIOS.join(", ")}.`);
  const dup = comparisons.filter((c, i) => comparisons.indexOf(c) !== i);
  need(!dup.length, `'${dup[0]}' is listed twice. Each entry fills its own variance slot, so a `
    + `repeated comparison is drawn twice and another comparison is left out.`);

  const warnings = [];
  let slots;
  if (roles != null) {
    need(typeof roles === "object", "roles must be an object of role counts or binding arrays, keyed by role");
    const sim = tableComparisonSlots(roles, comparisons);
    // One rule for every route: an entry for a scenario that is not bound is refused only when the
    // table then draws a comparison twice; a list that draws correctly is written, with a warning.
    need(!sim.repeats.length, `With these roles the table would draw '${sim.repeats[0]?.comparison}' `
      + `in two variance slots and leave out ${sim.missing.map((m) => `'${m}'`).join(", ")}. A slot `
      + `the list does not set keeps its default comparison. List one pair per slot, for example `
      + `${JSON.stringify(suggestCalculations(comparisons, roles))}, or leave calculations out.`);
    if (sim.stoppedAt !== null) {
      warnings.push(`'${comparisons[sim.stoppedAt]}' names a scenario that is not bound (bound: `
        + `${[sim.value, ...sim.references].filter(Boolean).join(", ") || "none"}), so the visual stops `
        + `reading calculations at that entry and the entries after it are not read.`);
    }
    if (comparisons.length > sim.references.length) {
      warnings.push(`Only ${sim.references.length} variance slot(s) draw with these roles, so `
        + `${comparisons.slice(sim.references.length).map((c) => `'${c}'`).join(", ")} will not draw.`);
    }
    slots = sim.slots.map((s) => s.comparison);
  }

  // Column keys: the scenarios, and for each comparison that draws, its absolute AND its percent
  // column. A percent column is legal whenever its pair is, with nothing more to list.
  const pairs = [...new Set([...comparisons, ...(slots ?? [])])];
  const named = new Set(pairs.flatMap((p) => p.split("-")));
  const legalColumnKeys = [...new Set([...SCENARIO_KEYS, ...TABLE_SCENARIOS.filter((s) => named.has(s)),
    ...pairs.flatMap((p) => [p, `${p}-percent`])])];
  return emit("chartSettings.calculations", comparisons, {
    legalColumnKeys,
    ...(slots ? { slots } : {}),
    ...(warnings.length ? { warnings } : {}),
  });
}

// --- Tables: computed rows -------------------------------------------------------------------

/**
 * `categoriesMetadata.addedFormulas`, and `skipCalculationCategories` from the same call.
 *
 * This is the grand-total landmine. A computed row is summed into the total unless it is also
 * listed as skipped, and the wrong total is bold, plausible and unflagged. `aggregatesOtherRows`
 * is therefore mandatory and boolean, and both blobs come back together, so there is no call
 * shape that produces one without the other.
 */
function encodeAddedFormulas({ categoryField, formulas } = {}) {
  need(categoryField, "categoryField is required, e.g. 'Accounts.Account group'");
  need(Array.isArray(formulas) && formulas.length, "formulas is required and needs one entry");

  const added = [];
  const skip = [];
  const warnings = [];

  for (const f of formulas) {
    need(f && f.name, "every formula needs a name, which becomes its row label");
    need(f.expression, `formula '${f.name}' needs an expression, e.g. '[Gross profit] / [Revenue]'`);
    need(typeof f.aggregatesOtherRows === "boolean",
      `formula '${f.name}' needs aggregatesOtherRows: true or false. A row that aggregates other `
      + `rows must be excluded from the grand total, or the total is silently inflated by it.`);

    const entry = {
      identity: f.name,
      expression: f.expression,
      hierarchyIdentity: categoryField,
      position: f.insertAfter ?? "",
      bold: f.bold === true,
      italic: f.italic === true,
      percent: f.percent === true,
      decimalPlaces: typeof f.decimalPlaces === "number" ? f.decimalPlaces : 0,
      units: f.units ?? "Default",
      selectionId: null,
      fontColor: f.fontColor ?? "",
    };
    added.push(entry);
    if (f.aggregatesOtherRows) {
      skip.push({ hierarchyIdentity: categoryField, category: f.name, level: 0 });
    }
    if (f.insertAfter) {
      warnings.push(`'${f.name}' asks to sit after '${f.insertAfter}', but position loses to `
        + `sorting: if the table sorts by value the row lands wherever its value puts it.`);
    }
  }

  const result = emit("categoriesMetadata.addedFormulas", added,
    warnings.length ? { warnings } : {});
  // Emitted unconditionally when anything aggregates, rather than trying to detect whether a
  // grand total is on: showGrandTotal is itself an unresolved property, so conditioning on it
  // would make correctness depend on a measurement nobody trusts.
  result.also = skip.length
    ? emit("categoriesMetadata.skipCalculationCategories", skip)
    : null;
  return result;
}

// --- Tables and Charts: the comment layer ----------------------------------------------------

/**
 * `annotationLayerSettings.annotationComments`.
 *
 * `target` is mandatory because the shape differs by product. A Table carries its category in
 * `dataPointSelection` and emits `categoryFields: []`; a Chart must also name the bound category
 * field there. Given the Table shape, a Chart renders and drops every comment, and the panel
 * reports that none match the current view — which reads as a filter problem.
 *
 * `currentFilters` is mandatory. That is the point of this encoder. An absent `filterContexts`
 * key blanks the entire visual with no error, and an anchor pinned to a filter state the page
 * can never be in makes the comment invisible forever. Requiring the live filter state turns a
 * silent failure into a deliberate assertion by the caller.
 *
 * Emitted as a BARE ARRAY. A `{value:[...],Count:n}` envelope, which is what a PowerShell
 * round-trip produces, blanks the visual and in one observed case could not be recovered
 * without rebuilding it. Nobody needs to round-trip a blob to author one, so the encoder
 * removes the reason the mistake happens.
 */
function encodeAnnotations({ valuesOrder, currentFilters, comments, timestamp,
                            target, categoryFields } = {}) {
  need(target === "tables" || target === "charts",
    "target must be 'tables' or 'charts'. categoryFields is empty on a Table and names the bound "
    + "category field on a Chart; the wrong one drops every comment while the panel blames the "
    + "filters, so the encoder has to know which visual it is writing for");
  if (target === "charts") {
    need(Array.isArray(categoryFields) && categoryFields.length
      && categoryFields.every((f) => typeof f === "string" && f),
      "categoryFields is required on a Chart: name the bound category field, e.g. ['Year'], or "
      + "one entry per level on a hierarchy, e.g. ['Year','Quarter Name']. The empty list is the "
      + "Table shape and drops every comment");
  } else {
    need(categoryFields === undefined
      || (Array.isArray(categoryFields) && categoryFields.length === 0),
      "categoryFields must be omitted or empty on a Table: the category is carried by "
      + "dataPointSelection there, and every Table in the template corpus emits an empty list");
  }
  need(Array.isArray(currentFilters) && currentFilters.length,
    "currentFilters is required and must describe the LIVE filter state. A comment whose filter "
    + "context does not match what the page shows is silently dropped, and omitting the key "
    + "entirely blanks the whole visual");
  need(Array.isArray(comments) && comments.length, "comments is required and needs one entry");
  const anchored = comments.filter((c) => c && !c.highlightId);
  need(!anchored.length || (Array.isArray(valuesOrder) && valuesOrder.length),
    "valuesOrder is required when a comment anchors to a cell: the Values projections in binding "
    + "order, since a comment anchors to a column by its position in that list");

  for (const f of currentFilters) {
    need(f && f.fieldName && f.queryName && "value" in f,
      "every currentFilters entry needs fieldName, queryName and value");
  }
  const stamp = timestamp ?? "2026-01-01T00:00:00.000Z";
  const out = [];
  const filterContexts = () => currentFilters.map((f) => ({
    fieldName: f.fieldName, queryName: f.queryName, value: f.value,
  }));
  const opsOf = (text) => (typeof text === "string"
    ? [{ insert: text }]
    : text.map((r) => ({ insert: r.text, ...(r.bold || r.italic
        ? { attributes: { ...(r.bold ? { bold: true } : {}), ...(r.italic ? { italic: true } : {}) } }
        : {}) })));

  for (const c of comments) {
    need(c && c.text, "every comment needs text");
    if (c.highlightId) {
      // A comment attached to a highlight carries no anchor of its own: the shape owns the
      // position. commentType 0 is the form Desktop writes for these.
      need(!c.cell, "a comment attaches to EITHER a cell OR a highlightId, not both");
      need(typeof c.highlightId === "string" && /^[0-9a-f-]{36}$/i.test(c.highlightId),
        "highlightId must be the uuid of an entry encode_highlights returned (its ids map)");
      out.push({
        uuid: stableId(`highlight-comment|${c.highlightId}`),
        highlightId: c.highlightId,
        title: "",
        deltaContent: { ops: opsOf(c.text) },
        commentType: 0,
        filterContexts: filterContexts(),
        categoryFields: target === "charts" ? [...categoryFields] : [],
        createdAt: stamp,
        updatedAt: stamp,
      });
      continue;
    }
    need(c.cell, "every comment needs a cell (or a highlightId to attach to a highlight)");
    need(c.cell.category !== undefined && c.cell.category !== null,
      "cell.category is required: the row the comment anchors to");
    need(c.cell.column, "cell.column is required: which Values column the comment sits on");
    const idx = valuesOrder.indexOf(c.cell.column);
    need(idx !== -1,
      `cell.column '${c.cell.column}' is not in valuesOrder, so there is no column to anchor to`);

    const ops = opsOf(c.text);

    out.push({
      // The authored title is ignored by the product, which derives the heading from the
      // anchored cell. Writing the form Desktop writes avoids a diff that means nothing.
      title: `${c.cell.category} - null`,
      deltaContent: { ops },
      commentType: 1,
      filterContexts: filterContexts(),
      uuid: stableId(`${c.cell.category}|${c.cell.group ?? ""}|${c.cell.column}`),
      categoryFields: target === "charts" ? [...categoryFields] : [],
      dataProperty: 7 + idx,
      dataPointSelection: {
        identifier: {
          fullGroup: c.cell.group ?? null,
          fullCategory: c.cell.category,
        },
      },
      // Required. Omit them and the bubbles anchor but the panel silently drops the comment.
      createdAt: stamp,
      updatedAt: stamp,
    });
  }

  return emit("annotationLayerSettings.annotationComments", out, {
    companion: "commentBoxSettings.show must be true, or nothing appears.",
    expectedBubbleCount: out.length,
    warnings: ["Bubbles number in render order among the comments that actually render, so count "
      + `them: if the last bubble is below ${out.length}, a comment was dropped for a filter `
      + "context that does not match the live state."],
  });
}

// --- Tables: highlights (a rectangle or an ellipse over cells) ------------------------------------

/**
 * `annotationLayerSettings.annotationHighlights`.
 *
 * Two context keys, `sortByColumnContext` and `orderOfColumnsContext`, are required on EVERY
 * entry: omit either and the WHOLE VISUAL renders blank, with no error and no placeholder
 * (bisected over three arms, 2026-08-14). This encoder writes both from the column list, so the
 * fault cannot be authored.
 *
 * The column vocabulary here is NOT the one annotationComments uses. A comment anchors by
 * `7 + position in Values`; a highlight anchors by a stable per-column index carried in
 * `orderOfColumnsContext`, whose array ORDER is the left-to-right display order. Measured on
 * tables with one comparison scenario: `actual` 0, the comparison (`plan`, `previousYear` or
 * `forecast`) 1, `actual-<comparison>` 2, `actual-<comparison>-percent` 3. Any other column —
 * a second comparison, a forecast beside a plan — has no measured index, so it must be passed as
 * `{ name, index }` read back from a Desktop-saved visual, and the encoder refuses to guess.
 */
const HIGHLIGHT_COMPARISONS = ["plan", "previousYear", "forecast"];

function highlightColumnIndex(name, comparison) {
  if (name === "actual") return 0;
  if (name === comparison) return 1;
  if (name === `actual-${comparison}`) return 2;
  if (name === `actual-${comparison}-percent`) return 3;
  return null;
}

function encodeHighlights({ columns, sortByColumn, sortDirection, currentFilters, highlights } = {}) {
  need(Array.isArray(columns) && columns.length,
    "columns is required: the table's scenario columns in left-to-right display order, e.g. "
    + "['previousYear','actual','actual-previousYear','actual-previousYear-percent']");
  const names = columns.map((c) => (typeof c === "string" ? c : c && c.name));
  need(names.every((n) => typeof n === "string" && n), "every column is a name or {name, index}");
  const comparisons = names.filter((n) => HIGHLIGHT_COMPARISONS.includes(n));
  const comparison = comparisons.length === 1 ? comparisons[0] : null;
  const order = columns.map((c) => {
    if (typeof c !== "string") {
      need(Number.isInteger(c.index) && c.index >= 0, `column '${c.name}' needs an integer index`);
      return [c.name, c.index];
    }
    const idx = highlightColumnIndex(c, comparison);
    need(idx !== null,
      `column '${c}' has no measured index. The vocabulary is measured only for a table with ONE `
      + "comparison scenario (actual 0, comparison 1, actual-<cmp> 2, actual-<cmp>-percent 3); "
      + "for anything else pass {name, index} read from orderOfColumnsContext in a Desktop-saved "
      + "visual, because a wrong index highlights the wrong column in silence");
    return [c, idx];
  });
  const sortBy = sortByColumn ?? "actual";
  need(names.includes(sortBy), `sortByColumn '${sortBy}' is not one of the columns`);
  const dir = sortDirection ?? 1;
  need(dir === 0 || dir === 1, "sortDirection is 0 or 1");
  need(Array.isArray(currentFilters) && currentFilters.length,
    "currentFilters is required and must describe the LIVE filter state; an absent filterContexts "
    + "key is the same blank-visual fault the comment layer has");
  for (const f of currentFilters) {
    need(f && f.fieldName && f.queryName && "value" in f,
      "every currentFilters entry needs fieldName, queryName and value");
  }
  need(Array.isArray(highlights) && highlights.length, "highlights is required and needs one entry");

  const out = []; const ids = {};
  for (const h of highlights) {
    need(h && Array.isArray(h.rows) && h.rows.length,
      "every highlight needs rows: the category members it covers, e.g. ['Enterprise','SMB']");
    need(Array.isArray(h.columns) && h.columns.length,
      "every highlight needs columns: names from the columns list");
    for (const col of h.columns) need(names.includes(col), `highlight column '${col}' is not in columns`);
    const shape = h.shape ?? "rectangle";
    need(shape === "rectangle" || shape === "ellipse", "shape is 'rectangle' or 'ellipse'");
    const rows = h.rows.map((r) => (typeof r === "string" || typeof r === "number"
      ? { category: r, group: "" } : { category: r.category, group: r.group ?? "" }));
    const key = h.id ?? `${rows.map((r) => `${r.group}/${r.category}`).join(",")}|${h.columns.join(",")}|${shape}`;
    const uuid = stableId(`highlight|${key}`);
    ids[h.id ?? key] = uuid;
    out.push({
      uuid,
      highlightType: shape === "ellipse" ? 1 : 0,
      filterContexts: currentFilters.map((f) => ({
        fieldName: f.fieldName, queryName: f.queryName, value: f.value,
      })),
      sortByColumnContext: { categorySortDirection: dir, chartSortDirection: dir,
        columnNameToSortBy: sortBy, referenceChartToSortBy: null },
      orderOfColumnsContext: order,
      dataPointSelections: rows.map((r) => ({ identifier: { fullGroup: r.group, fullCategory: String(r.category) } })),
      dataProperties: h.columns.map((col) => order.find(([n]) => n === col)[1]),
    });
  }
  return emit("annotationLayerSettings.annotationHighlights", out, {
    ids,
    companion: "A highlight renders on its own. To put text on it, pass its uuid (from ids) as "
      + "highlightId to encode_annotations, and set commentBoxSettings.show to true.",
    warnings: ["Tables only: Charts and Cards declare no annotationHighlights.",
      "The highlight covers rows x columns. One entry boxes one column across several rows or one "
      + "cell; several cells that do not form a block are several entries."],
  });
}

// --- Charts: CAGR arrows ------------------------------------------------------------------------

/**
 * `annotationLayerSettings.annotationCagrArrows`. One arrow spans the whole series, first point
 * to last; there is no data anchor. `filterContexts` is required for the same reason as everywhere
 * in the annotation layer. The label is free text and renders verbatim, and the number is
 * compounded PER CATEGORY STEP, so on a monthly axis a label that says CAGR is a monthly rate.
 */
function encodeCagrArrows({ currentFilters, arrows } = {}) {
  need(Array.isArray(currentFilters) && currentFilters.length,
    "currentFilters is required and must describe the LIVE filter state");
  for (const f of currentFilters) {
    need(f && f.fieldName && f.queryName && "value" in f,
      "every currentFilters entry needs fieldName, queryName and value");
  }
  need(Array.isArray(arrows) && arrows.length, "arrows is required and needs one entry");
  const out = arrows.map((a, i) => {
    const label = a && a.label !== undefined ? String(a.label) : "CAGR";
    return {
      uuid: stableId(`cagr|${i}|${label}`),
      filterContexts: currentFilters.map((f) => ({
        fieldName: f.fieldName, queryName: f.queryName, value: f.value,
      })),
      settings: { arrowHeadType: a.headType ?? 0, arrowLineWidth: a.lineWidth ?? 2,
        connectingLineColor: a.color ?? "#C2C2C2", connectingLineStyle: a.lineStyle ?? 1,
        labelTitle: label },
    };
  });
  return emit("annotationLayerSettings.annotationCagrArrows", out, {
    warnings: ["The rate is compounded per CATEGORY STEP: on a monthly axis a label reading CAGR "
      + "shows a monthly rate. Put the arrow on a yearly axis or name the period in the label.",
      "Charts only, and not every chart form offers it; a form that does not draw it is not a "
      + "bug to chase."],
  });
}

// --- Cards: per-card inversion, which needs ids Desktop mints --------------------------------

/**
 * Card ids are UUID v5 under a Zebra-internal namespace: deterministic, but not reproducible
 * from the five standard namespaces, so they cannot be computed before a render. That forces two
 * steps, and the encoder's job in the first is to refuse to invent an id.
 */
function planCardInvert({ cardsToInvert } = {}) {
  need(Array.isArray(cardsToInvert) && cardsToInvert.length,
    "cardsToInvert is required: the card labels you want to read as costs");
  return {
    property: null,
    instruction: [
      "Card ids cannot be computed. Author the Cards visual with NO customData at all, open it in",
      "Power BI Desktop once and save, then read the minted ids back out of",
      "customData.uniformData.cards and call encode_card_invert with them.",
      `Cards to invert once you have the ids: ${cardsToInvert.join(", ")}.`,
    ].join(" "),
    cardsToInvert,
  };
}

function encodeCardInvert({ cardIds, instance } = {}) {
  need(Array.isArray(cardIds) && cardIds.length,
    "cardIds is required. Run plan_card_invert first: the ids are minted by Desktop and cannot "
    + "be computed ahead of a render");
  const cards = {};
  for (const c of cardIds) {
    need(c && c.id, "every cardIds entry needs an id read back from the saved report");
    need(typeof c.invert === "boolean", `card '${c.id}' needs invert: true or false`);
    cards[c.id] = { id: c.id, kpiInvert: c.invert };
  }
  // No globalCardSize, deliberately. An authored uniformData whose cards{} is empty is accepted
  // without error and silently ignored for sizing, so offering the parameter would offer a no-op.
  return emit("customData.uniformData",
    { instance: typeof instance === "number" ? instance : 0, cards, groups: {} },
    { companion: "Card size is not settable here. Use grid.cardsInRow and the container height: "
        + "a card auto-sizes to its content, about 264px with Values and PreviousYear." });
}

// --- The simple data-value lists -------------------------------------------------------------

const LIST_TARGETS = {
  chartResults: "categoriesMetadata.results",
  chartHighlighted: "categoriesMetadata.highlighted",
  groupsInverted: "groupsMetadata.inverted",
  tableGroupsCollapsed: "chartSettings.groupsCollapsed",
  tableCollapsedVirtually: "categoriesMetadata.collapsedVirtually",
};

function encodeDataValueList({ target, values } = {}) {
  need(target && LIST_TARGETS[target],
    `target must be one of: ${Object.keys(LIST_TARGETS).join(", ")}`);
  need(Array.isArray(values) && values.length,
    "values is required: the literal data values off the binding, exactly as they appear");
  const extra = {};
  if (target === "tableCollapsedVirtually") {
    extra.companion = "chartSettings.userChangedExpandCollapse must be true alongside this.";
  }
  if (target === "groupsInverted") {
    extra.companion = "This supersedes chartSettings.invert, which applies to the whole visual.";
  }
  // A data value can contain a real newline. JSON.stringify escapes it, which is correct: pass
  // the value as it appears in the data and do not pre-escape it.
  extra.warnings = ["Every data-value-keyed property breaks silently when the data changes, and "
    + "there is no validation for it. Re-check after a refresh that changes category names."];
  return emit(LIST_TARGETS[target], values, extra);
}

// --- Charts: per-category scenarios (solid actuals, hatched forecast, on ONE series) -----------

/**
 * `categoriesMetadata.scenarios` plus its three companions. A build-up whose banked part is solid
 * and whose projected steps are hatched does NOT come from binding the Forecast role -- that makes
 * the chart bridge total forecast down to actual, a red cascade, whatever `chartType` says. It
 * comes from naming individual CATEGORY VALUES as forecast: `[{"Forecast":3},{"Stage 2":3}]`, an
 * array of single-key objects mapping one data value to one scenario enum.
 *
 * Only `3` (Forecast) has been confirmed by render, so it is the only value accepted here; the
 * argument shape asks for the value and refuses anything else rather than letting a guess through
 * to a silent default. `floatingResults` marks the steps that read as components of the build-up
 * (no good/bad colour: they are not deviations), and `results` names every anchor and step. The
 * four keys were reproduced as one set; nothing establishes which alone is load-bearing.
 *
 * Every key here is a DATA VALUE, so the whole thing breaks silently when the data changes --
 * the same warning `groupsMetadata.inverted` carries.
 */
const SCENARIO_ENUM = { forecast: 3 };

function encodeCategoryScenarios({ scenarios, floating, results, highlighted } = {}) {
  need(scenarios && typeof scenarios === "object" && !Array.isArray(scenarios)
    && Object.keys(scenarios).length,
    "scenarios is required: an object mapping each category VALUE to a scenario, e.g. "
    + "{ 'Forecast': 'forecast', '2-Develop qualified': 'forecast' } (or the enum number 3)");
  const out = [];
  for (const [value, s] of Object.entries(scenarios)) {
    const code = typeof s === "string" ? SCENARIO_ENUM[s.toLowerCase()] : s;
    need(Object.values(SCENARIO_ENUM).includes(code),
      `scenarios['${value}'] is ${JSON.stringify(s)}; only 'forecast' (3) is confirmed by render. `
      + "Another enum value would be a guess the visual accepts and draws as something else");
    out.push({ [value]: code });
  }
  need(Array.isArray(results) && results.length,
    "results is required: every category value in the build-up, anchors and steps, in order -- "
    + "Zebra draws the series from this list");
  const named = new Set(Object.keys(scenarios));
  for (const v of named) {
    need(results.includes(v), `scenarios names '${v}' but results does not list it, so the hatch `
      + "would apply to a step that is not drawn");
  }
  need(floating === undefined || (Array.isArray(floating)
    && floating.every((v) => results.includes(v))),
    "floating must list values that are also in results: the steps that read as components of "
    + "the build-up rather than as variances");
  need(highlighted === undefined || Array.isArray(highlighted),
    "highlighted, when given, is a list of category values");

  const chain = (property, values, rest) =>
    ({ ...emit(property, values), ...(rest ? { also: rest } : {}) });
  const also = chain("categoriesMetadata.results", results,
    chain("categoriesMetadata.floatingResults", floating ?? [],
      chain("categoriesMetadata.highlighted", highlighted ?? [])));

  return emit("categoriesMetadata.scenarios", out, {
    also,
    companion: "stackedChartSettings.stackedWaterfallChartEnabled: true alongside this, and "
      + "chartSettings.showGrandTotal: false when the first result IS the total. Bind Values "
      + "only -- the Forecast role must stay EMPTY, or the chart bridges forecast down to actual.",
    warnings: ["Every key is a data value: the hatch disappears without an error when a category "
      + "is renamed. Re-check after any refresh that changes members.",
      "Only Forecast (3) is render-confirmed. The four keys were proven as one set; do not drop "
      + "one and expect the rest to hold."],
  });
}

// --- Tables+ and Charts+: where viewer comments live ---------------------------------------------

/**
 * `annotationLayerSettings.annotationsStorageConfig` — the link from a Tables+ or Charts+ visual
 * to the Excel workbook on SharePoint that holds its view-mode comments.
 *
 * The visual resolves it as `/sites/{siteId}{folderPath}/{fullFileName}:/workbook` on Microsoft
 * Graph, so all three parts are load-bearing and none is checked by Desktop: a wrong one shows
 * the comment panel's loading skeleton and then nothing, with no error. `siteId` is the site
 * COLLECTION id, the first of the three GUIDs packed into a Graph driveId, and the encoder
 * derives it from a driveId when given one so nobody has to decode base64 by hand.
 *
 * Render-verified 2026-09-05 with a control: the same visual pointed at a workbook with two
 * comments showed both; pointed at an empty workbook it showed "No comments match this view".
 */
function siteIdFromDriveId(driveId) {
  need(typeof driveId === "string" && driveId.startsWith("b!"),
    "driveId must be a Graph drive id, which starts with b!");
  const b64 = driveId.slice(2).replace(/-/g, "+").replace(/_/g, "/");
  const raw = Buffer.from(b64 + "=".repeat((4 - (b64.length % 4)) % 4), "base64");
  need(raw.length === 48, `driveId decodes to ${raw.length} bytes, not the 48 of three GUIDs`);
  // The three GUIDs are little-endian in their first three groups, as SharePoint packs them.
  const g = raw.subarray(0, 16);
  const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return [hex(g.subarray(0, 4).reverse()), hex(g.subarray(4, 6).reverse()),
    hex(g.subarray(6, 8).reverse()), hex(g.subarray(8, 10)), hex(g.subarray(10, 16))].join("-");
}

function encodeStorageConfig({ siteId, driveId, folderPath, fileName } = {}) {
  need(siteId || driveId, "siteId or driveId is required: the site collection the workbook is in");
  const site = siteId ?? siteIdFromDriveId(driveId);
  need(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(site),
    `siteId must be the site collection GUID, not '${site}'. From a hostname,guid,guid triple `
    + "take the FIRST guid; from a driveId pass driveId instead and it is derived");
  need(typeof folderPath === "string" && folderPath.startsWith("/drive/root:"),
    "folderPath must start with /drive/root: — the library root is '/drive/root:' and a folder "
    + "is '/drive/root:/Folder/Sub', which is how the visual's own file picker writes it");
  need(!folderPath.endsWith("/"), "folderPath must not end with a slash; the file name is joined "
    + "with one");
  need(typeof fileName === "string" && /\.xlsx$/i.test(fileName),
    "fileName must end in .xlsx: the visual accepts no other workbook format");
  need(!fileName.includes("/"), "fileName is the bare file name; the folder goes in folderPath");
  const cfg = { storageBackend: "sharePointExcel",
    storageOptions: { siteId: site, folderPath, fullFileName: fileName } };
  return emit("annotationLayerSettings.annotationsStorageConfig", cfg, {
    companion: "commentBoxSettings.show must be true, or nothing appears. The visual must be "
      + "Tables+ or Charts+: the certified twins declare the property and ignore it. The "
      + "workbook must exist at that path before the report is opened, with an 'Annotation' "
      + "sheet holding one table headed UUID, Type, Tenant ID, User ID, User Name, Content, "
      + "CreatedAt, UpdatedAt, Status.",
    warnings: ["Nothing checks the path until the visual loads. A wrong site, folder or file "
      + "name shows the loading skeleton, then an empty panel, with no error anywhere.",
      "Viewers see the comments only if they can open the workbook on SharePoint; report access "
      + "alone shows them nothing."],
  });
}

// --- computed rows and the sort ---------------------------------------------------------------

/** A PBIR literal as a plain value: 'actual' -> "actual", 0D and 0L -> 0. Anything else -> undefined. */
function plainLiteral(prop) {
  const raw = prop && prop.expr && prop.expr.Literal && prop.expr.Literal.Value;
  if (typeof raw !== "string") return undefined;
  if (/^-?\d+(?:\.\d+)?[DLM]?$/.test(raw)) return Number(raw.replace(/[DLM]$/, ""));
  return raw.replace(/^'/, "").replace(/'$/, "").replace(/''/g, "'");
}

/** The properties of one object group in a visual's `objects`, or {}. */
function groupProps(objects, group) {
  const g = objects && objects[group];
  return (Array.isArray(g) && g[0] && g[0].properties) || {};
}

/** A blob property (JSON inside a string literal) parsed, or undefined. */
function blobOf(prop) {
  const s = plainLiteral(prop);
  if (typeof s !== "string") return undefined;
  try { return JSON.parse(s); } catch { return undefined; }
}

/**
 * Does a Tables or Tables+ visual with computed rows sort its rows by a value column?
 *
 * Computed rows are `categoriesMetadata.addedFormulas`. Their position is "after row X", and a sort by
 * a value column ignores it: the rows are ordered by size and the subtotals land among the lines they
 * total. Given a visual's `objects` and the names its Category binds (property, display name), returns
 * null when the sort leaves the statement order alone, otherwise
 * `{ columnName, categorySort, chartSort, computedRows }`.
 *
 * What counts as a sort by value, and the evidence for each part:
 *   - `categorySort` 1 (descending) or 2 (ascending) with `columnName` left out or naming a value
 *     column: the table orders its rows by that column. Measured on Tables+ with no computed rows.
 *   - `categorySort` 0 with `columnName` naming a value column and NO `chartSort`: one Tables+ with
 *     computed rows drew its rows in ascending order of that column. This branch rests on that one
 *     render. The shipped templates cannot test it: every one of their tables with computed rows is a
 *     certified Tables, and none writes `categorySort` 0 without `chartSort`.
 * What does not count: `columnName` `category` or the category field (the table's own order),
 * `categorySort` 0 with `chartSort` 0 (the form 28 shipped statement tables write, and what a Tables+
 * drew in statement order), a `columnName` hidden in `columnSettings` (an order column), a
 * `columnName` with no `categorySort`, and no `sortSettings` at all.
 */
function computedRowsSortedByValue(objects, categoryNames) {
  const added = blobOf(groupProps(objects, "categoriesMetadata").addedFormulas);
  if (!Array.isArray(added) || !added.length) return null;
  const s = groupProps(objects, "sortSettings");
  const categorySort = plainLiteral(s.categorySort);
  if (typeof categorySort !== "number") return null;
  const chartSort = plainLiteral(s.chartSort);
  const columnName = plainLiteral(s.columnName);
  const own = new Set(["category", ...(categoryNames || [])].filter((n) => typeof n === "string")
    .map((n) => n.toLowerCase()));
  const named = typeof columnName === "string" && columnName !== "";
  if (named && own.has(columnName.toLowerCase())) return null;
  const chartSettings = groupProps(objects, "chartSettings");
  const settings = blobOf(chartSettings.columnSettings);
  // `hidden` is written at column level and inside the view object. Only the view the visual reads
  // counts: tableView when chartSettings.showAsTable is true, chartView otherwise.
  const asTable = plainLiteral(chartSettings.showAsTable);
  const view = asTable === true || asTable === "true" ? "tableView" : "chartView";
  const hiddenCol = named && settings && typeof settings === "object" ? settings[columnName] : null;
  if (hiddenCol && (hiddenCol.hidden === true || hiddenCol[view]?.hidden === true)) return null;
  const byValue = categorySort === 1 || categorySort === 2
    || (categorySort === 0 && named && chartSort === undefined);
  return byValue ? { columnName: named ? columnName : null, categorySort, chartSort: chartSort ?? null,
    computedRows: added.length } : null;
}

/** The sentence both the writers and the checker give for that fault, as the fix. */
const COMPUTED_ROWS_SORT_FIX = "Sort by the category's own order instead: set sortSettings.categorySort "
  + "and sortSettings.chartSort to 0, with sortSettings.columnName left out or set to 'category', or "
  + "bind an order column, hide it in chartSettings.columnSettings and sort on it.";

module.exports = {
  computedRowsSortedByValue, COMPUTED_ROWS_SORT_FIX,
  VARIANCE_TYPES, CONDITIONAL_VARIANCE_UNITS,
  encodeTableColumns, encodeTableCalculations, encodeAddedFormulas, encodeAnnotations,
  planCardInvert, encodeCardInvert, encodeDataValueList, encodeStorageConfig, siteIdFromDriveId,
  encodeHighlights, encodeCagrArrows, encodeCategoryScenarios,
  EncodeError, stableId, literalOf, COMPARISONS, SCENARIO_KEYS, LIST_TARGETS, SCENARIO_ENUM,
  TABLE_SCENARIOS, tableReferences, tableComparisonSlots, calculationsFaults, suggestCalculations,
};
