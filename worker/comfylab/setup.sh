#!/bin/bash
# Установка ComfyUI-лаборатории на сетевой диск (один раз; повторный запуск безопасен — скачанное не качается заново).
# Запускается во временном поде с диском в /runpod-volume (образ runpod/worker-comfyui:5.10.0-base).
# Файлы лаборатории (start.sh, proxy.py, extra_model_paths.yaml, воркфлоу) программа кладёт на диск через S3.
set -x
V=/runpod-volume
L=$V/comfylab
PY=/opt/venv/bin/python
mkdir -p $L/custom_nodes $L/user/default/workflows $V/models/unet $V/models/clip $V/models/loras \
  $V/models/ultralytics/bbox $V/models/sams $V/models/upscale_models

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
# для воркфлоу 07 (GonzaLomo: Donut — генерация, тайловый апскейл, детализация лица)
node DonutsDelivery/ComfyUI-DonutNodes 2733815e62c5f7fe8c410316c11e99770ad071f3 ComfyUI-DonutNodes
node ClownsharkBatwing/RES4LYF cb2c312d979b3ab4aaca97a3b70f892f4be554f4 RES4LYF
node ltdrdata/ComfyUI-Impact-Pack 5f5756b76a7ce4a2c82cae6ef1f1e988cab9666d ComfyUI-Impact-Pack
node ltdrdata/ComfyUI-Impact-Subpack 31b729aaa8d5e5c183e2d5b942064a204eec2d34 ComfyUI-Impact-Subpack
node WASasquatch/was-node-suite-comfyui 44aec45c569849f6cb0415e143ecbdc4a19b16ec was-node-suite-comfyui
node Suzie1/ComfyUI_Comfyroll_CustomNodes d78b780ae43fcf8c6b7c6505e6ffb4584281ceca ComfyUI_Comfyroll_CustomNodes
node evanspearman/ComfyMath c01177221c31b8e5fbc062778fc8254aeb541638 ComfyMath
node Derfuu/Derfuu_ComfyUI_ModdedNodes d0905bed31249f2bd0814c67585cf4fe3c77c015 Derfuu_ComfyUI_ModdedNodes
node cubiq/ComfyUI_essentials 9d9f4bedfc9f0321c19faf71855e228c93bd0dc9 ComfyUI_essentials
node kijai/ComfyUI-KJNodes 187868f53a7d9df007dbfe85891dab41453f7933 ComfyUI-KJNodes
node chrisgoringe/cg-use-everywhere 61e7bb9399b5f3cac9b1ff9a1197c5abc45edf21 cg-use-everywhere
node bash-j/mikey_nodes a5aa9cf637c4aa83fb369230e1cd728f4f56a8de mikey_nodes
node shiimizu/ComfyUI-TiledDiffusion a155b1bac39147381aeaa52b9be42e545626a44f ComfyUI-TiledDiffusion
node RamonGuthrie/ComfyUI-RBG-SmartSeedVariance 187da1cbfd80a116cc13389ef22b9978ad01783b ComfyUI-RBG-SmartSeedVariance
node nova452/Rebalance-Pack 53c147c72c2fbd9444765af87118caee81a26d01 Rebalance-Pack
node pixaroma/ComfyUI-Pixaroma f389185cc469a0b6cfaadd5eb3aef55f7c6d6383 ComfyUI-Pixaroma
node BennyDaBall930/ComfyUI-Z-Engineer 07c18b37e36e62b7aeb2aa4ba93570ef46b794db ComfyUI-Z-Engineer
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
    # воркфлоу 07: GonzaLomo Krea2 v4 (дообученная Krea 2, bf16), детектор лиц, SAM, апскейлер Nickelback
    ('unet', 'gonzalomoKrea2_v40.safetensors', 'https://huggingface.co/Infini-Srr/GonzaLomo-Krea2-v4-BF16/resolve/4326bc6d6a9b932a52d2e0db8857c55d337f040b/gonzalomoKrea2_v40.safetensors'),
    ('ultralytics/bbox', 'face_yolov8m.pt', 'https://huggingface.co/Bingsu/adetailer/resolve/53cc19de382014514d9d4038601d261a7faa9b7b/face_yolov8m.pt'),
    ('sams', 'sam_vit_b_01ec64.pth', 'https://dl.fbaipublicfiles.com/segment_anything/sam_vit_b_01ec64.pth'),
    ('upscale_models', '4x_NickelbackFS_72000_G.pth', 'https://huggingface.co/licyk/sd-upscaler-models/resolve/3a2094a57f456c41b79e5a4d196f2222c9940b89/ESRGAN/4x_NickelbackFS_72000_G.pth'),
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
            if have > sz:  # испорченный хвост (например, кончилось место на диске) — качать заново
                os.remove(part); have = 0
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
ls -la $V/models/unet $V/models/clip $V/models/loras $V/models/ultralytics/bbox $V/models/sams $V/models/upscale_models
df -h $V
du -sh $V/models $V/comfylab $V/seedvr2 2>/dev/null
echo SETUP_OK
