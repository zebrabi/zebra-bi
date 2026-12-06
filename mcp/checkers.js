// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * One function per rule `check`. Each returns an array of {location} — the rule supplies the
 * wording, so a checker never writes customer-facing prose and the two cannot drift.
 *
 * Every checker here is decidable from the project files alone. Nothing reads data, nothing
 * renders, nothing needs Power BI Desktop. The nine rules that need DAX inference or a fuzzy
 * threshold are deliberately absent: a heuristic presented beside a fact reads as a fact.
 *
 * The bar these have to clear is not "does it fire on a broken report". It is "does it stay
 * silent on Zebra's own shipped templates". Microsoft's PBIR validator returns two errors on an
 * untouched vendor template, and that is the failure this file exists to avoid repeating.
 */

// Version-robust prefixes rather than full GUIDs, since the GUID carries a version suffix.
const tmdl = require("./tmdl.js");
const T = require("./tmdl-tree.js");
const enc = require("./encoders.js");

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

/**
 * The model's tables, columns, measures and hierarchy levels, keyed case-insensitively, for the two
 * field-reference rules. Null when there is nothing to resolve against: no local TMDL model, or a report
 * that does not read one by path (a live connection). Report-level measures from
 * `definition/reportExtensions.json` are added to their table.
 */
function fieldIndex(p) {
  if (!p.model || !p.model.present || !p.model.tables.length) return null;
  if (!p.pbirFiles.length || !p.pbirFiles.every((f) => f.byPath && f.byPathResolves)) return null;
  const key = (s) => String(s).trim().toLowerCase();
  const index = new Map();
  const entry = (name) => {
    if (!index.has(key(name))) index.set(key(name), { names: new Set(), hierarchies: new Map() });
    return index.get(key(name));
  };
  for (const t of p.model.tables) {
    const e = entry(t.name);
    for (const c of t.columns) e.names.add(key(c.name));
    for (const m of t.measures) e.names.add(key(m.name));
  }
  for (const src of p.model.sources) {
    if (!src.tree) continue;
    for (const n of src.tree.nodes) {
      if (n.type !== "hierarchy" || !n.parent || n.parent.type !== "table") continue;
      entry(n.parent.name).hierarchies.set(key(n.name),
        new Set(n.children.filter((c) => c.type === "level").map((c) => key(c.name))));
    }
  }
  const ext = p.files.get("definition/reportExtensions.json");
  for (const ent of (ext && !ext.parseError && Array.isArray(ext.parsed?.entities)) ? ext.parsed.entities : []) {
    if (!ent || typeof ent.name !== "string") continue;
    for (const m of Array.isArray(ent.measures) ? ent.measures : []) if (m && typeof m.name === "string") entry(ent.name).names.add(key(m.name));
  }
  return index;
}

/**
 * The table a `SourceRef` names, read through the query's `From` aliases, or null when it cannot be
 * told. `{Source: "c"}` is an alias: it resolves only through a table binding (`Type` 0 or absent) in
 * scope, and an alias bound to anything else (a TopN subquery) or not bound at all is not judged.
 * `{Entity: "X"}` is the table name, except that a filter's own `field` may name the alias its `From`
 * declares, so an Entity the model lacks that matches an alias in scope is read as that alias.
 */
function tableOfRef(index, ref, aliases) {
  if (!ref || typeof ref !== "object") return null;
  if (ref.Source !== undefined) return typeof ref.Source === "string" && aliases.has(ref.Source) ? aliases.get(ref.Source) : null;
  if (typeof ref.Entity !== "string") return null;
  const key = ref.Entity.trim().toLowerCase();
  if (!index.has(key) && aliases.has(ref.Entity)) return aliases.get(ref.Entity);
  return ref.Entity;
}

/**
 * Why a query field does not resolve in the model, or null when it does or cannot be judged. Judges a
 * plain column, a measure, an aggregated column and a hierarchy level on a table; anything else (the
 * auto date/time variation, a visual calculation, a bare table reference) is not judged.
 */
function missingField(index, field, aliases) {
  if (!field || typeof field !== "object") return null;
  const key = (s) => String(s).trim().toLowerCase();
  const plain = field.Measure || field.Column || field.Aggregation?.Expression?.Column;
  if (plain) {
    const entity = tableOfRef(index, plain.Expression?.SourceRef, aliases);
    if (typeof entity !== "string" || typeof plain.Property !== "string") return null;
    const t = index.get(key(entity));
    if (!t) return `${entity}[${plain.Property}]: no table '${entity}' in the model`;
    return t.names.has(key(plain.Property)) ? null : `${entity}[${plain.Property}]: '${entity}' has no column or measure '${plain.Property}'`;
  }
  const hl = field.HierarchyLevel;
  const h = hl?.Expression?.Hierarchy;
  const entity = tableOfRef(index, h?.Expression?.SourceRef, aliases);
  if (typeof entity !== "string" || typeof h.Hierarchy !== "string" || typeof hl.Level !== "string") return null;
  const t = index.get(key(entity));
  if (!t) return `${entity}.${h.Hierarchy}.${hl.Level}: no table '${entity}' in the model`;
  const levels = t.hierarchies.get(key(h.Hierarchy));
  if (!levels) return `${entity}.${h.Hierarchy}.${hl.Level}: '${entity}' has no hierarchy '${h.Hierarchy}'`;
  return levels.has(key(hl.Level)) ? null : `${entity}.${h.Hierarchy}.${hl.Level}: hierarchy '${h.Hierarchy}' has no level '${hl.Level}'`;
}

/** `From` table bindings added to a copy of the enclosing scope: alias name -> table name. */
function withAliases(scope, from) {
  if (!Array.isArray(from)) return scope;
  const next = new Map(scope);
  for (const s of from) {
    if (!s || typeof s.Name !== "string") continue;
    if (typeof s.Entity === "string" && (s.Type === undefined || s.Type === 0)) next.set(s.Name, s.Entity);
    else next.delete(s.Name);
  }
  return next;
}

/**
 * Every field reference under a filter's query, each judged with the `From` aliases in scope where it
 * sits. A nested query (a TopN subquery) opens its own scope.
 */
function filterQueryMisses(index, node, scope, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const x of node) filterQueryMisses(index, x, scope, out); return; }
  const here = withAliases(scope, node.From);
  for (const k of ["Column", "Measure", "HierarchyLevel"]) {
    if (node[k] && typeof node[k] === "object") {
      const miss = missingField(index, { [k]: node[k] }, here);
      if (miss) out.add(miss);
    }
  }
  for (const [k, v] of Object.entries(node)) if (k !== "HierarchyLevel") filterQueryMisses(index, v, here, out);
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


/**
 * In `daxOnly` text, each `VAR name = <expression>` as lowercase name -> [start, end) of the expression,
 * which ends at the next `VAR` or `RETURN` at its own depth or at the `)` that closes its scope. A name
 * declared more than once (in different scopes) maps to null, so it is never followed.
 */
function varSpans(b) {
  const out = new Map();
  const decl = /\bVAR\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/gi;
  let m;
  while ((m = decl.exec(b))) {
    const s = m.index + m[0].length;
    let depth = 0, e = b.length;
    for (let i = s; i < b.length; i++) {
      const c = b[i];
      if (c === "[" || c === "'" || c === '"') { i = endOfName(b, i); continue; }
      if (c === "(") depth++;
      else if (c === ")") { if (--depth < 0) { e = i; break; } }
      else if (depth === 0 && /[A-Za-z]/.test(c) && !/[A-Za-z0-9_.]/.test(b[i - 1] || "")
               && /^(?:VAR|RETURN)(?![A-Za-z0-9_.])/i.test(b.slice(i, i + 7))) { e = i; break; }
    }
    const k = m[1].toLowerCase();
    out.set(k, out.has(k) ? null : [s, e]);
  }
  return out;
}

/**
 * The span [s, e) of `daxOnly` text `b` when it is, once `VAR` names are followed, exactly
 * `MIN`, `MAX`, `FIRSTDATE` or `LASTDATE` over one column reference, as { table, text }; else null.
 */
function bareAggregate(b, s, e, vars, hops) {
  [s, e] = trimSpan(b, s, e);
  const x = b.slice(s, e);
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(x)) {
    const span = vars.get(x.toLowerCase());
    return span && hops < 10 ? bareAggregate(b, span[0], span[1], vars, hops + 1) : null;
  }
  const f = /^(MIN|MAX|FIRSTDATE|LASTDATE)\s*\(/i.exec(x);
  if (!f) return null;
  const o = s + f[0].length - 1;
  if (closeParen(b, o) !== e - 1) return null;
  const [is, ie] = trimSpan(b, o + 1, e - 1);
  const ref = /^(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_]*))\s*\[(?:[^\]]|\]\])+\]$/.exec(b.slice(is, ie));
  if (!ref) return null;
  return { table: ref[1] !== undefined ? ref[1].replace(/''/g, "'") : ref[2],
           text: `${f[1].toUpperCase()} ( ${b.slice(is, ie)} )` };
}

/**
 * Colour properties of a Zebra BI visual written as a plain string literal. A colour is the nested
 * solid-colour object, `{solid:{color:{expr:{Literal:{Value:"'#0000ff'"}}}}}` (`{__solid:"#0000ff"}`
 * through the writers). The name is the signal: Zebra's colour properties end in Color (fontColor,
 * negativeColor, gridlineColor, ...) or are `color` or `fill` themselves. The value must also read as
 * a colour, a hex code or rgb()/rgba(), so a text property that happens to end in "Color" and a JSON
 * blob held in a string literal (colours inside a blob ARE plain hex strings) are never flagged.
 * Only `visual.objects` and `visualContainerObjects` entries are read, one level down, where
 * properties live; a value that is already the solid object, a theme colour or a bound expression
 * has no `expr.Literal` and is skipped.
 */
const isTablesPlus = (t) => typeof t === "string" && t.startsWith("ZebraBITablesPlus");
const COLOUR_NAME = /^(?:colou?r|fill|\w*Colou?r)$/;
const COLOUR_VALUE = /^(?:#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\))$/i;
function plainStringColours(v) {
  const out = [];
  for (const root of ["objects", "visualContainerObjects"]) {
    const groups = v.parsed?.visual?.[root];
    if (!groups || typeof groups !== "object" || Array.isArray(groups)) continue;
    for (const [group, entries] of Object.entries(groups)) {
      (Array.isArray(entries) ? entries : []).forEach((entry, i) => {
        const props = entry?.properties;
        if (!props || typeof props !== "object" || Array.isArray(props)) return;
        for (const [name, value] of Object.entries(props)) {
          if (!COLOUR_NAME.test(name)) continue;
          const s = lit(value);
          if (typeof s === "string" && COLOUR_VALUE.test(s.trim())) {
            out.push({ location: `${v.rel}:${root}.${group}[${i}].${name}`, detail: `${name} is the string ${s.trim()}` });
          }
        }
      });
    }
  }
  return out;
}

const checkers = {
  // --- will not open ------------------------------------------------------------------------

  /** A guessed schema opens an empty report called Untitled with an error dialog. */
  "pbip-schema-must-match-published-pattern"(p) {
    const out = [];
    const ok = /^https:\/\/developer\.microsoft\.com\/json-schemas\/fabric\/pbip\/pbipProperties\/1\.\d+\.\d+\/schema\.json$/;
    for (const f of p.pbipFiles) {
      if (f.parseError) continue;                     // reported as unparseable-json instead
      if (!ok.test(f.parsed?.$schema ?? "")) out.push({ location: `${f.rel}:$schema` });
    }
    return out;
  },

  // --- project-file shape: faults Desktop refuses that the catalogue never read -------------------
  //
  // Every shape below is checked against the Microsoft JSON schema the file declares in `$schema`
  // and against projects Desktop opens (Desktop-saved templates and an agent-built project). Severity
  // is `wont-open` for each: the project does not open, or opens on an empty "Page 1" behind an
  // error dialog.

  /**
   * `definition.pbism` says `"version": "1.0"` beside a TMDL `definition/` folder. Desktop then
   * assumes the old model format and looks for `model.bim`. Nothing in the TMDL is wrong, so no
   * TMDL rule can see it. Only a version that PARSES to a major below 4 is a fault; an absent or
   * unreadable version is not judged.
   */
  "pbism-version-must-be-4-for-tmdl-model"(p) {
    const out = [];
    for (const f of p.pbismFiles || []) {
      if (f.parseError || !f.hasTmdl) continue;
      const v = f.parsed?.version;
      if (typeof v !== "string" && typeof v !== "number") continue;
      const m = /^(\d+)(?:\.(\d+))?/.exec(String(v).trim());
      if (m && Number(m[1]) < 4) {
        out.push({ location: `${f.rel}:version`,
          detail: `version is ${JSON.stringify(v)}; a TMDL definition/ folder needs 4.0 or higher (4.2 opens)` });
      }
    }
    return out;
  },

  /**
   * The .pbip schema allows only `{ "report": { "path": ... } }` in `artifacts`. A `model` or
   * `semanticModel` entry is "Property 'model' has not been defined and the schema does not allow
   * additional properties", and the project is refused before anything is read.
   */
  "pbip-artifacts-must-each-be-a-report"(p) {
    const out = [];
    for (const f of p.pbipFiles || []) {
      if (f.parseError || !Array.isArray(f.parsed?.artifacts)) continue;
      f.parsed.artifacts.forEach((a, i) => {
        const keys = a && typeof a === "object" && !Array.isArray(a) ? Object.keys(a) : null;
        if (keys && keys.length === 1 && keys[0] === "report") return;
        out.push({ location: `${f.rel}:artifacts[${i}]`,
          detail: keys ? `entry holds ${keys.map((k) => `'${k}'`).join(", ") || "nothing"}; only 'report' is allowed`
                       : "entry is not an object" });
      });
    }
    return out;
  },

  /**
   * `report.json` is validated against the schema it declares, and the schema decides the shape of
   * `reportVersionAtImport`: report/3.0.0 and later take an object of three version strings,
   * report/1.0.0 and 2.0.0 take a string. Both directions are faults. A report with no readable
   * `$schema`, or one that declares a major outside KNOWN_REPORT_SCHEMA_MAJORS, is not judged
   * (nothing says which shape applies).
   */
  "theme-version-at-import-must-match-report-schema"(p) {
    const r = p.files.get("definition/report.json");
    const major = reportSchemaMajor(r);
    if (major === null || !KNOWN_REPORT_SCHEMA_MAJORS.has(major)) return [];
    const out = [];
    for (const [key, theme] of themesOf(r)) {
      const v = theme.reportVersionAtImport;
      const loc = `definition/report.json:themeCollection.${key}.reportVersionAtImport`;
      if (major >= 3) {
        const ok = v && typeof v === "object" && !Array.isArray(v)
          && ["visual", "page", "report"].every((k) => typeof v[k] === "string" && /^\d+\.\d+\.\d+$/.test(v[k]));
        if (!ok) out.push({ location: loc, detail: `schema ${major}.x needs an object with visual, page and report `
          + `version strings (for example {"visual":"2.11.0","page":"2.1.0","report":"3.0.0"}); found ${describeValue(v)}` });
      } else if (typeof v !== "string") {
        out.push({ location: loc, detail: `schema ${major}.x needs a string; found ${describeValue(v)}` });
      }
    }
    return out;
  },

  /**
   * Every `type` that names a resource kind is a word, never a number. `"type": 2` (the old enum
   * value) on a theme is rejected by every report schema version. Themes are held to the two
   * documented values; resource packages and their items only to "is a string", because their word
   * lists differ between schema versions and a newer Desktop may add one. Only a PRESENT value is
   * judged; an absent `type` is left alone.
   */
  "report-type-fields-must-be-declared-strings"(p) {
    const r = p.files.get("definition/report.json");
    if (!r || r.parseError || !r.parsed || typeof r.parsed !== "object") return [];
    const out = [];
    for (const [key, theme] of themesOf(r)) {
      if (theme.type !== undefined && theme.type !== "SharedResources" && theme.type !== "RegisteredResources") {
        out.push({ location: `definition/report.json:themeCollection.${key}.type`,
          detail: `found ${describeValue(theme.type)}; must be "SharedResources" or "RegisteredResources"` });
      }
    }
    const packages = Array.isArray(r.parsed.resourcePackages) ? r.parsed.resourcePackages : [];
    packages.forEach((pkg, i) => {
      if (!pkg || typeof pkg !== "object") return;
      if (pkg.type !== undefined && typeof pkg.type !== "string") out.push({ location: `definition/report.json:resourcePackages[${i}].type`,
        detail: `found ${describeValue(pkg.type)}; must be a string such as "SharedResources"` });
      (Array.isArray(pkg.items) ? pkg.items : []).forEach((it, j) => {
        if (it && typeof it === "object" && it.type !== undefined && typeof it.type !== "string") {
          out.push({ location: `definition/report.json:resourcePackages[${i}].items[${j}].type`,
            detail: `found ${describeValue(it.type)}; must be a string such as "Image"` });
        }
      });
    });
    return out;
  },

  /**
   * `layoutOptimization` exists only in report/1.0.0, where it is the string "None" or
   * "PhonePortrait". Anywhere else it is not a declared property, and a number (`0`) is wrong in
   * every version. Fired only when the key is PRESENT; a 1.0.0 report without it is not judged,
   * and neither is a report that declares a major outside KNOWN_REPORT_SCHEMA_MAJORS.
   */
  "report-layout-optimization-must-be-a-declared-string"(p) {
    const r = p.files.get("definition/report.json");
    if (!r || r.parseError || !r.parsed || typeof r.parsed !== "object") return [];
    if (!Object.prototype.hasOwnProperty.call(r.parsed, "layoutOptimization")) return [];
    const v = r.parsed.layoutOptimization;
    const major = reportSchemaMajor(r);
    if (major !== null && !KNOWN_REPORT_SCHEMA_MAJORS.has(major)) return [];
    const loc = "definition/report.json:layoutOptimization";
    const undeclared = major !== null && major >= 2;
    if (v !== "None" && v !== "PhonePortrait") {
      return [{ location: loc, detail: `found ${describeValue(v)}; ${undeclared
        ? `report schema ${major}.x does not declare it at all, delete the line`
        : 'the only legal values are "None" and "PhonePortrait"'}` }];
    }
    if (undeclared) {
      return [{ location: loc, detail: `report schema ${major}.x does not declare layoutOptimization, delete the line` }];
    }
    return [];
  },

  /** A BOM anywhere makes Desktop reject the whole definition, not just that file. */
  "no-byte-order-mark-in-report-files"(p) {
    return p.allFiles.filter((f) => f.hadBom).map((f) => ({ location: f.rel }));
  },

  // --- the model layer, and why these five are here ----------------------------------------
  //
  // Every check below is a COLD-OPEN failure: Desktop refuses the model, so there is no running
  // instance to reload against and the fix costs a full restart rather than a ~1s reload. They
  // are also the cheapest faults in the product to detect — each one is a named Desktop error
  // with a deterministic textual cause — and until now the catalogue had none of them. The
  // guidance existed as prose plus a PowerShell snippet the agent had to remember to run, which
  // is why the model layer produced more lost cycles than any other part of the loop.
  //
  // All five report ZERO findings across the 20 shipped Zebra BI templates (299 .tmdl files),
  // and each has a positive control in test-tmdl.js. Both halves matter: the first version of
  // the `//` check fired 207 times on those same templates.

  /** TMDL rejects a BOM outright, and the report-layer check above never reads the model. */
  "tmdl-file-must-not-have-a-bom"(p) {
    if (!p.model || !p.model.present) return [];
    return p.model.sources.filter((s) => s.hadBom).map((s) => ({ location: s.rel }));
  },

  /**
   * `//` is not a TMDL comment — but it IS a DAX comment, so only a `//` OUTSIDE an expression
   * body is a fault. That distinction is the whole rule: the vendor's own measures are full of
   * commented DAX, and a naive version of this check reports 207 false positives on them.
   */
  "tmdl-comment-must-use-triple-slash"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources) {
      s.lines.forEach((l, i) => {
        if (!l.inExpr && /^\s*\/\/(?!\/)/.test(l.raw)) out.push({ location: `${s.rel}:${i + 1}` });
      });
    }
    return out;
  },

  /**
   * `///` is a description bound to the object on the next line, and a relationship accepts
   * none. Above a measure or a column it is correct and common, so the check has to look at
   * what the description actually lands on rather than at the `///` alone.
   */
  "tmdl-relationship-takes-no-description"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources) {
      s.lines.forEach((l, i) => {
        if (l.inExpr || !/^\s*\/\/\//.test(l.raw)) return;
        for (let j = i + 1; j < s.lines.length; j++) {
          const n = s.lines[j];
          if (n.blank) continue;
          if (/^\s*\/\/\//.test(n.raw)) return;        // still inside the description block
          if (/^\s*relationship\b/.test(n.raw)) out.push({ location: `${s.rel}:${i + 1}` });
          return;
        }
      });
    }
    return out;
  },

  /**
   * Measures and columns share one namespace per table, so `Sales` cannot be both. Scoped to
   * the table on purpose: the same name in two different tables is legal and ordinary.
   */
  "measure-and-column-must-not-share-a-name"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const t of p.model.tables) {
      const cols = new Set((t.columns || []).map((c) => c.name.toLowerCase()));
      for (const m of t.measures || []) {
        if (cols.has(m.name.toLowerCase())) {
          out.push({ location: `${t.file}:${t.name}[${m.name}]` });
        }
      }
    }
    return out;
  },

  /**
   * A multi-line measure must start its DAX on the line AFTER `=`, indented.
   *
   * `measure X = CALCULATE(` followed by more indented lines parses as a measure whose expression
   * is the single fragment on the `=` line. The model then loads with ZERO tables and Desktop
   * opens "Untitled". Cost one full cold open in `2026-08-13-finance-pack`.
   *
   * Deliberately narrow: it fires only when the `=` line's expression has UNBALANCED brackets AND
   * the next line is more deeply indented. A complete single-line expression is the normal form
   * and must never be flagged -- most measures in every shipped template are exactly that.
   */
  "multiline-measure-must-not-start-dax-on-the-equals-line"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    // ☠️ TMDL text lives in `model.sources`, NOT in `p.files` -- `p.files` holds the REPORT layer
    // and contains no .tmdl at all. The first version of this checker iterated `p.files` looking
    // for `.tmdl`, matched nothing, and scored a clean zero across all 20 shipped templates. It
    // was not clean; it was blind. A checker that reads nothing and a corpus with nothing wrong
    // produce the same number, which is why the positive fixture in test-checkers.js is not
    // optional for this rule.
    for (const src of p.model.sources || []) {
      const rel = src.rel;
      const lines = src.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const m = /^(\s*)measure\s+(?:'([^']+)'|([^\s=]+))\s*=\s*(\S.*)$/.exec(lines[i]);
        if (!m) continue;
        const expr = m[4].trim();
        // ``` opens the LEGAL fenced form, whose body is SUPPOSED to be on the lines below.
        // Skipped explicitly: the corpus holds 11 of these across the vendor templates and the
        // SaaS MRR reference model, and a draft that judged continuation by "the next line does
        // not look like a property" reported every one of them as a fault.
        if (expr.startsWith("```")) continue;
        // Skip forward over blank lines rather than bailing on the first one. `measure R =
        // CALCULATE(` followed by a blank line and then the indented DAX is the same fault with
        // the same cold-open cost, and bailing on `!next.trim()` made the rule miss it.
        let n = i + 1;
        while (n < lines.length && !lines[n].trim()) n++;
        const next = lines[n];
        if (next === undefined) continue;
        if (next.search(/\S/) <= m[1].length) continue;  // not a continuation
        // Two forms of "this expression does not end on this line", and only the first was
        // checked until 2026-08-28. Parens count outside string literals, so a `(` inside a
        // caption cannot open a phantom continuation.
        // A DAX comment runs to the end of the line and its parens are prose, so counting them
        // read `measure Revenue = SUM(Facts[Amount])  -- FY23 (unadjusted` as a continuation and
        // fired this rule -- at `wont-open`, the most severe level -- on a model that opens fine.
        // One trailing `(` in a comment on a 400-measure model was 400 findings. Reported by
        // review 2026-08-31.
        let depth = 0, inString = false, code = "";
        for (let k = 0; k < expr.length; k++) {
          const ch = expr[k];
          if (ch === '"') { inString = !inString; continue; }
          if (inString) continue;
          if ((ch === "-" && expr[k + 1] === "-") || (ch === "/" && expr[k + 1] === "/")) break;
          // A bracketed name, a quoted table name and a block comment are not code either:
          // `[Return on Equity]`, `Sales[Return]`, `'Return Items'` and `/* RETURN */` must not
          // read as the RETURN keyword. An unclosed block comment runs to the end of the line.
          if (ch === "[") { const e = expr.indexOf("]", k + 1); if (e < 0) break; k = e; continue; }
          if (ch === "'") { const e = expr.indexOf("'", k + 1); if (e < 0) break; k = e; continue; }
          if (ch === "/" && expr[k + 1] === "*") {
            const e = expr.indexOf("*/", k + 2); if (e < 0) break; k = e + 1; continue;
          }
          code += ch;
          if (ch === "(") depth++;
          else if (ch === ")") depth--;
        }
        // VAR is the form the field actually hits. `measure X = VAR a = 1` is balanced, so the
        // paren test passed it, and every VAR/RETURN measure takes this shape -- which is to say
        // the rule named the fault, was tested, and missed its most common instance. A VAR
        // without a RETURN is not valid DAX, so a VAR on the = line with no RETURN after it
        // continues below. A complete one-line `VAR ... RETURN ...` does not: Desktop opens and
        // renders it (2026-10-21), so it counts as a continuation only while a paren is open.
        // The RETURN must have its body on the same line: a trailing RETURN continues below.
        // Reported from the field 2026-08-22, confirmed by probe 2026-08-28.
        const varWithoutReturn = /^VAR\s/i.test(expr) && !/\bRETURN[ \t]+\S/i.test(code);
        if (depth <= 0 && !varWithoutReturn) continue;
        out.push({ location: `${rel}:${i + 1}:${m[2] || m[3]}` });
      }
    }
    return out;
  },

  /**
   * A multi-line expression in a TMDL partition starts BELOW `source =`, indented deeper, with the
   * `=` line bare. `source = DATATABLE ( ... {` with the rows underneath makes the first row a line
   * type TMDL has no name for ("InvalidLineType ... Line - '{"Revenue",1},'"), so the whole model
   * is refused. Same fault as the measure rule above, in the property that rule does not read.
   *
   * Two forms: (a) an expression still open at the end of the `source =` line (an unbalanced `(` or
   * `{` outside string literals and comments); (b) a bare `source =` whose next line is not
   * indented deeper, so there is no body at all. A balanced one-line expression and a fenced ```
   * body are normal forms and stay silent, as does every M partition that opens with a bare
   * `source =`. Only a partition's own `source` property is judged; a `source = ...` step inside
   * an M body is expression text (see `partitionSources`).
   */
  "partition-source-must-start-below-the-equals-line"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const src of p.model.sources || []) {
      const lines = src.text.split(/\r?\n/);
      for (const { i, indent, expr: rawExpr } of partitionSources(src, lines)) {
        const expr = rawExpr.trim();
        if (expr.startsWith("```")) continue;
        let n = i + 1;
        while (n < lines.length && !lines[n].trim()) n++;
        const next = lines[n];
        if (next === undefined) continue;
        const nextIndent = T.indentOf(next);
        if (expr === "") {
          if (nextIndent <= indent) out.push({ location: `${src.rel}:${i + 1}`,
            detail: "`source =` has no expression indented below it" });
          continue;
        }
        let depth = 0, inString = false;
        for (let k = 0; k < expr.length; k++) {
          const ch = expr[k];
          if (ch === '"') { inString = !inString; continue; }
          if (inString) continue;
          if (ch === "'") { const e = expr.indexOf("'", k + 1); if (e < 0) break; k = e; continue; }
          if ((ch === "-" && expr[k + 1] === "-") || (ch === "/" && expr[k + 1] === "/")) break;
          if (ch === "(" || ch === "{") depth++;
          else if (ch === ")" || ch === "}") depth--;
        }
        if (depth > 0) {
          out.push({ location: `${src.rel}:${i + 1}`,
            detail: "the expression opens on the `source =` line and continues below it; leave the `=` line bare "
              + "and indent the whole expression underneath" });
        }
      }
    }
    return out;
  },

  /**
   * In model.tmdl the `ref table X` / `ref cultureInfo X` / `ref role X` lines are top-level
   * declarations: the model object's own properties are indented, the refs are NOT. A ref indented
   * under `model` is read as a child line the model does not have, and Desktop refuses the whole
   * model: "Unexpected line type: ReferenceObject! Document - './model'. Line Number - 4.
   * Line - '\tref table Financials'" (17 Nov cold open). Only a `ref` line with leading whitespace
   * in the semantic model's own `definition/model.tmdl` is a fault; every Desktop-saved model.tmdl
   * in the corpus writes them at column 0. A table named Model is `definition/tables/Model.tmdl`,
   * and an M step called `ref` in its body is expression text, so that file is not read.
   */
  "tmdl-ref-lines-must-start-at-column-0"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const src of p.model.sources || []) {
      if (!/^[^/]+\.SemanticModel\/definition\/model\.tmdl$/i.test(src.rel)) continue;
      src.text.split(/\r?\n/).forEach((l, i) => {
        if (/^[\t ]+ref\s+\S/.test(l)) out.push({ location: `${src.rel}:${i + 1}`,
          detail: `${JSON.stringify(l.trim())} is indented; a ref line starts at column 0` });
      });
    }
    return out;
  },

  /**
   * Every value in a DATATABLE row is a constant. `DATE(2025,1,1)` in a row makes the calculated
   * table fail on load ("does not have a constant expression in the column"), and every visual on
   * it is blank; an ISO string constant such as "2025-01-01" in a DATETIME column loads. Severity
   * `blank`: the project itself still opens. Fires once per DATATABLE, at the first row line with a DATE call, and
   * looks only inside the row braces, so a DATE( applied OUTSIDE the DATATABLE (ADDCOLUMNS over it,
   * one of the two forms the skill teaches) is silent.
   *
   * Only DATE is flagged. Other calls in a row (TRUE(), FALSE(), BLANK(), TIME(), ...) are not
   * flagged. Reads the partition's `source` only, through `daxOnly`, so a
   * commented-out DATATABLE or a `// note(1)` after a row is not code.
   */
  "datatable-rows-must-be-constants"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const src of p.model.sources || []) {
      const lines = daxOnly(src.text);
      for (const { i, indent, expr } of partitionSources(src, lines)) {
        let text = expr;
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].trim() === "") { text += "\n"; continue; }
          if (T.indentOf(lines[j]) <= indent) break;
          text += "\n" + lines[j];
        }
        const lineOf = (off) => i + 1 + (text.slice(0, off).match(/\n/g) || []).length;
        const re = /\bDATATABLE\s*\(/gi;
        let dm;
        while ((dm = re.exec(text))) {
          // daxOnly has blanked string contents, so every bracket left is code.
          let k = dm.index + dm[0].length, depth = 1, rowsAt = -1;
          for (; k < text.length && depth > 0; k++) {
            const ch = text[k];
            if (ch === "{" && rowsAt < 0) rowsAt = k;
            if (ch === "(") depth++; else if (ch === ")") depth--;
          }
          if (rowsAt < 0) continue;
          const call = /(?<![\w.])DATE\s*\(/gi;
          call.lastIndex = rowsAt;
          const cm = call.exec(text);
          if (cm && cm.index < k) out.push({ location: `${src.rel}:${lineOf(cm.index)}`,
            detail: `a DATATABLE row calls DATE(...); every value in a DATATABLE row is a constant. Carry a date as an ISO string constant ("yyyy-mm-dd") in a DATETIME column, or build it outside the rows with ADDCOLUMNS ( DATATABLE ( ... ), "Date", DATE ( [Year], [MonthNo], 1 ) )` });
        }
      }
    }
    return out;
  },

  /**
   * ---------------------------------------------------------------------------------------------
   * THE DAX RULES. Read this before adding another.
   *
   * Everything from the first `=` onward is DAX, and this file has always treated it as opaque on
   * purpose: judging an expression needs the model's names and types, which no file check has.
   * These are the exception because each is a HARD PARSE OR EVALUATION ERROR whose shape is
   * visible in the text alone. That matters for false positives: an expression that trips one of
   * these cannot work, so the rule cannot fire on a correct report -- which is the bar AGENTS.md
   * sets and the reason the wider "is this DAX sensible" rules were not written.
   *
   * The fourth is `datatable-rows-must-be-constants`, above: it reads a partition's `source`
   * through `daxOnly()` and flags only DATE in a row. The fifth is `dax-kpi-table-must-be-quoted`,
   * at the end of this object: the sibling of the Calculations rule for the one other word with
   * field evidence, skipping lines of M.
   *
   * The three below are hard errors on Desktop 2.157 against a live model.
   * See feedback/2026-09-05-dax-layer-measured.md.
   */

  /**
   * `REMOVEFILTERS` is a CALCULATE filter modifier, not a table expression.
   *
   * Measured message: "REMOVEFILTERS function cannot be used as a table expression. It can appear
   * only as a filter in CALCULATE." Where a TABLE is wanted, `ALL(Table)` is the equivalent.
   *
   * ☠️ This is the single most common error in the 452-variant corpus -- 10 occurrences -- and
   * every one came from a drafter writing what it believed was the CORRECTED form, having been
   * told to prefer REMOVEFILTERS over ALL. The rule exists because the advice invites the fault.
   *
   * Narrow by construction: only the positions where a table is REQUIRED are matched. REMOVEFILTERS
   * inside CALCULATE/CALCULATETABLE is correct and must never be flagged -- that is the form the
   * skill actively recommends, and it appears throughout the shipped templates.
   */
  "dax-removefilters-must-be-a-calculate-filter"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    // Iterators and table functions whose FIRST argument is a table.
    const FIRST_ARG_TABLE =
      "RANKX|FILTER|SUMX|AVERAGEX|COUNTX|COUNTAX|MINX|MAXX|PRODUCTX|CONCATENATEX|MEDIANX|" +
      "RANKX|ADDCOLUMNS|SELECTCOLUMNS|SUMMARIZE|GROUPBY|COUNTROWS|GENERATE|GENERATEALL";
    const patterns = [
      new RegExp(`\\b(?:${FIRST_ARG_TABLE})\\s*\\(\\s*REMOVEFILTERS\\s*\\(`, "i"),
      // TOPN takes the table SECOND: TOPN(n, <table>, ...)
      /\bTOPN\s*\(\s*[^,()]+,\s*REMOVEFILTERS\s*\(/i,
      // A VAR cannot hold it either -- the original form of this rule, kept.
      /\bVAR\s+[A-Za-z_]\w*\s*=\s*REMOVEFILTERS\s*\(/i,
    ];
    for (const src of p.model.sources || []) {
      const lines = daxOnly(src.text);
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i]) continue;
        if (patterns.some((re) => re.test(lines[i]))) {
          out.push({ location: `${src.rel}:${i + 1}` });
        }
      }
    }
    return out;
  },

  /**
   * A VAR may not be named after a DAX function.
   *
   * `VAR LastDate = …` fails with the generic "The syntax for 'LastDate' is incorrect" -- the
   * message never says "reserved", so this costs real diagnosis time. Measured on LastDate, Filter
   * and Sum; a suffix (`LastDateValue`) clears it, so the collision is exact-match.
   *
   * ☠️ THE LIST IS MEASURED, NOT "DAX FUNCTION NAMES". The first draft of this rule used the
   * plausible heuristic -- any function name -- and the corpus sweep caught it firing on
   * `Financial statements`, a SHIPPED template, at `VAR mid = ISINSCOPE(...)`. `MID` is a DAX
   * function and is a perfectly legal variable name. So are ROUND, FORMAT, SEARCH, LEFT, RIGHT,
   * LEN, TRIM, UPPER, LOWER, NOW, TODAY, YEAR, MONTH, DAY, ABS, INT, SIGN, POWER, OFFSET, INDEX,
   * WINDOW, SELECTCOLUMNS and CONCATENATE.
   *
   * 234 names were then put through the engine one at a time: 105 are refused, 129 are fine. The
   * refused set is table functions, filter modifiers, time intelligence, aggregators and language
   * keywords -- NOT scalar text/math functions. Only the measured 105 are listed below. Do not add
   * a name to this list without running it; the shape of the set is not guessable, which is the
   * whole reason the first version was wrong.
   */
  "dax-var-must-not-be-named-after-a-function"(p) {
    if (!p.model || !p.model.present) return [];
    const RESERVED = new Set([
      // CALCULATIONS and MEASURE are grammar keywords rather than function names, proven by the
      // VAR probe: `VAR Calculations` is refused while `VAR Accounts` (an ordinary EXISTING table)
      // is accepted and a non-existent name gives "Failed to resolve" instead. `CalculationGroup`
      // is NOT reserved, so the family is not guessable either.
      "CALCULATIONS", "MEASURE",
      "ADDCOLUMNS", "ALL", "ALLEXCEPT", "ALLNOBLANKROW", "ALLSELECTED", "AND", "ASC", "AVERAGE",
      "AVERAGEA", "AVERAGEX", "BLANK", "CALCULATE", "CALCULATETABLE", "CLOSINGBALANCEMONTH",
      "CONTAINS", "COUNT", "COUNTA", "COUNTAX", "COUNTBLANK", "COUNTROWS", "COUNTX", "CROSSJOIN",
      "CUSTOMDATA", "DATATABLE", "DATE", "DATESBETWEEN", "DATESINPERIOD", "DATESMTD", "DATESQTD",
      "DATESYTD", "DEFINE", "DESC", "DISTINCT", "DISTINCTCOUNT", "DIVIDE", "EARLIER", "EARLIEST",
      "ENDOFMONTH", "ERROR", "EVALUATE", "EXCEPT", "FALSE", "FILTER", "FIRSTDATE", "FIRSTNONBLANK",
      "GENERATE", "GENERATEALL", "HASONEFILTER", "HASONEVALUE", "IF", "INTERSECT", "ISEMPTY",
      "ISFILTERED", "ISSUBTOTAL", "KEEPFILTERS", "LASTDATE", "LASTNONBLANK", "LOG", "LOOKUPVALUE",
      "MAX", "MAXA", "MAXX", "MEDIAN", "MIN", "MINA", "MINX", "NEXTDAY", "NOT",
      "OPENINGBALANCEMONTH", "OR", "ORDER", "PARALLELPERIOD", "PATH", "PATHCONTAINS", "PREVIOUSDAY",
      "PREVIOUSMONTH", "PREVIOUSQUARTER", "PREVIOUSYEAR", "RANK", "RANKX", "RELATED",
      "RELATEDTABLE", "RETURN", "ROLLUP", "ROLLUPGROUP", "ROW", "SAMEPERIODLASTYEAR",
      "STARTOFMONTH", "STARTOFYEAR", "SUM", "SUMMARIZE", "SUMX", "SWITCH", "TOPN", "TOTALMTD",
      "TOTALQTD", "TOTALYTD", "TRUE", "UNION", "USERELATIONSHIP", "USERNAME", "VALUE", "VALUES",
      "VAR",
    ]);
    const out = [];
    for (const src of p.model.sources || []) {
      const lines = daxOnly(src.text);
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i]) continue;
        const re = /\bVAR\s+([A-Za-z_]\w*)\s*=/gi;
        let m;
        while ((m = re.exec(lines[i])) !== null) {
          if (RESERVED.has(m[1].toUpperCase())) {
            out.push({ location: `${src.rel}:${i + 1}`, detail: `VAR '${m[1]}' is a DAX function name` });
          }
        }
      }
    }
    return out;
  },

  /**
   * `Calculations` is a reserved word in DAX and must be single-quoted when referenced.
   *
   * The table LOADS fine; every unquoted reference in an expression fails with "The syntax for
   * 'Calculations' is incorrect". It matters because `Calculations` is a common measure-holder
   * table name.
   *
   * ☠️ Gated on the model ACTUALLY declaring such a table. Without that gate the rule would fire on
   * any expression that happens to contain the word, and an unquoted reference to a table that does
   * not exist is a different fault with a different message.
   */
  "dax-calculations-table-must-be-quoted"(p) {
    if (!p.model || !p.model.present) return [];
    const declares = (p.model.sources || []).some((s) =>
      /^\s*table\s+'?Calculations'?\s*$/im.test(s.text)
    );
    if (!declares) return [];
    const out = [];
    for (const src of p.model.sources || []) {
      const lines = daxOnly(src.text);
      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        if (!ln) continue;
        // A table reference is `Calculations[` or a bare `Calculations` as a function argument.
        // Require no preceding quote or word character so 'Calculations'[x] is never matched.
        if (/(?<!['\w])Calculations\s*(?:\[|\))/.test(ln)) {
          out.push({ location: `${src.rel}:${i + 1}` });
        }
      }
    }
    return out;
  },

  // REJECTED 2026-08-15: "report-field-references-must-resolve-in-the-model".
  //
  // The observation was real -- unresolved names after a rename cost TWO full cold opens in
  // `2026-08-13-finance-pack`. The rule drafted from it was wrong, and the corpus said so:
  // **12 findings across the 20 reference templates**, every one of which opens in Desktop.
  //
  // Two separate defects, and the second is why this is a rejection rather than a narrowing:
  //
  //  1. `SourceRef.Entity` is not always a table name. PBIR queries alias their tables in a `From`
  //     clause and then reference the ALIAS, so `Comments.Comment` in `Financial statements` points
  //     at a table actually called `'Comments hierarchical'`. Resolving that needs the query's own
  //     `From` bindings, not a global table index.
  //  2. More fundamentally, the premise is false. An unresolvable field reference in the REPORT
  //     layer does not stop the model loading -- those twelve templates prove it. The finance-pack
  //     failure was unresolved names in `relationships.tmdl`, i.e. in the MODEL. The draft
  //     conflated the two and would have shipped `wont-open` severity on a report that opens.
  //
  // A model-side version of this check (relationship endpoints resolving against declared tables)
  // is still worth writing and is NOT what this was. Do not resurrect this shape.
  //
  // What did ship from it: `filter-field-must-exist-in-the-model` (a warning, no claim that the report
  // fails to open) resolves each filter reference through its query's `From` aliases first, and
  // `visual-field-must-exist-in-the-model` judges projections, which carry the table name itself.

  /** `Measures` is reserved and fails the whole model load. A leading dot is the house dodge. */
  "measure-holder-table-must-not-be-named-measures"(p) {
    if (!p.model || !p.model.present) return [];
    return p.model.tables
      .filter((t) => (t.name || "").trim().toLowerCase() === "measures")
      .map((t) => ({ location: `${t.file}:${t.name}` }));
  },

  /**
   * TMDL has no `description:` property; descriptions are a `///` line above the object.
   *
   * The guard is FENCE MEMBERSHIP, not `inExpr`. That is deliberate: `inExpr` marks every deeper
   * line after any assignment as expression body, which would make this property-position rule
   * unable to fire under `measure X = 1` -- exactly where it matters (see c4f8cef). The cost is
   * that a non-fenced expression body is not excluded, so an M partition written as `source =`
   * plus indented `something: value` lines is judged. Measured 0 hits across 1,325 real .tmdl
   * files, but the comment previously claimed a protection the code does not implement.
   */
  "tmdl-description-is-not-a-property"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const src of p.model.sources || []) {
      const fenced = fencedLines(src.text);
      (src.lines || []).forEach((ln, i) => {
        if (fenced[i] || ln.blank) return;
        if (/^\s*description\s*:/.test(ln.raw)) out.push({ location: `${src.rel}:${i + 1}` });
      });
    }
    return out;
  },

  /**
   * `table Financial Data` is read as a name plus the start of a body, and Desktop reports it as
   * an INDENTATION error on a line whose indentation is correct -- so the message points away
   * from the fault. Quoting is the whole fix: `table 'Financial Data'`.
   *
   * Only the NAME is judged, never the expression: everything from the first `=` onward is DAX
   * or M and its spaces are ordinary. Zero hits across 1,325 real .tmdl files.
   */
  "tmdl-name-with-a-space-must-be-quoted"(p) {
    if (!p.model || !p.model.present) return [];
    const DECL = /^(\s*)(table|column|measure|partition|hierarchy|level|role|perspective|calculationGroup|calculationItem)\s+(.+?)\s*$/;
    const out = [];
    for (const src of p.model.sources || []) {
      const fenced = fencedLines(src.text);
      (src.lines || []).forEach((ln, i) => {
        if (fenced[i] || ln.blank) return;
        const m = DECL.exec(ln.raw);
        if (!m) return;
        let name = m[3];
        const eq = name.indexOf("=");
        if (eq >= 0) name = name.slice(0, eq);
        name = name.trim();
        if (!name || name.startsWith("'") || !/\s/.test(name)) return;
        out.push({ location: `${src.rel}:${i + 1}:${m[2]} ${name}` });
      });
    }
    return out;
  },

  /**
   * `Goal` is reserved, and unlike `Measures` it does NOT stop the model loading. The table looks
   * healthy in the Data pane and every visual bound to it renders "Something's wrong with one or
   * more fields", so nothing on screen connects the symptom to the name. Severity is `blank`, not
   * `wont-open`, for that reason: a reader sent to the cold-open checklist is in the wrong loop.
   */
  "table-must-not-be-named-goal"(p) {
    if (!p.model || !p.model.present) return [];
    return p.model.tables
      .filter((t) => (t.name || "").trim().toLowerCase() === "goal")
      .map((t) => ({ location: `${t.file}:${t.name}` }));
  },

  /** An interaction naming a visual or page that is not on disk crashes Desktop on open. */
  "interaction-target-must-exist"(p) {
    const out = [];
    const known = new Set(p.visuals.map((v) => v.name));
    for (const page of p.pages) {
      for (const i of page.parsed?.visualInteractions ?? []) {
        for (const key of ["source", "target"]) {
          const id = i?.[key];
          if (id && !known.has(id)) out.push({ location: `${page.rel}:visualInteractions.${key}=${id}` });
        }
      }
    }
    for (const name of p.declaredPages) {
      if (!p.pages.some((pg) => pg.pageName === name)) {
        out.push({ location: `definition/pages/pages.json:pageOrder=${name}` });
      }
    }
    return out;
  },

  /** Every entry under visual.objects must be an array. A bare object is a type error. */
  "visual-object-entry-must-be-an-array"(p) {
    const out = [];
    for (const v of p.visuals) {
      const objects = v.parsed?.visual?.objects;
      if (!objects || typeof objects !== "object") continue;
      for (const [name, val] of Object.entries(objects)) {
        if (!Array.isArray(val)) out.push({ location: `${v.rel}:visual.objects.${name}` });
      }
    }
    return out;
  },

  // --- renders blank -----------------------------------------------------------------------

  /** A dataset path that resolves to nothing opens an empty Untitled report, silently. */
  "dataset-reference-path-must-resolve"(p) {
    return p.pbirFiles
      .filter((f) => f.byPath && !f.byPathResolves)
      .map((f) => ({ location: `${f.rel}:datasetReference.byPath.path=${f.byPath}` }));
  },

  /**
   * No theme at all renders nothing: no visuals, no page tabs, no error. A report with only a
   * `customTheme` (what Desktop writes on Save As PBIP) opens and renders, so either one passes,
   * but a customTheme counts only when it names a theme: an empty one is no theme at all.
   */
  "report-requires-a-base-theme"(p) {
    const r = p.files.get("definition/report.json");
    if (!r || r.parseError) return [];
    const tc = r.parsed?.themeCollection;
    if (tc?.baseTheme) return [];
    const custom = tc?.customTheme;
    if (typeof custom?.name === "string" && custom.name.trim()) return [];
    return [{ location: custom
      ? "definition/report.json:themeCollection.customTheme.name"
      : "definition/report.json:themeCollection.baseTheme" }];
  },

  /**
   * `definition/version.json` is REQUIRED and its absence is a hard cold-open failure.
   *
   * Reproduced 2026-08-15 on Desktop 2.156.951.0 by deleting the file from a project that had
   * just opened cleanly. Desktop throws in
   *   Microsoft.PowerBI.Packaging.ExplorationSerializer.GetFileData(..., isRequired: true)
   *     -> DeserializeRootExplorationArtifactAsync
   * reporting `Error Reading StorageSection: ReportDocument`, and puts up an "Issues were found"
   * modal reading *Cannot find file 'version.json'* while the main window sits on "Untitled".
   *
   * This is a FROM-SCRATCH-ONLY trap and that is exactly why it needs a rule: every project a
   * human has ever saved out of Desktop already has the file, so it is invisible to anyone who
   * starts from someone else's `.pbip` and only bites the agent that writes a report layer from
   * nothing. The modal is opaque to UI Automation — neither its text nor its
   * "Copy details to clipboard" button is reachable — so the failure costs a cold open, a
   * screenshot and a human to read it. Detecting it from disk costs a file lookup.
   */
  "report-definition-requires-version-json"(p) {
    // Only a PBIR project has definition/report.json at all; do not fire on a legacy report.
    if (!p.files.get("definition/report.json")) return [];
    return p.files.get("definition/version.json")
      ? []
      : [{ location: "definition/version.json" }];
  },

  /**
   * Every role has a declared maximum and exceeding it replaces the visual with an error.
   *
   * Read off the three capability manifests, so these are the vendor's own numbers rather than
   * anything measured here. This replaces a narrower Cards-only check that fired at four Values:
   * the real cap is ONE, so that rule passed a two-measure Cards which fails to render. A row of
   * KPI tiles comes from Group, never from several measures.
   */
  "role-projection-count-within-visual-maximum"(p) {
    const MAX = {
      [ZEBRA.tables]: { Group: 4, Values: 21, PreviousYear: 1, Plan: 3, Forecast: 3,
        Tooltips: 5, Comments: 2, CategoryClass: 4 },
      [ZEBRA.charts]: { Group: 2, Values: 2, PreviousYear: 1, Plan: 1, Forecast: 1,
        Tooltips: 5, Comments: 2 },
      [ZEBRA.chartsPlus]: { Group: 2, Values: 2, PreviousYear: 1, Plan: 1, Forecast: 1,
        Tooltips: 5, Comments: 2 },
      [ZEBRA.cards]: { Group: 1, Values: 1, PreviousYear: 1, Plan: 1, Forecast: 1,
        Tooltips: 5, Comments: 2, "KPI Descriptions": 2 },
    };
    const out = [];
    for (const v of p.visuals) {
      const prefix = Object.values(ZEBRA).find((z) => hasPrefix(v.visualType, z));
      if (!prefix) continue;
      for (const [role, cap] of Object.entries(MAX[prefix])) {
        const n = projections(v.parsed, role).length;
        if (n > cap) {
          out.push({ location: `${v.rel}:query.queryState.${role}`, detail: `${n} of max ${cap}` });
        }
      }
    }
    return out;
  },

  /** An absent filterContexts KEY blanks the whole visual. An empty array is fine. */
  "annotation-comment-requires-filtercontexts-key"(p) {
    const out = [];
    for (const v of p.visuals) {
      const props = obj(v.parsed, "annotationLayerSettings");
      const comments = blob(props?.annotationComments);
      if (!Array.isArray(comments)) continue;
      comments.forEach((c, i) => {
        if (c && !("filterContexts" in c)) {
          out.push({ location: `${v.rel}:annotationComments[${i}].filterContexts` });
        }
      });
    }
    return out;
  },

  /**
   * View-mode comments live in a SharePoint workbook the visual reaches through
   * `annotationLayerSettings.annotationsStorageConfig`. Only Tables+ and Charts+ read it: the
   * certified visuals declare the identical property (schema diff 2026-08-14: 432 properties,
   * zero differences) and never open the workbook, so a certified visual carrying the link looks
   * configured and shows viewers nothing. Measured before shipping: zero of 1,705 visuals in the
   * reference-template corpus set the property, so this is silent on everything shipped.
   */
  "view-mode-storage-config-requires-plus-visual"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (!isZebra(v.visualType) || isPlus(v.visualType)) continue;
      const props = obj(v.parsed, "annotationLayerSettings");
      if (props && "annotationsStorageConfig" in props) {
        out.push({ location: `${v.rel}:annotationLayerSettings.annotationsStorageConfig` });
      }
    }
    return out;
  },

  /**
   * The comment panel is where a viewer adds a comment. A storage link with the panel switched
   * OFF is a contradiction the visual accepts: existing rows still mark their data points and show
   * on hover, but nobody can write one. Fires only on an EXPLICIT `show: false` -- an absent
   * `commentBoxSettings` is the shape 73 of the 86 shipped visuals with authored comments use, so
   * absence is not a fault. Corpus: zero storage links at all, so zero hits.
   */
  "view-mode-storage-config-requires-comment-box"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (!isZebra(v.visualType)) continue;
      const layer = obj(v.parsed, "annotationLayerSettings");
      if (!layer || !("annotationsStorageConfig" in layer)) continue;
      const show = lit(obj(v.parsed, "commentBoxSettings")?.show);
      if (show === "false") {
        out.push({ location: `${v.rel}:commentBoxSettings.show` });
      }
    }
    return out;
  },

  // --- numbers or story wrong --------------------------------------------------------------

  /** A computed row lands in the grand total unless it is also excluded. */
  "computed-row-must-be-excluded-from-total"(p) {
    const out = [];
    for (const v of p.visuals) {
      // CORRECTED 2026-08-05, after this fired 20 times across 4 shipped templates.
      //
      // `skipCalculationCategories` does not change how the row RENDERS. It excludes the category
      // from the calculations the visual performs. So the fault needs the visual to actually
      // compute an aggregate over categories -- with no total there is nothing for an unskipped row
      // to corrupt, and the verified two-arm result in the held catalogue measured it with
      // `chartSettings.showGrandTotal: true` for exactly that reason.
      //
      // The corpus is unambiguous: `showGrandTotal` is set on 79 of 152 vendor Zebra Tables
      // (63 true, 16 false) with a whole family around it -- `grandTotalLabel`, `grandTotalGap`,
      // `freezeGrandTotal` -- and it is ABSENT on all 11 tables that fired. Where the vendor turns
      // a total on, their formula rows are correctly skipped. `showTotals` is NOT a substitute:
      // `Zebra BI - Working capital` carries `showTotals: 1` and the vendor's own render of that
      // page shows no total row and no total column.
      //
      // Gating this way can only produce a FALSE NEGATIVE, which AGENTS.md explicitly prefers to a
      // warning on a correct report.
      const cs = obj(v.parsed, "chartSettings");
      const computesTotal = ["showGrandTotal", "showColumnGrandTotal"].some((k) => {
        const val = cs && k in cs ? lit(cs[k]) : null;
        return val !== null && val !== "false" && val !== "0";
      });
      if (!computesTotal) continue;

      const cm = obj(v.parsed, "categoriesMetadata");
      const added = blob(cm?.addedFormulas);
      if (!Array.isArray(added) || !added.length) continue;
      const skipped = blob(cm?.skipCalculationCategories) ?? [];
      const skippedNames = new Set(skipped.map((s) => s?.category).filter(Boolean));
      for (const f of added) {
        if (f?.identity && !skippedNames.has(f.identity)) {
          out.push({ location: `${v.rel}:addedFormulas[${f.identity}]` });
        }
      }
    }
    return out;
  },

  // --- looks fine and is wrong anyway -------------------------------------------------------

  /** Colour properties are ignored unless style is Custom. */
  "colour-property-requires-style-custom"(p) {
    const GATED = ["positiveColor", "negativeColor", "neutralVarianceColor", "neutralColor",
      "markerColor", "lineColor", "axisColor", "gridlineColor", "dotChartColor",
      "highlightColor", "previousYearColor", "planColor", "forecastColor"];
    const out = [];
    for (const v of p.visuals) {
      if (!isZebra(v.visualType)) continue;
      for (const name of ["designSettings", "design"]) {
        const d = obj(v.parsed, name);
        if (!d) continue;
        const setColours = GATED.filter((k) => k in d);
        if (setColours.length && lit(d.style) !== "4") {
          out.push({ location: `${v.rel}:${name}.style (${setColours.length} colour(s) set)` });
        }
      }
    }
    return out;
  },

  /** A textbox shorter than its font needs clips text to fragments. */
  "textbox-height-below-font-floor"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (v.visualType !== "textbox") continue;
      const h = v.parsed?.position?.height;
      if (typeof h !== "number") continue;
      const paragraphs = v.parsed?.visual?.visualContainerObjects?.general
        ?? v.parsed?.visual?.objects?.general;
      const sizes = JSON.stringify(paragraphs ?? {}).match(/"fontSize"\s*:\s*"?(\d+(?:\.\d+)?)/g) ?? [];
      const pt = Math.max(0, ...sizes.map((s) => parseFloat(s.replace(/\D*([\d.]+)$/, "$1"))));
      // MEASURED 2026-09-06, replacing the derived `pt * 1.733 + 16`.
      //
      // History, because the shape of the mistake matters. On 2026-08-05 the floor was lowered to
      // `pt * 1.333` because the derived one fired on 118 of the 263 sized textboxes in the 20
      // shipped templates -- 45%. That lowering was reverted, correctly: it had the unstated premise
      // that all 263 render correctly, and the held catalogue records two render-confirmed clips
      // (a 9pt label at h:16 that rendered `- .` instead of `Region`; a 22pt title at h:40 that gets
      // Power BI's own scrollbar), the second of which `pt * 1.333` would have let through at 29.3px.
      // The comment that replaced it said the rule needed a render pass rather than another
      // re-derivation.
      //
      // That render pass was run. A grid of textboxes, one font size per row and height stepping
      // across the columns, each box carrying its own `pt/height` label plus `Rgyjpq` so a cut
      // descender is unmistakable; then a second grid at 2px granularity. Clean/clipped boundary:
      //   9pt 26 | 11pt 28 | 12pt 30 | 13pt 31 | 14pt 33 | 16pt 36 | 20pt 41 | 22pt 44
      // `ceil(pt * 1.45 + 12)` fits all eight. In the 2px grid every arm at or above it rendered
      // clean and every arm below it clipped, with none straddling.
      //
      // The measured floor is strictly LOWER than the derived one at every size (26 vs 31.6 at 9pt,
      // 44 vs 54.1 at 22pt), so it can only fire on a subset of what fired before -- and it still
      // catches both of the cases the 08-05 revert was defending, which this sweep re-observed as
      // genuinely clipped. Write-up: hub research/design-layer/2026-09-06-density-and-gridlines-render-lab.md
      if (pt && h < Math.ceil(pt * 1.45 + 12)) {
        out.push({ location: `${v.rel}:position.height=${h} for ${pt}pt (needs ${Math.ceil(pt * 1.45 + 12)})` });
      }
    }
    return out;
  },

  /**
   * A slicer whose header is showing needs ~22px more than one with it off, and the header is
   * showing BY DEFAULT: an absent `header.show` renders pixel-identical to `true`. Measured
   * 2026-09-06 -- Dropdown at 10pt, header showing, clipped at 24/30/43/46 and clean at 52.
   *
   * 43 is the trap. The vendor's own header-OFF median is 43.7, so it is the height most likely
   * to be copied, and it is below the floor for the state a slicer is in unless someone turned the
   * header off on purpose.
   *
   * Swept against the 408 shipped slicers before it was written: 270 header off, 24 on, 114 unset,
   * and ZERO of the 138 with the header showing sit below 52. Silent on everything the vendor ships.
   */
  "slicer-height-must-clear-its-header"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (v.visualType !== "slicer") continue;
      const h = v.parsed?.position?.height;
      if (typeof h !== "number") continue;
      // `header.show` absent === showing. Only an explicit false takes the short floor.
      const header = obj(v.parsed, "header");
      if (lit(header?.show) === "false") continue;
      // A list slicer is sized by its item count, which the file does not carry, so only the
      // dropdown -- the default mode, and the one with a fixed chrome height -- is decidable here.
      const mode = lit(obj(v.parsed, "data")?.mode);
      if (mode && mode !== "Dropdown") continue;
      if (h < 52) out.push({ location: `${v.rel}:position.height=${h} with the header showing` });
    }
    return out;
  },

  /**
   * A fixed row height below 16px overlaps a Table's data labels with its in-cell bars: every row
   * present, none readable. Measured 2026-09-06 -- 12 collides, 16 is clean. The vendor writes
   * `categorySettings.height` only at 21/24/28, and the census sweep found zero hits.
   */
  "table-fixed-row-height-must-stay-legible"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (!isTable(v.visualType)) continue;
      const cs = obj(v.parsed, "categorySettings");
      if (!cs) continue;
      // `height` is read by rowHeight 5 (Fixed) alone, so anything else is inert, not illegible.
      if (lit(cs.rowHeight) !== "5") continue;
      const px = parseFloat(lit(cs.height) ?? "");
      if (Number.isFinite(px) && px < 16) {
        out.push({ location: `${v.rel}:categorySettings.height=${px}` });
      }
    }
    return out;
  },

  /** After a Desktop save, a measure token in a title renders as its literal text. */
  "title-token-broken-by-save-bookkeeping"(p) {
    const out = [];
    for (const v of p.visuals) {
      const t = obj(v.parsed, "titleSettings") ?? obj(v.parsed, "title");
      const text = lit(t?.text);
      if (!text || !/\[[^\]]+\]/.test(text)) continue;
      const objects = v.parsed?.visual?.objects ?? {};
      if ("version" in objects && "previewSettings" in objects) {
        out.push({ location: `${v.rel}:visual.objects.version + previewSettings` });
      }
    }
    return out;
  },

  /** Tables ignore the standard sort definition and use their own sort object. */
  "table-uses-its-own-sort-object"(p) {
    return p.visuals
      .filter((v) => {
        const sd = v.parsed?.visual?.query?.sortDefinition;
        if (!isTable(v.visualType) || !sd) return false;
        // CORRECTED 2026-08-05, after this fired on 82 of 82 tables in the 20 shipped templates.
        // The rule says a table given ONLY the standard sort renders in value order "rather than
        // the order you asked for". `isDefaultSort: true` is Power BI recording the sort it chose
        // BY ITSELF, so nobody asked for an order and there is no fault to report. Every sampled
        // vendor template carries it. Without this the checker fires on the mere presence of the
        // key, which is not the rule it claims to enforce.
        return sd.isDefaultSort !== true;
      })
      .map((v) => ({ location: `${v.rel}:visual.query.sortDefinition` }));
  },

  /**
   * A table with computed rows sorted by a value column: the subtotals land among the lines they total.
   *
   * The predicate is `enc.computedRowsSortedByValue` and its comment states what counts and why.
   * Measured over every Tables and Tables+ with `addedFormulas` in the 20 shipped templates and the
   * working projects (31 tables): silent on all of them, because each writes `categorySort` 0 with
   * `chartSort` 0, `columnName` only, or no sort at all. The branch that catches a `categorySort` 0
   * with a value column and no `chartSort` rests on one Desktop render and is vacuous against the
   * templates (all certified Tables, none omits `chartSort`): a single sighting, kept narrow.
   */
  "computed-rows-sorted-by-value"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (!isTable(v.visualType)) continue;
      const cats = projections(v.parsed, "Category")
        .flatMap((x) => [x?.field?.Column?.Property, x?.field?.Hierarchy?.Hierarchy, x?.field?.HierarchyLevel?.Level, x?.nativeQueryRef, x?.displayName]);
      const hit = enc.computedRowsSortedByValue(v.parsed?.visual?.objects, cats);
      if (hit) out.push({ location: `${v.rel}:sortSettings (${hit.computedRows} computed rows)` });
    }
    return out;
  },

  /** A handful of properties accept a value and change nothing at all. */
  "property-accepts-value-and-does-nothing"(p) {
    // `chartSettings.chartLayout` was briefly removed from this list on 2026-08-05 and RESTORED the
    // same day. Removing it was wrong, and the reason is worth keeping.
    //
    // chartLayout RESTORED 2026-08-05, on review, and the revert is right. The argument for removing
    // it was that the 20 shipped templates author seven distinct values across 35 visuals, and a
    // vendor does not author seven values of a property that does nothing. That is a CENSUS, and
    // published correction 3 had already settled the question BY RENDER: all nine declared values
    // rendered and hashed, eight byte-identical to setting no chartSettings at all, only `Waterfall`
    // distinct. So `!== "Waterfall"` is exactly right and the vendor's seven values really do
    // nothing. Correction 3 also records the opposite one-pair experiment "proving" the property was
    // honoured -- both one-pair conclusions are artefacts of which pair you pick.
    //
    // Consequence for the corpus run: those 35 findings are TRUE. Noise on a correct report, not a
    // fault in it, which is a different problem needing a different fix.
    //
    // useCustomScenarioColors RESTORED the same day, and this one was a second census mistake, made
    // in the hour after the first was retracted. It was removed arguing that formatting.md's
    // caveat -- inert verdicts measured with PreviousYear and Forecast never bound are "suspect by
    // construction" -- reaches any scenario-dependent property. It does not reach this one, because
    // this one has a render: `gate-experiment-colors.charts.json` runs it as an a/b gate over
    // negativeColor and planColor and both come back `verdict: "identical"`, and CORRECTIONS.md's
    // H1 records it bisected out of Desktop's own working bag. Render beats caveat, the same way
    // render beats census.
    //
    // varianceType REMOVED, and this is the one removal that survives -- on a render, not on the
    // caveat I reached for. The 2026-07-15 encoding re-run scored `cards.card.varianceType`
    // **VERIFIED_TRUE**: it works, and the "8 values -> 1 render" verdict was an artefact of writing
    // `'1'` where Desktop writes `1D`. That is correction 8's mechanism confirmed by direct
    // measurement. A property that WORKS cannot be on a list of properties that do nothing.
    //
    // So the standing rule for this list: an entry needs a render that varied EVERY declared value,
    // with the bindings the property acts on actually bound. A census cannot put one on, a census
    // cannot take one off, and neither can a caveat.
    const INERT = [
      ["chartSettings", "chartLayout", (val) => val && val !== "Waterfall"],
      ["designSettings", "useCustomScenarioColors", () => true],
      ["grid", "compactCards", () => true],
    ];
    const out = [];
    for (const v of p.visuals) {
      if (!isZebra(v.visualType)) continue;
      for (const [objName, prop, fires] of INERT) {
        const o = obj(v.parsed, objName);
        if (o && prop in o && fires(lit(o[prop]))) {
          out.push({ location: `${v.rel}:${objName}.${prop}` });
        }
      }
    }
    return out;
  },

  // REMOVED 2026-08-05: `projection-rename-requires-displayname`, and it must not come back.
  //
  // It was the top false-positive producer twice -- 19 hits on one hand-built project (3 Aug) and
  // 122 across the 20-template corpus (5 Aug) -- and both corrections narrowed the predicate
  // rather than questioning it. The predicate cannot be narrowed enough, because the fault and the
  // ordinary shape are BYTE-IDENTICAL. Its own known-bad fixture was `queryRef:
  // "Financials.Value AC"` with `nativeQueryRef: "AC_"`. The vendor shape it fired on wrongly is
  // `queryRef: "MasterData.AC"` with `nativeQueryRef: "AC2"`. Qualified queryRef, divergent
  // nativeQueryRef, no displayName, in both. Nothing in the file separates them: the difference is
  // author intent, and Desktop generates the divergence ITSELF to keep two same-named fields apart.
  //
  // So this was never a rule. It is prose, and it ships as prose in
  // `skills/report-authoring/references/visuals.md` -- "What a projection's four keys do".
  // The fact is true and useful; a check on it is a warning on a correct report, which this file's
  // header and AGENTS.md both rank as worse than no rule at all.

  /** A table's sort must name a field that table already shows, or the whole table blanks. */
  /**
   * The design fault a reviewer catches by eye and no other check does: a native pie, donut, gauge,
   * funnel, treemap, KPI light or filled map encodes a quantity as an angle, an area or a colour,
   * which readers compare far less accurately than a length. Measured against the 20 shipped
   * templates' 1,705 visuals before it was written: ZERO hits, so it is silent on everything the
   * vendor ships. Severity `looks-fine` because the page renders; it only misleads.
   */
  "native-visual-type-is-an-anti-pattern"(p) {
    const BAD = new Set(["pieChart", "donutChart", "gauge", "funnel", "treemap", "kpi", "filledMap", "shapeMap"]);
    const out = [];
    for (const v of p.visuals) {
      const t = v.visualType ?? "";
      if (BAD.has(t)) out.push({ location: `${v.rel}:visualType=${t}`, detail: t });
    }
    return out;
  },

  "table-sort-field-must-be-projected"(p) {
    const out = [];
    for (const v of p.visuals) {
      // CORRECTED 2026-08-05. This loop had NO visual-type guard, while its sibling
      // `table-uses-its-own-sort-object` twelve lines up has one. So it judged a CARDS visual by a
      // Tables rule and reported severity `blank` -- telling the customer a table renders empty --
      // on `Zebra BI - Working capital`, a reference template. A Tables rule must only read Tables.
      if (!isTable(v.visualType)) continue;
      const sorts = v.parsed?.visual?.query?.sortDefinition?.sort;
      if (!Array.isArray(sorts)) continue;
      const shown = new Set();
      for (const well of Object.values(v.parsed?.visual?.query?.queryState ?? {})) {
        for (const pr of well?.projections ?? []) {
          if (pr?.queryRef) shown.add(pr.queryRef);
          if (pr?.nativeQueryRef) shown.add(pr.nativeQueryRef);
        }
      }
      sorts.forEach((s, i) => {
        const ref = s?.field?.Column?.Property ?? s?.field?.Measure?.Property ?? s?.queryRef;
        // Only decidable when the sort names something. An unresolvable shape is not a finding.
        if (ref && shown.size && ![...shown].some((q) => q.endsWith(ref) || ref.endsWith(q))) {
          out.push({ location: `${v.rel}:sortDefinition.sort[${i}]=${ref}` });
        }
      });
    }
    return out;
  },

  /** Every filterConfig entry needs a name. One without stops the report opening. */
  "filterconfig-entry-requires-name"(p) {
    const out = [];
    const scan = (f, where) => {
      for (const [i, e] of (f?.filters ?? []).entries()) {
        if (!e?.name) out.push({ location: `${where}:filterConfig.filters[${i}]` });
      }
    };
    for (const v of p.visuals) scan(v.parsed?.filterConfig, v.rel);
    for (const pg of p.pages) scan(pg.parsed?.filterConfig, pg.rel);
    const r = p.files.get("definition/report.json");
    if (r && !r.parseError) scan(r.parsed?.filterConfig, r.rel);
    return out;
  },

  /** A slicer's saved selection sits one level deeper than it looks: filter inside filter. */
  "slicer-selection-must-be-nested-twice"(p) {
    const out = [];
    for (const v of p.visuals) {
      const g = obj(v.parsed, "general");
      const f = g && g.filter;
      if (!f) continue;
      // Correct: { filter: { filter: { Version, From, Where } } }. Wrong: the inner keys sit
      // directly under `filter`, which renders as no selection and totals every period at once.
      const inner = f.filter ?? f;
      if (inner && ("Where" in inner || "From" in inner) && !f.filter) {
        out.push({ location: `${v.rel}:objects.general.filter` });
      }
    }
    return out;
  },

  /** A nested view object needs its full key set. Omit one and chart cells render solid black. */
  "nested-settings-object-requires-every-key"(p) {
    const REQUIRED = ["backgroundFill", "textColor", "markerStyle"];
    const out = [];
    for (const v of p.visuals) {
      const cs = blob(obj(v.parsed, "chartSettings")?.columnSettings);
      if (!cs || typeof cs !== "object") continue;
      for (const [key, col] of Object.entries(cs)) {
        const view = col?.chartView;
        if (!view || typeof view !== "object") continue;
        const missing = REQUIRED.filter((k) => !(k in view));
        if (missing.length) {
          out.push({ location: `${v.rel}:columnSettings.${key}.chartView (missing ${missing.join(", ")})` });
        }
      }
    }
    return out;
  },

  /** A card size written into the card data is accepted and then silently ignored. */
  "cards-sizing-not-settable-in-card-data"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (!isCards(v.visualType)) continue;
      const u = blob(obj(v.parsed, "customData")?.uniformData);
      if (!u) continue;
      const cardCount = u.cards && typeof u.cards === "object" ? Object.keys(u.cards).length : 0;
      if (u.globalCardSize && cardCount === 0) {
        out.push({ location: `${v.rel}:customData.uniformData.globalCardSize` });
      }
    }
    return out;
  },

  /**
   * A page pinned to one period by a page filter, with no slicer for that field, can only ever show
   * that period. The report is a snapshot pretending to be a dashboard.
   *
   * Scoped tightly so it stays quiet on correct work: only TIME-shaped column names, only a
   * PAGE-level filter (a visual-level one is a deliberate scoping choice), and it is satisfied by any
   * slicer on the SAME page bound to the SAME column. Measured across the 20 shipped templates before
   * shipping: 1 firing page out of 197, in 1 template. The vendor pairs its page filters with slicers
   * essentially always, which is the pattern this encodes.
   */
  "page-filter-on-a-time-column-with-no-slicer-for-it"(p) {
    const TIME = new Set(["Year", "Date", "Month", "Month Name", "MonthName", "Period", "Quarter",
      "FY", "Fiscal Year", "YearMonth", "Month Start", "Fiscal year", "Years"]);
    const pageOf = (rel) => {
      const m = /definition\/pages\/([^/]+)\//.exec(String(rel).replace(/\\/g, "/"));
      return m ? m[1] : null;
    };
    // which columns does a slicer offer, per page
    const sliced = new Map();
    for (const v of p.visuals) {
      if (v.visualType !== "slicer") continue;
      const pg = pageOf(v.rel);
      if (!pg) continue;
      if (!sliced.has(pg)) sliced.set(pg, new Set());
      for (const proj of projections(v.parsed, "Values")) {
        const name = proj?.field?.Column?.Property ?? proj?.nativeQueryRef;
        if (name) sliced.get(pg).add(name);
      }
    }
    const out = [];
    for (const page of p.pages ?? []) {
      if (page.parseError) continue;
      const filters = page.parsed?.filterConfig?.filters;
      if (!Array.isArray(filters)) continue;
      const pg = pageOf(page.rel);
      const have = sliced.get(pg) ?? new Set();
      for (const f of filters) {
        const col = f?.field?.Column?.Property;
        if (!col || !TIME.has(col) || have.has(col)) continue;
        out.push({ location: `${page.rel}:filterConfig (${col}, no slicer for it on this page)` });
      }
    }
    return out;
  },

  /**
   * A `visual` member written at the visual.json ROOT is a will-not-open fault: Desktop refuses the
   * report and names the property and the file. It is worth catching from the text on disk, because
   * the alternative is a ~75s launch that ends in a modal a title check cannot even see.
   *
   * Deliberately a DENYLIST of five names that unambiguously belong to `visual`, not an allowlist of
   * legal root keys: an allowlist needs the full container schema and would fire on every key
   * Microsoft adds later, which is the shape of the gate-D2 false-positive run.
   *
   * CORPUS MEASUREMENT, 2026-08-14 — read this before re-running it and reading a zero as a pass.
   * This rule and `tooltip-page-schema-too-old-for-type` CANNOT be measured against the 20 shipped
   * templates: all 20 are PBIR-**Legacy** (`Report/Layout`, no `Report/definition/pages/` tree), so
   * there are no `page.json` or `visual.json` files for either rule to read. The sweep returns zero
   * because it reads nothing, which is exactly the "beautiful zero" AGENTS.md warns about — it is not
   * evidence of silence on the reference templates.
   *
   * What was measured instead, both directions:
   *   - 24 real PBIR projects (65 pages, 334 visuals): this rule 0 findings; the tooltip rule 1, and
   *     that one is a deliberately broken probe arm. No false positives.
   *   - Positive controls in the SAME invocation, so the sweep is provably live: a real inert arm
   *     fires the tooltip rule, and a copy with `visualContainerObjects` hoisted to the container
   *     root fires this one.
   * If the corpus is ever converted to PBIR, re-run it — that is the measurement this pair still owes.
   */
  "visual-json-root-must-not-carry-a-property-that-belongs-inside-visual"(p) {
    const INSIDE = ["visualType", "query", "objects", "visualContainerObjects",
      "drillFilterOtherVisuals"];
    const out = [];
    for (const v of p.visuals ?? []) {
      if (v.parseError) continue;
      const root = v.parsed;
      if (!root || typeof root !== "object") continue;
      for (const k of INSIDE) {
        if (Object.prototype.hasOwnProperty.call(root, k)) {
          out.push({ location: `${v.rel}: "${k}" is at the root; it belongs inside "visual"` });
        }
      }
    }
    return out;
  },

  /**
   * A tooltip page needs BOTH `pageBinding.type: "Tooltip"` and a top-level `type: "Tooltip"`.
   * `pageBinding` alone registers the page as a binding target and is accepted without complaint —
   * the page then simply never opens on hover, which is invisible to every other check here.
   *
   * The usual cause is the schema reference: top-level `type` does not exist before page schema
   * `2.0.0`, and earlier versions set `additionalProperties: false`, so on `1.0.0` the property
   * cannot be written at all. Reported with the version because that is the actual fix.
   *
   * A page counts as a tooltip page if it says so itself (`pageBinding.type`) OR if any visual
   * points at it with `visualTooltip.section` — the second half catches the case where the consumer
   * was authored and the page was never marked, which renders as "the tooltip does nothing".
   */
  /**
   * An actionButton's `text` object is an array of STATE-SCOPED entries. The label value has to sit
   * in an entry carrying a `selector` (normally {id:"default"}, sometimes {id:"hover"}); an entry
   * with no selector holds state-independent properties such as `show`. A label written into a
   * selector-less entry is dropped silently -- the button renders as a bare coloured rectangle,
   * validates clean, and looks deliberate.
   *
   * Deliberately narrow. It fires ONLY when a selector-less entry carries a `text` property, which
   * is the exact authoring mistake; a button with no label at all is legitimate (icon buttons), and
   * a label under {id:"hover"} alone is authored in shipped templates, so neither of those fires.
   */
  "action-button-text-has-state-selector"(p) {
    const out = [];
    for (const v of p.visuals ?? []) {
      if (v.parseError) continue;
      const vis = v.parsed?.visual;
      if (vis?.visualType !== "actionButton") continue;
      const entries = vis?.objects?.text;
      if (!Array.isArray(entries)) continue;
      const bad = entries.some(
        (e) => e && e.properties && "text" in e.properties && !e.selector
      );
      if (bad) out.push({ location: `${v.rel}: objects.text` });
    }
    return out;
  },

  "tooltip-page-must-declare-page-schema-2-0-0-or-later"(p) {
    // section holds a page name, so unwrap the quotes only -- lit() also strips a trailing D/L/M,
    // which would corrupt a page legitimately named e.g. "TrendM".
    const section = (prop) => {
      const raw = prop?.expr?.Literal?.Value;
      if (typeof raw !== "string") return null;
      return raw.replace(/^'/, "").replace(/'$/, "");
    };
    const targeted = new Set();
    for (const v of p.visuals ?? []) {
      const vt = v.parsed?.visual?.visualContainerObjects?.visualTooltip;
      if (!Array.isArray(vt)) continue;
      for (const entry of vt) {
        const s = section(entry?.properties?.section);
        if (s && s !== "___AUTO___") targeted.add(s);
      }
    }
    const out = [];
    for (const page of p.pages ?? []) {
      if (page.parseError) continue;
      const d = page.parsed ?? {};
      const name = d.name ?? page.pageName;
      const declares = d.pageBinding?.type === "Tooltip";
      if (!declares && !targeted.has(name)) continue;
      if (d.type === "Tooltip") continue;
      const m = /\/page\/(\d+)\.(\d+)\.(\d+)\/schema\.json/.exec(String(d.$schema ?? ""));
      const why = m && Number(m[1]) < 2
        ? `page schema ${m[1]}.${m[2]}.${m[3]} cannot express top-level "type" — bump it to 2.0.0`
        : `top-level "type": "Tooltip" is missing`;
      const how = declares ? "pageBinding says Tooltip" : "a visual points at it as a canvas tooltip";
      out.push({ location: `${page.rel}: ${why} (${how})` });
    }
    return out;
  },

  /**
   * A numeric-valued enum written in word form (`'3'` instead of `3D`) is not a declared value, so
   * it is dropped in silence and the visual keeps its default. On `chartType` that means the chart
   * you asked for is not the chart you get — one report in the field set `'2'` on both charts and got the
   * default waterfall.
   *
   * The property list is a WHITELIST derived from the 20 shipped templates, not a guess: every name
   * below is 100% D-suffixed there with zero quoted exceptions (chartType 139/139, orientation
   * 160/160, categorySort and chartSort 121 each, valueChart 97, displayOptions 90, and so on).
   * Deliberately excluded, because the corpus itself uses both forms and a rule cannot assert what
   * the vendor contradicts: `fontSize` (355 D vs 37 quoted), `axisBreakPercent` (4 vs 4),
   * `areaNeutralOpacity` (1 vs 5). Geometry properties are excluded too — a quoted number may well
   * coerce there, and this rule only claims the case it can prove.
   */
  "numeric-enum-must-not-be-quoted"(p) {
    const NUMERIC_ENUMS = new Set([
      "chartType", "style", "varianceType", "axisLabelDensity", "valueChart", "relativeChart",
      "absoluteChart", "referenceDisplayType", "cardDefaultChartType", "varianceDisplayType",
      "differenceLabelType", "varianceLabelType", "categorySort", "chartSort", "sort",
      "sortReferenceChart", "showTopNChartsOptions", "multiplesAxisLabelsOptions", "gridlineStyle",
      "displayOptions", "negativeValuesFormat", "orientation", "outlineStyle", "varianceIcon",
      "categoryLabelsOptions", "differenceHighlightArrowStyle", "labelDisplayUnits",
      // Added 2026-09-06 with the density layer. Corpus: rowHeight 46 visuals, labelDensity 39
      // across its two object groups, dotChartMarkerDensity 2 -- 87 in total, every one D-form,
      // zero quoted exceptions, so adding them fires on nothing the vendor ships. They were absent
      // for the same reason `chartType` was until 2026-08-05: the list grows by whatever the
      // session in front of it happened to touch, and `chartType`'s absence is how a tester's
      // report came to set '2' on both its charts.
      "rowHeight", "labelDensity", "dotChartMarkerDensity",
    ]);
    const out = [];
    for (const v of p.visuals) {
      if (!isZebra(v.visualType)) continue;
      const objects = v.parsed?.visual?.objects;
      if (!objects || typeof objects !== "object") continue;
      for (const [objName, entries] of Object.entries(objects)) {
        if (!Array.isArray(entries)) continue;             // its own rule
        for (const entry of entries) {
          for (const [prop, val] of Object.entries(entry?.properties ?? {})) {
            if (!NUMERIC_ENUMS.has(prop)) continue;
            const raw = val?.expr?.Literal?.Value;
            if (typeof raw !== "string") continue;
            if (/^'\d+'$/.test(raw)) {
              out.push({ location: `${v.rel}:${objName}.${prop} (${raw})` });
            }
          }
        }
      }
    }
    return out;
  },

  /*
   * REJECTED 2026-08-05: "a Category-bound Cards visual needs >=264px of height".
   *
   * Written after a Cards row in a field report (Category+Group+Values+Plan, 1248x200) rendered with a
   * scrollbar, reasoning that the render-verified 264px floor for the no-Category shape must be a
   * lower bound for the taller Category-bound one. Measured before shipping, against the 20
   * shipped templates: it fired on FOUR of them, and not because of the per-card sizing blob —
   * `Cost Management` (168px), `HR analytics` (226px), `Social media dashboard` (118px) and
   * `Working capital` (118px) all bind Category on Cards with NO `uniformData` at all.
   *
   * So the premise is false: the vendor ships Category-bound Cards at 118px. Whatever produced
   * that report's scrollbar, it is not "the container is under 264". Left unimplemented rather
   * than narrowed, because a threshold that four shipped templates violate is not a threshold.
   * The shape guidance (a series per tile is small multiples, not Cards) stands on its own and
   * needs no rule.
   */

  /*
   * REJECTED: "a textbox containing a year, month or period token hardcodes a data value".
   *
   * The guidance behind it is sound and ships as prose: a dashboard is read after the reader has
   * moved the slicers, so text stating a value goes stale silently. The natural rule is to flag a
   * textbox whose text carries a year (19xx/20xx), a month name, or Q1..Q4 / YTD / MTD / FY.
   *
   * Measured before shipping, over the 263 textbox visuals in the 20 shipped templates: 11 hits,
   * and ALL ELEVEN are false positives. Nine are the footer "(c)2024 Zebra BI" / "(c)2025 Zebra BI".
   * Two are page titles describing the report's STRUCTURE, not its data -- "MTD vs YTD vs Full-Year
   * with Forecasts" and " MTD, YTD & Full Year". Zero true positives.
   *
   * A year in a textbox is overwhelmingly a copyright line, and a period word is overwhelmingly a
   * column-layout description. Neither goes stale. The fault we actually care about -- a title
   * reading "FY2020" on a page whose slicer can move off 2020 -- does not appear in the corpus at
   * all, so there is no positive control to narrow against either. Shipping this would put a
   * warning on nine correct reports to catch a fault we cannot yet demonstrate.
   *
   * If it is revisited: exempt anything matching a copyright mark, require the token to be a
   * SPECIFIC period rather than a period-type word (2020 or "Jan 2024" but not "YTD"), and find a
   * real positive first -- a report in the field where the title went stale. Prose only until then.
   */

  /**
   * Percent units on a measure that is already percent-formatted scales it twice, so the number
   * renders confidently a hundred times too large. The only rule here that needs the model:
   * the report says "treat this as a fraction", and only TMDL says whether it already is one.
   */
  "percent-units-on-percent-formatted-measure"(p) {
    const out = [];
    if (!p.model || !p.model.present) return out;     // no model read, no claim
    const byName = tmdl.measureIndex(p.model);
    for (const v of p.visuals) {
      if (!isTable(v.visualType)) continue;
      const units = lit(obj(v.parsed, "dataLabelSettings")?.units);
      if (units !== "P") continue;
      for (const pr of projections(v.parsed, "Values")) {
        const ref = (pr?.nativeQueryRef || pr?.queryRef || "").toLowerCase();
        const m = byName.get(ref) || byName.get(ref.split(".").pop());
        if (m && tmdl.isPercentFormat(m.formatString || "")) {
          out.push({ location: `${v.rel}:dataLabelSettings.units='P' on ${m.table}[${m.name}]` });
        }
      }
    }
    return out;
  },

  /** Inside column settings the in-cell chart switch is a number, not a boolean. */
  "column-settings-showastable-is-an-enum"(p) {
    const out = [];
    for (const v of p.visuals) {
      const cs = blob(obj(v.parsed, "chartSettings")?.columnSettings);
      if (!cs || typeof cs !== "object") continue;
      for (const [key, col] of Object.entries(cs)) {
        for (const view of ["tableView", "chartView"]) {
          const val = col?.[view]?.showAsTable;
          if (typeof val === "boolean") {
            out.push({ location: `${v.rel}:columnSettings.${key}.${view}.showAsTable` });
          }
        }
      }
    }
    return out;
  },

  // ☠️ A relationship END on a CALCULATED table whose column is declared the IMPORTED way.
  //
  // On a calculated (DATATABLE) table a column binds to the DAX output via `isNameInferred` and a
  // BRACKETED `sourceColumn: [K]`. Write the imported-table form -- `sourceColumn: K` -- and the
  // table still loads and COUNTROWS still returns, so nothing looks wrong. It only breaks when a
  // RELATIONSHIP tries to resolve that column, and then it takes the WHOLE model down at cold open:
  //
  //   Relationship 'FactsToDim' uses an invalid column ID 17.   (PFE_TM_RELATIONSHIP_END_COLUMN_INVALID)
  //
  // The message names the relationship, so the instinct is to suspect the relationship. The
  // relationship is correct; the COLUMN is. Cost two modal dialogs and two dead cold opens.
  //
  // Scoped to related columns ON PURPOSE. An unbracketed sourceColumn on an unrelated calculated
  // table is harmless and extremely common, so flagging every one of them would be noise. The
  // relationship is what makes it fatal, so the relationship is part of the rule.
  "calculated-table-column-must-bind-by-inferred-name"(p) {
    if (!p.model || !p.model.present) return [];
    const calcCols = new Map();      // "Table.Column" -> { rel, ok }
    const ends = [];                 // { rel, relName, ref }

    for (const src of p.model.sources || []) {
      const lines = src.text.split(/\r?\n/);
      let table = null, isCalc = false, colName = null, colOk = false, colSeen = false;
      const flush = () => {
        if (table && colName && colSeen) calcCols.set(`${table}.${colName}`, { rel: src.rel, ok: colOk, isCalc });
        colName = null; colOk = false; colSeen = false;
      };
      let relName = null;
      for (const raw of lines) {
        const t = raw.trim();
        let m;
        if ((m = /^table\s+'?([^'\r\n]+?)'?\s*$/.exec(t))) { flush(); table = m[1].trim(); isCalc = false; continue; }
        if (/^partition\s+.*=\s*calculated\s*$/.test(t)) {
          isCalc = true;
          // columns are usually declared BEFORE the partition, so re-stamp what we already collected
          for (const [k, v] of calcCols) if (k.startsWith(`${table}.`)) v.isCalc = true;
          continue;
        }
        if ((m = /^column\s+'?([^'\r\n=]+?)'?\s*$/.exec(t))) { flush(); colName = m[1].trim(); colSeen = true; continue; }
        if (colSeen && /^isNameInferred\b/.test(t)) { colOk = true; continue; }
        if (colSeen && /^sourceColumn:\s*\[.+\]\s*$/.test(t)) { colOk = true; continue; }
        if ((m = /^relationship\s+'?([^'\r\n]+?)'?\s*$/.exec(t))) { relName = m[1].trim(); continue; }
        if ((m = /^(?:from|to)Column:\s*'?([^'\r\n]+?)'?\s*$/.exec(t))) {
          ends.push({ rel: src.rel, relName: relName || "(unnamed)", ref: m[1].trim().replace(/'/g, "") });
        }
      }
      flush();
    }

    const out = [];
    for (const e of ends) {
      const col = calcCols.get(e.ref);
      if (col && col.isCalc && !col.ok) {
        out.push({ location: `${col.rel}:${e.ref}`,
                   detail: `relationship '${e.relName}' points at a calculated-table column that binds by source name` });
      }
    }
    return out;
  },

  // --- the TMDL grammar, from the structural tree ---------------------------------------------
  //
  // Every rule below was produced ON PURPOSE against Power BI Desktop 2.157.879.0 on 2026-09-05,
  // one variant at a time through file.reload/v1 on a base model that itself loaded clean, and
  // the quoted messages are what Desktop returned. Each is screened against 850 real .tmdl files
  // (the 20 shipped templates and every model this project has built) with zero hits. They read
  // the tree in tmdl-tree.js rather than regexes, so a fault is located on a node with a line.

  /**
   * A property name TMDL does not know on that object. Desktop: "The keyword 'isHiden' is neither
   * a property nor an object in the current context!" A typo and an invented property look alike
   * to the parser, and both stop the cold open. `discourageReportMeasures` is a real TOM property
   * that this Desktop's reader still refuses, so it is named separately.
   */
  "tmdl-property-must-exist-on-its-object"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.nodes) {
        const sch = T.SCHEMA[n.type];
        if (!sch || T.underCulture(n)) continue;
        for (const pr of n.props) {
          const k = pr.name.toLowerCase();
          if (sch.props.has(k) || sch.children.has(k)) continue;
          const detail = T.REJECTED_BY_DESKTOP.has(k)
            ? `'${pr.name}' is a Tabular Object Model property, and Power BI Desktop's TMDL reader still refuses it`
            : `'${pr.name}' is not a property of ${n.type}`;
          out.push({ location: `${s.rel}:${pr.line}:${n.type} ${n.name || ""}`.trim(), detail });
        }
        for (const c of n.children) {
          if (c.type === "ref" || c.type === "other") continue;
          if (!sch.children.has(c.type) && !T.SCHEMA[c.type] && !T.underCulture(c)) {
            out.push({ location: `${s.rel}:${c.line}:${n.type} ${n.name || ""}`.trim(),
                       detail: `'${c.typeRaw || c.type}' is not an object TMDL knows under ${n.type}` });
          }
        }
      }
    }
    return out;
  },

  /**
   * An enum property with a value outside the enum. Desktop: "Failed to convert the value 'total'
   * to the expected type AggregateFunction!" -- `int64` not `integer`, `dateTime` not `date`,
   * `sum` not `total`. Values are read case-insensitively, so only the spelling is judged.
   */
  "tmdl-enum-property-must-use-a-legal-value"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.nodes) {
        if (!T.SCHEMA[n.type] || T.underCulture(n)) continue;
        for (const pr of n.props) {
          const k = pr.name.toLowerCase();
          if (!T.ENUMS[k] || pr.delim !== ":") continue;
          const v = pr.value.replace(/^"(.*)"$/, "$1").trim().toLowerCase();
          if (!T.ENUMS[k].includes(v)) {
            out.push({ location: `${s.rel}:${pr.line}`,
                       detail: `${pr.name}: ${pr.value} -- legal values are ${T.ENUMS[k].join(", ")}` });
          }
        }
      }
    }
    return out;
  },

  /**
   * The same property twice on one object. Desktop: "Duplicated property - dataType appears more
   * then once in the current context!" The exceptions are the genuinely repeatable ones
   * (`associatedColumn`, `groupByColumn`), which the schema marks.
   */
  "tmdl-property-declared-once-per-object"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.nodes) {
        const sch = T.SCHEMA[n.type];
        if (!sch || T.underCulture(n)) continue;
        const seen = new Map();
        for (const pr of n.props) {
          const k = pr.name.toLowerCase();
          if (sch.repeatable.has(k) || k === "annotation" || k === "extendedproperty" || k === "changedproperty") continue;
          if (seen.has(k)) out.push({ location: `${s.rel}:${pr.line}`, detail: `${pr.name} already set on line ${seen.get(k)}` });
          else seen.set(k, pr.line);
        }
      }
    }
    return out;
  },

  /**
   * The same object declared twice in one collection, across files or within one. Desktop:
   * "TMDL objects cannot be merged because both declare the same property: expression /
   * 1st object: type=Measure, name='AC', path='./tables/Sales measures'". Partial declaration is
   * legal -- a table may be split over files -- so the collision is the child, not the table.
   */
  "tmdl-object-declared-once-per-parent"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    const seen = new Map();       // "table|kind|name" -> "rel:line"
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const t of s.tree.root.children) {
        if (t.type === "table") {
          for (const c of t.children) {
            if (!["measure", "column", "hierarchy", "partition", "calendar"].includes(c.type)) continue;
            const key = `${t.name.toLowerCase()}|${c.type}|${c.name.toLowerCase()}`;
            const where = `${s.rel}:${c.line}`;
            if (seen.has(key)) out.push({ location: where, detail: `${c.type} '${c.name}' of table '${t.name}' is also declared at ${seen.get(key)}` });
            else seen.set(key, where);
          }
        } else if (["relationship", "role", "perspective", "expression", "function"].includes(t.type)) {
          const key = `|${t.type}|${t.name.toLowerCase()}`;
          const where = `${s.rel}:${t.line}`;
          if (seen.has(key)) out.push({ location: where, detail: `${t.type} '${t.name}' is also declared at ${seen.get(key)}` });
          else seen.set(key, where);
        }
      }
    }
    return out;
  },

  /**
   * A relationship endpoint that names a table or column the model does not declare. Desktop:
   * "Cannot resolve all the paths while de-serializing Database. Property ToColumn of object
   * "relationship X" refers to an object which cannot be found" -- the whole project refuses to
   * open. The DAX bracket form `Calendar[Date]` fails the same way ("does not match the actual
   * path"): TMDL wants `Calendar.Date`, each part quoted only if it needs it.
   */
  "tmdl-relationship-endpoints-must-resolve"(p) {
    if (!p.model || !p.model.present) return [];
    const cols = new Set();
    let anyTable = false;
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const t of s.tree.root.children) {
        if (t.type !== "table") continue;
        anyTable = true;
        for (const c of t.children) if (c.type === "column") cols.add(`${t.name.toLowerCase()}.${c.name.toLowerCase()}`);
      }
    }
    if (!anyTable) return [];
    const out = [];
    const splitRef = (ref) => {
      const m = ref.trim().match(/^('(?:[^']|'')*'|[^.'\s][^.']*)\.('(?:[^']|'')*'|.+)$/);
      if (!m) return null;
      return { table: T.unquoteName(m[1]), column: T.unquoteName(m[2]) };
    };
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const r of s.tree.root.children) {
        if (r.type !== "relationship") continue;
        for (const end of ["fromColumn", "toColumn"]) {
          const pr = T.prop(r, end);
          if (!pr) { out.push({ location: `${s.rel}:${r.line}`, detail: `relationship '${r.name}' has no ${end}` }); continue; }
          if (/\[.+\]\s*$/.test(pr.value)) {
            out.push({ location: `${s.rel}:${pr.line}`, detail: `${end}: ${pr.value} is the DAX bracket form; TMDL wants Table.Column` });
            continue;
          }
          const ref = splitRef(pr.value);
          if (!ref) { out.push({ location: `${s.rel}:${pr.line}`, detail: `${end}: ${pr.value} is not Table.Column` }); continue; }
          if (!cols.has(`${ref.table.toLowerCase()}.${ref.column.toLowerCase()}`)) {
            out.push({ location: `${s.rel}:${pr.line}`, detail: `${end}: ${pr.value} -- no column '${ref.column}' is declared on table '${ref.table}'` });
          }
        }
      }
    }
    return out;
  },

  /**
   * A `///` description separated from its object by a blank line. Desktop: "Unexpected line
   * type: Empty!" at the blank line. The description binds to the very next line. The same
   * reader reports a ``` fence that is never closed, which swallows the rest of the file.
   */
  "tmdl-description-must-touch-its-object"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const f of s.tree.faults) {
        if (f.kind === "description-gap") out.push({ location: `${s.rel}:${f.line}`, detail: `the /// on line ${f.descLine} is followed by a blank line` });
        if (f.kind === "dangling-description") out.push({ location: `${s.rel}:${f.line}`, detail: "a /// description with no object after it" });
        if (f.kind === "unclosed-fence") out.push({ location: `${s.rel}:${f.line}`, detail: "a ``` fence that is never closed swallows the rest of the file" });
      }
    }
    return out;
  },

  /** `database.tmdl` must begin with the `database` line; a bare property fails with "Unexpected line type: Property!". */
  "tmdl-database-file-must-declare-database"(p) {
    if (!p.model || !p.model.present) return [];
    const db = (p.model.sources || []).find((s) => /(^|\/)database\.tmdl$/i.test(s.rel));
    if (!db || !db.tree) return [];
    if (db.tree.root.children.some((n) => n.type === "database")) return [];
    if (!db.text.trim()) return [];
    return [{ location: `${db.rel}:1`, detail: "the file has properties but no `database` line above them" }];
  },

  /**
   * Two objects in one collection sharing a lineageTag. Desktop: "An object with lineage-tag '...'
   * already exists in the collection." Tags are optional; when written they must be unique.
   */
  "tmdl-lineagetag-must-be-unique"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    const seen = new Map();
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.nodes) {
        const pr = T.prop(n, "lineageTag");
        if (!pr || !pr.value) continue;
        const parentKey = n.parent && n.parent.type !== "root" ? `${n.parent.type}:${(n.parent.name || "").toLowerCase()}` : "model";
        const key = `${parentKey}|${n.type}|${pr.value.toLowerCase()}`;
        if (seen.has(key)) out.push({ location: `${s.rel}:${pr.line}`, detail: `lineageTag ${pr.value} is also on ${seen.get(key)}` });
        else seen.set(key, `${s.rel}:${pr.line}`);
      }
    }
    return out;
  },

  /**
   * An object the model's compatibility level does not allow. Desktop: "The database compatibility
   * level of 1606 is below the minimal compatability level of 1702 needed for [model Model].[function
   * AddTax]." A `calendar` object also needs the Enhanced DAX Time Intelligence preview: without it
   * Desktop 2.157 says "The model contains a custom calendar. This feature is not supported."
   */
  "tmdl-feature-needs-compatibility-level"(p) {
    if (!p.model || !p.model.present) return [];
    const level = p.model.compatibilityLevel;
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.nodes) {
        const min = T.MIN_COMPAT[n.type];
        if (!min) continue;
        if (n.type === "calendar") {
          out.push({ location: `${s.rel}:${n.line}`, detail: `calendar '${n.name}' needs compatibilityLevel ${min} and the Enhanced DAX Time Intelligence preview; without the preview Desktop refuses the model outright` });
          continue;
        }
        if (level !== null && level < min) out.push({ location: `${s.rel}:${n.line}`, detail: `${n.type} '${n.name}' needs compatibilityLevel ${min}; database.tmdl says ${level}` });
      }
      if (level !== null && level < T.MIN_COMPAT.formatstringdefinition) {
        for (const n of s.tree.nodes) {
          const pr = T.prop(n, "formatStringDefinition");
          if (pr) out.push({ location: `${s.rel}:${pr.line}`, detail: `formatStringDefinition needs compatibilityLevel ${T.MIN_COMPAT.formatstringdefinition}; database.tmdl says ${level}` });
        }
      }
    }
    return out;
  },

  /**
   * A calculation group on a model without `discourageImplicitMeasures`. Desktop: "The Model
   * 'Model' property DiscourageImplicitMeasures must be set to true in order to create any
   * calculation groups." Measured 2026-09-05; the flag is a bare line in model.tmdl.
   */
  "calculation-group-requires-discourageimplicitmeasures"(p) {
    if (!p.model || !p.model.present) return [];
    let flag = false; const groups = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.root.children) {
        if (n.type === "model" && T.propBool(n, "discourageImplicitMeasures")) flag = true;
        if (n.type === "table") for (const c of n.children) if (c.type === "calculationgroup") groups.push({ location: `${s.rel}:${c.line}`, detail: `table '${n.name}' is a calculation group` });
      }
    }
    return flag ? [] : groups;
  },

  /**
   * A measure with both `formatString` and `formatStringDefinition`. Desktop: "The Measure
   * 'Sales'['AC auto'] has both FormatString property and FormatStringDefinition property
   * defined which is not supported scenario."
   */
  "measure-must-not-carry-both-formatstring-and-definition"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.nodes) {
        if (n.type !== "measure") continue;
        const a = T.prop(n, "formatString"), b = T.prop(n, "formatStringDefinition");
        if (a && b) out.push({ location: `${s.rel}:${b.line}`, detail: `measure '${n.name}' -- drop formatString (line ${a.line}) or the definition` });
      }
    }
    return out;
  },

  /**
   * `securityFilteringBehavior: bothDirections` on a relationship whose `crossFilteringBehavior`
   * is one-way. Desktop: "cannot have SecurityFilterBehavior set to BothDirections when the
   * CrossFilterBehavior is set to OneDirection."
   */
  "securityfiltering-both-requires-crossfiltering-both"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const r of s.tree.root.children) {
        if (r.type !== "relationship") continue;
        const sec = (T.propValue(r, "securityFilteringBehavior") || "").toLowerCase();
        const cross = (T.propValue(r, "crossFilteringBehavior") || "onedirection").toLowerCase();
        if (sec === "bothdirections" && cross !== "bothdirections") out.push({ location: `${s.rel}:${r.line}`, detail: `relationship '${r.name}'` });
      }
    }
    return out;
  },

  /**
   * An unquoted name containing a dot loads -- under the WRONG name. `measure AC.v2 = [AC]`
   * created a measure called `v2` (read back from TMSCHEMA_MEASURES, 2026-09-05), and every
   * report binding to `AC.v2` then fails to resolve. Quote it: `measure 'AC.v2'`.
   */
  "tmdl-name-with-a-dot-must-be-quoted"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.nodes) {
        if (!["table", "column", "measure", "hierarchy", "level", "partition", "calculationitem", "role", "perspective", "expression"].includes(n.type)) continue;
        if (n.rawName && !n.rawName.startsWith("'") && n.rawName.includes(".") && !/^[0-9a-f]{8}-/.test(n.rawName)) {
          out.push({ location: `${s.rel}:${n.line}`, detail: `${n.type} ${n.rawName} loads as '${n.rawName.split(".").pop()}'` });
        }
      }
    }
    return out;
  },

  /**
   * A measure whose DAX swallowed the line after it. `measure X =` followed by a property on the
   * next line takes that property AS the expression, and so does a multi-line body written at
   * property depth; the engine then holds the measure in error state 5 ("The syntax for
   * 'formatString' is incorrect"). Both read back from TMSCHEMA_MEASURES, 2026-09-05.
   *
   * NOT flagged: `measure X` with no `=` at all. Desktop writes exactly that for a measure created
   * and left empty in the UI (one lives in a shipped template), it loads in state 1, and it returns
   * blank -- a dead measure, not a broken model.
   */
  "measure-must-have-an-expression"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const s of p.model.sources || []) {
      if (!s.tree) continue;
      for (const n of s.tree.nodes) {
        if (n.type !== "measure" && n.type !== "calculationitem") continue;
        if (!n.hasDefault) continue;
        if (n.multiline && n.body.length === 0) out.push({ location: `${s.rel}:${n.line}`, detail: `${n.type} '${n.name}' = has nothing under it; the next property line becomes its DAX` });
      }
      // A body written at property depth swallows the property after it: `[AC] * 2` on one line
      // and `formatString: #,##0` on the next, both two tabs in, load as ONE expression and the
      // engine reports "The syntax for 'formatString' is incorrect". Read back 2026-09-05.
      for (const f of s.tree.faults) {
        if (f.kind === "property-in-body") {
          const o = f.owner.kind === "prop" ? f.owner.owner : f.owner;
          out.push({ location: `${s.rel}:${f.line}`, detail: `'${f.property}:' sits inside the DAX body of ${o.type} '${o.name}' -- indent the body one level deeper than the properties` });
        }
      }
    }
    return out;
  },

  // --- rules added 22 Nov 2026, each from a field report ---
  //
  // Every one is gated on the exact shape in the report, and every one was run over the corpus of
  // projects known to open (the 20 shipped templates and the agent-built projects that render) before
  // it was kept.

  /**
   * `KPI` is a reserved word in DAX, like `Calculations`: a table named `KPI` loads, and every
   * unquoted reference (`SELECTEDVALUE ( KPI[Name] )`) fails with "The syntax for 'KPI' is
   * incorrect", which blanks every visual that uses the measure. `'KPI'[Name]` is fine.
   *
   * Only the evidenced word, only in the column-reference position `KPI[`, and only when the model
   * declares such a table (a variable called kpi is never followed by a bracket). Lines of M (a partition written
   * `= m`, a shared expression) are skipped: there `KPI[Name]` is a record field access. Read through
   * `daxOnly`, so a comment or a string that says KPI[Name] is not code.
   */
  "dax-kpi-table-must-be-quoted"(p) {
    if (!p.model || !p.model.present) return [];
    const declares = (p.model.sources || []).some((s) => /^\s*table\s+'?KPI'?\s*$/im.test(s.text));
    if (!declares) return [];
    const out = [];
    for (const src of p.model.sources || []) {
      const lines = daxOnly(src.text);
      const m = mLineSet(src);
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i] || m.has(i)) continue;
        if (/(?<!['\w.])KPI\s*\[/i.test(lines[i])) {
          out.push({ location: `${src.rel}:${i + 1}`, detail: "the table 'KPI' is referenced without quotes; write 'KPI'[Column]" });
        }
      }
    }
    return out;
  },

  /**
   * A Zebra BI visual type used on a page must be registered in `report.json`. A type that is not
   * leaves the visual an unresolved placeholder, so the page draws without it. The AppSource visuals
   * register as a bare GUID in `publicCustomVisuals`; a visual embedded in the report or minted by
   * the organization's store registers through `resourcePackages` instead (and then
   * `publicCustomVisuals` is correctly empty), so a type found there is registered too. The check is
   * the exact type string, ignoring case. A report with no readable `report.json` is not judged.
   *
   * MEASURED 22 Nov 2026, why the registration is read from all three places: the first form of this
   * rule, "listed in `publicCustomVisuals`" alone, fires on all 20 shipped templates, 17 of which
   * leave `publicCustomVisuals` empty and register every Zebra BI visual through `resourcePackages`.
   * Every one of them opens. With the three mechanisms read, the 20 templates and 69 further working
   * projects give zero findings.
   */
  "zebra-visual-type-must-be-registered"(p) {
    const r = p.files.get("definition/report.json");
    if (!r || r.parseError || !r.parsed || typeof r.parsed !== "object") return [];
    const listed = new Set((Array.isArray(r.parsed.publicCustomVisuals) ? r.parsed.publicCustomVisuals : [])
      .filter((x) => typeof x === "string").map((x) => x.toLowerCase()));
    const packaged = JSON.stringify([r.parsed.resourcePackages ?? null, r.parsed.organizationCustomVisuals ?? null]).toLowerCase();
    const used = new Map();     // visualType -> how many visuals use it
    for (const v of p.visuals) if (isZebra(v.visualType)) used.set(v.visualType, (used.get(v.visualType) || 0) + 1);
    const missing = [...used].filter(([type]) => !listed.has(type.toLowerCase()) && !packaged.includes(type.toLowerCase()));
    if (!missing.length) return [];
    // One finding for the one fault, the registration list; the detail names every type it lacks.
    return [{ location: "definition/report.json:publicCustomVisuals",
      detail: `not registered: ${missing.map(([type, n]) => `'${type}' (${n} visual${n === 1 ? "" : "s"})`).join(", ")}; add each to publicCustomVisuals` }];
  },

  /**
   * A textbox keeps its `paragraphs` in `visual.objects.general`. Written under
   * `visualContainerObjects.general` (where the title, background and border live) it is a property
   * the container schema does not declare, and Desktop refuses the visual: "An additional property
   * 'paragraphs' was included". `textbox-height-below-font-floor` reads either place for its font
   * sizes, so the two agree on where the paragraphs are; this one says which place is wrong.
   */
  "textbox-paragraphs-must-be-in-objects"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (v.visualType !== "textbox") continue;
      const general = v.parsed?.visual?.visualContainerObjects?.general;
      if (!Array.isArray(general)) continue;
      general.forEach((e, i) => {
        const props = e && typeof e === "object" ? e.properties : null;
        if (props && typeof props === "object" && Object.prototype.hasOwnProperty.call(props, "paragraphs")) {
          out.push({ location: `${v.rel}:visualContainerObjects.general[${i}].properties.paragraphs` });
        }
      });
    }
    return out;
  },

  /**
   * Time runs along a Charts X axis. `chartSettings.showVerticalCharts: true` turns the chart on its
   * side, which puts months or years down the page. Read from the model: the Category is a column typed
   * `dateTime`, a column of a table marked `dataCategory: Time`, or a level of the `Date Hierarchy`.
   * An account, product or region category (a ranking, a cash-flow bridge) is silent, and so is a
   * report with no model to read. Only the first Category level is judged: in a drill hierarchy it
   * is the level the chart opens on, so Account then Month is a ranking with a drill.
   */
  "charts-vertical-orientation-needs-a-non-time-category"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const v of p.visuals) {
      if (!isCharts(v.visualType)) continue;
      if (lit(obj(v.parsed, "chartSettings")?.showVerticalCharts) !== "true") continue;
      const first = projections(v.parsed, "Category")[0];
      const hit = first && typeof first === "object" && fieldIsTime(p.model, first.field) ? first : null;
      if (hit) {
        const f = hit.field.Column || hit.field.HierarchyLevel;
        const what = hit.field.Column ? `${entityOf(f.Expression)}[${f.Property}]` : `${entityOf(f.Expression) || "Date Hierarchy"} ${f.Level}`;
        out.push({ location: `${v.rel}:chartSettings.showVerticalCharts`, detail: `the Category ${what} is a time field` });
      }
    }
    return out;
  },

  /**
   * A calculated table's expression is indented with tabs all the way down. Desktop refuses a body
   * that starts tab-indented and then continues with space-indented lines (rows of a DATATABLE written
   * with eight spaces under a tab-indented `source =`): "Invalid indentation was detected!" at the
   * first such line. A file indented with spaces throughout is consistent and is not judged, and the
   * rule reads only a partition written `= calculated`.
   *
   * The body is found by the characters of the leading whitespace, not by its width: a space-indented
   * row can measure the same width as `source`, which is exactly why a width test would end the body
   * before it.
   */
  "calculated-source-lines-must-be-tab-indented"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const src of p.model.sources || []) {
      if (!src.tree) continue;
      const raw = src.text.split(/\r?\n/);
      const lead = (l) => /^[\t ]*/.exec(l)[0];
      for (const n of src.tree.nodes) {
        if (n.type !== "partition" || String(n.def || "").trim().toLowerCase() !== "calculated") continue;
        for (const pr of n.props) {
          if (pr.delim !== "=" || pr.name.toLowerCase() !== "source") continue;
          // A body between ``` fences is read verbatim, indentation included, so it is not judged.
          if (pr.fenced) continue;
          const i = pr.line - 1;
          if (!lead(raw[i]).includes("\t") || lead(raw[i]).includes(" ")) continue;
          const srcTabs = lead(raw[i]).length;
          let started = false;
          for (let j = i + 1; j < raw.length; j++) {
            if (raw[j].trim() === "") continue;
            const ws = lead(raw[j]);
            if (ws.includes("\t")) {
              // A line led by a tab is body while it is deeper than `source`; otherwise it is the
              // next property or object. (A tab followed by alignment spaces still counts as tabs.)
              if ((ws.match(/\t/g) || []).length <= srcTabs) break;
              started = true;
              continue;
            }
            if (ws.length === 0) break;                         // column 0: an object
            if (ws.length < srcTabs * 4) break;                 // narrower than `source`: a property, not a row
            if (!started) break;                                // the body did not start in tabs
            out.push({ location: `${src.rel}:${j + 1}`,
              detail: `a space-indented line follows tab-indented lines in the source of partition '${n.name}'; indent every line with tabs` });
            break;
          }
        }
      }
    }
    return out;
  },

  /**
   * `sortByColumn`, a hierarchy level's `column` and `groupByColumn` take the NAME of a column of the
   * same table: bare (`MonthNumber`) or single-quoted when it needs quoting (`'Month Number'`, with
   * `''` for a quote inside). A DAX-style reference, `'Calendar'[Month Number]` or
   * `Calendar[Month Number]`, or a quote that is not a well-formed quoted name, is refused by the
   * TMDL loader and the whole model does not load: "Parsing error type - InvalidName ...
   * single-quote character in name must be escaped!". A dot outside quotes is not judged.
   *
   * Covered because the accepted form is stated in the reference and every one of the 369 uses in
   * the corpus of real models (710 .tmdl files) is a bare or a quoted name. Relationship `fromColumn` and `toColumn`
   * (which take `Table.Column`) are read by `tmdl-relationship-endpoints-must-resolve`, so they are
   * not repeated here. Not covered: a variation's `relationship`, `defaultHierarchy` and
   * `defaultColumn` (Desktop writes them on its own date tables and the reference says never author
   * them), a calendar group's `primaryColumn` / `associatedColumn` / `column`, `alternateOf`'s
   * `baseTable` / `baseColumn`, and a model's `defaultMeasure`: the corpus has no instance of those,
   * so silence on it would prove nothing.
   */
  "tmdl-column-name-property-must-be-a-plain-name"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    // Returns why a value is not a plain (bare or well-formed quoted) name, or null.
    const problem = (v) => {
      let i = 0;
      const n = v.length;
      if (v[0] === "'") {
        i = 1;
        for (;;) {
          if (i >= n) return "its quote is never closed";
          if (v[i] === "'") { if (v[i + 1] === "'") { i += 2; continue; } break; }
          i++;
        }
        const rest = v.slice(i + 1);
        if (rest === "") return null;
        return rest.startsWith("[") ? "it is a DAX reference, 'Table'[Column]" : "text follows the closing quote";
      }
      if (v[0] === "[") return "it is a bracketed reference, [Column]";
      if (/[[\]]/.test(v)) return "it is a DAX reference, Table[Column]";
      if (v.includes("'")) return "it holds a single quote that is not escaped";
      return null;
    };
    const WHERE = { column: ["sortbycolumn"], level: ["column"], relatedcolumndetails: ["groupbycolumn"] };
    for (const src of p.model.sources || []) {
      if (!src.tree) continue;
      for (const n of src.tree.nodes) {
        const names = WHERE[n.type];
        if (!names) continue;
        for (const pr of n.props) {
          if (!names.includes(pr.name.toLowerCase()) || pr.delim !== ":" || !pr.value) continue;
          const why = problem(pr.value.trim());
          if (why) out.push({ location: `${src.rel}:${pr.line}`, detail: `${pr.name}: ${pr.value.trim()} -- ${why}; write the column name alone` });
        }
      }
    }
    return out;
  },

  /**
   * `chartSettings.calculations` on a Tables or Tables+ visual is read as ONE COMPARISON PAIR PER
   * VARIANCE SLOT, by array position: each entry is split on `-` and only the first two parts are
   * kept, and an entry that names a scenario that is not bound ends the loop. So
   * `["actual-plan","actual-plan-percent","actual-previousYear","actual-previousYear-percent"]` draws
   * the plan variance in slots 1 and 2 and never the previous-year variance, with no error. Read from
   * the visual's own parser (certified Tables 8.3.0.37 and Tables+ 8.3.0.16 carry the same code).
   *
   * The slots are simulated by `tableComparisonSlots` in encoders.js, the one implementation the
   * encoder, the writers and this rule share: slot k starts as (value scenario, k-th bound reference),
   * the entries overwrite the slots they reach, and the rule fires when two DRAWN slots end up holding
   * the same pair. That
   * is the render-verified defect; an entry that merely carries a `-percent` tail but leaves every
   * drawn slot distinct is not flagged, and neither is a `-percent` entry that lands past the drawn
   * slots (a table with two scenarios draws one variance, so
   * `["actual-previousYear","actual-previousYear-percent"]` is harmless there).
   *
   * The bound references come from the roles and their projection counts in the visual's own order
   * (PreviousYear, then Plan and Forecast: Plan before Forecast when PreviousYear is bound, Forecast
   * before Plan when it is not); a role with several projections adds plan2 / plan3 and
   * forecast2 / forecast3, and no more: the visual names three measures per role, and a table with no
   * Values bound takes its value scenario from Forecast, Previous year or Plan, as the visual's own role
   * assignment does. A `calculations` value that is not a JSON array is not judged (the visual falls
   * back to its defaults).
   */
  "tables-calculations-must-name-distinct-drawn-pairs"(p) {
    const out = [];
    for (const v of p.visuals) {
      if (!isTable(v.visualType)) continue;
      const calcs = blob(obj(v.parsed, "chartSettings")?.calculations);
      if (!Array.isArray(calcs)) continue;
      const roles = {};
      for (const role of ["Values", "PreviousYear", "Plan", "Forecast"]) roles[role] = projections(v.parsed, role).length;
      // One implementation of the visual's slot logic, shared with the encoder and the writers.
      const sim = enc.tableComparisonSlots(roles, calcs);
      if (!sim.repeats.length) continue;
      out.push({ location: `${v.rel}:chartSettings.calculations`,
        detail: `the variance slots draw ${sim.slots.map((s) => s.comparison).join(", ")}`
          + (sim.missing.length ? `; ${sim.missing.join(", ")} is not drawn` : "") });
    }
    return out;
  },

  /**
   * `definition.pbir` carries the PBIR `$schema` and `"version": "4.0"`. One build wrote
   * `{ "version": "1.0", "datasetReference": ... }` with no `$schema` beside a report folder in the PBIR
   * format (a `definition/` folder of JSON files), and Desktop opened an empty Page 1 with no dialog
   * instead of its pages. What is known is the mismatch between the file and the folder, not the
   * mechanism, so the finding says only that. A `$schema` that is present is `pbir-schema-url-invalid`'s;
   * a missing `$schema` beside version 4.0 is NOT flagged (Desktop loaded those builds).
   */
  "pbir-version-must-match-the-pbir-folder-format"(p) {
    if (!p.files.has("definition/report.json")) return [];
    const out = [];
    for (const f of p.pbirFiles || []) {
      if (f.parseError || !f.parsed || typeof f.parsed !== "object") continue;
      const v = f.parsed.version;
      if (typeof v !== "string" && typeof v !== "number") continue;
      if (typeof f.parsed.$schema === "string") continue;
      const m = /^(\d+)/.exec(String(v).trim());
      if (m && Number(m[1]) < 4) {
        out.push({ location: `${f.rel}:version`,
          detail: `version is ${JSON.stringify(v)} and there is no $schema, beside a report folder in the PBIR format; write the $schema and "version": "4.0"` });
      }
    }
    return out;
  },

  /**
   * Every column a calculated table declares carries `sourceColumn: [Name]` (with `isNameInferred`).
   * Desktop: "Column 'Year' in calculated table 'Financials' is missing the SourceColumn property".
   * Judged on a `column` of a table whose partition is written `= calculated` and that has no `=` of
   * its own: a column with an expression is a calculated COLUMN, which carries its DAX and no
   * `sourceColumn`, and a column of an imported table is another rule's business.
   */
  "calculated-table-column-must-declare-sourcecolumn"(p) {
    if (!p.model || !p.model.present) return [];
    const out = [];
    for (const src of p.model.sources || []) {
      if (!src.tree) continue;
      for (const t of src.tree.nodes) {
        if (t.type !== "table") continue;
        if (!t.children.some((c) => c.type === "partition" && String(c.def || "").trim().toLowerCase() === "calculated")) continue;
        for (const c of t.children) {
          if (c.type !== "column" || c.hasDefault) continue;
          if (T.prop(c, "sourceColumn")) continue;
          out.push({ location: `${src.rel}:${c.line}`,
            detail: `column '${c.name}' of calculated table '${t.name}' has no sourceColumn; write sourceColumn: [${c.name}]` });
        }
      }
    }
    return out;
  },

  /**
   * A calculated table whose `CALENDAR ( start, end )` takes a bound straight from
   * `MIN`, `MAX`, `FIRSTDATE` or `LASTDATE` over a column of a table loaded by Power Query
   * (every partition `= m`, mode import). A Power Query table holds no rows until it is refreshed, so
   * when Desktop opens a project without its data the aggregate is blank and CALENDAR fails with
   * "The start and end date in calendar function cannot be Blank value". The failure takes the whole
   * model with it: Desktop opens an empty Untitled report with no dialog.
   *
   * Judged only when the bound, after following `VAR` names, IS the aggregate over one column, so a
   * guarded bound (`IF ( ISBLANK ( MaxD ), DATE ( ... ), MaxD )`, `COALESCE ( ... )`) is never
   * reported. Not judged, so silent: `CALENDARAUTO`, which reads the model's metadata rather than
   * rows; literal bounds; an aggregate over a calculated table (DATATABLE), which holds its rows at
   * open; and a Power Query table in DirectQuery or Dual mode, which the failure was not seen on.
   */
  "calendar-bounds-must-not-read-an-unrefreshed-power-query-table"(p) {
    if (!p.model || !p.model.present) return [];
    const sources = (p.model.sources || []).filter((s) => s.tree);
    const powerQuery = new Map();
    for (const src of sources) {
      for (const t of src.tree.nodes) {
        if (t.type !== "table" || T.underCulture(t)) continue;
        const parts = t.children.filter((c) => c.type === "partition");
        if (parts.length && parts.every((c) => String(c.def || "").trim().toLowerCase() === "m"
            && String(T.propValue(c, "mode") || "import").trim().toLowerCase() === "import")) {
          powerQuery.set(String(t.name).toLowerCase(), t.name);
        }
      }
    }
    if (!powerQuery.size) return [];
    const out = [];
    for (const src of sources) {
      for (const t of src.tree.nodes) {
        if (t.type !== "table" || T.underCulture(t)) continue;
        for (const part of t.children) {
          if (part.type !== "partition" || String(part.def || "").trim().toLowerCase() !== "calculated") continue;
          const sp = T.prop(part, "source");
          if (!sp || sp.delim !== "=") continue;
          const rawParts = [];
          if (sp.inline) rawParts.push(sp.inline);
          if (sp.value && !sp.multiline) rawParts.push(sp.value);
          for (const l of sp.body || []) rawParts.push(l);
          const b = daxOnlyAligned(rawParts.join("\n"));
          const vars = varSpans(b);
          const call = /\bCALENDAR\s*\(/gi;
          let m;
          while ((m = call.exec(b))) {
            const open = m.index + m[0].length - 1;
            const close = closeParen(b, open);
            if (close < 0) continue;
            const args = splitArgs(b, open, close);
            if (args.length !== 2) continue;
            args.forEach(([s, e], i) => {
              const agg = bareAggregate(b, s, e, vars, 0);
              if (!agg || !powerQuery.has(agg.table.toLowerCase())) return;
              const tbl = powerQuery.get(agg.table.toLowerCase());
              out.push({ location: `${src.rel}:${sp.line}`,
                detail: `the ${i === 0 ? "start" : "end"} date of CALENDAR in calculated table '${t.name}' is ${agg.text}, `
                  + `and '${tbl}' is loaded by Power Query, which holds no rows until it is refreshed: the bound is blank, `
                  + `CALENDAR fails and Desktop opens an empty Untitled report; give the bound a fallback date `
                  + `(IF ( ISBLANK ( <bound> ), DATE ( <y>, <m>, <d> ), <bound> )) or write a fixed date` });
            });
          }
        }
      }
    }
    return out;
  },

  /**
   * A column sorted (`sortByColumn`) by a calculated column whose expression reads the sorted column,
   * directly or through other calculated columns of the same table. Desktop loads the model, then
   * refuses to evaluate it: "A circular dependency was detected: T[Group], T[Group order], T[Group]";
   * every calculated table holds no data and every visual shows "Error fetching data for this visual".
   * The two edges of the loop: a calculated column cannot be evaluated before the columns its
   * expression reads, and a column sorted by another is built from that column's values.
   *
   * Judged per table, from the TMDL tree, on plain names only: a column of the same table named as
   * `T[c]` or `'T'[c]` with no space before the bracket, or a bare `[c]` when no measure anywhere in
   * the model is called c and it is not read in the row context of another table (the later arguments
   * of `FILTER ( Map, ... )` or another iterator over another table). Not judged, so silent: references across tables (RELATED, LOOKUPVALUE),
   * context transition (CALCULATE, a measure, EARLIER), a whole-table reference, calculated tables and
   * calculation groups. These may cycle as well; none was reproduced, so leaving them out costs only
   * misses. A sort column that is a data column or a calculated-table column has no expression and no
   * edge; a calculated sort column that reads another column (`Month` by `MONTH ( [Date] )`) is silent.
   * Strings, comments and descriptions are blanked first (`daxOnly`).
   */
  "tmdl-sort-column-reads-the-column-it-sorts"(p) {
    if (!p.model || !p.model.present) return [];
    const key = (s) => String(s).toLowerCase();
    const measures = new Set();
    for (const src of p.model.sources || []) {
      if (!src.tree) continue;
      for (const n of src.tree.nodes) if (n.type === "measure" && !T.underCulture(n)) measures.add(key(n.name));
    }
    const out = [];
    for (const src of p.model.sources || []) {
      if (!src.tree) continue;
      for (const t of src.tree.nodes) {
        if (t.type !== "table" || T.underCulture(t)) continue;
        const cols = new Map();
        for (const c of t.children) {
          if (c.type !== "column") continue;
          const calc = Boolean(T.expressionOf(c));
          cols.set(key(c.name), { name: c.name, calc, dax: calc ? nodeDax(c) : "", sortBy: T.propValue(c, "sortByColumn") });
        }
        // The columns of this table that an expression reads, by lowercase name.
        const reads = (c) => {
          const found = new Set();
          const elsewhere = otherRowContexts(c.dax, t.name);
          const re = /(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_]*))?\[((?:[^\]]|\]\])+)\]/g;
          let m;
          while ((m = re.exec(c.dax))) {
            const col = key(m[3].replace(/\]\]/g, "]"));
            const table = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2];
            if (table !== undefined) { if (key(table) === key(t.name)) found.add(col); continue; }
            // A bare [c]: a space after a table name still qualifies it, and a measure of that name is a measure.
            const before = c.dax.slice(0, m.index).replace(/\s+$/, "");
            const word = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(before);
            if (before.endsWith("'") || (word && !/^(?:return|not|in|and|or)$/i.test(word[1]))) continue;
            // Inside FILTER ( Map, ... ) or another iterator over another table, a bare [c] is that table's.
            if (elsewhere.some(([a, b]) => m.index >= a && m.index < b)) continue;
            if (!measures.has(col)) found.add(col);
          }
          return found;
        };
        for (const [aKey, a] of cols) {
          const raw = a.sortBy && a.sortBy.trim();
          if (!raw || /[[\]]/.test(raw.replace(/^'(?:[^']|'')*'$/, ""))) continue;   // a DAX reference is another rule's
          const bKey = key(T.unquoteName(raw));
          const b = cols.get(bKey);
          if (!b || !b.calc || bKey === aKey) continue;
          const seen = new Set();
          const stack = [bKey];
          let reader = null;
          while (stack.length && !reader) {
            const k = stack.pop();
            if (seen.has(k)) continue;
            seen.add(k);
            const c = cols.get(k);
            if (!c || !c.calc) continue;
            for (const r of reads(c)) { if (r === aKey) { reader = c; break; } stack.push(r); }
          }
          if (reader) out.push({ location: `${src.rel}:column ${a.name} (sortByColumn ${b.name}; ${reader.name} reads ${a.name})` });
        }
      }
    }
    return out;
  },

  /**
   * A slicer whose saved selection names a text value that its column cannot hold, decided only where
   * the files fix the column's values. Power BI applies the filter as written: no row matches, every
   * measure is blank, and a Tables+ or Charts+ visual with `suppressNulls` draws an empty frame while
   * the dropdown still shows the missing value as selected. The way in is a month spelled differently
   * from the model: `"Month", FORMAT ( [Date], "mmm" )` holds `Sep`, the slicer selects `September`.
   *
   * What is decidable, and nothing else is judged:
   *   - the report's own model (the one its definition.pbir points at) has an explicit English
   *     `culture:`; the names FORMAT produces depend on it, and a model with no culture takes the
   *     machine's. The abbreviated forms (`mmm`, `ddd`) are judged for `en` and `en-US` only, because
   *     other English cultures spell some of them differently (September is `Sept` in en-GB);
   *     the spelled-out forms (`mmmm`, `dddd`) are the same in every English culture;
   *   - a table whose only partition is `calculated` and whose whole source is `ADDCOLUMNS` over
   *     `CALENDAR` or `CALENDARAUTO`, the column defined as `FORMAT ( [Date], "<fmt>" )` with `<fmt>`
   *     exactly mmm, mmmm, ddd or dddd (any case) and no third argument, and the model column bound to
   *     it by `sourceColumn: [Name]` a plain string column with no expression of its own. Another
   *     format string, a concatenation around the call or a different source is never judged;
   *   - a slicer (`visualType: slicer`) whose `general.filter.filter` holds a `Where` of `In` over that
   *     column and a string literal. `Not In`, flat-nested selections, filter-pane filters and
   *     non-string literals are not judged. Text is compared as Power BI compares it, without case
   *     (`'sep'` is `Sep`), and a literal that matches once its surrounding spaces are trimmed is
   *     not fired on, because the files do not say whether the filter trims.
   * A column's values the files cannot fix (an M or imported table, any other expression) stay unjudged.
   */
  "slicer-selection-is-not-a-value-of-its-column"(p) {
    if (!p.model || !p.model.present) return [];
    const key = (s) => String(s).trim().toLowerCase();
    const sources = p.model.sources || [];
    // The model this report points at, not merely the first one found beside it.
    const target = (p.pbirFiles || []).map((f) => String(f.byPath || "").split(/[\\/]/).filter(Boolean).pop())
      .filter(Boolean);
    const modelDir = sources.length ? sources[0].rel.split("/")[0] : null;
    if (!modelDir || target.length !== 1 || key(target[0]) !== key(modelDir)) return [];
    let culture = null;
    for (const src of sources) {
      if (!src.tree) continue;
      for (const n of src.tree.nodes) if (n.type === "model") culture = T.propValue(n, "culture");
    }
    if (!culture) return [];
    culture = T.unquoteName(culture).toLowerCase();
    if (culture !== "en" && !culture.startsWith("en-")) return [];
    const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const DAYS_FULL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const SETS = { mmm: MONTHS, mmmm: FULL, ddd: DAYS, dddd: DAYS_FULL };
    const us = culture === "en" || culture === "en-us";
    // table.column (the model's own names, lowercase) -> the closed set of values it holds
    const closed = new Map();
    for (const src of sources) {
      if (!src.tree) continue;
      for (const t of src.tree.nodes) {
        if (t.type !== "table" || T.underCulture(t)) continue;
        const parts = t.children.filter((c) => c.type === "partition");
        if (parts.length !== 1 || String(parts[0].def || "").trim().toLowerCase() !== "calculated") continue;
        const sp = T.prop(parts[0], "source");
        if (!sp || sp.delim !== "=") continue;
        const rawParts = [];
        if (sp.inline) rawParts.push(sp.inline);
        if (sp.value && !sp.multiline) rawParts.push(sp.value);
        for (const l of sp.body || []) rawParts.push(l);
        const raw = rawParts.join("\n");
        const defined = formatColumns(daxOnlyAligned(raw), raw, 0, raw.length);
        if (!defined) continue;
        const dup = new Set();
        const seen = new Set();
        for (const d of defined) { if (seen.has(key(d.name))) dup.add(key(d.name)); seen.add(key(d.name)); }
        for (const d of defined) {
          const values = SETS[d.fmt];
          if (!values || dup.has(key(d.name)) || (!us && (d.fmt === "mmm" || d.fmt === "ddd"))) continue;
          for (const c of t.children) {
            if (c.type !== "column" || T.expressionOf(c)) continue;
            const sc = T.propValue(c, "sourceColumn");
            const dt = T.propValue(c, "dataType");
            if (!sc || key(sc.replace(/^\[|\]$/g, "")) !== key(d.name)) continue;
            if (dt && key(dt) !== "string") continue;
            closed.set(`${key(t.name)}\u0000${key(c.name)}`, { table: t.name, column: c.name, values: new Set(values.map(key)) });
          }
        }
      }
    }
    if (!closed.size) return [];
    const out = [];
    for (const v of p.visuals || []) {
      if (v.visualType !== "slicer" || v.parseError) continue;
      const f = obj(v.parsed, "general")?.filter?.filter;
      if (!f || typeof f !== "object" || !Array.isArray(f.Where)) continue;
      const alias = new Map();
      for (const s of Array.isArray(f.From) ? f.From : []) {
        if (s && typeof s.Name === "string" && typeof s.Entity === "string" && (s.Type === undefined || s.Type === 0)) alias.set(s.Name, s.Entity);
      }
      for (const w of f.Where) {
        const inn = w?.Condition?.In;
        if (!inn || !Array.isArray(inn.Expressions) || !Array.isArray(inn.Values)) continue;
        inn.Expressions.forEach((ex, i) => {
          const ref = ex?.Column;
          const src = ref?.Expression?.SourceRef;
          const entity = src && (src.Source !== undefined ? alias.get(src.Source) : src.Entity);
          if (!entity || typeof ref.Property !== "string") return;
          const col = closed.get(`${key(entity)}\u0000${key(ref.Property)}`);
          if (!col) return;
          for (const row of inn.Values) {
            const raw = Array.isArray(row) ? row[i]?.Literal?.Value : undefined;
            const m = typeof raw === "string" ? /^'([\s\S]*)'$/.exec(raw) : null;
            if (!m) continue;
            const value = m[1].replace(/''/g, "'");
            if (col.values.has(key(value))) continue;
            out.push({ location: `${v.rel}:objects.general.filter (${col.table}.${col.column} = '${value}')` });
          }
        });
      }
    }
    return out;
  },

  // --- added 6 Dec 2026: bindings, pages, query groups, project identity ---------------------------

  /**
   * A projection names a table, column, measure or hierarchy level the model does not declare. Desktop
   * opens the report and the visual shows "Something's wrong with one or more fields" in place of its
   * content. Resolved the way write_project's binding check resolves a spec (project.js checkBindings):
   * table name, then column or measure name, case-insensitive. A name declared as either a column or a
   * measure counts, so a binding is only reported when the name exists nowhere in its table.
   *
   * Judged only when the report reads a local TMDL model (`byPath` resolves and tables were parsed): a
   * live connection or a model.bim project has no model here to resolve against. Report-level measures
   * from `definition/reportExtensions.json` are added to their table first. Fields that are neither a
   * plain column, a measure, an aggregated column nor a hierarchy level on a table (the auto date/time
   * variation, a visual calculation) are not judged.
   */
  "visual-field-must-exist-in-the-model"(p) {
    const index = fieldIndex(p);
    if (!index) return [];
    const resolve = (field) => missingField(index, field, new Map());
    const out = [];
    for (const v of p.visuals) {
      const qs = v.parsed?.visual?.query?.queryState;
      if (!qs || typeof qs !== "object") continue;
      for (const [role, r] of Object.entries(qs)) {
        for (const proj of Array.isArray(r?.projections) ? r.projections : []) {
          const miss = resolve(proj?.field);
          if (miss) out.push({ location: `${v.rel}:query.queryState.${role}`, detail: miss });
        }
      }
    }
    return out;
  },

  /**
   * A filter (report, page or visual) names a table, column, measure or hierarchy level the model does
   * not declare: typically one left behind by a table or column rename. Unlike a projection, a filter
   * reaches its table through the query's `From` aliases (`{Name: "c", Entity: "Sales"}` and then
   * `{SourceRef: {Source: "c"}}`), so each reference is resolved through the aliases in scope before it
   * is looked up; reading the alias as a table name is what made an earlier, unaliased draft of this rule
   * fire on reports that are correct (see the REJECTED note above
   * `measure-holder-table-must-not-be-named-measures`). An alias with no table binding in scope, a
   * subquery alias and the auto date/time variation are not judged.
   *
   * A warning, not an error: the report still opens. Same model guard as the projection rule.
   */
  "filter-field-must-exist-in-the-model"(p) {
    const index = fieldIndex(p);
    if (!index) return [];
    const out = [];
    const scan = (fc, rel) => {
      const list = Array.isArray(fc?.filters) ? fc.filters : [];
      list.forEach((f, i) => {
        if (!f || typeof f !== "object") return;
        const misses = new Set();
        const aliases = withAliases(new Map(), f.filter?.From);
        const top = missingField(index, f.field, aliases);
        if (top) misses.add(top);
        if (f.filter && typeof f.filter === "object") filterQueryMisses(index, f.filter, new Map(), misses);
        for (const m of misses) out.push({ location: `${rel}:filterConfig.filters[${i}]`, detail: m });
      });
    };
    const r = p.files.get("definition/report.json");
    if (r && !r.parseError) scan(r.parsed?.filterConfig, r.rel);
    for (const pg of p.pages) if (!pg.parseError) scan(pg.parsed?.filterConfig, pg.rel);
    for (const v of p.visuals) if (!v.parseError) scan(v.parsed?.filterConfig, v.rel);
    return out;
  },

  /**
   * `pages.json` names an `activePageName` with no page folder behind it. Desktop opens with "Your
   * report has issues that could not be resolved ... ActivePageName not found" and waits on the modal.
   * Only a missing page is judged: a page that exists but is absent from `pageOrder` is not claimed.
   */
  "active-page-must-exist"(p) {
    const f = p.files.get("definition/pages/pages.json");
    const name = f && !f.parseError ? f.parsed?.activePageName : undefined;
    if (typeof name !== "string" || !name) return [];
    if (p.pages.some((pg) => pg.pageName === name)) return [];
    return [{ location: `definition/pages/pages.json:activePageName=${name}`,
      detail: p.declaredPages.length ? `set it to '${p.declaredPages.find((n) => p.pages.some((pg) => pg.pageName === n)) ?? p.declaredPages[0]}'` : undefined }];
  },

  /**
   * An expression or partition says `queryGroup: X` and no `queryGroup X` is declared. Desktop refuses
   * the model: "Property QueryGroup of object ... refers to an object which cannot be found"; declaring
   * the group clears it. Query groups are declared in `model.tmdl`, so a model whose files do not
   * include it is not judged.
   */
  "tmdl-query-group-must-be-declared"(p) {
    if (!p.model || !p.model.present) return [];
    const srcs = p.model.sources.filter((s) => s.tree);
    if (!srcs.some((s) => /(^|\/)model\.tmdl$/i.test(s.rel))) return [];
    const unq = (s) => { const t = String(s).trim(); return (/^'.*'$/.test(t) ? t.slice(1, -1).replace(/''/g, "'") : t).toLowerCase(); };
    const declared = new Set();
    for (const s of srcs) for (const n of s.tree.nodes) if (n.type === "querygroup") declared.add(String(n.name).toLowerCase());
    const out = [];
    for (const s of srcs) {
      for (const n of s.tree.nodes) {
        for (const pr of n.props) {
          if (pr.name.toLowerCase() !== "querygroup" || !String(pr.value || "").trim()) continue;
          if (!declared.has(unq(pr.value))) {
            out.push({ location: `${s.rel}:${pr.line}`, detail: `${n.type} '${n.name}' names queryGroup ${pr.value.trim()}, which is not declared` });
          }
        }
      }
    }
    return out;
  },

  /**
   * `.platform`'s `config.logicalId` is read as a System.Guid; a value that does not parse refuses the
   * project ("Error converting value ... to type 'System.Guid'. Path 'config.logicalId'"). Every form
   * Guid.Parse accepts passes: 32 hex digits, hyphenated, and either of those in braces or parentheses.
   * An absent `.platform` or an absent logicalId is not judged.
   */
  "platform-logical-id-must-be-a-guid"(p) {
    const H = "[0-9a-f]";
    const D = `${H}{8}-${H}{4}-${H}{4}-${H}{4}-${H}{12}`;
    const ok = new RegExp(`^(?:${H}{32}|${D}|\\{${D}\\}|\\(${D}\\)|\\{${H}{32}\\}|\\(${H}{32}\\))$`, "i");
    const out = [];
    for (const f of p.platformFiles || []) {
      if (f.parseError) continue;
      const id = f.parsed?.config?.logicalId;
      if (typeof id === "string" && !ok.test(id.trim())) {
        out.push({ location: `${f.rel}:config.logicalId`, detail: `'${id}' is not a GUID` });
      }
    }
    return out;
  },

  /**
   * A visualType one or two characters away from one of the five Zebra BI authoring types, and not
   * equal to it. A type that resolves to no visual draws an empty area with no error, and when the same
   * typo is copied into `publicCustomVisuals` the registration rule passes it. Deliberately NOT an
   * allowlist of five: template and organisational-store copies register other Zebra BI GUIDs and open,
   * and those are far more than two characters from these.
   */
  "zebra-visual-type-must-not-be-a-near-miss"(p) {
    const AUTHORING = ["ZebraBITablesBAE31B370F254F808553548EFB35BFA5", "ZebraBITablesPlus3E6085701D7B426980C3859B16327993",
      "waterfall6C9ED82ABD1F44C4A0D590CE01EB5EE7", "ZebraBIChartsPlusC3F2FD9F79054F76BD1B722E7666AC33",
      "zebraBiCards2C860CFAA9944091B75F0DBD117F20FA"];
    const dist = (a, b) => {
      if (Math.abs(a.length - b.length) > 2) return 3;
      let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
      for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = cur;
      }
      return prev[b.length];
    };
    const out = [];
    for (const v of p.visuals) {
      if (typeof v.visualType !== "string" || !v.visualType) continue;
      const t = v.visualType.replace(/_OrgStore$/i, "").toLowerCase();
      for (const g of AUTHORING) {
        const d = dist(t, g.toLowerCase());
        if (d >= 1 && d <= 2) { out.push({ location: `${v.rel}:visual.visualType`, detail: `'${v.visualType}' is ${d} character(s) from '${g}'` }); break; }
      }
    }
    return out;
  },

  /**
   * A property literal's `Value` is always a string. An encoder's `literal` is already the whole
   * `{expr:{Literal:{Value}}}`; wrapped a second time, `Value` becomes an object, the visual reads the
   * property as absent, and for comments the panel says "No comments match this view".
   */
  "literal-value-must-be-a-string"(p) {
    const out = [];
    const walk = (x, at, v) => {
      if (!x || typeof x !== "object") return;
      if (Array.isArray(x)) { x.forEach((e, i) => walk(e, `${at}[${i}]`, v)); return; }
      for (const [k, val] of Object.entries(x)) {
        if (k === "Literal" && val && typeof val === "object" && !Array.isArray(val) && "Value" in val && typeof val.Value !== "string") {
          out.push({ location: `${v.rel}:${at}.Literal.Value`, detail: `Value is ${describeValue(val.Value)}` });
          continue;
        }
        walk(val, `${at}.${k}`, v);
      }
    };
    for (const v of p.visuals) {
      walk(v.parsed?.visual?.objects, "visual.objects", v);
      walk(v.parsed?.visual?.visualContainerObjects, "visual.visualContainerObjects", v);
    }
    return out;
  },

  /**
   * A visual binds Values and a time-intelligence PreviousYear and nothing on it or around it sets a
   * period: no time field in any of its roles, no filter on a time field at visual, page or report
   * level, and no slicer on a time field on the page (or synced from another). Values then sums every
   * period in the model while the prior-year measure shifts that whole window back a year, so the two
   * cover different spans and the variance compares them.
   *
   * Narrow on purpose, because a measure can pin the period itself (`YEAR([Last data date])`) and such
   * a page is correct with no slicer. It fires only when the Values measure is a plain aggregation (SUM,
   * AVERAGE, COUNT, MIN, MAX, DISTINCTCOUNT, COUNTROWS or a SUMX over a table, reached through bare
   * measure references) or an aggregated column, and the PreviousYear measure, through the same
   * references, calls SAMEPERIODLASTYEAR, DATEADD, PARALLELPERIOD or PREVIOUSYEAR. Plan is not judged:
   * whether a plan covers fewer periods than the actuals is a fact about the data, which no file shows.
   */
  "time-comparison-needs-a-period"(p) {
    if (!p.model || !p.model.present || !p.model.tables.length) return [];
    const key = (s) => String(s).trim().toLowerCase();
    const measures = new Map();
    for (const t of p.model.tables) for (const m of t.measures) measures.set(`${key(t.name)}\u0000${key(m.name)}`, m);
    const byName = new Map();
    for (const t of p.model.tables) for (const m of t.measures) if (!byName.has(key(m.name))) byName.set(key(m.name), m);
    const daxOf = (m) => daxOnly(String(m.expression || "")).join("\n").trim();
    // Follow `= [Other]` or `= Table[Other]` to the measure that does the work.
    const follow = (m, depth = 0) => {
      const s = daxOf(m);
      const ref = /^(?:'[^']+'|[A-Za-z_][\w ]*)?\[([^\]]+)\]$/.exec(s);
      if (!ref || depth > 5) return s;
      const next = byName.get(key(ref[1]));
      return next ? follow(next, depth + 1) : s;
    };
    const measureOf = (field) => {
      const ms = field?.Measure;
      const e = ms?.Expression?.SourceRef?.Entity;
      return typeof e === "string" && typeof ms.Property === "string" ? measures.get(`${key(e)}\u0000${key(ms.Property)}`) : null;
    };
    const PLAIN = /^(?:SUM|AVERAGE|COUNT|COUNTA|MIN|MAX|DISTINCTCOUNT|COUNTROWS)\s*\(\s*(?:'[^']+'|[\w ]+)?(?:\[[^\]]+\])?\s*\)$|^SUMX\s*\(\s*(?:'[^']+'|[\w ]+)\s*,[^()]*(?:\([^()]*\)[^()]*)*\)$/i;
    const SHIFT = /\b(?:SAMEPERIODLASTYEAR|DATEADD|PARALLELPERIOD|PREVIOUSYEAR)\s*\(/i;
    // Wider than fieldIsTime on purpose, because here a time field only ever SUPPRESSES the finding: any
    // column of a calendar-like table (marked Time, or keyed on a dateTime column) and any column named
    // like a period counts, so a Month Name axis on an unmarked calendar is a time axis.
    const PERIOD_NAME = /^(?:date|year|years|month|month name|monthname|month start|quarter|period|week|day|fy|fiscal year|fiscal month|fiscal quarter|year ?month|yearmonth)$/i;
    const calendarLike = new Set(p.model.tables.filter((t) => (t.dataCategory || "").trim() === "Time"
      || t.columns.some((c) => c.isKey && /^datetime$/i.test((c.dataType || "").trim()))).map((t) => key(t.name)));
    const isTime = (field) => {
      if (fieldIsTime(p.model, field) || fieldIsTime(p.model, field?.Aggregation?.Expression)) return true;
      const col = field?.Column || field?.Aggregation?.Expression?.Column;
      const hl = field?.HierarchyLevel;
      if (hl) return calendarLike.has(key(entityOf(hl.Expression) || "")) || PERIOD_NAME.test(String(hl.Level || "").trim());
      if (!col) return false;
      return calendarLike.has(key(entityOf(col.Expression) || "")) || PERIOD_NAME.test(String(col.Property || "").trim());
    };
    const filterHasTime = (fc) => (Array.isArray(fc?.filters) ? fc.filters : []).some((f) => isTime(f?.field));
    const pageOf = (rel) => { const m = /definition\/pages\/([^/]+)\//.exec(rel); return m ? m[1] : null; };
    const report = p.files.get("definition/report.json");
    if (report && !report.parseError && filterHasTime(report.parsed?.filterConfig)) return [];
    const timeSlicer = (v) => v.visualType && /slicer/i.test(v.visualType)
      && Object.values(v.parsed?.visual?.query?.queryState || {}).some((r) => (r?.projections || []).some((x) => isTime(x?.field)));
    const slicedPages = new Set();
    let synced = false;
    for (const v of p.visuals) {
      if (!timeSlicer(v)) continue;
      slicedPages.add(pageOf(v.rel));
      if (v.parsed?.visual?.syncGroup) synced = true;
    }
    if (synced) return [];
    const out = [];
    for (const v of p.visuals) {
      const qs = v.parsed?.visual?.query?.queryState;
      if (!qs || typeof qs !== "object") continue;
      const values = projections(v.parsed, "Values"), py = projections(v.parsed, "PreviousYear");
      if (!values.length || !py.length) continue;
      if (slicedPages.has(pageOf(v.rel))) continue;
      if (Object.values(qs).some((r) => (Array.isArray(r?.projections) ? r.projections : []).some((x) => isTime(x?.field)))) continue;
      if (filterHasTime(v.parsed?.filterConfig)) continue;
      const page = p.pages.find((pg) => pg.pageName === pageOf(v.rel));
      if (!page || page.parseError || filterHasTime(page.parsed?.filterConfig)) continue;
      const plain = values.every((x) => {
        if (x?.field?.Aggregation) return true;
        const m = measureOf(x?.field);
        return Boolean(m) && PLAIN.test(follow(m).replace(/\s+/g, " "));
      });
      const shifts = py.some((x) => { const m = measureOf(x?.field); return Boolean(m) && SHIFT.test(follow(m)); });
      if (plain && shifts) out.push({ location: `${v.rel}:query.queryState.PreviousYear` });
    }
    return out;
  },

  /**
   * A Tables+ colour property written as a plain string (`"#0000ff"`) instead of the solid-colour
   * object. Tables+ then draws nothing at all: no title, no rows, a white area, and no error.
   */
  "tables-plus-colour-must-be-a-solid-object"(p) {
    return p.visuals.filter((v) => isTablesPlus(v.visualType)).flatMap((v) => plainStringColours(v));
  },

  /**
   * The same fault on any other Zebra BI visual. Those visuals were not seen to blank on it, so this
   * is a warning: the colour is not the documented form and may be ignored.
   */
  "colour-must-be-a-solid-object"(p) {
    return p.visuals.filter((v) => isZebra(v.visualType) && !isTablesPlus(v.visualType)).flatMap((v) => plainStringColours(v));
  },
};

module.exports ={ checkers, ZEBRA, isZebra, isTable, isCards, obj, lit, blob, projections };
