#!/bin/bash
# ComfyUI-лаборатория: под RunPod с полным интерфейсом ComfyUI на сетевом диске владельца.
# Запускает программа (desktop/src/main/comfylab.ts) в образе runpod/worker-comfyui:5.10.0-base, диск — /runpod-volume.
# Всё постоянное лежит на диске в /runpod-volume/comfylab:
#   custom_nodes/ — узлы (свои и поставленные через интерфейс), pylib/ — их Python-пакеты,
#   user/ — воркфлоу и настройки ComfyUI, output/ — результаты, input/ — загруженные картинки, logs/.
# Модели — общие с «Картинкой Pro»: /runpod-volume/models (unet, clip, vae, loras, …).
# Наружу смотрит только proxy.py (порт 8000): вход по ключу, автовыключение при простое.
L=/runpod-volume/comfylab
PY=/opt/venv/bin/python
mkdir -p $L/custom_nodes $L/pylib $L/user $L/output $L/input $L/logs
exec > >(tee -a "$L/logs/start-$(date +%Y%m%d-%H%M%S).log") 2>&1
echo "старт $(date)"; nvidia-smi --query-gpu=name,memory.total --format=csv,noheader

# пакеты узлов и SeedVR2 — с диска (после пакетов образа, чтобы не подменять torch/numpy)
SITE=$($PY -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')
printf '%s\n%s\n' "$L/pylib" /runpod-volume/seedvr2/pylib > "$SITE/zz-comfylab.pth"

# пакеты для узлов, у которых их ещё нет (новый узел — один раз): только недостающие, версии образа не меняем
$PY -m pip freeze 2>/dev/null | grep -vE '^(-e |.* @ )' > /tmp/cons.txt
for req in "$L"/custom_nodes/*/requirements.txt; do
  [ -f "$req" ] || continue
  stamp="$L/pylib/.req-$(md5sum "$req" | cut -c1-12)"
  [ -f "$stamp" ] && continue
  echo "пакеты для $(basename "$(dirname "$req")")"
  grep -viE '^\s*(torch|torchvision|torchaudio|numpy|opencv-python)\b' "$req" | grep -vE '^\s*(#|$|-)' > /tmp/req.txt
  # сначала с версиями образа; если не сходится — без них (пакеты образа всё равно важнее: pylib в конце sys.path)
  if [ -s /tmp/req.txt ] && { $PY -m pip install --dry-run --quiet --report /tmp/r.json -r /tmp/req.txt -c /tmp/cons.txt ||
       $PY -m pip install --dry-run --quiet --report /tmp/r.json -r /tmp/req.txt; }; then
    $PY - <<'EOF' > /tmp/missing.txt
import json
for i in json.load(open('/tmp/r.json')).get('install', []):
    m = i['metadata']
    if m['name'].lower() not in ('torch', 'torchvision', 'torchaudio', 'numpy'):
        print(f"{m['name']}=={m['version']}")
EOF
    [ -s /tmp/missing.txt ] && $PY -m pip install --quiet --no-deps --target "$L/pylib" -r /tmp/missing.txt
  fi
  touch "$stamp"
done

# SeedVR2 (апскейл) — тот же узел и модели, что у воркера апскейла (worker/upscale)
ln -sfn /runpod-volume/seedvr2/node /comfyui/custom_nodes/ComfyUI-SeedVR2_VideoUpscaler
rm -rf /comfyui/models/SEEDVR2 && ln -sfn /runpod-volume/models/SEEDVR2 /comfyui/models/SEEDVR2
# детектор лиц и SAM для Impact Pack (узлы ищут их только в папке моделей ComfyUI)
for d in ultralytics sams; do rm -rf /comfyui/models/$d && ln -sfn /runpod-volume/models/$d /comfyui/models/$d; done

cd /comfyui
$PY main.py --listen 127.0.0.1 --port 8188 --disable-auto-launch \
  --extra-model-paths-config "$L/extra_model_paths.yaml" \
  --user-directory "$L/user" --output-directory "$L/output" --input-directory "$L/input" &
exec $PY "$L/proxy.py"
