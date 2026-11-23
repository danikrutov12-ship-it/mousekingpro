# Вход в ComfyUI-лабораторию (порт 8000 → ComfyUI на 127.0.0.1:8188).
#  • Ключ: первый заход по ссылке …/?key=<LAB_TOKEN> ставит cookie, без неё — «нет доступа».
#    Сам ComfyUI паролей не знает, а адрес пода RunPod виден всему интернету.
#  • Простой: нет запросов из браузера и пустая очередь дольше LAB_IDLE_MIN минут — под удаляет себя сам
#    (RUNPOD_API_KEY и RUNPOD_POD_ID RunPod кладёт в под). Страховка — LAB_MAX_HOURS с момента запуска.
#  • /lab/status (с ключом в заголовке) — для программы: простой, очередь, время работы.
#  • Путь передаётся как есть (raw: %2F в именах файлов воркфлоу), Origin подменяется на адрес ComfyUI —
#    иначе он отвечает 404 на открытие воркфлоу и 403 на запуск. Обновлённый файл подхватывается сам.
import asyncio, json, os, sys, time, urllib.request
import aiohttp
from yarl import URL
from aiohttp import web

UP = 'http://127.0.0.1:8188'
TOKEN = os.environ.get('LAB_TOKEN', '')
IDLE = float(os.environ.get('LAB_IDLE_MIN', '60')) * 60
MAX = float(os.environ.get('LAB_MAX_HOURS', '8')) * 3600
STARTED = time.time()
last = time.time()          # последнее действие человека
queue = {'running': 0, 'pending': 0}
HOP = {'host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length', 'content-encoding', 'te', 'trailer'}

def touch():
    global last
    last = time.time()

def authed(req):
    return bool(TOKEN) and (req.cookies.get('lab') == TOKEN or req.headers.get('X-Lab-Key') == TOKEN)

DENIED = '<html><body style="font-family:sans-serif;background:#222;color:#ddd;padding:40px">Нет доступа. Откройте ComfyUI из программы Mouse King Pro.</body></html>'

async def handle(req: web.Request):
    if req.query.get('key') and req.query.get('key') == TOKEN:
        r = web.HTTPFound('/')
        r.set_cookie('lab', TOKEN, max_age=7 * 86400, httponly=True, secure=True, samesite='Lax')
        raise r
    if not authed(req):
        return web.Response(status=401, text=DENIED, content_type='text/html')
    if req.path == '/lab/status':
        return web.json_response({'idle': round(time.time() - last), 'idle_limit': IDLE, 'uptime': round(time.time() - STARTED),
                                  'queue': queue, 'ready': await ready()})
    if req.path == '/ws' and req.headers.get('upgrade', '').lower() == 'websocket':
        return await websocket(req)
    # фоновые опросы интерфейса не считаем действием человека
    if not (req.method == 'GET' and req.path in ('/queue', '/system_stats', '/api/queue', '/api/system_stats')):
        touch()
    headers = {k: v for k, v in req.headers.items() if k.lower() not in HOP and k.lower() != 'cookie'}
    # ComfyUI отклоняет (403) запросы, где Origin не совпадает с Host — для него мы «свои»
    for k in [k for k in headers if k.lower() in ('origin', 'referer')]:
        headers[k] = UP if k.lower() == 'origin' else UP + '/'
    body = await req.read()
    async with app['session'].request(req.method, URL(UP + req.rel_url.raw_path_qs, encoded=True), headers=headers, data=body or None,
                                      allow_redirects=False, timeout=aiohttp.ClientTimeout(total=None, sock_read=600)) as up:
        # тело идёт как есть (без распаковки) — поэтому Content-Encoding оставляем
        resp = web.StreamResponse(status=up.status, headers={k: v for k, v in up.headers.items() if k.lower() not in HOP or k.lower() == 'content-encoding'})
        await resp.prepare(req)
        async for chunk in up.content.iter_chunked(1 << 16):
            await resp.write(chunk)
        await resp.write_eof()
        return resp

async def websocket(req):
    ws = web.WebSocketResponse(max_msg_size=0)
    await ws.prepare(req)
    async with app['session'].ws_connect(URL(UP.replace('http', 'ws') + req.rel_url.raw_path_qs, encoded=True), max_msg_size=0, headers={'Origin': UP}) as up:
        async def a2b(src, dst, human):
            async for m in src:
                if human:
                    touch()
                if m.type == aiohttp.WSMsgType.TEXT:
                    await dst.send_str(m.data)
                elif m.type == aiohttp.WSMsgType.BINARY:
                    await dst.send_bytes(m.data)
                else:
                    break
        await asyncio.wait([asyncio.ensure_future(a2b(ws, up, True)), asyncio.ensure_future(a2b(up, ws, False))], return_when=asyncio.FIRST_COMPLETED)
    return ws

async def ready():
    try:
        async with app['session'].get(UP + '/system_stats', timeout=aiohttp.ClientTimeout(total=5)) as r:
            return r.status == 200
    except Exception:
        return False

def terminate(reason):
    print('выключаюсь:', reason, flush=True)
    key, pod = os.environ.get('RUNPOD_API_KEY'), os.environ.get('RUNPOD_POD_ID')
    if not key or not pod:
        return
    q = json.dumps({'query': 'mutation { podTerminate(input: {podId: "%s"}) }' % pod}).encode()
    for _ in range(5):
        try:
            urllib.request.urlopen(urllib.request.Request('https://api.runpod.io/graphql', data=q, headers={
                'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key, 'User-Agent': 'mkp-comfylab/1.0'}), timeout=30)
            return
        except Exception as e:
            print('podTerminate:', e, flush=True)
            time.sleep(10)

MTIME = os.path.getmtime(__file__)

async def watchdog(app):
    while True:
        await asyncio.sleep(60)
        # новая версия этого файла на диске — перезапускаемся без перезапуска пода
        try:
            if os.path.getmtime(__file__) != MTIME:
                print('proxy.py обновлён — перезапуск', flush=True)
                os.execv(sys.executable, [sys.executable, __file__])
        except OSError:
            pass
        try:
            async with app['session'].get(UP + '/queue', timeout=aiohttp.ClientTimeout(total=10)) as r:
                q = await r.json()
            queue['running'], queue['pending'] = len(q.get('queue_running', [])), len(q.get('queue_pending', []))
            if queue['running'] or queue['pending']:
                touch()  # идёт генерация — это работа, а не простой
        except Exception:
            pass
        now = time.time()
        if now - last > IDLE:
            await asyncio.get_running_loop().run_in_executor(None, terminate, f'простой {round((now - last) / 60)} мин')
        elif now - STARTED > MAX:
            await asyncio.get_running_loop().run_in_executor(None, terminate, f'работаю дольше {MAX / 3600:.0f} ч')

async def on_start(app):
    app['session'] = aiohttp.ClientSession(auto_decompress=False)
    app['watch'] = asyncio.ensure_future(watchdog(app))

app = web.Application(client_max_size=1024 ** 3)
app.on_startup.append(on_start)
app.router.add_route('*', '/{tail:.*}', handle)
web.run_app(app, host='0.0.0.0', port=8000, access_log=None)
