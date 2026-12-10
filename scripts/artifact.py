#!/usr/bin/env python3
"""artifact.py: lay out a Zebra BI data story as a Claude artifact (a plain page) with its Zebra BI charts.

  python3 -I artifact.py build <story-dir> [--live] [--brand <dir>] [--width <px>]
  python3 -I artifact.py record <story-dir> <artifact-url>

`build` reuses story.py: every visual in story.json is rendered (or reused from visuals/<id>.json),
then each chart is drawn by the Zebra BI renderer in headless Chrome at the width it is shown at (the
page's column, or its cell when a row puts cells side by side) and captured at 2x (zoffice.snapshot).
The column is 760 CSS px unless the story sets "page_width" or the build is given --width: both the page's
column and the pictures follow it, so a picture is never scaled to a width it was not drawn at.
<story-dir> may also be a report builder folder (report.zbreport): its rows become the page's rows. It writes <story-dir>/artifact/: index.html (the page, a fragment
the artifact host wraps in its own document) and charts/<id>.png. With --live it also writes
zebra-renderer.txt, the renderer the page loads to draw each chart live in place of its picture; the
pictures stay when it cannot. It prints JSON: the page to publish, the files to publish with it
({published path: local path}), the paths an earlier publish has that this one drops (to publish as
null), the page title, a one-sentence description and the artifact's URL when one was recorded.

`record` keeps the URL the page was published at, and what was published, in <story-dir>/artifact.json,
so the next build of the story updates the same artifact.

Without a browser, or when a chart does not draw, build stops with one line and writes no page.
Standard library only.
"""
import datetime as dt, html, json, os, re, struct, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import brand as B  # noqa: E402
import story as S  # noqa: E402
from zoffice import ooxml as X, snapshot as SN  # noqa: E402

TEMPLATE = os.path.join(HERE, "..", "assets", "artifact-template.html")
WIDTH = 760  # the page column (47.5rem), which the charts are drawn at, unless the story or --width sets another
MIN_WIDTH, MAX_WIDTH = 480, 1600  # the page widths a build accepts
GAP = 20  # between cells side by side in a row (1.25rem)
RENDERER_FILE = "zebra-renderer.txt"
FONT_HOST = "https://fonts.googleapis.com/"  # the only stylesheet host an artifact page may load

LIVE = """<script id="zebra-visuals" type="application/json">%(visuals)s</script>
<script>
(function () {
  // A minimal MCP Apps host, as in story-template.html: each figure[data-v] gets the Zebra BI renderer in
  // a sandboxed frame and its tool result. The renderer is the published file next to the page, checked
  // against the sha256 it was built with. Until a chart has drawn, and whenever the renderer cannot load,
  // the figure shows the chart's picture. Each frame parses the whole renderer on the page's one main thread, so the
  // frames start one at a time in page order (the next once the last has loaded, or after LOAD_WAIT): the first
  // charts go live after one parse instead of all of them after nine. A chart is drawn once. A figure with no width
  // (hidden, as in a tab not shown) waits until it has one; when its width changes later, the live chart is told the
  // new width and lays itself out again in place, so it never falls back to the picture or loads again. A drawn chart
  // is shown only once it has painted, fading in over its picture (see reveal).
  var LOAD_WAIT = 4000;
  var PAINT_WAIT = 600;  // ms: the longest a drawn chart waits to be seen painting before it is shown anyway
  var FADE = 350;  // ms: the frame's opacity transition in the page's style (.zs-plate iframe)
  var visuals = JSON.parse(document.getElementById('zebra-visuals').textContent);
  var plates = Array.prototype.slice.call(document.querySelectorAll('figure[data-v]'));
  var state = new Map();
  function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
  fetch('%(file)s').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); }).then(function (text) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(function (d) {
      if (hex(d) !== '%(sha)s') throw new Error('renderer does not match the build');
      // The renderer's JSON-schema library builds new URL(location.origin + location.pathname) at start-up,
      // which throws in a blob: frame (its pathname is the whole blob URL), so no chart would draw. Make it
      // take the library's own fallback base instead.
      text = text.split('typeof self<"u"&&self.location&&self.location.origin!=="null"').join('false');
      start(URL.createObjectURL(new Blob([text], { type: 'text/html' })));
    });
  }).catch(function () { /* the pictures stay */ });
  function frameOf(plate) { return plate.querySelector('iframe'); }
  function load(plate, url, done) {
    var f = frameOf(plate);
    state.set(f, { plate: plate, sent: false, width: plate.clientWidth, url: url });
    f.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    f.addEventListener('load', function loaded() { f.removeEventListener('load', loaded); done(); });
    f.src = url + '#' + plate.dataset.v + '-' + Date.now();
  }
  var queue = [], busy = null;
  function enqueue(list, url) {
    list.forEach(function (p) { if (queue.indexOf(p) < 0 && !state.has(frameOf(p))) queue.push(p); });
    next(url);
  }
  function next(url) {
    while (queue.length && !queue[0].clientWidth) queue.shift();  // hidden again before its turn: it comes back when shown
    if (busy || !queue.length) return;
    var p = busy = queue.shift(), timer;
    function done() { if (busy !== p) return; clearTimeout(timer); busy = null; next(url); }
    timer = setTimeout(done, LOAD_WAIT);  // a frame that never loads does not hold up the rest
    load(p, url, done);
  }
  function resized(plate) {
    var f = frameOf(plate), st = state.get(f), w = plate.clientWidth;
    if (!st || !w || w === st.width) return;  // not drawn yet, hidden, or only its height changed
    st.width = w;
    if (st.inited) post(f, { jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { maxWidth: w, viewport: { width: w } } });
  }
  function start(url) {
    if (!window.ResizeObserver) { enqueue(plates.filter(function (p) { return p.clientWidth; }), url); return; }
    // Called once for every figure as it is observed, then whenever one changes size: a figure that has a width
    // and no chart yet is queued, in page order; a drawn one gets its new width.
    var ro = new ResizeObserver(function (entries) {
      var shown = [];
      entries.forEach(function (e) { if (state.has(frameOf(e.target))) resized(e.target); else if (e.target.clientWidth) shown.push(e.target); });
      enqueue(shown, url);
    });
    plates.forEach(function (p) { ro.observe(p); });
  }
  // A chart whose data was sent and whose frame has its height is shown once it has painted: its frame holds a drawn
  // chart (an svg with a size, outside the toolbar) and two frames have passed since. The figure then gets
  // data-live="fade", which makes the frame visible over the picture through a plain opacity transition in the page's
  // style; after FADE it gets data-live="ready", the picture goes and the frame takes its place. Both steps run on
  // timers (a frame that is hidden mid-load, or whose requestAnimationFrame never runs, is still shown after
  // PAINT_WAIT), so no chart is left invisible and the end state does not wait for a transitionend event.
  function drawn(doc) {
    return Array.prototype.some.call(doc.querySelectorAll('svg'), function (s) {
      var r = s.getBoundingClientRect();
      return r.width > 40 && r.height > 40 && !s.closest('button');
    });
  }
  function reveal(f, st) {
    if (st.revealing) return;
    st.revealing = true;
    var done = false, tries = 0;
    function show() {
      if (done) return;
      done = true;
      st.plate.setAttribute('data-live', 'fade');
      setTimeout(function () { st.plate.setAttribute('data-live', 'ready'); }, FADE);
    }
    setTimeout(show, PAINT_WAIT);
    (function painted() {
      if (done) return;
      try {
        var win = f.contentWindow;
        if (!drawn(f.contentDocument) && ++tries < 20) { setTimeout(painted, 25); return; }
        win.requestAnimationFrame(function () { win.requestAnimationFrame(show); });
      } catch (e) { /* not same-origin: the timer shows it */ }
    })();
  }
  function frameFor(src) { var hit = null; state.forEach(function (st, f) { if (f.contentWindow === src) hit = f; }); return hit; }
  function post(f, msg) { f.contentWindow.postMessage(msg, '*'); }
  function sendData(f) {
    var st = state.get(f); if (st.sent) return; st.sent = true;
    post(f, { jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: {} });
    post(f, { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: visuals[st.plate.dataset.v] });
  }
  window.addEventListener('message', function (ev) {
    var f = frameFor(ev.source); if (!f) return;
    var m = ev.data; if (!m || m.jsonrpc !== '2.0') return;
    if (m.id != null && m.method) {
      if (m.method === 'ui/initialize') {
        // hidden since its frame started: draw at the width it had then, and resized() sends the new one when shown
        var w = state.get(f).plate.clientWidth || state.get(f).width;
        state.get(f).width = w;  // the width the chart lays itself out at; resized() sends any later change
        state.get(f).inited = true;
        post(f, { jsonrpc: '2.0', id: m.id, result: {
          protocolVersion: (m.params && m.params.protocolVersion) || '2025-11-21',
          hostInfo: { name: 'zebra-bi', version: '%(version)s' },
          hostCapabilities: {},
          hostContext: {
            toolInfo: { id: 1, tool: { name: 'render_visual', inputSchema: { type: 'object' } } },
            theme: 'light', displayMode: 'inline', maxWidth: w, viewport: { width: w }
          }
        }});
        setTimeout(function () { sendData(f); }, 50);
      } else {
        post(f, { jsonrpc: '2.0', id: m.id, result: {} });
      }
      return;
    }
    if (m.method === 'notifications/initialized') sendData(f);
    else if (m.method === 'ui/notifications/size-changed' && m.params && m.params.height) {
      var st = state.get(f), h = Math.ceil(m.params.height);
      // The renderer pads short tables to a fixed height. The picture was cropped to the chart, so at about
      // the width it was drawn at, the frame takes the picture's height.
      var pw = Number(st.plate.dataset.w), ph = Number(st.plate.dataset.h);
      if (ph && Math.abs(st.plate.clientWidth - pw) <= 40) h = Math.min(h, ph);
      f.style.height = h + 'px';
      try { f.contentDocument.documentElement.style.overflow = 'hidden'; } catch (e) { /* not same-origin: leave it */ }
      if (st.sent) reveal(f, st);
    }
  });
})();
</script>"""


def png_size(path):
    """(width, height) of a PNG from its IHDR, or None."""
    try:
        with open(path, "rb") as f:
            head = f.read(24)
    except OSError:
        return None
    if head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        return None
    return struct.unpack(">II", head[16:24])


def page_title(story):
    """The artifact's name: the kicker (reporting unit and period) without its separators, else the key message."""
    k = re.sub(r"\s*[·|/–—-]\s*", " ", str(story.get("kicker") or "")).strip()
    name = k or str(story.get("title") or "Data story").strip()
    return name[:60]


def font_link(brand):
    """The brand's web font stylesheet when an artifact may load it (Google Fonts only), else nothing."""
    url = str((brand.get("fonts") or {}).get("web_css") or "")
    return '<link rel="stylesheet" href="%s">' % html.escape(url) if url.startswith(FONT_HOST) else ""


def page_width(story, width=None):
    """The page column in CSS px: width (--width) when given, else the story's "page_width", else WIDTH."""
    w = width if width is not None else story.get("page_width", WIDTH)
    if type(w) is not int or not MIN_WIDTH <= w <= MAX_WIDTH:
        sys.exit("page width %r: give a whole number of CSS pixels from %d to %d" % (w, MIN_WIDTH, MAX_WIDTH))
    return w


def picture_widths(story, width=WIDTH):
    """{visual id: the CSS width its picture is drawn at}: the column, or its cell when it sits in a row."""
    widths = {}
    for group in S.section_rows(story):
        for s in group:
            if s.get("visual"):
                widths[s["visual"]] = (width - GAP * (len(group) - 1)) // len(group)
    for row in S.rows(story):
        n = len(row["cells"])
        for c in row["cells"]:
            if c.get("visual"):
                widths.setdefault(c["visual"], (width - GAP * (n - 1)) // n)
    return widths


def assemble_page(story, results, brand, sizes, live=False, renderer_sha=None, width=WIDTH):
    """The artifact page as one HTML fragment. sizes: {visual id: (css width, css height)} of each picture; width the
    page column in CSS px, which the pictures were drawn at."""
    e = html.escape
    kpis = "".join('<div class="zs-kpi"><b>%s</b><span>%s</span></div>' % (e(k["value"]), e(k["label"])) for k in story.get("kpis", []))

    def figure(vid, lead):
        if vid not in results:
            sys.exit("the story names visual %r, which is not in visuals" % vid)
        args = (story.get("visuals", {}).get(vid) or {}).get("args") or {}
        alt = "%sZebra BI chart: %s%s." % (lead, args.get("title", vid), (", " + args["subtitle"]) if args.get("subtitle") else "")
        w, h = sizes.get(vid) or (width, 400)
        frame = '<iframe title="%s" scrolling="no"></iframe>' % e(args.get("title", vid)) if live else ""
        return ('<figure class="zs-plate" data-v="%s" data-w="%d" data-h="%d"><img src="charts/%s.png" width="%d" height="%d" alt="%s">%s</figure>'
                % (e(vid), w, h, e(vid), w, h, e(alt), frame))

    def section(s):
        fig = figure(s["visual"], s.get("heading", "") + ". ") if s.get("visual") else ""
        return '<div class="zs-text"><h2>%s</h2>\n%s</div>%s' % (e(s.get("heading", "")), S.para(s.get("body", "")), fig)

    sections = []
    for group in S.section_rows(story):
        if len(group) == 1:
            sections.append('<section class="zs-section">%s</section>' % section(group[0]))
        else:
            sections.append('<section class="zs-section zs-row zs-cols-%d">%s</section>'
                            % (len(group), "".join('<div class="zs-cell">%s</div>' % section(s) for s in group)))
    for row in S.rows(story):
        def chart_cell(c):
            if not (c.get("message") or c.get("note")):
                return figure(c["visual"], "")
            msg = '<p class="zs-msg">%s</p>' % S.inline(c["message"]) if c.get("message") else ""
            note = '<div class="zs-text zs-note">%s</div>' % S.para(c["note"]) if c.get("note") else ""
            return '<div class="zs-cell">%s%s%s</div>' % (msg, figure(c["visual"], ""), note)
        cells = [chart_cell(c) if c.get("visual") else '<div class="zs-text">%s</div>' % S.para(c["text"]) for c in row["cells"]]
        sections.append('<section class="zs-section zs-row zs-cols-%d">%s</section>' % (len(cells), "".join(cells)))
    nxt = ""
    if story.get("next"):
        nxt = '<section class="zs-section zs-next"><h2>%s</h2><ul>%s</ul></section>' % (
            e(story.get("next_heading", "Where to look next")),
            "".join("<li>%s</li>" % re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", e(n)) for n in story["next"]))
    tokens = S.brand_tokens(brand, story)
    embed = lambda obj: json.dumps(obj, ensure_ascii=False).replace("<", "\\u003c")
    live_block = ""
    if live:
        used = {vid: results[vid] for vid in S.story_visuals(story)}
        live_block = LIVE % {"visuals": embed(used), "file": RENDERER_FILE, "sha": renderer_sha, "version": S.version()}
    fills = {"COLUMN": "%grem" % (width / 16), "PAGE_TITLE": e(page_title(story)), "FONT_LINK": font_link(brand), "BRAND_CSS": tokens["BRAND_CSS"],
             "KICKER": tokens["KICKER"], "LOGO": tokens["LOGO"], "TITLE": e(story["title"]), "SUBTITLE": e(story.get("subtitle", "")),
             "KPIS": kpis, "SECTIONS": "\n".join(sections), "NEXT": nxt, "FOOTER": S.footer(story, brand), "LIVE": live_block}
    with open(TEMPLATE, encoding="utf-8") as f:
        page = f.read()
    return re.sub(r"\{\{([A-Z_]+)\}\}", lambda m: fills[m.group(1)], page)


def recorded(story_dir):
    """What the last `record` kept: {url, files}, or {}."""
    try:
        with open(os.path.join(story_dir, "artifact.json"), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def build(story_dir, live=False, brand_dir=None, width=None):
    brand = B.load(story_dir, brand_dir)
    errors, warnings = B.check(brand)
    for w in warnings:
        print("brand warning: " + w, file=sys.stderr)
    if errors:
        sys.exit("brand %r is not valid: %s" % (brand.get("name"), "; ".join(errors)))
    if not SN.find_chrome():
        sys.exit("The artifact needs Google Chrome, Microsoft Edge or Chromium to draw the charts, and none was found "
                 "(set ZEBRA_BI_CHROME to its path). Nothing was written.")
    story = S.load(story_dir)
    column = page_width(story, width)
    results = S.render_visuals(story_dir, story)
    renderer_path, meta = S.renderer()
    used = S.story_visuals(story)
    missing = [v for v in used if v not in results]
    if missing:
        sys.exit("the story names visuals that are not in its visuals: %s" % ", ".join(missing))
    widths = picture_widths(story, column)
    out = os.path.join(story_dir, "artifact")
    charts = os.path.join(out, "charts")
    try:
        X.build_dir(out)
        snaps = {}
        for width in sorted(set(widths.values()), reverse=True):  # each chart drawn at the width it is shown at
            got, _ = SN.snapshot_all({v: results[v] for v in used if widths[v] == width}, renderer_path, charts,
                                     width=width, min_aspect=0)
            snaps.update(got)
    except ValueError as err:
        sys.exit("%s. Nothing was written." % err)
    except RuntimeError as err:
        sys.exit("Chart did not draw in the browser (%s). Nothing was written; build once more." % err)
    files, sizes = {}, {}
    for vid in used:
        files["charts/%s.png" % vid] = os.path.abspath(snaps[vid])
        px = png_size(snaps[vid])
        sizes[vid] = (px[0] // 2, px[1] // 2) if px else (widths[vid], 400)
    if live:
        dst = X.write_atomic(os.path.join(out, RENDERER_FILE), X.read(renderer_path, "rb"))
        files[RENDERER_FILE] = os.path.abspath(dst)
    page = assemble_page(story, results, brand, sizes, live, meta["sha256"], column)
    page_path = os.path.join(out, "index.html")
    S.write_atomic(page_path, page)
    before = recorded(story_dir)
    remove = sorted(p for p in before.get("files", []) if isinstance(p, str) and p not in files)
    build_info = {"page": os.path.abspath(page_path), "files": files, "remove": remove, "title": page_title(story),
                  "description": str(story["title"])[:1000], "url": before.get("url"), "live": live,
                  "brand": brand.get("name"), "renderer_sha256": meta["sha256"][:12], "width": column}
    S.write_atomic(os.path.join(out, "build.json"), json.dumps(build_info, indent=2))
    print(json.dumps(build_info, indent=2))
    return build_info


def record(story_dir, url):
    """Keep the artifact URL and what was published, so the next build updates the same artifact."""
    if not re.fullmatch(r"https://claude\.ai/(code/)?artifact/[A-Za-z0-9_-]+", url or ""):
        sys.exit("not a claude.ai artifact URL: %r" % url)
    try:
        with open(os.path.join(story_dir, "artifact", "build.json"), encoding="utf-8") as f:
            info = json.load(f)
    except (OSError, ValueError):
        sys.exit("no build to record; run `artifact.py build` first")
    data = {"url": url, "files": sorted(info.get("files", {})), "live": bool(info.get("live")),
            "published_at": dt.datetime.now().isoformat(timespec="seconds")}
    S.write_atomic(os.path.join(story_dir, "artifact.json"), json.dumps(data, indent=2))
    print("Recorded %s for %s." % (url, os.path.basename(os.path.normpath(story_dir))))


def main(argv):
    if len(argv) >= 3 and argv[0] == "record":
        return record(os.path.abspath(argv[1]), argv[2])
    if len(argv) < 2 or argv[0] != "build":
        sys.exit(__doc__)
    bdir = os.path.abspath(argv[argv.index("--brand") + 1]) if "--brand" in argv else None
    width = None
    if "--width" in argv:
        try:
            width = int(argv[argv.index("--width") + 1])
        except (IndexError, ValueError):
            sys.exit("--width needs a whole number of CSS pixels")
    build(os.path.abspath(argv[1]), "--live" in argv, bdir, width)


if __name__ == "__main__":
    main(sys.argv[1:])
