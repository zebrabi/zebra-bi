<!-- Summary: Author and verify a report entirely in the Power BI service with no Desktop, from macOS or any OS: publish over REST, refresh, check numbers with executeQueries, check the render and read the drawn values in a signed-in headless browser, change an item already published, the Fabric CLI on a managed Windows machine, and what that does and does not prove. -->
# Verifying in the Power BI service, with no Desktop

Read this when Power BI Desktop is not available (macOS, Linux, a Windows machine without it) or
when the report is going to the service anyway. The service is then the renderer. A complete
report has been built this way on macOS: TMDL and PBIR written as text, `validate_report` clean,
model and report published over the Fabric REST API, a Direct Lake model refreshed, numbers checked
by DAX against the published model, and every page screenshotted headless in the service. Nothing
on that route needed Windows or Desktop.

Publishing to a live workspace is an outward action. Use a workspace the user names, for a scratch
copy, and confirm before the first publish. Never publish into a shared or customer workspace on
your own judgement, and delete what you created only when the user says so.

## What the route needs

| Need | Detail |
|---|---|
| A workspace | Contributor or above on it |
| A licence for that workspace | Pro or Premium Per User outside My workspace, by Microsoft's licensing rules; a Direct Lake model also needs a Fabric capacity. The route has been run end to end on a Fabric capacity only; a Pro-only or PPU-only workspace has not been tried |
| A token | For `https://api.fabric.microsoft.com` and `https://analysis.windows.net/powerbi/api`. `az account get-access-token --resource <one of those>` after `az login`, or the Fabric CLI (`fab auth login`) on a machine without the Azure CLI. Never print a token or write it to a file |
| DAX over REST | The tenant setting **Semantic Model Execute Queries REST API** (older pages call it Dataset Execute Queries REST API). The JSON `executeQueries` endpoint used below works on Pro, PPU and capacity |
| A renderer | A headless Chromium-family browser with a profile already signed in to Power BI as a user who can open the report. The plugin ships no browser script; your agent host runs the browser |

## Steps

1. **Write the files.** Model as TMDL, report as PBIR, with the plugin's writers. The report's
   `definition.pbir` points at the published model by connection, because the REST API refuses a
   `byPath` reference:

   ```json
   { "$schema": "https://developer.microsoft.com/json-schemas/fabric/item/report/definitionProperties/2.0.0/schema.json",
     "version": "4.0",
     "datasetReference": { "byConnection": { "connectionString": "semanticmodelid=<model id>" } } }
   ```

   So publish the model first and write its id in. `validate_report` reads a project in this shape,
   with the model folder beside the report folder and no `.pbip` file.
2. **Run `validate_report`** on every change, as on any other route.
3. **Publish the model, then the report.** Microsoft's report skill does this when it is installed.
   Without it the calls are two: `POST https://api.fabric.microsoft.com/v1/workspaces/{ws}/items`
   with `displayName`, `type` (`SemanticModel` or `Report`) and a `definition` whose `parts` list
   every file of the item folder by relative path, base64-encoded with `payloadType: InlineBase64`
   (add `format: TMDL` for the model); and `POST .../items/{id}/updateDefinition` with the same
   `definition` for every later change. A `202` means poll the `Location` header until the status
   is `Succeeded`.
4. **Licence.** With a key the user has given you, write it into every Zebra BI visual on every
   regeneration: the writers do it when the spec carries it, and the setup-doctor skill's
   `references/licence-and-trial.md` has the payload. Without a key the render is Free, and the
   same reference lists what a Free render cannot prove.
5. **Refresh**, as in the skill's section 3, and wait for `Completed`. Do it for a Direct Lake
   model too: the build behind this page refreshed after every publish to reframe the model on its
   tables. Microsoft documents a refresh only after a purge, and whether Direct Lake needs one
   every time has not been isolated, so refresh rather than find out from a blank page.
6. **Check the numbers by DAX.** `executeQueries` against the published model, compared with the
   source (the SQL endpoint for a Lakehouse, the file for a flat source), never with another
   visual. Query every measure the pages use once, before the render: a measure can publish cleanly
   and still fail every query, and the page shows only a generic error. When a stored measure fails
   with *"Failed to resolve name 'SYNTAXERROR'"*, run its body as a query-scoped
   `DEFINE MEASURE 'T'[m] = <body> EVALUATE ROW("x", [m])`; the engine then names the real cause.
7. **Render every page.** Open
   `https://app.powerbi.com/groups/{ws}/reports/{reportId}/{pageName}` in the signed-in headless
   browser. Set the window height to the page height: a page shorter than the window is centred,
   which reads as a blank band in the screenshot. Wait until the visuals have drawn (allow about
   half a minute on a first load), take one screenshot per page, and read each one.
8. **Read the drawn numbers, not only the picture.** A screenshot shows that something drew; the
   page says what. A Zebra BI visual draws inside its own frame, a separate document within the
   report page, so a query on the outer page does not reach it: in a headless browser attached over
   its debugging protocol, read that frame's own document, where the values are as drawn, row by row
   and column by column. Read them and compare each with the same cell from an
   `executeQueries` result for the visual's bindings (the measures grouped by the category), after
   applying the visual's display unit and decimals: with no display unit and one decimal, a drawn
   `95.0` matches a query result of `95`. This was run on Tables+ across seven pages in three
   reports, opening each page at
   `https://app.powerbi.com/reportEmbed?reportId=<id>&autoAuth=true&ctid=<tenant id>&pageName=<page>&filterPaneEnabled=false&navContentPaneEnabled=false`
   in the signed-in profile, and every drawn number matched the query. The same read also shows
   what a glance misses, such as which columns drew and which cells are empty. The frame's element
   structure belongs to the visual, so the reader is written for one visual type and does not carry
   over to another. The run was a Free render, so polarity colours, titles, units and totals were
   not covered by it. To tell a Free render apart in the frame's text, look for the footer (*"Free"*
   with *"Enter license key"*): *"Feature Limit Reached"* is also present as hidden template text
   when the visual has drawn in full.

## Changing something already published

Both changes below use `updateDefinition` on the existing item, with the same `definition` shape as
step 3.

- **A model with calculated tables.** In one run of four publishes to an existing model whose
  tables are `DATATABLE` calculated tables, the update itself recalculated the changed and the new
  tables. `executeQueries` returned the new rows after every publish, with no mismatch against the
  source files, while the refresh call was throttled (HTTP 429) each time. So a refresh that
  returns 429 after an update is not by itself a failed publish: query the data and judge by that.
  A second, smaller run agrees: two existing models updated this way answered a query before any
  refresh, where the same models had failed that query right after being created. A model published
  new needs its refresh (section 3 of the skill), so refresh a new model rather than rely on this.
  Refresh an updated one too whenever the call is accepted, and prove the data with
  `executeQueries` either way.
- **The comment workbook link on a report.** Adding the storage link to a published report worked
  as a report-only update: `getDefinition` on the report, add the literal `encode_storage_config`
  returns to the one visual's `visual.json`, then `updateDefinition` with every part except
  `.platform`. No model update, no refresh and no Desktop were involved, and the visual then
  resolved the workbook in the service. This has been seen once. A comment save by a viewer against
  a link written this way has not been tested. Check the result as a user who has not saved a
  personal view of that page; whether a saved view hides a link added later is not settled.

## The Fabric CLI on a managed Windows machine

Where the Azure CLI cannot be installed, the Fabric CLI stands in for it (the skill's "If the Azure CLI is missing").
Three things have each cost a cycle on a managed laptop:

- **A blocked executable.** Endpoint protection can refuse the `fab` program in the user `Scripts`
  folder (*"Access is denied"*) while the package itself is intact. Run it through the Python the
  package was installed into instead:
  `python -c "from fabric_cli.main import main; main()" <the same arguments>`.
- **A byte-order mark in a request body.** PowerShell 5.1 `Out-File -Encoding utf8` starts the file
  with a UTF-8 BOM, and the REST API answers `InvalidJson` ("Expecting value: line 1 column 1").
  Write request bodies as UTF-8 without a BOM, or strip a leading U+FEFF before sending; this
  applies to any tool that writes the body, not to PowerShell alone.
- **Sign-in.** `fab auth login` opens an arrow-key menu that an agent with no input stream cannot
  drive. Ask the person to run it once in their own terminal; later calls reuse the cached sign-in.
  Where the Azure CLI is available, `az account get-access-token` needs no menu.

## What to look for in the render

- **A Free footer on any Zebra BI visual**, or *"Feature Limit Reached"*: the licence step did not
  reach that visual. Go to the licence reference before judging anything else.
- **Blank visuals after every step reported success**: refresh and render again before looking
  elsewhere.
- **A row per category.** Count the categories your DAX query returns and the rows the Tables+
  draws. They must match, including a category whose only value is 0.
- **Each column-settings choice, column by column.** In the service, use chart view for Tables+
  (`chartSettings.showAsTable` false, `encode_table_columns` mode `chart`), and check that every
  column you configured (in-cell chart or none, hidden) shows the way you set it.
- **Polarity colours**, on a licensed render only.

## What you may claim

Say: *verified in the Power BI service: N pages rendered headless, M measures matched the source by
DAX*. Add *K drawn values matched the query result* only when step 8 was run. Do not say the project
opens in Desktop.

Not verified by this route, so say so in the hand-over:

- **Desktop's stricter file checks.** Desktop refuses some files the checker passes, and a project
  built this way has not been opened in Desktop.
- **Anything a screenshot cannot do**: hover, tooltips, slicer clicks, synced slicers, bookmarks,
  drill-through.
- **What another person sees.** The render is the signed-in user's; whether a viewer without their
  own Zebra BI licence sees the visuals licensed has not been tested.
- **Export, PDF, PowerPoint and subscriptions**, which need a capacity and refuse Tables+ and
  Charts+ (section 1 of the skill).
