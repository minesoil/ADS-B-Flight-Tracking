# ADS-B Radar Dashboard

A self-hosted, 3D, drag-everywhere dashboard for the aircraft your RTL-SDR
Blog V4 + dump1090 are picking up. Plain HTML/CSS/JS, no build step, no
framework — just open it in a browser.

## Files

- `index.html` — page structure and panel markup
- `style.css` — all visual styling (design tokens live at the top as CSS variables)
- `app.js` — polls your dump1090/readsb feed, does the geo math, renders the panels
- `radar.js` — the 3D scope itself (Three.js: rings, sweep, compass, aircraft blips, trails)

## 1. Get your dump1090 JSON feed running

You said dump1090 is already running in a command prompt window and talking
to your RTL-SDR Blog V4 — good, that's all you need. dump1090 (and the
`dump1090-fa` / `readsb` variants) run a small built-in web server, normally
on **port 8080**, that serves live aircraft positions as JSON at:

```
http://localhost:8080/data/aircraft.json
```

Open that URL directly in a browser on the same machine to confirm you see
JSON with an `"aircraft": [...]` array before moving on. If it 404s, check
the dump1090 window for the port it printed on startup, or check whatever
shortcut/command you used to launch it for a `--net-http-port` value.

## 2. Open the dashboard

Because the page needs to `fetch()` your dump1090 server, **don't just
double-click `index.html`**. Opening a file directly (`file://…`) can run
into CORS restrictions in some browsers. Two easy options:

**Option A — serve it from a folder, same machine as dump1090 (simplest):**

```bash
cd path/to/adsb-dashboard
python -m http.server 8181
```

Then visit `http://localhost:8181` in your browser.

**Option B — drop it into dump1090's own web root** so it's served from the
exact same origin as `aircraft.json` (avoids any CORS question entirely).
For dump1090-fa/readsb this is typically
`/usr/share/skyaware/` or `C:\dump1090\public_html\` on Windows builds —
copy the three files in and browse to `http://localhost:8080/index.html`
(rename if it collides with the existing page).

If your dump1090 server doesn't send `Access-Control-Allow-Origin` headers
and you're loading the dashboard from a different port, the browser console
will show a CORS error on the fetch — that's the signal to use Option B, or
add a `--net-http-allow-origin *` style flag if your build supports one.

## 3. First-run configuration

On first load (or click the ⚙ icon top-right) you'll get a config panel:

- **JSON URL** — defaults to `http://localhost:8080/data/aircraft.json`. Change
  the host/port if yours differs.
- **Receiver latitude/longitude** — required. This is the center of the
  radar scope, so it should be your antenna's actual position (not the
  aircraft's). Use "USE BROWSER LOCATION" for a quick approximation, or look
  up your exact coordinates for accuracy.
- **Receiver elevation** — optional, refines altitude-relative math slightly.
- **Poll interval** — how often to re-fetch `aircraft.json`. dump1090 updates
  roughly once a second, so 1000 ms is a sensible default.
- **Range rings** — comma-separated nautical-mile radii drawn on the scope.
- **Altitude exaggeration** — the vertical axis is stretched by this factor
  so climb/descent is visible; horizontal range dwarfs altitude in real
  units otherwise.

Settings save to your browser's local storage, so you only need to do this
once per browser.

## Using it

- **Drag the scope** with the mouse to orbit; scroll to zoom; right-drag to pan.
- **Drag any panel** by its header to reposition it anywhere on screen; the
  `–` button collapses a panel to just its header.
- **Click a row** in the AIRCRAFT panel (or a blip won't be clickable directly,
  but selecting from the list highlights and enlarges it in 3D and recenters
  the camera target on it) to populate the TARGET panel with full detail.
- The bottom status bar shows live connection state, track count, message
  rate, current max range, and session uptime.

## Notes on data fields

dump1090 forks disagree slightly on JSON field names (`altitude` vs.
`alt_baro`, `speed` vs. `gs`, etc). `app.js`'s `normalize()` function checks
both, so it should work against classic dump1090, dump1090-fa, and readsb
without changes. If your build uses something else entirely, that's the one
function to edit.
