"""從 archive/ 統計每種任務出現過的日期，產生 data/quest_stats.json 給 quest.html 查詢。

由 build_quest.py 在寫完 archive 之後呼叫，也可以單獨執行：
    python scripts/build_quest_stats.py

三條前提：

1. 認 key 不認文字。官方會改譯文（「整理歸屬季的先祖團聚長桌」後來變成
   「整理樹林高處的先祖團聚長桌」），用文字比對會把同一個任務拆成兩個。
   archive 從 2026-12-31 起直接存 quest_id；更早的只有文字，當時反推出的 key
   固定在 config/quest_ids_backfill.json，之後語言包再改也不受影響。
   一句話對到多個 key、分不出是哪個時，寫成 "a|b|c"。

2. 三語文字都相同的 key 視為同一種任務（平日的鞠躬與音樂節的鞠躬），
   玩家看到的是同一句話，分開列沒有意義。

3. 有些日子沒抓到資料。跨過缺口的間隔不可信（中間可能出現過），不列入統計。
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from datetime import date, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shop_common import load_json  # noqa: E402

LANGS = ("tw", "cn", "en")

# 只在活動期間出現的任務。和常駐任務比頻率沒有意義，前端分開列。
# 上游沒有「是不是活動」的欄位，這是人工依 key 前綴判斷的；新活動要自己加進來，
# 漏加的會先算成常駐，由 suspects() 在 CI 提醒。
EVENT_RE = re.compile(
    r"^(ap\d+|bloom|bluebird(chase|feather)|campfire|catch_pumpkin|color|do_competition"
    r"|domusic|dostyle|dotreasure|feast|find_cafe|mischief|runway|sunlight)_")


# 出現得少又集中，但已確認是常駐的，不用再提醒
KNOWN_REGULAR = ("spirit_",)

# 出現至少這麼多次、卻全擠在這麼多天之內的常駐任務，可能是漏加的活動
SUSPECT_TIMES = 3
SUSPECT_SPAN = 45


def suspects(stats: dict) -> list[str]:
    """疑似漏加的活動任務。只提醒、不自動改分類：剛新增的常駐任務也會長這樣。"""
    out = []
    for q in stats["quests"]:
        if q["event"] or len(q["days"]) < SUSPECT_TIMES or q["ids"][0].startswith(KNOWN_REGULAR):
            continue
        first, last = (stats["dates"][q["days"][i]] for i in (0, -1))
        if (date.fromisoformat(last) - date.fromisoformat(first)).days <= SUSPECT_SPAN:
            out.append(f"{q['name']['tw']}（{q['ids'][0]}）{len(q['days'])} 次，{first} ～ {last}")
    return out


def load_days(archive: str, backfill: dict) -> dict[str, list[str]]:
    days = {}
    for path in sorted(glob.glob(os.path.join(archive, "*.json"))):
        for day, rec in load_json(path).items():
            ids = rec.get("ids") or backfill.get(day)
            if ids:
                days[day] = ids
            elif rec.get("tw"):
                print(f"警告：{day} 沒有 quest_id，也不在回補檔裡，不列入統計")
    return dict(sorted(days.items()))


def missing_ranges(recorded: list[date]) -> list[list[str]]:
    return [[str(a + timedelta(1)), str(b - timedelta(1))]
            for a, b in zip(recorded, recorded[1:]) if (b - a).days > 1]


def build(archive: str, i18n: str, backfill: dict) -> dict:
    days = load_days(archive, backfill)
    if not days:
        sys.exit("archive 裡沒有可用的任務紀錄")
    texts = {l: load_json(os.path.join(i18n, f"quests.{l}.json")) for l in LANGS}

    def names(qid: str) -> tuple[str, ...]:
        return tuple(texts[l].get(qid) or texts["en"].get(qid) or qid for l in LANGS)

    members: dict[tuple, list[str]] = {}
    for qid in sorted(set().union(*texts.values())):
        members.setdefault(names(qid), []).append(qid)

    dates = list(days)
    parsed = [date.fromisoformat(d) for d in dates]
    # run[i]：第 i 天屬於第幾段連續紀錄。同一段內的兩天之間沒有缺口。
    run, n = [], 0
    for i, d in enumerate(parsed):
        if i and (d - parsed[i - 1]).days > 1:
            n += 1
        run.append(n)

    seen: dict[tuple, list[int]] = {}
    for i, day in enumerate(dates):
        for name in {names(q.split("|")[0]) for q in days[day]}:
            seen.setdefault(name, []).append(i)

    quests = []
    for name, idx in seen.items():
        ids = members.get(name, [name[0]])
        quests.append({
            "ids": ids,
            "name": dict(zip(LANGS, name)),
            "event": all(EVENT_RE.match(q) for q in ids),
            "days": idx,
            "gaps": [(parsed[b] - parsed[a]).days
                     for a, b in zip(idx, idx[1:]) if run[a] == run[b]],
        })
    quests.sort(key=lambda q: (-len(q["days"]), q["ids"][0]))
    return {
        "meta": {"first": dates[0], "last": dates[-1], "recorded": len(dates),
                 "missing": missing_ranges(parsed)},
        "dates": dates,
        "quests": quests,
    }


def write(archive: str = "archive", i18n: str = "i18n", out: str = "data/quest_stats.json",
          backfill: str = "config/quest_ids_backfill.json") -> None:
    known = load_json(backfill) if os.path.exists(backfill) else {}
    stats = build(archive, i18n, known)
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    with open(out + ".tmp", "w", encoding="utf-8", newline="\n") as fh:
        json.dump(stats, fh, ensure_ascii=False, indent=4)
        fh.write("\n")
    os.replace(out + ".tmp", out)
    print(f"{out}：{stats['meta']['recorded']} 天、{len(stats['quests'])} 種任務")
    for line in suspects(stats):
        print(f"::warning::可能是活動任務，確認後把前綴加進 EVENT_RE：{line}")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--archive", default="archive")
    p.add_argument("--i18n", default="i18n")
    p.add_argument("--out", default="data/quest_stats.json")
    p.add_argument("--backfill", default="config/quest_ids_backfill.json")
    a = p.parse_args()
    write(a.archive, a.i18n, a.out, a.backfill)


if __name__ == "__main__":
    main()
