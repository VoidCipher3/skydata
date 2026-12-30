"""從遊戲語言包 Localizable.strings 產生 i18n/ 底下的翻譯檔。

產出兩個檔：
    i18n/quests.<lang>.json   daily_quest_*（每日任務文字，約 510 條）
    i18n/items.<lang>.json    商店與禮包

quests 原本存在 GH secret（QUEST_TW / QUEST_EN_1 / QUEST_EN_2 / QUEST_CN），
搬進 repo 的理由：保密效果本來就是零（data.json 每天公開翻譯後的任務文字、
archive/ 還在累積），而 secret 的長度上限逼出了 QUEST_EN_1 / _2 這種分段，
名字和內容還錯開一格。搬進來之後有版本控制、有 diff，遊戲改版時看得出差異。

items 涵蓋兩區：
    commerce —— iaplist 的 commerce_item_name_* / commerce_item_desc_*
                語言包裡有現成的，直接撈（約 399 條）
    items    —— generic 的 item_name（資產名）
                魔法與祝福類在語言包裡有正式名稱，key 要加前綴才查得到
                （dnd → consumable_name_dnd）；裝扮與道具類沒有，
                先留空，由你手動補。

前端遇到空值或缺 key 會自動退回顯示原始名稱，不會留白，
所以骨架不完整也不會讓站壞掉 —— 只是那些商品顯示成資產名。

三區都**只增不刪**：語言包或 API 裡消失的 key 會留著舊值。
商品下架後名稱仍有用（history.html 要顯示已移除的商品），
手動翻譯更不能因為商品暫時從 API 消失就不見。

CI 每次抓完資料會自動跑（語言包由 fetch_strings.py 下載），平常不用手動執行。

用法：
    python scripts/fetch_strings.py
    python scripts/build_i18n.py --strings tw=raw/strings/tw.strings cn=raw/strings/cn.strings en=raw/strings/en.strings
"""

from __future__ import annotations

import argparse
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shop_common import dump_json, load_json  # noqa: E402

QUEST_PREFIX = "daily_quest_"
ITEM_PREFIXES = ("consumable_name_", "lootbox_name_", "")

# "key" = "value";   —— value 裡可能有跳脫的引號
LINE_RE = re.compile(r'^\s*"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;\s*$')

# 遊戲字串裡的標記語言：
#   <2>返還道具.</2>              數字標籤是字型／顏色樣式
#   <8>感恩白絨斗篷<cape/></8>    自閉合標籤是內嵌圖示
# 直接輸出到 HTML 有兩個問題：<2> 不是合法標籤名，各家瀏覽器行為不一；
# <cape/> 會整個消失，讀者看到的句子會少一個詞。
# 所以在這裡就處理掉，前端一律用 textContent 顯示。
PAIRED_TAG = re.compile(r"</?\d+>")          # <2> 與 </2>
SELF_TAG = re.compile(r"<([A-Za-z][\w]*)\s*/>")  # <cape/>
OTHER_TAG = re.compile(r"</?[A-Za-z][\w]*>")     # 其他成對標籤


def clean(value: str) -> str:
    """剝掉樣式標記，保留可讀文字。"""
    value = value.replace("\\n", "\n").replace('\\"', '"').replace("\\\\", "\\")
    value = PAIRED_TAG.sub("", value)
    # 圖示標籤換成空白而不是直接刪，否則前後兩個詞會黏在一起
    value = SELF_TAG.sub(" ", value)
    value = OTHER_TAG.sub("", value)
    # 收斂多餘空白，但保留換行
    value = re.sub(r"[ \t]+", " ", value)
    return value.strip()


def parse_strings(path: str) -> dict[str, str]:
    out: dict[str, str] = {}
    bad = 0
    with open(path, "r", encoding="utf-8-sig") as fh:
        for line in fh:
            line = line.rstrip("\r\n")
            if not line.strip() or line.lstrip().startswith("/*"):
                continue
            m = LINE_RE.match(line)
            if not m:
                bad += 1
                continue
            out[m.group(1)] = m.group(2)
    if bad:
        print(f"    （{bad} 行不符合 \"key\" = \"value\"; 格式，已略過）")
    return out


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--strings", nargs="+", required=True,
                   metavar="LANG=PATH",
                   help="語系與語言包路徑，例如 tw=lang/tw.strings en=lang/en.strings")
    p.add_argument("--raw", default="raw")
    p.add_argument("--out", default="i18n")
    args = p.parse_args()

    iap = load_json(os.path.join(args.raw, "iaplist.json"))["iap_list"]
    shop = load_json(os.path.join(args.raw, "generic.json"))["generic_shop_defs"]

    want_commerce = sorted({k for d in iap for k in (d.get("name"), d.get("desc")) if k})
    want_items = sorted({r["item_name"] for r in shop if r.get("item_name")})
    print(f"需要 commerce key {len(want_commerce)} 條、generic item {len(want_items)} 條")

    # 全部語系都處理完才寫檔，中途出錯時 i18n/ 維持原樣
    outputs: dict[str, dict] = {}

    for spec in args.strings:
        if "=" not in spec:
            sys.exit(f"--strings 的格式要是 LANG=PATH，收到：{spec}")
        lang, path = spec.split("=", 1)
        if not os.path.exists(path):
            sys.exit(f"找不到語言包：{path}")

        print(f"\n[{lang}] {path}")
        table = parse_strings(path)
        print(f"    解析到 {len(table)} 條字串")

        # --- quests：整批撈 daily_quest_*，key 去掉前綴與 _desc 後綴 ---
        # 去後綴是為了對上 quest_schedule 回傳的 quest_id。
        quests = {}
        for key, raw_val in table.items():
            if not key.startswith(QUEST_PREFIX):
                continue
            qid = key[len(QUEST_PREFIX):]
            if qid.endswith("_desc"):
                qid = qid[:-5]
            # 同一個 id 可能同時有帶 _desc 與不帶的兩筆；_desc 那份才是完整句子，
            # 所以後到的不覆蓋先到的，除非先到的是空的。
            if not quests.get(qid):
                quests[qid] = clean(raw_val)
        quest_path = os.path.join(args.out, f"quests.{lang}.json")
        old_quests = load_json(quest_path) if os.path.exists(quest_path) else {}
        outputs[quest_path] = {**old_quests, **{k: v for k, v in quests.items() if v}}
        print(f"    quests   {len(quests)} 條 → {quest_path}")

        out_path = os.path.join(args.out, f"items.{lang}.json")
        # 保留既有的人工翻譯：只補新的，不覆蓋已經填過的值
        existing = load_json(out_path) if os.path.exists(out_path) else {}
        old_items = existing.get("items", {})

        commerce = dict(existing.get("commerce", {}))
        for key in want_commerce:
            raw_val = table.get(key)
            if raw_val is not None:
                commerce[key] = clean(raw_val)

        items = dict(old_items)
        for key in want_items:
            raw_val = next((table[p + key] for p in ITEM_PREFIXES if table.get(p + key)), None)
            items[key] = old_items.get(key) or (clean(raw_val) if raw_val else "")

        outputs[out_path] = {
            "_comment": "commerce 區來自遊戲語言包，重跑本腳本會更新；"
                        "items 區是手動翻譯，重跑只會補新 key、不會蓋掉已填的值。"
                        "值為空字串時前端會退回顯示原始名稱。",
            "commerce": dict(sorted(commerce.items())),
            "items": dict(sorted(items.items())),
        }

        found = sum(1 for k in want_commerce if k in commerce)
        c_pct = found / len(want_commerce) * 100 if want_commerce else 0
        filled = sum(1 for k in want_items if items.get(k))
        i_pct = filled / len(want_items) * 100 if want_items else 0
        print(f"    commerce {found}/{len(want_commerce)} ({c_pct:.1f}%)")
        print(f"    items    {filled}/{len(want_items)} ({i_pct:.1f}%)")
        print(f"    → {out_path}")

        missing = [k for k in want_commerce if k not in commerce]
        if missing:
            print(f"    語言包缺這 {len(missing)} 條 commerce key，例如：{missing[:3]}")

    # 官方語言包漏翻的 commerce（例如蠟燭包）先用英文頂著，總比顯示 key 好。
    # 之後官方補上翻譯，上面會直接蓋掉。
    english = outputs.get(os.path.join(args.out, "items.en.json"), {}).get("commerce", {})
    for path, data in outputs.items():
        if "commerce" in data:
            data["commerce"] = dict(sorted({**english, **data["commerce"]}.items()))

    for path, data in outputs.items():
        dump_json(path + ".tmp", data)
    for path in outputs:
        os.replace(path + ".tmp", path)


if __name__ == "__main__":
    main()
