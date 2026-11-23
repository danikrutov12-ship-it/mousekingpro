"""Готовит воркфлоу владельца для ComfyUI-лаборатории (результат — worker/comfylab/workflows/*.json).

Что меняется (максимум качества на RTX PRO 6000 96 ГБ и только те файлы, что есть на диске RunPod):
  • Krea 2 и её текстовый энкодер — полные версии bf16; VAE — qwen_image_vae (под любым именем в исходнике);
  • чужие LoRA (персонажи автора) — пустые и выключены (bypass): свои выбираются в интерфейсе;
    служебная krea2_identity_edit — новая v2 (рекомендует автор узлов; v1.1 тоже лежит на диске);
  • ускорители, которые чуть портят картинку (CacheDiT, SageAttention), и узлы с тяжёлыми зависимостями
    (easy-use: чистка памяти; vrgamedevgirl: резкость и зерно) — убраны, провода соединены напрямую,
    резкость — встроенный ImageSharpen;
  • апскейл SeedVR2 — 7B fp16 (на диске) вместо сжатой Q4.

Запуск: python3 prepare_workflows.py <папка с исходными .json>
Имена файлов — без скобок, запятых и «+»: RunPod S3 хранит такие ключи в закодированном виде.
"""
import json, sys, copy
from pathlib import Path

SRC = Path(sys.argv[1] if len(sys.argv) > 1 else '.')
OUT = Path(__file__).parent / 'workflows'
FILES = {
    'AI_Syndicate_Krea2_Reference_I2I_v1.json': '01 Krea2 — по образцу I2I.json',
    'AI_Syndicate_Krea2_T2I_v1.json': '02 Krea2 — по тексту T2I 4 LoRA.json',
    'KREA2_for_testing_LoRA.json': '03 Krea2 — проверка своей LoRA.json',
    'Krea2-simple-workflow.json': '04 Krea2 — простой.json',
    'Krea2-Edit-LoRA-Upscale .json': '05 Krea2 Edit — 2 фото и апскейл SeedVR2.json',
}
UNET, CLIP, VAE = 'krea2_turbo_bf16.safetensors', 'qwen3vl_4b_bf16.safetensors', 'qwen_image_vae.safetensors'
IDENTITY = 'krea2_identity_edit_v2.safetensors'
PASSTHROUGH = {'CacheDiT_Model_Optimizer', 'PathchSageAttentionKJ', 'easy cleanGpuUsed', 'easy clearCacheAll', 'FastFilmGrain'}


def fix(wf: dict) -> dict:
    wf = copy.deepcopy(wf)
    nodes = {n['id']: n for n in wf['nodes']}
    links = {l[0]: l for l in wf['links']}

    def drop_link(lid):
        l = links.pop(lid, None)
        if not l:
            return
        src = nodes.get(l[1])
        if src:
            for o in src.get('outputs', []):
                if o.get('links') and lid in o['links']:
                    o['links'].remove(lid)
        dst = nodes.get(l[3])
        if dst:
            for i in dst.get('inputs', []):
                if i.get('link') == lid:
                    i['link'] = None

    # узлы-«прокладки»: вход напрямую к получателям выхода
    for n in [n for n in wf['nodes'] if n['type'] in PASSTHROUGH]:
        inp = next((i['link'] for i in n.get('inputs', []) if i.get('link') is not None and i.get('type') not in ('BOOLEAN', 'INT', 'FLOAT', 'COMBO', 'STRING')), None)
        src = links.get(inp)
        outs = [lid for o in n.get('outputs', []) for lid in (o.get('links') or [])]
        for lid in outs:
            l = links.get(lid)
            if not l:
                continue
            if src and l[3] in nodes:
                l[1], l[2] = src[1], src[2]
                nodes[src[1]]['outputs'][src[2]].setdefault('links', []).append(lid)
            else:
                drop_link(lid)
        for i in n.get('inputs', []):
            if i.get('link') is not None:
                drop_link(i['link'])
        del nodes[n['id']]
    # ссылки на несуществующие узлы
    for lid, l in list(links.items()):
        if l[1] not in nodes or l[3] not in nodes:
            drop_link(lid)

    for n in nodes.values():
        t, w = n['type'], n.get('widgets_values')
        if t == 'UNETLoader' and w and str(w[0]).startswith('krea2'):
            w[0] = UNET
        elif t == 'CLIPLoader' and w and str(w[0]).startswith('qwen3vl'):
            w[0] = CLIP
        elif t == 'VAELoader' and w:
            w[0] = VAE
        elif t in ('LoraLoader', 'LoraLoaderModelOnly') and w:
            if 'identity_edit' in str(w[0]):
                w[0] = IDENTITY
            else:
                w[0] = ''
                n['mode'] = 4  # выключен, пока не выбрана своя LoRA
        elif t == 'NdSuperLoraLoader':
            n['widgets_values'] = ['[]']
            n.pop('customWidgets', None)
        elif t == 'SeedVR2LoadDiTModel' and w:
            w[0] = 'seedvr2_ema_7b_fp16.safetensors'
        elif t == 'FastUnsharpSharpen':
            # встроенная резкость вместо узла с тяжёлыми зависимостями: radius, sigma, alpha
            n['type'] = 'ImageSharpen'
            n['title'] = 'Резкость'
            n['widgets_values'] = [1, 1.0, 0.5]
            n['properties'] = {'Node name for S&R': 'ImageSharpen', 'cnr_id': 'comfy-core'}
            for i in n.get('inputs', []):
                if i.get('type') == 'IMAGE':
                    i['name'] = 'image'
            n['inputs'] = [i for i in n['inputs'] if i.get('type') == 'IMAGE']

    wf['nodes'] = list(nodes.values())
    wf['links'] = list(links.values())
    return wf


def main():
    OUT.mkdir(exist_ok=True)
    for src, dst in FILES.items():
        wf = fix(json.loads((SRC / src).read_text(encoding='utf-8')))
        (OUT / dst).write_text(json.dumps(wf, ensure_ascii=False, indent=1), encoding='utf-8')
        print(dst, len(wf['nodes']), 'узлов', sorted({n['type'] for n in wf['nodes']} & (PASSTHROUGH | {'FastUnsharpSharpen'})) or '')


if __name__ == '__main__':
    main()
