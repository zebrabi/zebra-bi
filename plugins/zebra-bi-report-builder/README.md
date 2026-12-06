# Zebra BI Report Builder

Zebra BI Report Builder builds Power BI report pages with Zebra BI visuals from the terminal. Point it at a spreadsheet or a saved Power BI project and describe the page; it writes the model and the page as a Power BI project and checks the result before Power BI Desktop opens it. Run the setup check first to see what your machine can verify.

## Install

In Claude Code:

```
/plugin marketplace add zebrabi/zebra-bi
/plugin install zebra-bi-report-builder@zebrabi
```

It carries the skills `report-authoring`, `report-publishing`, `setup-doctor` and the Zebra BI connector, and the Power BI checker (`zebra-bi-reports`). The complete Zebra BI plugin, `zebra-bi@zebrabi`, carries every skill; install both and Claude Code connects to Zebra BI once.

Drawing a visual needs a Zebra BI sign-in with a Microsoft account. In Claude Code, run `/mcp` and choose `zebra-bi`.

## What leaves your computer

The figures and labels of each visual go to Zebra BI's chart service, `mcp.zebrabi.com`, each time one is drawn. Each request names this plugin (`X-Zebra-Plugin: report-builder`), so Zebra BI can count use per plugin. The full list of what the Zebra BI plugin sends, saves and runs is in the repository README: https://github.com/zebrabi/zebra-bi#what-leaves-your-computer

This folder is built by `use-cases/build.js` from `use-cases/use-cases.json` and `skills/`. Change those, not this folder.
