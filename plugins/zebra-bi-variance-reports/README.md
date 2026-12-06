# Zebra BI Variance Reports

Zebra BI Variance Reports draws budget vs actual and variance analysis in the conversation. Paste or attach actual and plan, budget, forecast or last year, by cost centre or by month, and ask how you stand. You get an IBCS-style variance chart or table, with each variance in absolute figures and percent and costs marked so that an overrun reads red. Zebra BI receives the title, labels and figures of each visual it draws.

## Install

In Claude Code:

```
/plugin marketplace add zebrabi/zebra-bi
/plugin install zebra-bi-variance-reports@zebrabi
```

It carries the skills `variance-analysis`, `chart-from-data` and the Zebra BI connector. The complete Zebra BI plugin, `zebra-bi@zebrabi`, carries every skill; install both and Claude Code connects to Zebra BI once.

Drawing a visual needs a Zebra BI sign-in with a Microsoft account. In Claude Code, run `/mcp` and choose `zebra-bi`.

## What leaves your computer

The figures and labels of each visual go to Zebra BI's chart service, `mcp.zebrabi.com`, each time one is drawn. Each request names this plugin (`X-Zebra-Plugin: variance`), so Zebra BI can count use per plugin. The full list of what the Zebra BI plugin sends, saves and runs is in the repository README: https://github.com/zebrabi/zebra-bi#what-leaves-your-computer

This folder is built by `use-cases/build.js` from `use-cases/use-cases.json` and `skills/`. Change those, not this folder.
