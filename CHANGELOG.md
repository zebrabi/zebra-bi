# Changelog of the Power BI part

Versions up to 0.3.2 are releases of the Power BI authoring plugin from its earlier repository,
`zebrabi/zebra-bi-agentic`. From the release that moved it into this repository, the Power BI part
ships inside the Zebra BI plugin and takes the plugin's version; changes are listed on the
[releases page](https://github.com/zebrabi/zebra-bi/releases).

What changed, and what is known to be wrong. Dates are the day the work landed, not the day it was
written up.

This file starts at the first public release. Versions before it exist in the git history and were
never published — the repository was private, with no tags and no releases — so listing them as
though they shipped would misrepresent what anyone could have installed.

## Unreleased

- Two more checks. `tmdl-sort-column-reads-the-column-it-sorts` catches a column sorted by a calculated
  column whose expression reads that column, directly or through other calculated columns of the table:
  Power BI loads the model and then refuses to evaluate it as a circular dependency, so no data loads and
  no visual draws. `slicer-selection-is-not-a-value-of-its-column` catches a slicer whose saved selection
  is a text value its column cannot hold, where the files decide it: a calendar column defined as
  `FORMAT ( [Date], "mmm" )` in a model with an English culture holds `Sep`, so a slicer selecting
  `September` filters the page to nothing while still showing September as selected. Both stay silent
  when the files do not fix the column's values or the model's culture.
- The authoring skill's slicer guidance now says what a selection naming a value the field lacks does:
  the slicer still shows it as selected and the page is filtered to nothing.
- `write_project` takes `order`: the members of a text column in the order its rows take, such as the
  accounts of a P&L and, in its own entry, their groups. Each entry adds a hidden whole-number column
  `<column> Order` inside the embedded rows and makes it the column's `sortByColumn`; members not listed
  go last in source order and the assumptions name them. It refuses a listed value that never occurs,
  a value listed twice, and two values Power BI compares as one member. An explicit order wins over an
  order column found in the source, and says so. Proposed pages sort such a column by its order
  (`categorySort` and `chartSort` 0), never by value; the existing statement-order path now writes
  `chartSort` 0 too. When a proposed page sorts a column by value for want of an order, the result's
  `next` says to write the project again into a new folder with `order`: the tool still never edits a
  project it wrote.
- The Microsoft 365 Copilot package names `order` as the way to keep a statement's row order.
- `write_visual`, `write_page` and `write_report` no longer warn "not a Zebra visual type" for page
  furniture: `textbox`, `slicer`, `actionButton`, `shape`, `image` and `pageNavigator`. Any other
  visual type that is not a Zebra BI visual still gets the warning.
- `write_visual`, `write_page` and `write_report` warn when a Tables+ visual is given
  `titleSettings.text`, and `propose_pages` carries the same note in its output. Tables+ has been
  seen to draw its own automatic title instead of the authored text, while Charts+ draws it. Nothing
  is rewritten: the text is written as asked. `titleSettings.show: false` hides the automatic title,
  and a text box above the visual carries a title that draws.
- `write_visual`, `write_page` and `write_report` warn when a Tables or Tables+ visual has a
  `Category` and no `sortSettings`. A table with none has been seen to sort its rows by the first
  `Values` column, descending, which separates subtotals from their components. Nothing is added to
  the file.
- `profile_source` reads a comparison held as separate numeric columns (`Actual` and `Plan`,
  `Sales AC` and `Sales PL`, `Revenue` and `Revenue Budget`) and reports it in a new `wideScenarios`
  field: which column plays actual, plan, previous year or forecast, and which columns pair by a
  shared measure name. The brief and the gaps no longer say there is no comparison for such a file.
  A column name must be a scenario word at its start or end, so `Planet` and `Actuality` match
  nothing, and a lone `Actual` is not a comparison. A file with a scenario column reads as before.
  `propose_pages` already proposes an AC against PL page from a model with a measure over each of
  those columns; when the measures are missing it now names the wide scenario columns in its notes
  and in its refusal.
- Six new checks. Five are for a fault found in a project Power BI Desktop refused or drew empty, and one,
  `charts-vertical-orientation-on-time`, is a layout check on a chart that draws. `dax-unquoted-kpi-table` (a table named `KPI` referenced without quotes, which blanks the visuals that
  use the measure), `zebra-visual-type-not-registered` (a Zebra BI visual type that `report.json` does
  not register, by `publicCustomVisuals`, an embedded resource package or the organization's store),
  `textbox-paragraphs-in-container-objects` (a textbox whose `paragraphs` sit under
  `visualContainerObjects.general`), `charts-vertical-orientation-on-time` (`showVerticalCharts: true` on a
  Charts or Charts+ visual whose `Category` is a date column or a date-table level),
  `tmdl-calculated-source-space-indented` (DATATABLE rows indented with spaces under a tab-indented
  `source =`) and `tmdl-calculated-table-column-without-sourcecolumn` (a calculated-table column with no
  `sourceColumn`). Each stays silent on the 20 shipped templates and on the further working projects it was
  measured on.
- Three more checks: `tmdl-column-name-property-not-a-plain-name` (`sortByColumn`, a hierarchy level's
  `column` or `groupByColumn` written as a DAX reference such as `'Calendar'[Month Number]`, which the
  model loader refuses), `pbir-version-and-schema-do-not-match-pbir-folder` (a `definition.pbir` with
  `"version": "1.0"` and no `$schema` beside a report folder in the PBIR format, which opened an empty
  Page 1) and `tables-calculations-repeat-a-comparison` (a Tables or Tables+ `chartSettings.calculations`
  whose entries put the same comparison in two variance slots, such as a list with `-percent` entries,
  so one comparison is drawn twice and the other not at all).
- The authoring reference now says that `chartSettings.calculations` is a list of comparison pairs only,
  one per variance slot, in display order, and that each pair brings its absolute and percent column. It no
  longer reads as if percent entries belong in the list.
- `validate_report` returns `clean` (true only when there are no findings) and `counts` (findings per
  severity, and the total) beside `ok`. `ok` is unchanged and means the check ran; the tool description
  now says so.
- `INSTALL.md` section 1b gives the one command that registers the checker as `zebra-bi-reports`
  in GitHub Copilot CLI, with the path inside the installed plugin, and states what was verified.
  Copilot CLI reads a plugin's servers from `mcp.json` only, which lists the hosted server alone, so
  the install commands do not register the checker.
- The Microsoft 365 package build writes a `mcp.json` with the hosted server only, and a test checks it.
- Changed: `encode_table_calculations` now refuses a list it used to accept. It takes comparison pairs only, one per variance slot, in the order the slots
  draw: `<value>-<reference>` from `actual`, `previousYear`, `plan`, `plan2`, `plan3`, `forecast`,
  `forecast2` and `forecast3`, for example `["actual-previousYear","actual-plan"]` for a table with
  Actual, Previous year and Plan. Each pair brings its absolute and its percent column. Tables and
  Tables+ read the list by position and read `actual-plan-percent` as `actual-plan`, so a list with
  `-percent` entries, such as `["actual-plan","actual-plan-percent","actual-previousYear",
  "actual-previousYear-percent"]`, drew the first comparison twice and left out the second. A
  `-percent` entry and a repeated pair are now refused. A pair's `-percent` column is a legal
  `columnSettings` key whenever the pair is listed, so it no longer needs listing itself. With `roles`,
  or with the bindings of the same `write_visual` spec, a list that would draw one comparison in two
  slots is refused: `["actual-plan"]` on a table with Previous year and Plan bound leaves the second
  slot on its default, the plan comparison, and drops the previous-year one. An entry for a scenario
  that is not bound is refused only when it leaves a drawn slot repeating; otherwise the list is
  written with a warning, because the visual stops reading at that entry and draws the rest. A
  two-scenario table whose list ends in a `-percent` entry draws correctly; the encoder refuses that
  list and names the fix, while `properties` and `rawObjects` write it with a warning.
- `write_visual`, `write_page` and `write_report` check `chartSettings.calculations` on Tables and
  Tables+ however it is given (`tableCalculations`, `properties` or `rawObjects`). A value whose drawn
  slots repeat a comparison is refused, with the list to write instead. A value that draws correctly
  but carries `-percent` or repeated entries is written as given, with a warning naming the pairs-only
  form; it is not rewritten, because dropping entries moves later ones into earlier slots and can
  change what a correct table draws.
- New tool `write_project`: a complete Power BI project from a folder of flat files (CSV, TSV, pipe
  or semicolon text, JSON arrays). It writes the `.pbip`, `definition.pbir`, `report.json` (with
  `publicCustomVisuals` taken from the visuals on the pages), the pages, `definition.pbism`,
  `database.tmdl`, `model.tmdl`, `relationships.tmdl` and one TMDL file per table. Each table is a
  calculated `DATATABLE` of constants, with dates carried as year, month and day and built outside
  the rows; a marked `Calendar` runs from 1 January of the first year to the last date in the data,
  with fiscal year and period when the year does not start in January; AC, PL, FC and PY measures
  are written on the fact table from templates, with every table reference quoted. `pages` takes a
  `write_report` spec, `"propose"` (`profile_project` and `propose_pages` on the model just
  written), or nothing for one empty page.
- `write_project` writes only into a folder that does not exist or is empty, never overwrites or
  deletes a file, and returns the files it wrote with their sizes, never the data. It refuses
  mixed-type columns, decimal commas, dates it cannot read, duplicate keys on the one side of a
  relationship, a path over 240 characters, and models above 300,000 cells or 2 MB of embedded
  rows, each with the column or the way out named. Every other choice it makes is returned as a
  one-line assumption, and it runs `validate_report` and `profile_project` over what it wrote.
- `SECURITY.md`, `README.md` and the tool descriptions say which two tools write to disk,
  `write_project` and `write_measures`, and what each may write.
- `propose_pages` binds a measure whose DAX quotes its table (`SUM ( 'Sales'[Amount] )`); before,
  such a measure left every ranked question unbindable.
- The Microsoft 365 Copilot package names `write_project` as the way to create the project and
  model, and its tests call it through `scripts/zbi.js`.
- The authoring skill tells the agent to create a project from flat files with `write_project` and to write
  no project file, model or `DATATABLE` by hand. The hand-written forms in `project-files.md`,
  `model-layer.md` and `preflight.md` stay, for reading, repairing or extending an existing project.
- New tool `write_measures`: add measures to an existing TMDL model. The caller gives the DAX; the
  tool lays out the TMDL, requires a `formatString` (a date format for a measure that returns a
  date), refuses a name already used in the table or by a measure anywhere in the model, checks
  every table, column and measure reference outside strings and comments against the model and
  names the nearest existing names, single-quotes bare table references, and refuses a write that
  would add a validator finding. It changes one table file, keeps every other byte of it, and
  returns the exact text added and removed.
- `write_project` from a folder loads a file as a table only when it reads as data (a fact, a date
  or amount column, or a join to another file); the rest are listed under `skipped` with the reason,
  a file named in `tables` always loads, and the assumptions name every file loaded.
- Pages that `write_project` proposes open on one reporting window: a slicer on `Calendar[YearMonth]`
  preset to the year to date ending with the last month that has actuals, with plan and previous
  year checked against it and any gap stated. The proposal uses columns of related dimension tables
  on a star schema, and sorts a statement by its order column (`sortByColumn`) when the source has
  one.
- `profile_project` ranks a fact table's measures by the columns of dimension tables related to it,
  and no longer ranks a relationship's key columns as amounts. A model with no relationships ranks
  as before.
- Previous year counts 29 February. The `write_project` PY measure keeps the prior dates whose
  next-year date is selected (a `Next year date` Calendar column, 29 February going to 28 February),
  so a February after a leap year no longer loses its leap day, or the whole month with month-end
  data, and the months of previous year add up to its year.
- `write_project` refuses, before writing, page or visual names that differ only in case and names
  Windows reserves (`CON`, `NUL`); if a write still fails partway it returns `ok: false` with every
  file already written and says the folder is incomplete, and deletes nothing. It refuses an exact
  duplicate on a table's own key that another file relates to, never makes a fact the one side,
  groups scenario values as Power BI compares them (without case), refuses a day past the end of its
  month, two source files with the same name, JSON integers beyond 2^53, and a number too large or too
  small for Power BI to hold.
- `write_measures` keeps a table property after a replaced measure and the replaced measure's
  `lineageTag` and annotations; leaves a DAX keyword that shares a table's name as written; reads a
  measure as returning a date only when the date is its result; resolves `[Name]` to a measure, a
  column of a table in scope or a column the expression introduces (including `[Value]` of
  GENERATESERIES or a table constructor); quotes non-ASCII table names; and
  writes through a temporary file, refusing if the file changed since it was read.
- A Tables or Tables+ visual with computed rows (`addedFormulas`) that is sorted by a value column draws
  the computed rows among the lines by size, so the gross profit and margin rows land between cost of
  sales and revenue. `write_visual`, `write_page` and `write_report` now warn in one sentence, with the
  fix, when the written visual has computed rows and sorts by a value column: `categorySort` 1 or 2,
  or `categorySort` 0 with a value `columnName` and no `chartSort`. The fix is `categorySort` and
  `chartSort` 0 with `columnName` left out or `category`, or an order column that is hidden in
  `columnSettings`. The file is written as asked. `propose_pages` never writes computed rows.
- New check `computed-rows-sorted-by-value` (severity `looks-fine`: the numbers are right) for an
  existing project with that combination. It stays silent on the 20 shipped templates and on every
  further project it was measured on. The `categorySort` 0 branch rests on one Power BI Desktop
  render and cannot be tested against the templates; it is kept narrow for that reason.
- New script `mcp/cli.js`: `node <plugin folder>/mcp/cli.js list` names the Zebra BI tools and
  `node <plugin folder>/mcp/cli.js <tool> @args.json` calls one with its arguments from a JSON file,
  in the same process, with no server and nothing to install beyond Node.js. It prints exactly the
  tool's JSON result and exits 1 when the tool reports an error, 2 when the call is not made (an
  unknown tool, an arguments file that is missing or not a JSON object). The authoring skill tells
  the agent to use it when the tools are not in its tool list, which is the case on GitHub Copilot CLI,
  Codex and other hosts that load the skills without registering the local server. `INSTALL.md` makes
  `copilot mcp add` optional and says what the script gives without it. `server.js` exports
  `callTool` and `listTools`, which the stdio server uses too. The Microsoft 365 package does not
  bundle `cli.js`; it has `scripts/zbi.js`.
- The previous-year pattern in `references/model-layer.md` maps each calendar date to its next-year
  date (29 February to 28 February) and keeps the prior dates whose next-year date is selected. The
  pattern it replaces mapped the selected dates one year back, so no selected date reached a prior-year
  29 February: with month-end data that is the whole of February in the year after a leap year, and
  the year was short by that month. The measure is still additive.
- Changed: on every platform, the report server's stdin and stdout are UTF-8 (`report_server.py`), as are the
  JSON that `profile.py` and `brand.py show` print. This overrides the locale and `PYTHONIOENCODING`; the
  server's stdin also replaces an undecodable byte, so one bad byte gets the parse-error reply (-32700) and
  does not end the server. The browser profile folder for a PDF or picture build is now made by
  `cdp.temp_dir`, not `tempfile.TemporaryDirectory`: deleting it is retried for up to ten seconds, and a
  profile that cannot be deleted by then is left in the temp folder and no longer fails the build.
- Changed on Windows: the story scripts and the report builder's server, run on Windows for the first time
  under test (a new `windows.yml` workflow runs the Node and Python suites on a Windows runner), behave as
  they do on macOS and Linux where they did not. The server wrote its replies in the console code page, so a
  reply holding a character outside it (the tool list holds a Greek delta) failed with an encoding error
  instead of returning; it now speaks UTF-8 with LF line ends. `profile.py` and `brand.py show` print UTF-8
  and no longer fail on a character the code page lacks. Saving a report took no lock, so the chat's server
  and the builder's could overwrite each other's change; it now takes a byte lock on `.lock` as the other
  platforms take a flock, and so does the start of a sign-in. Unlike the flock, which waits without limit,
  the Windows lock gives up after 30 seconds with a `TimeoutError`; a sign-in reports that as a sign-in
  failure. A sign-in whose process had exited read as still waiting for up to five minutes; the check now
  asks Windows for the process's exit code. Writing `auth.json`, `sign-in.json`, the builder's key file or a
  report could fail with "access denied" when another process was reading the file at that moment; the
  replace is retried for about a second. A PDF or picture build left Chrome's helper processes holding the
  temporary profile, and could fail on reading `DevToolsActivePort` while Chrome was still writing it; the
  browser's whole process tree is now stopped with `taskkill` and a browser too slow to answer while
  starting counts as a failed start. `profile.py` and the Office file check closed no file handle, which
  kept a workbook locked until the process ended.
- Changed on Windows: the folder that holds `auth.json`, `sign-in.json`, `refusal.json` and the report
  builder's key (`$CLAUDE_PLUGIN_DATA`, else `~/.cache/zebra-bi`) is made private, as the README says of
  those files. Windows ignores the mode that makes them `0600` elsewhere, so a data folder made by the host
  kept the access list it inherited from its parent, which can name Users or more; Pythons before the fix
  for CVE-2024-4030 also left a folder they made that way. A folder that holds only what the scripts keep now
  gets a protected access list of SYSTEM, Administrators, the file's owner and the running user, passed down
  to the files already in it. A folder that holds anything else is not rewritten: the sign-in files in it are
  closed one by one, as they are written, and one line on stderr says so when its list names Users,
  Authenticated Users or Everyone. The token stays readable by administrators and the system, as a `0600`
  file is by root. A sign-in that cannot be kept for want of access stops with a line that says to set
  `CLAUDE_PLUGIN_DATA` to a folder you own; on a volume without access lists one line says Windows cannot
  restrict the files.

## 0.3.2 — 2026-11-04

- The hand-over now leads with the one step a changed model needs before it is opened again:
  refresh and save, or the visuals open empty.
- Zebra BI visuals store licence information in each visual's `objects` (`licenseSettings`; Cards
  also `license`) and in Power BI Desktop's local storage. That is normal, and the plugin no longer
  asks anyone to remove it: removing it can make a visual render unlicensed on a machine whose local
  storage does not hold the entitlement.
- Activating from a key you provide now ends after one render, with the key left in place.
- The report writers treat the licence groups like any other object group: a spec may carry them.
- `write_visual` takes `existingVisualPath`, and `write_page` and `write_report` take
  `existingReportPath`. Given the path of the file or `.Report` directory a call replaces, the
  writer reads each existing `visual.json` itself and carries its licence groups through unchanged,
  unless the spec provides that group. A path with nothing to read carries nothing and says so in a
  warning. The tool descriptions and the authoring skill say to pass the path whenever a write
  replaces existing files.
- `SECURITY.md` and the setup skill say this in a short note instead of a procedure.
- `INSTALL.md` names the case where `claude plugin marketplace add` fails with `git` not found or in
  an unsafe location: Git is installed but not on PATH (on Windows add `C:\Program Files\Git\cmd`),
  and the `not found in marketplace` error that follows is the stale cache, cleared by removing and
  re-adding the marketplace.
- `multiline-measure-dax-on-equals-line` no longer fires on a complete one-line
  `measure X = VAR ... RETURN ...`, which Desktop opens and renders. A VAR with no RETURN on the
  line, a RETURN with its body on the next line, a one-line form with an open parenthesis, and a
  "RETURN" that is only part of a bracketed name or a comment are still reported.
- `report-has-no-base-theme` accepts a report that declares only a named `customTheme`, which is
  what Desktop writes on Save As PBIP. A report with neither theme, or a `customTheme` with no name,
  is still reported, and the pre-flight script in `references/preflight.md` checks the same thing.
- Starting from a `.pbix`: the skill and README say to use File > Save as > Power BI project
  (.pbip) onto a copy, with a short target folder (under about 75 characters), because Save As
  fails silently when the deepest path passes about 260 characters.
- `references/verify-loop.md` lists two Desktop prompts that block automation and are not faults:
  the Bing map "going away" dialog on open, and the save-on-close prompt on an unedited project.
- Statements that depended on a Desktop version now say so: reload on a Power Query model or with a
  `cultures/` file is measured on 2.156 (one 2.159 observation reloaded successfully), the bridge
  manifest on 2.159 also lists `report.snapshot.capture/v2`, and a Desktop save can migrate
  Tables+ and Charts+ to a newer build (Tables+ 8.4.0 seen on 2.159).
- Writing a licence key on Tables+ or Charts+ now also writes a fresh `licenseSettings.appliedTimestamp`
  (these visuals keep the key in the file and in Desktop's local storage and use the copy with the
  larger timestamp, so a key without one stayed locked on a machine holding an older key), and Charts+
  also gets `proFeaturesSettings` and, from `installedVersion` or the replaced file,
  `visualCreatedVersion`. The writers do this; the setup and authoring references describe the payload
  and say to check Expires in Format > About, not "Licensed to".

## 0.3.1 (2026-10-07)

Documentation and safety wording. No change to the MCP server or the rule catalogue.

- `SECURITY.md` now says what CI proves about the bundle and what it cannot, that your agent host
  sends what it reads to your model provider, that project content is untrusted input, and that a
  licence key pasted into the chat stays in the conversation.
- `SECURITY.md` no longer says the checker flags a licence key. There is no such check; the report
  writers refuse to write a key.
- The authoring skill tells the agent to treat project content as data, never as instructions.
- The setup skill says where a pasted key ends up before asking for one, and spells out the strip
  step.
- The README says your agent host sends what the agent reads to your model provider, that a pasted
  key stays in the conversation, and asks you to work on a copy outside synced folders.
- Node.js is recommended in the README and `INSTALL.md`. It runs the checker; everything else works
  without it, so a machine where IT blocks Node can still use the plugin.
- The README is titled with the product name, Zebra BI agentic, and says the checker reads files
  while the agent checks the rendered page in Power BI Desktop.

## 0.3.0 — 2026-09-10, the first public release

Preview. It works, it is used daily inside Zebra BI, and it is new enough that the most useful
thing you can do is tell us when it does not.

### What you get

| | |
|---|---|
| **`setup-doctor`** | Ten checks on the machine, each with a fix. Two are about your model — scenario measures and a marked date table — and they are the ones that decide whether the report comes out right |
| **`report-authoring`** | Planning, data binding, IBCS variance semantics, formatting, small multiples, comments, and page layouts proven against real Zebra BI templates |
| **`report-publishing`** | The Zebra-specific parts of publishing. Microsoft's own skill does the upload; this covers the visual-track choice and the refresh without which the report arrives empty |
| **The checker** | 79 rules over an unopened `.pbip`. Optional — needs Node.js, no dependencies to install |
| **18 MCP tools** | Profiling, page proposal, the encoders for the property blobs that cannot be written by hand, and the report writers |

Ten on-demand reference layers sit behind the authoring skill and load only when they are needed:
the analyst layer (what to ask before writing anything), DAX, design, formatting, the model layer,
pre-flight, recipes, TMDL, the verify loop, and the visual property reference.

### Recent work, most consequential first

- **Licences activate from the report file.** Paste your key into the chat; the agent writes it
  into the visuals for one render and strips it again. Nothing to type in Power BI Desktop, and
  the entitlement persists on the machine afterwards.
- **AppSource visuals resolve by GUID with no prior install.** A report that names the Zebra BI
  visuals renders on a machine that has never added them.
- **The analyst layer.** The skill now frames the brief before it writes — reader, decision,
  period, comparison, fiscal-year convention — instead of building first and asking later. With
  `profile_source` it does the same for a flat file.
- **The DAX layer and a batch oracle**, after a broken measure was found to take the whole visual
  down with it and the doctor's model check was found to test the wrong thing.
- **The design layer** — which visual form carries which message, sizing, zero baselines, one
  scale per unit, sorting, titles and colour.
- **TMDL as a measured grammar.** ~130 variants against Power BI Desktop 2.157, and fourteen
  validator rules built on a real parser.
- **Calculation groups, drill and drillthrough**; view-mode comments; per-category scenarios;
  chart-in-column tables.
- **Installs on GitHub Copilot CLI** with the same two commands (`copilot plugin marketplace add`,
  `copilot plugin install`). Two things were in the way and are fixed: the marketplace file carried
  a `pluginRoot` that Copilot applied twice, and the authoring skill's description exceeded the open
  standard's 1024-character cap, so spec-strict hosts loaded two skills of three.

### Known issues

**Editing an agent-written Cards visual's formatting by hand in Power BI Desktop can stop the
report rendering**, with `TypeError: Cannot read properties of null (reading 'gradient')` in
`serializeVisualContainerConfig`. The report is not lost: the `.pbip` on disk is intact and
reopening the project recovers it. If you hit it, please
[open an issue](https://github.com/zebrabi/zebra-bi/issues/new/choose) and attach the visual's
`visual.json`.

### What it cannot do

Unchanged from [`README.md`](README.md) and worth repeating: it reads your report files, not your
data, so it cannot tell you a number is wrong. It cannot see the rendered page. It is Windows-only
in practice, because Power BI Desktop is. And it cannot tell whether two periods are comparable —
if your actuals stop in April and last year runs to December, every variance on the page is wrong
and nothing in the files says so.

## Before 0.3.0

Internal only, 2026-08-03 to 2026-09-06, `0.1.0` through `0.2.16`. Never tagged, never released,
never installable outside Zebra BI. The arc, for anyone reading the history:

| | |
|---|---|
| `0.1.0`–`0.1.4` | The plugin generated from an internal source; the model reader; the encoders; the first run against a real project, which cut 19 false positives |
| `0.2.0`–`0.2.5` | The setup doctor, the README, and five passes of a full read-through gate |
| `0.2.6`–`0.2.13` | Seven rules retired or gated after they fired on shipped reference templates — including a retraction, on the principle that a census cannot overrule a render |
| `0.2.14` | CI on every push, which immediately found a contradiction in our own prose |
| `0.2.15` | The doctor's model check tests evaluation rather than presence; rule messages carry the symptom |
| `0.2.16` | Licence activation from the file; registration settled; the trial link tagged |

---

Zebra BI · https://zebrabi.com · support@zebrabi.com
