<!-- Summary: how to turn one finding into valid render_visual arguments, following Zebra BI's IBCS rules. -->
# Chart rules for render_visual

`render_visual` follows Zebra BI's IBCS rules. Request the chart the finding needs; the MCP decides the final form and says so in its text result.

## Form follows the category

| Category column | What Zebra BI draws | Use it for |
| --- | --- | --- |
| A time period, with `time_axis` set | a chart (columns, variance pins/bars) | trend, period against previous period or plan |
| Anything else | a table with inline charts, one row per member | comparing regions, products, segments |
| Two to five columns, parent first (not time) | a collapsible table, one level per column | category > sub-category |

`time_axis` names the period type and the format to send: `year` (2025), `semester` (2025-H1), `quarter` (2025-Q1), `month` (Jan), `yearmonth` (2025-01) or `date` (2025-01-31). Send the rows in time order. Prefer `yearmonth` once the year is known, so months of two years never merge. Without `time_axis` a time column is drawn as a table. A column with `time_axis` can never be part of a hierarchy, and `sort_by` is ignored on a time axis and on line and area charts.

The tool's own description and the `chart-from-data` skill carry the same rules; where they differ, the tool wins.

## chart_type

| chart_type | Needs | Shows |
| --- | --- | --- |
| `variance` | `Val` plus one of `PY`, `PM`, `PL`, `FC` | actual against a reference, absolute and % deltas |
| `bar` / `pin` | `Val` | one series, ranked |
| `waterfall` | `Val` | contributions to a total |
| `line` / `area` | `Val`, usually a time axis | trend over many periods |

`variance` without a reference column silently becomes a `bar`; check the text result.

## Measures

- One column per scenario: `Val` = actuals (AC), `PY` previous year, `PM` previous month (never both PY and PM), `PL` plan or budget, `FC` forecast.
- `negative_impact: true` for a measure where lower is better (costs, expenses, churn, defects, support tickets): an increase is then red. It is an argument of its own next to `measure`: inside `measure` the call is refused.
- `measure.name` is the reader's word: "Sales", "Revenue", "Signups".
- `additional_measures` lists further columns to show next to the measure (Units, Margin %), actuals only. A table shows each one, a chart only the first.
- A rate (churn, conversion) sends fractions with `measure.format` `{"kind": "percent"}`, says in the subtitle what it is a share of (customers or revenue), and the text gives the counts behind it.

## Data shape

- Aggregate first: one row per category, or per combination of a hierarchy's levels, and per group when `group_columns` is set. Duplicate combinations are rejected.
- A hierarchy is parent and child only: every child belongs to one parent (Country > City). For two independent dimensions (Region and Channel), keep one as the category and put the one with fewer values in `group_columns`: a chart becomes small multiples, a table gets a column group per value. About six groups read well.
- Totals are summed from the rows. For a ratio, an average or a stock value (Margin %, average price, headcount, balance), compute the totals from the source data and send them in `totals`; its description in the tool gives the format.
- `columns` lists every column in row order; `rows` is at most 10,000 rows of 50 columns.
- Numbers as numbers, not strings; nulls allowed for missing scenarios.
- Keep a table to about 20 members. Group the tail into "Other" when there are more. For a ratio, an average or a stock value, compute the Other row from the source data.
- The rows of one category are members of one dimension. A customer segment is not a row among products: its figures are already in the products' rows, so the summed total counts them twice. Give it a visual of its own.
- Small multiples share one scale, so a group far smaller than the others draws as a flat line. When the groups differ that much in size, compare their sizes in a table (one row per group, AC against the comparison) and show each group's trend in a chart of its own.

## Labels (IBCS title elements)

- `title` = reporting unit and measure, with the dimension: "Superstore, Sales by region". The message belongs in the heading above the chart, never in the chart title.
- `subtitle` = unit, period and scenarios: "USD, 2018 AC vs PY".
- `sort_by` + `sort_order` together: `variance_abs_py` descending puts the biggest gain first; `variance_rel_py` ranks by %. Say in the text when a chart ranks by %.

## Pairing findings to charts

| Finding | Chart |
| --- | --- |
| Year or month against prior | `variance`, time axis, AC + PY |
| Which members drove the change | `variance`, member axis, sort `variance_abs_py` desc |
| Category with children | `variance`, two category columns |
| Fastest growers | `variance`, sort `variance_rel_py` desc |
| Long trend, no comparison | `line` |
| A rate over time (churn %, conversion %) | `line` or `area`, time axis, percent format, `negative_impact` when lower is better |
| What adds up to a total change | `waterfall` |
