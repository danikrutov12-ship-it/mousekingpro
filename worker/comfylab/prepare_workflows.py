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
    'wf.txt': '07 GonzaLomo Krea2 — Donut апскейл и лицо.json',
}
GONZA = 'gonzalomoKrea2_v40.safetensors'
# стартовый промпт вместо промптов из исходника (в стиле подписей своих LoRA: «the subject»)
PROMPT = ('Waist-up portrait of the subject standing by a window in a cozy apartment, wearing a light knit sweater, '
          'soft natural daylight, candid smartphone photo, natural skin texture with visible pores, shallow depth of field.')
NEGATIVE = ('child, teen, underage, extra limbs, extra fingers, deformed hands, bad anatomy, extra people, '
            'watermark, text, logo, illustration, anime, cartoon')
# узлы-«стоки» без выходов, которые только чистят память (comfyui_layerstyle — тяжёлые зависимости): убрать
SINKS = {'LayerUtility: PurgeVRAM'}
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
    for n in wf['nodes']:
        fix_node(n)
    drop_lora_primitives(wf)
    for sg in wf.get('definitions', {}).get('subgraphs', []):
        drop_sinks(sg)
        for n in sg['nodes']:
            fix_node(n)
    seed_control(wf)
    return wf


CONTROL = {'fixed', 'increment', 'decrement', 'randomize'}


def seed_control(wf):
    """Узлы-подграфы: ComfyUI лаборатории ставит после виджета seed ещё «control after generate», а более новый
    интерфейс, в котором сохранён воркфлоу, — нет. Без этого значения съезжают на одно поле (NaN, неверный sampler)."""
    ids = {g['id'] for g in wf.get('definitions', {}).get('subgraphs', [])}
    nodes = list(wf['nodes']) + [n for g in wf.get('definitions', {}).get('subgraphs', []) for n in g['nodes']]
    for n in nodes:
        w = n.get('widgets_values')
        first = next((i['name'] for i in n.get('inputs', []) if i.get('widget')), None)
        if n['type'] in ids and isinstance(w, list) and w and first == 'seed' and (len(w) < 2 or w[1] not in CONTROL):
            w.insert(1, 'randomize')


def fix_node(n):
    """Правила воркфлоу 07 (узлы Donut, подграфы): модель, LoRA, промпты, отсутствующие файлы."""
    t, w = n['type'], n.get('widgets_values')
    if not isinstance(w, list):
        return
    if t == 'UNETLoader' and w and 'gonzalomo' in str(w[0]).lower():
        w[0] = GONZA
    elif t == 'DonutLoRAStack':
        # [model_type, civitai_lookup, затем по 7 полей на слот: switch, lora_name, model_w, clip_w, preset, vector, panel]
        for i in range(2, len(w) - 6, 7):
            w[i], w[i + 1], w[i + 2], w[i + 3] = 'Off', 'None', 1, 1
        n.pop('widgets_values_named', None)
        n.get('properties', {}).pop('lora_hashes', None)
    elif t == 'PixaromaText' and w:
        w[0] = NEGATIVE if 'negative' in n.get('title', '').lower() else PROMPT
    elif t == 'Display Any (rgthree)':
        n['widgets_values'] = ['']
    elif t == 'ZEngineer' and len(w) > 1:
        w[0], w[1] = '', ''  # переписчик промптов (нужен Ollama, на поде нет) — выключен
    elif t == 'Power Lora Loader (rgthree)':
        n['widgets_values'] = [x for x in w if not (isinstance(x, dict) and 'lora' in x)]
    elif t == 'DonutFaceDetailer':
        n['mode'] = 0  # детализация лица (YOLO + SAM) — включена
    if 'widgets_values_named' in n:
        n.pop('widgets_values_named')


def drop_lora_primitives(wf):
    """Ползунки, управляющие силой чужих LoRA в DonutLoRAStack (например «Age»), — убрать: сила задаётся в слоте."""
    nodes = {n['id']: n for n in wf['nodes']}
    for n in list(wf['nodes']):
        if n['type'] != 'PrimitiveNode':
            continue
        outs = [lid for o in n.get('outputs', []) for lid in (o.get('links') or [])]
        targets = [l for l in wf['links'] if l[0] in outs]
        if targets and all(nodes[l[3]]['type'] == 'DonutLoRAStack' for l in targets):
            for l in targets:
                for i in nodes[l[3]].get('inputs', []):
                    if i.get('link') == l[0]:
                        i['link'] = None
            nodes[l[3]]['inputs'] = [i for i in nodes[l[3]]['inputs'] if i.get('link') is not None or not i.get('widget')]
            wf['links'] = [l for l in wf['links'] if l[0] not in outs]
            wf['nodes'].remove(n)


def drop_sinks(sg):
    """Подграф: убрать узлы-стоки и их провода (у ссылок подграфа формат словарей)."""
    dead = {n['id'] for n in sg['nodes'] if n['type'] in SINKS}
    if not dead:
        return
    gone = {l['id'] for l in sg['links'] if l['target_id'] in dead}
    sg['links'] = [l for l in sg['links'] if l['id'] not in gone]
    sg['nodes'] = [n for n in sg['nodes'] if n['id'] not in dead]
    for n in sg['nodes']:
        for o in n.get('outputs', []):
            if o.get('links'):
                o['links'] = [x for x in o['links'] if x not in gone]
    for i in sg.get('inputs', []):
        i['linkIds'] = [x for x in i.get('linkIds', []) if x not in gone]


def main():
    OUT.mkdir(exist_ok=True)
    for src, dst in FILES.items():
        wf = fix(json.loads((SRC / src).read_text(encoding='utf-8')))
        (OUT / dst).write_text(json.dumps(wf, ensure_ascii=False, indent=1), encoding='utf-8')
        print(dst, len(wf['nodes']), 'узлов', sorted({n['type'] for n in wf['nodes']} & (PASSTHROUGH | {'FastUnsharpSharpen'})) or '')


if __name__ == '__main__':
    main()
