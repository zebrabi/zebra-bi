# Zebra BI P&L Reports

Zebra BI P&L Reports draws an income statement against plan or last year in the conversation. Paste revenue and cost lines with actual and plan and ask for an income statement with variances. Zebra BI draws it as an IBCS-style chart or table, with costs as deductions, so revenue above plan reads green and a cost overrun red. Zebra BI receives the title, labels and figures of each visual it draws.

## Install

In Claude Code:

```
/plugin marketplace add zebrabi/zebra-bi
/plugin install zebra-bi-pl-reports@zebrabi
```

It carries the skills `variance-analysis`, `chart-from-data` and the Zebra BI connector. The complete Zebra BI plugin, `zebra-bi@zebrabi`, carries every skill; install both and Claude Code connects to Zebra BI once.

Drawing a visual needs a Zebra BI sign-in with a Microsoft account. In Claude Code, run `/mcp` and choose `zebra-bi`.

## What leaves your computer

The figures and labels of each visual go to Zebra BI's chart service, `mcp.zebrabi.com`, each time one is drawn. Each request names this plugin (`X-Zebra-Plugin: pnl`), so Zebra BI can count use per plugin. The full list of what the Zebra BI plugin sends, saves and runs is in the repository README: https://github.com/zebrabi/zebra-bi#what-leaves-your-computer

This folder is built by `use-cases/build.js` from `use-cases/use-cases.json` and `skills/`. Change those, not this folder.
