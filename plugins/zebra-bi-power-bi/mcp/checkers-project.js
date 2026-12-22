// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * Checker functions, one per rule `check`: the project will not open, a project file has the wrong shape, or the model layer is at fault.
 * checkers.js spreads this object into the one `checkers` map, in this order, and holds the
 * notes that apply to every checker. The helpers are in checkers-shared.js.
 */
const T = require("./tmdl-tree.js");
const {
  fencedLines, daxOnly, KNOWN_REPORT_SCHEMA_MAJORS, reportSchemaMajor, themesOf, partitionSources,
  describeValue,
} = require("./checkers-shared.js");

module.exports = {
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
};
