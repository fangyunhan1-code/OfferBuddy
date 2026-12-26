const test = require("node:test");
const assert = require("node:assert/strict");
const { summarize, daily, nodeStats, budgetState, exportRows, csvText, demoData } = require("./finops.js");

function row(sid, micro, day = "2026-11-01", model = "sample") {
  return { sid, micro, day, provider: "test", model, input: 10, output: 5, calls: 1, zeros: 0 };
}

test("per-session denominator excludes unassigned calls and other months", () => {
  const rows = [row(1, 2), row(1, 3), row(2, 7), row(null, 99), row(2, 9, "2026-10-30")];
  const traces = [[1, "ask_question", 1, true], [3, "ask_question", 9, false]];
  const r = summarize({rows, traces}, "2026-11");
  assert.deepEqual([r.total, r.average, r.calls, r.coverage, r.perf.n], [111, 6, 4, 1, 1]);
  assert.equal(r.total, r.list.reduce((t, s) => t + s.micro, r.other));
  assert.equal(r.total, r.models.reduce((t, m) => t + m.micro, 0));
});

test("median rule is strict, disabled for sparse samples and zero median", () => {
  const costs = values => summarize({rows: values.map((v, i) => row(i, v)), traces: []}, "2026-11");
  assert.equal(costs([1, 2, 3, 99]).threshold, null);
  assert.equal(costs([0, 0, 0, 1, 2]).threshold, null);
  const result = costs([1, 2, 3, 6, 7]);
  assert.equal(result.threshold, 6);
  assert.deepEqual(result.list.filter(s => s.high).map(s => s.micro), [7]);
});

test("nearest rank P95, even median, failures and no samples", () => {
  const events = Array.from({length: 20}, (_, i) => [1, "ask_question", 20 - i, i !== 0]);
  assert.deepEqual(nodeStats(events), {n: 20, errors: 1, success: .95, p50: 10.5, p95: 19});
  assert.equal(nodeStats([]).p95, null);
  assert.equal(nodeStats([]).success, null);
});

test("leap day, daily totals and unfinished months", () => {
  const data = {rows: [row(1, 7, "2024-02-29"), row(2, 8, "2024-02-29")]};
  assert.equal(daily(data, "2024-02", true)[28], 30);
  assert.equal(daily(data, "2024-02", false)[28], 15);
  data.generated = "2024-03-02 03:20";
  assert.equal(daily(data, "2024-03", true).length, 2);
  assert.equal(daily(data, "2024-04", true).length, 0);
});

test("budget thresholds and unset state", () => {
  assert.equal(budgetState(3, 0).ratio, null);
  assert.equal(budgetState(79, 100).alert, false);
  assert.equal(budgetState(80, 100).alert, true);
  assert.equal(budgetState(100, 100).over, false);
  assert.equal(budgetState(101, 100).over, true);
});

test("CSV keeps six decimals, BOM and escaped spreadsheet values", () => {
  const r = summarize({rows: [row(null, 1234, "2026-11-02", ' =A1,"x"')], traces: []}, "2026-11");
  const csv = csvText(exportRows(r, false));
  assert.ok(csv.startsWith("\uFEFF"));
  assert.ok(csv.includes("\"' =A1,\"\"x\"\"\""));
  assert.ok(csv.includes('"0.001234"'));
  assert.equal(r.average, null);
  assert.equal(exportRows(r, true).length, 1);
});

test("demo has stable, reconciled data for both exports", () => {
  const d = demoData();
  assert.deepEqual(d, demoData());
  for (const m of d.months) {
    const r = summarize(d, m);
    assert.equal(daily(d, m, false).reduce((a, b) => a + b, 0), r.total);
    assert.equal(exportRows(r, true).length, 7);
    assert.equal(r.coverage, r.list.length);
    assert.ok(r.list.some(s => s.high));
  }
});
