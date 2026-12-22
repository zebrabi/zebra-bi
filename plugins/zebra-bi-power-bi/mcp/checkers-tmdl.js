// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * Checker functions, one per rule `check`: the TMDL grammar read from the structural tree, and the rules that came from field reports.
 * checkers.js spreads this object into the one `checkers` map, in this order, and holds the
 * notes that apply to every checker. The helpers are in checkers-shared.js.
 */
const T = require("./tmdl-tree.js");
const enc = require("./encoders.js");
const {
  isZebra, isTable, isCharts, obj, lit, blob, projections, daxOnly, mLineSet, entityOf,
  fieldIsTime, nodeDax, daxOnlyAligned, otherRowContexts, formatColumns,
} = require("./checkers-shared.js");

module.exports = {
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
};
