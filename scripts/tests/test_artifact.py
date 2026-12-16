"""Tests for artifact.py. Run: python3 -I -m unittest discover <plugin>/scripts/tests

The page tests assemble the artifact page from a three-chart story. The build tests draw the chart
pictures in headless Chrome (skipped when none is installed) with the stand-in renderer and cached
visuals of test_pdf, so nothing goes over the network.
"""
import contextlib, io, json, os, re, shutil, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
sys.path.insert(0, HERE)

import artifact as A  # noqa: E402
import brand as B  # noqa: E402
import story as S  # noqa: E402
from zoffice import snapshot as SN  # noqa: E402
from test_pdf import ARGS, STORY, Base as PdfBase, rows_story, widths_story  # noqa: E402

URL = "https://claude.ai/artifact/AbC123xyz"


def results():
    return {vid: {"content": [{"type": "text", "text": "ok"}], "structuredContent": {"visual": {"title": "</script><b>" + a["title"]}}}
            for vid, a in ARGS.items()}


class Page(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.brand = B.load(start=self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def page(self, live=False, story=None, width=A.WIDTH):
        story = story or json.loads(json.dumps(STORY))
        sizes = {vid: (760, 300) for vid in ARGS}
        return A.assemble_page(story, results(), self.brand, sizes, live, "ab" * 32, width)

    def test_pictures_by_default(self):
        page = self.page()
        self.assertIsNone(re.search(r"<(!doctype|html|head|body)\b", page, re.I))  # the artifact host adds the document
        self.assertNotIn("{{", page)
        for vid in ARGS:
            self.assertIn('<img src="charts/%s.png" width="760" height="300"' % vid, page)
        self.assertNotIn("<iframe", page)
        self.assertNotIn("<script", page)  # no renderer, no host: nothing runs
        self.assertIn("Look at <b>this</b>.", page)
        self.assertIn("Source: Test data.", page)

    def test_title_is_a_name_from_the_kicker(self):
        story = dict(json.loads(json.dumps(STORY)), kicker="P&L · October 2026 close")
        self.assertEqual(A.page_title(story), "P&L October 2026 close")
        self.assertIn("<title>P&amp;L October 2026 close</title>", self.page(story=story))
        self.assertEqual(A.page_title({"title": "Sales grew"}), "Sales grew")

    def test_live_keeps_pictures_and_loads_the_renderer_file(self):
        page = self.page(live=True)
        for vid in ARGS:
            self.assertRegex(page, r'<figure class="zs-plate" data-v="%s" data-w="760" data-h="300"><img src="charts/%s.png"[^>]*><iframe title="[^"]*" scrolling="no"></iframe></figure>' % (vid, vid))
        self.assertIn("fetch('zebra-renderer.txt')", page)
        # the renderer's start-up new URL(origin + pathname) throws in a blob: frame; the host disables it
        self.assertIn("self.location.origin!==\"null\"').join('false')", page)
        self.assertIn("!== '%s'" % ("ab" * 32), page)  # checked against the build's renderer
        self.assertIn("version: '%s'" % S.version(), page)
        data = re.search(r'<script id="zebra-visuals" type="application/json">(.*?)</script>', page, re.S).group(1)
        self.assertNotIn("<", data)  # a result cannot close its script element
        self.assertEqual(json.loads(data), results())

    def test_live_frames_start_one_at_a_time(self):
        # every frame parses the whole renderer on the page's main thread: started together, no chart goes live
        # until all have parsed, so the host starts the next frame once the last has loaded (or LOAD_WAIT passed)
        page = self.page(live=True)
        self.assertNotIn("plates.forEach(function (p) { load(p, url); });", page)
        self.assertIn("plates.forEach(function (p) { ro.observe(p); });", page)  # queued in page order as observed
        self.assertIn("if (busy || !queue.length) return;", page)
        self.assertIn("timer = setTimeout(done, LOAD_WAIT);", page)
        self.assertIn("f.removeEventListener('load', loaded); done();", page)

    def test_live_charts_are_drawn_once(self):
        # a width change used to send the figure back to its picture and load the renderer again (a flicker on every
        # resize, and on every tab switch for figures that were hidden); now the drawn chart gets its new width in place
        page = self.page(live=True)
        self.assertNotIn("removeAttribute('data-live')", page)
        self.assertNotIn("about:blank", page)
        self.assertNotIn("addEventListener('resize'", page)
        self.assertIn("new ResizeObserver(", page)
        self.assertIn("method: 'ui/notifications/host-context-changed', params: { maxWidth: w, viewport: { width: w } }", page)
        # a figure with no width (hidden) is not drawn until it has one
        self.assertIn("while (queue.length && !queue[0].clientWidth) queue.shift();", page)

    def test_live_charts_fade_in_once_painted(self):
        # the swap used to be a hard cut at the renderer's size message, before the chart had necessarily painted;
        # now the frame is shown once it holds a drawn chart and two frames have passed, fading in over the picture
        page = self.page(live=True)
        self.assertIn("if (st.sent) reveal(f, st);", page)
        self.assertNotIn("if (st.sent) st.plate.setAttribute('data-live', 'ready');", page)
        self.assertIn("win.requestAnimationFrame(function () { win.requestAnimationFrame(show); });", page)
        self.assertIn("return r.width > 40 && r.height > 40 && !s.closest('button');", page)  # not the toolbar's icon
        # a plain transition on a state the script sets; no CSS animation, no delay
        self.assertIn("visibility: hidden; opacity: 0; background: #fff; transition: opacity .35s ease; }", page)
        self.assertIn('.zs-plate[data-live] iframe { visibility: visible; opacity: 1; }', page)
        self.assertIn('.zs-plate[data-live="ready"] img { display: none; }', page)
        self.assertNotIn("@keyframes", page)
        self.assertNotIn("animation", page)

    def test_live_charts_are_never_left_invisible(self):
        # both steps of the reveal run on timers, so a frame that never reports a paint (hidden mid-load, a stalled
        # requestAnimationFrame, a virtual clock) still ends shown, and the end state does not wait for transitionend
        page = self.page(live=True)
        self.assertIn("var PAINT_WAIT = 600;", page)
        self.assertIn("setTimeout(show, PAINT_WAIT);", page)
        self.assertIn("var FADE = 350;", page)
        self.assertIn("setTimeout(function () { st.plate.setAttribute('data-live', 'ready'); }, FADE);", page)
        self.assertNotIn("addEventListener('transitionend'", page)
        self.assertIn("transition: opacity .35s ease;", page)  # FADE matches the transition in the page's style

    def test_a_chart_hidden_before_it_starts_is_not_drawn_at_zero_width(self):
        page = self.page(live=True)
        self.assertIn("var w = state.get(f).plate.clientWidth || state.get(f).width;", page)

    def test_the_column_is_760_unless_the_story_sets_another(self):
        self.assertIn(".zs { max-width: 47.5rem;", self.page())
        self.assertIn(".zs { max-width: 60.5rem;", self.page(width=968))
        self.assertEqual(A.page_width({}), 760)
        self.assertEqual(A.page_width({"page_width": 968}), 968)
        self.assertEqual(A.page_width({"page_width": 968}, 1000), 1000)  # --width wins
        for bad in (300, 5000, "968", 968.0, True):
            with self.subTest(width=bad), self.assertRaises(SystemExit):
                A.page_width({"page_width": bad})
        self.assertEqual(A.picture_widths(rows_story(), 968), {"v1": 474, "v2": 309, "v3": 309})

    def test_rows_put_cells_side_by_side(self):
        story = rows_story()
        self.assertEqual(A.picture_widths(story), {"v1": 370, "v2": 240, "v3": 240})  # (760 - gaps) / cells
        page = self.page(story=story)
        self.assertIn('<section class="zs-section zs-row zs-cols-2"><div class="zs-cell"><figure class="zs-plate" data-v="v1"', page)
        self.assertIn('</figure><div class="zs-text zs-note"><p>V1 rose <b>+5%</b>.</p></div></div>', page)
        self.assertIn('<div class="zs-text"><p>Key <b>message</b>.</p></div></section>', page)
        self.assertIn('<section class="zs-section zs-row zs-cols-3"><figure class="zs-plate" data-v="v2"', page)
        self.assertIn('alt="Zebra BI chart: Chart 2."', page)
        self.assertIn(".zs-cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }", page)

    def test_sections_narrower_than_the_dashboard_share_a_row(self):
        story = widths_story(12, 6, 6)
        self.assertEqual(A.picture_widths(story), {"v1": 760, "v2": 370, "v3": 370})
        page = self.page(story=story)
        self.assertIn('<section class="zs-section"><div class="zs-text"><h2>Finding 1</h2>', page)
        self.assertIn('<section class="zs-section zs-row zs-cols-2"><div class="zs-cell"><div class="zs-text"><h2>Finding 2</h2>', page)
        self.assertIn('</figure></div><div class="zs-cell"><div class="zs-text"><h2>Finding 3</h2>', page)

    def test_a_chart_message_sits_above_its_picture(self):
        story = rows_story()
        story["rows"][1]["cells"][0]["message"] = "V2 fell **−3%**"
        page = self.page(story=story)
        self.assertIn('<div class="zs-cell"><p class="zs-msg">V2 fell <b>−3%</b></p><figure class="zs-plate" data-v="v2"', page)
        self.assertIn(".zs-msg {", page)

    def test_live_draws_the_charts_in_rows(self):
        page = self.page(live=True, story=rows_story())
        data = re.search(r'<script id="zebra-visuals" type="application/json">(.*?)</script>', page, re.S).group(1)
        self.assertEqual(sorted(json.loads(data)), ["v1", "v2", "v3"])
        self.assertEqual(page.count('<iframe title='), 3)

    def test_story_text_is_escaped(self):
        story = dict(json.loads(json.dumps(STORY)), title="<img src=x onerror=alert(1)> grew")
        page = self.page(story=story)
        self.assertNotIn("<img src=x", page)
        self.assertIn("&lt;img src=x onerror=alert(1)&gt; grew", page)

    def test_only_google_fonts_load(self):
        self.assertEqual(A.font_link({"fonts": {"web_css": "https://example.com/f.css"}}), "")
        self.assertIn("https://fonts.googleapis.com/css2?family=Inter", A.font_link({"fonts": {"web_css": "https://fonts.googleapis.com/css2?family=Inter"}}))

    def test_record_refuses_anything_but_an_artifact_url(self):
        for bad in ("https://example.com/artifact/x", "javascript:alert(1)", "https://claude.ai/chat/abc"):
            with self.subTest(url=bad), self.assertRaises(SystemExit):
                A.record(self.tmp, bad)


class NoBrowser(PdfBase):
    def test_no_browser_stops_before_anything_is_sent(self):
        saved = os.environ.get("ZEBRA_BI_CHROME")
        os.environ["ZEBRA_BI_CHROME"] = os.path.join(self.tmp, "no-such-browser")
        try:
            with self.assertRaises(SystemExit) as cm, contextlib.redirect_stdout(io.StringIO()) as out:
                A.build(self.story_dir)
        finally:
            if saved is None:
                del os.environ["ZEBRA_BI_CHROME"]
            else:
                os.environ["ZEBRA_BI_CHROME"] = saved
        self.assertTrue(str(cm.exception.code).startswith("The artifact needs Google Chrome"))
        self.assertEqual(out.getvalue(), "")
        self.assertFalse(os.path.exists(os.path.join(self.story_dir, "artifact")))


@unittest.skipUnless(SN.find_chrome(), "no Chrome, Edge or Chromium installed")
class Build(PdfBase):
    def setUp(self):
        super().setUp()
        self.renderer(300)

    def build(self, live=False):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            A.build(self.story_dir, live)
        return json.loads(out.getvalue()[out.getvalue().index("{"):])

    def test_pictures_at_the_column_width(self):
        info = self.build()
        self.assertEqual(sorted(info["files"]), ["charts/%s.png" % v for v in sorted(ARGS)])
        for path in info["files"].values():
            w, h = A.png_size(path)
            self.assertEqual(w, A.WIDTH * 2)
            self.assertLess(h, 2 * 420)  # cropped to the drawn chart, not padded
        self.assertFalse(info["live"])
        self.assertIsNone(info["url"])
        self.assertTrue(os.path.isfile(info["page"]))
        self.assertEqual(info["title"], "Sales grew")

    def test_charts_in_rows_are_drawn_at_their_cell_width(self):
        with open(os.path.join(self.story_dir, "story.json"), "w") as f:
            json.dump(rows_story(), f)
        info = self.build()
        widths = {vid: A.png_size(info["files"]["charts/%s.png" % vid])[0] for vid in ARGS}
        self.assertEqual(widths, {"v1": 740, "v2": 480, "v3": 480})  # captured at 2x

    def test_a_wider_page_draws_its_pictures_at_its_width(self):
        story = json.loads(json.dumps(STORY))
        story["page_width"] = 968
        with open(os.path.join(self.story_dir, "story.json"), "w") as f:
            json.dump(story, f)
        info = self.build()
        self.assertEqual(info["width"], 968)
        for path in info["files"].values():
            self.assertEqual(A.png_size(path)[0], 968 * 2)
        with open(info["page"], encoding="utf-8") as f:
            self.assertIn(".zs { max-width: 60.5rem;", f.read())

    def test_switching_back_from_live_drops_the_renderer(self):
        info = self.build(live=True)
        self.assertIn(A.RENDERER_FILE, info["files"])
        with open(info["files"][A.RENDERER_FILE], encoding="utf-8") as f:
            self.assertIn("ui/initialize", f.read())
        with contextlib.redirect_stdout(io.StringIO()):
            A.record(self.story_dir, URL)
        info = self.build()
        self.assertEqual(info["remove"], [A.RENDERER_FILE])
        self.assertEqual(info["url"], URL)


if __name__ == "__main__":
    unittest.main()
