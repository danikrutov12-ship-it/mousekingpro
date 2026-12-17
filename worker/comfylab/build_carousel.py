#!/usr/bin/env python3
"""Собирает воркфлоу «08 Карусель» из 07: python3 -I build_carousel.py <object_info.json> <07….json> <куда.json>

object_info.json — ответ ComfyUI /object_info (порядок полей узлов), из 07 берутся настройки Donut-узлов владельца.
"""
import json
import sys

info = json.load(open(sys.argv[1]))
wf07 = json.load(open(sys.argv[2]))
old = {n["id"]: n for n in wf07["nodes"] + [n for g in wf07["definitions"]["subgraphs"] for n in g["nodes"]]}
WIDGET = {"INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"}
nodes, links, ids = [], [], {}


def add(key, cls, pos, size, values=None, title=None, widgets=None, color=None, collapsed=False, **wires):
    """values — значения полей по имени; widgets — готовый список (из 07); wires — вход=(узел, номер выхода)."""
    spec = info[cls]
    ins, vals = [], []
    for part in ("required", "optional"):
        for name in spec["input_order"].get(part, []):
            d = spec["input"][part][name]
            typ, opt = d[0], d[1] if len(d) > 1 else {}
            kind = "COMBO" if isinstance(typ, list) else typ
            is_widget = kind in WIDGET and not opt.get("forceInput")
            if is_widget:
                default = opt.get("default", typ[0] if isinstance(typ, list) and typ else (opt.get("options") or [None])[0])
                vals.append((values or {}).get(name, default))
                if opt.get("control_after_generate") or name in ("seed", "noise_seed"):
                    vals.append("randomize")
            if not is_widget or name in wires:
                ins.append({"name": name, "type": kind, "link": None, **({"widget": {"name": name}} if is_widget else {})})
    unknown = set(wires) - {i["name"] for i in ins}
    assert not unknown, (cls, unknown)
    node = {"id": len(nodes) + 1, "type": cls, "pos": pos, "size": size, "flags": {"collapsed": True} if collapsed else {},
            "order": len(nodes), "mode": 0, "inputs": ins,
            "outputs": [{"name": n, "type": t, "links": []} for n, t in zip(spec["output_name"], spec["output"])],
            "properties": {"Node name for S&R": cls}, "widgets_values": widgets if widgets is not None else vals}
    if title:
        node["title"] = title
    if color:
        node["color"], node["bgcolor"] = color
    ids[key] = node
    nodes.append(node)
    for name, (src, slot) in wires.items():
        s, i = ids[src], next(i for i, x in enumerate(ins) if x["name"] == name)
        lid = len(links) + 1
        links.append([lid, s["id"], slot, node["id"], i, s["outputs"][slot]["type"]])
        s["outputs"][slot]["links"].append(lid)
        ins[i]["link"] = lid


def note(text, pos, size):
    nodes.append({"id": len(nodes) + 1, "type": "MarkdownNote", "pos": pos, "size": size, "flags": {}, "order": len(nodes), "mode": 0,
                  "inputs": [], "outputs": [], "properties": {}, "widgets_values": [text], "color": "#432", "bgcolor": "#653"})


GREEN, BLUE = ("#232", "#353"), ("#223", "#335")
V = lambda i: list(old[i]["widgets_values"])
lora = V(811)
lora[2:6] = ["On", "Polina.safetensors", 1, 1]

# --- 1. то, что меняет владелец
note("""## Как пользоваться
1. **Промт** — кто, где, какой свет. Это главный кадр.
2. **Одежда** — весь образ с обувью, даже то, чего не видно на первом кадре. Меняешь промт — меняй и её.
   **Настройки** — сколько фото (3 / 5 / 8) и формат.
3. **LoRA** — твой персонаж.
4. **Как снято** (внизу настроек): обычный телефон, селфи, вспышка, старый телефон или «как раньше». Слова про свет и камеру добавляются сами — в промте их писать не нужно.
5. **Качество**: сначала «Быстро», понравилось — «Полное».
6. **Run**. Готовое: `Carousel / 001`, `002`…

**Кадры** — список в настройках, одна строка = одно фото:
`название | команда на английском`. `#` в начале строки — пропустить кадр.

**Перевести черновик в полное качество:** перетащи его картинку в окно ComfyUI — вернутся промт и сид. Переключи «Качество» и нажми Run.

**Своё фото вместо первого кадра:** узел «Главный кадр» → «Моё фото», загрузи снимок рядом.""", [-760, 60], [420, 600])
add("prompt", "PrimitiveStringMultiline", [-300, 60], [480, 190], {"value":
    "Waist-up photo of a young woman in her twenties sitting at a table in a cozy coffee shop, wearing an oversized light "
    "blue denim jacket over a white t-shirt, black jeans and white sneakers, big window with daylight on the left, brick wall and green "
    "plants behind her."}, "1. ПРОМТ — главный кадр", color=GREEN)
add("outfit", "PrimitiveStringMultiline", [-300, 300], [480, 110], {"value": "oversized light blue denim jacket, white t-shirt, black jeans, white sneakers"},
    "ОДЕЖДА целиком, с обувью (на английском)", color=GREEN)
add("set", "MKPCarouselSettings", [-300, 460], [480, 600], title="2. НАСТРОЙКИ — сколько, формат, как снято", color=GREEN,
    **{"промт": ("prompt", 0), "одежда": ("outfit", 0)})
add("lora", "DonutLoRAStack", [220, 60], [320, 870], title="3. LoRA персонажа", widgets=lora, color=GREEN)
add("photo", "LoadImage", [580, 60], [300, 330], {"image": "carousel_photo.png"}, "Моё фото (если выбрано)", color=GREEN)
nodes[-1]["widgets_values"] = ["carousel_photo.png", "image"]

# --- 2. модели
X = 1300
add("unet", "UNETLoader", [X, 60], [330, 82], {"unet_name": "gonzalomoKrea2_v40.safetensors"})
add("clip", "CLIPLoader", [X, 190], [330, 106], {"clip_name": "qwen3vl_4b_bf16.safetensors", "type": "krea2"})
add("vae", "VAELoader", [X, 340], [330, 58], {"vae_name": "qwen_image_vae.safetensors"})
add("gen", "DonutApplyLoRAStack", [X, 450], [330, 270], widgets=V(792), model=("unet", 0), clip=("clip", 0), lora_stack=("lora", 0))
add("shift", "ModelSamplingAuraFlow", [X, 770], [330, 58], widgets=V(487), model=("gen", 0))

# --- 3. главный кадр (как в 07)
X = 1700
add("lat", "EmptyLatentImage", [X, 60], [320, 106], width=("set", 0), height=("set", 1))
add("pos", "CLIPTextEncode", [X, 210], [320, 90], text=("set", 6), clip=("gen", 1))
add("reb", "ConditioningKrea2Rebalance", [X, 340], [320, 110], widgets=V(789), conditioning=("pos", 0))
add("neg", "ConditioningZeroOut", [X, 490], [320, 30], conditioning=("pos", 0))
add("smp", "DonutMultiModelSampler", [X, 570], [320, 780], widgets=V(512), model_1=("shift", 0), model_2=("shift", 0), model_3=("shift", 0),
    positive=("reb", 0), negative=("neg", 0), latent_image=("lat", 0), noise_seed=("set", 2))
add("dec", "VAEDecode", [X, 1400], [320, 46], samples=("smp", 0), vae=("vae", 0))
add("hero", "MKPCarouselHero", [580, 440], [300, 150], title="4. ГЛАВНЫЙ КАДР — новый или моё фото", color=GREEN,
    **{"ширина": ("set", 0), "высота": ("set", 1), "новый": ("dec", 0), "моё_фото": ("photo", 0)})

# --- 4. остальные кадры: Krea2 Edit по главному
X = 2080
add("idl", "LoraLoaderModelOnly", [X, 60], [340, 82], {"lora_name": "krea2_identity_edit_v2.safetensors", "strength_model": 1}, model=("unet", 0))
add("edl", "DonutApplyLoRAStack", [X, 190], [340, 270], widgets=V(792), model=("idl", 0), clip=("clip", 0), lora_stack=("lora", 0))
add("eds", "ModelSamplingAuraFlow", [X, 510], [340, 58], {"shift": 4}, model=("edl", 0))
add("enc", "VAEEncode", [X, 620], [340, 46], pixels=("hero", 0), vae=("vae", 0))
add("patch", "Krea2EditModelPatch", [X, 720], [340, 290], {"ref_boost": 1, "ref_position": "beside (right of target)"},
    model=("eds", 0), source_latent=("enc", 0), vae=("vae", 0), source_image=("hero", 0), target_latent=("lat", 0))
add("epos", "Krea2EditGroundedEncode", [X, 1060], [340, 200], {"grounding_px": 384}, "Команды кадров", clip=("edl", 1), image=("hero", 0), prompt=("set", 3))
add("eneg", "Krea2EditGroundedEncode", [X, 1310], [340, 200], {"grounding_px": 384}, "Пусто (не трогать)", clip=("edl", 1), image=("hero", 0))
add("esmp", "KSampler", [X + 380, 60], [320, 262], {"steps": 8, "cfg": 1, "sampler_name": "er_sde", "scheduler": "simple"},
    model=("patch", 0), positive=("epos", 0), negative=("eneg", 0), latent_image=("lat", 0), seed=("set", 4))
add("edec", "VAEDecode", [X + 380, 370], [320, 46], samples=("esmp", 0), vae=("vae", 0))
add("join", "MKPCarouselJoin", [X + 380, 470], [320, 46], **{"кадр_1": ("hero", 0), "остальные": ("edec", 0)})

# --- 5. апскейл и лицо (как в 07), описание у каждого кадра своё
X = 2840
add("fpos", "CLIPTextEncode", [X, 60], [330, 90], text=("set", 5), clip=("gen", 1))
add("freb", "ConditioningKrea2Rebalance", [X, 200], [330, 110], widgets=V(788), conditioning=("fpos", 0))
add("upm", "UpscaleModelLoader", [X, 360], [330, 58], widgets=V(172))
add("ups", "DonutTiledUpscale", [X, 470], [330, 1300], widgets=V(171), image=("join", 0), upscale_model=("upm", 0), model=("shift", 0), edit_model=("shift", 0),
    positive=("freb", 0), negative=("neg", 0), vae=("vae", 0), clip=("gen", 1), seed=("set", 2), denoise=("set", 8))
add("yolo", "UltralyticsDetectorProvider", [X + 370, 60], [330, 78], widgets=V(50))
add("sam", "SAMLoader", [X + 370, 190], [330, 82], widgets=V(52))
add("diff", "DifferentialDiffusion", [X + 370, 320], [330, 58], widgets=V(686), model=("shift", 0))
add("face", "DonutFaceDetailer", [X + 370, 430], [330, 1560], widgets=V(255), image=("ups", 0), model=("diff", 0), edit_model=("shift", 0), clip=("gen", 1), vae=("vae", 0),
    positive=("freb", 0), negative=("neg", 0), bbox_detector=("yolo", 0), sam_model_opt=("sam", 0), seed=("set", 2), denoise=("set", 9))
add("qual", "MKPCarouselQuality", [580, 640], [300, 100], {"качество": "Быстро (без апскейла)"}, "5. КАЧЕСТВО", color=GREEN, **{"быстро": ("join", 0), "полное": ("face", 0)})
add("cam", "MKPCarouselCamera", [920, 640], [300, 100], title="6. СИЛА КАМЕРЫ (зерно, мягкость)", color=GREEN, **{"кадры": ("qual", 0), "как_снято": ("set", 7)})
add("save", "MKPCarouselSave", [580, 800], [640, 620], title="ГОТОВАЯ КАРУСЕЛЬ → Carousel", color=BLUE, **{"кадры": ("cam", 0)})

G = lambda t, x, y, w, h, c: {"id": 0, "title": t, "bounding": [x, y, w, h], "color": c, "font_size": 24, "flags": {}}
groups = [G("Твои настройки", -780, -20, 2000, 1450, "#3f789e"), G("Модели — не трогать", 1280, -20, 370, 880, "#444"),
          G("Главный кадр — не трогать", 1680, -20, 360, 1500, "#444"), G("Кадры 2–8 по главному — не трогать", 2060, -20, 740, 1560, "#444"),
          G("Апскейл и лицо, как в 07 — не трогать", 2820, -20, 740, 2040, "#444")]
for i, g in enumerate(groups, 1):
    g["id"] = i
json.dump({"last_node_id": len(nodes), "last_link_id": len(links), "nodes": nodes, "links": links, "groups": groups, "config": {},
           "extra": {"ds": {"scale": 0.7, "offset": [820, 80]}}, "version": 0.4}, open(sys.argv[3], "w"), ensure_ascii=False, indent=1)
print("узлов", len(nodes), "связей", len(links))
