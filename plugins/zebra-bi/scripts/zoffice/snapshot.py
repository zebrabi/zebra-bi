"""Snapshot PNGs of each visual, drawn by the Zebra BI renderer in headless Chrome.

Each visual gets a one-chart page that reuses the MCP Apps host shim from assets/story-template.html.
One headless Chrome, driven over the DevTools protocol, opens each page, waits until the renderer has
reported its height (size-changed) and the height holds still, then captures exactly that area at 2x.
A chart that draws past its frame is drawn again in a frame with the room it needs, as long as the picture
stays readable; past that the picture is cut and the build says so (see OVERFLOW and MAX_GROW).
The PNG is what Office shows where the add-in is not installed.
"""
import base64, json, os, re, shutil, struct, sys, tempfile, time, zlib

from . import cdp
from . import ooxml as X

TEMPLATE = os.path.join(X.ASSETS, "..", "story-template.html")
PLACEHOLDER = os.path.join(X.ASSETS, "snapshot-placeholder.png")
WIDTH = 1000
# The add-in lays itself out in the frame Office gives it, at larger type than the chat renderer.
# A short table's own aspect would make that frame too low, so snapshots (and with them the frames,
# which keep the snapshot's aspect so the fallback image is never stretched) are at least this tall.
MIN_ASPECT = 0.45
# Pictures are captured at 2x. The scale is a launch switch, so it reaches every frame. Set through
# Emulation.setDeviceMetricsOverride it does not reach the renderer's sandboxed frame (seen with Chrome 159):
# the chart then draws into a quarter of its frame and the picture shows only its top left part.
SCALE = 2
# The renderer can draw more than the frame it asks for: a table with column groups keeps its natural width,
# and small multiples that wrap into rows need more height than the renderer reports. A live chart scrolls
# there; a picture would lose what is scrolled away. So the frame is measured after the first draw: how far
# any scrollable element overflows, as [dx, dy]. A chart too wide is drawn again in a wider frame; one too tall
# is drawn again in fullscreen mode, where the renderer fills the frame it is given instead of its own height.
OVERFLOW = ("(function(){var dx=0,dy=0;document.querySelectorAll('*').forEach(function(e){"
            "if(e.clientWidth<=50)return;var cs=getComputedStyle(e);"
            "if(/auto|scroll/.test(cs.overflowX))dx=Math.max(dx,e.scrollWidth-e.clientWidth);"
            "if(/auto|scroll/.test(cs.overflowY))dy=Math.max(dy,e.scrollHeight-e.clientHeight);});"
            "return JSON.stringify([dx,dy]);})()")
PAD = 8  # added to the room a redrawn chart is given, so rounding leaves no scrollbar
# A picture is scaled back into the frame it is shown in, so a chart drawn 1.5 times as wide is read at two
# thirds of its type size. A chart that needs more than MAX_GROW times its width is not drawn wider: its
# picture would be complete and unreadable. It stays at its width, is cut, and the build says so. A slide
# scales a tall picture down the same way, so a deck caps the height too (grow_height in snapshot_all).
MAX_GROW = 1.5
MAX_HEIGHT = 2400  # no picture is taller; the browser window is this tall, see _draw
DRAW_TIMEOUT = 30  # seconds a chart has to report its size
CANDIDATES = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
]


def find_chrome():
    env = os.environ.get("ZEBRA_BI_CHROME")
    if env:
        return env if os.path.exists(env) else None
    for c in CANDIDATES:
        if os.path.exists(c):
            return c
    for name in ("google-chrome", "chromium", "chromium-browser", "microsoft-edge"):
        p = shutil.which(name)
        if p:
            return p
    return None


def page(vid, result, renderer_html, width=WIDTH, fill=None):
    """The one-chart page. fill: a frame that many px tall, drawn in fullscreen mode so the chart fills it."""
    import story  # scripts/, which holds zoffice, is on the path wherever zoffice imports
    shim = re.search(r"<script>\s*\(function \(\) \{.*?</script>", X.read(TEMPLATE), re.S).group(0)
    shim = shim.replace("{{VERSION}}", story.version())
    embed = lambda o: json.dumps(o, ensure_ascii=False).replace("<", "\\u003c")
    # Record the height the renderer reports, so the first Chrome pass can read it from the DOM.
    probe = ("<script>window.addEventListener('message',function(e){var m=e.data;"
             "if(m&&m.method==='ui/notifications/size-changed'&&m.params&&m.params.height)"
             "document.body.setAttribute('data-h',Math.ceil(m.params.height));});</script>")
    # The shim sets the frame's height from what the renderer reports; a filled frame keeps the height given here.
    height = "%dpx!important" % fill if fill else "420px"
    return ('<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#fff}'
            'iframe{border:0;display:block;width:%dpx;height:%s}</style></head><body>%s'
            '<iframe data-v="%s"%s></iframe>'
            '<script id="zebra-visuals" type="application/json">%s</script>'
            '<script id="zebra-renderer" type="application/json">%s</script>%s</body></html>'
            % (width, height, probe, vid, ' data-mode="fullscreen"' if fill else "", embed({vid: result}),
               embed(renderer_html), shim))


def _wait_height(ch, timeout=None):
    """The reported height, once it has not changed for a second (the charts animate in)."""
    deadline, last, since = time.time() + (timeout or DRAW_TIMEOUT), None, None
    while time.time() < deadline:
        h = ch.evaluate("document.body.getAttribute('data-h')")
        if h and h == last:
            if time.time() - since >= 1.0:
                return int(h)
        else:
            last, since = h, time.time()
        time.sleep(0.2)
    return None


def _content_bottom(png, scale):
    """Last non-white row of a small 8-bit RGB(A) PNG, in CSS pixels; 0 for a blank picture, None for a PNG of
    another kind. The renderer reports a minimum height, so short tables would otherwise carry a band of white
    below them."""
    if png[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    pos, idat, w = 8, b"", 0
    while pos < len(png):
        n, typ = struct.unpack(">I4s", png[pos:pos + 8])
        body = png[pos + 8:pos + 8 + n]
        if typ == b"IHDR":
            w, h, depth, ctype = struct.unpack(">IIBB", body[:10])
            if depth != 8 or ctype not in (2, 6):
                return None
            bpp = 4 if ctype == 6 else 3
        elif typ == b"IDAT":
            idat += body
        pos += 12 + n
    raw, stride = zlib.decompress(idat), w * bpp
    prev, last, i = bytearray(stride), -1, 0
    for y in range(h):
        f, line = raw[i], bytearray(raw[i + 1:i + 1 + stride])
        i += 1 + stride
        for x in range(stride):
            a = line[x - bpp] if x >= bpp else 0
            b, c = prev[x], (prev[x - bpp] if x >= bpp else 0)
            if f == 1:
                line[x] = (line[x] + a) & 255
            elif f == 2:
                line[x] = (line[x] + b) & 255
            elif f == 3:
                line[x] = (line[x] + (a + b) // 2) & 255
            elif f == 4:
                pa, pb, pc = abs(b - c), abs(a - c), abs(a + b - 2 * c)
                line[x] = (line[x] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        if any(line[x] < 235 for x in range(stride) if bpp == 3 or x % 4 != 3):
            last = y
        prev = line
    return int((last + 1) / scale)


def _draw(ch, path, vid, res, renderer_html, width, fill=None):
    """Draw one visual in a frame `width` wide. Returns the height the renderer reported, None if it never did.

    The window is as tall as the tallest picture: Chrome draws a frame in another process only about 290 px
    past the window, so in a 900 px window every chart taller than 1186 px was captured cut."""
    ch.call("Emulation.setDeviceMetricsOverride", width=width, height=MAX_HEIGHT, deviceScaleFactor=0, mobile=False)
    with open(path, "w", encoding="utf-8") as f:
        f.write(page(vid, res, renderer_html, width, fill))
    ch.call("Page.navigate", url="file://" + path)
    return _wait_height(ch)


def _overflow(ch):
    """(dx, dy): how far the drawn chart overflows its frame, (0, 0) when it fits or cannot be measured."""
    try:
        dx, dy = json.loads(ch.evaluate_in_frame(OVERFLOW) or "[0,0]")
        return (int(dx) if dx > 2 else 0, int(dy) if dy > 2 else 0)
    except (TypeError, ValueError):
        return 0, 0


def _cut(vid, side, needs, shows):
    """Say that a picture is cut. A build prints it; the skill passes it on."""
    what, fix = (("width", "use fewer column groups or scenarios, or split it into several visuals") if side == "right" else
                 ("height", "use fewer small multiples or rows, give it the whole row, or split it into several visuals"))
    print("picture warning: the picture of %r is cut off at the %s: the chart needs %d px of %s and the picture shows %d. "
          "Where the picture stands in for the live chart, the rest is missing; to show it all, %s."
          % (vid, "right" if side == "right" else "bottom", needs, what, shows, fix), file=sys.stderr)


def snapshot_all(results, renderer_path, out_dir, width=WIDTH, min_aspect=MIN_ASPECT, grow_height=None):
    """results: {id: render_visual result}. Returns ({id: png path}, chrome path or None).

    width is the CSS width each chart is drawn at (captured at 2x); min_aspect the lowest height/width kept.
    A chart wider than that, such as a table with column groups, gets a picture as wide as the chart, up to
    MAX_GROW times width. A chart taller than its frame gets a taller picture, up to MAX_HEIGHT; grow_height
    caps that at so many times the height the picture would have had, for a slide, which scales a tall picture
    down to fit its box (a page does not). A chart that needs more than these is not drawn again: its picture
    is cut and a warning names it on stderr."""
    X.build_dir(out_dir)
    binary = find_chrome()
    out = {}
    if not binary:
        placeholder = X.read(PLACEHOLDER, "rb")
        for vid in results:
            out[vid] = X.write_atomic(os.path.join(out_dir, vid + ".png"), placeholder)
        return out, None
    renderer_html = X.read(renderer_path)
    with tempfile.TemporaryDirectory(prefix="zebra-bi-snap-") as tmp:
        ch = cdp.Chrome(binary, os.path.join(tmp, "profile"), flags=["--force-device-scale-factor=%d" % SCALE])
        try:
            for vid, res in results.items():
                w = width
                h = _draw(ch, os.path.join(tmp, vid + ".html"), vid, res, renderer_html, w)
                if not h:
                    raise RuntimeError("snapshot of %r: the renderer never reported a size; the chart did not draw" % vid)
                dx, dy = _overflow(ch)
                if dx and w + dx + PAD <= int(width * MAX_GROW):
                    w = w + dx + PAD
                    h = _draw(ch, os.path.join(tmp, vid + "-wide.html"), vid, res, renderer_html, w)
                    if not h:  # the first drawing is gone, so there is nothing to fall back on
                        raise RuntimeError("snapshot of %r: the chart did not draw again in a wider frame" % vid)
                    dx, dy = _overflow(ch)
                tallest = min(MAX_HEIGHT, int(max(h, w * min_aspect) * grow_height)) if grow_height else MAX_HEIGHT
                if dy and h + dy + PAD <= tallest:
                    h = _draw(ch, os.path.join(tmp, vid + "-tall.html"), vid, res, renderer_html, w, h + dy + PAD)
                    if not h:
                        raise RuntimeError("snapshot of %r: the chart did not draw again in a taller frame" % vid)
                    dx, dy = _overflow(ch)
                if dx:
                    _cut(vid, "right", w + dx, w)
                if dy or h > MAX_HEIGHT:
                    _cut(vid, "bottom", h + dy, min(h, MAX_HEIGHT))
                h = min(h, MAX_HEIGHT)
                small = ch.call("Page.captureScreenshot", format="png", captureBeyondViewport=True,
                                clip={"x": 0, "y": 0, "width": w, "height": h, "scale": 0.1})
                bottom = _content_bottom(base64.b64decode(small["data"]), 0.1 * SCALE)
                if bottom == 0:
                    raise RuntimeError("snapshot of %r: the picture is blank; the chart did not draw" % vid)
                if bottom:
                    h = min(h, bottom + 16)
                h = max(h, int(w * min_aspect))
                shot = ch.call("Page.captureScreenshot", format="png", captureBeyondViewport=True,
                               clip={"x": 0, "y": 0, "width": w, "height": h, "scale": 1})
                out[vid] = X.write_atomic(os.path.join(out_dir, vid + ".png"), base64.b64decode(shot["data"]))
        finally:
            ch.close()
    return out, binary
