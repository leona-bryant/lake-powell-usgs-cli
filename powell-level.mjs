#!/usr/bin/env node
/**
 * Lake Powell USGS Water Level CLI (Station 09379900 - Glen Canyon Dam, AZ)
 * Zero external dependencies (Node 24+).
 *
 * Queries public read-only USGS Water Services JSON endpoints for:
 * - parameterCd=62614 (NGVD 1929 — official datum for Glen Canyon NRA boat ramp cutoffs)
 * - parameterCd=62615 (NAVD 1988 — reads ~2.9 ft higher than NGVD 1929)
 *
 * Live interactive chart & ramp dashboard: https://lakepowellwaterlevel.online/
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const STATION_ID = "09379900";
export const PARAM_NGVD29 = "62614";
export const PARAM_NAVD88 = "62615";
export const FULL_POOL_FT = 3700;
export const MIN_POWER_POOL_FT = 3490;
export const DEAD_POOL_FT = 3370;
export const MIN_PLAUSIBLE_ELEVATION_FT = 3000;
export const MAX_DRAFT_MARGIN_FT = 50;

export const GLEN_CANYON_RAMPS = [
  {
    id: "wahweap-stateline-aux",
    name: "Wahweap Stateline Auxiliary Ramp",
    area: "South Lake Powell (AZ/UT)",
    minFt: 3515,
  },
  {
    id: "bullfrog-north",
    name: "Bullfrog North Ramp",
    area: "North Lake Powell (UT)",
    minFt: 3525,
  },
  {
    id: "wahweap-main",
    name: "Wahweap Main Launch Ramp",
    area: "South Lake Powell (AZ)",
    minFt: 3545,
  },
  {
    id: "halls-crossing",
    name: "Halls Crossing Launch Ramp",
    area: "North Lake Powell (UT)",
    minFt: 3557,
  },
  {
    id: "stateline-main",
    name: "Stateline Main Launch Ramp",
    area: "South Lake Powell (UT)",
    minFt: 3567,
  },
  {
    id: "bullfrog-main",
    name: "Bullfrog Main Launch Ramp",
    area: "North Lake Powell (UT)",
    minFt: 3578,
  },
  {
    id: "antelope-point-public",
    name: "Antelope Point Public Ramp",
    area: "South Lake Powell (AZ)",
    minFt: 3588,
  },
];

export class UsgsDataError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsgsDataError";
  }
}

export function buildUsgsUrls(stationId = STATION_ID) {
  const safeId = encodeURIComponent(String(stationId));
  return {
    iv: `https://waterservices.usgs.gov/nwis/iv/?format=json&sites=${safeId}&parameterCd=${PARAM_NGVD29},${PARAM_NAVD88}&period=P2D`,
    dv: `https://waterservices.usgs.gov/nwis/dv/?format=json&sites=${safeId}&parameterCd=${PARAM_NGVD29}&period=P35D`,
  };
}

export function validateDraftMargin(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === "") return 0;
  const str = String(rawValue).trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(str)) {
    throw new RangeError(`Invalid --draft-margin value "${rawValue}": must be a non-negative number in feet.`);
  }
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0 || num > MAX_DRAFT_MARGIN_FT) {
    throw new RangeError(
      `Invalid --draft-margin value ${num}: must be between 0 and ${MAX_DRAFT_MARGIN_FT} ft.`
    );
  }
  return +num.toFixed(2);
}

/**
 * Extracts valid numeric elevation points for a specific USGS parameterCd,
 * rejecting NaN, empty strings, USGS sentinel codes (-999999), and non-plausible values.
 */
export function extractSeriesPoints(usgsPayload, parameterCd) {
  const list = usgsPayload?.value?.timeSeries;
  if (!Array.isArray(list)) return { stationName: null, points: [] };

  const series = list.find(
    (ts) => ts?.variable?.variableCode?.[0]?.value === String(parameterCd)
  );
  if (!series) return { stationName: null, points: [] };

  const stationName = series.sourceInfo?.siteName || null;
  const rawValues = series.values?.[0]?.value;
  if (!Array.isArray(rawValues)) return { stationName, points: [] };

  const points = [];
  for (const item of rawValues) {
    if (!item || typeof item !== "object") continue;
    const rawStr = String(item.value ?? "").trim();
    if (!rawStr) continue;
    const num = Number(rawStr);
    if (!Number.isFinite(num) || num < MIN_PLAUSIBLE_ELEVATION_FT) continue;
    const dateTime = String(item.dateTime || "").trim();
    const ts = Date.parse(dateTime);
    if (!dateTime || !Number.isFinite(ts)) continue;
    points.push({
      dateTime,
      timestampMs: ts,
      valueFt: +num.toFixed(2),
      qualifiers: Array.isArray(item.qualifiers) ? item.qualifiers : [],
    });
  }

  points.sort((a, b) => a.timestampMs - b.timestampMs);
  return { stationName, points };
}

export function computeDatumOffset(ngvd29Point, navd88Points) {
  if (!ngvd29Point || !Array.isArray(navd88Points) || navd88Points.length === 0) {
    return {
      available: false,
      navd88Ft: null,
      navd88Time: null,
      offsetFt: null,
      timeDiffMinutes: null,
    };
  }
  let closest = navd88Points[0];
  let minDiff = Math.abs(closest.timestampMs - ngvd29Point.timestampMs);
  for (const pt of navd88Points) {
    const diff = Math.abs(pt.timestampMs - ngvd29Point.timestampMs);
    if (diff < minDiff) {
      closest = pt;
      minDiff = diff;
    }
  }
  return {
    available: true,
    navd88Ft: closest.valueFt,
    navd88Time: closest.dateTime,
    offsetFt: +(closest.valueFt - ngvd29Point.valueFt).toFixed(2),
    timeDiffMinutes: +(minDiff / 60000).toFixed(1),
  };
}

export function computeDelta24h(points) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const latest = points[points.length - 1];
  const targetMs = latest.timestampMs - 24 * 3600 * 1000;
  let closest = points[0];
  let bestDiff = Math.abs(closest.timestampMs - targetMs);
  for (const pt of points) {
    const diff = Math.abs(pt.timestampMs - targetMs);
    if (diff < bestDiff) {
      closest = pt;
      bestDiff = diff;
    }
  }
  return +(latest.valueFt - closest.valueFt).toFixed(2);
}

export function computeDelta30d(latestFt, dailyPoints) {
  if (!Number.isFinite(latestFt) || !Array.isArray(dailyPoints) || dailyPoints.length === 0) {
    return null;
  }
  const latestDaily = dailyPoints[dailyPoints.length - 1];
  const targetMs = latestDaily.timestampMs - 30 * 24 * 3600 * 1000;
  let closest = dailyPoints[0];
  let bestDiff = Math.abs(closest.timestampMs - targetMs);
  for (const pt of dailyPoints) {
    const diff = Math.abs(pt.timestampMs - targetMs);
    if (diff < bestDiff) {
      closest = pt;
      bestDiff = diff;
    }
  }
  return {
    delta30dFt: +(latestFt - closest.valueFt).toFixed(2),
    referenceDate: closest.dateTime.slice(0, 10),
    referenceFt: closest.valueFt,
  };
}

export function evaluateRamps(elevationNgvd29Ft, draftMarginFt = 0, ramps = GLEN_CANYON_RAMPS) {
  const margin = validateDraftMargin(draftMarginFt);
  if (!Number.isFinite(elevationNgvd29Ft)) {
    throw new UsgsDataError("Cannot evaluate ramps without a valid NGVD 1929 elevation.");
  }
  return ramps.map((r) => {
    const requiredFt = +(r.minFt + margin).toFixed(2);
    const clearanceFt = +(elevationNgvd29Ft - requiredFt).toFixed(2);
    const meetsThreshold = clearanceFt >= 0;
    return {
      id: r.id,
      name: r.name,
      area: r.area,
      minCutoffFt: r.minFt,
      draftMarginFt: margin,
      requiredFt,
      clearanceFt,
      thresholdStatus: meetsThreshold ? "AT_OR_ABOVE_THRESHOLD" : "BELOW_THRESHOLD",
      operationsStatus: "NOT_CHECKED",
    };
  });
}

export function buildPowellReport(ivPayload, dvPayload, options = {}) {
  const draftMarginFt = validateDraftMargin(options.draftMarginFt ?? 0);
  const ngvdIv = extractSeriesPoints(ivPayload, PARAM_NGVD29);
  const navdIv = extractSeriesPoints(ivPayload, PARAM_NAVD88);
  const ngvdDv = extractSeriesPoints(dvPayload, PARAM_NGVD29);

  if (ngvdIv.points.length === 0) {
    throw new UsgsDataError(
      `Missing valid instantaneous elevation readings for USGS station ${STATION_ID} parameterCd=${PARAM_NGVD29} (NGVD 1929).`
    );
  }

  const latest = ngvdIv.points[ngvdIv.points.length - 1];
  const delta24hFt = computeDelta24h(ngvdIv.points);
  const delta30d = computeDelta30d(latest.valueFt, ngvdDv.points);
  const datumComparison = computeDatumOffset(latest, navdIv.points);
  const ramps = evaluateRamps(latest.valueFt, draftMarginFt);

  return {
    schemaVersion: 2,
    stationId: STATION_ID,
    stationName: ngvdIv.stationName || "LAKE POWELL AT GLEN CANYON DAM, AZ",
    primaryDatum: "NGVD 1929",
    primaryParameterCd: PARAM_NGVD29,
    latestFt: latest.valueFt,
    latestTime: latest.dateTime,
    qualifiers: latest.qualifiers,
    delta24hFt,
    delta30dFt: delta30d ? delta30d.delta30dFt : null,
    delta30dReferenceDate: delta30d ? delta30d.referenceDate : null,
    datumComparison: {
      secondaryDatum: "NAVD 1988",
      secondaryParameterCd: PARAM_NAVD88,
      ...datumComparison,
    },
    poolThresholds: {
      fullPoolFt: FULL_POOL_FT,
      belowFullPoolFt: +(FULL_POOL_FT - latest.valueFt).toFixed(2),
      minPowerPoolFt: MIN_POWER_POOL_FT,
      aboveMinPowerPoolFt: +(latest.valueFt - MIN_POWER_POOL_FT).toFixed(2),
      deadPoolFt: DEAD_POOL_FT,
      aboveDeadPoolFt: +(latest.valueFt - DEAD_POOL_FT).toFixed(2),
    },
    draftMarginFt,
    atOrAboveThresholdRampCount: ramps.filter((r) => r.thresholdStatus === "AT_OR_ABOVE_THRESHOLD").length,
    operationsStatusUrl: "https://www.nps.gov/glca/learn/changing-lake-levels.htm",
    totalRampCount: ramps.length,
    ramps,
    webDashboardUrl: "https://lakepowellwaterlevel.online/",
  };
}

function fmtSigned(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "n/a";
  return `${n >= 0 ? "+" : ""}${n.toFixed(2)} ft`;
}

export function formatReportTable(report) {
  const lines = [];
  lines.push(`Lake Powell Water Level — USGS ${report.stationId} (${report.stationName})`);
  lines.push(`Official Gauge (NGVD 1929 / param 62614): ${report.latestFt.toFixed(2)} ft  @ ${report.latestTime}`);
  if (report.datumComparison.available) {
    lines.push(
      `NAVD 1988 Reference (param 62615):       ${report.datumComparison.navd88Ft.toFixed(2)} ft  (live offset ${fmtSigned(report.datumComparison.offsetFt)} vs NGVD 1929)`
    );
  } else {
    lines.push("NAVD 1988 Reference (param 62615):       unavailable in payload");
  }
  lines.push(
    `Changes: 24h ${fmtSigned(report.delta24hFt)}  |  30d ${fmtSigned(report.delta30dFt)}${report.delta30dReferenceDate ? ` (since ${report.delta30dReferenceDate})` : ""}`
  );
  lines.push(
    `Pools:   ${report.poolThresholds.belowFullPoolFt.toFixed(2)} ft below Full (3,700)  |  ${report.poolThresholds.aboveMinPowerPoolFt.toFixed(2)} ft above Min Power (3,490)  |  ${report.poolThresholds.aboveDeadPoolFt.toFixed(2)} ft above Dead (3,370)`
  );
  lines.push("");
  lines.push(
    `Glen Canyon Boat Ramps (Draft Margin: +${report.draftMarginFt.toFixed(2)} ft | At or above threshold: ${report.atOrAboveThresholdRampCount}/${report.totalRampCount}):`
  );
  lines.push(
    `${"Ramp".padEnd(35)} ${"Zone".padEnd(26)} ${"Cutoff".padEnd(9)} ${"Req".padEnd(9)} ${"Clearance".padEnd(11)} Water-level threshold`
  );
  lines.push("-".repeat(104));
  for (const r of report.ramps) {
    const clearStr = `${r.clearanceFt >= 0 ? "+" : ""}${r.clearanceFt.toFixed(1)} ft`;
    lines.push(
      `${r.name.padEnd(35)} ${r.area.padEnd(26)} ${(r.minCutoffFt + " ft").padEnd(9)} ${(r.requiredFt.toFixed(1) + " ft").padEnd(9)} ${clearStr.padEnd(11)} ${r.thresholdStatus === "AT_OR_ABOVE_THRESHOLD" ? "At or above threshold" : "Below threshold"}`
    );
  }
  lines.push("");
  lines.push(`Interactive water-level chart and ramp thresholds: ${report.webDashboardUrl}`);
  lines.push("NPS operational status: not checked. Water-level thresholds do not indicate that a ramp is safe or permitted to use.");
  lines.push(`Check current NPS ramp status before launching: ${report.operationsStatusUrl}`);
  return lines.join("\n");
}

/**
 * Fetches JSON via curl.exe on Windows (curl on Unix) for reliable TUN/system proxy
 * compatibility, throwing UsgsDataError on HTTP or parse failures.
 */
export async function fetchJsonWithCurl(url, timeoutSec = 20) {
  const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
  const proc = spawnSync(
    curlBin,
    [
      "-sS",
      "-L",
      "--max-time",
      String(timeoutSec),
      "-A",
      "lake-powell-usgs-cli/1.0 (+https://lakepowellwaterlevel.online/; read-only)",
      "-w",
      "\n__HTTP_STATUS__%{http_code}",
      url,
    ],
    { encoding: "utf8", maxBuffer: 15 * 1024 * 1024 }
  );

  if (proc.error) {
    // Fallback to native fetch if curl binary is missing on a minimal container
    if (proc.error.code === "ENOENT") {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "lake-powell-usgs-cli/1.0 (+https://lakepowellwaterlevel.online/; read-only)",
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(timeoutSec * 1000),
      });
      if (!res.ok) throw new UsgsDataError(`HTTP ${res.status} from ${url}`);
      return res.json();
    }
    throw new UsgsDataError(`Failed to execute ${curlBin}: ${proc.error.message}`);
  }

  if (proc.status !== 0) {
    throw new UsgsDataError(`Request failed for ${url}: ${(proc.stderr || `exit ${proc.status}`).trim()}`);
  }

  const out = proc.stdout || "";
  const marker = "\n__HTTP_STATUS__";
  const idx = out.lastIndexOf(marker);
  const body = idx === -1 ? out : out.slice(0, idx);
  const status = idx === -1 ? 0 : Number(out.slice(idx + marker.length).trim());

  if (status !== 200) {
    throw new UsgsDataError(`HTTP ${status} from USGS endpoint: ${url}`);
  }
  try {
    return JSON.parse(body);
  } catch (err) {
    throw new UsgsDataError(`Invalid JSON returned by USGS endpoint (${url}): ${err.message}`);
  }
}

export function parseCliArgs(argv) {
  const opts = {
    draftMargin: "0",
    json: false,
    fixture: null,
    timeoutSec: 20,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--draft-margin") {
      if (argv[i + 1] === undefined) {
        throw new RangeError("--draft-margin requires a numeric value in feet (e.g. --draft-margin 4)");
      }
      opts.draftMargin = argv[++i];
    } else if (a.startsWith("--draft-margin=")) {
      opts.draftMargin = a.slice("--draft-margin=".length);
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--fixture" && argv[i + 1]) {
      opts.fixture = argv[++i];
    } else if (a === "--timeout" && argv[i + 1]) {
      opts.timeoutSec = Number(argv[++i]) || 20;
    } else if (a === "--help" || a === "-h") {
      opts.help = true;
    } else {
      throw new RangeError(`Unknown option: ${a}`);
    }
  }
  return opts;
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout || ((s) => console.log(s));
  const stderr = deps.stderr || ((s) => console.error(s));
  const fetcher = deps.fetcher || fetchJsonWithCurl;

  let opts;
  try {
    opts = parseCliArgs(argv);
    if (opts.help) {
      stdout(
        [
          "Usage: node powell-level.mjs [options]",
          "",
          "Read-only USGS 09379900 (Lake Powell) elevation & boat ramp clearance CLI.",
          "",
          "Options:",
          "  --draft-margin <ft>  Extra water depth safety margin above ramp cutoffs (default: 0)",
          "  --json               Print structured JSON instead of a human-readable table",
          "  --fixture <path>     Read offline USGS JSON fixture ({ iv, dv }) instead of calling USGS",
          "  --timeout <sec>      Network timeout in seconds (default: 20)",
          "  -h, --help           Show this help message",
        ].join("\n")
      );
      return 0;
    }

    const draftMarginFt = validateDraftMargin(opts.draftMargin);
    let ivPayload;
    let dvPayload;
    if (opts.fixture) {
      const fx = JSON.parse(fs.readFileSync(opts.fixture, "utf8"));
      ivPayload = fx.iv;
      dvPayload = fx.dv;
    } else {
      const urls = buildUsgsUrls(STATION_ID);
      ivPayload = await fetcher(urls.iv, opts.timeoutSec);
      dvPayload = await fetcher(urls.dv, opts.timeoutSec);
    }

    const report = buildPowellReport(ivPayload, dvPayload, { draftMarginFt });
    if (opts.json) {
      stdout(JSON.stringify(report, null, 2));
    } else {
      stdout(formatReportTable(report));
    }
    return 0;
  } catch (err) {
    stderr(`error: ${err.message}`);
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
