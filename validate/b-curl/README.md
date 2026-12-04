# Zebra BI

Zebra BI draws business figures as interactive IBCS-style charts and tables, right in the conversation. This plugin bundles the Zebra BI MCP connector with the skills that put it to work.

## What it does

- **Charts and tables.** Give it actuals with a previous year, plan or forecast, and it draws the variances, with good and bad differences marked.
- **Variance analysis.** It explains why results are above or below the comparison and which items drove the gap.
- **Data stories.** Point it at a CSV or Excel file, or a saved source, and it tells one key message with a Zebra BI dashboard that proves it.

## Skills

| Skill | Use it for |
| --- | --- |
| `chart-from-data` | One chart or table from figures in the conversation |
| `variance-analysis` | Actual against plan, forecast or previous year |
| `data-source` | Describing a dataset once, so nobody is asked the same thing twice |
| `data-story` | A whole story from a dataset, told in the conversation |
| `story-pdf` | A data story as one A4 PDF |
| `story-artifact` | A data story as one shareable artifact page |

## What reaches Zebra BI

Only the figures for each chart reach the Zebra BI server at `mcp.zebrabi.com`: titles, labels and aggregated values. Your files and raw data stay on your machine.

An export (PDF or artifact page) is built on the Zebra BI server. For that, the story file and your brand files are uploaded to `mcp.zebrabi.com` over HTTPS, through a one-time link tied to your sign-in, and deleted after the download or when the link expires. The finished file is saved into your story folder.

## Requirements

Sign in with a Microsoft work account. It works for organisations that use Zebra BI for Power BI, Zebra BI for Office or Zebra AI.

## Support

Help and documentation: https://help.zebrabi.com/

## Licence

Apache License 2.0. See `LICENSE` and `NOTICE.txt`.
