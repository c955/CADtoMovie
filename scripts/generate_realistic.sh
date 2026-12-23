#!/usr/bin/env bash
# CADtoMovie · 白模 → 写实电影感影片（阿里云百炼图生图 + 首尾帧图生视频）
#
# 前置条件：
#   1. 已安装并登录 bailian-cli（bl auth status），当前 Profile 已开通图像与视频生成权益。
#   2. 已执行 npm install 与 uv sync（或系统可用 ffmpeg）。
#
# 用法：
#   bash scripts/generate_realistic.sh
#   IMAGE_MODEL=qwen-image-3.0-pro VIDEO_MODEL=wan3.0-video bash scripts/generate_realistic.sh
#   bash scripts/generate_realistic.sh --assemble-only   # 已有 3 段镜头时仅重新合成
#
# 环境变量：
#   IMAGE_MODEL  图生图模型（默认 qwen-image-3.0-pro，可改 wan2.7-image）
#   VIDEO_MODEL  视频模型（默认 wan3.0-video，支持首尾帧锁定运镜；若用 happyhorse-1.1-i2v 则仅传首帧）
#   BAILIAN_PROFILE  可选，指定 bl 配置 Profile 名称

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export BAILIAN_CALLER_TYPE=script
export BAILIAN_CALLER_NAME=claude-code

IMAGE_MODEL="${IMAGE_MODEL:-qwen-image-3.0-pro}"
VIDEO_MODEL="${VIDEO_MODEL:-wan3.0-video}"
PROFILE_ARGS=()
if [[ -n "${BAILIAN_PROFILE:-}" ]]; then
  PROFILE_ARGS=(--config "$BAILIAN_PROFILE")
fi

KF_DIR="$ROOT/output/keyframes"
REAL_DIR="$ROOT/output/photoreal"
REAL_KF="$REAL_DIR/keyframes"
CLIPS_DIR="$REAL_DIR/clips"
mkdir -p "$REAL_KF" "$CLIPS_DIR"

if [[ "${1:-}" != "--assemble-only" ]]; then
  echo "[1/4] 渲染 PBR 场景分镜首尾关键帧（1920x1080）…"
  node scripts/render_movie.mjs --keyframes

  STYLE="Photorealistic architectural photography of a high-end Scandinavian-Japandi apartment, warm natural oak plank flooring, off-white mineral plaster walls, marble and walnut furniture, oatmeal linen upholstery with terracotta and sage green accents, black metal frames, cinematic color grading, ultra-detailed PBR textures, no people, no text, no watermark."

  edit_kf() {
    local name="$1"
    local desc="$2"
    echo "      → 写实化关键帧: ${name}"
    bl image edit "${PROFILE_ARGS[@]}" \
      --model "$IMAGE_MODEL" \
      --image "$KF_DIR/${name}.png" \
      --prompt "Transform this 3D architectural render into a photorealistic photograph. Strictly preserve the exact camera angle, perspective, wall layout, window/door positions, and furniture placement of the input image. ${desc} ${STYLE}" \
      --size "1920*1080" \
      --watermark false \
      --seed 42 \
      --out-dir "$REAL_KF" \
      --out-prefix "$name"
    # 统一文件名为 <name>.png（兼容 CLI 自动追加序号的情况）
    if [[ ! -f "$REAL_KF/${name}.png" ]]; then
      local found
      found="$(find "$REAL_KF" -maxdepth 1 -name "${name}*.png" -o -name "${name}*.jpg" -o -name "${name}*.jpeg" -o -name "${name}*.webp" | sort | tail -n 1)"
      if [[ -z "$found" ]]; then
        echo "[ERROR] 未找到 ${name} 的写实化输出图片" >&2
        exit 1
      fi
      cp "$found" "$REAL_KF/${name}.png"
    fi
  }

  echo "[2/4] 调用 bl image edit 写实化 6 张分镜边界帧…"
  edit_kf "shot1_start" "Aerial cutaway view of the apartment without ceiling in warm late-afternoon sunlight: living room with linen sofa, rug and coffee table on the left, marble dining table and L-shaped oak kitchen in the back, bedrooms on the right, glass-railed balcony in front, soft shadows on landscaped grounds."
  edit_kf "shot1_end"   "Aerial cutaway view of the apartment without ceiling, camera orbited slightly clockwise in warm late-afternoon sunlight: living room with linen sofa on the left, dining and oak kitchen in the back, bedrooms on the right, glass balcony in front, realistic soft shadows."
  edit_kf "shot2_start" "Eye-level 1.6m view from the balcony looking through an open black-framed sliding glass door into the sunlit living room: sheer ivory linen curtain on the left, walnut coffee table in the center, oatmeal linen sofa on the right, marble dining table with black pendant lamps and oak kitchen ahead, golden afternoon light."
  edit_kf "shot2_end"   "Eye-level interior view inside the living room: edge of oatmeal linen sofa on the lower left, marble dining table with oak chairs, ceramic vase with flowers and fruit bowl, two matte black pendant lamps, L-shaped natural oak kitchen cabinets with white quartz countertop and sink under a window, white fridge on the right, warm oak floor."
  edit_kf "shot3_start" "Eye-level view along the central walkway toward the marble dining table with oak chairs, white ceramic vase with flowers and terracotta fruit bowl, two matte black pendant lamps, L-shaped oak kitchen with white quartz counter and black faucet under a window, warm late golden-hour sunlight casting long soft shadows."
  edit_kf "shot3_end"   "Same dining room view at blue-hour dusk: deep blue twilight sky outside the kitchen window, warm amber glow from the two black pendant lamps illuminating the marble dining table, vase and fruit bowl, cozy warm interior lighting contrasting with cool dusk outside, oak cabinets and wood floor."

  echo "[3/4] 调用 bl video generate 生成 3 段 1080P 写实运镜镜头…"
  gen_clip() {
    local shot="$1"
    local motion="$2"
    echo "      → 生成视频镜头: ${shot} (model=${VIDEO_MODEL})"
    local last_args=()
    if [[ "$VIDEO_MODEL" != "happyhorse-1.1-i2v" ]]; then
      last_args=(--last-frame "$REAL_KF/${shot}_end.png")
    fi
    bl video generate "${PROFILE_ARGS[@]}" \
      --model "$VIDEO_MODEL" \
      --image "$REAL_KF/${shot}_start.png" \
      "${last_args[@]}" \
      --prompt "${motion} Maintain exact architectural geometry, furniture positions and material consistency throughout the shot. Smooth stabilized cinematic camera motion, photorealistic lighting, no people, no text, no watermark." \
      --resolution 1080P \
      --ratio 16:9 \
      --duration 5 \
      --watermark false \
      --download "$CLIPS_DIR/${shot}.mp4"
  }

  gen_clip "shot1" "Slow, smooth telephoto aerial orbit around the sunlit apartment cutaway, subtle parallax revealing the interior layout, gentle warm afternoon light."
  gen_clip "shot2" "Smooth first-person camera dolly forward from the balcony through the open sliding glass door into the living room, gently panning left to reveal the linen sofa and coffee table before settling on the dining room and kitchen."
  gen_clip "shot3" "Slow cinematic dolly forward along the central walkway toward the marble dining table and kitchen window as late golden-hour sunlight gradually transitions into warm blue-hour dusk and the black pendant lamps glow warmly."
fi

echo "[4/4] 使用 FFmpeg 合成最终写实电影感影片…"
node scripts/assemble_realistic.mjs --out output/cad_to_movie_realistic.mp4
