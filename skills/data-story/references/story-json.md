<!-- Summary: the story.json format that data-story writes and the story-pdf, story-artifact and story-office builds read, and the artifact page's scorecard layout. -->
# story.json

One file per story at `.zebra/stories/<slug>/story.json`. `data-story` writes it while it tells the story in the conversation; `story-pdf` builds it into a shareable `<slug>.pdf`, `story-artifact` into an artifact page and `story-office` into a deck and a workbook; a later refresh re-runs it against new data. `title` is the key message and each section `heading` a supporting message (see `ibcs-narrative.md`).

```json
{
  "title": "2018 sales grew 20% to $722k, driven by more orders in the West",
  "kicker": "Superstore · 2018 vs 2017",
  "subtitle": "9,800 order lines, US, Jan 2015 to Dec 2018. Sales only.",
  "source": {"name": "superstore", "label": "Superstore (2).csv, 9,800 rows"},
  "kpis": [{"value": "$722k", "label": "2018 sales, +$122k (+20%) on 2017"}],
  "sections": [
    {"heading": "The West drove half of the growth",
     "body": "West added $66k (+36%). **Washington** alone went from $20k to $66k.",
     "visual": "sales-by-region", "width": 6}
  ],
  "next_heading": "Where to look next",
  "next": ["**Machines:** the one sizeable sub-category in decline."],
  "visuals": {
    "sales-by-region": {"args": { "...": "exact render_visual arguments" }}
  }
}
```

| Field | Rules |
| --- | --- |
| `title`, `subtitle` | plain text |
| `kicker` | the label above the key message on the page, the cover and the Story sheet: reporting unit and period, at most 40 characters, no message ("P&L · September 2026 close"). It wins over the brand's `kicker`; without either, no label is shown |
| `source.name` | the manifest name in `.zebra/sources/`; `label` is what the footer shows |
| `kpis` | 0-4 tiles, `value` short, `label` one line |
| `sections[].body` | plain text; a blank line starts a new paragraph; `**bold**` is the only markup |
| `sections[].visual` | a key of `visuals`, or omitted for a text-only section |
| `sections[].width` | optional: the chart's `width` on the dashboard, in columns of 12. `story-pdf` and `story-artifact` put sections narrower than 12 side by side, up to three a row, as the dashboard did; a section without it takes the whole row. `story-office` keeps a slide or sheet per section |
| `rows` | optional, after the sections: the report builder's layout. Each row is `{"cells": [...]}` with 1 to 3 cells side by side, each `{"visual": id}` or `{"text": "..."}` (`**bold**` allowed). `story-pdf` and `story-artifact` keep the cells side by side, each chart drawn at its cell's width; `story-office` lays out sections only |
| `layout` | optional, with `rows`: the report builder's layout as the PDF prints it. `one-pager` prints on one A4 landscape page, scaled down to fit (to no less than 55%; a longer one runs on) and laid out as wide as fills the page at that scale, so its charts are drawn wider; `board-pack` starts a page at every row that holds a chart, after a cover with the title and KPI tiles; `variance-walk`, or none, flows on A4 portrait |
| `page_width` | optional: the artifact page's column in CSS px, 480 to 1600, default 760. `story-artifact` lays the page out at it and draws every picture at it (or at its cell's share of it); set it when the page, or a layout its charts are copied into, is wider |
| `scorecard` | optional: lays the artifact page out as a scorecard for a recurring review (see below). `story-pdf` and `story-office` keep using `sections` and `rows` and say so; a story with only a scorecard is built by `story-artifact` alone |
| `visuals` keys | lowercase letters, digits, dashes |
| `visuals.<id>.args` | exactly what `render_visual` takes: a visual's arguments in the dashboard without its `width`, which goes on its section; see `chart-rules.md` |

## Scorecard

For a review page that comes back each period with the same visuals (a monthly or quarterly business review), read against plan, last period and last year. A story without `scorecard` builds exactly as before. `assets/scorecard-sample/story.json` in the plugin is a complete example with invented numbers.

```json
"scorecard": {
  "summary": [{"label": "Under pressure", "text": "Partner revenue is below last year in every month."}],
  "sections": [
    {"title": "Commercial results", "tag": "Lagging",
     "description": "Revenue and paying customers by month, this year against last year.",
     "switches": [{"label": "Unit", "values": ["Revenue", "Customers"]},
                  {"label": "Channel", "values": ["All channels", "Partner"]}],
     "items": [
       {"visual": "revenue-all", "views": {"Unit": "Revenue", "Channel": "All channels"}, "status": "On track",
        "heading": "All channels, revenue: {period} {last}, {last_vs_py_pct} on last year",
        "note": "Recognised revenue in the month, before refunds."},
       {"visual": "new-customers-partner", "views": {"Channel": "Partner"}, "width": 6,
        "heading": "New partner customers: {total} this year, {total_vs_py_pct} on last year", "figures": {"scale": "none"}},
       {"text": "**Analytics:** two annual contracts started in November.", "width": 6, "heading": "What moved the month"}
     ]}
  ]
}
```

| Field | Rules |
| --- | --- |
| `summary` | optional rows under the headline: `label` a word or two (Shipped, Growing, Under pressure, Decision needed), `text` one or two sentences, `**bold**` allowed |
| `sections[].title`, `tag`, `description` | the section's name, an optional tag shown beside it (`Leading` for usage and pipeline, `Lagging` for revenue and customer counts) and one line on what it measures and what it leads or lags |
| `sections[].items[]` | `{"visual": id}` or `{"text": ...}` (a text tile for status that is not a number). Each visual once on the page |
| `width` | columns of 12 the item takes, 3 to 12, default 12; items fill rows in order. Below 40rem every item takes the row |
| `status` | `On track`, `At risk` or `Off track`, shown in words before the heading. Leave it out where no plan or comparison exists: the build refuses a status on a visual whose measure has no `PY`, `PM`, `PL` or `FC` |
| `heading` | one line above the visual: scope, measure, value and comparison ("All channels, revenue: ..."). Plain text, or with figures read from the visual's own rows so it cannot drift from what the visual draws, recomputed on every build: `{last}` the actual of the last period, `{period}` that period's label (both need a `time_axis`, one category column, no `group_columns`); `{total}` the visual's grand total; add `_py`, `_pm`, `_pl` or `_fc` for that comparison (`{last_py}`), `_vs_py` for the change against it (`{total_vs_pl}`, signed) and `_vs_py_pct` for the change in per cent. For a stock (customers at month end, headcount) use `{last}`: `{total}` adds the months unless the visual sends `totals`. A token the visual cannot give stops the build with one line |
| `figures` | optional, how the heading's numbers are written: `"scale": "auto"` (default: 1.2M, 45.3k) or `"none"` (1,395), `"decimals"` 0 to 4. Units are typed in the heading ("EUR {total}") |
| `note` | optional, below the visual: the definition, and the count behind a rate |
| `switches` | optional, up to 3 per section, each 2 to 6 values; the first value of each is shown first. Everything in the section follows them; anything that cannot follow belongs in another section |
| `views` | per item, `{switch label: value or [values]}`; an item that leaves a switch out shows under all its values |

Views behind a switch stay laid out at their real width, so with `--live` their charts load in the background and a switch never reloads a chart. With `--live` each chart shows a loading skeleton, not its picture, until it has painted; the pictures come back only when the renderer cannot load. Small multiples of four groups draw in one column on a 760 px page and the last group is cut; use a table, or a wider `page_width`.

A report builder folder (`report.zbreport`, no `story.json`) builds as a story: its title as `title`, its rows as `rows`, its layout as `layout`, no sections and no source.

What a build adds next to it: `visuals/<id>.json` (the MCP's result plus a hash of the arguments, so unchanged visuals are not re-rendered), `<slug>.pdf` from `story-pdf`, `artifact/` (the page, `charts/<id>.png`, `build.json`) and `artifact.json` (the published URL) from `story-artifact`, and `snapshots/<id>.png`, `<slug>.pptx` and `<slug>.xlsx` from `story-office`.
