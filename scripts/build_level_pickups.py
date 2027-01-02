"""把各地圖的燭光發放設定整理成頁面資料，並和上一版比對。

輸入（二選一）：
    --raw DIR     fetch_level_pickups.py 的輸出（要有 _complete.json）
    --logs DIR    手動抓的 <地圖名>_<YYYY-MM-DD>.log，搭配 --version、--at，用來建立起點

輸出（data/level_pickups/）：
    current.json   目前設定，也是下次比對的左手邊
    changes.json   各版本的變動（累積，刪掉就無法重建）

三條前提：

1. 每張地圖都有的發放點（2027-01 有 2 個，內容完全相同）只存一份在 common，
   沒有的地圖列在 except。是否共通由程式算，不寫死名稱。

2. 額度依 pool_name 去重。同名 pool 的額度或貨幣不一致就報錯停下，
   代表「同名共用額度」的假設不成立，頁面的說法要改。

3. 同一個改動發生在多張地圖時合併成一筆。共通發放點改一個數字，
   紀錄是 1 筆，不是 117 筆。

用法：
    python scripts/build_level_pickups.py --raw raw/level_pickups/0.35.7_440000
    python scripts/build_level_pickups.py --raw ... --force   # 確認真的大量移除時
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_diff import write_all  # noqa: E402
from fetch_level_pickups import clean, fnv1a32  # noqa: E402
from shop_common import load_json  # noqa: E402

FORMAT = 1
OUT = "data/level_pickups"

# 出現在這個比例以上的地圖、而且內容相同，才算共通
COMMON_RATIO = 0.9
# 單次移除超過這個比例就不寫入
MAX_REMOVED_RATIO = 0.3


def canon(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


def read_raw(folder: str) -> tuple[dict, dict]:
    done = os.path.join(folder, "_complete.json")
    if not os.path.exists(done):
        sys.exit(f"{folder} 還沒抓完（沒有 _complete.json），不產生資料")
    info = load_json(done)
    maps = {n: load_json(os.path.join(folder, f"{n}.json"))["pickup_emitters"]
            for n in info["levels"]}
    return maps, {"version": info["version"], "capturedAt": info["capturedAt"]}


def read_logs(folder: str, version: str, at: int) -> tuple[dict, dict]:
    maps = {}
    for path in sorted(glob.glob(os.path.join(folder, "*.log"))):
        name = os.path.basename(path).rsplit("_", 1)[0]
        maps[name] = clean(load_json(path), fnv1a32(name))["pickup_emitters"]
    if not maps:
        sys.exit(f"{folder} 沒有 .log")
    return maps, {"version": version, "capturedAt": at}


def check(maps: dict) -> None:
    pools = {}
    for name, emitters in maps.items():
        seen = set()
        for em in emitters:
            for ev in em["events"]:
                key = (em["emitter_name"], ev["event_name"])
                if key in seen:
                    sys.exit(f"{name} 有重複的發放點與活動：{key}")
                seen.add(key)
                now = (ev["pool_amount"], ev["currency_type"])
                if pools.setdefault(ev["pool_name"], now) != now:
                    sys.exit(f"額度池 {ev['pool_name']} 在不同地方的額度或貨幣不一致："
                             f"{pools[ev['pool_name']]} 與 {now}（{name}），未寫入")


def pack(maps: dict) -> tuple[list, dict]:
    """拆成共通發放點與各地圖自己的發放點。"""
    variants = defaultdict(list)
    for name, emitters in maps.items():
        for em in emitters:
            variants[canon(em)].append(name)
    common = []
    for text, names in sorted(variants.items()):
        if len(names) >= len(maps) * COMMON_RATIO:
            common.append({**json.loads(text), "except": sorted(set(maps) - set(names))})
    shared = {canon({k: c[k] for k in ("emitter_name", "events")}) for c in common}
    own = {name: sorted((em for em in emitters if canon(em) not in shared),
                        key=lambda em: em["emitter_name"])
           for name, emitters in sorted(maps.items())}
    return common, own


def unpack(current: dict) -> dict:
    """current.json 還原成 {地圖: [發放點]}。"""
    return {name: own + [{"emitter_name": c["emitter_name"], "events": c["events"]}
                         for c in current["common"] if name not in c["except"]]
            for name, own in current["maps"].items()}


def flatten(maps: dict, skip: set, common: list) -> dict:
    """{(地圖, 發放點, 活動): 設定}。skip 裡的地圖（新增或移除的）不重複列共通發放點。"""
    shared = {canon({k: c[k] for k in ("emitter_name", "events")}) for c in common}
    out = {}
    for name, emitters in maps.items():
        for em in emitters:
            if name in skip and canon(em) in shared:
                continue
            for ev in em["events"]:
                out[name, em["emitter_name"], ev["event_name"]] = {
                    k: v for k, v in ev.items() if k != "event_name"}
    return out


def diff(old: dict, old_common: list, new: dict, new_common: list) -> dict:
    added, removed = set(new) - set(old), set(old) - set(new)
    a = flatten(old, removed, old_common)
    b = flatten(new, added, new_common)
    groups = defaultdict(list)
    for key in a.keys() | b.keys():
        before, after = a.get(key), b.get(key)
        if before != after:
            name, emitter, event = key
            groups[emitter, event, canon(before), canon(after)].append(name)
    ops = [{"emitter": em, "event": ev, "before": json.loads(x), "after": json.loads(y),
            "maps": sorted(names)}
           for (em, ev, x, y), names in sorted(groups.items())]
    return {"mapsAdded": sorted(added), "mapsRemoved": sorted(removed), "ops": ops}


def main() -> None:
    p = argparse.ArgumentParser()
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--raw")
    src.add_argument("--logs")
    p.add_argument("--version", help="搭配 --logs")
    p.add_argument("--at", type=int, help="搭配 --logs，抓取時間（epoch 秒）")
    p.add_argument("--out", default=OUT)
    p.add_argument("--force", action="store_true", help="略過大量移除的保護")
    args = p.parse_args()

    if args.logs and not (args.version and args.at):
        p.error("--logs 要同時給 --version 與 --at")
    maps, meta = read_raw(args.raw) if args.raw else read_logs(args.logs, args.version, args.at)
    check(maps)
    common, own = pack(maps)

    cur_path = os.path.join(args.out, "current.json")
    log_path = os.path.join(args.out, "changes.json")
    has_cur, has_log = os.path.exists(cur_path), os.path.exists(log_path)
    if has_cur != has_log:
        sys.exit("current.json 與 changes.json 只剩一個，請從 git 還原，不要直接重建")

    if has_cur:
        last, log = load_json(cur_path), load_json(log_path)
        if meta["capturedAt"] < last["meta"]["capturedAt"]:
            sys.exit("這份資料比目前的還舊，不比對")
        before = unpack(last)
        change = diff(before, last["common"], maps, common)
        gone = sum(len(o["maps"]) for o in change["ops"] if o["after"] is None)
        total = sum(len(em["events"]) for ems in before.values() for em in ems)
        if not args.force and (gone > total * MAX_REMOVED_RATIO
                               or len(change["mapsRemoved"]) > len(before) * MAX_REMOVED_RATIO):
            sys.exit(f"一次移除 {gone}/{total} 筆設定、{len(change['mapsRemoved'])} 張地圖，"
                     "疑似回傳不完整，未寫入；確認無誤請加 --force")
        # 沒有變動也留一筆，頁面才看得出這一版查過了
        log["changes"].append({"version": meta["version"], "from": last["meta"]["version"],
                               "at": meta["capturedAt"], "after": last["meta"]["capturedAt"],
                               **change})
        print(f"{last['meta']['version']} → {meta['version']}：地圖 +{len(change['mapsAdded'])} "
              f"-{len(change['mapsRemoved'])}，設定變動 {len(change['ops'])} 筆")
    else:
        log = {"meta": {"format": FORMAT, "since": meta["capturedAt"],
                        "version": meta["version"]}, "changes": []}
        print("建立比對起點")

    current = {"meta": {"format": FORMAT, "server": "global", **meta}, "common": common, "maps": own}
    def fingerprint(m: dict) -> dict:
        return {name: sorted(canon(em) for em in emitters) for name, emitters in m.items()}

    if fingerprint(unpack(current)) != fingerprint(maps):
        sys.exit("整理後的資料和原始資料對不起來，未寫入")
    write_all({cur_path: current, log_path: log})
    pools = {ev["pool_name"] for ems in maps.values() for em in ems for ev in em["events"]}
    print(f"地圖 {len(maps)}、共通發放點 {len(common)}、額度池 {len(pools)}")


if __name__ == "__main__":
    main()
