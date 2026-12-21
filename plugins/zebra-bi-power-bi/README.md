# Zebra BI for Power BI plugin

Have your coding agent author Zebra BI reports in a Power BI project (PBIP): it plans the pages, writes the model and the visuals, and checks the project before Power BI Desktop opens it. It needs Windows with Power BI Desktop and Node.js.

This folder is the whole plugin: three skills, one local MCP server entry and the checker it starts. Charts and data stories in the conversation are a separate plugin, `zebra-bi`, in the same marketplace. The full guide is [POWER-BI.md](https://github.com/zebrabi/zebra-bi/blob/main/POWER-BI.md).

## Install

In Claude Code:

```
/plugin install zebra-bi-power-bi --marketplace zebrabi/zebra-bi
```

Then run `/zebra-bi-power-bi:setup-doctor`.

## What runs on your machine

- **The Power BI checker** (`mcp/`, started as `zebra-bi-reports`). A local Node.js process with no dependencies. It reads the Power BI project you point it at and makes no network calls. Two of its tools write files: one creates a new project in an empty folder, the other adds measures to one table file.
- **The skills.** They have your agent run PowerShell, start Power BI Desktop and write the report files.

## What is sent

- **A report you publish**, to your own Power BI workspace with Microsoft's tooling, and only when you ask for it.

The checker makes no network calls, and the plugin has no telemetry.

## More

- Security: [SECURITY.md](https://github.com/zebrabi/zebra-bi/blob/main/SECURITY.md)
- Privacy policy: https://zebrabi.com/legal/?doc=privacy-policy
- Licence: the Zebra BI Agent Skills Licence (`LICENSE-ZEBRA-AGENT-SKILLS`). It is in this folder, with `NOTICE`
