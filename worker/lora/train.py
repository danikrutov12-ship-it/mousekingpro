# Обучение LoRA на поде RunPod (образ ostris/aitoolkit). Программа кладёт задание на сетевой диск через S3 и
# создаёт под; загрузчик из dockerArgs скачивает задание (/tmp/job.json — с этим скриптом внутри) и запускает его.
# S3 RunPod не понимает подписанных ссылок, поэтому под ходит в S3 сам: ключ — в переменных окружения пода
# MKP_S3_ACCESS / MKP_S3_SECRET (только Secure Cloud; в коде и задании ключа нет).
#
# Что делает: качает фото и подписи с диска → обучает AI-Toolkit (run.py) → пишет состояние в
# /tmp/www/status.json (его читает программа через прокси RunPod, порт 8000) и раз в минуту — на диск через S3 →
# загружает LoRA в models/loras, промежуточные сохранения и пробные картинки — в папку задания → удаляет свой под.
# Сколько бы ни длилось, под не живёт дольше max_seconds: сторож сам всё остановит и удалит под (деньги владельца).
import datetime, glob, hashlib, hmac, json, os, re, shutil, subprocess, threading, time, traceback, urllib.parse, urllib.request

WWW = '/tmp/www'
DATA = '/data'
OUT = '/out'
JOB = json.load(open('/tmp/job.json'))
NAME = JOB['config']['config']['name']
T0 = time.time()
lock = threading.Lock()
st = {'stage': 'start', 'step': 0, 'total': JOB['steps'], 'loss': None, 'sps': None, 'samples': [], 'ckpts': [],
      'final': False, 'error': None, 'started': T0, 'updated': T0, 'gpu': '', 'log': []}
proc = None


def log(s):
    s = s.rstrip()
    if not s:
        return
    with lock:
        st['log'] = (st['log'] + [s[-300:]])[-60:]


def write_status():
    with lock:
        st['updated'] = time.time()
        data = json.dumps(st)
    tmp = WWW + '/status.json.tmp'
    open(tmp, 'w').write(data)
    os.replace(tmp, WWW + '/status.json')
    return data


S3 = JOB['s3']  # endpoint, bucket, region
S3_KEY = (os.environ.get('MKP_S3_ACCESS', ''), os.environ.get('MKP_S3_SECRET', ''))
PART = 32 * 1024 * 1024


def s3(method, key, body=b'', query=None, timeout=600):
    """Запрос к S3 RunPod с подписью AWS SigV4 (как desktop/src/main/s3.ts)."""
    enc = lambda x: urllib.parse.quote(x, safe='-_.~')
    host = urllib.parse.urlparse(S3['endpoint']).netloc
    path = '/' + '/'.join(enc(x) for x in [S3['bucket'], *key.split('/')])
    q = '&'.join(f'{enc(k)}={enc(v)}' for k, v in sorted((query or {}).items()))
    now = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    day = now[:8]
    h = hashlib.sha256(body).hexdigest()
    hdr = {'host': host, 'x-amz-content-sha256': h, 'x-amz-date': now}
    names = sorted(hdr)
    canon = '\n'.join([method, path, q, ''.join(f'{n}:{hdr[n]}\n' for n in names), ';'.join(names), h])
    scope = f'{day}/{S3["region"]}/s3/aws4_request'
    to_sign = '\n'.join(['AWS4-HMAC-SHA256', now, scope, hashlib.sha256(canon.encode()).hexdigest()])
    k = ('AWS4' + S3_KEY[1]).encode()
    for part in (day, S3['region'], 's3', 'aws4_request'):
        k = hmac.new(k, part.encode(), hashlib.sha256).digest()
    sig = hmac.new(k, to_sign.encode(), hashlib.sha256).hexdigest()
    hdr['authorization'] = f'AWS4-HMAC-SHA256 Credential={S3_KEY[0]}/{scope}, SignedHeaders={";".join(names)}, Signature={sig}'
    del hdr['host']
    url = S3['endpoint'] + path + ('?' + q if q else '')
    # свой User-Agent: стандартный urllib Cloudflare перед RunPod отклоняет (403/1010)
    hdr['User-Agent'] = 'mkp-lora/1.0'
    req = urllib.request.Request(url, data=body if method in ('PUT', 'POST') else None, method=method, headers=hdr)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(), r.headers


def s3_retry(*a, tries=4, **kw):
    for n in range(tries):
        try:
            return s3(*a, **kw)
        except Exception as e:  # noqa: BLE001
            if n == tries - 1:
                raise
            log(f'повтор S3 {a[0]} {a[1]}: {e}')
            time.sleep(5 * (n + 1))


def s3_upload(key, path):
    """Файл на диск: до 32 МБ — одним запросом, больше — по частям."""
    size = os.path.getsize(path)
    with open(path, 'rb') as f:
        if size <= PART:
            s3_retry('PUT', key, f.read())
            return
        body, _ = s3_retry('POST', key, query={'uploads': ''})
        uid = re.search(rb'<UploadId>([^<]+)</UploadId>', body).group(1).decode()
        parts = []
        n = 1
        while True:
            chunk = f.read(PART)
            if not chunk:
                break
            _, h = s3_retry('PUT', key, chunk, query={'partNumber': str(n), 'uploadId': uid})
            parts.append(f'<Part><PartNumber>{n}</PartNumber><ETag>{h.get("etag", "")}</ETag></Part>')
            n += 1
        s3_retry('POST', key, ('<CompleteMultipartUpload>' + ''.join(parts) + '</CompleteMultipartUpload>').encode(), query={'uploadId': uid})


def http(method, url, data=None, headers=None, tries=4, timeout=600):
    for a in range(tries):
        try:
            req = urllib.request.Request(url, data=data, method=method, headers={'User-Agent': 'mkp-lora/1.0', **(headers or {})})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            if a == tries - 1:
                raise
            log(f'повтор {method}: {e}')
            time.sleep(5 * (a + 1))


def push_status():
    try:
        s3_retry('PUT', JOB['put']['status'], write_status().encode(), tries=2, timeout=60)
    except Exception as e:  # noqa: BLE001
        log(f'состояние на диск не записалось: {e}')


def terminate():
    """Удалить свой под. Ключ RUNPOD_API_KEY RunPod сам кладёт в окружение пода (права — только на этот под)."""
    key, pod = os.environ.get('RUNPOD_API_KEY'), os.environ.get('RUNPOD_POD_ID')
    if not key or not pod:
        log('нет RUNPOD_API_KEY/RUNPOD_POD_ID — под удалит программа')
        return
    q = json.dumps({'query': 'mutation { podTerminate(input: {podId: "%s"}) }' % pod}).encode()
    for _ in range(5):
        try:
            http('POST', 'https://api.runpod.io/graphql', q, {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key}, tries=1, timeout=30)
            time.sleep(30)  # под должен исчезнуть
        except Exception as e:  # noqa: BLE001
            log(f'удаление пода: {e}')
            time.sleep(10)
    shutil.which('runpodctl') and subprocess.run(['runpodctl', 'remove', 'pod', pod])


def finish(error=None):
    with lock:
        if error:
            st['error'] = str(error)[-1500:]
        st['stage'] = 'error' if st['error'] else 'done'
    push_status()
    time.sleep(20)  # программа успевает прочитать последнее состояние через прокси
    terminate()
    os._exit(0)


def watchdog():
    limit = JOB['max_seconds']
    while True:
        time.sleep(20)
        if time.time() - T0 > limit:
            log('превышено предельное время — останавливаю')
            if proc and proc.poll() is None:
                proc.kill()
            finish(f'Обучение не уложилось в {round(limit / 3600, 1)} ч и остановлено, чтобы не тратить деньги')


def heartbeat():
    while True:
        time.sleep(60)
        push_status()


def collect_samples():
    """Пробные картинки AI-Toolkit: samples/<время>__<шаг 9 цифр>_<номер>.jpg — копируем в /tmp/www/samples."""
    os.makedirs(WWW + '/samples', exist_ok=True)
    have = {s['file'] for s in st['samples']}
    for f in sorted(glob.glob(f'{OUT}/{NAME}/samples/*')):
        b = os.path.basename(f)
        m = re.search(r'__(\d+)_(\d+)\.\w+$', b)
        if not m or b in have:
            continue
        shutil.copy(f, WWW + '/samples/' + b)
        with lock:
            st['samples'].append({'file': b, 'step': int(m.group(1)), 'i': int(m.group(2))})


def train():
    global proc
    cfg = '/tmp/config.json'
    json.dump(JOB['config'], open(cfg, 'w'))
    env = dict(os.environ, HF_HOME='/hf', PYTHONUNBUFFERED='1', HF_HUB_ENABLE_HF_TRANSFER='0')
    proc = subprocess.Popen(['python', 'run.py', cfg], cwd='/app/ai-toolkit', stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    raw = open(WWW + '/train.log', 'ab')
    buf = b''
    last = 0.0
    step_t = []
    while True:
        ch = proc.stdout.read1(65536)
        if not ch:
            break
        raw.write(ch)
        buf += ch
        parts = re.split(rb'[\r\n]', buf)
        buf = parts.pop()
        for p in parts:
            s = p.decode('utf-8', 'replace')
            m = re.search(r'(\d+)/(\d+) \[', s)
            if m and int(m.group(2)) == JOB['steps']:
                step = int(m.group(1))
                lm = re.search(r'loss:\s*([0-9.eE+-]+)', s)
                with lock:
                    if step != st['step']:
                        step_t.append((time.time(), step))
                        step_t[:] = step_t[-40:]
                        if len(step_t) > 5:
                            st['sps'] = round((step_t[-1][0] - step_t[0][0]) / max(1, step_t[-1][1] - step_t[0][1]), 2)
                    st['step'] = step
                    st['stage'] = 'train'
                    if lm:
                        st['loss'] = float(lm.group(1))
                continue
            if re.search(r'Generating Images|Generating samples', s):
                st['stage'] = 'sample'
            elif re.search(r'Caching latents|caching latents|Caching text', s):
                st['stage'] = 'cache'
            elif re.search(r'Loading|Downloading|Fetching', s) and st['step'] == 0:
                st['stage'] = 'load'
            if not re.match(r'^\s*\S*\s*\d+%\|', s):
                log(s)
        if time.time() - last > 3:
            last = time.time()
            collect_samples()
            write_status()
    raw.close()
    collect_samples()
    return proc.wait()


def upload_results():
    st['stage'] = 'upload'
    write_status()
    d = f'{OUT}/{NAME}'
    final = f'{d}/{NAME}.safetensors'
    if not os.path.exists(final):
        raise RuntimeError('AI-Toolkit закончил без итогового файла LoRA')
    s3_upload(JOB['put']['final'], final)
    st['final'] = True
    ckpts = sorted(glob.glob(f'{d}/{NAME}_*.safetensors'))
    for slot, (f, url) in enumerate(zip(ckpts[-len(JOB['put']['ckpts']):], JOB['put']['ckpts'])):
        step = int(re.search(r'_(\d+)\.safetensors$', f).group(1))
        s3_upload(url, f)
        st['ckpts'].append({'step': step, 'slot': slot})
        write_status()
    slots = JOB['put']['samples']
    for n, s in enumerate(sorted(st['samples'], key=lambda x: (x['step'], x['i']))[-len(slots):]):
        s3_upload(slots[n], WWW + '/samples/' + s['file'])
        s['slot'] = n


def main():
    os.makedirs(WWW, exist_ok=True)
    if os.path.exists('/tmp/.mkp_started'):  # контейнер перезапустился после сбоя — второй раз не обучаем
        finish('Под перезапустился во время обучения — задание остановлено')
    open('/tmp/.mkp_started', 'w').write('1')
    threading.Thread(target=watchdog, daemon=True).start()
    threading.Thread(target=heartbeat, daemon=True).start()
    try:
        st['gpu'] = subprocess.run(['nvidia-smi', '--query-gpu=name,memory.total', '--format=csv,noheader'], capture_output=True, text=True).stdout.strip()
        log(f'видеокарта: {st["gpu"]}; RUNPOD_*: {" ".join(sorted(k for k in os.environ if k.startswith("RUNPOD_")))}')
        st['stage'] = 'data'
        write_status()
        os.makedirs(DATA, exist_ok=True)
        for f in JOB['files']:
            open(f'{DATA}/{f["name"]}', 'wb').write(s3_retry('GET', f['key'])[0])
        log(f'набор скачан: {len(JOB["files"])} файлов')
        st['stage'] = 'load'
        push_status()
        code = train()
        if code != 0:
            tail = '\n'.join(st['log'][-12:])
            raise RuntimeError(f'AI-Toolkit завершился с ошибкой (код {code}):\n{tail}')
        upload_results()
        finish()
    except Exception as e:  # noqa: BLE001
        log(traceback.format_exc())
        finish(e)


main()
