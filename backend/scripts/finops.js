"use strict";

const names = {
  handle_intro: "开场处理", ask_question: "主问生成", follow_up_and_score: "追问与评分",
  score_sanitize: "评分校验", question_summary: "逐题总结", finish_interview: "终评报告"
};
const colors = ["#6655e8", "#28b5a2", "#f4ae52", "#68a1ef", "#b8bfd6"];
const sum = (list, key) => list.reduce((total, entry) => total + entry[key], 0);
const count = n => n.toLocaleString("en-US");
const money = n => "¥" + (n / 1e6).toLocaleString("en-US", {
  minimumFractionDigits: 2, maximumFractionDigits: n !== 0 && Math.abs(n) < 10000 ? 6 : 2
});
const short = n => n >= 1e6 ? (n / 1e6).toFixed(2) + "M" :
  n >= 1000 ? (n / 1000).toFixed(1) + "K" : count(n);
const pct = n => (n * 100).toFixed(1) + "%";
const ms = n => n == null ? "—" : n >= 1000 ? (n / 1000).toFixed(2) + " s" : n.toFixed(1) + " ms";
const pad = n => String(n).padStart(2, "0");
const monthName = m => m.slice(0, 4) + " 年 " + Number(m.slice(5)) + " 月";
const dayCount = m => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate();

function median(sorted) {
  const n = sorted.length;
  return n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null;
}

function nodeStats(events) {
  const times = events.map(e => e[2]).sort((a, b) => a - b);
  const n = times.length;
  const errors = events.filter(e => !e[3]).length;
  return { n, errors, success: n ? (n - errors) / n : null,
    p50: median(times), p95: n ? times[Math.ceil(n * 0.95) - 1] : null };
}

function summarize(data, month) {
  const rows = data.rows.filter(r => r.day.slice(0, 7) === month);
  const sessions = new Map(), models = new Map();
  let other = 0;
  for (const r of rows) {
    const model = r.provider + " / " + r.model;
    const item = models.get(model) || { name: r.model, provider: r.provider, micro: 0 };
    item.micro += r.micro;
    models.set(model, item);
    if (r.sid == null) { other += r.micro; continue; }
    const s = sessions.get(r.sid) || { id: r.sid, models: new Set(), last: "",
      input: 0, output: 0, calls: 0, micro: 0 };
    s.models.add(r.model);
    if (r.day > s.last) s.last = r.day;
    for (const k of ["micro", "input", "output", "calls"]) s[k] += r[k];
    sessions.set(r.sid, s);
  }
  const list = [...sessions.values()].sort((a, b) => b.micro - a.micro || b.id - a.id);
  const mid = median(list.map(s => s.micro));
  const threshold = list.length >= 5 && mid > 0 ? mid * 2 : null;
  for (const s of list) s.high = threshold !== null && s.micro > threshold;
  const events = data.traces.filter(e => sessions.has(e[0]));
  const stages = Object.keys(names).map(k => ({
    name: names[k], ...nodeStats(events.filter(e => e[1] === k))
  })).filter(x => x.n).sort((a, b) => b.p95 - a.p95);
  return { rows, total: sum(rows, "micro"), calls: sum(rows, "calls"),
    input: sum(rows, "input"), output: sum(rows, "output"), zeros: sum(rows, "zeros"),
    other, threshold, list, average: list.length ? sum(list, "micro") / list.length : null,
    models: [...models.values()].sort((a, b) => b.micro - a.micro),
    perf: nodeStats(events), stages, coverage: new Set(events.map(e => e[0])).size };
}

function daily(data, month, tokens) {
  const values = Array(dayCount(month)).fill(0);
  for (const r of data.rows) {
    if (r.day.slice(0, 7) !== month) continue;
    values[Number(r.day.slice(8)) - 1] += tokens ? r.input + r.output : r.micro;
  }
  if (data.generated && data.generated.slice(0, 7) === month) {
    values.length = +data.generated.slice(8, 10);
  }
  if (data.generated && data.generated.slice(0, 7) < month) return [];
  return values;
}

function budgetState(total, limit) {
  const ratio = limit > 0 ? total / limit : null;
  return { ratio, over: ratio > 1, alert: ratio >= .8 };
}

function csvText(rows) {
  function field(value) {
    let s = String(value ?? "");
    if (/^[\s\uFEFF]*[=+@\-]/u.test(s) || /^[\t\r\n]/.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  }
  return "\uFEFF" + rows.map(row => row.map(field).join(",")).join("\r\n") + "\r\n";
}

function exportRows(summary, performance) {
  if (performance) return [["节点", "样本数", "出错次数", "成功率", "中位毫秒", "P95毫秒"],
    ...summary.stages.map(s => [s.name, s.n, s.errors, pct(s.success), s.p50, s.p95])];
  return [["日期 (UTC+8)", "场次", "供应商", "模型", "调用数", "输入Token", "输出Token", "预估费用(CNY)", "零费用调用数"],
    ...summary.rows.map(r => [r.day, r.sid ?? "未关联", r.provider, r.model, r.calls,
      r.input, r.output, (r.micro / 1e6).toFixed(6), r.zeros])];
}

// Fixed synthetic examples. No live prices, credentials, conversations or network requests.
function demoData() {
  let state = 128;
  function rand() { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; }
  const models = [["deepseek", "DeepSeek V3"], ["qwen", "Qwen Plus"], ["openai", "GPT-4o mini"], ["zhipu", "GLM-4"]];
  const months = ["2026-11", "2026-10", "2026-09"];
  const rows = [], traces = [];
  let sid = 1000;
  for (const month of [...months].reverse()) {
    for (let day = 1; day <= dayCount(month); day++) {
      const n = 1 + Math.floor(rand() * 4);
      for (let j = 0; j < n; j++) {
        const m = Math.min(3, Math.floor(rand() ** 1.8 * 4));
        const [provider, model] = models[m];
        const input = Math.floor(12000 + 34000 * rand());
        const output = Math.floor(input * (.15 + rand() * .22));
        const calls = Math.floor(rand() * 9) + 4;
        const factor = j === 0 && [8, 19, 26].includes(day) ? 3.6 : 1;
        const micro = Math.round((input * 8 + output * 28) * factor * (month === months[0] ? 1.24 : .84));
        rows.push({ sid: ++sid, day: month + "-" + pad(day), provider, model, input, output, calls, micro, zeros: 0 });
        for (const [i, stage] of Object.keys(names).entries()) {
          const latency = Math.round([450, 1550, 2980, 2, 780, 3850][i] * (.5 + rand()));
          traces.push([sid, stage, latency, rand() > .018]);
        }
      }
    }
  }
  return { rows, traces, months, skipped: 0, traceEnabled: true };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { summarize, daily, nodeStats, budgetState, csvText, exportRows, demoData };
} else {
  mount();
}

function mount() {
  const el = id => document.getElementById(id);
  const put = (id, text) => { el(id).textContent = text; };
  const press = (a, b, active) => {
    el(a).setAttribute("aria-pressed", String(!active));
    el(b).setAttribute("aria-pressed", String(active));
  };
  const snapshot = JSON.parse(el("snapshot").textContent);
  const demo = snapshot === null;
  const data = snapshot ?? demoData();
  const budgets = new Map();
  let month = data.months[0], report, page = 0, tokens = false, flagged = false, performance = false;
  const key = () => "offerbuddy-finops:v1:" + (demo ? "demo" : location.pathname) + ":" + month;
  function getBudget() {
    if (!budgets.has(month)) {
      let saved;
      try { saved = localStorage.getItem(key()); } catch { /* file storage may be disabled */ }
      budgets.set(month, saved == null ? (demo ? 60000000 : 0) : Number(saved));
    }
    return budgets.get(month);
  }

  function setBudget(value) {
    budgets.set(month, value);
    try { localStorage.setItem(key(), String(value)); } catch { /* in-memory fallback */ }
    el("budgetBox").close();
    paintBudget();
  }

  function paintBudget() {
    const limit = getBudget();
    const { ratio, over, alert } = budgetState(report.total, limit);
    put("percent", ratio == null ? "未设置" : pct(ratio));
    el("percent").className = over ? "over" : "";
    el("fill").style.width = Math.min(100, 100 * ratio) + "%";
    el("fill").style.background = over ? "#c44a36" : alert ? "#ed9b30" : "";
    put("edit", limit ? "调整预算" : "设置预算");
    put("limit", limit ? "预算 " + money(limit) : "设置本月费用提醒");
    put("remaining", limit ? (over ? "超出 " : "剩余 ") + money(Math.abs(limit - report.total)) : "");
    el("remaining").className = over ? "over" : "";
    const warnings = [];
    if (over) warnings.push("本月预估费用已超出预算 " + money(report.total - limit) + "。");
    else if (alert) warnings.push("已使用月度预算的 " + pct(ratio) + "，请留意后续支出。");
    if (report.zeros) warnings.push(report.zeros + " 次有 Token 的调用记录为零费用，请核实定价。");
    put("warning", warnings.join(" "));
    el("warning").hidden = !warnings.length;
  }
  function drawChart() {
    if (performance) return;
    const plot = el("plot"), width = plot.clientWidth, height = plot.clientHeight;
    const previous = data.months[data.months.indexOf(month) + 1];
    const values = daily(data, month, tokens);
    const prior = previous ? daily(data, previous, tokens) : [];
    const max = Math.max(1, ...values, ...prior);
    const unit = 10 ** Math.floor(Math.log10(max / 4));
    const step = Math.ceil(max / (4 * unit)) * unit;
    const fmt = tokens ? short : money;
    const left = tokens ? 52 : Math.max(50, fmt(step * 4).length * 7 + 10);
    const x = i => left + i / (dayCount(month) - 1) * (width - left - 11);
    const zero = height - 27;
    const y = v => zero - v / (4 * step) * (zero - 14);
    const path = series => series.slice(0, dayCount(month)).map((v, i) =>
      (i ? "L" : "M") + x(i) + " " + y(v)).join(" ");
    put("chartTitle", tokens ? "每日 Token 趋势" : "每日费用趋势");
    press("moneyBtn", "tokenBtn", tokens);
    put("today", monthName(month));
    el("comparison").hidden = !previous;
    if (previous) put("prev", monthName(previous));
    const top = Math.max(...values, 0);
    const index = values.indexOf(top);
    put("peak", top ? "峰值 " + (index + 1) + " 日 · " + (tokens ? count(top) : fmt(top)) : "");
    plot.replaceChildren();
    if (!report.rows.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "该月没有用量记录";
      plot.append(empty);
      el("comparison").hidden = true;
      plot.onpointermove = plot.onkeydown = null;
      return;
    }
    // Only numeric geometry/labels are interpolated here. Database strings use textContent.
    const grid = Array.from({length: 5}, (_, i) =>
      '<path stroke="#e4e7f1" stroke-dasharray="4 4" d="M' + left + ' ' + y(i * step) + 'H' + (width - 11) + '"/>' +
      '<text text-anchor="end" x="' + (left - 9) + '" y="' + (y(i * step) + 4) + '">' + fmt(i * step) + '</text>'
    ).join("");
    const days = [1, 5, 10, 15, 20, 25, dayCount(month)].map(d =>
      '<text text-anchor="middle" x="' + x(d - 1) + '" y="' + (height - 4) + '">' + d + '</text>').join("");
    const last = values.length - 1;
    plot.innerHTML = '<svg aria-hidden="true" fill="#768098" font-size="11">' +
      '<defs><linearGradient id="wash" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#8066fd" stop-opacity=".24"/>' +
      '<stop offset="1" stop-color="#8066fd" stop-opacity=".02"/></linearGradient></defs>' + grid + days +
      '<path d="' + path(values) + ' L' + x(last) + ' ' + zero + 'H' + x(0) + 'Z" fill="url(#wash)"/>' +
      '<path d="' + path(prior) + '" stroke="#aab2ca" stroke-dasharray="5 5" stroke-width="1.7" fill="none"/>' +
      '<path d="' + path(values) + '" stroke="#6553e8" stroke-width="2.7" stroke-linejoin="round" fill="none"/>' +
      '<circle cx="' + x(index) + '" cy="' + y(top) + '" r="4.5" fill="#6553e8" stroke="white" stroke-width="2"/>' +
      '<line id="marker" y1="10" y2="' + zero + '" stroke="#8376ec" stroke-dasharray="3" opacity="0"/></svg>' +
      '<div id="tip" role="status" hidden></div>';
    let cursor = 0;
    function inspect(i) {
      cursor = Math.max(0, Math.min(i, last));
      const position = x(cursor);
      const marker = el("marker");
      marker.setAttribute("x1", position);
      marker.setAttribute("x2", position);
      marker.setAttribute("opacity", "1");
      const text = tokens ? count : money;
      put("tip", (cursor + 1) + " 日  ·  " + text(values[cursor]) +
        (prior[cursor] != null ? "\n上月同日  " + text(prior[cursor]) : ""));
      el("tip").hidden = false;
      const radius = el("tip").offsetWidth / 2;
      el("tip").style.left = Math.max(radius, Math.min(width - radius, position)) + "px";
    }
    plot.onpointermove = e => inspect(Math.round((e.clientX - plot.getBoundingClientRect().left - left) / (x(1) - left)));
    plot.onkeydown = e => {
      if (["ArrowRight", "ArrowLeft"].includes(e.key)) {
        e.preventDefault();
        inspect(cursor + (e.key === "ArrowRight" ? 1 : -1));
      }
    };
    plot.onpointerleave = plot.onblur = () => {
      if (el("marker")) { el("marker").setAttribute("opacity", "0"); el("tip").hidden = true; }
    };
  }

  function drawModels() {
    const { total, models } = report;
    put("mix", models.length + " 个");
    const entries = models.length > 5 ? [...models.slice(0, 4),
      {name: "其他模型", micro: sum(models.slice(4), "micro")}] : models;
    el("models").replaceChildren();
    let start = 0;
    const arcs = [];
    entries.forEach((entry, i) => {
      const share = total ? entry.micro / total : 0;
      const end = start + share * 360;
      if (share) arcs.push(colors[i] + " " + start + "deg " + end + "deg");
      start = end;
      const row = document.createElement("div");
      row.className = "row";
      row.innerHTML = '<span class="dot"></span><span class="name"></span><b></b><small></small>';
      const [dot, label, cost, fraction] = row.children;
      dot.style.background = colors[i];
      label.textContent = entry.name;
      label.title = entry.provider ? entry.provider + " / " + entry.name : entry.name;
      cost.textContent = money(entry.micro);
      fraction.textContent = total ? pct(share) : "—";
      el("models").append(row);
    });
    el("ring").style.background = total ? "conic-gradient(" + arcs.join(",") + ")" : "#edf0f6";
    if (!entries.length) put("models", "暂无模型记录");
  }

  function addRow(table, fields) {
    const row = el(table).insertRow();
    for (const field of fields) row.insertCell().textContent = field;
    return row;
  }

  function emptyRow(id, length, text) {
    const cell = addRow(id, [text]).cells[0];
    cell.colSpan = length;
    cell.className = "empty";
    cell.style.textAlign = "center";
  }

  function drawTable() {
    const { list, threshold } = report;
    const rows = flagged ? list.filter(s => s.high) : list;
    const pages = Math.max(1, Math.ceil(rows.length / 6));
    page = Math.max(0, Math.min(pages - 1, page));
    press("all", "flagged", flagged);
    put("flagged", "高成本 " + list.filter(s => s.high).length);
    put("baseline", threshold == null ? "至少 5 场且费用中位数大于零时标记高成本场次" :
      "按费用降序排列 · 超过 " + money(threshold) + "（当月中位数的 2 倍）标记为高成本");
    el("sessionsBody").replaceChildren();
    for (const s of rows.slice(page * 6, page * 6 + 6)) {
      const row = addRow("sessionsBody", ["#" + s.id, [...s.models].join(" / "), s.last, count(s.calls),
        count(s.input), count(s.output), money(s.micro)]);
      if (s.high) {
        const label = document.createElement("span");
        label.className = "badge"; label.textContent = "高成本";
        row.cells[0].append(label);
      }
      row.cells[6].style.fontWeight = "650";
    }
    if (!rows.length) emptyRow("sessionsBody", 7, flagged ? "没有符合条件的高成本场次" : "本月没有关联面试的调用");
    put("pageInfo", "共 " + rows.length + " 场 · 第 " + (page + 1) + " / " + pages + " 页");
    el("back").disabled = page === 0;
    el("next").disabled = page >= pages - 1;
    put("unlinked", "未关联面试的费用 " + money(report.other) + " 已计入月度总额，不计入单场均费。");
  }

  function drawPerformance() {
    const { perf, stages, coverage, list } = report;
    const box = el("perfCards");
    box.replaceChildren();
    for (const [title, value, icon, cls] of [
      ["节点样本", count(perf.n), "layers", ""], ["执行成功率", perf.n ? pct(perf.success) : "—", "sessions", "sea"],
      ["中位耗时", ms(perf.p50), "clock", "ice"], ["P95 耗时", ms(perf.p95), "clock", "sun"]
    ]) {
      const card = document.createElement("div");
      card.className = "card";
      card.innerHTML = '<div class="line">' + title + '<span class="symbol ' + cls + '"><svg class="icon"><use href="#' +
        icon + '"/></svg></span></div><strong>' + value + '</strong>';
      box.append(card);
    }
    put("coverage", "当月有费用记录的 " + list.length + " 场面试中，" + coverage + " 场有可用的整场日志，含跨月节点。");
    el("stages").replaceChildren();
    for (const s of stages) {
      const row = addRow("stages", [s.name, count(s.n), s.errors, pct(s.success), ms(s.p50), ms(s.p95)]);
      const bar = document.createElement("span");
      bar.className = "progress bar";
      bar.append(document.createElement("span"));
      bar.firstChild.style.width = 100 * s.p95 / (stages[0].p95 || 1) + "%";
      row.cells[5].prepend(bar);
    }
    if (!perf.n) emptyRow("stages", 6, data.traceEnabled ? "没有匹配的有效节点记录" : "未载入日志。可由本地管理员使用 --trace-dir 生成性能视图。");
    put("traceNote", "并行的追问与评分按一个计时节点展示。成功率反映节点有无抛出异常。" +
      (data.skipped ? " 整份快照已跳过 " + data.skipped + " 条无效或未识别日志。" : ""));
  }

  function refresh() {
    report = summarize(data, month);
    page = 0;
    press("costTab", "perfTab", performance);
    el("cost").hidden = performance;
    el("performance").hidden = !performance;
    put("heading", performance ? "节点性能分析" : "AI 成本分析");
    put("subtitle", performance ? "按面试场次匹配执行日志，定位耗时较高的节点" :
      "按月查看模型用量、预估费用与预算执行情况");
    el("export").disabled = performance ? !report.perf.n : !report.rows.length;
    if (performance) { drawPerformance(); return; }
    put("total", money(report.total));
    put("callCount", "模型调用 " + count(report.calls) + " 次");
    put("tokens", short(report.input + report.output));
    put("io", "输入 " + short(report.input) + "  /  输出 " + short(report.output));
    put("average", report.average == null ? "—" : money(report.average));
    put("sessionCount", "关联 " + report.list.length + " 场面试");
    paintBudget(); drawModels(); drawChart(); drawTable();
  }

  for (const m of data.months) el("month").add(new Option(monthName(m), m));
  put("source", demo ? "演示数据" : "本地快照");
  if (!demo) el("source").classList.add("local");
  put("foot", (demo ? "当前为模拟数据，仅供功能演示。" : "快照生成于 " + data.generated + " (UTC+8)，更新后请重新生成。") +
    " 金额按人民币估算，实际费用以供应商账单为准。数据仅在本地处理。");
  el("month").onchange = e => { month = e.target.value; flagged = false; refresh(); };
  el("costTab").onclick = () => { performance = false; refresh(); };
  el("perfTab").onclick = () => { performance = true; refresh(); };
  el("moneyBtn").onclick = () => { tokens = false; drawChart(); };
  el("tokenBtn").onclick = () => { tokens = true; drawChart(); };
  el("all").onclick = () => { page = 0; flagged = false; drawTable(); };
  el("flagged").onclick = () => { page = 0; flagged = true; drawTable(); };
  el("back").onclick = () => { page--; drawTable(); };
  el("next").onclick = () => { page++; drawTable(); };
  el("help").onclick = () => el("guide").showModal();
  el("closeGuide").onclick = () => el("guide").close();
  el("edit").onclick = () => {
    put("budgetHint", monthName(month) + " · 仅保存在当前浏览器和本报告中。禁用本地存储时仅本次打开有效。");
    el("amount").value = getBudget() ? (getBudget() / 1e6).toFixed(2) : "";
    el("budgetBox").showModal();
    el("amount").select();
  };
  el("cancel").onclick = () => el("budgetBox").close();
  el("reset").onclick = () => setBudget(0);
  el("budgetForm").onsubmit = e => {
    e.preventDefault();
    setBudget(Math.round(el("amount").valueAsNumber * 1e6));
  };
  el("export").onclick = () => {
    const text = csvText(exportRows(report, performance));
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
    link.download = "offerbuddy-" + (demo ? "demo-" : "") + (performance ? "nodes-" : "cost-") + month + ".csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 3000);
  };
  window.addEventListener("resize", drawChart);
  refresh();
}
