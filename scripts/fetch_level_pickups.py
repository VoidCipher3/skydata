"""遊戲改版時，把每張地圖的燭光發放設定（get_level_pickups）抓一次。

同一個端點要打 117 次，對伺服器是負擔，所以這支的重點是「少打」：

1. 先看 skydownload 的版本號，和 data/level_pickups/current.json 相同就結束，
   連登入都不會做。
2. 抓到的逐張存在 raw/level_pickups/，中斷後重跑只補缺的。
3. 單線程、每次間隔 1～2 秒；收到 401／403／429，或連續失敗 3 次，就整批停下。

地圖清單與版本號都來自 skydownload（它改版時會從 APK 解出 AllLevelList.lua）。
版本號看 md/index.json 而不是 history.json：後者在解包之前就更新，
照它觸發會拿到上一版的地圖清單。

個人欄位（pickups、global_pickups、collected、last_chunk_seq）在落地前就拿掉，
後面的步驟和 repo 裡都不會出現。

全部地圖都成功才算完成；產生 JSON 與 diff 由 build_level_pickups.py 負責。

用法：
    python scripts/fetch_level_pickups.py --check   # 只比版本，不登入
    python scripts/fetch_level_pickups.py           # 有新版本才抓
    python scripts/fetch_level_pickups.py --force   # 版本相同也抓
    python scripts/fetch_level_pickups.py --probe   # 對照測試：只查 1 個不存在的地圖
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
import time

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fetch_raw import BASE, Client, load_dotenv  # noqa: E402

URL = f"{BASE}/account/get_level_pickups"
SKYDOWNLOAD = "https://raw.githubusercontent.com/kevinvoid3/skydownload/refs/heads/main/"
LEVEL_LIST = "GameScripts/Bin/AllLevelList.lua"
PACKAGE = "com.tgc.sky.android.huawei"   # 國際服

CURRENT = "data/level_pickups/current.json"
RAW_DIR = "raw/level_pickups"

GAP = (1.0, 2.0)
MAX_CONSECUTIVE_FAILURES = 3
MAX_LOGINS = 4
FATAL_STATUS = {401, 403, 429}

# 2025-08 的清單混進 548 張開發用地圖，共 665 張。數量離譜時寧可停下來，
# 也不要對伺服器多打幾百次。
LEVEL_COUNT_RANGE = (60, 200)

# 設定欄位用白名單：上游若新增個人欄位，不會不小心公開出去。
EVENT_FIELDS = ("event_name", "preactive_duration", "active_duration", "emit_interval",
                "chunks_per_emit", "chunk_size_likelihood", "chunk_size_amount",
                "currency_type", "pool_name", "pool_amount")
PERSONAL_FIELDS = {"collected", "last_chunk_seq"}

PROBE_NAME = "__skydata_no_such_level__"


class Stop(Exception):
    """不該再打下去的情況。"""


def fnv1a32(name: str) -> int:
    """地圖名 → level 欄位的數字（FNV-1a 32-bit，區分大小寫）。"""
    h = 0x811C9DC5
    for b in name.encode("utf-8"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return h


def clean(data: dict, level: int) -> dict:
    """檢查回應並只留設定欄位。"""
    if data.get("level") != level or not isinstance(data.get("pickup_emitters"), list):
        raise ValueError("回應裡的 level 不符，或缺少 pickup_emitters")
    emitters = []
    for em in data["pickup_emitters"]:
        events = []
        for ev in em["events"]:
            missing = [k for k in EVENT_FIELDS if k not in ev]
            if missing:
                raise ValueError(f"{em['emitter_name']} 缺少欄位 {missing}")
            unknown = set(ev) - set(EVENT_FIELDS) - PERSONAL_FIELDS
            if unknown:
                print(f"::warning::出現沒看過的欄位 {sorted(unknown)}，未收錄；"
                      "確認不是個人資料後再加進 EVENT_FIELDS")
            out = {k: ev[k] for k in EVENT_FIELDS}
            # 上游是 32-bit 浮點數，0.8 會變成 0.800000011920929
            out["chunk_size_likelihood"] = [round(v, 6) for v in ev["chunk_size_likelihood"]]
            events.append(out)
        emitters.append({"emitter_name": em["emitter_name"], "events": events})
    return {"level": level, "pickup_emitters": emitters}


def download(path: str) -> str:
    for attempt in range(1, 4):
        try:
            r = requests.get(SKYDOWNLOAD + path, timeout=30)
            r.raise_for_status()
            return r.text
        except requests.RequestException as e:
            print(f"下載 {path} 第 {attempt} 次失敗：{e}")
            time.sleep(5 * attempt)
    sys.exit(f"下載失敗：{path}")


def latest_version() -> str:
    entries = [e for e in json.loads(download("md/index.json")) if e.get("package") == PACKAGE]
    if not entries:
        sys.exit(f"skydownload 的 md/index.json 沒有 {PACKAGE}")
    return entries[-1]["version"]


def level_names() -> list[str]:
    names = sorted(set(download(LEVEL_LIST).split()))
    lo, hi = LEVEL_COUNT_RANGE
    if not lo <= len(names) <= hi:
        sys.exit(f"地圖清單有 {len(names)} 張，不在 {lo}～{hi} 之間，先不抓；"
                 "確認清單正常後再調整 LEVEL_COUNT_RANGE")
    bad = [n for n in names if not re.fullmatch(r"\w+", n, re.ASCII)]
    if bad:
        sys.exit(f"地圖清單格式變了：{bad[:3]}")
    if len({fnv1a32(n) for n in names}) != len(names):
        sys.exit("地圖名的雜湊值有碰撞，無法用 level 區分")
    return names


def saved_version() -> str | None:
    if not os.path.exists(CURRENT):
        return None
    with open(CURRENT, encoding="utf-8") as fh:
        return json.load(fh)["meta"]["version"]


def gh_output(**values: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as fh:
            for k, v in values.items():
                fh.write(f"{k}={v}\n")


def save(path: str, data: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False)
    os.replace(path + ".tmp", path)


class LevelClient(Client):
    def __init__(self):
        super().__init__()
        self.level = 0
        self.logins = 0

    def login(self) -> None:
        self.logins += 1
        if self.logins > MAX_LOGINS:
            raise Stop(f"已登入 {MAX_LOGINS} 次仍被踢，可能有別的程式在用同一個帳號")
        super().login()
        # 重登會重建 headers，地圖標頭要補回去
        self.headers["x-sky-level-id"] = str(self.level)

    def pickups(self, level: int) -> dict:
        self.level = level
        self.headers["x-sky-level-id"] = str(level)
        return clean(self.fetch(URL, {"level": level}), level)


def wait_for_quiet() -> None:
    """避開整點與半點：skyevent 和每日任務在那時登入，同帳號會互踢（HTTP 418）。"""
    minute = time.time() / 60 % 30
    if not 4 <= minute <= 24:
        wait = (4 - minute) % 30
        print(f"避開整點／半點，等 {wait:.0f} 分鐘")
        time.sleep(wait * 60)


def fetch_all(client: LevelClient, names: list[str], out: str) -> list[str]:
    """抓缺的地圖，回傳失敗的清單。該停就丟 Stop。"""
    failed, streak = [], 0
    for i, name in enumerate(names, 1):
        try:
            data = client.pickups(fnv1a32(name))
        except (requests.RequestException, ValueError, KeyError, RuntimeError) as e:
            status = getattr(getattr(e, "response", None), "status_code", None)
            # 只印錯誤類型與狀態碼，不印回應內容，公開 repo 的 log 誰都看得到
            print(f"  [{i}/{len(names)}] {name} 失敗：{type(e).__name__} {status or ''}")
            if status in FATAL_STATUS:
                raise Stop(f"伺服器回 {status}，停止") from None
            failed.append(name)
            streak += 1
            if streak >= MAX_CONSECUTIVE_FAILURES:
                raise Stop(f"連續失敗 {streak} 次，停止") from None
        else:
            streak = 0
            save(os.path.join(out, f"{name}.json"), data)
        time.sleep(random.uniform(*GAP))
    return failed


def probe() -> None:
    """不存在的地圖若也有那兩個發放點，代表是伺服器預設附加的，不是地圖設定。"""
    client = LevelClient()
    client.login()
    try:
        data = client.pickups(fnv1a32(PROBE_NAME))
    except requests.HTTPError as e:
        print(f"結果：伺服器拒絕不存在的地圖（HTTP {e.response.status_code}），回應有依地圖區分")
        return
    names = [em["emitter_name"] for em in data["pickup_emitters"]]
    print(f"結果：不存在的地圖回傳 {len(names)} 個發放點：{names}")
    print("有發放點 → 這些是伺服器預設附加的；空的 → 每張地圖是各自設定的")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--check", action="store_true", help="只比版本，不登入")
    p.add_argument("--force", action="store_true", help="版本相同也抓")
    p.add_argument("--probe", action="store_true", help="對照測試，只送 1 次查詢")
    p.add_argument("--no-wait", action="store_true", help="不避開整點／半點")
    p.add_argument("--env", default=".env")
    args = p.parse_args()

    if args.probe:
        load_dotenv(args.env)
        probe()
        return

    version, saved = latest_version(), saved_version()
    need = args.force or version != saved
    print(f"skydownload：{version}；目前資料：{saved}；{'需要抓' if need else '版本相同，不抓'}")
    gh_output(need="true" if need else "false", version=version)
    if args.check or not need:
        return

    names = level_names()
    out = os.path.join(RAW_DIR, re.sub(r"[^\w.]+", "_", version).strip("_"))
    todo = [n for n in names if not os.path.exists(os.path.join(out, f"{n}.json"))]
    print(f"地圖 {len(names)} 張，還缺 {len(todo)} 張")

    if todo:
        load_dotenv(args.env)
        client_version = os.environ.get("B", "").split(":", 1)[0]
        build = re.search(r"\((\d+)\)", version)
        if build and not client_version.endswith("." + build.group(1)):
            print(f"::warning::secret B 的版本是 {client_version}，遊戲已是 {version}；"
                  "伺服器可能依客戶端版本回傳舊設定，建議先更新 B")
        if not args.no_wait:
            wait_for_quiet()
        try:
            client = LevelClient()
            client.login()
            failed = fetch_all(client, todo, out)
            if failed:
                print(f"補抓 {len(failed)} 張")
                failed = fetch_all(client, failed, out)
        except Stop as e:
            sys.exit(f"{e}。已抓到的會保留，下次只補缺的")
        if failed:
            sys.exit(f"仍有 {len(failed)} 張失敗：{failed}。下次只補缺的")

    # 最後才寫：有這個檔案才代表整批完整
    save(os.path.join(out, "_complete.json"),
         {"version": version, "capturedAt": int(time.time()), "levels": names})
    gh_output(raw=out)
    print(f"完成：{out}")


if __name__ == "__main__":
    main()
