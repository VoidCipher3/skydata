"""比對前後兩次抓取，把禮包／魔法商店的變動累積成 data/history/。

輸入：
    data/iap.json、data/shop.json   build_shop.py 的產物（要排在它與 Verify 之後）
    data/history/baseline.json      上次比對完的狀態
    raw/manifest.json               圖片網址前綴與最新路徑，沒有也能跑

輸出（data/history/）：
    changes.json    變動紀錄（累積，刪掉就無法重建），history.html 讀這份
    baseline.json   目前狀態，下次比對的左手邊

三條前提：

1. 這裡記的是「API 資料的變動」，不是「上下架」。
   上游會提前把當前版本的商品放進 API，出現在 API 不等於已開賣。

2. generic 商店的 id 會跟著 shopName 換：商品搬到另一間商店，id 就不同。
   2026-11 感恩季那次只看 id 是「移除 46、新增 84」，其中 44 筆其實是搬店。
   所以 id 對不上的，再用內部名稱 name 做一對一配對；
   名稱不唯一就不猜，老實記成移除＋新增。

3. 圖片與換算後的金額不參與比對（底線開頭的欄位）。
   2026-12 換圖片站那次，1000 多筆的 image 同時變了，商品本身一筆都沒動。

用法：
    python scripts/build_diff.py            # 一般執行；沒有 baseline 就建立起點
    python scripts/build_diff.py --force    # 確認真的大量移除時，略過保護
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_shop import _resolve_image_base  # noqa: E402
from shop_common import Manifest, load_json  # noqa: E402

FORMAT = 1

# 單次移除超過這個比例就當成上游回傳不完整，不寫入。
# 實測最大的一次改版，配對後真正移除的不到 1%。
MAX_REMOVED_RATIO = 0.3

IAP_FIELDS = ("nameKey", "descKey", "type", "tier", "bonus",
              "eventName", "platforms", "giftable")
SHOP_FIELDS = ("name", "itemName", "itemType", "itemCount", "shopName", "cost",
               "currency", "maxPerCycle", "resetEvent", "eventName")


def _names(assets: list[dict] | None) -> list[str]:
    # 排序後再存：上游只是換順序不算變動
    return sorted(a["name"] for a in assets or [])


def _image(item: dict, base: str) -> dict | None:
    """圖片存相對路徑，前綴放 meta.imageBase —— 圖片站再搬家時舊紀錄不會破圖。"""
    img = item.get("image")
    if not img:
        return None
    url = img.get("url")
    if url and base and url.startswith(base):
        url = url[len(base):]
    return {"name": img["name"], "url": url}


def iap_record(item: dict, base: str) -> dict:
    rec = {"id": item["id"], **{k: item.get(k) for k in IAP_FIELDS}}
    rec["bonus"] = sorted(rec["bonus"] or [], key=lambda b: b["currency"])
    rec["unlocks"] = _names(item.get("unlocks"))
    rec["_oldId"] = item.get("oldId")
    rec["_prices"] = item.get("prices") or {}
    rec["_image"] = _image(item, base)
    return rec


def shop_record(item: dict, base: str) -> dict:
    rec = {"id": item["id"], **{k: item.get(k) for k in SHOP_FIELDS}}
    rec["unlockRequires"] = _names(item.get("unlockRequires"))
    rec["_image"] = _image(item, base)
    return rec


def content(rec: dict) -> dict:
    """實際參與比對的部分。id 另外處理：只有 id 變、內容沒變不算變動。"""
    return {k: v for k, v in rec.items() if k != "id" and not k.startswith("_")}


def refresh_images(log: dict, mf: Manifest) -> int:
    """舊紀錄的圖片路徑換成目前的位置，回傳更新了幾筆。

    圖片站會調整分類（nonoutfit/ → nonoutfit/menu/currency/），檔名不變、路徑會變。
    查不到的保留原樣，不清掉。
    """
    changed = 0
    for entry in log["changes"]:
        for kind in ("iap", "shop"):
            for rec in (r for op in entry[kind] for r in op if r):
                img = rec.get("_image")
                path = mf.path_of(img["name"]) if img else None
                if path and path != img["url"]:
                    img["url"] = path
                    changed += 1
    return changed


def index(records: list[dict], label: str) -> dict:
    out = {r["id"]: r for r in records}
    if len(out) != len(records):
        sys.exit(f"{label} 有重複 id，無法比對")
    return out


def pair_leftovers(kind: str, removed: dict, added: dict) -> list[tuple]:
    """把 id 對不上、其實是同一件的配起來，回傳 [(舊 id, 新 id)]。"""
    if kind == "iap":
        return [(r["_oldId"], i) for i, r in added.items() if r["_oldId"] in removed]
    old, new = defaultdict(list), defaultdict(list)
    for i, r in removed.items():
        old[r["name"]].append(i)
    for i, r in added.items():
        new[r["name"]].append(i)
    return [(ids[0], new[n][0]) for n, ids in old.items()
            if n and len(ids) == 1 and len(new.get(n, ())) == 1]


def diff(kind: str, before: list[dict], after: list[dict]) -> list[list]:
    """回傳 [[舊, 新], ...]：新增的舊是 None，移除的新是 None。"""
    old, new = index(before, f"{kind} baseline"), index(after, kind)
    removed = {i: r for i, r in old.items() if i not in new}
    added = {i: r for i, r in new.items() if i not in old}

    pairs = [(i, i) for i in old if i in new]
    for o, n in pair_leftovers(kind, removed, added):
        if o in removed and n in added:
            pairs.append((o, n))
            del removed[o], added[n]

    # id 換了但內容一樣也要留紀錄，否則前端把多次變動串起來時會斷鏈
    ops = [[old[o], new[n]] for o, n in pairs
           if o != n or content(old[o]) != content(new[n])]
    ops += [[None, r] for r in added.values()]
    ops += [[r, None] for r in removed.values()]
    return ops


def count(ops: list[list]) -> str:
    add = sum(1 for o, _ in ops if o is None)
    rem = sum(1 for _, n in ops if n is None)
    return f"新增 {add}、移除 {rem}、變更 {len(ops) - add - rem}"


def write_all(files: dict[str, dict]) -> None:
    """全部先寫成 .tmp 再一起換名，避免寫到一半留下壞 JSON。"""
    for path, data in files.items():
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".tmp", "w", encoding="utf-8", newline="\n") as fh:
            json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
            fh.write("\n")
    for path in files:
        os.replace(path + ".tmp", path)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--data", default="data")
    p.add_argument("--manifest", default="raw/manifest.json")
    p.add_argument("--force", action="store_true", help="略過大量移除的保護")
    args = p.parse_args()

    base = _resolve_image_base(None, args.manifest)
    iap = load_json(os.path.join(args.data, "iap.json"))
    shop = load_json(os.path.join(args.data, "shop.json"))
    now = iap["meta"]["fetchedAt"]
    current = {
        "iap": [iap_record(i, base) for i in iap["items"]],
        "shop": [shop_record(i, base) for i in shop["items"]],
    }

    base_path = os.path.join(args.data, "history", "baseline.json")
    log_path = os.path.join(args.data, "history", "changes.json")
    has_base, has_log = os.path.exists(base_path), os.path.exists(log_path)
    if has_base != has_log:
        sys.exit("baseline.json 與 changes.json 只剩一個，請從 git 還原，不要直接重建")

    if not has_base:
        log = {"meta": {"format": FORMAT, "since": now}, "changes": []}
        print(f"建立比對起點：禮包 {len(current['iap'])}、商店 {len(current['shop'])}")
    else:
        log = load_json(log_path)
        last = log["meta"]["fetchedAt"]
        # 本機常有舊的 raw/，拿舊資料來比會記成一批反向的假變動
        if now < last - 60:
            sys.exit(f"這份資料（{now}）比上次比對的（{last}）還舊，不比對")
        baseline = load_json(base_path)
        entry = {"at": now, "after": last}
        for kind, rows in current.items():
            ops = diff(kind, baseline[kind], rows)
            removed = sum(1 for _, n in ops if n is None)
            if removed > len(baseline[kind]) * MAX_REMOVED_RATIO and not args.force:
                sys.exit(f"{kind} 一次移除 {removed}/{len(baseline[kind])} 筆，"
                         "疑似上游回傳不完整，未寫入；確認無誤請加 --force")
            print(f"{kind}: {count(ops)}")
            entry[kind] = ops
        if entry["iap"] or entry["shop"]:
            log["changes"].append(entry)

    moved = refresh_images(log, Manifest.load(args.manifest))
    if moved:
        print(f"更新舊紀錄的圖片路徑：{moved} 筆")
    log["meta"].update(fetchedAt=now, imageBase=base)
    write_all({log_path: log, base_path: current})


if __name__ == "__main__":
    main()
