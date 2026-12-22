"""Tests for zoffice/snapshot.py: the picture of each visual. Run: python3 -I -m unittest discover tests/scripts

The picture tests draw in headless Chrome (skipped when none is installed) with a stand-in renderer and no
network. The stand-in answers the MCP Apps handshake and draws a bordered box of the size its tool result
names, inside a scrollable frame of the height the result names. So one stand-in plays a chart that fits, a
table wider than its frame and small multiples taller than theirs. In fullscreen mode it fills the frame it is
given, as the Zebra BI renderer does. It can also draw nothing (blank), or stop answering when it is drawn
again (silent_wider_than a width, silent_fullscreen).
"""
import contextlib, io, os, shutil, struct, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.join(os.path.dirname(os.path.dirname(HERE)), "plugins", "zebra-bi")
sys.path.insert(0, os.path.join(PLUGIN, "scripts"))

from zoffice import snapshot as SN  # noqa: E402

# The reported height is 40 when the frame's own width is not the width the host named. That is how the stand-in
# shows a frame drawn at the wrong scale: the chart would fill only part of it.
FAKE_RENDERER = """<!doctype html><html><body style="margin:0"><div id="c"></div><script>
var W = 0, MODE = 'inline';
function send(m) { parent.postMessage(m, '*'); }
window.addEventListener('message', function (e) {
  var m = e.data; if (!m) return;
  if (m.id === 1 && m.result) {
    W = m.result.hostContext.viewport.width; MODE = m.result.hostContext.displayMode;
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  else if (m.method === 'ui/notifications/tool-result') {
    var v = m.params.structuredContent.visual;
    var H = MODE === 'fullscreen' ? window.innerHeight : v.frame_h;
    if (v.silent_wider_than && window.innerWidth > v.silent_wider_than) return;
    if (v.silent_fullscreen && MODE === 'fullscreen') return;
    var box = document.getElementById('c');
    box.style.cssText = 'overflow:auto;width:100%;height:' + H + 'px';
    if (!v.blank) box.innerHTML = '<div style="box-sizing:border-box;border:4px solid #000;height:' + v.natural_h + 'px;width:'
      + (v.natural_w ? v.natural_w + 'px' : '100%') + '"></div>';
    send({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: window.innerWidth === W ? H : 40 } });
  }
});
send({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} });
</script></body></html>"""


def png_size(path):
    with open(path, "rb") as f:
        return struct.unpack(">II", f.read(24)[16:24])


class Page(unittest.TestCase):
    def test_a_filled_frame_is_fullscreen_and_keeps_its_height(self):
        page = SN.page("v1", {}, "<html></html>", 800, fill=500)
        self.assertIn('<iframe data-v="v1" data-mode="fullscreen">', page)
        self.assertIn("height:500px!important", page)
        self.assertIn("displayMode: f.dataset.mode || 'inline'", page)  # the shim passes the frame's mode on

    def test_a_plain_frame_is_inline(self):
        page = SN.page("v1", {}, "<html></html>", 800)
        self.assertIn('<iframe data-v="v1">', page)
        self.assertNotIn("!important", page)


class Overflow(unittest.TestCase):
    def measured(self, value):
        class Frame:
            def evaluate_in_frame(self, expr):
                return value
        return SN._overflow(Frame())

    def test_reads_how_far_the_chart_overflows(self):
        self.assertEqual(self.measured("[208,0]"), (208, 0))
        self.assertEqual(self.measured("[0,70.5]"), (0, 70))

    def test_a_pixel_or_two_is_not_an_overflow(self):
        self.assertEqual(self.measured("[2,1]"), (0, 0))

    def test_a_frame_that_cannot_be_measured_counts_as_fitting(self):
        for value in (None, "", "not json", "[1]", '["a","b"]'):
            self.assertEqual(self.measured(value), (0, 0), value)


@unittest.skipUnless(SN.find_chrome(), "no Chrome, Edge or Chromium installed")
class Pictures(unittest.TestCase):
    WIDTH = 800

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.renderer = os.path.join(self.tmp, "visual.html")
        with open(self.renderer, "w") as f:
            f.write(FAKE_RENDERER)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def picture(self, grow_height=None, **visual):
        """(width, height) of the picture in px, and what the step printed as warnings."""
        results = {"v1": {"structuredContent": {"visual": visual}}}
        with contextlib.redirect_stderr(io.StringIO()) as err:
            snaps, chrome = SN.snapshot_all(results, self.renderer, os.path.join(self.tmp, "snapshots"), self.WIDTH,
                                            min_aspect=0, grow_height=grow_height)
        self.assertTrue(chrome)
        # Only the step's own lines: Python may print a warning of its own there, as it does on Linux for Chrome's exit.
        lines = err.getvalue().splitlines(True)
        self.warnings = "".join(l for l in lines if l.startswith("picture warning:"))
        sys.stderr.write("".join(l for l in lines if not l.startswith("picture warning:")))
        return png_size(snaps["v1"])

    def stops(self, **visual):
        """The message the step stops with. A chart has three seconds to draw here, not thirty."""
        saved, SN.DRAW_TIMEOUT = SN.DRAW_TIMEOUT, 3
        try:
            with self.assertRaises(RuntimeError) as stop:
                self.picture(**visual)
        finally:
            SN.DRAW_TIMEOUT = saved
        return str(stop.exception)

    def test_a_chart_that_fits_fills_its_frame_at_2x(self):
        # 80 px high instead would mean the frame was drawn at another width than the host named
        self.assertEqual(self.picture(frame_h=300, natural_h=300, natural_w=0), (self.WIDTH * 2, 600))
        self.assertEqual(self.warnings, "")

    def test_a_chart_wider_than_its_frame_gets_a_wider_picture(self):
        w, h = self.picture(frame_h=200, natural_h=200, natural_w=1100)
        self.assertEqual(w, (self.WIDTH + 300 + SN.PAD) * 2)  # 1100 natural, 800 given: 300 scrolled away
        self.assertEqual(h, 400)
        self.assertEqual(self.warnings, "")

    def test_a_chart_taller_than_its_frame_is_drawn_again_to_fill_a_taller_one(self):
        w, h = self.picture(frame_h=200, natural_h=500, natural_w=0)
        self.assertEqual(w, self.WIDTH * 2)
        self.assertEqual(h, (200 + 300 + SN.PAD) * 2)  # 500 natural, 200 given: 300 scrolled away
        self.assertEqual(self.warnings, "")

    def test_a_chart_too_wide_and_too_tall_gets_both(self):
        w, h = self.picture(frame_h=200, natural_h=500, natural_w=1100)
        self.assertEqual(w, (self.WIDTH + 300 + SN.PAD) * 2)
        self.assertEqual(h, (200 + 300 + SN.PAD) * 2)
        self.assertEqual(self.warnings, "")

    # Chrome draws a frame only a little past the browser window: in a 900 px window both of these were cut at 1186 px.
    def test_a_chart_far_taller_than_its_frame_is_captured_whole(self):
        self.assertEqual(self.picture(frame_h=200, natural_h=1500, natural_w=0), (self.WIDTH * 2, (200 + 1300 + SN.PAD) * 2))
        self.assertEqual(self.warnings, "")

    def test_a_chart_that_reports_a_great_height_is_captured_whole(self):
        self.assertEqual(self.picture(frame_h=1500, natural_h=1500, natural_w=0), (self.WIDTH * 2, 3000))

    def test_a_chart_too_wide_to_read_keeps_its_width_and_the_cut_is_named(self):
        w, _ = self.picture(frame_h=200, natural_h=200, natural_w=1300)  # 1300 > 800 * MAX_GROW
        self.assertEqual(w, self.WIDTH * 2)
        self.assertIn("picture warning: the picture of 'v1' is cut off at the right: "
                      "the chart needs 1300 px of width and the picture shows 800.", self.warnings)

    def test_a_chart_taller_than_the_tallest_picture_keeps_its_height_and_the_cut_is_named(self):
        tall = SN.MAX_HEIGHT + 600
        self.assertEqual(self.picture(frame_h=200, natural_h=tall, natural_w=0), (self.WIDTH * 2, 400))
        self.assertIn("picture warning: the picture of 'v1' is cut off at the bottom: "
                      "the chart needs %d px of height and the picture shows 200." % tall, self.warnings)

    def test_a_caller_can_cap_how_tall_a_chart_is_drawn_again(self):  # a slide: 1.5 times 200 is 300
        self.assertEqual(self.picture(grow_height=1.5, frame_h=200, natural_h=290, natural_w=0), (self.WIDTH * 2, 298 * 2))
        self.assertEqual(self.warnings, "")
        self.assertEqual(self.picture(grow_height=1.5, frame_h=200, natural_h=700, natural_w=0), (self.WIDTH * 2, 400))
        self.assertIn("cut off at the bottom: the chart needs 700 px of height and the picture shows 200.", self.warnings)

    # After a redraw the first drawing is gone, so a chart that does not draw again stops the build: no blank picture.
    def test_a_chart_that_does_not_draw_again_wider_stops_the_build(self):
        self.assertIn("'v1': the chart did not draw again in a wider frame",
                      self.stops(frame_h=200, natural_h=200, natural_w=1100, silent_wider_than=self.WIDTH))

    def test_a_chart_that_does_not_draw_again_taller_stops_the_build(self):
        self.assertIn("'v1': the chart did not draw again in a taller frame",
                      self.stops(frame_h=200, natural_h=500, natural_w=0, silent_fullscreen=True))

    def test_a_blank_picture_stops_the_build(self):
        self.assertIn("'v1': the picture is blank", self.stops(frame_h=300, natural_h=300, natural_w=0, blank=True))


if __name__ == "__main__":
    unittest.main()
