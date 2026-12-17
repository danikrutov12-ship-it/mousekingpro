"""«Как снято»: слова для промта и обработка готового кадра под камеру телефона.

Свет, композиция и фон задаются при генерации (TEXT) — они важнее всего; обработка (LOOK) — лёгкий последний штрих.
Шум как у телефона: мелкий, в основном в тенях, на светлой коже и белом его почти нет.
"""
import io
import re

import numpy as np
from PIL import Image, ImageFilter

OFF, PHONE, SELFIE, FLASH, OLD = "Как раньше (без стиля)", "Обычный телефон", "Селфи", "Вспышка вечером", "Старый телефон"
STYLES = [PHONE, SELFIE, FLASH, OLD, OFF]

SKIN = "Real unretouched skin with visible pores, uneven tone and slight shine"
# (перед промтом главного кадра, после него, к командам остальных кадров). По тестам: начало промта задаёт характер снимка;
# слов plain / flat background в командах избегать — модель заменяет место белой стеной; «no flash» включает вспышку
TEXT = {
    PHONE: ("Amateur phone photo from the camera roll.",
            "Everything from front to back is in focus, ordinary everyday clutter around. Only the soft existing light of the place, flat and a bit "
            "dull, true to life muted colors. Awkward tilted snapshot framing caught between poses, the person is off-center. "
            f"{SKIN}, flyaway hair, creased clothes.",
            f"Amateur phone photo, the same place behind stays in focus, soft existing light, muted colors, awkward tilted snapshot framing. {SKIN}, flyaway hair."),
    SELFIE: ("Front camera selfie on an iPhone held in the outstretched hand, the arm and shoulder enter the frame at the bottom corner.",
             "Face close to the wide-angle lens, slightly from above, off-center. The place behind is in focus. Uneven available light, the brightest "
             f"areas are blown out. {SKIN}, flyaway hair, unedited.",
             f"Unedited iPhone front camera photo, the same place behind stays recognizable and in focus, uneven available light. {SKIN}."),
    FLASH: ("Night snapshot taken on a smartphone with direct on-camera flash.",
            "It is night. Harsh frontal flash light on the person, hard shadow right behind, the background falls into darkness. "
            f"Casual off-center framing, party snapshot. {SKIN}, flyaway hair, unedited.",
            f"Unedited night smartphone snapshot with direct harsh flash, hard shadows, the same place behind in the dark. {SKIN}."),
    OLD: ("Low quality snapshot from an old 2012 smartphone.",
          "Flat dull light, slightly washed out colors, soft details, everything in focus, careless slightly tilted framing, ordinary everyday "
          f"clutter around. {SKIN}, unedited.",
          "Low quality snapshot from an old 2012 smartphone, dull light, washed out colors, the same place behind, careless tilted framing."),
}
# слова, которые спорят с телефоном: студийная размытость и «кино»
CLASH = re.compile(r",?\s*\b(?:very )?(?:shallow depth of field|blurred background|blurry background|bokeh|cinematic(?: light(?:ing)?)?|"
                   r"professional photo(?:graphy)?|studio light(?:ing)?|soft dreamy light)\b", re.I)


def style_prompt(text, style, hero=True):
    if style not in TEXT:
        return text
    before, after, frame = TEXT[style]
    if not hero:
        return f"{text.strip().rstrip('.')}. {frame}"
    return f"{before} {CLASH.sub('', text).strip().rstrip('.,')}. {after}"


# soft — мягкость объектива, noise — шум яркости, color — цветной шум, floor — доля шума на светлом, sat — цвет,
# lift — подъём теней, glow — засветка ярких мест, contrast, warm — теплее, sharp — «телефонная» резкость, q — JPEG
LOOK = {
    PHONE: dict(soft=.30, noise=.011, color=.005, floor=.22, sat=.95, lift=.004, glow=.16, contrast=1.02, warm=.004, sharp=20, q=91),
    SELFIE: dict(soft=.45, noise=.012, color=.006, floor=.25, sat=.94, lift=.008, glow=.20, contrast=1.0, warm=.008, sharp=15, q=90),
    FLASH: dict(soft=.25, noise=.020, color=.011, floor=.10, sat=.97, lift=.006, glow=.10, contrast=1.06, warm=.0, sharp=30, q=90),
    OLD: dict(soft=.75, noise=.022, color=.013, floor=.35, sat=.84, lift=.022, glow=.28, contrast=.97, warm=.006, sharp=40, q=80),
}
# сила доработки (апскейл, лицо): со стилем мягче, чтобы не сглаживать кожу; без стиля — как в 07
REFINE = {OFF: (.15, .25)}
REFINE_SOFT = (.08, .12)
SHORT = 1200  # короткая сторона после обработки: Instagram показывает 1080, лишние пиксели только выдают апскейл


def blur(a, r):
    n = int(3 * r + 1)
    k = np.exp(-.5 * (np.arange(-n, n + 1) / r) ** 2).astype("float32")
    k /= k.sum()
    for ax in (0, 1):
        pad = [(0, 0)] * a.ndim
        pad[ax] = (n, n)
        b = np.pad(a, pad, mode="edge")
        size = a.shape[ax]
        a = sum(w * b[(slice(None),) * ax + (slice(i, i + size),)] for i, w in enumerate(k))
    return a


def shoot(im, style, strength=1.0, seed=0):
    """Обработать кадр (PIL RGB). strength: 0 — не трогать, 1 — как задумано, 2 — вдвое сильнее."""
    if style not in LOOK or strength <= 0:
        return im
    p, s = LOOK[style], strength
    if min(im.size) > SHORT:
        k = SHORT / min(im.size)
        im = im.resize((round(im.width * k), round(im.height * k)), Image.LANCZOS)
    rng = np.random.default_rng(seed)
    a = np.asarray(im.convert("RGB")).astype("float32") / 255
    h, w, _ = a.shape
    mix = min(p["soft"] * s, 1)
    a = a * (1 - mix) + blur(a, .8) * mix
    small = Image.fromarray((np.clip((a - .78) / .22, 0, 1) * 255).astype("uint8")).resize((w // 8, h // 8), Image.BILINEAR).filter(ImageFilter.GaussianBlur(3))
    a = a + np.asarray(small.resize((w, h), Image.BICUBIC)).astype("float32") / 255 * .22 * p["glow"] * s
    y = (a @ np.array([.299, .587, .114], "float32"))[..., None]
    a = y + (a - y) * (1 + (p["sat"] - 1) * s)
    a = (a - .5) * (1 + (p["contrast"] - 1) * s) + .5
    a = a * (1 - p["lift"] * s) + p["lift"] * s
    a = a * np.array([1 + p["warm"] * s, 1, 1 - p["warm"] * s], "float32")
    o = Image.fromarray((np.clip(a, 0, 1) * 255 + .5).astype("uint8")).filter(ImageFilter.UnsharpMask(1.4, int(p["sharp"] * min(s, 1.5)), 3))
    a = np.asarray(o).astype("float32") / 255
    amount = p["floor"] + (1 - p["floor"]) * np.clip(1 - y / .62, 0, 1) ** 1.2
    fine = blur(rng.normal(size=(h, w, 1)).astype("float32"), .45)
    chroma = blur(rng.normal(size=(h, w, 3)).astype("float32"), 1.1)
    a = a + (fine / fine.std() * p["noise"] + chroma / chroma.std() * p["color"]) * amount * s
    buf = io.BytesIO()
    Image.fromarray((np.clip(a, 0, 1) * 255 + .5).astype("uint8")).save(buf, "JPEG", quality=p["q"], subsampling=2)
    return Image.open(buf).convert("RGB")
