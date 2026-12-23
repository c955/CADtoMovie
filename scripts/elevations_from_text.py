"""从 DWG 文字标注直接挖掘层高/标高/楼层名，生成 stories.json 草稿。

用法：
  uv run python scripts/elevations_from_text.py <drawing.dwg> [--top-n 30]

原理：
- 施工图里层高信息几乎总以文字标注存在（"5.200米标高"、"夹层(5.200米标高)"、
  "层高3.6m"、"H=4.500"），直接正则挖掘比按文字 Y 坐标间距推算稳健得多；
- 输出按图分组的标高值清单 + 楼层名清单 + 自动推断的层表草稿，
  作为检查点 2 的证据材料，最终 stories.json 仍由人工确认。

 Exit code: 标高模式 / 楼层模式 / 层高模式三组结果分别打印。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from cad2movie.extract import extract_cad  # noqa: E402

RE_ELEV = re.compile(r"(?<!\d)(\d{1,3}(?:\.\d+)?)\s*米?\s*标高")
RE_ELEV2 = re.compile(r"[hH]\s*[=＝]\s*(\d{1,3}(?:\.\d+)?)")
RE_FLOOR_NAME = re.compile(
    r"(半?地下\s*[一二三四五六七八九]?|夹层|设备层|屋顶|屋面|"
    r"[一二三四五六七八九十]{1,3})\s*层?"
    r"|(\d{1,2})\s*[fF]\b")
RE_STORY_H = re.compile(r"层\s*高\s*(\d{1,3}(?:\.\d+)?)")


def mine(drawing: str):
    cad = extract_cad(drawing)
    texts = []
    for lname, L in cad["layers"].items():
        for t in L.get("texts", []):
            texts.append({"layer": lname, **t})

    elevs = Counter()
    elev_pos = {}
    floors = []
    story_h = Counter()
    for t in texts:
        s = t["text"].strip()
        for m in RE_ELEV.finditer(s):
            v = round(float(m.group(1)), 3)
            if v <= 200:  # 过滤门牌号之类的误匹配
                elevs[v] += 1
                elev_pos.setdefault(v, []).append(t["pos"])
        for m in RE_ELEV2.finditer(s):
            v = round(float(m.group(1)), 3)
            if v <= 200:
                elevs[v] += 1
                elev_pos.setdefault(v, []).append(t["pos"])
        m = RE_FLOOR_NAME.search(s)
        if m and len(s) <= 20:
            floors.append({"text": s, "pos": [round(p, 1) for p in t["pos"]],
                           "layer": t["layer"]})
        for m in RE_STORY_H.finditer(s):
            story_h[round(float(m.group(1)), 3)] += 1

    return {"units": cad["units"], "n_texts": len(texts),
            "elevations": [{"value": v, "count": c,
                            "sample_pos": elev_pos[v][0]}
                           for v, c in elevs.most_common()],
            "floor_names": floors[:80],
            "story_heights": [{"value": v, "count": c}
                              for v, c in story_h.most_common()]}


def propose_stories(elevs: list[dict]) -> list[dict]:
    """按标高值聚合成层表草稿（等差检测 + 0 起底）。"""
    vals = sorted({e["value"] for e in elevs})
    if not vals:
        return []
    base = 0.0
    # >60m 的基本是绝对标高（黄海高程）一类，不进层表推断
    positives = [v for v in vals if base < v <= 60]
    if len(positives) >= 2:
        diffs = Counter(round(positives[i + 1] - positives[i], 1)
                        for i in range(len(positives) - 1)
                        if 2.0 < positives[i + 1] - positives[i] < 10.0)
        step = diffs.most_common(1)[0][0] if diffs else None
    else:
        step = None
    return ([{"z": 0.0, "note": "地坪"}] + [
        {"z": v, "note": f"标高标注 {v}"} for v in positives])[:14], step


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("drawing")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    r = mine(args.drawing)
    print(f"units={r['units']}  texts={r['n_texts']}")
    print("\n== 标高标注（值×出现次数，附首个坐标）==")
    for e in r["elevations"][:25]:
        print(f"  {e['value']:>8}  x{e['count']:<3}  y={e['sample_pos'][1]:.1f}")
    print("\n== 层高标注 ==")
    for s in r["story_heights"][:10]:
        print(f"  {s['value']}  x{s['count']}")
    print("\n== 楼层名文字（前 30）==")
    for f in r["floor_names"][:30]:
        print(f"  '{f['text']}'  y={f['pos'][1]:.1f}  [{f['layer']}]")
    props, step = propose_stories(r["elevations"]) if r["elevations"] else ([], 0.0)
    print(f"\n== 层表草稿（步长 {step}）==")
    for p in props[:12]:
        print(f"  z={p['z']:<8} {p['note']}")

    if args.out:
        Path(args.out).write_text(json.dumps(
            {**r, "story_draft": props, "step": step},
            ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"\n[OK] -> {args.out}")


if __name__ == "__main__":
    main()
