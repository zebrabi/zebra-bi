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

A story with a "scorecard" (see SCORECARD below) is laid out as a scorecard: a labelled summary under the headline,
then sections of visuals on a 12-column grid, each with a status, a heading (its figures can be read from the visual's
own rows) and a note, and optional switches that show one view of a section at a time. A story without one builds
exactly as before.

`record` keeps the URL the page was published at, and what was published, in <story-dir>/artifact.json,
so the next build of the story updates the same artifact.

Without a browser, or when a chart does not draw, build stops with one line and writes no page.
Standard library only.
"""
import datetime as dt, decimal, html, json, os, re, struct, sys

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
    sc = scorecard(story)
    if sc:
        return {it["visual"]: span_width(width, it.get("width", SPAN)) for sec in sc["sections"] for it in sec["items"] if it.get("visual")}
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


# ---- Scorecard layout -------------------------------------------------------------------------------------------
# story["scorecard"] = {"summary": [{"label", "text"}], "sections": [{"title", "tag", "description", "switches":
# [{"label", "values": [...]}], "items": [{"visual" | "text", "status", "heading", "note", "width", "views", "figures"}]}]}
# Only a story that has it gets the CSS and script below, so every other page builds to the same bytes as before.

SPAN = 12  # the scorecard grid's columns; an item's "width" counts in them, as a dashboard section's does
MIN_SPAN = 3
STATUSES = {"on track": "On track", "at risk": "At risk", "off track": "Off track"}
COMPARISONS = ("PY", "PM", "PL", "FC")
MAX_SWITCHES, MAX_VALUES = 3, 6
TOKEN = re.compile(r"\{([a-z_]+)\}")
FIGURE = re.compile(r"(last|total)(?:_(py|pm|pl|fc)|_vs_(py|pm|pl|fc)(_pct)?)?|period")
MINUS = "−"
STUCK = 8000  # ms: a live chart whose frame started this long ago and has not painted shows its picture instead

SC_CSS = """
  .zs-sum { margin: 0; display: grid; max-width: 68ch; }
  .zs-sum > div { display: grid; grid-template-columns: 9.5rem minmax(0, 1fr); gap: .15rem 1rem; padding: .45rem 0; border-top: 1px solid var(--hairline); }
  .zs-sum dt { font-weight: 600; }
  .zs-sum dd { margin: 0; }
  .zs-tag { display: inline-block; vertical-align: .2em; margin-left: .6rem; padding: 0 .45rem; border: 1px solid var(--hairline); border-radius: 3px;
    color: var(--muted); font: 600 .66rem/1.6 var(--font-body); letter-spacing: .12em; text-transform: uppercase; }
  .zs-desc { color: var(--muted); }
  .zs-box { display: grid; gap: 1rem; min-width: 0; }
  .zs-box.zs-switched { border-top: 1px solid var(--hairline); padding-top: .75rem; }
  .zs-switches { display: flex; flex-wrap: wrap; gap: .5rem 1rem; }
  .zs-switch { display: inline-flex; border: 1px solid var(--hairline); border-radius: 6px; overflow: hidden; }
  .zs-switch button { font: 600 .78rem/1 var(--font-body); color: var(--muted); background: transparent; border: 0; padding: .45rem .8rem; cursor: pointer; }
  .zs-switch button + button { border-left: 1px solid var(--hairline); }
  .zs-switch button[aria-pressed="true"] { color: var(--paper); background: var(--ink); }
  .zs-switch button:focus-visible { outline: 2px solid var(--mark); outline-offset: -2px; }
  .zs-grid { position: relative; display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 1.6rem 1.25rem; align-items: start; overflow: clip; }
  .zs-item { grid-column: span 12; display: grid; gap: .45rem; min-width: 0; align-content: start; }
  .zs-item .zs-msg { margin: 0; font-size: .95rem; }
  .zs-status { display: inline-flex; align-items: center; gap: .35rem; margin-right: .5rem; font-size: .72rem; font-weight: 600; letter-spacing: .04em;
    text-transform: uppercase; color: var(--ink); white-space: nowrap; }
  .zs-status::before { content: ""; width: .55rem; height: .55rem; border-radius: 50%; background: var(--st); }
  .zs-on-track { --st: #3f8f3f; } .zs-at-risk { --st: #d39a00; } .zs-off-track { --st: #d0312d; }
  .zs-sc .zs-note { color: var(--muted); font-size: .84rem; line-height: 1.45; max-width: none; }
  .zs-tile { background: var(--surface); padding: .8rem 1rem; max-width: none; font-size: .92rem; }
  /* A view not shown keeps its cell's width, out of flow and invisible, so its live charts load and stay drawn. */
  .zs-off { position: absolute; inset: 0 0 auto 0; grid-row: 1; grid-column: 1 / span 12; visibility: hidden; pointer-events: none; }
  .zs-off * { visibility: hidden !important; }
  @media (max-width: 39.99rem) { .zs-sum > div { grid-template-columns: 1fr; } }
  @media (min-width: 40rem) {
%(spans)s
  }"""

SC_SKELETON_CSS = """
  /* Live scorecard: no picture before the live chart; a skeleton holds the picture's box until the chart has painted. */
  .zs-sc .zs-plate:not(.zs-pic) img { opacity: 0; }
  .zs-sc .zs-plate:not([data-live="ready"]):not(.zs-pic)::before { content: ""; position: absolute; inset: 14% 4% 12%; border-radius: 3px;
    background: linear-gradient(100deg, transparent 30%, rgba(255, 255, 255, .75) 50%, transparent 70%) 0 0 / 250% 100% no-repeat,
      repeating-linear-gradient(90deg, var(--hairline) 0 6%, transparent 6% 9%);
    animation: zs-shimmer 1.3s ease-in-out infinite; }
  .zs[data-pictures] .zs-sc .zs-plate img { opacity: 1; }
  .zs[data-pictures] .zs-sc .zs-plate::before { content: none; }
  @keyframes zs-shimmer { from { background-position: 120% 0, 0 0; } to { background-position: -60% 0, 0 0; } }
  @media (prefers-reduced-motion: reduce) { .zs-sc .zs-plate::before { animation: none; } }"""

SC_SCRIPT = """<script>
(function () {
  // Scorecard switches. Each item names the switch values it belongs to (data-s<n>: value indices; none: every value).
  // A click shows the items of the chosen view and takes the rest out of flow with their width kept (.zs-off), so no
  // chart changes width, reloads or falls back to its picture. Nothing else is told: no resize event is sent.
  Array.prototype.forEach.call(document.querySelectorAll('.zs-box'), function (box) {
    var groups = Array.prototype.slice.call(box.querySelectorAll('.zs-switch'));
    box.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('.zs-switch button');
      if (!b || !box.contains(b)) return;
      Array.prototype.forEach.call(b.parentNode.querySelectorAll('button'), function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); });
      var on = groups.map(function (g) { return g.querySelector('[aria-pressed="true"]').getAttribute('data-i'); });
      Array.prototype.forEach.call(box.querySelectorAll('.zs-item'), function (it) {
        it.classList.toggle('zs-off', !on.every(function (v, i) { var a = it.getAttribute('data-s' + i); return a === null || a.split(' ').indexOf(v) >= 0; }));
      });
    });
  });%(stuck)s
})();
</script>"""

SC_STUCK = """
  // A live chart that has not painted STUCK ms after its frame started shows its picture in place of the skeleton.
  Array.prototype.forEach.call(document.querySelectorAll('.zs-sc figure[data-v]'), function (p) {
    var f = p.querySelector('iframe');
    if (!f) return;
    new MutationObserver(function (ms, mo) {
      if (!f.getAttribute('src')) return;
      mo.disconnect();
      setTimeout(function () { if (!p.hasAttribute('data-live')) p.classList.add('zs-pic'); }, %d);
    }).observe(f, { attributes: true, attributeFilter: ['src'] });
  });""" % STUCK

# The live host (LIVE) is shared with every page and left as it is; a scorecard page changes two of its lines:
# a renderer that cannot load shows every picture (the skeleton would otherwise stay), and the charts of the views
# shown are observed, and so queued, before those of the views behind a switch.
LIVE_HOOKS = (
    ("}).catch(function () { /* the pictures stay */ });",
     "}).catch(function () { /* the pictures stay */ var m = document.querySelector('.zs'); if (m) m.setAttribute('data-pictures', ''); });"),
    ("plates.forEach(function (p) { ro.observe(p); });",
     "plates.filter(function (p) { return !p.closest('.zs-off'); }).concat(plates.filter(function (p) { return p.closest('.zs-off'); }))"
     ".forEach(function (p) { ro.observe(p); });"),
)


def span_width(column, span):
    """The CSS width of an item `span` columns wide on the scorecard grid of a `column`-wide page (GAP between columns),
    floored as the pictures are drawn at whole pixels."""
    return int((column - GAP * (SPAN - 1)) * span / SPAN + GAP * (span - 1))


def scorecard(story):
    """The story's scorecard, checked, or None when it has none. Stops with one line on anything it cannot lay out."""
    sc = story.get("scorecard")
    if sc is None:
        return None
    if not isinstance(sc, dict) or not isinstance(sc.get("sections"), list) or not sc["sections"]:
        sys.exit('scorecard: give {"sections": [...]} with at least one section')
    summary = sc.get("summary") or []
    if not isinstance(summary, list) or not all(isinstance(r, dict) and isinstance(r.get("label"), str) and r["label"].strip()
                                                and isinstance(r.get("text"), str) for r in summary):
        sys.exit('scorecard.summary: each row is {"label": ..., "text": ...}')
    visuals, seen = story.get("visuals") or {}, set()
    for i, sec in enumerate(sc["sections"], 1):
        where = "scorecard section %d" % i
        if not isinstance(sec, dict) or not isinstance(sec.get("title"), str) or not sec["title"].strip():
            sys.exit("%s needs a title" % where)
        for k in ("tag", "description"):
            if not isinstance(sec.get(k, ""), str):
                sys.exit("%s: %s is one line of text" % (where, k))
        switches = sec.get("switches") or []
        if not isinstance(switches, list) or len(switches) > MAX_SWITCHES:
            sys.exit("%s: switches is a list of up to %d" % (where, MAX_SWITCHES))
        labels = []
        for sw in switches:
            vals = sw.get("values") if isinstance(sw, dict) else None
            if not isinstance(sw, dict) or not isinstance(sw.get("label"), str) or not sw["label"].strip() or sw["label"] in labels \
                    or not isinstance(vals, list) or not 2 <= len(vals) <= MAX_VALUES \
                    or not all(isinstance(v, str) and v.strip() for v in vals) or len(set(vals)) != len(vals):
                sys.exit('%s: each switch is {"label": ..., "values": [2 to %d different names]}, each label once' % (where, MAX_VALUES))
            labels.append(sw["label"])
        items = sec.get("items")
        if not isinstance(items, list) or not items:
            sys.exit("%s needs items" % where)
        for j, it in enumerate(items, 1):
            at = "%s, item %d" % (where, j)
            if not isinstance(it, dict) or bool(it.get("visual")) == isinstance(it.get("text"), str):
                sys.exit('%s: an item is {"visual": id} or {"text": ...}' % at)
            if it.get("visual"):
                if it["visual"] not in visuals:
                    sys.exit("%s names visual %r, which is not in visuals" % (at, it["visual"]))
                if it["visual"] in seen:
                    sys.exit("%s: visual %r is on the scorecard twice; each visual is shown once" % (at, it["visual"]))
                seen.add(it["visual"])
            for k in ("heading", "note", "status"):
                if not isinstance(it.get(k, ""), str):
                    sys.exit("%s: %s is text" % (at, k))
            w = it.get("width", SPAN)
            if type(w) is not int or not MIN_SPAN <= w <= SPAN:
                sys.exit("%s: width is a whole number of columns from %d to %d" % (at, MIN_SPAN, SPAN))
            if it.get("status") and it["status"].strip().lower() not in STATUSES:
                sys.exit("%s: status is one of %s, or left out" % (at, ", ".join(STATUSES.values())))
            if it.get("status") and it.get("visual"):
                measure = (visuals[it["visual"]].get("args") or {}).get("measure") or {}
                if not any(measure.get(c) for c in COMPARISONS):
                    sys.exit("%s: a status needs a comparison, and visual %r has no plan, previous period or forecast; "
                             "leave the status out" % (at, it["visual"]))
            views = it.get("views") or {}
            if not isinstance(views, dict):
                sys.exit("%s: views is {switch label: value or [values]}" % at)
            for k, v in views.items():
                vals = [v] if isinstance(v, str) else v
                sw = next((s for s in switches if s["label"] == k), None)
                if sw is None or not isinstance(vals, list) or not vals or any(x not in sw["values"] for x in vals):
                    sys.exit("%s: views %r: name a switch of its section and values it has" % (at, k))
    return sc


def scorecard_visuals(sc):
    """The visual ids on the scorecard in page order."""
    return [it["visual"] for sec in sc["sections"] for it in sec["items"] if it.get("visual")]


def number(x, figures, signed=False):
    """x as the heading shows it: compact (1.2M, 45.3k) unless figures says "scale": "none"; "decimals" sets the places."""
    a, dec = abs(x), figures.get("decimals")
    if dec is not None and (type(dec) is not int or not 0 <= dec <= 4):
        sys.exit("figures.decimals is a whole number from 0 to 4")
    unit = ""
    if figures.get("scale", "auto") == "auto":
        for lim, suffix in ((1e9, "bn"), (1e6, "M"), (1e3, "k")):
            if round(a, 1) >= lim:  # 999.95 is 1.0k, not 1,000.0
                a, unit = a / lim, suffix
                break
        if dec is None:
            dec = 1 if unit or a != int(a) else 0
    elif figures.get("scale") != "none":
        sys.exit('figures.scale is "auto" or "none"')
    a = decimal.Decimal(repr(a)).quantize(decimal.Decimal(1).scaleb(-(dec or 0)), decimal.ROUND_HALF_UP)  # 1.25 -> 1.3
    text = "{:,.{}f}".format(a, dec or 0) + unit
    if signed and a != 0:
        return ("+" if x > 0 else MINUS) + text
    return text


def heading(vid, text, args, result, figures):
    """The item's heading with each {token} read from the visual's own rows, so it cannot drift from the visual.

    {last} the actual of the last period (needs a time_axis and one row per period), {total} the actual over all rows
    (the visual's grand total), {period} the last period's label; _py, _pm, _pl or _fc after last or total gives that
    comparison, _vs_py (and so on) the change against it, _vs_py_pct the change in per cent."""
    if not TOKEN.search(text or ""):
        return text
    if not vid:
        sys.exit("a text item's heading cannot read figures: %r" % text)
    cols, rows, measure = args.get("columns") or [], args.get("rows") or [], args.get("measure") or {}

    def col(name):
        c = measure.get(name.upper() if name != "ac" else "Val")
        if not c or c not in cols:
            sys.exit("visual %r: heading %r needs a %s column in its measure" % (vid, text, name.upper()))
        return cols.index(c)

    def last_row():
        cats = args.get("category_columns") or []
        if not args.get("time_axis") or args.get("group_columns") or len(cats) != 1 or not rows or cats[0] not in cols:
            sys.exit("visual %r: {last...} and {period} need a time_axis, one category column and no groups; type the figure" % vid)
        k = cols.index(cats[0])
        if sum(1 for r in rows if r[k] == rows[-1][k]) != 1:
            sys.exit("visual %r: {last...} needs one row per period" % vid)
        return rows[-1], k

    def value(which, name):
        if which == "last":
            v = last_row()[0][col(name)]
        else:
            total = ((result.get("structuredContent") or {}).get("visual") or {}).get("grand_total") or {}
            v = total.get(name)
            if v is None:
                if args.get("totals"):
                    sys.exit("visual %r: its result has no %s total for {total...}; type the figure" % (vid, name.upper()))
                i = col(name)
                v = sum(r[i] for r in rows if isinstance(r[i], (int, float)))
        if not isinstance(v, (int, float)) or isinstance(v, bool):
            sys.exit("visual %r: heading %r reads a blank %s value" % (vid, text, name.upper()))
        return v

    def sub(m):
        f = FIGURE.fullmatch(m.group(1))
        if not f:
            sys.exit("visual %r: heading %r has {%s}; use {last}, {total}, {period}, {last_py}, {last_vs_py}, "
                     "{last_vs_py_pct} (py, pm, pl or fc; last or total)" % (vid, text, m.group(1)))
        if m.group(1) == "period":
            row, k = last_row()
            return str(row[k])
        which, of, vs, pct = f.groups()
        if of:
            return number(value(which, of), figures)
        ac = value(which, "ac")
        if not vs:
            return number(ac, figures)
        ref = value(which, vs)
        if pct:
            if not ref:
                sys.exit("visual %r: heading %r divides by a %s of zero" % (vid, text, vs.upper()))
            d = (ac / ref - 1) * 100
            return number(d, {"scale": "none", "decimals": 0 if abs(d) >= 10 else 1}, signed=True) + "%"
        return number(ac - ref, figures, signed=True)

    return TOKEN.sub(sub, text)


def scorecard_page(story, sc, results, figure, live):
    """The scorecard's summary (to go under the headline), its sections and its extra CSS and script."""
    e = html.escape
    summary = ""
    if sc.get("summary"):
        summary = '\n  <dl class="zs-sum">%s</dl>' % "".join(
            "<div><dt>%s</dt><dd>%s</dd></div>" % (e(r["label"]), S.inline(r["text"])) for r in sc["summary"])
    out = []
    for sec in sc["sections"]:
        switches = sec.get("switches") or []
        tag = '<span class="zs-tag">%s</span>' % e(sec["tag"]) if sec.get("tag") else ""
        desc = '<p class="zs-desc">%s</p>' % S.inline(sec["description"]) if sec.get("description") else ""
        bar = ""
        if switches:
            bar = '<div class="zs-switches">%s</div>' % "".join(
                '<div class="zs-switch" role="group" aria-label="%s">%s</div>' % (e(sw["label"]), "".join(
                    '<button type="button" data-i="%d" aria-pressed="%s">%s</button>' % (k, "true" if k == 0 else "false", e(v))
                    for k, v in enumerate(sw["values"]))) for sw in switches)
        items = []
        for it in sec["items"]:
            vid = it.get("visual")
            attrs, shown = "", True
            for n, sw in enumerate(switches):
                v = (it.get("views") or {}).get(sw["label"])
                if v is None:
                    continue
                idx = [sw["values"].index(x) for x in ([v] if isinstance(v, str) else v)]
                attrs += ' data-s%d="%s"' % (n, " ".join(map(str, sorted(set(idx)))))
                shown = shown and 0 in idx
            args = (story["visuals"][vid].get("args") or {}) if vid else {}
            figures = it.get("figures") or {}
            if not isinstance(figures, dict):
                sys.exit("figures is {\"scale\": \"auto\" or \"none\", \"decimals\": n}")
            head = heading(vid, it.get("heading", ""), args, results.get(vid) or {}, figures)
            status = it.get("status", "").strip().lower()
            msg = ""
            if status or head:
                pill = '<span class="zs-status zs-%s">%s</span>' % (status.replace(" ", "-"), STATUSES[status]) if status else ""
                msg = '<p class="zs-msg">%s%s</p>' % (pill, S.inline(head))
            body = figure(vid, (head + ". ") if head else "") if vid else '<div class="zs-text zs-tile">%s</div>' % S.para(it["text"])
            note = '<div class="zs-text zs-note">%s</div>' % S.para(it["note"]) if it.get("note") else ""
            items.append('<div class="zs-item zs-w%d%s"%s>%s%s%s</div>'
                         % (it.get("width", SPAN), "" if shown else " zs-off", attrs, msg, body, note))
        out.append('<section class="zs-section zs-sc"><div class="zs-text"><h2>%s%s</h2>%s</div><div class="zs-box%s">%s<div class="zs-grid">%s</div></div></section>'
                   % (e(sec["title"]), tag, desc, " zs-switched" if switches else "", bar, "".join(items)))
    spans = "\n".join("    .zs-w%d { grid-column: span %d; } .zs-off.zs-w%d { grid-column: 1 / span %d; }" % (w, w, w, w)
                      for w in range(MIN_SPAN, SPAN))
    css = SC_CSS.replace("%(spans)s", spans) + (SC_SKELETON_CSS if live else "")
    script = SC_SCRIPT.replace("%(stuck)s", SC_STUCK if live else "") if live or any(sec.get("switches") for sec in sc["sections"]) else ""
    return summary, "\n".join(out), css, script


def page_visuals(story):
    """The visual ids the page shows, in page order: the scorecard's when the story has one, else the story's."""
    sc = scorecard(story)
    return scorecard_visuals(sc) if sc else S.story_visuals(story)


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

    sc = scorecard(story)
    sections = []
    for group in ([] if sc else S.section_rows(story)):
        if len(group) == 1:
            sections.append('<section class="zs-section">%s</section>' % section(group[0]))
        else:
            sections.append('<section class="zs-section zs-row zs-cols-%d">%s</section>'
                            % (len(group), "".join('<div class="zs-cell">%s</div>' % section(s) for s in group)))
    for row in ([] if sc else S.rows(story)):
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
        used = {vid: results[vid] for vid in page_visuals(story)}
        live_block = LIVE % {"visuals": embed(used), "file": RENDERER_FILE, "sha": renderer_sha, "version": S.version()}
    if sc:
        summary, sections, sc_css, sc_script = scorecard_page(story, sc, results, figure, live)
        sections = [sections]
        if live:
            for old, new in LIVE_HOOKS:
                assert live_block.count(old) == 1, old
                live_block = live_block.replace(old, new)
        live_block += ("\n" if live_block and sc_script else "") + sc_script
    fills = {"COLUMN": "%grem" % (width / 16), "PAGE_TITLE": e(page_title(story)), "FONT_LINK": font_link(brand), "BRAND_CSS": tokens["BRAND_CSS"],
             "KICKER": tokens["KICKER"], "LOGO": tokens["LOGO"], "TITLE": e(story["title"]), "SUBTITLE": e(story.get("subtitle", "")),
             "KPIS": kpis, "SECTIONS": "\n".join(sections), "NEXT": nxt, "FOOTER": S.footer(story, brand), "LIVE": live_block}
    with open(TEMPLATE, encoding="utf-8") as f:
        page = f.read()
    if sc:  # the template stays as it is for every other page: the scorecard adds its CSS and summary in place
        page = page.replace("</style>", sc_css + "\n</style>", 1).replace("</header>", "</header>{{SC_SUMMARY}}", 1)
        fills["SC_SUMMARY"] = summary  # filled like the rest, so the story's text is never read as a placeholder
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
    used = page_visuals(story)
    if story.get("scorecard") and (story.get("sections") or story.get("rows")):
        print("The page shows the scorecard; the story's sections and rows are for the PDF and the deck.", file=sys.stderr)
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
