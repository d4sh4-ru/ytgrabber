"""Real server/Chromium interrupted offline download smoke using generated test media.

Throttle HTTP, interrupt an active download after a committed checkpoint with a
page reload, explicitly resume, then verify the exact bytes and offline playback.
"""
import argparse
import hashlib
import pathlib
import subprocess
import tempfile
import socket
import os
import sqlite3
import time
import http.client
import http.server
import threading
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--server', required=True, type=pathlib.Path)
parser.add_argument('--web', required=True, type=pathlib.Path)
parser.add_argument('--chromium', type=pathlib.Path)
args = parser.parse_args()
server = args.server.resolve(strict=True)
web = args.web.resolve(strict=True)
assert (web / 'ngsw.json').is_file()
with tempfile.TemporaryDirectory(prefix='ytg-resume-') as tmp:
    root = pathlib.Path(tmp)
    for name in ['data', 'media', 'home']:
        (root/name).mkdir()
    fixture = root/'media'/'fixture.mp4'
    subprocess.run(['ffmpeg','-hide_banner','-loglevel','error','-f','lavfi','-i',
                    'testsrc2=size=320x180:rate=25','-t','10','-c:v','libx264','-pix_fmt','yuv420p',
                    '-movflags','+faststart','-an',str(fixture)],check=True)
    # A legitimate MP4 free box padded with deterministic bytes; preserves playable media.
    size = 48*1024**2
    pad = size-fixture.stat().st_size
    with fixture.open('ab') as f:
        f.write(pad.to_bytes(4, 'big')+b'free')
        block = bytes(range(256))*4096
        remain = pad-8
        while remain:
            n = min(remain, len(block)); f.write(block[:n]); remain -= n
    digest = hashlib.file_digest(fixture.open('rb'), 'sha256').hexdigest()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        address = f'127.0.0.1:{sock.getsockname()[1]}'
    # Throttle only the media response on the wire, leaving API/PWA reload fast.
    # This is a local testing shim, not a production proxy.
    class ThrottledProxy(http.server.BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        def log_message(self, *_): pass
        def forward(self):
            if self.headers.get('Upgrade'):
                self.send_error(502); return
            conn=http.client.HTTPConnection(address,timeout=60)
            try:
                payload=self.rfile.read(int(self.headers.get('Content-Length','0')))
                headers={k:v for k,v in self.headers.items() if k.lower() not in ('connection','host','transfer-encoding')}
                conn.request(self.command,self.path,body=payload or None,headers=headers)
                response=conn.getresponse()
                self.send_response(response.status)
                for k,v in response.getheaders():
                    if k.lower() not in ('connection','transfer-encoding','date','server'):
                        self.send_header(k,v)
                self.send_header('Connection','close')
                self.end_headers()
                self.close_connection=True
                slow=self.path.startswith('/media/') and self.command=='GET' and not self.headers.get('Range')
                while True:
                    data=response.read(256*1024)
                    if not data: break
                    self.wfile.write(data); self.wfile.flush()
                    if slow: time.sleep(.10)
            except (BrokenPipeError,ConnectionResetError):
                pass
            finally:
                conn.close()
        do_GET=do_POST=do_HEAD=do_PUT=do_PATCH=do_DELETE=forward
    proxy=http.server.ThreadingHTTPServer(('127.0.0.1',0),ThrottledProxy)
    thread=threading.Thread(target=proxy.serve_forever,daemon=True);thread.start()
    base = f'http://127.0.0.1:{proxy.server_port}'
    with (root/'server.log').open('w') as log:
        proc = subprocess.Popen([str(server),'-listen',address,'-data',str(root/'data'),'-media',
                    str(root/'media'),'-web',str(web)],env=os.environ|{'HOME':str(root/'home'),
                    'YTG_TOKEN':'resume-e2e-local-code','YTG_TOOLS':'system','YTG_YTDLP_UPDATE':'0'},
                    stdout=log,stderr=subprocess.STDOUT)
        try:
            time.sleep(1)
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=str(args.chromium) if args.chromium else None,
                                            headless=True,args=['--no-proxy-server'])
                context = browser.new_context(viewport={'width':390,'height':844},has_touch=True,is_mobile=True)
                session=context.request.post(base+'/api/v1/session',data={'code':'resume-e2e-local-code',
                                            'name':'Fixture','deviceName':'Test device'})
                assert session.ok,session.status
                with sqlite3.connect(root/'data'/'ytgrabber.db') as db:
                    db.execute("INSERT INTO videos (id,title,source_url,media_kind,file_path,thumbnail_path,duration_seconds,downloaded_at,position_seconds,user_id) VALUES (?,?,?,?,?,?,?,?,?,?)",
                              ('v1','Resume fixture','','video',str(fixture),'',10,'2027-01-01T00:00:00Z',0,session.json()['user']['id']))
                page=context.new_page()
                errors=[]
                page.on('pageerror',lambda e: errors.append(str(e)))
                page.goto(base,wait_until='domcontentloaded')
                page.get_by_role('button',name='Библиотека').click(timeout=15000)
                expect(page.get_by_role('button',name='Открыть: Resume fixture')).to_be_visible(timeout=15000)
                page.wait_for_function('navigator.serviceWorker.controller !== null',timeout=45000)
                menu=page.get_by_role('button',name='Действия: Resume fixture')
                dialog=page.get_by_role('dialog',name='Действия: Resume fixture')
                menu.click()
                dialog.get_by_role('button',name='Сохранить офлайн',exact=True).click()
                progress=page.get_by_role('progressbar',name='Офлайн-загрузка: Resume fixture')
                expect(progress).to_be_visible(timeout=5000)
                assert not dialog.is_visible()
                page.wait_for_function("Number(document.querySelector('.media-card__progress').getAttribute('aria-valuenow')) > 0")
                first_percent=int(progress.get_attribute('aria-valuenow'))
                read_snapshot="""async () => {
                    const owner = JSON.parse(localStorage.getItem('ytgrabber.offline.owner.v1'));
                    return await new Promise((resolve,reject) => {
                      const req=indexedDB.open('ytgrabber-offline-v1');
                      req.onerror=()=>reject(req.error);
                      req.onsuccess=()=>{
                        const db=req.result;
                        const tx=db.transaction('snapshots','readonly');
                        const get=tx.objectStore('snapshots').get(owner.generation);
                        get.onsuccess=()=>{resolve(get.result);db.close()};
                        get.onerror=()=>reject(get.error);
                      };
                    });
                }"""
                def wait_checkpoint():
                    deadline=time.monotonic()+35
                    while time.monotonic()<deadline:
                        snap=page.evaluate(read_snapshot)
                        if snap.get('partials') and snap['partials'][0]['received']>=16*1024**2:
                            return snap
                        if snap.get('copies'):
                            raise AssertionError('download finished before interruption; verify throttling')
                        page.wait_for_timeout(200)
                    raise AssertionError(('no durable checkpoint',snap,page.locator('body').inner_text()[-1000:]))
                snap=wait_checkpoint()
                assert not snap['copies']
                expect(progress).to_be_visible()
                assert int(progress.get_attribute('aria-valuenow'))>first_percent
                assert progress.evaluate("el=>getComputedStyle(el).pointerEvents")=='none'
                print('CHECKPOINT',snap['partials'][0]['received'],flush=True)
                # Hard navigation destroys the JS instance. Explicit resume in new instance:
                page.reload(wait_until='domcontentloaded',timeout=30000)
                page.get_by_role('button',name='Библиотека').click(timeout=15000)
                expect(page.get_by_role('button',name='Открыть: Resume fixture')).to_be_visible(timeout=15000)
                snap=page.evaluate(read_snapshot)
                pending=snap['partials'][0]
                assert 0<pending['received']<size and not snap['copies']
                print('AFTER RELOAD',pending['received'],flush=True)
                expect(progress).to_be_visible(timeout=10000)
                expect(progress).to_have_attribute('aria-valuenow', str(pending['received']*100//size))
                expect(progress).to_contain_text('Пауза')
                assert progress.locator('.media-card__progress-ring').get_attribute('stroke-dashoffset')==str(100-pending['received']*100//size)
                expect(page.locator('app-media-card .media-card__badge--offline')).to_have_count(0)
                requests=[]
                responses=[]
                page.on('request',lambda r: requests.append(r.headers.get('range')) if '/media/' in r.url else None)
                page.on('response',lambda r: responses.append(r.status) if '/media/' in r.url else None)
                menu.click()
                dialog.get_by_role('button',name='Продолжить загрузку',exact=False).click()
                expect(page.locator('app-media-card .media-card__badge--offline')).to_be_visible(timeout=30000)
                expect(progress).to_have_count(0)
                assert f"bytes={pending['received']}-" in requests,requests
                assert 206 in responses,responses
                snap=page.evaluate(read_snapshot)
                assert len(snap['copies'])==1 and not snap.get('partials'),snap
                checksum=page.evaluate("""async (data) => {
                    const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle(
                        'ytgrabber-offline-'+data.owner.generation);
                    const file=await (await dir.getFileHandle(data.copies[0].fileName)).getFile();
                    return [...new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer()))]
                        .map(x=>x.toString(16).padStart(2,'0')).join('');
                }""",snap)
                assert checksum==digest,(checksum,digest)
                print('RELOAD RESUME',requests,flush=True)
                # Same-instance foreground recovery: explicitly simulate visibility (not iOS
                # scheduling itself), lose connectivity, then reconnect after returning.
                menu.click()
                dialog.get_by_role('button',name='Удалить копию',exact=True).click()
                expect(page.locator('app-media-card .media-card__badge--offline')).to_have_count(0)
                menu.click()
                dialog.get_by_role('button',name='Сохранить офлайн',exact=True).click()
                wait_checkpoint()
                page.evaluate("""() => {
                    Object.defineProperty(document,'visibilityState',{configurable:true,get:()=> 'hidden'});
                    document.dispatchEvent(new Event('visibilitychange'));
                }""")
                context.set_offline(True)
                expect(page.get_by_text('Последняя синхронизация',exact=False)).to_be_visible(timeout=20000)
                expect(page.locator('app-media-card .media-card__badge--offline')).to_have_count(0)
                snap=page.evaluate(read_snapshot)
                assert snap['partials'][0]['received']>=16*1024**2 and not snap['copies']
                requests.clear();responses.clear()
                page.evaluate("""() => {
                    delete document.visibilityState;
                    document.dispatchEvent(new Event('visibilitychange'));
                }""")
                context.set_offline(False)
                expect(page.locator('app-media-card .media-card__badge--offline')).to_be_visible(timeout=30000)
                assert any(r and r.startswith('bytes=') and r!='bytes=0-' for r in requests),requests
                assert 206 in responses,responses
                snap=page.evaluate(read_snapshot)
                assert len(snap['copies'])==1 and not snap.get('partials')
                print('PASS: visibility pause + internet disconnect + foreground auto-resume',flush=True)
                context.set_offline(True)
                page.reload(wait_until='domcontentloaded',timeout=30000)
                expect(page.get_by_text('Последняя синхронизация',exact=False)).to_be_visible(timeout=15000)
                page.get_by_role('button',name='Открыть: Resume fixture').click()
                page.wait_for_function("document.querySelector('video')?.readyState >= 2",timeout=15000)
                assert page.locator('video').evaluate("v=>v.src.startsWith('blob:')")
                assert not errors, errors
                print('PASS: persisted checkpoint, nonzero HTTP Range, byte-exact download, offline playback',flush=True)
                browser.close()
        finally:
            proxy.shutdown();proxy.server_close()
            proc.terminate();proc.wait(timeout=10)
