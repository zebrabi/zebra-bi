"""Tests for the scorecard layout of the artifact page (artifact.py). Run: python3 -I -m unittest discover <plugin>/scripts/tests

The page tests assemble the bundled example (assets/scorecard-sample: invented numbers, cached results) and small
stories built here. The build test draws the example's pictures with the stand-in renderer of test_pdf (skipped when
no Chrome is installed), so nothing goes over the network.
"""
import contextlib, io, json, os, re, shutil, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import artifact as A  # noqa: E402
import brand as B  # noqa: E402
import office as O  # noqa: E402
import pdf as P  # noqa: E402
import story as S  # noqa: E402
from zoffice import snapshot as SN  # noqa: E402
from test_pdf import STORY, Base as PdfBase  # noqa: E402

SAMPLE = os.path.join(HERE, "..", "..", "assets", "scorecard-sample")


def sample():
    with open(os.path.join(SAMPLE, "story.json"), encoding="utf-8") as f:
        story = json.load(f)
    results = {}
    for vid in story["visuals"]:
        with open(os.path.join(SAMPLE, "visuals", vid + ".json"), encoding="utf-8") as f:
            results[vid] = json.load(f)["result"]
    return story, results


def monthly(rows, cmp="PY", **extra):
    """render_visual arguments of a monthly chart: rows are [month, AC, cmp]."""
    args = {"title": "T", "chart_type": "variance", "category_columns": ["Month"], "time_axis": "month",
            "measure": {"name": "Revenue", "Val": "AC", cmp: cmp}, "columns": ["Month", "AC", cmp], "rows": rows}
    args.update(extra)
    return args


def card(items, switches=None, **story):
    """A one-section scorecard story over the visuals v1 (AC vs PY), v2 (AC vs PL) and v3 (AC only)."""
    visuals = {"v1": {"args": monthly([["Jan", 100, 90], ["Feb", 120, 100]])},
               "v2": {"args": monthly([["Jan", 50, 40], ["Feb", 60, 80]], cmp="PL")},
               "v3": {"args": {"title": "T3", "chart_type": "bar", "category_columns": ["Region"],
                               "measure": {"name": "Units", "Val": "AC"}, "columns": ["Region", "AC"], "rows": [["N", 3], ["S", 4]]}}}
    sec = {"title": "Results", "items": items}
    if switches:
        sec["switches"] = switches
    out = {"title": "Key message", "visuals": visuals, "scorecard": {"sections": [sec]}}
    out.update(story)
    return out


def exits(fn, *args):
    """The one line a refusal stops with."""
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            fn(*args)
        except SystemExit as e:
            return str(e.code)
    raise AssertionError("did not stop")


class Page(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.brand = B.load(start=self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def page(self, story, results=None, live=False, width=A.WIDTH):
        results = results or {vid: {"structuredContent": {"visual": {"title": vid}}} for vid in story["visuals"]}
        sizes = {vid: (w, 300) for vid, w in A.picture_widths(story, width).items()}
        return A.assemble_page(story, results, self.brand, sizes, live, "ab" * 32, width)

    def test_a_story_without_a_scorecard_gets_none_of_it(self):
        for live in (False, True):
            page = self.page(json.loads(json.dumps(STORY)), live=live)
            for mark in ("zs-sc", "zs-sum", "zs-switch", "zs-shimmer", "zs-off", "data-pictures", "{{"):
                self.assertNotIn(mark, page)
            if live:  # the shared live host is left exactly as it is
                for old, new in A.LIVE_HOOKS:
                    self.assertIn(old, page)
                    self.assertNotIn(new, page)

    def test_the_example_lays_out_summary_sections_switches_and_statuses(self):
        story, results = sample()
        page = self.page(story, results)
        self.assertRegex(page, r"</header>\s*<dl class=\"zs-sum\"><div><dt>Growing</dt><dd>")  # under the headline
        self.assertEqual(len(re.findall(r"<div><dt>", page)), len(story["scorecard"]["summary"]))
        self.assertIn('<h2>Commercial results<span class="zs-tag">Lagging</span></h2>', page)
        self.assertEqual(page.count('class="zs-section zs-sc"'), 3)
        self.assertIn('<div class="zs-switch" role="group" aria-label="Unit"><button type="button" data-i="0" aria-pressed="true">Revenue</button>'
                      '<button type="button" data-i="1" aria-pressed="false">Customers</button></div>', page)
        self.assertEqual(page.count("<figure"), len(story["visuals"]))  # each visual once, every view in the page
        self.assertIn('<span class="zs-status zs-off-track">Off track</span>', page)
        # the charts of the first view are shown; the rest are laid out at their width, out of flow
        shown = re.findall(r'<div class="zs-item zs-w\d+"[^>]*><p class="zs-msg">.*?<figure class="zs-plate" data-v="([a-z-]+)"', page)
        self.assertEqual(shown[:2], ["revenue-all", "revenue-product-all"])
        off = re.findall(r'<div class="zs-item zs-w\d+ zs-off"[^>]*>.*?data-v="([a-z-]+)"', page)
        self.assertIn("customers-partner", off)
        self.assertNotIn("revenue-all", off)
        self.assertIn('data-v="new-customers-partner"', page)
        self.assertRegex(page, r'<div class="zs-item zs-w6 zs-off" data-s1="1"><p class="zs-msg"><span class="zs-status zs-off-track">Off track</span>New partner customers')
        self.assertIn('<script>\n(function () {\n  // Scorecard switches.', page)
        self.assertNotIn("<iframe", page)  # pictures: no renderer, no frames
        self.assertNotIn("zs-shimmer", page)

    def test_a_heading_reads_its_figures_from_the_visual(self):
        story, results = sample()
        page = self.page(story, results)
        rows = story["visuals"]["revenue-all"]["args"]["rows"]
        total = results["revenue-all"]["structuredContent"]["visual"]["grand_total"]
        last = A.number(rows[-1][1], {})
        ytd = A.number(total["ac"], {})
        self.assertIn("All channels, revenue: Nov %s, " % last, page)
        self.assertIn("; %s year to date, " % ytd, page)
        self.assertIn("Trials: 6,728 this year, %s1,404 against plan" % A.MINUS, page)  # "scale": "none"

    def test_heading_tokens(self):
        args = monthly([["Jan", 100, 80], ["Feb", 1250000, 1000000]])
        res = {"structuredContent": {"visual": {"grand_total": {"ac": 1250100, "py": 1000080}}}}
        h = lambda text, figures=None: A.heading("v", text, args, res, figures or {})
        self.assertEqual(h("Plain text, no figures"), "Plain text, no figures")
        self.assertEqual(h("{period}: {last} against {last_py}"), "Feb: 1.3M against 1.0M")
        self.assertEqual(h("{last_vs_py}, {last_vs_py_pct}"), "+250.0k, +25%")
        self.assertEqual(h("{total}", {"scale": "none"}), "1,250,100")
        self.assertEqual(h("{total}", {"scale": "none", "decimals": 1}), "1,250,100.0")
        self.assertEqual(h("{total_vs_py_pct}"), "+25%")
        down = monthly([["Jan", 95, 100]])
        self.assertEqual(A.heading("v", "{last_vs_py} {last_vs_py_pct}", down, {}, {}), A.MINUS + "5 " + A.MINUS + "5.0%")
        # without a grand total in the result, a summing measure adds its rows
        self.assertEqual(A.heading("v", "{total}", args, {}, {"scale": "none"}), "1,250,100")

    def test_a_heading_that_cannot_be_read_stops(self):
        args = monthly([["Jan", 100, 80], ["Feb", 120, 90]])
        self.assertIn("{last}, {total}, {period}", exits(A.heading, "v", "{lastt}", args, {}, {}))
        self.assertIn("needs a PL column", exits(A.heading, "v", "{last_vs_pl}", args, {}, {}))
        table = dict(args, time_axis=None)
        self.assertIn("need a time_axis", exits(A.heading, "v", "{last}", table, {}, {}))
        grouped = dict(args, group_columns=["Region"])
        self.assertIn("need a time_axis, one category column and no groups", exits(A.heading, "v", "{period}", grouped, {}, {}))
        ratio = dict(args, totals=[[None, 1, 1]])
        self.assertIn("no AC total", exits(A.heading, "v", "{total}", ratio, {}, {}))
        zero = monthly([["Jan", 100, 0]])
        self.assertIn("divides by a PY of zero", exits(A.heading, "v", "{last_vs_py_pct}", zero, {}, {}))
        blank = monthly([["Jan", 100, None]])
        self.assertIn("blank PY value", exits(A.heading, "v", "{last_py}", blank, {}, {}))
        self.assertIn("a text item's heading cannot read figures", exits(A.heading, None, "{last}", {}, {}, {}))

    def test_status_is_in_words_and_needs_a_comparison(self):
        page = self.page(card([{"visual": "v1", "status": "at risk", "heading": "H"}, {"text": "No figure", "status": "On track"}]))
        self.assertIn('<span class="zs-status zs-at-risk">At risk</span>H', page)
        self.assertIn('<span class="zs-status zs-on-track">On track</span>', page)
        self.assertIn("status is one of On track, At risk, Off track",
                      exits(self.page, card([{"visual": "v1", "status": "Green"}])))
        self.assertIn("has no plan, previous period or forecast; leave the status out",
                      exits(self.page, card([{"visual": "v3", "status": "On track"}])))
        page = self.page(card([{"visual": "v3", "heading": "No status where nothing compares"}]))
        self.assertNotIn('<span class="zs-status', page)
        self.assertNotIn("<script", page)  # no switches, no live charts: nothing runs

    def test_switches_and_views_are_checked(self):
        sw = [{"label": "Unit", "values": ["Revenue", "Customers"]}]
        page = self.page(card([{"visual": "v1", "views": {"Unit": "Revenue"}}, {"visual": "v2", "views": {"Unit": ["Customers"]}},
                               {"visual": "v3"}], sw))
        self.assertIn('<div class="zs-item zs-w12" data-s0="0">', page)
        self.assertIn('<div class="zs-item zs-w12 zs-off" data-s0="1">', page)
        self.assertIn('<div class="zs-item zs-w12"><figure class="zs-plate" data-v="v3"', page)  # in every view
        self.assertIn("name a switch of its section and values it has",
                      exits(self.page, card([{"visual": "v1", "views": {"Unit": "Logos"}}], sw)))
        self.assertIn("name a switch of its section", exits(self.page, card([{"visual": "v1", "views": {"Region": "N"}}], sw)))
        self.assertIn("2 to 6 different names", exits(self.page, card([{"visual": "v1"}], [{"label": "Unit", "values": ["One"]}])))
        self.assertIn("is on the scorecard twice", exits(self.page, card([{"visual": "v1"}, {"visual": "v1"}])))
        self.assertIn("not in visuals", exits(self.page, card([{"visual": "v9"}])))
        self.assertIn("width is a whole number of columns from 3 to 12", exits(self.page, card([{"visual": "v1", "width": 2}])))
        self.assertIn('an item is {"visual": id} or {"text": ...}', exits(self.page, card([{"visual": "v1", "text": "both"}])))

    def test_items_are_drawn_at_their_grid_width(self):
        self.assertEqual(A.span_width(760, 12), 760)
        self.assertEqual(A.span_width(760, 6), (760 - A.GAP) // 2)  # as two cells of a row
        self.assertEqual(A.span_width(760, 4), (760 - 2 * A.GAP) // 3)
        self.assertEqual(A.span_width(968, 3), 227)
        story = card([{"visual": "v1", "width": 6}, {"visual": "v2", "width": 6}, {"visual": "v3"}])
        self.assertEqual(A.picture_widths(story, 760), {"v1": 370, "v2": 370, "v3": 760})
        self.assertEqual(A.page_visuals(story), ["v1", "v2", "v3"])
        # sections and rows stay for the PDF and deck; the page shows the scorecard only
        both = dict(card([{"visual": "v2"}]), sections=[{"heading": "S", "visual": "v1"}])
        self.assertEqual(A.page_visuals(both), ["v2"])
        self.assertNotIn('data-v="v1"', self.page(both))

    def test_live_scorecard_has_a_skeleton_and_no_picture_swap(self):
        story, results = sample()
        page = self.page(story, results, live=True)
        self.assertIn(".zs-sc .zs-plate:not(.zs-pic) img { opacity: 0; }", page)
        self.assertIn("@keyframes zs-shimmer", page)
        self.assertIn("prefers-reduced-motion", page)
        for old, new in A.LIVE_HOOKS:  # a renderer that cannot load shows the pictures; views shown load first
            self.assertIn(new, page)
            self.assertNotIn(old, page)
        self.assertIn("p.classList.add('zs-pic'); }, %d);" % A.STUCK, page)
        data = json.loads(re.search(r'<script id="zebra-visuals" type="application/json">(.*?)</script>', page, re.S).group(1))
        self.assertEqual(sorted(data), sorted(story["visuals"]))
        self.assertNotIn("dispatchEvent", page)  # a switch sends no resize

    def test_story_text_is_escaped_and_never_a_placeholder(self):
        story = card([{"visual": "v1", "heading": "<i>{{TITLE}}</i>", "note": "a <b>note</b>"}],
                     scorecard=None)
        story["scorecard"] = {"summary": [{"label": "<script>", "text": "{{LIVE}} and **bold**"}],
                              "sections": [{"title": "<T>", "tag": "<t>", "description": "d & d", "items": [{"visual": "v1", "heading": "{{KPIS}}"}]}]}
        page = self.page(story)
        self.assertIn("<dt>&lt;script&gt;</dt><dd>{{LIVE}} and <b>bold</b></dd>", page)
        self.assertIn("<h2>&lt;T&gt;<span class=\"zs-tag\">&lt;t&gt;</span></h2><p class=\"zs-desc\">d &amp; d</p>", page)
        self.assertIn('<p class="zs-msg">{{KPIS}}</p>', page)

    def test_a_scorecard_needs_sections_with_items(self):
        self.assertIn('give {"sections": [...]}', exits(self.page, dict(card([]), scorecard={"sections": []})))
        self.assertIn("needs items", exits(self.page, card([])))
        self.assertIn('each row is {"label": ..., "text": ...}',
                      exits(self.page, dict(card([{"visual": "v1"}]), scorecard={"summary": ["x"], "sections": card([{"visual": "v1"}])["scorecard"]["sections"]})))


class OtherBuilds(unittest.TestCase):
    """The PDF and the deck lay out sections and rows: a scorecard-only story stops with one line, before any call."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.story_dir = os.path.join(self.tmp, "review")
        os.makedirs(self.story_dir)
        with open(os.path.join(self.story_dir, "story.json"), "w") as f:
            json.dump(card([{"visual": "v1"}]), f)
        self.saved = P.SN.find_chrome

    def tearDown(self):
        P.SN.find_chrome = self.saved
        shutil.rmtree(self.tmp)

    def test_pdf(self):
        P.SN.find_chrome = lambda: "chrome"
        self.assertIn("only the artifact page builds (story-artifact)", exits(P.build, self.story_dir))
        self.assertEqual(os.listdir(self.story_dir), ["story.json"])

    def test_deck_and_workbook(self):
        self.assertIn("only the artifact page builds (story-artifact)", exits(O.build, self.story_dir, ["pptx", "xlsx"]))
        self.assertEqual(os.listdir(self.story_dir), ["story.json"])


@unittest.skipUnless(SN.find_chrome(), "no Chrome, Edge or Chromium installed")
class Build(PdfBase):
    """The example builds offline from its cached results, each picture at its item's width."""

    def setUp(self):
        super().setUp()
        self.renderer(300)
        shutil.rmtree(self.story_dir)
        shutil.copytree(SAMPLE, self.story_dir)

    def build(self, live=False):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            A.build(self.story_dir, live)
        return json.loads(out.getvalue()[out.getvalue().index("{"):])

    def test_the_example_builds_with_and_without_live(self):
        story, _ = sample()
        widths = A.picture_widths(story, A.WIDTH)
        info = self.build()
        self.assertEqual(sorted(info["files"]), sorted("charts/%s.png" % v for v in story["visuals"]))
        for vid, w in widths.items():
            self.assertEqual(A.png_size(info["files"]["charts/%s.png" % vid])[0], w * 2)  # captured at 2x
        self.assertEqual(sorted(set(widths.values())), [370, 760])
        info = self.build(live=True)
        self.assertIn(A.RENDERER_FILE, info["files"])
        with open(info["page"], encoding="utf-8") as f:
            page = f.read()
        self.assertEqual(page.count("<iframe"), len(story["visuals"]))
        self.assertIn("zs-shimmer", page)


if __name__ == "__main__":
    unittest.main()
