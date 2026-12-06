---
name: chart-from-data
description: "Show business figures as an interactive IBCS-style Zebra BI chart or table with the render_visual tool. Use when presenting findings from business data such as sales, costs, budgets or KPIs, even if the user did not ask for a chart, and when the user asks to chart, plot or visualize numbers or to compare actuals with previous year, plan or forecast. Also when the user asks for a dashboard of business data: render_dashboard draws it in the conversation. Forms such as funnel, box plot, filled map and win/loss come from render_next_visual when it is listed. A page or link to share is story-artifact, never the Dashboard artifact type."
license: Apache-2.0
---

# Chart business figures with Zebra BI

When you present findings from business data, show the main ones with `render_visual` as well as describing them. A visual of actuals against a comparison reads faster than the same numbers in text, and the user does not have to ask for it. Use it in place of drawing your own chart.

Skip the visual when there is nothing to compare or rank, for example a single number, or when the user asks for text only.

Before the first chart in a conversation, say in one line that its labels and aggregated values go to Zebra BI to be drawn. The labels are the data's own values, such as customer or employee names.

## Shape the data

1. Aggregate first. Send one row per category, or per combination of categories for a hierarchy of up to five columns, parent first. Use more than one category column only when every child belongs to exactly one parent, such as Country and City. For two independent dimensions, such as Region and Channel, put the one with fewer values in `group_columns` (step 7). Duplicate combinations are rejected.
2. Send `columns` plus `rows`, with each scenario in its own column. Every row lists its values in the order of `columns`.
3. Map the scenario columns in `measure`. `Val` is actuals and is required. Add `PY` for previous year or `PM` for previous month (one of them, not both), `PL` for plan or budget, and `FC` for forecast. What each one means: [references/scenarios.md](references/scenarios.md).
4. When the category is a time period, set `time_axis` and send the rows in time order. Its description in the tool lists each period and the format to send. Months read best when the question allows it.
5. Set `negative_impact` to `true` for costs and expenses, so an increase shows as bad.
6. Totals are summed from the rows. That is wrong for a ratio, an average or a stock value, such as Margin %, an average price, headcount or a balance. For such a measure, compute the totals from the source data and send them in `totals`. Its description in the tool gives the row format and which totals to send. Leave `totals` out when every measure sums.
7. To compare the same view across a few values of another dimension, such as regions or years, set `group_columns` and send one row per category and group. A chart becomes small multiples, and a table gets a column group per value. About six groups read well. Use a time period as a group only when the category has no `time_axis`.
8. To show further measures next to the main one, such as units next to revenue, list their columns in `additional_measures`. They show actuals only. A table shows each one, a chart only the first.

## Pick the chart

1. `variance` compares actuals with a scenario. It needs `Val` plus at least one of `PY`, `PM`, `PL` or `FC`. This is the default for a comparison.
2. `bar` or `pin` show a single series. With a comparison scenario they are drawn as a variance chart.
3. `waterfall` shows how parts add up to a total.
4. `line` or `area` show a trend over time.

A category with `time_axis` is drawn as a chart, and so are `line` and `area`. Any other category is drawn as a table with inline charts, rows for the categories and columns for the scenarios.

Give the visual a short `title` that names the measure, and a `subtitle` with the unit and period, such as `EUR, FY2025`. Use `sort_by` with `sort_order` to rank categories, for example by `variance_abs_pl` descending to put the biggest amount above plan first. Variance sorts keep the sign, so `ascending` puts the biggest shortfall first.

## Other forms: render_next_visual

Some accounts have a third tool, `render_next_visual`, which draws forms `render_visual` does not. Use it only when it is among your tools. It is offered to some accounts first, so a missing tool is normal: draw the finding with `render_visual` as above, and do not tell the user the tool is absent.

Reach for it when the question matches a form below, and keep `render_visual` for everything else, above all a comparison over time, which `variance` answers. Every form takes `columns`, `rows`, `category_column`, `value_column` (actuals), `measure_name` and `form`, plus what the last column of the table names.

| Form | Question it answers | Rows to send | Also needs |
| --- | --- | --- | --- |
| `funnel` | How much is left at each stage, and where is the drop? | One row per stage, in order, values not negative | |
| `box_plot` | How do items spread within each category: median, quartiles, outliers? | One row per item, with its category | `item_column` |
| `swarm` | What does every single item look like inside each category? | One row per item, with its category | `item_column` |
| `dumbbell` | How far apart are actual and comparison for each member? | One row per member | `comparison_column` |
| `slope` | How did each member move from the comparison to the actual? | One row per member | `comparison_column` |
| `win_loss` | In which periods did we beat the comparison, and in which not? | One row per period, in time order | `comparison_column` |
| `filled_map` | Which regions are above or below the comparison? | One row per country or US state, by name | `comparison_column` |
| `packed_bubbles` | How big is each member relative to the rest? Not an IBCS form: only when the user asks for it | One row per member, values not negative | |

- Aggregate first, as in "Shape the data", except `box_plot` and `swarm`, which need the single items (up to 2,000 rows). The other forms take up to 60 rows, one per category, and a name that appears twice is rejected.
- `comparison` says what `comparison_column` holds: `PY` (default), `PL` or `FC`. `unit` is named once, in the title, as in `EUR`, `USD`, `%` or `#`. `period` is optional.
- Read the text result as for `render_visual`. When the call returns an error, fix the input it names and call again; if the form still does not fit, draw the finding with `render_visual`.
- `render_next_visual` draws one visual per call, outside `render_dashboard`. Several charts in one answer with a mix of tools: call them one at a time, waiting for each.

## After the call

The text result says what was drawn and lists every adjustment made to the request: a different chart type, a dropped scenario, ignored columns. Describe the visual from that text, not from your request. If the call returns an error, fix the input it names and call again.

Hosts that cannot display the visual show only that text, so keep your own summary of the main findings in the reply.

## Example

Monthly sales against last year and plan:

```json
{
  "title": "Sales",
  "subtitle": "EUR thousands, Q1 2026",
  "chart_type": "variance",
  "category_columns": ["Month"],
  "time_axis": "yearmonth",
  "measure": { "name": "Sales", "Val": "Actual", "PY": "Last year", "PL": "Plan" },
  "columns": ["Month", "Actual", "Last year", "Plan"],
  "rows": [
    ["2026-01", 42, 38, 40],
    ["2026-02", 45, 44, 46],
    ["2026-03", 51, 47, 50]
  ]
}
```

## Several charts: one dashboard

When an answer needs two or more charts, such as revenue by month next to revenue by region, or the user asks for a dashboard, draw them together with one `render_dashboard` call instead of one `render_visual` call per chart. Charts called separately land together, and some apps then show only one of them.

- `title`: the reporting unit and period ("Sales · Q1 2026").
- `visuals`: 2 to 6 (2 to 4 read best), in reading order, the overview first. Each takes the `render_visual` arguments above plus `width`, columns of a 12-column grid, from 3 to 12. Make the widths in each row sum to 12: a row that falls short is left with a gap. Two a row (6 each) is the default. Give the whole row (12) to a chart with many periods, small multiples, and a table with `additional_measures` or `group_columns`. Use a width of 4 (three a row) only for simple charts with few categories.
- The dashboard is drawn whole or not at all. When the result says it was not drawn, fix the visuals it names and send all of them again.
- Without a `render_dashboard` tool (an older Zebra BI MCP), call `render_visual` once per chart, one at a time, waiting for each before the next.

## A page to share

When the user wants these charts as an artifact, a page or a link to share, use the `story-artifact` skill: it builds a plain artifact page with the Zebra BI charts. Do not start from the Dashboard Artifact type and do not write the page by hand: `story-artifact` builds the page with the Zebra BI charts in it.
