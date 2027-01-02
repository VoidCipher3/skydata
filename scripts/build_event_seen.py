"""從 skyevent 的每月封存，整理出發放活動「最近一次出現在排程」的日期。

上游的活動排程不含已結束的活動，所以頁面只知道「現在沒有」，不知道上次是何時。
skyevent 從 2026-07-05 起每天留一份名稱清單，這裡只讀它，不會連遊戲伺服器。

兩個限制，頁面文字要配合：
    - 封存的欄位雖然叫 active_events，實際是排程裡的所有名稱（含還沒開始的），
      所以只能說「出現在排程」，不能說「進行過」。
    - 每天只留最後一次抓取，短時間的活動可能漏記。沒有紀錄不等於沒發生。

輸出：data/event_seen.json（累積；月份檔還在就能重建）

用法：
    python scripts/build_event_seen.py
"""

from __future__ import annotations

import datetime as dt
import os
import sys

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_diff import write_all  # noqa: E402
from shop_common import load_json  # noqa: E402

ARCHIVE = "https://raw.githubusercontent.com/VoidCipher3/skyevent/refs/heads/main/archive/"
FIRST_MONTH = "2026-07"
CURRENT = "data/level_pickups/current.json"
OUT = "data/event_seen.json"


def months(start: str, end: str) -> list[str]:
    y, m = map(int, start.split("-"))
    out = []
    while f"{y}-{m:02d}" <= end:
        out.append(f"{y}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def main() -> None:
    current = load_json(CURRENT)
    emitters = current["common"] + [em for ems in current["maps"].values() for em in ems]
    wanted = {ev["event_name"] for em in emitters for ev in em["events"]}

    old = load_json(OUT) if os.path.exists(OUT) else {"meta": {}, "events": {}}
    seen = {k: v for k, v in old["events"].items() if k in wanted}
    # 已經處理過的月份不重抓；但有新的活動名時，要從頭找一次
    start = old["meta"].get("until", "")[:7] or FIRST_MONTH
    if wanted - set(old["meta"].get("checked", [])):
        start = FIRST_MONTH

    today = dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))   # skyevent 的日期是 UTC+8
    first, until = old["meta"].get("since"), old["meta"].get("until", "")
    for month in months(start, today.strftime("%Y-%m")):
        r = requests.get(f"{ARCHIVE}{month}.json", timeout=60)
        if r.status_code == 404:
            print(f"{month}：沒有封存")
            continue
        r.raise_for_status()
        for day, entry in sorted(r.json().items()):
            first = min(first or day, day)
            until = max(until, day)
            for name in wanted.intersection(entry["active_events"]):
                seen[name] = max(seen.get(name, ""), day)
    if not until:
        sys.exit("沒有讀到任何封存，不寫入")

    write_all({OUT: {"meta": {"since": first, "until": until, "checked": sorted(wanted)},
                     "events": dict(sorted(seen.items()))}})
    print(f"{first}～{until}：{len(wanted)} 個發放活動，{len(seen)} 個有紀錄")


if __name__ == "__main__":
    main()
