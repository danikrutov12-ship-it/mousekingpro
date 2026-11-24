# Свой RunPod: ComfyUI-лаборатория, апскейл набора LoRA и «Убрать текст с видео»

> «Картинка Pro» (свой Serverless ComfyUI + WaveSpeed) и обучение LoRA **удалены 24.11.2026** по решению владельца:
> с картинками он работает сам в ComfyUI-лаборатории. Эндпоинт `mouse-king-pro` и модели, нужные только им, удалены.

## Общая схема

- **RunPod Serverless.** Видеокарта включается только на время задачи. У всех эндпоинтов `workersMin = 0`,
  поэтому без задач платится только хранение сетевого диска.
- **Сетевой диск `mouse-king-pro-models`.** Датацентр EU-RO-1, 250 ГБ. Монтируется как `/runpod-volume`.
  На нём лежат модели ComfyUI (лаборатория и апскейл), лаборатория `comfylab/` и обработчик VSR. Уменьшить диск RunPod нельзя, только завести новый и перенести.
- **Программа находит эндпоинты и диск по имени** (`endpointByName`, `volumeS3` в `main/runpod.ts`, GraphQL).
  Пользователь вводит только ключ API и S3-ключ в Настройки → «RunPod».
- **Ключ API RunPod.** Программа хранит его зашифрованным (секрет `app:runpod`). Для скриптов
  на машине разработчика он лежит в `~/.runpod-key`.

### Эндпоинты (имена)

| Имя | Образ | Видеокарты | Для чего |
|---|---|---|---|
| `mouse-king-upscale` | `runpod/worker-comfyui:5.10.0-base` (шаблон `mkp-upscale`) | 48 ГБ+ | увеличение фото набора LoRA: «Максимум» (SeedVR2 7B) и «Быстро» (4x-UltraSharp) |
| `mouse-king-vsr` | `eritpchy/video-subtitle-remover:1.4.0-cuda12.8` (шаблон `mkp-vsr`) | 24–48 ГБ | «Убрать текст с видео», все алгоритмы |
| `mouse-king-vsr-hq` | тот же | 48 ГБ+ | не используется, на паузе (`workersMax 0`) — см. STATUS.md |

### Настройки, при которых не платим лишнего

Эти настройки подобраны по опыту, не меняйте их без причины:

- **`workersMin 0`.** Без задач видеокарты не работают.
- **`scalerType REQUEST_COUNT`, `scalerValue 1`.** Одна задача запускает один воркер. Раньше стоял `QUEUE_DELAY 1`,
  и во время холодного старта RunPod поднимал ещё два-три воркера, каждый из которых оплачивался.
- **`workersMax 3`.** Платятся только работающие воркеры. При `workersMax 1` единственный воркер часто
  получает статус «throttled» (на его машине нет свободной видеокарты), и задача ждёт в очереди десятки минут.
- **`idleTimeout 20`.** Простой после задачи — 20 с. Если повторить запрос за это время, модель не грузится заново.
- **`executionTimeoutMs`.** Для картинок 600 000 (зависшая задача не съест больше 10 минут),
  для VSR 3 600 000, потому что видео обрабатывается долго.
- **`flashboot`** включён.
- **Порядок видеокарт** — от дешёвых к дорогим.

Расходы видны в программе: Настройки → RunPod (`RunpodSpend.tsx`). Данные берутся из REST `billing/endpoints`
и `billing/networkvolumes`.

## Диск: где что лежит

worker-comfyui 5.10.0 ищет модели в `/runpod-volume/models/{checkpoints,clip,clip_vision,configs,controlnet,embeddings,loras,upscale_models,vae,unet}`.

**Подводный камень:** ComfyUI-папки `diffusion_models` и `text_encoders` этот воркер **не видит**. Модели
диффузии кладите в `unet`, текстовые энкодеры — в `clip`. Лаборатория видит те же папки через
`worker/comfylab/extra_model_paths.yaml`; откуда скачан каждый её файл — в `worker/comfylab/setup.sh`.

Что лежит (24.11.2026): `unet/krea2_turbo_bf16`, `unet/gonzalomoKrea2_v40` (дообученная Krea 2, bf16),
`clip/qwen3vl_4b_bf16`, `vae/qwen_image_vae`, LoRA Krea 2 (identity/general edit, свои), `upscale_models`
(4x-UltraSharp, 4x_NickelbackFS), `ultralytics/bbox/face_yolov8m.pt`, `sams/sam_vit_b`, `SEEDVR2/` (7B fp16 + VAE).

Обработчик VSR лежит в `/runpod-volume/vsr/` (`handler.py`, `start.sh`, `diag.py`, `pylib/` с пакетом `runpod`,
`jobs/<id>/` с временными файлами задач).

### Как положить файлы на диск

- **Временный CPU-под** (около $0.06/ч) с этим диском, которому в `dockerStartCmd` передаётся команда
  (скачать, переложить, записать). Под удаляется сразу после работы. Готовый пример — `worker/vsr/tools/deploy.sh`
  (берёт файлы с GitHub по номеру коммита — сначала push; ветка — аргументом, по умолчанию `main`).
  - Создание пода: `POST https://rest.runpod.io/v1/pods` с `computeType: "CPU"`, `networkVolumeId`, `dataCenterIds: ["EU-RO-1"]`.
  - Время работы пода: GraphQL `pod { runtime { uptimeInSeconds } }`.
  - Логи пода через API недоступны, HTTP-прокси CPU-пода отвечал 403.
- **S3 RunPod**: `https://s3api-eu-ro-1.runpod.io`, регион `eu-ro-1`, бакет — ID сетевого диска.
  Ключ создаётся в runpod.io → Settings → S3 API Keys. Access key выглядит как `user_…`, secret — как `rps_…`.
  Клиент без AWS SDK — `main/s3.ts`.

## «Убрать текст с видео» (VSR) — с версии 2.2.0

- **Инструмент:** [video-subtitle-remover](https://github.com/YaoFANGUK/video-subtitle-remover), лицензия Apache-2.0.
  Запуск из командной строки: `python backend/main.py -i IN -o OUT -c YMIN YMAX XMIN XMAX --inpaint-mode MODE`.
  Флаг `-c` можно повторять, координаты в пикселях. Режимы: `sttn-auto` (стирает всю рамку, без поиска текста),
  `sttn-det`, `lama`, `propainter`, `opencv`. Если рамок нет, VSR берёт весь кадр, а `sttn-auto` тогда стёр бы всё,
  поэтому обработчик переключает его на `sttn-det`.
- **Объём памяти ProPainter:** 720p при `MaxLoadNum` 80 занимает 25 ГБ, при 50 — 19 ГБ. Обработчик подбирает
  `MaxLoadNum` под размер кадра и память видеокарты и записывает его в `/vsr/config/config.json`.
- **В программе:**
  - модель `vsr-remove-text` добавлена в список «Видео» (`shared/vsr.ts`, `vsrModel()`);
  - параметры и редактор рамок — `components/VsrOptions.tsx`;
  - рамки хранятся в долях кадра `[x0, y0, x1, y1]` в состоянии `vsrAreas` и `vsrFor`;
  - отправка — ветка в `actions.send`, запуск — `runVsr` в `main/index.ts`, работа с RunPod — `main/vsr.ts`;
  - лимит — 10 минут видео.
- **Передача видео:**
  - если сохранён S3-ключ (секрет `app:runpod-s3`), видео загружается на диск в `vsr/jobs/<id>/in.<ext>`
    (файлы больше 32 МБ — по частям), задача получает `{job, file, mode, areas}`, результат `out.mp4`
    программа скачивает по S3 и удаляет с диска;
  - без ключа видео до 7 МБ передаётся прямо в запросе как `video_b64`, и результат возвращается так же.
- **Воркер** (`worker/vsr/`):
  - `start.sh` при необходимости ставит пакет `runpod` (в контейнер, копия — в `/runpod-volume/vsr/pylib`) и запускает `handler.py`;
  - `handler.py` — тонкий запускатель: на каждую задачу заново загружает `job.py` с диска, поэтому
    выложенные `deploy.sh` исправления действуют сразу, без перезапуска воркеров;
  - `job.py` запускает CLI VSR отдельным процессом, по выводу tqdm шлёт прогресс через
    `runpod.serverless.progress_update`, а задачи старше суток удаляет;
  - если обработчик упал, `diag.py` на чистой стандартной библиотеке берёт задачу и возвращает лог запуска как ошибку.
- **Тест без программы:** `worker/vsr/tools/test.sh видео.mp4 sttn-auto '[[x0,y0,x1,y1]]'`.
- VSR 1.4.0 пишет MPEG-4 Part 2, его не играет Chromium — `handler.py` перекодирует результат в H.264 встроенным
  ffmpeg VSR (`/vsr/backend/ffmpeg/linux_x64/ffmpeg`, есть libx264), звук копируется.
- Пакет `runpod` нельзя ставить на сетевой диск при старте воркера — см. «Почему воркер раньше не работал» в STATUS.md.
- **REST `rest.runpod.io` бывает недоступен** — для поиска эндпоинтов/дисков и управления используйте GraphQL `https://api.runpod.io/graphql`.

## Подводные камни S3 RunPod

- **Подписанных ссылок (presigned URL) S3 RunPod не понимает** — `401 missing Authorization header`.
- Python `urllib` со стандартным User-Agent получает от S3 RunPod **403** (Cloudflare) — нужен свой заголовок.
- Список пустого префикса — путь без завершающего «/», иначе 400. Ключи со скобками, запятыми и «+» хранятся
  закодированными — в именах файлов их избегаем.
- Multipart: Cloudflare отдаёт слабый ETag `W/"…"` — «W/» убирать, иначе 400 InvalidPart.
- GraphQL-интроспекция у RunPod закрыта — поля мутаций проверять запуском.
- Скрипт для пода запускать из файла, не через `| bash` (дочерние процессы могут прочитать остаток скрипта из stdin).
