# Zebra BI Sales Reports

Zebra BI Sales Reports draws sales and revenue by region, product and period in the conversation, against last year or plan, as IBCS-style charts and tables or a dashboard of a few views. Paste or attach your sales figures and ask how revenue did by region against plan and last year. Zebra BI receives the title, labels and figures of each visual it draws.

## Install

In Claude Code:

```
/plugin marketplace add zebrabi/zebra-bi
/plugin install zebra-bi-sales-reports@zebrabi
```

It carries the skills `chart-from-data`, `variance-analysis` and the Zebra BI connector. The complete Zebra BI plugin, `zebra-bi@zebrabi`, carries every skill; install both and Claude Code connects to Zebra BI once.

Drawing a visual needs a Zebra BI sign-in with a Microsoft account. In Claude Code, run `/mcp` and choose `zebra-bi`.

## What leaves your computer

The figures and labels of each visual go to Zebra BI's chart service, `mcp.zebrabi.com`, each time one is drawn. Each request names this plugin (`X-Zebra-Plugin: sales`), so Zebra BI can count use per plugin. The full list of what the Zebra BI plugin sends, saves and runs is in the repository README: https://github.com/zebrabi/zebra-bi#what-leaves-your-computer

This folder is built by `use-cases/build.js` from `use-cases/use-cases.json` and `skills/`. Change those, not this folder.
