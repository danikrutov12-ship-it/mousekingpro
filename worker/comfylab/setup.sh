#!/bin/bash
# Установка ComfyUI-лаборатории на сетевой диск (один раз; повторный запуск безопасен — скачанное не качается заново).
# Запускается во временном поде с диском в /runpod-volume (образ runpod/worker-comfyui:5.10.0-base).
# Файлы лаборатории (start.sh, proxy.py, extra_model_paths.yaml, воркфлоу) программа кладёт на диск через S3.
set -x
V=/runpod-volume
L=$V/comfylab
PY=/opt/venv/bin/python
mkdir -p $L/custom_nodes $L/user/default/workflows $V/models/unet $V/models/clip $V/models/loras

# остатки удалённого «Фейсвапа» (ReActor) — по просьбе владельца
rm -rf $V/models/hyperswap $V/models/reactor $V/models/reswapper $V/models/facerestore_models $V/models/insightface

# узлы ComfyUI из воркфлоу владельца — зафиксированные версии
node() {  # repo commit folder
  d="$L/custom_nodes/$3"
  [ -d "$d/.git" ] || { rm -rf "$d"; git clone -q "https://github.com/$1.git" "$d"; }
  git -C "$d" fetch -q origin && git -C "$d" checkout -q "$2" && git -C "$d" log -1 --format="$3: %h %cs"
}
node lbouaraba/comfyui-krea2edit 13ef60f20828949becada815d3cbc371eb5ccaab comfyui-krea2edit
node BigStationW/Comfyui-AD-Image-Concatenation-Advanced a5c09c8a893032dc4a3a3d5ff32fbd195883fbda Comfyui-AD-Image-Concatenation-Advanced
node BigStationW/ComfyUi-Scale-Image-to-Total-Pixels-Advanced 6888b7e6fcdb0e483f217648d0d4b0e0c22a72ba ComfyUi-Scale-Image-to-Total-Pixels-Advanced
node rgthree/rgthree-comfy bc48c6aaeca87bedbc14245d89f9bc6be37a630e rgthree-comfy
node HenkDz/nd-super-nodes 83dba34bb8a175b4b84e72afa10f8416bd282229 nd-super-nodes
# официальный пример Identity Edit от автора узлов — в меню воркфлоу
cp -f "$L/custom_nodes/comfyui-krea2edit/workflows/krea2_identity_edit.json" "$L/user/default/workflows/06 Krea2 Identity Edit — пример автора узлов.json"

# модели: полная Krea 2 Turbo и энкодер (bf16), LoRA правки по образцу (identity / general edit)
$PY - <<'EOF'
import os, sys, time, urllib.request
V = '/runpod-volume/models'
K2 = 'https://huggingface.co/Comfy-Org/Krea2/resolve/main'
IE = 'https://huggingface.co/conradlocke/krea2-identity-edit/resolve/f33b26291c640e8ec50b0da420bfee3c9a660daa'
files = [
    ('unet', 'krea2_turbo_bf16.safetensors', f'{K2}/diffusion_models/krea2_turbo_bf16.safetensors'),
    ('clip', 'qwen3vl_4b_bf16.safetensors', f'{K2}/text_encoders/qwen3vl_4b_bf16.safetensors'),
    ('loras', 'krea2_identity_edit_v2.safetensors', f'{IE}/krea2_identity_edit_v2.safetensors'),
    ('loras', 'krea2_general_edit_v2.safetensors', f'{IE}/krea2_general_edit_v2.safetensors'),
    ('loras', 'krea2_identity_edit_v1_1.safetensors', f'{IE}/krea2_identity_edit_v1_1.safetensors'),
]
def size_of(url):
    r = urllib.request.urlopen(urllib.request.Request(url, method='HEAD', headers={'User-Agent': 'mkp-setup'}), timeout=60)
    return int(r.headers['Content-Length'])
for d, n, url in files:
    dst = f'{V}/{d}/{n}'
    sz = size_of(url)
    if os.path.exists(dst) and os.path.getsize(dst) == sz:
        print('есть', n, flush=True); continue
    part = dst + '.part'
    for attempt in range(6):
        try:
            have = os.path.getsize(part) if os.path.exists(part) else 0
            hdr = {'User-Agent': 'mkp-setup', **({'Range': f'bytes={have}-'} if have else {})}
            with urllib.request.urlopen(urllib.request.Request(url, headers=hdr), timeout=120) as r, open(part, 'ab' if have else 'wb') as out:
                done, last = have, time.time()
                while True:
                    b = r.read(16 << 20)
                    if not b: break
                    out.write(b); done += len(b)
                    if time.time() - last > 30:
                        print(n, f'{done / sz * 100:.0f}%', flush=True); last = time.time()
            if os.path.getsize(part) != sz: raise Exception(f'размер {os.path.getsize(part)} != {sz}')
            os.rename(part, dst); print('готово', n, flush=True); break
        except Exception as e:
            print('повтор', attempt + 1, n, e, flush=True); time.sleep(10)
    else:
        sys.exit(1)
EOF
ls -la $V/models/unet $V/models/clip $V/models/loras
du -sh $V/models $V/comfylab $V/seedvr2 2>/dev/null
echo SETUP_OK
