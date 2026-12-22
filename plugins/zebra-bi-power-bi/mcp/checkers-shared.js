// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * What the checker functions share: the Zebra visual prefixes, the readers of a visual's objects,
 * and the helpers for DAX, M and the project-file shape. The functions themselves are in
 * checkers-project.js, checkers-visuals.js and checkers-tmdl.js; checkers.js puts them together.
 */

// Version-robust prefixes rather than full GUIDs, since the GUID carries a version suffix.
const T = require("./tmdl-tree.js");

// Tables+ shares the Tables prefix, so it is covered by ZEBRA.tables. Charts+ does NOT
// share the Charts prefix: certified Charts is `waterfall…` for historical reasons, while
// Charts+ is `ZebraBIChartsPlus…`. Without its own prefix every rule below treats a Charts+
// page as "not a Zebra visual" and skips it, so the report passes without being checked.
const ZEBRA = {
  tables: "ZebraBITables",
  charts: "waterfall",
  chartsPlus: "ZebraBICharts",
  cards: "zebraBiCards",
};
// Certified Charts is `waterfall` followed by its 32-digit hex GUID (an organizational-store copy adds
// `_OrgStore`). Power BI's own waterfall is `waterfallChart`, so a bare "waterfall" prefix would count the
// native visual as a Zebra one and, among other things, report it unregistered.
const CHARTS_GUID = /^waterfall[0-9A-F]{32}/i;
const hasPrefix = (t, p) => typeof t === "string" && (p === ZEBRA.charts ? CHARTS_GUID.test(t) : t.startsWith(p));
const isZebra = (t) => Object.values(ZEBRA).some((p) => hasPrefix(t, p));
const isTable = (t) => typeof t === "string" && t.startsWith(ZEBRA.tables);
const isCards = (t) => typeof t === "string" && t.startsWith(ZEBRA.cards);
// Charts (certified, `waterfall…`) and Charts+ (`ZebraBICharts…`) are the two Zebra visuals that draw a
// category axis and take `chartSettings`.
const isCharts = (t) => hasPrefix(t, ZEBRA.charts) || hasPrefix(t, ZEBRA.chartsPlus);
// Tables+ and Charts+ are the two visuals whose GUID carries "Plus" after the product name. View-mode
// comments exist only on them; the certified twins declare the same property and ignore it.
const isPlus = (t) => typeof t === "string" && /^ZebraBI(?:Tables|Charts)Plus/.test(t);

/** `visual.objects.<name>` is a list of one. Reach into the first entry's properties. */
const obj = (v, name) => {
  const o = v?.visual?.objects?.[name];
  return Array.isArray(o) ? o[0]?.properties ?? null : null;
};
/** Unwrap a PBIR literal: {expr:{Literal:{Value:"'x'"}}} -> "x" */
const lit = (p) => {
  const raw = p?.expr?.Literal?.Value;
  if (typeof raw !== "string") return null;
  const unquoted = raw.replace(/^'/, "").replace(/'$/, "");
  // The D/L/M suffix is PBIR's NUMERIC literal type marker, so strip it only from a numeric
  // payload. Applied to every string it truncated real values: 'TrendM' -> "Trend",
  // '#1A1A2D' -> "#1A1A2", 'EMEA-L' -> "EMEA-". writers.js:801 already scoped it this way, and
  // checkers.js worked around the corruption locally rather than fixing it here.
  return /^-?\d+(?:\.\d+)?[DLM]$/.test(unquoted) ? unquoted.slice(0, -1) : unquoted;
};
/** A blob property holds JSON inside a string. Parse defensively; a bad blob is its own rule. */
const blob = (p) => {
  const s = lit(p);
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
};
// An array, always: a malformed file can hold anything where a list belongs, and a checker reports, never throws.
const projections = (v, role) => {
  const list = v?.visual?.query?.queryState?.[role]?.projections;
  return Array.isArray(list) ? list : [];
};

/**
 * Which lines sit inside a ``` fenced body.
 *
 * NOT `classifyLines().inExpr`, and the difference is the whole reason this exists. `inExpr` marks
 * every deeper line after ANY assignment as expression body -- deliberately, because that is what
 * makes the `//` rule safe against 207 false positives in vendor DAX. But `measure X = 1` is an
 * assignment too, so `formatString:` and `description:` beneath it are `inExpr` as well, and a
 * property-position rule guarded by it can never fire where it matters most.
 *
 * A fence is the only place a TMDL file holds arbitrary text, so it is the only guard these rules
 * need. Measured: with NO guard at all, `description:` and the unquoted-name rule find 0 hits
 * across 1,325 real .tmdl files, so this is belt-and-braces rather than the thing holding them up.
 */
function fencedLines(text) {
  const lines = text.split(/\r?\n/);
  const inFence = new Array(lines.length).fill(false);
  let open = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (open) {
      inFence[i] = true;
      if (trimmed === "```") open = false;
      continue;
    }
    if (/```$/.test(trimmed)) { open = true; inFence[i] = false; }
  }
  return inFence;
}

/**
 * Blank out everything in a TMDL file that is NOT executable DAX, line by line, returning an array
 * the same length as the input so line numbers still line up.
 *
 * Blanked: `///` descriptions (prose, and prose can quote DAX), `//` and `--` line comments,
 * `/* ... *\/` block comments (across lines), and the CONTENTS of string literals. What remains is code.
 *
 * ☠️ This is the guard the `//` rule learned the hard way -- matching DAX-shaped text anywhere in a
 * .tmdl file produced 207 false positives across 7 of the 20 shipped templates, because vendor
 * measures are full of commented-out DAX. Any new DAX rule must go through here.
 */
function daxOnly(text) {
  let inBlock = false;                                // inside /* ... */, which can span lines
  return text.split(/\r?\n/).map((line) => {
    if (!inBlock && /^\s*\/\/\//.test(line)) return "";   // description: prose
    let out = "";
    let inString = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inBlock) {
        if (ch === "*" && line[i + 1] === "/") { inBlock = false; i++; out += "  "; } else out += " ";
        continue;
      }
      if (ch === '"') { inString = !inString; out += '"'; continue; }
      if (inString) { out += " "; continue; }          // keep length, drop content
      if (ch === "/" && line[i + 1] === "*") { inBlock = true; i++; out += "  "; continue; }
      if ((ch === "/" && line[i + 1] === "/") || (ch === "-" && line[i + 1] === "-")) break;
      out += ch;
    }
    return out;
  });
}

// --- helpers for the project-file shape rules (added 17 Nov 2026) --------------------------------

/**
 * The report.json schema majors whose shapes the rules below were written against. A rule that
 * branches on the major stays silent on any other, because a later major may change the shape.
 */
const KNOWN_REPORT_SCHEMA_MAJORS = new Set([1, 2, 3]);

/** Major version of the report.json schema the file declares, or null when none is readable. */
function reportSchemaMajor(f) {
  const url = f && !f.parseError && f.parsed && typeof f.parsed === "object" ? f.parsed.$schema : null;
  const m = typeof url === "string"
    && /\/item\/report\/definition\/report\/(\d+)\.\d+\.\d+\/schema\.json$/.exec(url);
  return m ? Number(m[1]) : null;
}

/** [key, object] for each of themeCollection.baseTheme and .customTheme that is an object. */
function themesOf(f) {
  const tc = f && !f.parseError && f.parsed && typeof f.parsed === "object" ? f.parsed.themeCollection : null;
  if (!tc || typeof tc !== "object") return [];
  return ["baseTheme", "customTheme"].filter((k) => tc[k] && typeof tc[k] === "object" && !Array.isArray(tc[k]))
    .map((k) => [k, tc[k]]);
}

/**
 * The `source =` property of every partition in one model source, as { i, indent, expr } with `i`
 * the 0-based line, `indent` in columns and `expr` the text after `=` on that line of `lines`
 * (the raw lines, or `daxOnly` lines for a rule that reads the expression).
 *
 * Found through the tree, not by a line regex: `source = ...` is also an ordinary step name inside
 * an M `let` body, in a partition or an `expression`, and those lines are expression text, not the
 * partition's property. `classifyLines().inExpr` cannot separate them either, because
 * `partition X = m` is itself an assignment, so the real `source =` line is `inExpr` too.
 */
function partitionSources(src, lines) {
  const out = [];
  if (!src.tree) return out;
  for (const n of src.tree.nodes) {
    if (n.type !== "partition") continue;
    for (const pr of n.props) {
      if (pr.delim !== "=" || pr.name.toLowerCase() !== "source") continue;
      const i = pr.line - 1;
      const m = /^[\t ]*source\s*=\s*(.*)$/i.exec(lines[i] || "");
      if (m) out.push({ i, indent: T.indentOf(lines[i]), expr: m[1] });
    }
  }
  return out;
}

/**
 * The 0-based line indexes of a model source that hold M, not DAX: the `source` body of a partition
 * written `= m`, and the body of a shared `expression`. A name such as `KPI` is an ordinary step or
 * record in M (`KPI[Name]` is a field access there), so a DAX-name rule must not read those lines.
 */
function mLineSet(src) {
  const skip = new Set();
  if (!src.tree) return skip;
  const mark = (owner) => {
    const from = owner.line - 1;
    const to = Math.max(owner.bodyEnd ?? 0, from + (owner.body ? owner.body.length : 0) + (owner.fenced ? 1 : 0));
    for (let k = from; k <= to; k++) skip.add(k);
  };
  for (const n of src.tree.nodes) {
    if (n.type === "expression") mark(n);
    if (n.type !== "partition" || String(n.def || "").trim().toLowerCase() !== "m") continue;
    for (const pr of n.props) if (pr.name.toLowerCase() === "source") mark(pr);
  }
  return skip;
}

/** The first `SourceRef.Entity` anywhere under a query expression, or null. */
function entityOf(x) {
  if (!x || typeof x !== "object") return null;
  if (x.SourceRef && typeof x.SourceRef.Entity === "string") return x.SourceRef.Entity;
  for (const k of Object.keys(x)) { const r = entityOf(x[k]); if (r) return r; }
  return null;
}

/**
 * Whether a query field is a point on a time axis, judged from the model: a column typed `dateTime`,
 * any column of a table marked `dataCategory: Time` (a date table's Year, Quarter, Month, Day), or a
 * level of Power BI's own `Date Hierarchy`. A column the model does not declare is not judged.
 */
function fieldIsTime(model, field) {
  const tables = model.tables || [];
  const tableOf = (name) => tables.find((t) => t.name.trim().toLowerCase() === String(name || "").trim().toLowerCase());
  const marked = (t) => t && (t.dataCategory || "").trim() === "Time";
  if (field && field.Column) {
    const t = tableOf(entityOf(field.Column.Expression));
    if (!t) return false;
    if (marked(t)) return true;
    const c = t.columns.find((x) => x.name.trim().toLowerCase() === String(field.Column.Property || "").trim().toLowerCase());
    return Boolean(c) && /^datetime$/i.test((c.dataType || "").trim());
  }
  if (field && field.HierarchyLevel) {
    const hl = field.HierarchyLevel;
    if (hl.Expression?.Hierarchy?.Hierarchy === "Date Hierarchy" && /^(Year|Quarter|Month|Day)$/.test(hl.Level || "")) return true;
    return marked(tableOf(entityOf(hl.Expression)));
  }
  return false;
}

/** A short rendering of a found value for a finding's detail: absent, number 0, string "5.59". */
function describeValue(v) {
  if (v === undefined) return "no value";
  if (v === null) return "null";
  if (typeof v === "object") return Array.isArray(v) ? "an array" : "an object";
  return `${typeof v} ${JSON.stringify(v)}`;
}

/** A column or partition expression as `daxOnly` text, joined by newlines: its inline start, then its body. */
function nodeDax(n) {
  const parts = [];
  if (n.def) parts.push(n.def);
  if (n.inline) parts.push(n.inline);
  if (n.value && !n.multiline && n.delim === "=") parts.push(n.value);
  for (const l of n.body || []) parts.push(l);
  return daxOnly(parts.join("\n")).join("\n");
}

/**
 * `daxOnly` of `raw` with every line padded back to its original length, so an offset in the result is
 * the same offset in `raw` and a string literal blanked here can be read from `raw`.
 */
function daxOnlyAligned(raw) {
  const rawLines = raw.split(/\r?\n/);
  return daxOnly(raw).map((l, i) => l.padEnd(rawLines[i].length)).join("\n");
}

/**
 * In `daxOnly` text, the index of the `)` that closes the `(` at `open`, or -1. A `[column]`, a
 * `'Table name'` and a "string" are skipped whole, so a parenthesis inside a name is not a call.
 */
function closeParen(s, open) {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "[" || c === "'" || c === '"') { i = endOfName(s, i); continue; }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return -1;
}

/** The index of the character that closes the `[column]`, `'Table'` or "string" opened at `i` (`]]` and `''` escape). */
function endOfName(s, i) {
  const close = s[i] === "[" ? "]" : s[i];
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] !== close) continue;
    if (s[j + 1] === close && close !== '"') { j++; continue; }
    return j;
  }
  return s.length;
}

/** The top-level arguments of the call whose `(` is at `open` and `)` at `close`, as [start, end) pairs. */
function splitArgs(s, open, close) {
  const out = [];
  let from = open + 1, depth = 0;
  for (let i = open + 1; i < close; i++) {
    const c = s[i];
    if (c === "[" || c === "'" || c === '"') { i = endOfName(s, i); continue; }
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && depth === 0) { out.push([from, i]); from = i + 1; }
  }
  out.push([from, close]);
  return out;
}

/** Functions that iterate the table (or a column's table) in their first argument, giving the later arguments its row context. */
const ITERATORS = new Set(["filter", "sumx", "averagex", "minx", "maxx", "countx", "countax", "productx",
  "concatenatex", "rankx", "medianx", "geomeanx", "stdevx.p", "stdevx.s", "varx.p", "varx.s",
  "percentilex.inc", "percentilex.exc", "addcolumns", "selectcolumns", "generate", "generateall",
  "firstnonblank", "lastnonblank", "firstnonblankvalue", "lastnonblankvalue"]);

/**
 * In `daxOnly` text, the [start, end) spans where a bare `[c]` is read in the row context of a table
 * other than `table`: the arguments after the first of an iterator (FILTER, SUMX, MAXX ...) whose first
 * argument names another table first, as in `FILTER ( Map, [Line] = "Sales" )`. A first argument that
 * names no table (a variable, a bare column) counts as another table too, so such a reference is not judged.
 */
function otherRowContexts(s, table) {
  const out = [];
  const call = /([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g;
  let m;
  while ((m = call.exec(s))) {
    if (!ITERATORS.has(m[1].toLowerCase())) continue;
    const open = m.index + m[0].length - 1;
    const close = closeParen(s, open);
    if (close < 0) continue;
    const args = splitArgs(s, open, close);
    if (args.length < 2) continue;
    const first = s.slice(args[0][0], args[0][1]);
    // The first name in it: 'Table', a bare [column] (this table), or a word that is not a function.
    const n = /'((?:[^']|'')+)'|\[(?:[^\]]|\]\])*\]|([A-Za-z_][A-Za-z0-9_.]*)(?![A-Za-z0-9_.]|\s*\()/.exec(first);
    if (n && n[1] === undefined && n[2] === undefined) continue;
    const named = !n ? null : n[1] !== undefined ? n[1].replace(/''/g, "'") : n[2];
    if (named === null || named.toLowerCase() !== String(table).toLowerCase()) out.push([args[1][0], close]);
  }
  return out;
}

/** [start, end) of `s` between `a` and `b` with surrounding whitespace removed. */
function trimSpan(s, a, b) {
  while (a < b && /\s/.test(s[a])) a++;
  while (b > a && /\s/.test(s[b - 1])) b--;
  return [a, b];
}

/**
 * The columns a calculated table's source defines as `"Name", FORMAT ( [Date], "<fmt>" )`, with the
 * date table made by `CALENDAR` or `CALENDARAUTO` under `ADDCOLUMNS` (nested `ADDCOLUMNS` allowed), as
 * { name, fmt }. Anything else returns nothing: the source must be that one expression and nothing
 * around it, the format call must have two arguments, and its first must be the bare `[Date]` column.
 * `b` is the aligned `daxOnly` text, `raw` the same text with its strings, read for names and formats.
 */
function formatColumns(b, raw, s, e) {
  [s, e] = trimSpan(b, s, e);
  const head = /^ADDCOLUMNS\s*\(/i.exec(b.slice(s, e));
  if (!head) return null;
  const open = s + head[0].length - 1;
  const close = closeParen(b, open);
  if (close !== e - 1) return null;
  const args = splitArgs(b, open, close);
  if (args.length < 3 || (args.length - 1) % 2 !== 0) return null;
  const [bs, be] = trimSpan(b, args[0][0], args[0][1]);
  const base = b.slice(bs, be);
  let found;
  const cal = /^CALENDAR(?:AUTO)?\s*\(/i.exec(base);
  if (cal) {
    const o = bs + cal[0].length - 1;
    if (closeParen(b, o) !== be - 1) return null;
    found = [];
  } else {
    found = formatColumns(b, raw, bs, be);
    if (!found) return null;
  }
  const literal = (a, z) => { [a, z] = trimSpan(b, a, z); return /^"\s*"$/.test(b.slice(a, z)) ? raw.slice(a + 1, z - 1) : null; };
  for (let i = 1; i < args.length; i += 2) {
    const name = literal(args[i][0], args[i][1]);
    const [xs, xe] = trimSpan(b, args[i + 1][0], args[i + 1][1]);
    const f = /^FORMAT\s*\(/i.exec(b.slice(xs, xe));
    if (name === null || !f) continue;
    const fo = xs + f[0].length - 1;
    if (closeParen(b, fo) !== xe - 1) continue;
    const fa = splitArgs(b, fo, xe - 1);
    if (fa.length !== 2) continue;
    const [as, ae] = trimSpan(b, fa[0][0], fa[0][1]);
    if (!/^\[Date\]$/i.test(b.slice(as, ae))) continue;
    const fmt = literal(fa[1][0], fa[1][1]);
    if (fmt !== null) found.push({ name: name.replace(/""/g, '"'), fmt: fmt.toLowerCase() });
  }
  return found;
}

module.exports = {
  ZEBRA, CHARTS_GUID, hasPrefix, isZebra, isTable, isCards, isCharts, isPlus, obj, lit, blob,
  projections, fencedLines, daxOnly, KNOWN_REPORT_SCHEMA_MAJORS, reportSchemaMajor, themesOf,
  partitionSources, mLineSet, entityOf, fieldIsTime, describeValue, nodeDax, daxOnlyAligned,
  closeParen, endOfName, splitArgs, ITERATORS, otherRowContexts, trimSpan, formatColumns,
};
