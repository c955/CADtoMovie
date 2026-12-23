# AI 工具链（图纸理解增强）

本目录管线之外的三件套，用于增强「检查点 1/2 的证据质量」。均为**增量工具**：
不改动现有 extract → build → render 主链路，产物供人工确认时使用。

## 环境

| 组件 | 位置 | 说明 |
|---|---|---|
| Go 1.27.5 | `../../tools/go` | 绿色解压，不入系统 PATH |
| go-cad CLI | `../../tools/bin/*.exe` | caddocling / dwg2png / dwg2geojson |
| Python aienv | `../../tools/aienv` | paddlepaddle-gpu 3.3 + paddleocr + torch(暂时 cpu) + smp |
| floorplan-to-3d | `../../tools/floorplan-to-3d` | 源码 + weights/best.safetensors |

国内网络注意：GitHub 走 `https://gh-proxy.com/` 前缀；PyPI 走 Aliyun 镜像；
HF 走 hf-mirror.com 且**必须单流 curl 并校验文件尺寸**（多线程/超时续传会得到
截断的 safetensors，症状 "incomplete metadata"）。

## 1. go-cad（DWG 解析 / 图幅检测）

```bash
export PATH="$PWD/../libredwg-0.15-win64:$PATH"   # dwg2dxf 兜底
../tools/bin/caddocling.exe -o <outdir> <图.dwg>   # 图框检测+文本 manifest
../tools/bin/dwg2png.exe -width 4096 -o out.png <图.dwg>
```

**实测结论（2026-12，本仓库 3 张测试图）**：`DetectSheets()` 只认
「图框 INSERT 块」，我们的图（旅游中心×2、宾馆、城投办公）全部是**无图框
平铺**，检测退化为整图。该工具对我们的语料价值在：
- manifest 的 CJK 文本提取（带坐标，GBK/UTF-16 解码可靠）
- 高质量整图 PNG/SVG 渲染（CJK 字形完整）

**若未来拿到带标准图框的图**，go-cad 可直接逐幅拆图，优先于自研聚类。

## 2. 文字矿工（层高/标高/楼层名）

```bash
uv run python scripts/elevations_from_text.py <图.dwg> --out elev.json
```

直接挖掘 DWG 文字（不需要 OCR）：`X.X米标高` / `H=X.X` / 楼层名 / 层高标注，
输出标高值×次数、楼层名（带图层与坐标）、层表草稿（>60m 视为绝对标高剔除）。

**实测**：
- 旅游中心剖面：无标高文字，但剖面图例含 1F~5F/-1F/屋顶（证明有地下室未建模）
- 旅游中心平面：挖出 5.200 夹层标高；`图框` 图层有「N层平面图/屋顶平面图」
  标题文字（y≈各 sheet 中心）——比轴网聚类更语义化的分幅信号；另有
  设备夹层/地下车库出入口/地下室轮廓线等原始分析未发现的语义
- 宾馆：10.900（=三层夹层 z）与图纸相符；7.9 与真值 7.35 偏差——
  **工具是证据生成器，层表仍需人工确认**

## 3. AI 质疑者（floorplan-to-3d UNet）

```bash
# 1) 矢量侧渲染（repo venv）
uv run python scripts/plan_render.py <图.dwg> --sheets stories.json --roles roles.json \
    --out output/aiq/plan
# 2) 模型分割 + 分歧报告（aienv）
../tools/aienv/Scripts/python.exe scripts/ai_questioner.py \
    --plan-dir output/aiq/plan --src ../tools/floorplan-to-3d/src \
    --weights ../tools/floorplan-to-3d/weights/best.safetensors \
    --out output/aiq/report --device cpu
```

分工：`plan_render.py` 用 `extract_cad`（与白模同口径）把每个 sheet 渲染成
分类色线图 + 墙/门/窗三张二值 mask；`ai_questioner.py` letterbox 到 512 跑
UNet（CubiCasa5k 预训练，best_miou 0.983），逆映射回原像素后与矢量 mask 对比：

- 每类 IoU
- **model_only**：模型看到、矢量没有的组件（>12px 距离）→「AI 质疑」清单，
  带 CAD 坐标，是检查点该问人的东西
- **vector_only**：矢量有、模型没有（弱参考，施工图域差下模型漏检常见）
- 门/窗质疑附加「须贴近墙」过滤，剔除厨卫隔断/家具的误检

**实测（旅游中心 6 层）**：墙 IoU 0.55~0.74，**墙零真实质疑**（分幅与图层映射
获独立验证）；门几乎检不出（IoU≈0）、窗在装饰线（锥顶环）上误检——门/窗
通道只作弱信号，墙通道是主力。CPU 推理每张 ~5s。

## 已知局限与后续

- torch 是 CPU 版（download.pytorch.org 被墙）；推理量小暂不补，要补用
  Aliyun 的 cu121/cu126 轮或 ModelScope
- questioner 域差：CubiCasa 风格↔中式施工图的差距集中在门/窗/装饰线；
  若要升级：用 FloorPlanCAD/ArchCAD 数据微调（见调研记录）
- paddleocr（PP-OCRv5）已装在 aienv，当前未接入主链路——DWG 文字直接可读
  时不需要 OCR；仅当文字被光栅化（截图/PDF 图纸）时启用
