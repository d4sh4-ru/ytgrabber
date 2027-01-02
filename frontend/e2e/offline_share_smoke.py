"""Local-file download regression with real OPFS and PWA; no share API.

Requires a locally built ytgrabber-server, a production Angular build,
Python Playwright + Chromium and ffmpeg. Never connects to a real ytgrabber.
"""
import argparse
import hashlib
import os
import pathlib
import socket
import sqlite3
import subprocess
import time
import shutil
import tempfile
from playwright.sync_api import sync_playwright, expect
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--server', required=True, type=pathlib.Path)
parser.add_argument('--web', required=True, type=pathlib.Path)
parser.add_argument('--chromium', type=pathlib.Path, help='optional installed Chromium binary')
parser.add_argument('--screenshots', type=pathlib.Path)
args = parser.parse_args()
server = args.server.resolve(strict=True)
web = args.web.resolve(strict=True)
assert (web / 'ngsw.json').is_file(), 'Use a production PWA build'
if args.screenshots:
    args.screenshots.mkdir(parents=True, exist_ok=True)
root=pathlib.Path(tempfile.mkdtemp(prefix='ytg-offline-browser-'))
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    address = f'127.0.0.1:{sock.getsockname()[1]}'
base = f'http://{address}'
(root/'data').mkdir(); (root/'media').mkdir(); (root/'home').mkdir()
subprocess.run(['ffmpeg','-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=320x180:rate=25','-t','30','-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart','-an',str(root/'media'/'fixture.mp4')],check=True)
shutil.copyfile(root/'media'/'fixture.mp4',root/'media'/'fixture2.mp4')
subprocess.run(['ffmpeg','-hide_banner','-loglevel','error','-i',str(root/'media'/'fixture.mp4'),'-frames:v','1',str(root/'media'/'cover.jpg')],check=True)
proc=subprocess.Popen([str(server),'-listen',address,'-data',str(root/'data'),'-media',str(root/'media'),'-web',str(web)],env=os.environ|{'HOME':str(root/'home'),'YTG_TOKEN':'offline-e2e-local-code','YTG_TOOLS':'system','YTG_YTDLP_UPDATE':'0'},stdout=open(root/'server.log','w'),stderr=subprocess.STDOUT)
try:
    time.sleep(1)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=str(args.chromium) if args.chromium else None, headless=True, args=['--no-proxy-server'])
        context=browser.new_context(viewport={'width':390,'height':844},device_scale_factor=2,is_mobile=True,has_touch=True,accept_downloads=True)
        session=context.request.post(base+'/api/v1/session',data={'code':'offline-e2e-local-code','name':'Fixture A','deviceName':'Test device'})
        print('LOGIN',session.status,flush=True)
        assert session.ok
        user=session.json()['user']['id']
        with sqlite3.connect(root/'data'/'ytgrabber.db') as db:
            for i,filename in enumerate(['fixture.mp4','fixture2.mp4']):
                db.execute("INSERT INTO videos (id,title,source_url,media_kind,file_path,thumbnail_path,duration_seconds,downloaded_at,position_seconds,user_id) VALUES (?,?,?,?,?,?,?,?,?,?)",(f'v{i+1}',f'Synthetic clip {i+1}','','video',str(root/'media'/filename),str(root/'media'/'cover.jpg') if i==0 else '',30,'2027-01-01T00:00:00Z',0,user))
        page=context.new_page()
        page.on('pageerror',lambda error:print('PAGE ERROR',error,flush=True))
        page.on('console',lambda msg: print('CONSOLE',msg.type,msg.text,flush=True) if msg.type=='error' else None)
        page.goto(base,wait_until='domcontentloaded')
        page.get_by_role('button',name='Библиотека').click(timeout=15000)
        expect(page.get_by_role('button',name='Открыть: Synthetic clip 1',exact=True)).to_be_visible(timeout=15000)
        assert page.evaluate("localStorage.getItem('ytgrabber.offline.owner.v1')")
        page.wait_for_function('navigator.serviceWorker.controller !== null',timeout=45000)
        print('SW ready',flush=True)
        card=page.locator('app-media-card').filter(has_text='Synthetic clip 1')
        menu=card.get_by_role('button',name='Действия: Synthetic clip 1',exact=True)
        actions=page.get_by_role('dialog',name='Действия: Synthetic clip 1')
        menu.click()
        actions.get_by_role('button',name='Сохранить офлайн',exact=True).click()
        expect(card.get_by_text('Офлайн',exact=True)).to_be_visible(timeout=15000)

        context.set_offline(True)
        page.reload(wait_until='domcontentloaded',timeout=30000)
        expect(page.get_by_text('Последняя синхронизация',exact=False)).to_be_visible(timeout=20000)
        media_requests=[]
        def record_media(request):
            if request.url.startswith(base+'/media/'):
                media_requests.append(request.url)
        page.on('request',record_media)
        # Force media playback failure, while permitting separate download blobs.
        page.evaluate("""() => {
            const create = URL.createObjectURL;
            URL.createObjectURL = (blob) => {
                const url = create.call(URL, blob);
                if (blob.type.startsWith('video/') && !(blob instanceof File)) URL.revokeObjectURL(url);
                if (blob.type === 'application/octet-stream') window.exportBlob = {type:blob.type,size:blob.size};
                return url;
            };
            window.shareCalls = 0;
            Object.defineProperty(navigator,'share',{
                configurable:true,value:async()=>{ window.shareCalls++; throw new Error('unexpected share'); }
            });
            Object.defineProperty(navigator,'canShare',{configurable:true,value:()=>true});
        }""")
        page.get_by_role('button',name='Открыть: Synthetic clip 1',exact=True).click()
        expect(page.get_by_text('Не удалось воспроизвести локальную копию.',exact=False)).to_be_visible(timeout=15000)
        save=page.get_by_role('link',name='Сохранить в Файлы',exact=True)
        expect(save).to_be_visible(timeout=15000)
        expect(page.get_by_role('button',name='Открыть в другом приложении')).to_have_count(0)
        expect(page.get_by_role('button',name='Проверить совместимость на сервере')).to_have_count(0)
        original=root/'media'/'fixture.mp4'
        expected_hash=hashlib.sha256(original.read_bytes()).hexdigest()
        assert page.evaluate('window.exportBlob') == {'type':'application/octet-stream','size':original.stat().st_size}
        with page.expect_download(timeout=15000) as received:
            save.click()
        download=received.value
        assert download.suggested_filename=='Synthetic clip 1.mp4',download.suggested_filename
        assert hashlib.sha256(pathlib.Path(download.path()).read_bytes()).hexdigest()==expected_hash
        assert page.evaluate('window.shareCalls') == 0
        assert media_requests == [],media_requests
        page.locator('app-video-player-modal').get_by_role('button',name='Закрыть').click()
        expect(card.get_by_text('Офлайн',exact=True)).to_be_visible()
        print('ACTUAL BROWSER DOWNLOAD: EXACT LOCAL BYTES, ZERO NETWORK MEDIA REQUESTS',flush=True)
        browser.close()
    print('PASS: local export without system app assumptions or server URL',flush=True)
finally:
    proc.terminate(); proc.wait(timeout=10)
    shutil.rmtree(root, ignore_errors=True)
