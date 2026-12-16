# Свой RunPod: ComfyUI-лаборатория

> Удалено по решению владельца (24.11.2026): «Картинка Pro» (свой Serverless ComfyUI + WaveSpeed), обучение LoRA,
> увеличение фото набора LoRA и «Убрать текст с видео» (VSR). Все Serverless-эндпоинты удалены; на RunPod остались
> только сетевой диск и поды лаборатории, которые запускает программа. Подробности истории — в STATUS.md.

## Общая схема

- **Сетевой диск `mouse-king-pro-models`.** Датацентр EU-RO-1, 120 ГБ (занято ~89 ГБ; 17.12.2026 перенесён с диска на 250 ГБ: уменьшить диск RunPod
  нельзя, увеличить можно). Монтируется в под как `/runpod-volume`:
  модели ComfyUI (`models/`), лаборатория (`comfylab/`), узел и пакеты SeedVR2 (`seedvr2/`) для воркфлоу 05.
- **Программа находит диск по имени** (`volumeS3` в `main/runpod.ts`: диск `mouse-king-pro-models`, иначе первый).
  Пользователь вводит ключ API и S3-ключ в Настройки → «RunPod».
- **Ключ API RunPod.** Программа хранит его зашифрованным (секрет `app:runpod`). Для скриптов на машине
  разработчика он лежит в `~/.runpod-key`.
- **Лаборатория** (`main/comfylab.ts`, `worker/comfylab/`): под с видеокартой и полным ComfyUI; выключается сама
  после простоя. Подробности — в STATUS.md, раздел «ComfyUI-лаборатория».

## Диск: где что лежит

Образ worker-comfyui 5.10.0 ищет модели в `/runpod-volume/models/{checkpoints,clip,clip_vision,configs,controlnet,embeddings,loras,upscale_models,vae,unet}`.

**Подводный камень:** ComfyUI-папки `diffusion_models` и `text_encoders` этот воркер **не видит**. Модели
диффузии кладите в `unet`, текстовые энкодеры — в `clip`. Лаборатория видит те же папки через
`worker/comfylab/extra_model_paths.yaml`; откуда скачан каждый её файл — в `worker/comfylab/setup.sh`.

Что лежит (24.11.2026): `unet/krea2_turbo_bf16`, `unet/gonzalomoKrea2_v40` (дообученная Krea 2, bf16),
`clip/qwen3vl_4b_bf16`, `vae/qwen_image_vae`, LoRA Krea 2 (identity/general edit, свои), `upscale_models`
(4x-UltraSharp, 4x_NickelbackFS), `ultralytics/bbox/face_yolov8m.pt`, `sams/sam_vit_b`, `SEEDVR2/` (7B fp16 + VAE).

### Как положить файлы на диск

- **Временный CPU-под** (`deployCpuPod`, `instanceId cpu3c-2-4`, ~$0.06/ч) с этим диском и `dockerArgs`
  `bash /runpod-volume/comfylab/<скрипт>.sh`; скрипт заранее кладётся на диск через S3. В образе worker-comfyui нет
  `curl` — запросы из скрипта делать через Python. HTTP-прокси CPU-пода отвечает 403, логи — писать на диск и читать
  через S3. Контейнер, который завершился (или `sleep` кончился), RunPod перезапускает — в конце скрипт должен удалить
  свой под сам: GraphQL `podTerminate` с `RUNPOD_POD_ID` и `RUNPOD_API_KEY` из окружения пода.
- **Перенос на другой диск**: под видит только один сетевой диск, поэтому второй читается по S3. Подписанные ссылки
  (`?X-Amz-Signature=…`) S3 RunPod не принимает (401) — нужен заголовок `Authorization`, ключ передавать поду через env.
- **S3 RunPod**: `https://s3api-eu-ro-1.runpod.io`, регион `eu-ro-1`, бакет — ID сетевого диска.
  Ключ создаётся в runpod.io → Settings → S3 API Keys. Access key выглядит как `user_…`, secret — как `rps_…`.
  Клиент без AWS SDK — `main/s3.ts`.

## Подводные камни S3 RunPod

- **Подписанных ссылок (presigned URL) S3 RunPod не понимает** — `401 missing Authorization header`.
- Python `urllib` со стандартным User-Agent получает от S3 RunPod **403** (Cloudflare) — нужен свой заголовок.
- Список пустого префикса — путь без завершающего «/», иначе 400. Ключи со скобками, запятыми и «+» хранятся
  закодированными — в именах файлов их избегаем.
- Multipart: Cloudflare отдаёт слабый ETag `W/"…"` — «W/» убирать, иначе 400 InvalidPart.
- GraphQL-интроспекция у RunPod закрыта — поля мутаций проверять запуском.
- Скрипт для пода запускать из файла, не через `| bash` (дочерние процессы могут прочитать остаток скрипта из stdin).
