"""從 skydownload 下載最新的遊戲語言包，給 build_i18n.py 用。

skydownload 在遊戲改版時會從 APK 抽出語言包，這裡直接拿它的成品。
下載後先檢查內容再落地：三個語系全部通過才寫檔，任何一個有問題就整批放棄，
讓 workflow 沿用 repo 裡既有的 i18n/，不會拿半套或壞掉的語言包去蓋。

輸出：raw/strings/{tw,cn,en}.strings（raw/ 不進版控）

用法：
    python scripts/fetch_strings.py
"""

from __future__ import annotations

import argparse
import os
import sys
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_i18n import QUEST_PREFIX, parse_strings  # noqa: E402

BASE = "https://raw.githubusercontent.com/kevinvoid3/skydownload/refs/heads/main/strings_raw/"
SOURCES = {"tw": "zh-TW.strings", "cn": "zh-CN.strings", "en": "default.strings"}

ATTEMPTS = 3
TIMEOUT = 60

# 2026-12 實測每個語系約 1 萬條，其中任務 519 條以上。
# 門檻抓一半左右：正常改版不會誤擋，檔案被截斷或換了格式則擋得下來。
MIN_STRINGS = 5000
MIN_QUESTS = 300


def download(url: str) -> bytes:
    for attempt in range(1, ATTEMPTS + 1):
        try:
            with urllib.request.urlopen(url, timeout=TIMEOUT) as resp:
                return resp.read()
        except OSError as exc:   # URLError、HTTPError、逾時都是它的子類
            print(f"    第 {attempt} 次失敗：{exc}")
            if attempt == ATTEMPTS:
                sys.exit(f"下載失敗：{url}")
            time.sleep(5 * attempt)
    raise AssertionError("unreachable")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--base", default=BASE)
    p.add_argument("--out", default="raw/strings")
    args = p.parse_args()

    os.makedirs(args.out, exist_ok=True)
    ready = []
    for lang, name in SOURCES.items():
        print(f"[{lang}] {name}")
        dest = os.path.join(args.out, f"{lang}.strings")
        with open(dest + ".tmp", "wb") as fh:
            fh.write(download(args.base + name))
        table = parse_strings(dest + ".tmp")
        quests = sum(1 for k in table if k.startswith(QUEST_PREFIX))
        print(f"    {len(table)} 條字串，任務 {quests} 條")
        if len(table) < MIN_STRINGS or quests < MIN_QUESTS:
            sys.exit(f"{name} 內容不完整，放棄這次更新")
        ready.append(dest)
    for dest in ready:
        os.replace(dest + ".tmp", dest)


if __name__ == "__main__":
    main()
