# CADtoMovie：CAD 图纸 → 三维白模 → 电影漫游影片

导入建筑/室内 CAD 图纸（`.dxf` / `.dwg`），自动提取墙体、门窗、家具与房间标注，生成**与图纸 1:1 对齐的三维白模**，再通过电影化运镜与日夜光影调度，在本地渲染输出 **1080p / 24fps H.264 MP4 漫游影片**。

> **可行性验证结论：完全可行。** 本仓库已在 macOS（Apple M4 Max）上完成端到端实测：一套 12m × 10.7m 两居室 CAD 图纸，从解析、建白模到输出 13.5 秒 1080p 影片（324 帧），全片渲染编码仅耗时 **约 10 秒**（硬件加速 WebGL，0 浏览器报错），全程无需 SketchUp / 3ds Max / Blender。后续又在 Windows（RTX 4090 D 24GB）完成全本地 AI 写实化链路实测（路径 D，Flux + Wan2.2，30 秒照片级成片）。

---

## 一、三个参考项目的调研与取舍

| 项目 | 在链路中的定位 | 值得借鉴的核心能力 | 局限与授权边界 |
| :--- | :--- | :--- | :--- |
| [Wangtielong/cad-to-3d](https://github.com/Wangtielong/cad-to-3d) | **CAD → 交互白模** | 5cm 栅格形态学墙体提取（自动弥合断线）、门弧开向解算、1:1 CAD 叠图硬校验、无头 Chrome 截图门禁 | 仅输出静态校验截图与网页交互模型，**无运镜与视频导出**；协议为 **PolyForm Noncommercial 1.0.0**（严禁商用） |
| [AzenYes/leaderai-design-toolkit](https://github.com/AzenYes/leaderai-design-toolkit) | **白模 → 电影感成片（导演方法论）** | 人视高度（1.55–1.7m）与焦段纪律、先低成本预览再出高风险段、首/中/尾帧验收、日暮光影叙事 | **本身不是渲染引擎**，依赖外部渲染器或 AI 视频平台；协议**仅限非商业学习研究**，商用须付费授权 |
| [tomatoparkdao/omniailab-ai-architect](https://github.com/tomatoparkdao/omniailab-ai-architect) | **全流程设计 Agent 与统一空间模型** | 统一几何数据源（Canonical Spatial Model）、无 Blender 时诚实降级输出 OBJ / 可执行脚本、分阶段门禁 | 原始 CAD 导入需先整理为量测 JSON；漫游视频生成**绑定 OmniAiLab 云端平台**；协议为 **MIT** |

**本项目的实现策略**：吸收三者的架构优点（`cad-to-3d` 的确定性几何提取与叠图门禁、`leaderai` 的分镜与光影验收纪律、`omniailab` 的统一场景数据契约），**代码全部独立编写**，不复制上述非商用协议仓库的源码，可自由用于个人或商业项目。

---

## 二、技术架构与目录

```text
 .dwg ──(LibreDWG dwgread minJSON)─┐
 .dwg ──(LibreDWG dwg2dxf 兜底)───┤
                                  ▼
 .dxf ───────────────────► cad2movie/extract.py    递归展开图块矩阵、owner 消歧重复句柄、0层继承INSERT图层、单位归一、样条/凸度圆弧展平
                            │
                            ▼
                     cad2movie/geometry.py    5cm 栅格形态学闭运算 → 扣除门窗洞 → 轮廓追踪 → 家具 OBB
                            │
                            ├──► output/overlay.png   1:1 CAD 叠图校验（人眼核对墙体/门窗/家具）
                            └──► output/scene.json    统一白模场景数据（墙环/楼板/窗/推拉门/平开门/家具/标注）
                                                           │
                                                           ▼
                     viewer/ (Three.js + GTAO)    拉伸墙体(零CSG补窗台/过梁)、两轨推拉门、可动门扇、日夜灯光
                            │
                            ▼
                     scripts/render_movie.mjs     无头 Chrome 确定性逐帧渲染 window.__c2m.renderFrame(t)
                            │
                            ▼
                     output/cad_to_movie.mp4      FFmpeg 管道编码 H.264 (yuv420p, CRF 18, +faststart)
```

```text
CADtoMovie/
├── cad2movie/               # Python：CAD 解析、白模几何生成、CLI
│   ├── extract.py           #   DXF/DWG 读取与图块递归展开
│   ├── geometry.py          #   栅格形态学、门窗解算、轮廓追踪、叠图渲染
│   ├── sample.py            #   生成符合真实制图规范的示例两居室 DXF
│   └── cli.py               #   sample / inspect / build 命令
├── viewer/                  # Three.js 白模 / PBR 写实渲染器与运镜导演
│   └── src/
│       ├── materials.js     #   离线程序化 PBR 贴图（橡木地板、矿物墙漆、洞石、亚麻织物、胡桃木）
│       ├── model.js         #   网格与软装构建（墙体、门窗、圆角软包、吊顶、装饰画、吊灯、绿植）
│       ├── director.js      #   三镜头电影运镜 + 日暮光影与昼夜天穹时间线
│       └── main.js          #   WebGL 渲染、PBR 环境反射、GTAO + Bloom + 电影调色暗角、逐帧 API
├── blender/
│   └── render_cycles.py     # Blender 无头 Cycles 渲染后端（GLB 导入、灯光/材质/相机、Metal GPU）
├── scripts/
│   ├── render_movie.mjs     # 无头 Chrome 出片 + 关键帧/分镜首尾帧核验 + MP4 编码
│   ├── export_blender_scene.mjs # 导出指定帧 GLB 场景与相机/灯光 JSON
│   ├── render_cycles.mjs    # Cycles 原型一键渲染与同机位对比图
│   ├── generate_realistic.sh# 可选：百炼图生图写实化 + 首尾帧图生视频一键流水线
│   ├── assemble_realistic.mjs# 将 3 段 AI 写实镜头统一规格、对齐帧数并混入音轨
│   ├── export_realistic_frames.mjs # 导出 6 分镜 PBR 关键帧 + 深度图（供本地 Flux ControlNet 用）
│   ├── local_realistic.mjs  # 全本地 AI 写实化：Flux ControlNet 图生图 → Wan2.2 图生视频 → 合成（路径 D）
│   ├── ffmpeg.mjs           # FFmpeg 定位（兼容层，实现已并入 deps.mjs）
│   ├── deps.mjs             # 外部依赖定位（findChrome/findFfmpeg 统一实现）
│   ├── timeline.json        # 十二分镜时间轴（60s，时刻/静帧名/画面描述/运镜，渲染与写实化共用）
│   └── smoke_test.mjs       # 冒烟测试（npm test：sample→inspect→build + 时间轴一致性）
│   └── serve.mjs            # 本地交互预览服务器
├── examples/                # 示例 CAD 图纸
└── output/                  # scene.json、overlay.png、关键帧 PNG、成片 MP4
```

---

## 三、快速开始

### 环境要求

- **Node.js** ≥ 18（已验证 v22）
- **Python** ≥ 3.10 + [uv](https://docs.astral.sh/uv/)（自动管理 `ezdxf`、`numpy`、`pillow`、`imageio-ffmpeg`，无需手动装 FFmpeg）
- **Google Chrome / Chromium**
- 如需直接导入 `.dwg`：安装 LibreDWG（`brew install libredwg`，提供 `dwgread` 与 `dwg2dxf`）。复杂大型 DWG 优先走 `dwgread -O minJSON` 原生解析，保留完整图块/图层结构并规避 DXF 转换器的句柄损坏问题。

### 1. 一键复现示例（CAD → 白模 → MP4）

```bash
npm install
npm run verify
```

运行完成后查看：
- `output/overlay.png`：CAD 原图与提取构件的 1:1 叠图校验
- `output/<名字>/stills/*.png`：12 张关键帧静帧（60s 十二镜头，时间轴由 `scripts/timeline.json` 统一维护）
- `output/cad_to_movie.mp4`：13.5 秒 1080p 漫游成片
- `output/video_contact_sheet.jpg`：成片抽帧拼图

### 2. 导入自己的 CAD 图纸

```bash
# 第一步：盘点图层与图元统计，确认墙/窗/门/家具所在图层
uv run python -m cad2movie inspect /path/to/your_plan.dxf

# 第二步：构建白模（支持 .dxf 和 .dwg；自动识别常见图层名，亦可框选单套户型）
uv run python -m cad2movie build /path/to/your_plan.dxf --wall-height 2.9
# 同一张图里有多个方案或旁边有详图时，用 --clip 框选平面范围（原始 CAD 单位）：
# uv run python -m cad2movie build /path/to/your_plan.dwg --clip 0,0,18000,15000

# 若图层名不规范，可编写 roles.json 显式指定：
# { "wall": ["A-WALL", "0@ACI7"], "window": ["A-GLAZ"], "door": ["A-DOOR"], "furniture": ["A-FURN"], "label": ["A-ANNO"] }
# uv run python -m cad2movie build /path/to/your_plan.dxf --roles roles.json

# 第三步：先看叠图 output/overlay.png 确认无误，再渲染出片
node scripts/render_movie.mjs --scene output/scene.json     # 默认 1920x1080 @ 24fps
# node scripts/render_movie.mjs --stills-only --stills-dir output/stills  # 只出 4 张关键帧，快速检查机位
# node scripts/render_movie.mjs --width 3840 --height 2160 --fps 30 --out output/4k.mp4
```

### 2.2 整楼多层的白模与影片（B1–3F–MF–RF 全楼重建）

同一套图纸按楼层平面在模型空间**竖向平铺排版**（本例 B1/1F/2F/3F/MF/RF 依次偏移 150m）时，可用 `--stories` 传入楼层配置，一次性重建**整栋楼**并渲染贯穿全楼的影片：

```bash
uv run python -m cad2movie build "examples/某宾馆贵宾楼建筑设计图.dwg" \
  --stories examples/hotel_stories.json --out output/hotel_full

node scripts/render_movie.mjs --scene output/hotel_full/scene.json \
  --out output/hotel_full/hotel_full.mp4 --stills-dir output/hotel_full/stills
```

`examples/hotel_stories.json` 要点（真实图纸实测验证）：

- **楼层表**：每层的 `name / z（本层底标高）/ height / clip（该层平面在图纸中的原始坐标框）`；可附 `roles`（图层角色表，免去 `--roles` 参数）、`parapetHeight`、`underground`、`roofOnly` 等。
- **关键坐标规则——dy 平铺排版**：各层平面在 CAD 中按固定 dy 竖向平铺，提取时 `st_origin = origin + (dx, dy)` 已扣除该平移，因此**同一物理点在任意楼层局部坐标系下的 (x, z) 完全一致**。凡跨层做坐标变换（如屋顶分区用下层外轮廓做约束掩码）**绝不能再加减 dy 差值**，否则掩码会偏出栅格、约束静默失效（表现为屋顶"火山口"天窗、草坪外溢、分区接缝撕裂）。
- **坡屋顶分区 `roofZones`**：按 `clip + eaveZ + ridgeZ + flatZ + slope` 重建多坡区折板（本例 1:2 坡，slope=0.5）；`subtractStories` 可从本区分扣除指定层外轮廓（如中部屋顶扣除 MF 夹层），`wallClip` 只保留主塔范围的女儿墙。
- **结果**：6 层 405 个墙体环、89 扇窗、33 扇门、87 件家具、4 个坡屋顶分区 + 22 段女儿墙；Three.js 三镜头影片 13.5s 1080p。

多层导演自适应：轴测环绕镜头的目标高度/距离/雾效随总跨度与楼高缩放；第三镜头自动检测"真·外窗"（窗内外两侧 0.9m 处做楼地面内/外判定，排除室内隔墙高窗），在候选房间中按外窗数量/距离加权选景，并对每个机位评估**窗外开敞度**（正外方与沿墙切向的墙体遮挡步进）——避免把相机摆进"窗外 6m 就是对面翼楼白墙"的窄天井方向。

> 渲染管线提示：**Bloom 阈值作用的是线性 HDR 值**（AgX 之前），白模正午墙面辐射率即可达 2.5–4.0，阈值 0.88 会把整楼糊成奶雾，需 ≥2.0；玻璃 `envMapIntensity` 建议 ≤0.2，否则斜视角会把白天环境图镜面反射进窗玻璃，黄昏窗外"永远白天"；IBL 环境图是白天烘焙的，黄昏时间线需同步把 `scene.environmentIntensity` 压到 ~0.06，否则室内停留在白昼亮度。地下层墙体建议按 `-0.15m` 帽盖，避免穿透室外地坪。

**实测结果（Apple M4 Max）**：整楼建白模约 **20s**；`output/hotel_full/hotel_full.mp4` 13.5s / 324 帧渲染编码 **≈40s**，0 浏览器错误。

---

### 2.1+ 单楼层抽测（1F 贵宾俱乐部）

仓库内置了一份 4.8MB 真实设计院 DWG（`examples/某宾馆贵宾楼建筑设计图.dwg`，含 **85,572 个对象、141 个图层、2,660 个图块**，纵向社会防空地下室、1F–3F 建筑平面与 A0 防火分区图混排，且源文件含约 2.46 万个重复句柄）。

复现 1F 贵宾俱乐部与客房层白模及影片：

```bash
uv run python -m cad2movie build "examples/某宾馆贵宾楼建筑设计图.dwg" \
  --out output/hotel_1f \
  --wall-height 3.3 \
  --roles examples/hotel_1f_roles.json \
  --clip="-4550000,1440000,-4400000,1515000"

node scripts/render_movie.mjs --scene output/hotel_1f/scene.json \
  --out output/hotel_1f/hotel_1f.mp4 --stills-dir output/hotel_1f/stills

# Blender Cycles 光线追踪关键帧（航拍 / 中央茶歇厅黄昏）
node scripts/render_cycles.mjs --scene output/hotel_1f/scene.json --time 2.1 --out-dir output/hotel_1f/blender/aerial --save-blend
node scripts/render_cycles.mjs --scene output/hotel_1f/scene.json --time 12.4 --out-dir output/hotel_1f/blender/lounge --save-blend
```

**实测结果（Apple M4 Max）**：
- **解析与建白模**：约 **7 秒**。提取 109.4m × 36.6m 平面，生成 77 个墙体环、16 扇窗、10 扇门（含南入口双扇门）、71 件家具（床、沙发、茶桌、餐椅、卫浴等）。
- **Three.js 电影感成片**：`output/hotel_1f/hotel_1f.mp4`（1920×1080 @ 24fps，13.5s / 324 帧），全片渲染编码 **18.8 秒**，0 浏览器错误。
- **Blender Cycles 光线追踪**：`output/hotel_1f/blender/{aerial,lounge}/cycles_keyframe.png`（1280×720 @ 64 采样 + Metal GPU + OpenImageDenoise），并保存可编辑的 `prototype.blend`。
- **大型图纸适配要点**：
  1. **原生 JSON 解析与重复句柄消歧**：`dwg2dxf` 转换该图会丢失 `EOF` 并破坏 `POLYLINE/INSERT` 子实体链；改用 `dwgread -O minJSON` 后按 `ownerhandle` 所属图块精确定位子实体（`resolve_child`），并支持 `LWPOLYLINE` 凸度圆弧与 `SPLINE` de Boor 求值。
  2. **块内 0 层继承**：门块 `D10/D15/D18`、窗块 `C1000/C1400` 内部图元画在 0 层，按 CAD 规范自动继承 `INSERT` 所在图层（`A_DOOR` / `chan-window`）。
  3. **窗间墙/门垛测厚与门弧镜像修正**：真实 CAD 墙线在洞口的断开处无法测厚，改为在洞口两侧墙垛测量；CAD→世界坐标（`Z = -Y`）转换时对门弧角度同步取反，并排除偏置门框线对门扇开向的干扰。
  4. **大跨度导演自适应**：相机远裁剪面与雾效随跨度自动扩展；入口从“推拉门 + 主入口双扇门”中按居中/朝南/室内无碰撞评分选出；无文字标注时自动以最大茶桌/餐桌作为第三镜头视觉中心；门扇在镜头 2 起步时提前开启避免穿模。

### 3. 浏览器交互预览

```bash
npm run serve
# 打开 http://127.0.0.1:5173/
```

支持拖动旋转、滚轮缩放、播放漫游影片、拖动时间轴、切换日/夜与门扇开合（按 `H` 隐藏界面，`Space` 切换日夜）。

### 4. 升级写实电影感渲染（两条路径）

#### 路径 A：本地 PBR 电影感渲染（完全离线、免费）

在保留白模几何与运镜的基础上，渲染器已内置程序化 PBR 材质（橡木地板、矿物涂料墙面、洞石/大理石台面、亚麻软包）、圆角软包家具、室内吊顶、装饰画、纱帘、绿植与昼夜渐变天穹，配合 AgX 电影级色调映射、GTAO 环境光遮蔽、微光晕（Bloom）与暗角调色：

```bash
npm run render:cinematic
# 输出 output/cad_to_movie_cinematic.mp4（1920x1080 @ 24fps，13.5s）
# 导出 3 个分镜的精确首/尾帧（供 AI 图生视频或人工修图使用）：
npm run keyframes   # 输出 output/keyframes/shot{1,2,3}_{start,end}.png
```

#### 路径 B：Blender Cycles 离线写实渲染（最小原型）

保留同一套 `scene.json` 几何与导演时间线，通过 GLB + JSON 将指定帧交给 Blender Cycles 做路径追踪渲染（全局光照、真实玻璃透射、柔和阴影、OpenImageDenoise 降噪；macOS 自动尝试 Metal GPU）：

```bash
# 需安装 Blender 5.x（macOS: brew install --cask blender，或设置 BLENDER_PATH）
npm run render:cycles
# 默认渲染镜头 2 的 t=6.1s（1280x720, 64 samples）
# 自定义：node scripts/render_cycles.mjs --time 8.75 --width 1920 --height 1080 --samples 128 --save-blend
# 输出：output/blender/cycles_keyframe.png、prototype.blend（可选）、comparison.png（左 Three.js / 右 Cycles）
```

也可仅导出供 Blender 使用的中间文件：`npm run export:blender -- --time 6.1`。

**原型实测（Blender 5.3.1 + Apple M4 Max Metal GPU）**：
- 镜头 2 午后客厅（`t=6.1s`，1280×720 @ 64 采样 + OpenImageDenoise）：纯渲染 **13.9s**，端到端 17.6s。
- 镜头 1 鸟瞰（`t=2.0s`）：5.8s；镜头 3 黄昏餐厅（`t=11.2s`）：14.7s。脚本会检测 GLB 中是否包含吊顶网格，自动切换露天/室内曝光档位。
- **物理光照要点**：阳台上方有 1.5m 深挑檐，推拉门高 2.4m、吊顶高 2.8m，只有太阳高度角低于约 14° 时直射光才能穿过门洞进入客厅。因此导演时间线已将午后太阳设为低角度金色阳光（13° → 黄昏 5°），Cycles 与 Three.js 共享同一太阳方位；Cycles 侧使用建筑可视化常用的 `Light Path → Is Shadow Ray → Transparent` 玻璃阴影透射，避免关闭焦散时室内死黑。排查遮挡可用 `--debug-sun-only` 单独输出太阳直射通道。

#### 路径 B+：Cycles 整楼全片逐帧渲染

把整条时间线（324 帧）交给 Cycles 逐帧渲染，输出与 Three.js 影片同规格的 720p/1080p 成片：

```bash
node scripts/render_cycles_film.mjs --scene output/hotel_full/scene.json \
  --out output/hotel_full/cycles_film/film.mp4 \
  --width 1280 --height 720 --samples 64
# 1080p 升级：--width 1920 --height 1080（约 2.3 倍耗时）
# 断点续渲：已渲染的帧 PNG 会自动跳过，重跑同名命令即可续传
# 烟雾测试指定帧：--frames 50,151,302（只渲这些帧号，跳过 MP4 合成）
```

流程：`export_blender_film.mjs` 用 Three.js 把 GLB 几何导出一次（t=13.3，门全开、吊顶可见、黄昏吊灯发光），并导出 324 帧逐帧相机/太阳/天空/室内灯强度到 `timeline.json` → `blender/render_cycles_film.py` 在**单次 Blender 无头进程**内导入 GLB 后逐帧渲染 PNG（`use_persistent_data` 复用 BVH/降噪缓存）→ FFmpeg 合成 MP4。

**多层整楼适配要点（实测验证）**：
- **室内灯必须取世界坐标**：灯是各层 story group 的子节点，`light.position` 为层内局部坐标，多层时漏掉各层 `st.z` 竖向偏移会全部错位；导出时用 `getWorldPosition()`。
- **环境光与可见天空解耦**（`Light Path` 节点）：Cycles 的环境光**物理正确会被雨棚/墙体遮挡**，而 Three.js 的 hemi/amb 环境光**不被遮挡**。整楼入口门廊（雨棚 y=3.8 盖到 z≈31）与大堂深处几乎收不到环境光，直接映射会整段死黑（22–28% 纯黑）。修复：相机/镜面/透射射线用弱背景（天空不过曝），间接光射线用 `env-scale` 放大的强背景补光。
- **分镜头曝光**：4.2s / 8.8s 是硬切（相机瞬移），可分别配曝光——鸟瞰 −0.7（压白墙过曝）、入口/大堂 +1.8（深遮挡提亮）、黄昏 +0.5。逐帧曝光由时间线 `t` 判定。
- **物理 GI 差异**：Cycles 成片的大堂会比 Three.js 版本更沉（真实 GI 无环境遮挡补偿），这是光线追踪的诚实表现，属预期。

#### 路径 C：阿里云百炼 AI 照片级写实化（可选，需已开通媒体生成权益）

通过 `bl` CLI 将 6 张分镜边界帧送入图生图模型（`qwen-image-3.0-pro` / `wan2.7-image`）转为照片级效果图，再用首尾帧图生视频（默认 `wan3.0-video`）生成 3 段 1080P 写实运镜，最后由 FFmpeg 精确对齐 324 帧合成：

```bash
# 确保 bl 已登录且当前 Profile 已开通图像/视频生成模型权益
bl auth status
npm run realistic
# 或指定模型：IMAGE_MODEL=wan2.7-image VIDEO_MODEL=wan3.0-video npm run realistic
# 输出：output/cad_to_movie_realistic.mp4（含模型原生环境音或 --bgm 背景音乐）
```

> **计费与排错提示**：`generate_realistic.sh` 默认所有生成请求均带 `--watermark false`（不修改全局配置），且不会自动添加 `--yes`。若调用返回 `403 AccessDenied.Unpurchased`，表示当前 API Key / Token Plan 尚未开通对应图像或视频模型权益（或订阅已过期），任务不会创建也不会扣费；请前往[百炼控制台 · 我的订阅](https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan)确认套餐状态，或运行 `bl auth login --oauth` / 配置已开通按量计费的 API Key 后重试（可用 `bash scripts/generate_realistic.sh --assemble-only` 在镜头已生成时仅重新合成）。

#### 路径 D：全本地 AI 写实化（Flux.1-dev + Wan2.2，零 API 费用）

不依赖任何云端服务，在本地 ComfyUI（RTX 4090 D 24GB 实测，Windows + torch 2.10.0+cu128 + ComfyUI v0.3.77）上将白模关键帧转为照片级帧，再图生视频，最后合成 30 秒写实影片：

```bash
# 第 0 步：部署 ComfyUI 与模型（8 个模型文件，见 MIGRATION_WINDOWS.md §3.2，国内用 ModelScope 下载）
#   ~/ComfyUI/.venv  + models/{diffusion_models,clip,vae,controlnet,text_encoders} 等

# 第 1 步：从 scene.json 导出 6 个分镜的白模底图 + 深度图（无头 Chrome 渲染）
npm run realistic:export
# 输出 output/photoreal/frames/shot{1..6}.png + shot{1..6}_depth.png

# 第 2 步：Flux ControlNet(深度锁几何) 图生图，6 帧写实化（约 1 分钟/帧）
npm run realistic:frames
# 输出 output/photoreal/realistic/shot{1..6}.png；可用 --only 2 --seed 2024 单帧重抽

# 第 3 步：Wan2.2 TI2V-5B 图生视频，6 段 × 5 秒（每段约 3 分钟）
npm run realistic:animate
# 输出 output/photoreal/clips/shot{1..6}.mp4；单段重跑：先删旧 mp4 再 --shot N

# 第 4 步：拼接成片
npm run realistic:assemble
# 输出 output/photoreal/film_realistic.mp4（30.25s / 1280x704 / h264 / 12MB）
```

**Flux 写实化关键配方**（踩坑后确认，细节见 MIGRATION_WINDOWS.md §7）：
- **必须用 `ModelSamplingFlux`**（shift 3.4）——Flux 是 10000 时间步尺度，误用 `ModelSamplingSD3`（1000 倍率）会输出整屏绿色棋盘噪声。
- **深度 ControlNet 必须反转极性**（近暗远亮 → 用 `ImageOps.invert` 生成 `_depth_inv.png`），strength 0.45；正接极性 ≥0.5 会出现整版雕刻/排线伪影。
- **denoise = 1.0**：img2img 初始图完全加噪 = 由提示词驱动的 txt2img，深度图只通过 ControlNet 锁构图；denoise < 1.0 会退化成"实体比例模型"质感。
- Flux 爱生成乱码字招牌：提示词禁用 + 换 seed 为主，顽固残留可用 PIL 按行均值 donor 纹理 + 高斯模糊局部修补。

**Wan2.2 图生视频关键配方**（照抄 ComfyUI 内置模板 `video_wan2_2_5B_ti2v.json`）：
- latent 节点用 `Wan22ImageToVideoLatent`（喂 VAE/宽高/帧数 + `start_image`），不要用 2.1 时代的 `WanImageToVideo`。
- 采样器 `uni_pc` + 调度器 `simple`（`dpmpp_2m/karras` 在此工作流上既是垃圾输出又慢 50 倍：79s/it vs 1.6s/it）；`ModelSamplingSD3` shift 8；20 步、cfg 5；fp16 权重即可。
- `SaveVideo` 节点必须显式给 `format: 'mp4', codec: 'h264'`。

**环境注意事项**：
- pip 报"拒绝访问"多为 ComfyUI 正在运行占用 DLL 文件锁，先按 PID 结束 python.exe 再装；装坏后用 `rm -rf .venv/Lib/site-packages/torch*` 清干净重装。
- `node xxx | tail` 管道会吞掉子进程退出码，排查时务必裸跑。
- 中文路径陷阱：`spawnSync('uv', ['run','python',...])` 取 ffmpeg 路径时，中文 Windows 下 Python 按 GBK 输出、Node 按 UTF-8 解码会得到 U+FFFD 乱码路径导致 spawn ENOENT 静默失败——已修复（`scripts/ffmpeg.mjs` 设 `PYTHONIOENCODING=utf-8`）。

**实测（Windows / RTX 4090 D）**：6 帧 Flux 写实化约 6 分钟；6 段 Wan 视频共 19.3 分钟（193s/段，1.6s/it × 20 步 × 81 帧）；成片 30.25s。

---

## 四、默认建筑参数与当前边界

| 项目 | 默认规则 | 说明 |
| :--- | :--- | :--- |
| 坐标与单位 | 自动读取 `$INSUNITS`，未声明时按图幅跨度推断 mm/m | 内部统一为米，原点平移到户型中心 |
| 墙体 | 5cm 栅格 + 15cm 形态学闭运算 | 自动弥合 ≤20cm 的制图断点，保留 ≥70cm 真实门洞 |
| 平开窗 | 窗台高 `0.9m`，窗顶高 `2.4m` | 在窗洞两侧窗间墙上实测墙厚 |
| 客厅推拉门 | 窗宽 `≥ 3.0m` 自动识别为通高推拉门（`sill=0`） | 左扇滑开 50% 轨距，镜头从净空通道进入 |
| 平开门 | 门高 `2.1m`，由门弧半径（`0.45~1.6m`）与紧贴门轴的门扇线解算铰链和开向 | 支持双扇对开门，自动排除柜门/洁具小弧与偏置门框线 |
| 运镜 | 13.5s 三镜头：轴测环绕 → 1.6m 人视入门 → 茶歇/餐厅走道推进 + 日暮过渡 | 自动评分选择居中朝南入口，无标注时取最大茶桌/餐桌，雾效与远裁剪面随跨度缩放 |

**已知边界（后续可扩展方向）**：
1. **建筑类型**：当前针对**单层平层 / 单层别墅**优化；复式与多层需按共同基准点逐层导出 DXF 后做竖向堆叠与楼梯生成。
2. **复杂构件**：弧形墙、旋转楼梯、坡屋顶目前按平面轮廓简化处理；家具按 CAD 闭合轮廓提取为白模体块。
3. **真实感升级**：本地已支持程序化 PBR 材质、软包家具与电影级后期；若需照片级写实影片，可选云端 `npm run realistic`（百炼图生图 + 首尾帧生视频），或全本地路径 D（Flux + Wan2.2，零 API 费用，见上文），或将 `scene.json` 导出为 glTF/OBJ 接入 Blender Cycles 离线渲染。

> **免责声明**：本系统输出的三维模型、静帧与视频均为方案表现材料（非权威成果），不作为施工尺寸、材料用量或结构/消防合规依据。
