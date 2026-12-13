# Lake Powell USGS Water Level CLI (`powell-level.mjs`)

Zero-dependency Node.js 24+ command-line tool that reads live, official **USGS Station `09379900`** (*Lake Powell at Glen Canyon Dam, AZ*) elevation telemetry, compares vertical datums (**NGVD 1929 vs NAVD 1988**), and evaluates clearance margins across all **7 Glen Canyon National Recreation Area boat ramps**.

> Prefer an interactive browser chart with 365-day trends, boat-type presets, and water-level thresholds without installing anything? Open **[Lake Powell Water Level](https://lakepowellwaterlevel.online/)**.

---

## Why the `+2.9 ft` Datum Trap Matters (`62614` vs `62615`)

USGS station `09379900` publishes two elevation time series side by side for the exact same reservoir gauge:

| USGS Parameter Code | Vertical Datum | Typical Reading Difference | Used By |
| --- | --- | --- | --- |
| **`62614`** | **NGVD 1929** | Baseline (`0.00 ft`) | **Glen Canyon NRA boat ramp cutoffs**, USBR operational pool logs, Full Pool (`3,700 ft`), Minimum Power Pool (`3,490 ft`), Dead Pool (`3,370 ft`) |
| **`62615`** | **NAVD 1988** | **~`+2.90 ft` higher** | Modern geodetic surveys (NOT park boat-ramp tables) |

If a script, app, or boater reads `parameterCd=62615` (NAVD 1988) and compares it directly against published National Park Service boat ramp cutoffs (such as **Wahweap Main Launch Ramp at `3,545 ft`**), the ramp appears **nearly 3 feet deeper than it actually is**—risking trailer axles dropping off the submerged concrete toe.

`powell-level.mjs` always uses **`62614` (NGVD 1929)** for ramp clearance calculations and fetches **`62615` (NAVD 1988)** alongside it to print the live real-time offset.

---

## Requirements

- **Node.js 24+** (standard library only, zero npm dependencies).
- Uses system `curl` / `curl.exe` when available for reliable system-proxy compatibility, with native `fetch` fallback.

---

## Usage

### 1. Human-readable telemetry & 7-ramp clearance table

```bash
node powell-level.mjs
```

### 2. Add a boat draft safety margin (`--draft-margin <ft>`)

Add extra vertical clearance above each concrete ramp's minimum cutoff (e.g., `+2 ft` for wake boats, `+4 ft` for houseboats, `+6 ft` for deep-draft cruisers):

```bash
node powell-level.mjs --draft-margin 4
```

### 3. Machine-readable JSON output

```bash
node powell-level.mjs --draft-margin 2 --json
```

### 4. Offline fixture mode (no network calls)

```bash
node powell-level.mjs --fixture ./sample-usgs.json --draft-margin 2
```

---

## Tracked Glen Canyon Boat Ramps (NGVD 1929 Cutoffs)

| Boat Ramp | Lake Zone | Min Cutoff (ft NGVD 1929) |
| --- | --- | --- |
| Wahweap Stateline Auxiliary Ramp | South Lake Powell (AZ/UT) | `3,515 ft` |
| Bullfrog North Ramp | North Lake Powell (UT) | `3,525 ft` |
| Wahweap Main Launch Ramp | South Lake Powell (AZ) | `3,545 ft` |
| Halls Crossing Launch Ramp | North Lake Powell (UT) | `3,557 ft` |
| Stateline Main Launch Ramp | South Lake Powell (UT) | `3,567 ft` |
| Bullfrog Main Launch Ramp | North Lake Powell (UT) | `3,578 ft` |
| Antelope Point Public Ramp | South Lake Powell (AZ) | `3,588 ft` |

> **Navigation Safety Notice:** Published ramp cutoffs are static engineering reference elevations. Ramps can still close temporarily due to silt, plate maintenance, or weather even when the water sits above cutoff. Always verify active closures directly on [NPS Glen Canyon Changing Lake Levels](https://www.nps.gov/glca/learn/changing-lake-levels.htm) and monitor the live chart at [lakepowellwaterlevel.online](https://lakepowellwaterlevel.online/).

---

## Running Unit Tests

All tests use offline USGS sample payloads and run with Node's built-in test runner:

```bash
node --test tests/powell-level.test.mjs
```

## License

MIT — see [LICENSE](./LICENSE).

## Ramp status and JSON migration

The CLI calculates water-level clearance only. It does not check whether ramps are operating, permitted or safe. Check [the current National Park Service ramp status](https://www.nps.gov/glca/learn/changing-lake-levels.htm) before launching.

JSON schema version 2 replaces the old `openRampCount` with `atOrAboveThresholdRampCount` and each ramp's `status` with `thresholdStatus` (`AT_OR_ABOVE_THRESHOLD` or `BELOW_THRESHOLD`). Consumers should check `schemaVersion` before parsing. Each ramp reports `operationsStatus: "NOT_CHECKED"`; do not use the threshold fields as an operational verdict.
