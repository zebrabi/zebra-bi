// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * write_project, the semantic model: tables with their embedded rows, the calendar, scenarios, measures and relationships.
 * project.js holds the tool and describes the whole write.
 */

const ps = require("./profile-source.js");
const enc = require("./encoders.js");
const {
  CALENDAR, CODES, memberKey, codeOf, notAdditive, DATE_PART, keyish, AMOUNT_HINT, SCENARIO_KEYS,
  METRIC_KEYS, knownKeys, cleanName, uniqueName, tmdlName, daxTable, daxBracket, daxCol, daxString,
  isBlank, decideKind, plainNumber, textConstant, orderKey,
} = require("./project-source.js");

const { EncodeError } = enc;
const need = (cond, msg) => { if (!cond) throw new EncodeError(msg); };

// --- the model ------------------------------------------------------------------------------

/**
 * Turns one source table into its model form: kept columns, kinds, model names, DATATABLE layout.
 * Date columns become three hidden integer columns in the rows (Year, MonthNo, Day) and the date
 * itself is built outside the rows in ADDCOLUMNS, so no row ever holds a function call.
 */
function modelTable(t, modelName, assumptions) {
  const ov = t.override || {};
  const types = ov.types || {};
  const hidden = new Set((ov.hidden || []).map((h) => String(h).toLowerCase()));
  for (const k of Object.keys(types)) {
    need(t.header.some((h) => h.toLowerCase() === k.toLowerCase()),
      `tables[${t.stem}].types names '${k}', which is not a column of ${t.file}. Columns: ${t.header.join(", ")}.`);
  }
  for (const h of hidden) {
    need(t.header.some((x) => x.toLowerCase() === h),
      `tables[${t.stem}].hidden names '${h}', which is not a column of ${t.file}.`);
  }
  const profiled = ps.profileColumns(t.header, t.rows);
  const taken = new Set();
  const cols = t.header.map((h, i) => {
    const values = t.rows.map((r) => (r[i] === undefined ? "" : String(r[i]).trim()));
    const forcedKey = Object.keys(types).find((k) => k.toLowerCase() === h.toLowerCase());
    const k = decideKind(t.stem, h, values, profiled[i].type, forcedKey ? types[forcedKey] : null, assumptions);
    const name = uniqueName(cleanName(h, `Column ${i + 1}`), taken);
    if (name !== h) assumptions.push(`${t.stem}[${h}] is named ${modelName}[${name}] in the model.`);
    return { source: h, index: i, name, ...k, hidden: hidden.has(h.toLowerCase()), profile: profiled[i] };
  });
  return { ...t, name: modelName, cols, profiled, taken, measures: [] };
}

/** The DATATABLE columns in order, with each date replaced by its three parts, then the ADDCOLUMNS. */
function layout(mt, assumptions) {
  const dt = [];
  const added = [];
  for (const c of mt.cols) {
    if (c.kind !== "date") { dt.push({ col: c, type: c.kind }); continue; }
    const parts = ["Year", "MonthNo", "Day"].map((p) => uniqueName(`${c.name} ${p}`, mt.taken));
    c.parts = parts;
    parts.forEach((p, j) => dt.push({ col: c, type: "integer", part: j, name: p }));
    added.push(c);
  }
  void assumptions;
  return { dt, added };
}

const DT_TYPE = { text: "STRING", integer: "INTEGER", number: "DOUBLE" };
const TMDL_TYPE = { text: "string", integer: "int64", number: "double", date: "dateTime" };

/**
 * The partition expression. It starts four tabs in, one level deeper than `source =`, and every
 * nested line adds one more tab, so each row sits at the expression's base indent or deeper and no
 * line is indented with spaces.
 */
function datatableText(mt, lay, stats) {
  const B = "\t\t\t\t";
  const decls = lay.dt.map((d) => `${daxString(d.name || d.col.name)}, ${DT_TYPE[d.type]}`).join(", ");
  const lines = [];
  const wrapped = lay.added.length > 0;
  const pad = wrapped ? "\t" : "";
  if (wrapped) lines.push(`${B}ADDCOLUMNS (`);
  lines.push(`${B}${pad}DATATABLE (`);
  lines.push(`${B}${pad}\t${decls},`);
  lines.push(`${B}${pad}\t{`);
  const rowLines = [];
  for (const r of mt.rows) {
    const cells = [];
    for (const d of lay.dt) {
      if (d.col.orderOf) {
        // An order column: the position of this row's member, a constant looked up per row.
        cells.push(String(d.col.orderOf.positions.get(orderKey(r[d.col.orderOf.index]))));
        continue;
      }
      const raw = (r[d.col.index] === undefined ? "" : String(r[d.col.index])).trim();
      const blank = isBlank(raw);
      if (d.part !== undefined) {
        if (blank) { cells.push("0"); continue; }
        const iso = ps.toIsoDate(raw, d.col.dayFirst);
        cells.push(String(Number(iso.split("-")[d.part])));
      } else if (d.type === "text") {
        cells.push(blank ? "\"\"" : textConstant(raw, stats));
      } else {
        cells.push(blank ? "0" : plainNumber(raw));
      }
    }
    rowLines.push(`${B}${pad}\t\t{${cells.join(", ")}}`);
  }
  lines.push(rowLines.join(",\n"));
  lines.push(`${B}${pad}\t}`);
  if (wrapped) {
    lines.push(`${B}\t),`);
    lay.added.forEach((c, i) => {
      const [y, m, d] = c.parts.map(daxBracket);
      const build = c.blanks
        ? `IF ( ${y} = 0, BLANK (), DATE ( ${y}, ${m}, ${d} ) )`
        : `DATE ( ${y}, ${m}, ${d} )`;
      lines.push(`${B}\t${daxString(c.name)}, ${build}${i < lay.added.length - 1 ? "," : ""}`);
    });
    lines.push(`${B})`);
  } else {
    lines.push(`${B})`);
  }
  return lines.join("\n");
}

function columnBlock(name, props) {
  return [`\tcolumn ${tmdlName(name)}`, ...props.map((p) => `\t\t${p}`)].join("\n");
}

function dataColumnProps(type, opts = {}) {
  const props = [`dataType: ${type}`];
  if (opts.isKey) props.push("isKey");
  if (opts.hidden) props.push("isHidden");
  props.push("summarizeBy: none", "isNameInferred", `sourceColumn: ${daxBracket(opts.source)}`);
  if (opts.formatString) props.push(`formatString: ${opts.formatString}`);
  if (opts.sortBy) props.push(`sortByColumn: ${tmdlName(opts.sortBy)}`);
  return props;
}

function measureBlock(m) {
  const body = m.dax.split("\n").map((l) => `\t\t\t${l}`).join("\n");
  return [`\tmeasure ${tmdlName(m.name)} =`, body, `\t\tformatString: ${m.format}`].join("\n");
}

function tableText(mt, lay, stats) {
  const parts = [`table ${tmdlName(mt.name)}`];
  for (const m of mt.measures) parts.push("", measureBlock(m));
  const declared = [];
  for (const d of lay.dt) {
    if (d.part !== undefined) {
      declared.push(columnBlock(d.name, dataColumnProps("int64", { hidden: true, source: d.name, formatString: "0" })));
    } else {
      const c = d.col;
      declared.push(columnBlock(c.name, dataColumnProps(TMDL_TYPE[c.kind], {
        hidden: c.hidden, source: c.name, formatString: c.kind === "integer" ? "0" : null, sortBy: c.sortBy })));
    }
  }
  for (const c of lay.added) {
    declared.push(columnBlock(c.name, dataColumnProps("dateTime", { hidden: c.hidden, source: c.name, formatString: "yyyy-MM-dd" })));
  }
  for (const b of declared) parts.push("", b);
  parts.push("", `\tpartition ${tmdlName(mt.name)} = calculated`, "\t\tmode: import", "\t\tsource =",
    datatableText(mt, lay, stats));
  return `${parts.join("\n")}\n`;
}

function calendarText(cal) {
  const B = "\t\t\t\t";
  const cols = [];
  cols.push(columnBlock("Date", dataColumnProps("dateTime", { isKey: true, source: "Date", formatString: "yyyy-MM-dd" })));
  const add = [];
  const col = (name, type, expr, opts = {}) => {
    cols.push(columnBlock(name, dataColumnProps(type, { ...opts, source: name })));
    add.push(`${daxString(name)}, ${expr}`);
  };
  col("Year", "int64", "YEAR ( [Date] )", { formatString: "0" });
  col("MonthNo", "int64", "MONTH ( [Date] )", { hidden: true, formatString: "0" });
  col("Month", "string", "FORMAT ( [Date], \"mmm\" )", { sortBy: "MonthNo" });
  col("QuarterNo", "int64", "QUARTER ( [Date] )", { hidden: true, formatString: "0" });
  col("Quarter", "string", "\"Q\" & QUARTER ( [Date] )", { sortBy: "QuarterNo" });
  col("YearMonth", "string", "YEAR ( [Date] ) & \"-\" & FORMAT ( MONTH ( [Date] ), \"00\" )");
  if (cal.pyDate) {
    // Each date's date one year later, 29 February going to 28 February. The PY measure keeps the
    // prior dates whose next-year date is selected, so every prior date counts in exactly one
    // selected date: a whole month always gets the whole month a year earlier, 29 February included.
    col("Next year date", "dateTime", "IF ( MONTH ( [Date] ) = 2 && DAY ( [Date] ) = 29, "
      + "DATE ( YEAR ( [Date] ) + 1, 2, 28 ), DATE ( YEAR ( [Date] ) + 1, MONTH ( [Date] ), DAY ( [Date] ) ) )",
      { hidden: true, formatString: "yyyy-MM-dd" });
  }
  if (cal.fiscalStart !== 1) {
    col("Fiscal Year", "int64", `YEAR ( EDATE ( [Date], ${(13 - cal.fiscalStart) % 12} ) )`, { formatString: "0" });
    col("Fiscal Period", "int64", `MOD ( MONTH ( [Date] ) - ${cal.fiscalStart}, 12 ) + 1`, { formatString: "0" });
  }
  const [y1] = cal.first.split("-").map(Number);
  const [y2, m2, d2] = cal.last.split("-").map(Number);
  const src = [
    `${B}ADDCOLUMNS (`,
    `${B}\tCALENDAR ( DATE ( ${y1}, 1, 1 ), DATE ( ${y2}, ${m2}, ${d2} ) ),`,
    ...add.map((a, i) => `${B}\t${a}${i < add.length - 1 ? "," : ""}`),
    `${B})`,
  ].join("\n");
  const parts = [`table ${CALENDAR}`, "\tdataCategory: Time"];
  for (const b of cols) parts.push("", b);
  parts.push("", `\tpartition ${CALENDAR} = calculated`, "\t\tmode: import", "\t\tsource =", src);
  return `${parts.join("\n")}\n`;
}

// --- scenarios and measures -------------------------------------------------------------------

function findColumn(mt, ref, what) {
  need(typeof ref === "string" && ref.length, `${what} must name a column.`);
  const m = /^(.+)\[(.+)\]$/.exec(ref);
  const colName = m ? m[2] : ref;
  if (m) {
    const t = m[1].replace(/^'|'$/g, "").toLowerCase();
    need(t === mt.stem.toLowerCase() || t === mt.name.toLowerCase(),
      `${what} '${ref}' names table '${m[1]}', but the measures live on the fact table ${mt.name}.`);
  }
  const c = mt.cols.find((x) => x.source.toLowerCase() === colName.toLowerCase())
    || mt.cols.find((x) => x.name.toLowerCase() === colName.toLowerCase());
  need(c, `${what} '${ref}' is not a column of ${mt.name}. Columns: ${mt.cols.map((x) => x.source).join(", ")}.`);
  return c;
}

/** The scenario block, filled from the profile where it can be and refused where it cannot. */
function resolveScenarios(input, fact, tables, joins, dateCol, assumptions) {
  const s = input === undefined ? null : input;
  if (s !== null) {
    need(s && typeof s === "object" && !Array.isArray(s), "scenarios must be an object.");
    knownKeys(s, SCENARIO_KEYS, "scenarios");
  }
  let form = s && s.form;
  let out;
  if (!s || form === undefined) {
    const detected = detectLong(fact, tables, joins);
    if (detected) {
      form = "long";
      out = { form, column: detected.column, members: detected.members };
      assumptions.push(`Scenarios: long form, read from ${fact.name}[${detected.column.name}]: `
        + Object.entries(detected.members).map(([v, c]) => `${v} = ${c}`).join(", ")
        + `${detected.labels ? ` (keys labelled by ${detected.labels})` : ""}.`);
      for (const v of detected.unmapped) assumptions.push(`Scenarios: rows with ${fact.name}[${detected.column.name}] = ${v} are in no measure; its name is not a scenario this tool recognises.`);
      for (const v of detected.empty) assumptions.push(`Scenarios: ${v} is declared in ${detected.labels} and has no rows in ${fact.name}, so it has no measure.`);
    } else {
      const wide = fact.cols.filter((c) => (c.kind === "integer" || c.kind === "number") && codeOf(c.source));
      need(wide.length < 2, "No scenario column was found, but the columns "
        + `${wide.map((c) => c.source).join(", ")} read like scenarios side by side. Pass `
        + `scenarios: {"form": "wide", "columns": {${wide.map((c) => `"${codeOf(c.source)}": "${c.source}"`).join(", ")}}}`
        + ", or {\"form\": \"none\"} if they are not scenarios.");
      need(false, `No scenario column was found in ${fact.file}. Pass scenarios explicitly: `
        + "{\"form\": \"none\"} for actuals only (add \"py\": \"timeIntelligence\" for a previous year from "
        + "the calendar), {\"form\": \"long\", \"column\": \"<column>\", \"members\": {\"<value>\": \"AC\", "
        + "\"<value>\": \"PL\"}} when one column names the scenario of each row, or {\"form\": \"wide\", "
        + "\"columns\": {\"AC\": \"<column>\", \"PL\": \"<column>\"}} when each scenario has its own column.");
    }
  } else {
    need(["long", "wide", "none"].includes(form), `scenarios.form must be long, wide or none, not '${form}'.`);
    if (form === "long") {
      need(s.column, "scenarios.column is required for the long form: the column whose value names each row's scenario.");
      const column = findColumn(fact, s.column, "scenarios.column");
      need(s.members && typeof s.members === "object" && Object.keys(s.members).length,
        "scenarios.members is required for the long form: a map of each value in the column to "
        + "AC, PL, FC or PY, for example {\"Actual\": \"AC\", \"Budget\": \"PL\"}.");
      out = { form, column, members: { ...s.members } };
    } else if (form === "wide") {
      need(s.columns && typeof s.columns === "object" && Object.keys(s.columns).length,
        "scenarios.columns is required for the wide form: a map of AC, PL, FC or PY to the column "
        + "that holds that scenario, for example {\"AC\": \"Actual\", \"PL\": \"Budget\"}.");
      out = { form, columns: { ...s.columns } };
    } else {
      out = { form };
    }
  }

  if (out.form === "long") {
    const ci = out.column.index;
    // Grouped the way the measure's filter compares them: Power BI compares text without case, and
    // the cells are written trimmed.
    const present = new Map();
    for (const r of fact.rows) {
      const v = String(r[ci] === undefined ? "" : r[ci]).trim();
      const k = memberKey(v);
      if (!present.has(k)) present.set(k, { rows: 0, variants: new Set() });
      present.get(k).rows++;
      present.get(k).variants.add(v);
    }
    const seenCodes = new Set();
    const seenKeys = new Map();
    for (const [v, code] of Object.entries(out.members)) {
      need(CODES.includes(code), `scenarios.members['${v}'] is '${code}'; use AC, PL, FC or PY.`);
      need(!seenCodes.has(code), `scenarios.members maps two values to ${code}. Map one value per code.`);
      seenCodes.add(code);
      need(!seenKeys.has(memberKey(v)), `scenarios.members maps '${seenKeys.get(memberKey(v))}' and '${v}' to different codes, but they differ only in case or spaces, `
        + "and Power BI compares them as one value, so both measures would count the same rows. Map one of them.");
      seenKeys.set(memberKey(v), v);
      need(present.has(memberKey(v)), `scenarios.members names '${v}', which never occurs in ${fact.name}[${out.column.name}]. `
        + `Values found: ${[...present.values()].flatMap((x) => [...x.variants]).slice(0, 20).join(", ")}.`);
      const g = present.get(memberKey(v));
      if (g.variants.size > 1) assumptions.push(`Scenarios: ${[...g.variants].join(", ")} are one value to Power BI, which compares text without case, so the ${code} measure counts all ${g.rows} of their rows.`);
      if (out.column.kind !== "text") need(ps.NUM_RE.test(v), `scenarios.members key '${v}' must be a number: ${fact.name}[${out.column.name}] is numeric.`);
    }
    need(seenCodes.has("AC"), "scenarios.members maps no value to AC. One value must be the actuals.");
    if (s && s.form === "long") {
      const mapped = new Set(Object.keys(out.members).map(memberKey));
      for (const [k, g] of present) if (!mapped.has(k) && k !== "") assumptions.push(`Scenarios: ${g.rows} row(s) with ${fact.name}[${out.column.name}] = ${[...g.variants].join(" or ")} are in no measure; map the value in scenarios.members to include them.`);
    }
  }
  if (out.form === "wide") {
    for (const [code, colRef] of Object.entries(out.columns)) {
      need(CODES.includes(code), `scenarios.columns key '${code}' must be AC, PL, FC or PY.`);
      out.columns[code] = findColumn(fact, colRef, `scenarios.columns.${code}`);
    }
    need(out.columns.AC, "scenarios.columns has no AC: one column must be the actuals.");
  }

  // Previous year.
  const hasPyMember = (out.form === "long" && Object.values(out.members).includes("PY"))
    || (out.form === "wide" && out.columns.PY);
  let py = s ? s.py : undefined;
  if (py === undefined) {
    if (hasPyMember) py = "column";
    else if (dateCol && dateCol.months >= 13) py = "timeIntelligence";
    else py = "none";
    assumptions.push(`Previous year: ${py === "column" ? "taken from the source's own PY scenario"
      : py === "timeIntelligence" ? "computed from the calendar, one year back, day by day"
      : "none (the data spans under 13 months or has no date)"}.`);
  }
  need(["timeIntelligence", "column", "none"].includes(py), `scenarios.py must be timeIntelligence, column or none, not '${py}'.`);
  need(py !== "column" || hasPyMember, "scenarios.py is 'column' but no member or column is mapped to PY.");
  need(py !== "timeIntelligence" || dateCol, "scenarios.py is 'timeIntelligence', which needs a date column; none was found or given.");
  if (py !== "column" && hasPyMember) {
    if (out.form === "long") { for (const k of Object.keys(out.members)) if (out.members[k] === "PY") delete out.members[k]; }
    else delete out.columns.PY;
  }
  out.py = py;
  return out;
}

function detectLong(fact, tables, joins) {
  const sig = ps.scenarioSignal(tables.map((t) => t.rec), joins);
  if (!sig || sig.table !== fact.stem) return null;
  const column = fact.cols.find((c) => c.source === sig.column);
  if (!column) return null;
  // Values that differ only in case are one value to the measure's filter, so they are one member.
  const variants = new Map();
  for (const r of fact.rows) {
    const v = String(r[column.index] === undefined ? "" : r[column.index]).trim();
    if (!v) continue;
    if (!variants.has(memberKey(v))) variants.set(memberKey(v), []);
    if (!variants.get(memberKey(v)).includes(v)) variants.get(memberKey(v)).push(v);
  }
  const values = [...variants.values()].map((vs) => vs[0]);
  let labelOf = (v) => v;
  let labels = null;
  const empty = [];
  const j = joins.find((x) => x.fromTable === fact.stem && x.fromColumn === column.source);
  if (j) {
    const dim = tables.find((t) => t.rec.table === j.toTable);
    const ki = dim ? dim.rec.header.indexOf(j.toColumn) : -1;
    const ni = dim ? dim.rec.columns.findIndex((c) => c.type === "text" && c.name !== j.toColumn) : -1;
    if (ki >= 0 && ni >= 0) {
      const map = new Map(dim.rec.rows.map((r) => [String(r[ki]).trim(), String(r[ni]).trim()]));
      labelOf = (v) => map.get(v) || v;
      labels = `${dim.name}[${dim.rec.header[ni]}]`;
      for (const [k, label] of map) if (!values.includes(k) && codeOf(label)) empty.push(`${label} (${k})`);
    }
  }
  const members = {};
  const unmapped = [];
  const used = new Set();
  for (const v of values.sort()) {
    const code = codeOf(labelOf(v));
    if (code && !used.has(code)) { members[v] = code; used.add(code); } else unmapped.push(labels ? `${v} (${labelOf(v)})` : v);
  }
  if (!used.has("AC")) return null;
  return { column, members, unmapped, labels, empty };
}

function defaultFormat(col) {
  if (!col || col.kind !== "number") return "#,0";
  const p = col.profile || {};
  const big = Math.max(Math.abs(p.min || 0), Math.abs(p.max || 0));
  return big >= 1000 ? "#,0" : "#,0.00";
}

/** The metric list, explicit or defaulted, each resolved to columns per scenario code. */
function resolveMetrics(input, fact, sc, assumptions) {
  const list = [];
  const metricCols = new Set();
  const scenarioCol = sc.form === "long" ? sc.column : null;
  if (input === undefined) {
    if (sc.form === "wide") {
      list.push({ name: "Value", columns: sc.columns, agg: "sum", format: defaultFormat(sc.columns.AC) });
      assumptions.push(`Metric: one, named Value, from ${Object.entries(sc.columns).map(([k, c]) => `${k} = ${c.source}`).join(", ")}. Pass metrics to name it.`);
    } else {
      const numeric = fact.cols.filter((c) => (c.kind === "integer" || c.kind === "number")
        && c !== scenarioCol && !keyish(c.source) && !DATE_PART.test(c.source.trim()));
      const picked = numeric.filter((c) => AMOUNT_HINT.test(c.source) && !notAdditive(c.source));
      const chosen = picked.length ? picked : numeric.filter((c) => !notAdditive(c.source));
      need(chosen.length, `No additive amount column was found on ${fact.name}. Pass metrics: [{"name": "<name>", "column": "<column>"}].`);
      for (const c of chosen) list.push({ name: c.name, column: c, agg: "sum", format: defaultFormat(c) });
      assumptions.push(`Metrics: ${chosen.map((c) => c.source).join(", ")}, each summed. Pass metrics to choose others.`);
      const left = numeric.filter((c) => !chosen.includes(c));
      if (left.length) assumptions.push(`Not made a metric: ${left.map((c) => c.source).join(", ")} (not read as an additive amount). Pass it in metrics to add it.`);
    }
  } else {
    need(Array.isArray(input) && input.length, "metrics must be a non-empty array.");
    const names = new Set();
    for (const [i, m] of input.entries()) {
      need(m && typeof m === "object", `metrics[${i}] must be an object.`);
      knownKeys(m, METRIC_KEYS, `metrics[${i}]`);
      if (m.agg !== undefined) need(["sum", "average"].includes(m.agg), `metrics[${i}].agg must be sum or average.`);
      if (m.format !== undefined) need(typeof m.format === "string" && m.format.trim() && !/[\r\n]/.test(m.format), `metrics[${i}].format must be a one-line format string such as #,0 or 0.0%.`);
      if (m.numerator !== undefined || m.denominator !== undefined) {
        need(m.name && m.numerator && m.denominator, `metrics[${i}] is a ratio and needs name, numerator and denominator (metric names).`);
        list.push({ name: cleanName(m.name, `Metric ${i + 1}`), ratio: true, numerator: m.numerator, denominator: m.denominator, format: m.format || "0.0%" });
        continue;
      }
      let columns = null, column = null;
      if (m.columns !== undefined) {
        need(sc.form === "wide", `metrics[${i}].columns is for the wide form; use column with the ${sc.form} form.`);
        columns = {};
        for (const [code, ref] of Object.entries(m.columns)) {
          need(CODES.includes(code), `metrics[${i}].columns key '${code}' must be AC, PL, FC or PY.`);
          if (code === "PY" && sc.py !== "column") continue;
          columns[code] = findColumn(fact, ref, `metrics[${i}].columns.${code}`);
        }
        need(columns.AC, `metrics[${i}].columns has no AC.`);
      } else if (sc.form === "wide") {
        need(m.column === undefined, `metrics[${i}].column is not used with the wide form; give columns: {AC, PL, ...}, or leave it out to use scenarios.columns.`);
        columns = sc.columns;
      } else {
        need(m.column, `metrics[${i}].column is required: the amount column to aggregate.`);
        column = findColumn(fact, m.column, `metrics[${i}].column`);
      }
      const name = cleanName(m.name || (column ? column.name : "Value"), `Metric ${i + 1}`);
      need(!names.has(name.toLowerCase()), `two metrics are both named '${name}'.`);
      names.add(name.toLowerCase());
      const anyCol = column || columns.AC;
      list.push({ name, column, columns, agg: m.agg || "sum", format: m.format || defaultFormat(anyCol) });
    }
  }
  for (const m of list) {
    const cols = m.column ? [m.column] : m.columns ? Object.values(m.columns) : [];
    for (const c of cols) {
      need(c.kind === "integer" || c.kind === "number", `${fact.name}[${c.source}] is ${c.kind}, so it cannot be ${m.agg === "average" ? "averaged" : "summed"}.`);
      need(c !== scenarioCol, `${fact.name}[${c.source}] is the scenario column and cannot be a metric.`);
      metricCols.add(c);
    }
  }
  for (const c of metricCols) c.hidden = true;
  return list;
}

function buildMeasures(fact, metrics, sc, dateCol, assumptions) {
  const T = fact.name;
  const measures = [];
  const byMetric = new Map();
  const memberOf = {};
  if (sc.form === "long") for (const [v, code] of Object.entries(sc.members)) memberOf[code] = v;
  const rowsOf = (v) => fact.rows.filter((r) => memberKey(r[sc.column.index]) === memberKey(v)).length;
  const filterFor = (code) => {
    const v = memberOf[code];
    const lit = sc.column.kind === "text" ? daxString(v) : plainNumber(v);
    return `${daxCol(T, sc.column.name)} = ${lit}`;
  };
  for (const m of metrics) {
    if (m.ratio) continue;
    const fn = m.agg === "average" ? "AVERAGE" : "SUM";
    const codes = {};
    if (sc.form === "long") {
      for (const code of CODES) {
        if (!(code in memberOf)) continue;
        if (!rowsOf(memberOf[code])) {
          assumptions.push(`No ${code} measure for ${m.name}: ${sc.column.name} = ${memberOf[code]} has no rows.`);
          continue;
        }
        codes[code] = `CALCULATE ( ${fn} ( ${daxCol(T, m.column.name)} ), ${filterFor(code)} )`;
      }
    } else if (sc.form === "wide") {
      for (const code of CODES) if (m.columns[code]) codes[code] = `${fn} ( ${daxCol(T, m.columns[code].name)} )`;
    } else {
      codes.AC = `${fn} ( ${daxCol(T, m.column.name)} )`;
    }
    if (sc.py === "timeIntelligence") {
      codes.PY = [
        `VAR SelectedDates = VALUES ( ${daxCol(CALENDAR, "Date")} )`,
        "RETURN",
        `\tCALCULATE ( ${daxBracket(`${m.name} AC`)}, REMOVEFILTERS ( ${daxTable(CALENDAR)} ), TREATAS ( SelectedDates, ${daxCol(CALENDAR, "Next year date")} ) )`,
      ].join("\n");
    }
    byMetric.set(m.name.toLowerCase(), Object.keys(codes));
    for (const code of CODES) if (codes[code]) measures.push({ name: `${m.name} ${code}`, code, metric: m.name, dax: codes[code], format: m.format });
  }
  for (const m of metrics) {
    if (!m.ratio) continue;
    const num = byMetric.get(cleanName(m.numerator, "").toLowerCase());
    const den = byMetric.get(cleanName(m.denominator, "").toLowerCase());
    need(num, `metric ${m.name}: numerator '${m.numerator}' is not a metric with measures. Metrics: ${[...byMetric.keys()].join(", ")}.`);
    need(den, `metric ${m.name}: denominator '${m.denominator}' is not a metric with measures.`);
    const n = cleanName(m.numerator, ""), d = cleanName(m.denominator, "");
    const realName = (k) => metrics.find((x) => x.name.toLowerCase() === k.toLowerCase()).name;
    for (const code of CODES) {
      if (!num.includes(code) || !den.includes(code)) continue;
      measures.push({ name: `${m.name} ${code}`, code, metric: m.name, format: m.format,
        dax: `DIVIDE ( ${daxBracket(`${realName(n)} ${code}`)}, ${daxBracket(`${realName(d)} ${code}`)} )` });
    }
  }
  // Measures and columns share one namespace per table: a column that collides is renamed and hidden.
  const mnames = new Set();
  for (const m of measures) {
    need(!mnames.has(m.name.toLowerCase()), `two measures would both be named '${m.name}'. Rename a metric.`);
    mnames.add(m.name.toLowerCase());
  }
  for (const c of fact.cols) {
    if (!mnames.has(c.name.toLowerCase())) continue;
    const old = c.name;
    fact.taken.delete(old.toLowerCase());
    for (const x of mnames) fact.taken.add(x);
    c.name = uniqueName(`${old} Amt`, fact.taken);
    c.hidden = true;
    assumptions.push(`${fact.name}[${old}] is renamed ${c.name} and hidden: a measure has its name.`);
    // Measures were written against the old name; rewrite them.
    for (const m of measures) m.dax = m.dax.split(daxCol(fact.name, old)).join(daxCol(fact.name, c.name));
  }
  return measures;
}

// --- relationships ------------------------------------------------------------------------

function buildRelationships(models, joins, fact, dateCol, assumptions) {
  const byStem = new Map(models.map((m) => [m.stem, m]));
  const rels = [];
  // A many-to-one relationship lets the one side filter the many side. `filtersOf(t)` is every table
  // that already filters t, t included. A new relationship from F to D is ambiguous when some table
  // already filters both, because it would then reach F along two paths; it is written inactive.
  const filtersOf = (t, seen = new Set()) => {
    if (seen.has(t)) return seen;
    seen.add(t);
    for (const r of rels) if (r.active && r.fromTable === t) filtersOf(r.toTable, seen);
    return seen;
  };
  const relNames = new Set();
  const push = (fromT, fromC, toT, toC, note) => {
    const a = filtersOf(fromT);
    const ambiguous = [...filtersOf(toT)].some((x) => a.has(x));
    const name = uniqueName(`${fromT}_${toT}`.replace(/[^A-Za-z0-9_]/g, "_"), relNames);
    rels.push({ name, fromTable: fromT, fromColumn: fromC, toTable: toT, toColumn: toC, active: !ambiguous });
    if (ambiguous) assumptions.push(`Relationship ${fromT}[${fromC}] to ${toT}[${toC}] is written inactive: an active one would give a second filter path between the same tables.`);
    if (note) assumptions.push(note);
  };

  for (const j of joins) {
    const f = byStem.get(j.fromTable), d = byStem.get(j.toTable);
    if (!f || !d) continue;
    const fc = f.cols.find((c) => c.source === j.fromColumn);
    const dc = d.cols.find((c) => c.source === j.toColumn);
    if (!fc || !dc) continue;
    if (fc.kind !== dc.kind) {
      assumptions.push(`No relationship from ${f.name}[${fc.name}] to ${d.name}[${dc.name}]: one is ${fc.kind} and the other ${dc.kind}.`);
      continue;
    }
    // The one side must hold unique values as the engine compares them: text case-insensitively,
    // and a blank written as 0 or "" counts as a value.
    const seen = new Map();
    for (const r of d.rows) {
      const raw = String(r[dc.index] === undefined ? "" : r[dc.index]).trim();
      let k = isBlank(raw) ? (dc.kind === "text" ? "" : "0") : raw;
      if (dc.kind === "text") k = k.toLowerCase(); else k = plainNumber(k);
      seen.set(k, (seen.get(k) || 0) + 1);
    }
    const dup = [...seen.entries()].find(([, n]) => n > 1);
    need(!dup, `${d.name}[${dc.name}] would be the one side of a relationship from ${f.name}[${fc.name}], `
      + `but it holds '${dup && dup[0]}' ${dup && dup[1]} times${dc.kind === "text" ? " (compared without case, as Power BI does)" : ""}`
      + `${dc.blanks ? `, counting blanks, which are written as ${dc.kind === "text" ? "empty text" : "0"}` : ""}. `
      + "A one side with duplicates loads and then fails. De-duplicate the source, or skip the table with "
      + `tables: [{source: "${d.stem}", role: "skip"}].`);
    push(f.name, fc.name, d.name, dc.name, j.orphanRows
      ? `${j.orphanRows} row(s) of ${f.name} carry a ${fc.name} that ${d.name} does not have (for example ${j.orphanExamples.join(", ")}); they show as a (Blank) member.`
      : null);
  }
  if (dateCol) push(fact.name, dateCol.col.name, CALENDAR, "Date", null);
  return rels;
}

function relationshipsText(rels) {
  const end = (t, c) => `${tmdlName(t)}.${tmdlName(c)}`;
  return `${rels.map((r) => [`relationship ${r.name}`,
    ...(r.active ? [] : ["\tisActive: false"]),
    `\tfromColumn: ${end(r.fromTable, r.fromColumn)}`,
    `\ttoColumn: ${end(r.toTable, r.toColumn)}`].join("\n")).join("\n\n")}\n`;
}

module.exports = {
  modelTable, layout, TMDL_TYPE, tableText, calendarText, findColumn, resolveScenarios,
  resolveMetrics, buildMeasures, buildRelationships, relationshipsText,
};
