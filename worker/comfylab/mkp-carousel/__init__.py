"""Узлы «Карусель» для ComfyUI-лаборатории (воркфлоу 08): серия фото одной съёмки по одному промту.

Кадр 1 — главный (по промту или своё фото). Остальные строятся ПО НЕМУ через Krea2 Edit, а не друг от друга:
так ошибки не накапливаются. Настройки отдают команды и сиды списками — ComfyUI сам прогоняет по ним цепочку узлов.
Режим качества и выбор главного кадра — отдельные узлы: их переключение не сбрасывает кэш уже готовых кадров.
"""
import json
import os
import re

import numpy as np
from PIL import Image
from PIL.PngImagePlugin import PngInfo

import comfy.utils
import folder_paths
import torch

from .camera import OFF, REFINE, REFINE_SOFT, STYLES, shoot, style_prompt

COUNTS = {"3 фото": 3, "5 фото": 5, "8 фото": 8}
# около 1 Мп (рабочий размер Krea 2 Edit), стороны кратны 16; полное качество увеличивает вдвое
FORMATS = {"4:5 — лента": (896, 1120), "9:16 — сторис, TikTok": (768, 1344), "3:4": (864, 1152), "1:1 — квадрат": (1024, 1024)}
NEW, OWN = "Новый по промту", "Моё фото"
FULL, FAST = "Полное качество", "Быстро (без апскейла)"

# Проверено на тестах: полный промт в команде тянет за собой план и позу главного кадра, а без одежды модель
# придумывает то, чего на главном кадре не видно (низ, обувь). Поэтому в команду идёт только список одежды.
KEEP = ("New photo of this person, one person only, in a completely different pose, facial expression and camera angle. "
        "{outfit} Same place, same light. ")

SHOTS = """крупный план | Extreme close-up beauty portrait: the face fills the whole frame, happy smile, looking straight into the camera. No hands, no objects, nobody else in the frame.
в полный рост | Full-length shot from far away: standing up, the whole body from head to shoes is visible, floor or ground in the frame, one hand on the hip, empty hands.
в профиль | Side profile view: the head is turned 90 degrees, looking into the distance, only one side of the face is visible, arms relaxed.
смех | Laughing out loud with eyes closed, one hand tucking hair behind the ear, waist-up candid moment.
спокойный момент | Quiet moment: head tilted down, eyes lowered, looking at own hands, soft calm smile, camera slightly closer.
селфи сверху | Selfie from a high angle: the camera is held above the head at arm's length, looking up into the lens with a soft closed-mouth smile.
через плечо | Seen from behind at three-quarters, body turned away from the camera, looking back over the shoulder into the lens."""


def parse_shots(text):
    """Строка — кадр: «название | команда» или просто команда. Пустые и начинающиеся с # пропускаются."""
    out = []
    for line in text.splitlines():
        line = line.strip()
        if line and not line.startswith("#"):
            out.append(line.split("|", 1)[-1].strip())
    return [s for s in out if s]


class CarouselSettings:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "промт": ("STRING", {"forceInput": True}),
            "сколько": (list(COUNTS), {"default": "5 фото"}),
            "формат": (list(FORMATS),),
            "seed": ("INT", {"default": 1, "min": 0, "max": 2**48, "control_after_generate": True}),
            "одежда": ("STRING", {"default": "", "tooltip": "Необязательно, на английском: вся одежда и обувь, в том числе то, чего не видно на первом кадре (jeans, sneakers). Без неё низ и обувь могут меняться"}),
            "кадры": ("STRING", {"multiline": True, "default": SHOTS,
                                 "tooltip": "Кадры со второго, по одному в строке: «название | команда на английском». # в начале — пропустить"}),
        }, "optional": {
            # новые поля — только в конец: в уже сохранённых воркфлоу значения полей хранятся по порядку
            "как_снято": (STYLES, {"default": STYLES[0], "tooltip": "Свет, композиция, фон и камера. «Как раньше» — ничего не добавлять"}),
        }}

    RETURN_TYPES = ("INT", "INT", "INT", "STRING", "INT", "STRING", "STRING", "STRING", "FLOAT", "FLOAT")
    RETURN_NAMES = ("ширина", "высота", "seed", "команды", "сиды", "описания", "промт кадра 1", "как снято", "сила апскейла", "сила лица")
    OUTPUT_IS_LIST = (False, False, False, True, True, True, False, False, False, False)
    FUNCTION = "run"
    CATEGORY = "Карусель"

    def run(self, промт, сколько, формат, seed, одежда, кадры, как_снято=OFF):
        need = COUNTS[сколько] - 1
        shots = parse_shots(кадры)
        if len(shots) < need:
            raise ValueError(f"Карусель: для «{сколько}» нужно {need} строк в списке кадров, а заполнено {len(shots)}")
        shots = shots[:need]
        outfit = одежда.strip().rstrip(".")
        keep = KEEP.format(outfit=f"The same outfit: {outfit}." if outfit else "The same outfit as in the photo.")
        w, h = FORMATS[формат]
        # описания — для апскейла и доработки лица: у каждого кадра своё, чтобы не подмешивалась поза главного
        first = style_prompt(промт, как_снято)
        rest = [style_prompt(s, как_снято, hero=False) for s in shots]
        return (w, h, seed, [keep + s for s in rest], [seed + i + 1 for i in range(need)], [first] + rest, first, как_снято, *REFINE.get(как_снято, REFINE_SOFT))


class CarouselHero:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "главный_кадр": ([NEW, OWN],),
            "ширина": ("INT", {"forceInput": True}), "высота": ("INT", {"forceInput": True}),
        }, "optional": {"новый": ("IMAGE", {"lazy": True}), "моё_фото": ("IMAGE", {"lazy": True})}}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("кадр 1",)
    FUNCTION = "run"
    CATEGORY = "Карусель"

    def check_lazy_status(self, главный_кадр, ширина, высота, новый=None, моё_фото=None):
        if главный_кадр == NEW:
            return ["новый"] if новый is None else []
        return ["моё_фото"] if моё_фото is None else []

    def run(self, главный_кадр, ширина, высота, новый=None, моё_фото=None):
        if главный_кадр == NEW:
            return (новый,)
        if моё_фото is None:
            raise ValueError("Карусель: выбрано «Моё фото», но фото не подключено")
        img = моё_фото[:1, :, :, :3].movedim(-1, 1)
        img = comfy.utils.common_upscale(img, ширина, высота, "lanczos", "center")
        return (img.movedim(1, -1).clamp(0, 1),)


class CarouselJoin:
    INPUT_IS_LIST = True

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"кадр_1": ("IMAGE",), "остальные": ("IMAGE",)}}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("все кадры",)
    OUTPUT_IS_LIST = (True,)
    FUNCTION = "run"
    CATEGORY = "Карусель"

    def run(self, кадр_1, остальные):
        return ([кадр_1[0][:1]] + [f[:1] for f in остальные],)


class CarouselQuality:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"качество": ([FULL, FAST],)},
                "optional": {"быстро": ("IMAGE", {"lazy": True}), "полное": ("IMAGE", {"lazy": True})}}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("кадры",)
    FUNCTION = "run"
    CATEGORY = "Карусель"

    def check_lazy_status(self, качество, быстро=None, полное=None):
        if качество == FULL:
            return ["полное"] if полное is None else []
        return ["быстро"] if быстро is None else []

    def run(self, качество, быстро=None, полное=None):
        return (полное if качество == FULL else быстро,)


class CarouselCamera:
    """Лёгкая обработка «под камеру»: мелкий шум в тенях, мягкость объектива, засветка, цвет, сжатие."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"кадры": ("IMAGE",), "как_снято": ("STRING", {"forceInput": True}),
                             "сила": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 2.0, "step": 0.1,
                                                "tooltip": "0 — без обработки, 1 — обычно, 2 — вдвое сильнее. Меняется быстро, без новой генерации"})}}

    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("кадры",)
    FUNCTION = "run"
    CATEGORY = "Карусель"

    def run(self, кадры, как_снято, сила):
        if как_снято == OFF or сила <= 0:
            return (кадры,)
        out = []
        for t in кадры:
            arr = np.clip(t.cpu().numpy() * 255.0 + 0.5, 0, 255).astype(np.uint8)
            im = shoot(Image.fromarray(arr), как_снято, сила, seed=int(arr[::16, ::16].astype(np.int64).sum()))  # свой шум у каждого кадра
            out.append(torch.from_numpy(np.asarray(im).astype(np.float32) / 255.0))
        return (torch.stack(out),)


class CarouselSave:
    """Каждая карусель — своя папка output/Carousel/001, кадры 001-01.png, 001-02.png… В каждом файле — воркфлоу."""
    INPUT_IS_LIST = True
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"кадры": ("IMAGE",), "папка": ("STRING", {"default": "Carousel"})},
                "hidden": {"prompt": "PROMPT", "extra_pnginfo": "EXTRA_PNGINFO"}}

    RETURN_TYPES = ()
    FUNCTION = "run"
    CATEGORY = "Карусель"

    def run(self, кадры, папка, prompt=None, extra_pnginfo=None):
        base = re.sub(r"[^\w-]+", "_", папка[0]).strip("_") or "Carousel"
        root = os.path.join(folder_paths.get_output_directory(), base)
        os.makedirs(root, exist_ok=True)
        n = max([int(d) for d in os.listdir(root) if d.isdigit()], default=0) + 1
        sub = f"{n:03d}"
        os.makedirs(os.path.join(root, sub))
        meta = PngInfo()
        if prompt and prompt[0] is not None:
            meta.add_text("prompt", json.dumps(prompt[0]))
        for k, v in ((extra_pnginfo[0] if extra_pnginfo else None) or {}).items():
            meta.add_text(k, json.dumps(v))
        shown = []
        for i, t in enumerate((x for batch in кадры for x in batch), 1):
            arr = np.clip(t.cpu().numpy() * 255.0 + 0.5, 0, 255).astype(np.uint8)
            name = f"{sub}-{i:02d}.png"  # номер карусели в имени: программа скачивает всё в одну папку
            Image.fromarray(arr).save(os.path.join(root, sub, name), pnginfo=meta, compress_level=4)
            shown.append({"filename": name, "subfolder": f"{base}/{sub}", "type": "output"})
        return {"ui": {"images": shown}}


NODE_CLASS_MAPPINGS = {"MKPCarouselSettings": CarouselSettings, "MKPCarouselHero": CarouselHero, "MKPCarouselJoin": CarouselJoin,
                       "MKPCarouselQuality": CarouselQuality, "MKPCarouselCamera": CarouselCamera, "MKPCarouselSave": CarouselSave}
NODE_DISPLAY_NAME_MAPPINGS = {"MKPCarouselSettings": "Карусель: настройки", "MKPCarouselHero": "Карусель: главный кадр",
                              "MKPCarouselJoin": "Карусель: собрать кадры", "MKPCarouselQuality": "Карусель: качество",
                              "MKPCarouselCamera": "Карусель: камера", "MKPCarouselSave": "Карусель: сохранить"}
