# Zebra BI plugin

Ask your AI assistant about your business numbers and get the answer as a Zebra BI chart: actuals against plan, budget, forecast or last year, with the differences drawn the way IBCS reports show them. The plugin also tells data stories from a spreadsheet or a Power BI model, exports them as a PDF, a web page, or PowerPoint and Excel files, and authors Zebra BI reports in a Power BI project.

This folder is the whole plugin: the skills, the two MCP server entries, and the scripts the skills run. The full guide is the [repository README](https://github.com/zebrabi/zebra-bi#readme).

## What runs on your machine

- **The Power BI checker** (`mcp/`, started as `zebra-bi-reports`). A local Node.js process with no dependencies. It reads the Power BI project you point it at and makes no network calls. Two of its tools write files: one creates a new project in an empty folder, the other adds measures to one table file.
- **The story scripts** (`scripts/`). Python scripts that profile your data file and build the PDF, web page and Office files. They start Chrome, Edge or Chromium headless with a throwaway profile to draw the charts, and close it when the file is done.
- **The Power BI skills.** They have your agent run PowerShell, start Power BI Desktop and write the report files.

## What is sent

- **Chart arguments, to the Zebra BI MCP** (`https://mcp.zebrabi.com/mcp`). Each chart sends its labels, the aggregated values per scenario and its titles. Labels are your data's own names, so a chart by customer sends customer names. The source file and the rows behind the totals are never sent.
- **A sign-in token**, only to the Zebra BI MCP it was issued for and to its sign-in server.
- **A report you publish**, to your own Power BI workspace with Microsoft's tooling, and only when you ask for it.

The plugin sends no telemetry. A chart that fails to render is reported to Zebra BI's error monitoring as the kind of error and where it happened. The chart's labels, values and titles are stripped from the report before it is sent.

## What is fetched

- **The chart renderer**, from the Zebra BI MCP, once a day, cached on your machine.
- **The Zebra BI for Office add-in**, loaded by Excel or PowerPoint from the Office Store when a file with a Zebra BI visual opens.

Nothing else is downloaded or installed up front. Each part says what it needs the first time it is used.

## More

- Every detail of the above: [What this plugin sends and runs](https://github.com/zebrabi/zebra-bi#what-this-plugin-sends-and-runs)
- The Power BI part: [POWER-BI.md](https://github.com/zebrabi/zebra-bi/blob/main/POWER-BI.md) and [SECURITY.md](https://github.com/zebrabi/zebra-bi/blob/main/SECURITY.md)
- Privacy policy: https://zebrabi.com/legal/?doc=privacy-policy
- Licences: Apache-2.0 (`LICENSE`) for the chart and story part, and the Zebra BI Agent Skills Licence (`LICENSE-ZEBRA-AGENT-SKILLS`) for the Power BI part. Both are in this folder, with `NOTICE`
