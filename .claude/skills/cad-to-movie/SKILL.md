---
name: cad-to-movie
description: 把 CAD 建筑图纸（.dxf/.dwg）转成三维白模并渲染电影漫游影片；内置 4 个人工检查点（图层映射 / 楼层层高 / 屋顶分区 / 关键帧验收），遇到不确定项立即停下由使用者判断，不做全自动假设。
---

# CAD → 白模 → 影片

把一个 CAD 建筑平面图（`.dxf` / `.dwg`）走完整条管线：解析 → 建白模 → 电影运镜渲染 → 出 MP4。支持单层与多层整楼，可选 Blender Cycles 全片渲染。

## 职责边界（务必遵守）

- **脚本负责确定性计算**：几何提取、坐标换算、屋顶坡度、相机运镜、渲染。**绝不用大模型心算这些**，一律调命令。
- **你（agent）负责判断 + 问人**：图层语义、楼层识别、屋顶分区、叠图/关键帧对不对。这些没把握就**停下问使用者**，不要擅自替使用者拍板。
- **每张图都要配置**，不存在「拖入任意图全自动出片」。本 skill 的目标是把「需要配置的项」变成**显式检查点**，而不是事后返工。

## 总流程（6 阶段 · 4 检查点）

```
① inspect 图层盘点 ──► 检查点1：图层映射（确认 roles）
      │
② 单层 or 多层判断 ──► 检查点2：楼层/层高/平铺（确认 stories.json，多层才需要）
      │
③ build 建白模 ──────► 看 overlay.png 叠图校验
      │
④ 屋顶分区（有屋顶平面时）──► 检查点3：确认 roofZones
      │
⑤ render 关键帧 ─────► 检查点4：使用者目检 6 张静帧
      │
⑥ 出片（Three.js 实时 / Cycles 全片可选）
```

每个检查点的原则：**先展示证据（图层清单/叠图/静帧），列出「确定项」与「没把握项」，给出建议默认值，等使用者确认或纠正再继续。**

---

## 阶段 0 · 环境自检

```bash
node --version          # ≥18
python3 --version       # ≥3.10
which uv                # 依赖管理（ezdxf/numpy/pillow/imageio-ffmpeg）
# .dwg 解析需要 LibreDWG（macOS: brew install libredwg；Windows 见下）
# Cycles 需要 Blender 5.x（可选，仅全片光线追踪时）
```

- Windows 上 LibreDWG **无官方二进制**：优先让使用者先转 `.dxf`，或装 ODA File Converter 命令行转，或改用 `dwg2dxf` 兜底。
- 命令统一用 `uv run python -m cad2movie ...`（仓库根目录下）；等价于 `.venv/bin/python -m cad2movie ...`。

---

## 阶段 1 · 图层盘点 → 检查点 1（图层映射）

```bash
uv run python -m cad2movie inspect <文件.dwg|.dxf>
```

输出每图层的线段/弧/闭合环/文字统计 + 警告。据此：

1. 用 `guess_roles`（代码内关键字规则）+ 你自己的图层名理解，提出 `roles` 映射。角色键固定为：`wall / window / door / furniture / slab / rail / label`。
2. 把图层分成三档展示给使用者：
   - **确定**：命名明确（如 `A-WALL`、`A_DOOR`）。
   - **推断**：靠关键字猜的（如 `chan-壁柱`、`ID-FURNITURE`）。
   - **没把握**：无法判断的图层（问使用者）。
3. **停下，把映射表给使用者确认/修改**，写成 `roles.json` 存盘。

规则速查（代码 `cad2movie/geometry.py::guess_roles` 已内置）：辅助层 `SHADOW/HATCH/DIM/AXIS/DEFPOINTS` 只进 ignore；`TEXT` 层只匹配 `label`；家具精确匹配 `up=="FUR"`。

---

## 阶段 2 · 单层 or 多层 → 检查点 2（楼层/层高，仅多层）

从 `inspect` 的 bounds 判断：**图纸 Y 跨度巨大且出现重复平面图案** = 多张平面竖向平铺排版（常见间距 150m 等）。

单层：跳过本阶段，直接 `build --clip ... --roles roles.json --wall-height <层高>`。

多层：需要写 `stories.json`（模板见 `examples/hotel_stories.json`），其中：

- **每层必填**：`name / z（本层底标高，米）/ height（层高，米）/ dy（该层在 CAD 中的竖向平铺偏移）/ clip（该层平面在图纸原始坐标里的框 [x0,y0,x1,y1]）`。
- **可选**：`underground（地下层，墙体会按地坪帽盖）/ roofOnly（只建屋顶）/ anchor（1F 基准层）/ parapetHeight / wallClip / roofZones`。
- 顶层还可写 `roles`（图层角色）、`wallHeight / slabThickness / basementMargin / origin / anchor`。

**层高要从图纸标注文字读**，读不到就作为「没把握项」问使用者。

> **坐标铁律**：各层按 `dy` 平铺，提取时已扣平移，所以**同一物理点在每层局部坐标 (x,z) 完全一致**。写 `clip` 时用图纸原始坐标；跨层做几何约束（屋顶 footprint）时**绝不能再加减 dy 差值**，否则约束静默失效。

**停下，把楼层顺序/层高/平铺间距给使用者确认**后落盘 `stories.json`。

---

## 阶段 3 · 建白模 + 叠图校验

```bash
# 单层
uv run python -m cad2movie build <文件> --roles roles.json --wall-height 2.9 \
  --clip x0,y0,x1,y1 --out output/<名字>
# 多层
uv run python -m cad2movie build <文件> --stories stories.json --out output/<名字>
```

产物：`output/<名字>/scene.json`（白模数据）+ `overlay.png`（CAD 与提取构件 1:1 叠图）+ 多层时 `floors/*.png`（逐层叠图）。

**看 overlay.png 核验**：墙/门/窗/家具是否对齐、有无误识别、有无离群线。对不上就回到检查点 1/2 改配置，不要带着错的白模往下走。

---

## 阶段 4 · 屋顶分区 → 检查点 3（有屋顶平面时）

多层且有「屋顶平面图」时，为 RF 层配 `roofZones`（数组，每区）：

```jsonc
{
  "name": "西北主塔屋顶",
  "clip": [x0, y0, x1, y1],     // 该区在图纸原始坐标的框
  "stories": ["3F", "MF"],      // 用哪些下层外轮廓做约束
  "subtractStories": ["MF"],    // 从本区扣除哪些层（如夹层）
  "subtractMargin": 0.1,
  "fillHoles": true, "margin": 0.6,
  "eaveZ": 11.0, "ridgeZ": 16.45, "slope": 0.5, "flatZ": 15.42
}
```

`eaveZ/ridgeZ` 从图纸标高标注读，`slope` 从坡度标注读（1:2 → 0.5）。**停下，把分区边界/檐口/屋脊/坡度给使用者确认。**

---

## 阶段 5 · 关键帧 → 检查点 4（目检）

```bash
node scripts/render_movie.mjs --scene output/<名字>/scene.json \
  --stills-only --stills-dir output/<名字>/stills
```

展示 **12 张关键帧**（影片共 **60s 十二镜头**：航拍建立 → 环绕下降 → 低空进场 → 立面横移 → 入口前缓推 → 穿门入厅 → 大堂 reveal → 纵深推进 → 黄昏室内窗景 → 入口细节 → 黄昏立面亮灯 → 收尾大拉远；分镜时刻/静帧名/画面描述/运镜统一由 `scripts/timeline.json` 维护）。**停下给使用者目检**：构图、机位、光线、屋顶与外立面形态。有问题用 `scripts/preview_pose.mjs` / `scripts/probe_frames.mjs` 侦察机位再调，通过才出全片。

---

## 阶段 6 · 出片（写实级为默认交付）

固定流程：**白模全片（必出，写实化的底图来源）→ 本地写实化一条龙**。写实级 `film_realistic.mp4` 是默认交付物，白模 `film.mp4` 一并保留。

```bash
# 1. Three.js 实时白模全片（60s·1440 帧@24fps，1080p 默认；同时产出 12 关键帧静帧）
node scripts/render_movie.mjs --scene output/<名字>/scene.json --out output/<名字>/film.mp4

# 2. 写实化一条龙（Flux ControlNet 锁几何 + Wan2.2 TI2V 图生视频，产出 output/photoreal/film_realistic.mp4）
#    每镜头对应 Wan 单段 121 帧/5.04s，12 段硬切合 60.5s
npm run realistic:export    # 需带 --scene output/<名字>/scene.json；底图 + 深度图
npm run realistic:frames    # Flux 写实化
npm run realistic:animate   # Wan2.2 图生视频
npm run realistic:assemble  # 12 段合成 film_realistic.mp4

# Cycles 全片光线追踪（可选替代写实化，~8s/帧@720p；1080p 加 --width 1920 --height 1080）
node scripts/render_cycles_film.mjs --scene output/<名字>/scene.json \
  --out output/<名字>/cycles_film/film.mp4 --width 1280 --height 720 --samples 64
# 烟雾测试：--frames 50,151,302（只渲指定帧号，跳过合成）；断点续渲：重跑即跳过已渲帧
```

写实化注意：换工程重跑前**必须**清空 `output/photoreal/{realistic,clips}/` 并按当前 scene 重新导出底图与反转深度图（该目录跨工程共享，残留文件会让 Flux 锁上一套图纸的几何、Wan 跳过生成）。

---

## 已知坑（改代码前先读）

1. **Bloom 阈值作用在线性 HDR**（AgX 之前）：白模正午墙面辐射率 ~2.5–4.0，阈值须 ≥2.0，否则整楼奶白。
2. **玻璃 `envMapIntensity` ≤0.2**：过高会在斜视角把白天环境图镜面反射进窗玻璃，黄昏窗外「永远白天」。
3. **IBL 环境图是白天烘焙的**：黄昏时间线要同步把 `scene.environmentIntensity` 压到 ~0.06，否则室内停在白昼亮度。
4. **地下层墙体按 −0.15m 帽盖**，否则穿透室外地坪。
5. **第三镜头开敞度**：窗外开敞度要从窗外 1m 起测、只以墙体为遮挡；贴墙/地板边界起测会被瞬间截断、丧失区分度，导致选到「窗外就是对面翼楼白墙」的窄天井朝向。
6. **Cycles 多层**：室内灯必须 `getWorldPosition()`（灯是各层 group 子节点，`position` 是局部坐标）；环境光物理遮挡 vs Three.js 非物理，用 Light Path 解耦 + `env-scale`；分镜头曝光（鸟瞰 −0.7 / 入口大堂 +1.8 / 黄昏 +0.5，因 4.2s、8.8s 是硬切）。

## 立面材质与光照

- **外立面 vs 室内隔墙**：`viewer/src/model.js::splitWalls` 按墙中心到该层 `slabLoops` 外包络轮廓距离 <1.0m 区分；外墙铺 `materials.js` 的 `facade`（暖色洞石挂板纹理 + 哑光粗糙度），室内隔墙保留 `wall` 灰泥；女儿墙用 `facadeAccent` 深色金属压顶。
- **玻璃反射**：`glass` 材质 `envMapIntensity 0.62` + `opacity 0.30`，白天反射天空、黄昏靠 `scene.environmentIntensity`（director 里 0.32→0.12）同步衰减，避免「黄昏窗外永远白天」。
- **Cycles 侧**：`render_cycles_film.py::tune_materials` 已对 `facade/facadeAccent/facadeCap` 调校；玻璃在 Cycles 走 transmission=1 物理透射 + 天空世界反射（光与立面互动的主力路径）。

## HDRI 天空、楼梯与检查点置信度

- **HDRI 天空**：`viewer/assets/sky/{day,dusk}.hdr`（Poly Haven CC0）。Three.js 侧作 `scene.environment`，白天/黄昏按 dusk>0.5 切换；Cycles 侧由 `render_cycles_film.py` 读 `timeline.meta.hdrDay/hdrDusk` 建 `TexEnvironment` 世界（Light Path 解耦保留，有 HDRI 时间接光 `env_scale` 自动降到 1.5）。文件缺失自动回退程序化天穹，不影响出片。
- **楼梯**：`cad2movie/stairs.py` 用「楼梯/STAIR」文字标注（排除电梯/扶梯/货梯）就近匹配小面积房间环（3–40 m²、标注 ≤4m）定井道；`model.js::buildStairFlight` 把锯齿剖面沿井道长轴拉伸成单跑梯段（run>6.8m 截断），梯段藏井道墙内、不穿楼板。
- **检查点 1 置信度**：`geometry.py::score_role_assignment` 给每个图层的角色推断打分（≥0.85 确定 / ≥0.5 推断 / <0.5 没把握），`inspect` 直接输出三档清单——agent 引用清单即可，不再自己猜图层角色。

## 本地 AI 写实化（Flux ControlNet + Wan TI2V，零 API 费用）

把 Three.js 白模帧「换皮肤」成照片级、再用图生视频动起来，全本地跑，只要电费。

**前置（一次性）**：
1. `git clone https://github.com/comfyanonymous/ComfyUI ~/ComfyUI`，建 `.venv` 装 `requirements.txt`（torch 需支持 MPS）。
2. 下载模型到 `~/ComfyUI/models/`（M4 Max 36GB 内存的选型）：
   - `diffusion_models/flux1-dev-fp8.safetensors`（17.25GB，HF Comfy-Org/flux1-dev）
   - `controlnet/flux-depth-controlnet.safetensors`（3.19GB，HF Shakker-Labs/FLUX.1-dev-ControlNet-Depth）
   - `text_encoders/t5xxl_fp8_e4m3fn.safetensors`（4.7GB）+ `clip_l.safetensors`（0.25GB）
   - `vae/ae.safetensors`（0.34GB）
   - 视频：`diffusion_models/wan2.2_ti2v_5B_fp16.safetensors`（10GB）+ `text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors`（6.74GB）+ `vae/wan2.2_vae.safetensors`（1.41GB，均 HF Comfy-Org/Wan_2.2_ComfyUI_Repackaged）
   - 国内下载慢：用 aria2c -x8 多连接；ModelScope 镜像 `AI-ModelScope/FLUX.1-dev` 有 ae/编码器原格式。

**用法**（多项目并存时各自 `--out`，别共用 output/photoreal）：
```bash
node scripts/export_realistic_frames.mjs --scene output/<名字>/build/scene.json --out output/<名字>/photoreal/frames
# 底图 + 正/反双深度 + 语义分割图一次导出（_depth_inv 每次重建，勿留旧文件——stale 反转深度会让 Flux 用旧几何）
node scripts/local_realistic.mjs frames --out output/<名字>/photoreal \
  --scene output/<名字>/build/scene.json --style-file output/<名字>/style.txt
# --scene 把「层数/层高/总高/平屋顶」事实写进每个镜头的 prompt（跨镜头外观锚定，防 Flux 每帧脑补层数材质）
node scripts/local_realistic.mjs animate --out output/<名字>/photoreal
node scripts/local_realistic.mjs assemble --out output/<名字>/photoreal
```

**跨镜头一致性纪律**（多视角出片必须执行）：
- 所有镜头同一次 frames 运行内生成，共用同一 --scene/--style-file/prompt 事实句；单帧崩了只重跑该 `--only <id>` 换 seed。
- 静帧质检四查：层数与 scene.json 一致 / 主材质同族（白涂料别跑出木饰面清水混凝土）/ 无人物无文字 / 无 Flux 半透明圆盘伪影（多由近距离大树冠深度引起，导演已按视线走廊自动移除行道树，仍出现就重摇 seed）。
- Flux Redux（--hero 基准帧 + StyleModel）已实验：strength 0.85 会把画面压回白模质感，不推荐使用；外观一致性靠 --scene 事实句 + style.txt 足够。
- 语义分割图 `_seg.png`（墙=白/玻璃=蓝/楼板=橙/屋顶=红）是确定性几何凭证：跨帧争议时对照它核实。

**提示词按项目改写**：`scripts/timeline.json` 的 `desc`（Flux 画面）与 `motion`（Wan 运镜）是写实化质量的命门——默认文案是通用现代建筑，出片前必须按项目业态（酒店/办公楼/住宅）改写，与 director.js 十二镜头的机位语义一一对应。

**已知坑**：
- three@0.180 内置 `MeshDepthMaterial` 在本环境（WebGL2 反转深度缓冲）输出的打包深度是坏值——`viewer` 的 `renderDepth` 用自定义线性深度 ShaderMaterial（视空间 -mv.z），勿改回内置材质。
- ComfyUI 服务（127.0.0.1:8188）未启动时 `local_realistic.mjs` 会自动拉起。
- 36GB 内存不要选 14B 视频模型（双模型 ~28GB 会 OOM）；TI2V-5B 单模型刚好。Wan2.2 TI2V 单段上限 121 帧（5s@24fps）——十二镜头 60s 结构正好每镜一段，不要试图做单段长镜头。
- 写实化质量的门禁在静帧：Flux 帧过 Wan 之前必须逐张目检（构图崩/材质崩的帧先重跑 `--only <id>` 换 seed，别把坏帧喂给 Wan）。
- Wan 段过一遍目检再 assemble：尤其「推进门/穿大堂」类镜头，TI2V 极爱生成迎面走来的路人——正向写 `no people` 拦不住，必须靠负向词显式排除 `people/person/human/pedestrian/行人/人群`（已内置在 `WAN_NEG`，勿删）；仍出人就删该段 `--shot <id> --seed <新>` 重跑。
- Wan seed 规律：`--seed S` 实际 Wan seed = S + shotId*100，重跑换 seed 时算准。

## 参考模板

- `examples/hotel_stories.json` —— 完整多层配置（含 roles、6 层、4 屋顶分区）。
- `examples/hotel_1f_roles.json` —— 单层图层角色映射示例。
- `README.md` 第 2.1 / 2.2 节 —— 大型 DWG 与整楼多层实测记录。
