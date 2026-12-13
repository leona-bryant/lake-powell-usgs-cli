/**
 * Failure modes guarded by this test suite:
 * - Confusing NAVD 1988 (62615) with NGVD 1929 (62614) or miscalculating the ~+2.9 ft offset.
 * - Misclassifying any of the 7 Glen Canyon boat ramps or ignoring --draft-margin.
 * - Accepting invalid --draft-margin arguments or sentinel/NaN USGS readings (-999999 / "Eqp").
 * - Breaking JSON schema output, table formatting, or returning exit 0 on upstream API errors.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  GLEN_CANYON_RAMPS,
  UsgsDataError,
  validateDraftMargin,
  extractSeriesPoints,
  computeDatumOffset,
  computeDelta24h,
  computeDelta30d,
  evaluateRamps,
  buildPowellReport,
  formatReportTable,
  runCli,
} from "../powell-level.mjs";

function makeUsgsPayload(seriesList) {
  return {
    value: {
      timeSeries: seriesList.map(({ code, name, values }) => ({
        sourceInfo: { siteName: name || "LAKE POWELL AT GLEN CANYON DAM, AZ" },
        variable: { variableCode: [{ value: code }] },
        values: [{ value: values }],
      })),
    },
  };
}

function samplePayloads(latestNgvd = 3541.5, latestNavd = 3544.4) {
  const iv = makeUsgsPayload([
    {
      code: "62614",
      values: [
        { dateTime: "2026-12-07T19:45:00.000-07:00", value: (latestNgvd - 0.1).toFixed(2), qualifiers: ["P"] },
        { dateTime: "2026-12-08T07:45:00.000-07:00", value: (latestNgvd - 0.05).toFixed(2), qualifiers: ["P"] },
        { dateTime: "2026-12-08T19:45:00.000-07:00", value: latestNgvd.toFixed(2), qualifiers: ["P"] },
      ],
    },
    {
      code: "62615",
      values: [
        { dateTime: "2026-12-07T19:45:00.000-07:00", value: (latestNavd - 0.1).toFixed(2), qualifiers: ["P"] },
        { dateTime: "2026-12-08T19:45:00.000-07:00", value: latestNavd.toFixed(2), qualifiers: ["P"] },
      ],
    },
  ]);

  const dv = makeUsgsPayload([
    {
      code: "62614",
      values: [
        { dateTime: "2026-11-07T00:00:00.000", value: "3538.10", qualifiers: ["P"] },
        { dateTime: "2026-11-22T00:00:00.000", value: "3540.00", qualifiers: ["P"] },
        { dateTime: "2026-12-07T00:00:00.000", value: "3541.40", qualifiers: ["P"] },
      ],
    },
  ]);

  return { iv, dv };
}

test("1. Computes exact live NGVD 1929 (62614) vs NAVD 1988 (62615) offset (+2.90 ft)", () => {
  const { iv, dv } = samplePayloads(3541.5, 3544.4);
  const report = buildPowellReport(iv, dv);
  assert.equal(report.latestFt, 3541.5);
  assert.equal(report.datumComparison.available, true);
  assert.equal(report.datumComparison.navd88Ft, 3544.4);
  assert.equal(report.datumComparison.offsetFt, 2.9);
  assert.equal(report.datumComparison.timeDiffMinutes, 0);
});

test("2. Gracefully handles missing NAVD 1988 (62615) series while still reporting NGVD 1929", () => {
  const iv = makeUsgsPayload([
    {
      code: "62614",
      values: [{ dateTime: "2026-12-08T19:45:00.000-07:00", value: "3541.50", qualifiers: ["P"] }],
    },
  ]);
  const { dv } = samplePayloads();
  const report = buildPowellReport(iv, dv);
  assert.equal(report.latestFt, 3541.5);
  assert.equal(report.datumComparison.available, false);
  assert.equal(report.datumComparison.offsetFt, null);
});

test("3. Computes 24h delta using point closest to latest - 24 hours", () => {
  const pts = [
    { dateTime: "2026-12-06T19:45:00Z", timestampMs: Date.parse("2026-12-06T19:45:00Z"), valueFt: 3540.0 },
    { dateTime: "2026-12-07T19:45:00Z", timestampMs: Date.parse("2026-12-07T19:45:00Z"), valueFt: 3541.2 },
    { dateTime: "2026-12-08T19:45:00Z", timestampMs: Date.parse("2026-12-08T19:45:00Z"), valueFt: 3541.5 },
  ];
  assert.equal(computeDelta24h(pts), 0.3);
});

test("4. Computes 30d delta from daily mean series accurately", () => {
  const { dv } = samplePayloads();
  const { points } = extractSeriesPoints(dv, "62614");
  const res = computeDelta30d(3541.5, points);
  assert.equal(res.delta30dFt, 3.4);
  assert.equal(res.referenceDate, "2026-11-07");
});

test("5. Evaluates all 7 Glen Canyon boat ramps at 3,541.5 ft with 0 ft margin", () => {
  const ramps = evaluateRamps(3541.5, 0);
  assert.equal(ramps.length, 7);
  assert.equal(GLEN_CANYON_RAMPS.length, 7);
  const openIds = ramps.filter((r) => r.thresholdStatus === "AT_OR_ABOVE_THRESHOLD").map((r) => r.id);
  const closedIds = ramps.filter((r) => r.thresholdStatus === "BELOW_THRESHOLD").map((r) => r.id);
  assert.deepEqual(openIds, ["wahweap-stateline-aux", "bullfrog-north"]);
  assert.deepEqual(closedIds, [
    "wahweap-main",
    "halls-crossing",
    "stateline-main",
    "bullfrog-main",
    "antelope-point-public",
  ]);
  const wahweapMain = ramps.find((r) => r.id === "wahweap-main");
  assert.equal(wahweapMain.clearanceFt, -3.5);
});

test("6. Applies --draft-margin accurately to shift borderline ramp from AT_OR_ABOVE_THRESHOLD to BELOW_THRESHOLD", () => {
  const zeroMargin = evaluateRamps(3546.0, 0).find((r) => r.id === "wahweap-main");
  assert.equal(zeroMargin.thresholdStatus, "AT_OR_ABOVE_THRESHOLD");
  assert.equal(zeroMargin.clearanceFt, 1.0);

  const twoFtMargin = evaluateRamps(3546.0, 2).find((r) => r.id === "wahweap-main");
  assert.equal(twoFtMargin.thresholdStatus, "BELOW_THRESHOLD");
  assert.equal(twoFtMargin.requiredFt, 3547);
  assert.equal(twoFtMargin.clearanceFt, -1.0);
});

test("7. Rejects invalid --draft-margin values (negative, NaN, alpha, excessive)", () => {
  assert.equal(validateDraftMargin("0"), 0);
  assert.equal(validateDraftMargin("4.5"), 4.5);
  assert.throws(() => validateDraftMargin("-1"), RangeError);
  assert.throws(() => validateDraftMargin("abc"), RangeError);
  assert.throws(() => validateDraftMargin("NaN"), RangeError);
  assert.throws(() => validateDraftMargin("99"), RangeError);
});

test("8. Filters out USGS sentinel (-999999), non-numeric ('Eqp'), empty, and null values", () => {
  const noisy = makeUsgsPayload([
    {
      code: "62614",
      values: [
        { dateTime: "2026-12-08T18:00:00Z", value: "-999999" },
        { dateTime: "2026-12-08T18:15:00Z", value: "Eqp" },
        { dateTime: "2026-12-08T18:30:00Z", value: "" },
        { dateTime: "2026-12-08T18:45:00Z", value: null },
        { dateTime: "2026-12-08T19:00:00Z", value: "2999.9" },
        { dateTime: "2026-12-08T19:15:00Z", value: "3541.50", qualifiers: ["P"] },
      ],
    },
  ]);
  const { points } = extractSeriesPoints(noisy, "62614");
  assert.equal(points.length, 1);
  assert.equal(points[0].valueFt, 3541.5);
});

test("9. Throws UsgsDataError when primary NGVD 1929 (62614) series is missing or empty", () => {
  const onlyNavd = makeUsgsPayload([
    {
      code: "62615",
      values: [{ dateTime: "2026-12-08T19:45:00Z", value: "3544.40" }],
    },
  ]);
  assert.throws(() => buildPowellReport(onlyNavd, onlyNavd), UsgsDataError);
});

test("10. Computes accurate Full Pool, Min Power Pool, and Dead Pool distances", () => {
  const { iv, dv } = samplePayloads(3541.5, 3544.4);
  const report = buildPowellReport(iv, dv);
  assert.equal(report.poolThresholds.belowFullPoolFt, 158.5);
  assert.equal(report.poolThresholds.aboveMinPowerPoolFt, 51.5);
  assert.equal(report.poolThresholds.aboveDeadPoolFt, 171.5);
});

test("11. Table formatter renders datum comparison, all 7 ramps, and web dashboard link", () => {
  const { iv, dv } = samplePayloads(3541.5, 3544.4);
  const report = buildPowellReport(iv, dv, { draftMarginFt: 2 });
  const text = formatReportTable(report);
  assert.match(text, /3541\.50 ft/);
  assert.match(text, /3544\.40 ft/);
  assert.match(text, /\+2\.90 ft/);
  assert.match(text, /Draft Margin: \+2\.00 ft/);
  assert.match(text, /Wahweap Stateline Auxiliary Ramp/);
  assert.match(text, /Antelope Point Public Ramp/);
  assert.match(text, /https:\/\/lakepowellwaterlevel\.online\//);
});

test("12. CLI runs end-to-end with mock fetcher (--json), --fixture file, and returns exit 1 on errors", async () => {
  const { iv, dv } = samplePayloads(3541.5, 3544.4);
  const requestedUrls = [];
  const mockFetcher = async (url) => {
    requestedUrls.push(url);
    return url.includes("/iv/") ? iv : dv;
  };

  let outText = "";
  let errText = "";
  const codeOk = await runCli(["--draft-margin", "4", "--json"], {
    fetcher: mockFetcher,
    stdout: (s) => {
      outText += s;
    },
    stderr: (s) => {
      errText += s;
    },
  });
  assert.equal(codeOk, 0);
  assert.equal(errText, "");
  assert.equal(requestedUrls.length, 2);
  const parsed = JSON.parse(outText);
  assert.equal(parsed.stationId, "09379900");
  assert.equal(parsed.draftMarginFt, 4);
  assert.equal(parsed.ramps.length, 7);
  assert.equal(parsed.datumComparison.offsetFt, 2.9);

  // Fixture mode
  const tmpFile = path.join(os.tmpdir(), `powell-fixture-${Date.now()}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify({ iv, dv }), "utf8");
  try {
    let fxOut = "";
    const codeFx = await runCli(["--fixture", tmpFile, "--json"], {
      stdout: (s) => {
        fxOut += s;
      },
      stderr: () => {},
    });
    assert.equal(codeFx, 0);
    assert.equal(JSON.parse(fxOut).latestFt, 3541.5);
  } finally {
    fs.unlinkSync(tmpFile);
  }

  // Error mode (HTTP failure returns exit code 1 cleanly without crashing)
  let failErr = "";
  const codeFail = await runCli(["--json"], {
    fetcher: async () => {
      throw new UsgsDataError("HTTP 503 from USGS endpoint");
    },
    stdout: () => {},
    stderr: (s) => {
      failErr += s;
    },
  });
  assert.equal(codeFail, 1);
  assert.match(failErr, /HTTP 503/);
});

test("Bullfrog North threshold is not an operational status", () => {
  const ramp = evaluateRamps(3541.40, 2).find((r) => r.id === "bullfrog-north");
  assert.equal(ramp.clearanceFt, 14.4);
  assert.equal(ramp.thresholdStatus, "AT_OR_ABOVE_THRESHOLD");
  assert.equal(ramp.operationsStatus, "NOT_CHECKED");
  assert.equal(Object.hasOwn(ramp, "status"), false);
});
