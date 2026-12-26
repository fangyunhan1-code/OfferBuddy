"""Generate a private, offline OfferBuddy FinOps report. No app imports or server."""
from __future__ import annotations

import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
import json
import math
import os
from pathlib import Path
import sqlite3

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parent
ZONE = timezone(timedelta(hours=8))
STAGES = {"handle_intro", "ask_question", "follow_up_and_score",
          "score_sanitize", "question_summary", "finish_interview"}
# Only attach an interview ID when both sides belong to the same user.
USAGE_SQL = """
    SELECT u.created_at, s.id, u.provider, u.model, u.input_tokens,
           u.output_tokens, u.cost_yuan
      FROM llm_usages u
      LEFT JOIN interview_sessions s ON s.id = u.session_id AND s.user_id = u.user_id
     WHERE u.user_id = ? AND u.created_at >= ? AND u.created_at < ?
     ORDER BY u.created_at, u.id
"""


def shift_month(start: datetime, delta: int) -> datetime:
    year, month = divmod(start.year * 12 + start.month - 1 + delta, 12)
    return start.replace(year=year, month=month + 1, day=1)


def local_day(value) -> str:
    dt = value if isinstance(value, datetime) else datetime.fromisoformat(value)
    if dt.tzinfo is None:  # OfferBuddy stores UTC in timezone-naive SQL columns.
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(ZONE).date().isoformat()


def collect_usage(cursor, username, end_month, *, postgres=False):
    start = datetime.strptime(end_month, "%Y-%m").replace(tzinfo=ZONE)
    months = [shift_month(start, i).strftime("%Y-%m") for i in (0, -1, -2)]
    bounds = [shift_month(start, i).astimezone(timezone.utc).replace(tzinfo=None)
              for i in (-2, 1)]

    def execute(sql, args):
        cursor.execute(sql.replace("?", "%s") if postgres else sql, args)

    execute("SELECT id FROM users WHERE username = ?", (username,))
    user = cursor.fetchone()
    if not user:
        raise ValueError("未找到该用户名，请核对账号和数据库路径。")
    if not postgres:
        bounds = [dt.isoformat(sep=" ") for dt in bounds]
    execute(USAGE_SQL, (user[0], *bounds))
    groups = {}
    for created, session, provider, model, inp, out, yuan in cursor:
        day = local_day(created)
        key = (day, session, provider, model)
        row = groups.setdefault(key, dict(day=day, sid=session, provider=provider, model=model,
                                          calls=0, input=0, output=0, micro=0, zeros=0))
        # Match the six-decimal precision in services/llm/manager.py.
        cost = Decimal(str(yuan))
        if not cost.is_finite() or cost < 0 or min(inp, out) < 0:
            raise ValueError("发现无效的费用或 Token 数据，请检查原始记录。")
        micro = int((cost * 1_000_000).to_integral_value(rounding=ROUND_HALF_UP))
        row["calls"] += 1
        row["input"] += inp
        row["output"] += out
        row["micro"] += micro
        row["zeros"] += int(micro == 0 and inp + out > 0)
    return {"months": months, "rows": list(groups.values()), "traces": [], "skipped": 0}


def sqlite_report(path: Path, username: str, month: str):
    uri = path.resolve(strict=True).as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        return collect_usage(db.cursor(), username, month)


def postgres_report(username: str, month: str):
    url = os.getenv("DATABASE_URL", "")
    if not url.startswith(("postgresql://", "postgresql+psycopg2://")):
        raise ValueError("请在当前环境中设置 PostgreSQL DATABASE_URL。")
    try:
        import psycopg2
    except ImportError:
        raise ValueError("请在已安装项目依赖的后端环境里运行 --postgres。") from None
    try:
        with closing(psycopg2.connect(url.replace("postgresql+psycopg2://", "postgresql://", 1),
                                     connect_timeout=5)) as db:
            db.set_session(readonly=True, isolation_level="REPEATABLE READ")
            with db.cursor() as cursor:
                return collect_usage(cursor, username, month, postgres=True)
    except psycopg2.Error:
        raise ValueError("PostgreSQL 读取失败，请检查连接和只读权限。") from None


def attach_traces(data, directory: Path):
    """Local operators may opt in. Never copy trace content, IDs or error messages."""
    if not directory.is_dir():
        raise ValueError("找不到指定的 engine_trace 目录。")
    for sid in sorted({r["sid"] for r in data["rows"] if r["sid"] is not None}):
        path = directory / f"{int(sid)}.jsonl"
        if not path.is_file() or path.is_symlink():
            continue
        with path.open("r", encoding="utf-8", errors="replace") as stream:
            for line in stream:
                try:
                    event = json.loads(line)
                    if not isinstance(event, dict) or event["session_id"] != sid:
                        raise ValueError
                    stage, outcome, ms = event["node"], event["outcome"], event["duration_ms"]
                    if stage not in STAGES or outcome not in ("ok", "error"):
                        raise ValueError
                    if type(ms) not in (int, float) or not math.isfinite(ms) or ms < 0:
                        raise ValueError
                    data["traces"].append([sid, stage, ms, outcome == "ok"])
                except (ValueError, KeyError, TypeError, OverflowError):
                    data["skipped"] += 1


def render(data=None):
    page = (HERE / "finops.html").read_text(encoding="utf-8")
    script = (HERE / "finops.js").read_text(encoding="utf-8")
    page = page.replace('<script src="finops.js"></script>', f"<script>{script}</script>")
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    # A model name is user controlled. It must not be able to close the script tag.
    return page.replace('id="snapshot">null</script>',
                        'id="snapshot">' + payload.replace("<", r"\u003c") + "</script>")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--demo", action="store_true", help="仅使用模拟数据")
    source.add_argument("--user", help="本地 OfferBuddy 用户名")
    db = parser.add_mutually_exclusive_group()
    db.add_argument("--db", type=Path, help="SQLite 路径，默认 backend/data/face_agent.db")
    db.add_argument("--postgres", action="store_true", help="使用环境变量 DATABASE_URL")
    parser.add_argument("--month", default=datetime.now(ZONE).strftime("%Y-%m"),
                        help="统计截至此月，含前两个月，例如 2026-12")
    parser.add_argument("--trace-dir", type=Path, help="可选的本地管理员 engine_trace 目录")
    parser.add_argument("--out", type=Path, help="指定一个新的 .html 文件，不覆盖已有文件")
    args = parser.parse_args()
    if args.demo and (args.trace_dir or args.db or args.postgres):
        parser.error("演示模式不接受数据库或日志参数。")
    data = None
    try:
        if not args.demo:
            data = (postgres_report(args.user, args.month) if args.postgres else
                    sqlite_report(args.db or BACKEND / "data/face_agent.db", args.user, args.month))
            if args.trace_dir:
                attach_traces(data, args.trace_dir)
            data["traceEnabled"] = bool(args.trace_dir)
            data["generated"] = datetime.now(ZONE).strftime("%Y-%m-%d %H:%M")
        stamp = datetime.now(ZONE).strftime("%Y%m%d-%H%M%S-%f")
        out = args.out or BACKEND / "logs" / "finops" / f"finops-{stamp}.html"
        if out.suffix.lower() != ".html":
            parser.error("--out 必须是 .html 路径。")
        html = render(data)
        out.parent.mkdir(parents=True, exist_ok=True)
        with out.open("x", encoding="utf-8") as report:
            report.write(html)
        print(("演示数据" if args.demo else "本地用量快照") + " · " + str(out.resolve()))
    except (OSError, ValueError, sqlite3.Error, ArithmeticError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
