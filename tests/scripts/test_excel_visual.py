"""Tests for the excel-visual skill's Office.js script, run in plain Node against a stub Excel (excel_stub.mjs).

The workbook the script asks Excel to create is checked with zoffice.check and compared with what xlsx.py writes for
the same data, so the two routes into Excel store the same add-in settings. Skipped where node is not on the PATH.
Sample Co figures, made up for the tests.
"""
import json, os, re, shutil, subprocess, sys, tempfile, unittest, zipfile
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.join(os.path.dirname(os.path.dirname(HERE)), "plugins", "zebra-bi")
SCRIPTS = os.path.join(PLUGIN, "scripts")
ROOT = PLUGIN
sys.path.insert(0, SCRIPTS)

import brand as B  # noqa: E402
from zoffice import check as C, ooxml as X, visual as V, xlsx as XL  # noqa: E402

NODE = shutil.which("node")
SCRIPT = os.path.join(ROOT, "skills", "excel-visual", "scripts", "visual-from-selection.js")
STUB = os.path.join(HERE, "excel_stub.mjs")
MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
REVENUE = [["Month", "AC", "PY"]] + [[m, 1420 + i * 118 + (i % 3) * 25, 1400 + i * 95] for i, m in enumerate(MONTHS)]
COSTS = [["Department", "AC", "PY"], ["Sales", 2140, 1980], ["Marketing", 1320, 1410], ["R&D", 2860, 2550],
         ["Customer support", 940, 905], ["Finance", 610, 620], ["IT", 780, 690], ["HR", 420, 415]]
NS_WE = "{%s}" % X.NS_WE


def node(args):
    return subprocess.run([NODE] + args, capture_output=True, text=True, timeout=60)


def addin(path, name="xl/webextensions/webextension1.xml"):
    """(kind, {property: value}) of the add-in part in a workbook."""
    with zipfile.ZipFile(path) as z:
        tree = ET.fromstring(z.read(name))
    kind = {a["id"].lower(): k for k, a in X.ADDINS.items()}[tree.find(NS_WE + "reference").get("id").lower()]
    return kind, {p.get("name"): p.get("value") for p in tree.iter(NS_WE + "property")}


def decoded(props):
    """The properties with their JSON read (the matrix data twice), so only content is compared, not key order."""
    out = {}
    for k, v in props.items():
        if k == "zebrabi:matrix-data" and v:
            out[k] = json.loads(json.loads(v))
        else:
            try:
                out[k] = json.loads(v) if v else v
            except ValueError:
                out[k] = v
    return out


def visual(kind, rows, title, costs=False, percent=False, totals=None):
    """The render_visual result shape for the same data: what xlsx.py is given on the file route. `totals` (ac, py)
    replaces the column sums, for a measure whose total is not the sum of its rows."""
    cols = list(zip(*rows))
    data = lambda i: [{"value": float(v)} for v in cols[i][1:]]
    ac, py = totals or (float(sum(cols[1][1:])), float(sum(cols[2][1:])))
    v = {"title": title, "visual_type": "Table" if kind == "tables" else "Chart", "chart_type": "variance",
         "xcol_name": [rows[0][0]], "xcol": [{"name": str(r[0])} for r in rows[1:]],
         "ycol_ac": data(1), "ycol_py": data(2), "ycol_pl": None, "ycol_fc": None, "additional_measures": [],
         "measure": {"Val": rows[0][1], "PY": rows[0][2]}, "is_inverted": costs,
         "grand_total": {"ac": ac, "py": py, "pl": None, "fc": None, "additional_measures": []}}
    if percent:
        v["default_display_as_percentage"] = True
    return v


def without_formats(props):
    """The decoded properties with the format strings of the matrix data blanked. The script writes the cells' format
    there (0.0%, #,0.00) and the file route always #,0; the add-ins read neither for their labels."""
    out = dict(props)
    data = out.get("zebrabi:matrix-data")
    if data:
        data = json.loads(json.dumps(data))
        def blank(node):
            if isinstance(node, dict):
                for k in list(node):
                    if k in ("format", "formatString"):
                        node[k] = None
                    else:
                        blank(node[k])
            elif isinstance(node, list):
                for x in node:
                    blank(x)
        blank(data)
        out["zebrabi:matrix-data"] = data
    return out


@unittest.skipUnless(NODE, "node is not on the PATH")
class Script(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def run_script(self, values, script=SCRIPT, **settings):
        scenario = os.path.join(self.tmp, "scenario.json")
        out = os.path.join(self.tmp, "book.xlsx")
        with open(scenario, "w") as f:
            json.dump(dict(settings, values=values, address="Start!A5:C17"), f)
        done = node([STUB, script, scenario, out])
        info = json.loads(done.stdout)
        return info, out

    def file_route(self, kind, rows, title, costs=False, **more):
        """The same visual as xlsx.py writes it: (webextension properties, SourceData)."""
        v = visual(kind, rows, title, costs, **more)
        story = {"sections": [{"heading": "Sample", "body": "", "visual": "sample"}]}
        out = os.path.join(self.tmp, "file-route.xlsx")
        XL.build(story, {"sample": v}, {"sample": os.path.join(X.ASSETS, "snapshot-placeholder.png")}, out, "Source: test.", B.load(start=self.tmp))
        return addin(out, "xl/webextensions/webextension1.xml")[1]

    def test_a_time_selection_opens_a_workbook_with_one_charts_add_in(self):
        info, out = self.run_script(REVENUE, title="Sample Co, Revenue by month (EUR thousands, 2026 AC vs PY)")
        self.assertEqual((info["created"], info["error"]), (1, None))
        errors, _, summary = C.check(out)
        self.assertEqual(errors, [])
        self.assertEqual(summary["addins"], {"charts": 1, "tables": 0})
        kind, props = addin(out)
        self.assertEqual(kind, "charts")
        source = json.loads(props["SourceData"])
        self.assertEqual(source["range"], "'Zebra BI chart'!A3:C15")
        self.assertEqual(source["worksheetId"], "{00000000-0001-0000-%02d00-000000000000}" % 0)

    def test_a_category_selection_opens_a_tables_add_in_with_its_data(self):
        info, out = self.run_script(COSTS, title="Sample Co, Operating expenses by department", costs=True)
        self.assertEqual((info["created"], info["error"]), (1, None))
        errors, _, summary = C.check(out)
        self.assertEqual(errors, [])
        self.assertEqual(summary["addins"], {"charts": 0, "tables": 1})
        kind, props = addin(out)
        data = json.loads(json.loads(props["zebrabi:matrix-data"]))
        self.assertEqual(kind, "tables")
        self.assertEqual(len(data["matrix"]["rows"]["root"]["children"]), len(COSTS))  # seven rows and the unnamed total
        total = data["matrix"]["rows"]["root"]["children"][-1]
        self.assertEqual(total["values"]["0"]["value"], sum(r[1] for r in COSTS[1:]))
        self.assertEqual(json.loads(props["ZBITablesSettings"])["invert"], True)

    def test_each_route_stores_the_same_settings_and_data(self):
        for kind, rows, title, costs in (("charts", REVENUE, "Sample Co, Revenue by month", False),
                                         ("tables", COSTS, "Sample Co, Operating expenses by department", True)):
            info, out = self.run_script(rows, title=title, costs=costs, visual="chart" if kind == "charts" else "table")
            self.assertEqual(info["error"], None)
            got_kind, mine = addin(out)
            theirs = self.file_route(kind, rows, title, costs)
            self.assertEqual(got_kind, kind)
            mine, theirs = decoded(mine), decoded(theirs)
            different = {k for k in set(mine) | set(theirs) if mine.get(k) != theirs.get(k)}
            # The only differences allowed: where the data sits (the script's sheet and range against the file route's).
            self.assertEqual(different, {"SourceData"}, kind)
            self.assertEqual(mine["SourceData"]["range"].split("!")[1], "A3:C%d" % (2 + len(rows)))

    @unittest.skipUnless(hasattr(V, "label_settings"),
                         "needs the label settings of zoffice.visual from PR #39 (story-office-number-labels)")
    def test_each_route_labels_percent_and_small_decimals_alike(self):
        margins = [["Region", "AC margin", "PY margin"], ["North", 0.352, 0.338], ["South", 0.297, 0.311], ["East", 0.418, 0.395]]
        fine = [["Region", "AC margin", "PY margin"], ["North", 0.3525, 0.3381], ["South", 0.2975, 0.3114]]
        ratios = [["Region", "AC ratio", "PY ratio"], ["North", 1.24, 1.18], ["South", 1.07, 1.12], ["East", 1.36, 1.29]]
        thirds = [["Region", "AC ratio", "PY ratio"], ["North", 1 / 3, 0.25], ["South", 2 / 3, 0.5]]
        cases = [  # (rows, format of the script's cells, file route's extra arguments)
            (margins, "0.0%", {"percent": True, "totals": (0.356, 0.348)}),    # a margin's total is not the sum
            (fine, "0.00%", {"percent": True, "totals": (0.325, 0.325)}),
            (ratios, None, {}),
            (thirds, None, {}),
        ]
        for rows, code, more in cases:
            for kind in ("charts", "tables"):
                title = "Sample Co, Margin by region"
                grid = self.grid(rows, code) if code else None
                info, out = self.run_script(rows, title=title, visual="chart" if kind == "charts" else "table",
                                            **({"numberFormat": grid} if grid else {}))
                self.assertEqual(info["error"], None)
                mine = without_formats(decoded(addin(out)[1]))
                theirs = without_formats(decoded(self.file_route(kind, rows, title, **more)))
                different = {k for k in set(mine) | set(theirs) if mine.get(k) != theirs.get(k)}
                self.assertEqual(different, {"SourceData"}, (kind, rows[1], mine.get("ChartSettings") or mine.get("ZBITablesSettings"),
                                                              theirs.get("ChartSettings") or theirs.get("ZBITablesSettings")))

    def test_a_chart_can_be_asked_for_on_category_data(self):
        info, out = self.run_script(COSTS, visual="chart")
        self.assertEqual(info["error"], None)
        self.assertEqual(addin(out)[0], "charts")

    def test_a_selection_without_a_numeric_column_stops_with_the_message_and_creates_nothing(self):
        info, _ = self.run_script([["Department", "Note"], ["Sales", "high"], ["IT", "low"]])
        self.assertEqual(info["created"], 0)
        self.assertEqual(info["error"], "Select a header row, one category column and at least one numeric column.")

    def test_a_header_only_selection_stops_with_the_message(self):
        info, _ = self.run_script([["Month", "AC", "PY"]])
        self.assertEqual(info["created"], 0)
        self.assertIn("Select the data with its header row first", info["error"])

    def test_the_settings_lines_each_exist_exactly_once(self):
        with open(SCRIPT, encoding="utf-8") as f:
            text = f.read()
        for name in ("TITLE", "COSTS", "VISUAL", "ROLES", "SUMS"):
            self.assertEqual(len(re.findall(r"^const %s = " % name, text, re.M)), 1, name)
        broken = os.path.join(self.tmp, "broken.js")
        with open(broken, "w") as f:
            f.write(text.replace("const COSTS = false;", "let costs = false;"))
        info, _ = self.run_script(REVENUE, script=broken)
        self.assertEqual(info["created"], 0)
        self.assertIn("settings line for COSTS found 0 times", info["error"])

    def test_the_script_holds_no_guid_and_makes_no_call(self):
        with open(SCRIPT, encoding="utf-8") as f:
            text = f.read()
        self.assertEqual(re.findall(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", text), [])
        for network in ("fetch(", "XMLHttpRequest", "WebSocket", "sendBeacon", "import("):
            self.assertNotIn(network, text)

    def test_each_run_gives_its_web_extension_its_own_id(self):
        ids = set()
        for _ in range(2):
            info, out = self.run_script(REVENUE)
            with zipfile.ZipFile(out) as z:
                ids.add(ET.fromstring(z.read("xl/webextensions/webextension1.xml")).get("id"))
        self.assertEqual(len(ids), 2)
        self.assertTrue(all(re.fullmatch(r"\{[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-8[0-9A-F]{3}-[0-9A-F]{12}\}", i) for i in ids), ids)

    def sheet(self, out):
        """{cell ref: (type, text)} of the script's worksheet."""
        ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
        with zipfile.ZipFile(out) as z:
            tree = ET.fromstring(z.read("xl/worksheets/sheet1.xml"))
        cells = {}
        for c in tree.iter(ns + "c"):
            inline = c.find(ns + "is")
            cells[c.get("r")] = (c.get("t"), "".join(inline.itertext()) if inline is not None else c.find(ns + "v").text)
        return cells

    def test_an_unrecognised_column_before_the_actuals_does_not_take_their_place(self):
        rows = [["Product", "Units", "AC", "PY"], ["Pens", 40, 1200, 1100], ["Pads", 25, 900, 950], ["Ink", 12, 400, 380]]
        info, out = self.run_script(rows)
        self.assertEqual(info["error"], None)
        cells = self.sheet(out)
        self.assertEqual([cells[r][1] for r in ("A3", "B3", "C3")], ["Product", "AC", "PY"])
        self.assertEqual(cells["A1"][1], "AC vs PY by Product")
        self.assertIn("left out: Units", info["log"][0])
        errors, _, _ = C.check(out)
        self.assertEqual(errors, [])

    def test_a_blank_spacer_column_is_ignored_and_the_actuals_are_kept(self):
        rows = [["Product", "", "AC", "PY"], ["Pens", "", 1200, 1100], ["Pads", "", 900, 950]]
        info, out = self.run_script(rows)
        self.assertEqual(info["error"], None)
        self.assertEqual([self.sheet(out)[r][1] for r in ("A3", "B3", "C3")], ["Product", "AC", "PY"])
        self.assertNotIn("left out", info["log"][0])

    def test_a_scenario_column_with_a_text_cell_stops_instead_of_dropping_the_column(self):
        rows = [["Product", "AC", "PY"], ["Pens", "n/a", 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows)
        self.assertEqual(info["created"], 0)
        self.assertIn('Column "AC" reads as actuals but holds text or errors', info["error"])
        self.assertIn('the cell for "Pens" shows "n/a"', info["error"])
        self.assertIn("number stored as text", info["error"])

    def test_two_columns_for_one_role_stop_with_both_names(self):
        rows = [["Product", "Actual 2025", "Actual 2026", "PY"], ["Pens", 1, 2, 3], ["Pads", 4, 5, 6]]
        info, _ = self.run_script(rows)
        self.assertEqual(info["created"], 0)
        self.assertIn('Two columns read as actuals ("Actual 2025" and "Actual 2026")', info["error"])

    def test_a_year_category_is_written_as_text(self):
        rows = [["Year", "AC", "PY"], [2024, 1200, 1100], [2025, 1300, 1200], [2026, 1500, 1300]]
        info, out = self.run_script(rows)
        self.assertEqual(info["error"], None)
        cells = self.sheet(out)
        self.assertEqual([cells["A%d" % r] for r in (4, 5, 6)], [("inlineStr", "2024"), ("inlineStr", "2025"), ("inlineStr", "2026")])
        self.assertEqual(cells["B4"][0], None)    # a scenario value stays a number

    def test_a_date_category_is_written_as_the_text_the_cells_show(self):
        rows = [["Month", "AC", "PY"], [46023, 1200, 1100], [46054, 1300, 1200]]
        text = [["Month", "AC", "PY"], ["Jan-26", "1,200", "1,100"], ["Feb-26", "1,300", "1,200"]]
        info, out = self.run_script(rows, text=text)
        self.assertEqual(info["error"], None)
        cells = self.sheet(out)
        self.assertEqual([cells["A4"], cells["A5"]], [("inlineStr", "Jan-26"), ("inlineStr", "Feb-26")])
        self.assertEqual(addin(out)[0], "charts")

    def test_a_control_character_in_a_label_does_not_break_the_workbook(self):
        rows = [["Department", "AC", "PY"], ["R&D\x0b", 2860, 2550], ["IT\x07", 780, 690]]
        info, out = self.run_script(rows)
        self.assertEqual(info["error"], None)
        errors, _, _ = C.check(out)
        self.assertEqual(errors, [])
        self.assertEqual([self.sheet(out)[r][1] for r in ("A4", "A5")], ["R&D", "IT"])

    def format_of(self, out, ref):
        """(Excel format code of the cell, Power BI format of the first value column in the matrix data or None)."""
        ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
        with zipfile.ZipFile(out) as z:
            styles = ET.fromstring(z.read("xl/styles.xml"))
            sheet = ET.fromstring(z.read("xl/worksheets/sheet1.xml"))
        custom = {n.get("numFmtId"): n.get("formatCode") for n in styles.iter(ns + "numFmt")}
        builtin = {"3": "#,##0"}
        xfs = list(styles.find(ns + "cellXfs"))
        self.assertEqual(int(styles.find(ns + "cellXfs").get("count")), len(xfs))
        cell = next(c for c in sheet.iter(ns + "c") if c.get("r") == ref)
        fid = xfs[int(cell.get("s"))].get("numFmtId")
        return custom.get(fid, builtin.get(fid))

    def matrix_format(self, out):
        data = json.loads(json.loads(addin(out)[1]["zebrabi:matrix-data"]))
        return data["matrix"]["valueSources"][0]["format"]

    def grid(self, rows, code):
        return [["General"] * len(rows[0])] + [["General"] + [code] * (len(r) - 1) for r in rows[1:]]

    def test_percentages_keep_their_percent_format_in_the_cells_and_the_table(self):
        rows = [["Product", "AC", "PY"], ["Bikes", 0.35, 0.32], ["Helmets", 0.41, 0.4], ["Locks", 0.28, 0.3]]
        for visual_kind in ("table", "chart"):
            info, out = self.run_script(rows, visual=visual_kind, numberFormat=self.grid(rows, "0.0%"))
            self.assertEqual(info["error"], None)
            self.assertEqual(self.format_of(out, "B4"), "0.0%")
            self.assertEqual(self.format_of(out, "C6"), "0.0%")
            self.assertEqual(C.check(out)[0], [])
        info, out = self.run_script(rows, visual="table", numberFormat=self.grid(rows, "0.0%"))
        self.assertEqual(self.matrix_format(out), "0.0%")

    def test_decimals_in_general_cells_are_not_rounded_to_whole_numbers(self):
        rows = [["Month", "AC", "PY"], ["Jan", 1.24, 1.1], ["Feb", 1.11, 1.05], ["Mar", 1.3, 1.2]]
        info, out = self.run_script(rows, visual="table")
        self.assertEqual(info["error"], None)
        self.assertEqual(self.format_of(out, "B4"), "#,##0.00")
        self.assertEqual(self.format_of(out, "C4"), "#,##0.00")
        self.assertEqual(self.matrix_format(out), "#,0.00")

    def test_a_column_keeps_its_own_decimals_and_separator(self):
        rows = [["Product", "AC", "PY"], ["Pens", 1200.5, 1100], ["Pads", 900.25, 950]]
        numbers = [["General", "General", "General"], ["General", "#,##0.0", "0"], ["General", "#,##0.0", "0"]]
        info, out = self.run_script(rows, numberFormat=numbers)
        self.assertEqual(info["error"], None)
        self.assertEqual(self.format_of(out, "B4"), "#,##0.0")
        self.assertEqual(self.format_of(out, "C4"), "0")

    def stored(self, out):
        """The add-in's stored settings (ChartSettings or ZBITablesSettings)."""
        props = addin(out)[1]
        return json.loads(props.get("ChartSettings") or props["ZBITablesSettings"])

    def test_percent_columns_tell_the_add_in_to_label_in_percent(self):
        rows = [["Region", "AC margin", "PY margin"], ["North", 0.352, 0.338], ["South", 0.297, 0.311], ["East", 0.418, 0.395]]
        for visual_kind in ("table", "chart"):
            info, out = self.run_script(rows, visual=visual_kind, numberFormat=self.grid(rows, "0.0%"))
            self.assertEqual(info["error"], None)
            settings = self.stored(out)
            self.assertEqual(settings["displayUnits"], "P", visual_kind)
            self.assertNotIn("decimalPlaces", settings)    # one place is the add-in's own default
            self.assertIn("labels in percent with 1 decimal place", info["log"][0])
        info, out = self.run_script(rows, visual="table", numberFormat=self.grid(rows, "0.00%"))
        self.assertEqual(self.stored(out)["decimalPlaces"], 2)

    def test_decimals_tell_the_add_in_how_many_places_to_label(self):
        rows = [["Region", "AC ratio", "PY ratio"], ["North", 1.24, 1.18], ["South", 1.07, 1.12], ["East", 1.36, 1.29]]
        for visual_kind in ("table", "chart"):
            info, out = self.run_script(rows, visual=visual_kind, numberFormat=self.grid(rows, "0.00"))
            settings = self.stored(out)
            self.assertEqual(settings["decimalPlaces"], 2, visual_kind)
            self.assertNotIn("displayUnits", settings)
            self.assertIn("labels with 2 decimal places", info["log"][0])

    def test_decimals_on_labels_that_reach_thousands_keep_the_add_in_default_and_say_so(self):
        rows = [["Product", "AC", "PY"], ["Pens", 1200.25, 1100.5], ["Pads", 900.75, 950.25]]
        info, out = self.run_script(rows, numberFormat=self.grid(rows, "#,##0.00"))
        self.assertNotIn("decimalPlaces", self.stored(out))
        self.assertIn("labels with 1 decimal place, not 2", info["log"][0])
        self.assertIn("abbreviates thousands", info["log"][0])

    def test_a_percent_column_beside_a_plain_one_is_labelled_as_numbers_and_says_so(self):
        rows = [["Region", "AC", "PY"], ["North", 0.352, 0.338], ["South", 0.297, 0.311]]
        grid = [["General"] * 3] + [["General", "0.0%", "0.0"]] * 2
        info, out = self.run_script(rows, numberFormat=grid)
        self.assertNotIn("displayUnits", self.stored(out))
        self.assertIn("labels as plain numbers, not percent", info["log"][0])

    def total_row(self, out):
        """(showRowGrandTotal stored, whether the matrix data ends with the unnamed total)."""
        props = addin(out)[1]
        children = json.loads(json.loads(props["zebrabi:matrix-data"]))["matrix"]["rows"]["root"]["children"]
        return json.loads(props["ZBITablesSettings"])["showRowGrandTotal"], bool(children[-1].get("isSubtotal"))

    def test_a_percent_table_has_no_total_row_and_says_why(self):
        rows = [["Region", "AC margin", "PY margin"], ["North", 0.352, 0.338], ["South", 0.297, 0.311], ["East", 0.418, 0.395]]
        info, out = self.run_script(rows, numberFormat=self.grid(rows, "0.0%"))
        self.assertEqual(info["error"], None)
        self.assertEqual(self.total_row(out), (False, False))
        self.assertIn("no total row: a percent column does not add up across categories", info["log"][0])
        self.assertEqual(C.check(out)[0], [])

    def test_sums_decides_over_the_format(self):
        rows = [["Region", "AC margin", "PY margin"], ["North", 0.352, 0.338], ["South", 0.297, 0.311]]
        info, out = self.run_script(rows, numberFormat=self.grid(rows, "0.0%"), sums=True)
        self.assertEqual(self.total_row(out), (True, True))
        self.assertNotIn("no total row", info["log"][0])
        info, out = self.run_script(COSTS, sums=False)
        self.assertEqual(self.total_row(out), (False, False))
        self.assertIn("no total row: SUMS is false", info["log"][0])

    def test_a_measure_that_sums_keeps_its_total_row(self):
        info, out = self.run_script(COSTS)
        self.assertEqual(self.total_row(out), (True, True))
        self.assertNotIn("no total row", info["log"][0])

    def test_sums_that_is_not_null_true_or_false_stops(self):
        for bad in ("no", 0, 1, []):
            info, _ = self.run_script(COSTS, sums=bad)
            self.assertEqual(info["created"], 0, bad)
            self.assertEqual(info["error"], "SUMS must be null, true or false.")

    def test_whole_numbers_below_a_thousand_are_labelled_without_decimals(self):
        rows = [["Month", "AC", "PY"]] + [[m, 412 + i * 15, 398 + i * 14] for i, m in enumerate(MONTHS)]
        info, out = self.run_script(rows, numberFormat=self.grid(rows, "#,##0"))
        self.assertEqual(self.stored(out)["decimalPlaces"], 0)
        self.assertNotIn("labels", info["log"][0])
        info, out = self.run_script(rows)    # integers in General cells
        self.assertEqual(self.stored(out)["decimalPlaces"], 0)

    def test_whole_numbers_that_reach_a_thousand_keep_the_abbreviation_of_the_add_in(self):
        for rows, kind in ((REVENUE, "chart"), (COSTS, "table")):
            info, out = self.run_script(rows, visual=kind)
            self.assertNotIn("decimalPlaces", self.stored(out), kind)
            self.assertNotIn("displayUnits", self.stored(out), kind)
            self.assertNotIn("labels", info["log"][0])
        small = [["Product", "AC", "PY"], ["Pens", 400, 380], ["Pads", 350, 360], ["Ink", 300, 290]]
        info, out = self.run_script(small, visual="table")
        self.assertNotIn("decimalPlaces", self.stored(out))    # rows below 1,000, total 1,050
        info, out = self.run_script(small, visual="chart")
        self.assertEqual(self.stored(out)["decimalPlaces"], 0)    # a chart has no total

    def test_whole_numbers_keep_the_thousands_format_the_file_route_writes(self):
        info, out = self.run_script(COSTS, visual="table")
        self.assertEqual(self.format_of(out, "B4"), "#,##0")
        self.assertEqual(self.matrix_format(out), "#,0")

    def test_a_total_row_in_the_selection_stops_instead_of_being_counted_twice(self):
        for label in ("Total", "grand total ", "Sum"):
            rows = [["Product", "AC", "PY"], ["Bikes", 500, 450], ["Helmets", 120, 130], [label, 620, 580]]
            info, _ = self.run_script(rows)
            self.assertEqual(info["created"], 0, label)
            self.assertIn("The selection has a total row", info["error"])
            self.assertIn("Select the rows without it", info["error"])

    def test_a_repeated_category_stops_and_names_it(self):
        rows = [["Product", "AC", "PY"], ["Bikes", 500, 450], ["Helmets", 120, 130], ["bikes", 80, 70]]
        info, _ = self.run_script(rows)
        self.assertEqual(info["created"], 0)
        self.assertEqual(info["error"], 'The category "bikes" appears more than once. Select one row per category, already aggregated.')

    def test_a_category_that_only_starts_with_total_is_a_category(self):
        rows = [["Product", "AC", "PY"], ["Total Gym", 500, 450], ["Helmets", 120, 130]]
        info, _ = self.run_script(rows)
        self.assertEqual((info["created"], info["error"]), (1, None))

    def test_several_numeric_columns_with_no_scenario_header_stop_instead_of_guessing(self):
        for header in (["Product", "2025", "2026"], ["Product", "Revenue Actual", "Revenue PY"]):
            rows = [header, ["Pens", 1200, 1100], ["Pads", 900, 950]]
            info, _ = self.run_script(rows)
            self.assertEqual(info["created"], 0, header)
            self.assertIn("No header reads as AC, PY, PL or FC", info["error"])
            self.assertIn('"%s", "%s"' % (header[1], header[2]), info["error"])
            self.assertIn("Set ROLES", info["error"])
            self.assertIn("asking the user which column is the actual", info["error"])
            self.assertNotIn("name those headers", info["error"])
            self.assertNotIn("renamed", info["error"])

    def test_one_numeric_column_with_a_plain_header_still_stands_in_for_the_actuals(self):
        rows = [["Product", "Revenue"], ["Pens", 1200], ["Pads", 900]]
        info, out = self.run_script(rows)
        self.assertEqual((info["created"], info["error"]), (1, None))
        self.assertIn("Revenue=Values", info["log"][0])

    def test_a_plain_column_still_stands_in_when_another_column_names_a_scenario(self):
        rows = [["Product", "Sales", "PY"], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        info, out = self.run_script(rows)
        self.assertEqual((info["created"], info["error"]), (1, None))
        self.assertIn("Sales=Values", info["log"][0])

    def test_a_variance_column_beside_the_actuals_stops_with_the_way_out(self):
        rows = [["Month", "AC", "PY", "AC vs PY"], ["Jan", 120, 100, 20], ["Feb", 130, 110, 20]]
        info, _ = self.run_script(rows)
        self.assertEqual(info["created"], 0)
        self.assertIn('Two columns read as actuals ("AC" and "AC vs PY"). Select one of them.', info["error"])
        self.assertIn("If one is a variance column, leave it out: the visual works out the variances.", info["error"])

    def test_account_codes_get_a_table_and_years_and_dotted_dates_get_a_chart(self):
        cases = [("Account", ["4000", "5000", "6100"], "tables"), ("Account", ["1999", "2010", "2025"], "charts"),
                 ("Close", ["31.01.2026", "28.02.2026", "31.03.2026"], "charts"),
                 ("Close", ["1/31/2026", "2/28/2026", "3/31/2026"], "charts"),
                 ("Account", ["2100", "2200", "2300"], "tables")]
        for head, labels, expected in cases:
            rows = [[head, "AC", "PY"]] + [[label, 100 + i, 90 + i] for i, label in enumerate(labels)]
            info, out = self.run_script(rows, text=[[head, "AC", "PY"]] + [[label, "1", "1"] for label in labels])
            self.assertEqual(info["error"], None, labels)
            self.assertEqual(addin(out)[0], expected, labels)

    def roles_rows(self, header):
        return [["Product"] + header, ["Pens", 1200, 1100], ["Pads", 900, 950]]

    def test_roles_name_years_with_the_later_year_as_the_actuals(self):
        info, out = self.run_script(self.roles_rows(["2025", "2026"]), roles={"2025": "PY", "2026": "AC"})
        self.assertEqual((info["created"], info["error"]), (1, None))
        self.assertIn("2026=Values, 2025=PreviousYear", info["log"][0])
        self.assertEqual([self.sheet(out)[r][1] for r in ("A3", "B3", "C3")], ["Product", "2026", "2025"])
        errors, _, _ = C.check(out)
        self.assertEqual(errors, [])

    def test_roles_map_headers_that_put_the_measure_first(self):
        rows = [["Month", "Revenue Plan", "Revenue Actual"], ["Jan", 100, 110], ["Feb", 120, 118]]
        info, out = self.run_script(rows, roles={"Revenue Actual": "AC", "Revenue Plan": "PL"})
        self.assertEqual((info["created"], info["error"]), (1, None))
        self.assertIn("Revenue Actual=Values, Revenue Plan=Plan", info["log"][0])
        self.assertEqual(addin(out)[0], "charts")
        self.assertEqual(json.loads(addin(out)[1]["ChartSettings"])["measure2Role"], "Plan")

    def test_roles_name_all_four_roles_in_a_table(self):
        rows = [["Product", "a", "b", "c", "d"], ["Pens", 1, 2, 3, 4], ["Pads", 5, 6, 7, 8]]
        info, out = self.run_script(rows, roles={"a": "FC", "b": "PL", "c": "PY", "d": "AC"})
        self.assertEqual((info["created"], info["error"]), (1, None))
        settings = json.loads(addin(out)[1]["ZBITablesSettings"])
        self.assertEqual(settings["measureRoles"], ["Values", "PreviousYear", "Plan", "Forecast"])

    def test_columns_that_roles_does_not_name_keep_the_header_rules(self):
        rows = [["Product", "Units", "PY", "Sales"], ["Pens", 40, 1100, 1200], ["Pads", 25, 950, 900]]
        info, out = self.run_script(rows, roles={"Units": "PL"})
        self.assertEqual((info["created"], info["error"]), (1, None))
        self.assertIn("Units=Plan", info["log"][0])
        self.assertIn("Sales=Values", info["log"][0])
        self.assertIn("PY=PreviousYear", info["log"][0])

    def test_roles_decide_over_the_header(self):
        rows = [["Product", "Plan", "AC"], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows, roles={"Plan": "AC", "AC": "PL"})
        self.assertEqual(info["error"], None)
        self.assertIn("Plan=Values, AC=Plan", info["log"][0])

    def test_roles_that_are_null_or_empty_change_nothing(self):
        for roles in (None, {}):
            info, _ = self.run_script(self.roles_rows(["AC", "PY"]), roles=roles)
            self.assertEqual((info["created"], info["error"]), (1, None))
        info, _ = self.run_script(self.roles_rows(["2025", "2026"]), roles={})
        self.assertEqual(info["created"], 0)
        self.assertIn("Set ROLES", info["error"])

    def test_roles_naming_a_header_that_is_not_in_the_selection_stop(self):
        info, _ = self.run_script(self.roles_rows(["2025", "2026"]), roles={"2025": "PY", "2027": "AC"})
        self.assertEqual(info["created"], 0)
        self.assertIn('ROLES names "2027", which is not a header in the selection', info["error"])
        self.assertIn('"2025", "2026"', info["error"])
        info, _ = self.run_script(self.roles_rows(["2025", "2026"]), roles={"2025 ": "PY"})  # exact text only
        self.assertIn('ROLES names "2025 "', info["error"])

    def test_roles_naming_the_category_column_stop(self):
        info, _ = self.run_script(self.roles_rows(["2025", "2026"]), roles={"Product": "AC"})
        self.assertEqual(info["created"], 0)
        self.assertIn("which is the category column", info["error"])

    def test_a_role_that_is_not_one_of_the_four_stops(self):
        for bad in ("Actual", "ac", "VAR", 3, None):
            info, _ = self.run_script(self.roles_rows(["2025", "2026"]), roles={"2025": bad, "2026": "AC"})
            self.assertEqual(info["created"], 0, bad)
            self.assertIn('ROLES gives "2025" the role', info["error"])
            self.assertIn('not one of "AC", "PY", "PL" or "FC"', info["error"])

    def test_roles_that_are_not_an_object_stop(self):
        for bad in (["AC"], "AC", 5):
            info, _ = self.run_script(self.roles_rows(["2025", "2026"]), roles=bad)
            self.assertEqual(info["created"], 0, bad)
            self.assertIn("ROLES must be null or an object", info["error"])

    def test_two_columns_given_the_same_role_in_roles_stop(self):
        info, _ = self.run_script(self.roles_rows(["2025", "2026"]), roles={"2025": "AC", "2026": "AC"})
        self.assertEqual(info["created"], 0)
        self.assertIn('ROLES gives two columns the role AC ("2025" and "2026")', info["error"])

    def test_a_roles_role_that_a_header_already_holds_stops(self):
        rows = [["Product", "2026", "AC"], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows, roles={"2026": "AC"})
        self.assertEqual(info["created"], 0)
        self.assertIn('ROLES gives "2026" the role AC, which the header "AC" already has', info["error"])
        self.assertIn("Give one of them another role in ROLES, or leave one column out", info["error"])
        rows = [["Product", "Actual", "2026"], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows, roles={"2026": "AC"})
        self.assertEqual(info["created"], 0)
        self.assertIn('ROLES gives "2026" the role AC, which the header "Actual" already has', info["error"])
        self.assertNotIn("Two columns read as", info["error"])

    def test_two_columns_with_one_header_text_that_roles_names_cannot_be_told_apart(self):
        rows = [["Product", "2026", "2026"], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows, roles={"2026": "AC"})
        self.assertEqual(info["created"], 0)
        self.assertIn('ROLES names "2026", but two selected columns have that header text', info["error"])
        self.assertIn("ROLES cannot tell them apart", info["error"])

    def test_two_columns_that_read_alike_without_roles_keep_the_plain_message(self):
        rows = [["Product", "Actual", "AC"], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows)
        self.assertIn('Two columns read as actuals ("Actual" and "AC")', info["error"])
        self.assertNotIn("ROLES", info["error"])

    def test_roles_print_headers_as_json_so_they_can_be_copied(self):
        rows = [["Product", 'Say "AC" \\ now ', "2026"], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows, roles={"Missing": "PY"})
        self.assertIn('The headers are "Say \\"AC\\" \\\\ now ", "2026"', info["error"])

    def test_a_header_with_a_quote_and_a_backslash_can_be_named_in_roles(self):
        head = 'Revenue "AC" \\ 2026'
        rows = [["Product", "2025", head], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows, roles={"2025": "PY", head: "AC"})
        self.assertEqual((info["created"], info["error"]), (1, None))
        self.assertIn(head + "=Values", info["log"][0])
        self.assertIn("2025=PreviousYear", info["log"][0])

    def test_roles_with_a_replaced_prototype_stop(self):
        # JSON.stringify writes {"__proto__": null} as a literal that sets the prototype, so the key never exists.
        for bad in (None, {"AC": "PL"}):
            info, _ = self.run_script(self.roles_rows(["2025", "2026"]), roles={"__proto__": bad, "2026": "AC"})
            self.assertEqual(info["created"], 0, bad)
            self.assertIn("ROLES must be a plain object", info["error"])
            self.assertIn('"__proto__"', info["error"])

    def test_a_non_numeric_column_given_a_role_stops_and_names_the_cell(self):
        rows = [["Product", "2025", "2026"], ["Pens", "1,200", 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows, roles={"2025": "PY", "2026": "AC"})
        self.assertEqual(info["created"], 0)
        self.assertIn('Column "2025" is given the role PY in ROLES but holds text or errors', info["error"])
        self.assertIn('the cell for "Pens" shows "1,200"', info["error"])
        self.assertIn("number stored as text", info["error"])
        rows = [["Product", "Note", "2026"], ["Pens", "high", 1100], ["Pads", "low", 950]]
        info, _ = self.run_script(rows, roles={"Note": "PL"})
        self.assertIn('Column "Note" is given the role PL in ROLES but holds text or errors', info["error"])

    def test_an_empty_column_given_a_role_stops(self):
        rows = [["Product", "2025", "2026"], ["Pens", "", 1100], ["Pads", "", 950]]
        info, _ = self.run_script(rows, roles={"2025": "PY", "2026": "AC"})
        self.assertEqual(info["created"], 0)
        self.assertIn('Column "2025" is given a role in ROLES but holds no numbers', info["error"])

    def test_a_long_text_cell_is_cut_in_the_message(self):
        rows = [["Product", "AC", "PY"], ["Pens", "x" * 100, 1100], ["Pads", 900, 950]]
        info, _ = self.run_script(rows)
        self.assertIn('shows "' + "x" * 40 + '..."', info["error"])


    def test_whole_columns_stop_before_any_cell_is_read(self):
        info, _ = self.run_script(REVENUE, rowCount=1048576, columnCount=3)
        self.assertEqual(info["created"], 0)
        self.assertIn("Select just the data with its header row, not whole columns or rows", info["error"])
        info, _ = self.run_script(REVENUE, rowCount=1000, columnCount=100)  # exactly the limit
        self.assertEqual((info["created"], info["error"]), (1, None))

    def test_hidden_or_filtered_out_rows_stop_and_say_how_to_go_on(self):
        info, _ = self.run_script(COSTS, visibleRowCount=len(COSTS) - 2)
        self.assertEqual(info["created"], 0)
        self.assertIn("The selection has 2 hidden or filtered-out rows", info["error"])
        self.assertIn("a table would add them to its total", info["error"])
        self.assertIn("Copy the visible rows to a plain range", info["error"])
        self.assertIn("clear the filter", info["error"])
        info, _ = self.run_script(COSTS, visibleRowCount=len(COSTS) - 1)
        self.assertIn("The selection has 1 hidden or filtered-out row.", info["error"])
        info, _ = self.run_script(COSTS, visibleRowCount=len(COSTS))
        self.assertEqual((info["created"], info["error"]), (1, None))

    def test_a_row_with_figures_but_no_category_stops(self):
        cases = [
            ([["Product", "AC", "PY"], ["Bikes", 500, 450], ["Helmets", 120, 130], ["", 620, 580]], 'the row after "Helmets"'),
            ([["Product", "AC", "PY"], ["", 500, 450], ["Helmets", 120, 130]], "the first row under the header"),
            ([["Region", "Product", "AC"], ["North", "Bikes", 500], ["  ", "Helmets", 120]], 'the row after "North"'),  # merged
        ]
        for rows, where in cases:
            info, _ = self.run_script(rows)
            self.assertEqual(info["created"], 0, rows)
            self.assertIn("A row of the selection has values but no category (%s)" % where, info["error"])
            self.assertIn("total row without a label", info["error"])
            self.assertIn("merged category cell", info["error"])

    def test_fully_empty_rows_are_still_dropped(self):
        rows = [["Product", "AC", "PY"], ["Bikes", 500, 450], ["", "", ""], ["Helmets", 120, 130], [None, None, None]]
        info, out = self.run_script(rows)
        self.assertEqual((info["created"], info["error"]), (1, None))
        self.assertEqual(json.loads(addin(out)[1]["SourceData"])["range"], "'Zebra BI table'!A3:C5")

    def test_an_empty_category_header_becomes_category(self):
        rows = [["", "AC", "PY"], ["Pens", 1200, 1100], ["Pads", 900, 950]]
        for visual_kind in ("table", "chart"):
            info, out = self.run_script(rows, visual=visual_kind)
            self.assertEqual(info["error"], None)
            cells = self.sheet(out)
            self.assertEqual(cells["A3"], ("inlineStr", "Category"))
            self.assertEqual(cells["A1"][1], "AC vs PY by Category")
            errors, _, _ = C.check(out)
            self.assertEqual(errors, [], visual_kind)
        info, out = self.run_script([[" ", "AC", "PY"], ["Pens", 1200, 1100]], visual="table")
        data = json.loads(json.loads(addin(out)[1]["zebrabi:matrix-data"]))
        self.assertEqual(data["rowFields"], ["Category"])
        self.assertEqual(json.loads(addin(out)[1]["ZBITablesSettings"])["titleText"], "AC vs PY by Category")

    def test_a_workbook_too_large_to_send_stops_and_asks_for_fewer_rows(self):
        rows = [["Product", "AC", "PY"]] + [["Item %05d" % i, 1000 + i, 900 + i] for i in range(10000)]
        info, _ = self.run_script(rows, visual="table")
        self.assertEqual(info["created"], 0)
        self.assertRegex(info["error"], r"^The new workbook would be \d+\.\d MB as sent to Excel, more than the 4 MB")
        self.assertIn("Select fewer rows.", info["error"])
        info, _ = self.run_script(rows[:2001], visual="table")
        self.assertEqual((info["created"], info["error"]), (1, None))

    def test_more_than_three_decimals_keep_the_add_in_default(self):
        rows = [["Region", "AC ratio", "PY ratio"], ["North", 1 / 3, 0.25], ["South", 2 / 3, 0.5]]
        for visual_kind in ("table", "chart"):
            info, out = self.run_script(rows, visual=visual_kind)
            self.assertEqual(info["error"], None)
            self.assertNotIn("decimalPlaces", self.stored(out), visual_kind)
            self.assertIn("labels with 1 decimal place; the values need more than 3", info["log"][0])
            self.assertEqual(self.format_of(out, "B4"), "#,##0.000")

    def test_period_labels_and_headers_choose_the_chart(self):
        cases = [("Close", ["Jan '26", "Feb '26", "Mar '26"], "charts"),
                 ("Close", ["31-Jan-26", "28-Feb-26", "31-Mar-26"], "charts"),
                 ("Close", ["2026-W01", "2026-W02", "2026-W03"], "charts"),
                 ("Close", ["P01", "P02", "P13"], "charts"),
                 ("Months", ["Alpha", "Beta", "Gamma"], "charts"),
                 ("Fyre product", ["Pens", "Pads", "Ink"], "tables"),
                 ("Dayton store", ["Pens", "Pads", "Ink"], "tables")]
        for head, labels, expected in cases:
            rows = [[head, "AC", "PY"]] + [[label, 100 + i, 90 + i] for i, label in enumerate(labels)]
            info, out = self.run_script(rows)
            self.assertEqual(info["error"], None, labels)
            self.assertEqual(addin(out)[0], expected, (head, labels))


if __name__ == "__main__":
    unittest.main()
