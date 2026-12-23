"""AI 质疑者：floorplan-to-3d UNet 对矢量渲染图做墙/门/窗分割，与矢量 mask 对比，
产出「分歧清单」——模型看到了而我们没建的（重点），以及矢量有而模型没看到的（参考）。

用法（aienv 环境，需 torch + buildingcv）：
  aienv/Scripts/python.exe scripts/ai_questioner.py --plan-dir output/aiq/plan \
      --src tools/floorplan-to-3d/src --weights tools/floorplan-to-3d/weights/best.safetensors \
      --out output/aiq/report

输出：
  report.json              每层的 IoU + 分歧组件清单（CAD 坐标）
  <name>_model.png         模型分割上色图
  <name>_dispute.png       分歧叠加图（红=模型有/矢量无，蓝=矢量有/模型无）

口径说明：
- 输入与矢量 mask 同帧（plan_render.py 产物），letterbox 到 512 推理后逆映射回原像素；
- 矢量是笔画式 mask（墙 8px），与 CubiCasa 实心墙有域差，IoU 只看量级，分歧用
  距离阈值（组件到最近矢量像素 > 12px 才算质疑）抗笔画粗细；
- 门/窗在施工图里标注稀疏，模型输出对这两类只作弱参考。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import cv2
import numpy as np
import torch
import yaml
from PIL import Image

CLASSES = ("wall", "door", "window")
CLASS_COLORS = {"wall": (40, 40, 45), "door": (230, 120, 50), "window": (60, 150, 220)}
DISPUTE_TOL_PX = 12.0
MIN_COMP_AREA_PX = 200.0


def letterbox(img: np.ndarray, size: int = 512):
    """aspect-preserving 缩放 + 居中 padding（与训练一致），返回 (tensor, content_rect)。"""
    h, w = img.shape[:2]
    scale = min(size / w, size / h)
    iw, ih = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
    resized = cv2.resize(img, (iw, ih), interpolation=cv2.INTER_AREA)
    canvas = np.zeros((size, size, 3), dtype=np.float32)
    canvas[:] = np.array([0.485, 0.456, 0.406], dtype=np.float32)  # ImageNet mean
    off_x, off_y = (size - iw) // 2, (size - ih) // 2
    canvas[off_y:off_y + ih, off_x:off_x + iw] = resized.astype(np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    tensor = torch.from_numpy((canvas - mean) / std).permute(2, 0, 1).float()
    return tensor, (off_x, off_y, iw, ih)


def unletterbox(mask: np.ndarray, rect, out_w: int, out_h: int) -> np.ndarray:
    off_x, off_y, iw, ih = rect
    crop = mask[off_y:off_y + ih, off_x:off_x + iw]
    return cv2.resize(crop, (out_w, out_h), interpolation=cv2.INTER_NEAREST)


def components(binary: np.ndarray, min_area: float):
    n, labels, stats, cents = cv2.connectedComponentsWithStats(binary.astype(np.uint8), 8)
    out = []
    for i in range(1, n):
        if stats[i, cv2.CC_STAT_AREA] >= min_area:
            out.append({"label": i, "area": int(stats[i, cv2.CC_STAT_AREA]),
                        "bbox": [int(stats[i, j]) for j in (0, 1, 2, 3)],
                        "cent": [float(cents[i][0]), float(cents[i][1])]})
    return labels, out


def disputes(model_bin: np.ndarray, vect_bin: np.ndarray, scale_cad: float,
             cad_box, tol_px: float, adj_bin: np.ndarray | None = None):
    """model 组件离矢量 > tol 的 → 质疑清单（CAD 坐标）。
    adj_bin 非空时（门/窗类）：组件还须贴近该二值图（墙），远离墙的
    门窗判据视为模型域差噪声（厨卫隔断/家具误检），不质疑。
    """
    if vect_bin.sum() == 0:
        dist = np.full(model_bin.shape, 1e9, dtype=np.float32)
    else:
        dist = cv2.distanceTransform((1 - (vect_bin > 0).astype(np.uint8)).astype(np.uint8),
                                     cv2.DIST_L2, 3)
    adj_dist = None
    if adj_bin is not None:
        if adj_bin.sum() == 0:
            adj_dist = np.full(model_bin.shape, 1e9, dtype=np.float32)
        else:
            adj_dist = cv2.distanceTransform((1 - (adj_bin > 0).astype(np.uint8)).astype(np.uint8),
                                             cv2.DIST_L2, 3)
    labels, comps = components(model_bin, MIN_COMP_AREA_PX)
    out = []
    x0, y0, x1, y1 = cad_box
    h_px, w_px = model_bin.shape
    sx = (x1 - x0) / w_px
    sy = (y1 - y0) / h_px
    for c in comps:
        region = dist[labels == c["label"]]
        if region.min() <= tol_px:
            continue
        if adj_dist is not None and adj_dist[labels == c["label"]].min() > tol_px:
            continue
        cx, cy = c["cent"]
        out.append({
            "area_px": c["area"],
            "cent_cad": [round(x0 + cx * sx, 2), round(y0 + (h_px - cy) * sy, 2)],
            "bbox_cad": [round(x0 + c["bbox"][0] * sx, 2),
                         round(y0 + (h_px - (c["bbox"][1] + c["bbox"][3])) * sy, 2),
                         round(x0 + (c["bbox"][0] + c["bbox"][2]) * sx, 2),
                         round(y0 + (h_px - c["bbox"][1]) * sy, 2)],
        })
    return out


def iou(a: np.ndarray, b: np.ndarray) -> float:
    ab = ((a > 0) & (b > 0)).sum()
    return float(ab) / max(1, ((a > 0) | (b > 0)).sum())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plan-dir", required=True)
    ap.add_argument("--src", required=True, help="floorplan-to-3d 的 src 目录")
    ap.add_argument("--weights", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    args = ap.parse_args()

    sys.path.insert(0, str(Path(args.src).resolve()))
    from buildingcv.checkpoint import load_inference_checkpoint
    from buildingcv.labels import CLASS_NAMES, CLASS_TO_ID
    from buildingcv.model import build_model

    device = torch.device(args.device)
    weights = Path(args.weights)
    cfg = yaml.safe_load((weights.parent / "config.yaml").read_text(encoding="utf-8"))
    model = build_model(encoder_name=cfg["model"]["encoder_name"],
                        encoder_weights=None, num_classes=len(CLASS_NAMES)).to(device)
    state, _epoch = load_inference_checkpoint(weights, device)
    model.load_state_dict(state)
    model.eval()

    plan_dir = Path(args.plan_dir)
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    meta = json.loads((plan_dir / "meta.json").read_text(encoding="utf-8"))

    report = []
    for m in meta:
        name = m["name"]
        W, H = m["canvas"]
        img = np.array(Image.open(plan_dir / f"{name}_input.png").convert("RGB"))
        tensor, rect = letterbox(img)
        with torch.no_grad():
            logits = model(tensor.unsqueeze(0).to(device))
        pred = logits.argmax(dim=1).squeeze(0).cpu().numpy()
        pred_full = unletterbox(pred.astype(np.uint8), rect, W, H)

        # 模型分割上色图
        color = np.zeros((H, W, 3), dtype=np.uint8)
        for cls in CLASSES:
            color[pred_full == CLASS_TO_ID[cls]] = CLASS_COLORS[cls]
        Image.fromarray(color).save(out_dir / f"{name}_model.png")

        entry = {"story": m["story"], "classes": {}}
        disp_overlay = img.copy()
        v_wall_bin = (np.array(Image.open(plan_dir / f"{name}_v_wall.png")) > 0).astype(np.uint8)
        for cls in CLASSES:
            vmask = np.array(Image.open(plan_dir / f"{name}_v_{cls}.png"))
            mbin = (pred_full == CLASS_TO_ID[cls]).astype(np.uint8)
            adj = v_wall_bin if cls in ("door", "window") else None
            q = disputes(mbin, vmask, m["scale"], m["cad_box"], DISPUTE_TOL_PX, adj)
            rev = disputes(vmask.astype(np.uint8), mbin, m["scale"], m["cad_box"], DISPUTE_TOL_PX)
            entry["classes"][cls] = {
                "iou": round(iou(mbin, vmask), 4),
                "model_only": q,       # AI 质疑：模型有、矢量无
                "vector_only": rev,    # 矢量有、模型无（弱参考）
            }
            for d in q:
                x, y, w, h = [(d["bbox_cad"][0] - m["cad_box"][0]) / (m["cad_box"][2] - m["cad_box"][0]) * W,
                              (m["cad_box"][3] - d["bbox_cad"][3]) / (m["cad_box"][3] - m["cad_box"][1]) * H,
                              (d["bbox_cad"][2] - d["bbox_cad"][0]) / (m["cad_box"][2] - m["cad_box"][0]) * W,
                              (d["bbox_cad"][3] - d["bbox_cad"][1]) / (m["cad_box"][3] - m["cad_box"][1]) * H]
                cv2.rectangle(disp_overlay, (int(x), int(y)), (int(x + w), int(y + h)), (255, 0, 0), 2)
        Image.fromarray(disp_overlay).save(out_dir / f"{name}_dispute.png")
        report.append(entry)
        print(f"[OK] {m['story']}: " + ", ".join(
            f"{cls} IoU={entry['classes'][cls]['iou']}, 质疑{len(entry['classes'][cls]['model_only'])}"
            for cls in CLASSES))

    (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1),
                                         encoding="utf-8")
    print(f"[OK] report -> {out_dir / 'report.json'}")


if __name__ == "__main__":
    main()
