// Copyright (c) 2026 ZEBRA BI informacijske rešitve d.d. Distributed under the terms in LICENSE-ZEBRA-AGENT-SKILLS at the repository root.
"use strict";
/**
 * Checker functions, one per rule `check`: a visual renders blank, shows wrong numbers or a wrong story, or looks fine and is wrong anyway.
 * checkers.js spreads this object into the one `checkers` map, in this order, and holds the
 * notes that apply to every checker. The helpers are in checkers-shared.js.
 */
const tmdl = require("./tmdl.js");
const enc = require("./encoders.js");
const {
  ZEBRA, hasPrefix, isZebra, isTable, isCards, isPlus, obj, lit, blob, projections,
} = require("./checkers-shared.js");

module.exports = {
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
};
