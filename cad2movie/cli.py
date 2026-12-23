"""cad2movie 命令行入口。

用法：
  uv run python -m cad2movie sample                       # 生成示例 CAD 图纸
  uv run python -m cad2movie build examples/sample_apartment.dxf   # 解析 CAD 并生成白模 scene.json
  uv run python -m cad2movie build plan.dwg --wall-height 3.0      # 支持 DWG / DXF
  uv run python -m cad2movie inspect plan.dxf             # 仅盘点图层，辅助编写 roles.json
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .extract import extract_cad
from .geometry import build_scene
from .sample import build_sample_dxf

ROOT = Path(__file__).resolve().parent.parent


def main(argv: list[str] | None = None):
    parser = argparse.ArgumentParser(prog="cad2movie", description="CAD 图纸 -> 3D 白模 -> 电影漫游")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_sample = sub.add_parser("sample", help="生成示例住宅 DXF 图纸")
    p_sample.add_argument("--out", default=str(ROOT / "examples" / "sample_apartment.dxf"))

    p_build = sub.add_parser("build", help="从 DXF/DWG 构建白模场景 scene.json")
    p_build.add_argument("input", help="输入 CAD 文件 (.dxf / .dwg)")
    p_build.add_argument("--out", default=str(ROOT / "output"), help="输出目录")
    p_build.add_argument("--wall-height", type=float, default=2.8, help="层高（米），默认 2.8")
    p_build.add_argument("--roles", help="图层角色映射 JSON 文件，例如 {\"wall\":[\"WALL\"],\"window\":[\"WINDOW\"],\"door\":[\"DOOR\"]}")
    p_build.add_argument("--clip", help="框选范围 x0,y0,x1,y1（原始 CAD 单位，用于多方案同图时裁剪）")
    p_build.add_argument("--stories", help="多层/退台楼层配置 JSON（含各层 z 标高、层高与 clip 范围），启用整体多层堆叠")

    p_inspect = sub.add_parser("inspect", help="盘点 CAD 图层与图元统计")
    p_inspect.add_argument("input", help="输入 CAD 文件 (.dxf / .dwg)")

    args = parser.parse_args(argv)

    if args.cmd == "sample":
        p = build_sample_dxf(args.out)
        print(f"[OK] 示例图纸已生成: {p}")
    elif args.cmd == "inspect":
        data = extract_cad(args.input)
        print(f"文件: {data['source']}  单位: {data['units']}  范围: {[round(v, 2) for v in data['bounds']]}")
        for name, st in data["stats"].items():
            print(f"  {name:20s} 线段={st['segments']:5d} 弧={st['arcs']:3d} 闭合环={st['loops']:4d} 文字={st['texts']:3d}")
        for w in data["warnings"]:
            print("  [WARN]", w)
        # 检查点 1：角色推断按置信度分档（确定 ≥0.85 / 推断 ≥0.5 / 没把握）
        from .geometry import guess_roles, score_role_assignment
        roles = guess_roles(list(data["stats"].keys()))
        tiers: dict[str, list[tuple[str, str, str]]] = {"确定": [], "推断": [], "没把握": []}
        for role, names in roles.items():
            for n in names:
                conf, reason = score_role_assignment(n, role)
                tier = "确定" if conf >= 0.85 else ("推断" if conf >= 0.5 else "没把握")
                tiers[tier].append((n, role, reason))
        print("\n角色推断（检查点 1 建议，按置信度分档）：")
        for tier in ("确定", "推断", "没把握"):
            items = tiers[tier]
            print(f"  [{tier}] {len(items)} 层")
            for n, role, reason in items[:10]:
                print(f"      {n:24s} -> {role:9s} {reason}")
            if len(items) > 10:
                print(f"      … 其余 {len(items) - 10} 层")
    elif args.cmd == "build":
        roles = None
        if args.roles:
            roles = json.loads(Path(args.roles).read_text(encoding="utf-8"))
        clip = None
        if args.stories:
            from .multistory import build_multistory
            stories_cfg = json.loads(Path(args.stories).read_text(encoding="utf-8"))
            scene = build_multistory(args.input, args.out, stories_cfg, roles_override=roles)
            print(f"[OK] 多层白模场景已生成: {Path(args.out) / 'scene.json'}")
            print(f"     平面尺寸: {scene['meta']['span'][0]}m × {scene['meta']['span'][1]}m  总高度: {scene['meta']['height']}m  层数: {scene['meta']['storyCount']}")
            for st in scene["stories"]:
                print(f"       - {st['name']:14s} z={st['z']:6.2f}m  h={st['height']:4.2f}m  {st['stats']}")
            print(f"     统计: {scene['stats']}")
            print(f"     全楼对齐叠图: {Path(args.out) / 'overlay.png'}")
            for w in scene["warnings"]:
                print("     [WARN]", w)
            return
        if args.clip:
            vals = [float(v) for v in args.clip.split(",")]
            from .extract import _to_dxf
            raw = extract_cad(args.input)
            scale = 0.001 if raw["units"] == "mm" else (0.01 if raw["units"] == "cm" else 1.0)
            clip = [v * scale for v in vals]
        scene = build_scene(args.input, args.out, roles_override=roles, wall_height=args.wall_height, clip=clip)
        print(f"[OK] 白模场景已生成: {Path(args.out) / 'scene.json'}")
        print(f"     尺寸: {scene['meta']['span'][0]}m × {scene['meta']['span'][1]}m  层高: {scene['meta']['wallHeight']}m")
        print(f"     统计: {scene['stats']}")
        print(f"     图层映射: { {k: v for k, v in scene['roles'].items() if v} }")
        print(f"     叠图校验: {Path(args.out) / 'overlay.png'}")
        for w in scene["warnings"]:
            print("     [WARN]", w)


if __name__ == "__main__":
    main()
