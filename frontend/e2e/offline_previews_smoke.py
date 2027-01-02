"""Real browser test: unpinned video/audio covers, reload, and account cleanup.

Uses a local server with generated test media, never a real ytgrabber instance.
Requires Playwright Chromium and ffmpeg, production Angular build and Go server.
"""
import argparse
import os
import pathlib
import re
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--server', required=True, type=pathlib.Path)
parser.add_argument('--web', required=True, type=pathlib.Path)
parser.add_argument('--chromium', type=pathlib.Path)
args = parser.parse_args()
server, web = args.server.resolve(strict=True), args.web.resolve(strict=True)
assert (web / 'ngsw.json').is_file(), 'Use a production PWA build'

with tempfile.TemporaryDirectory(prefix='ytg-preview-browser-') as name:
    root = pathlib.Path(name)
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        address = f'127.0.0.1:{sock.getsockname()[1]}'
    base = f'http://{address}'
    for folder in ('data', 'media', 'home'):
        (root / folder).mkdir()
    media = root / 'media'
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
                    'color=c=purple:size=128x72:rate=25', '-t', '1', '-pix_fmt', 'yuv420p',
                    '-c:v', 'libx264', '-an', str(media/'clip.mp4')], check=True)
    shutil.copyfile(media/'clip.mp4', media/'clip2.mp4')
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
                    'anullsrc=r=16000:cl=mono', '-t', '1', str(media/'silent.wav')], check=True)
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-i', str(media/'clip.mp4'),
                    '-frames:v', '1', str(media/'cover.jpg')], check=True)
    with open(root/'server.log', 'w') as log:
        proc = subprocess.Popen([str(server), '-listen', address, '-data', str(root/'data'),
                                 '-media', str(media), '-web', str(web)],
                                env=os.environ | {'HOME': str(root/'home'), 'YTG_TOKEN': 'preview-local-test-code',
                                                  'YTG_TOOLS': 'system', 'YTG_YTDLP_UPDATE': '0'},
                                stdout=log, stderr=subprocess.STDOUT)
        try:
            time.sleep(1)
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=str(args.chromium) if args.chromium else None,
                                             headless=True, args=['--no-proxy-server'])
                context = browser.new_context(viewport={'width': 390, 'height': 844}, is_mobile=True,
                                              has_touch=True)
                session = context.request.post(base+'/api/v1/session', data={'code': 'preview-local-test-code',
                                                'name': 'Fixture A', 'deviceName': 'Test device'})
                assert session.ok
                user = session.json()['user']['id']
                with sqlite3.connect(root/'data'/'ytgrabber.db') as db:
                    for ident, title, kind, file in [('v1', 'Unpinned video 1', 'video', 'clip.mp4'),
                                                     ('v2', 'Unpinned video 2', 'video', 'clip2.mp4'),
                                                     ('a1', 'Unpinned audio', 'audio', 'silent.wav')]:
                        db.execute('INSERT INTO videos (id,title,source_url,media_kind,file_path,thumbnail_path,duration_seconds,downloaded_at,position_seconds,user_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
                                   (ident, title, '', kind, str(media/file), str(media/'cover.jpg'), 1,
                                    '2027-01-01T00:00:00Z', 0, user))
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(base, wait_until='domcontentloaded')
                page.get_by_role('button', name='Библиотека').click(timeout=15000)
                page.wait_for_function('navigator.serviceWorker.controller !== null', timeout=45000)
                def check_image(title):
                    card = page.locator('app-media-card').filter(has_text=title)
                    image = card.locator('img')
                    expect(image).to_have_attribute('src', re.compile(r'^blob:'), timeout=15000)
                    assert image.evaluate('(img) => img.decode().then(() => img.naturalWidth > 0)')
                    expect(card.get_by_text('Офлайн', exact=True)).to_have_count(0)
                check_image('Unpinned video 1')
                check_image('Unpinned video 2')
                page.get_by_role('button', name=re.compile('^Аудио')).click()
                check_image('Unpinned audio')
                print('All three unpinned previews cached and displayed', flush=True)
                context.set_offline(True)
                page.reload(wait_until='domcontentloaded', timeout=30000)
                expect(page.get_by_text('Последняя синхронизация', exact=False)).to_be_visible(timeout=20000)
                check_image('Unpinned video 1')
                check_image('Unpinned video 2')
                expect(page.get_by_text('Только онлайн', exact=True)).to_have_count(2)
                page.get_by_role('button', name=re.compile('^Аудио')).click()
                check_image('Unpinned audio')
                expect(page.get_by_text('Только онлайн', exact=True)).to_have_count(1)
                print('All three previews survived offline cold reload, no media pinned', flush=True)
                context.set_offline(False)
                expect(page.get_by_role('button', name='Настройки')).to_be_visible(timeout=15000)
                invite = context.request.post(base+'/api/v1/users/invites', data={'role': 'user'})
                assert invite.ok
                second = context.request.post(base+'/api/v1/session', data={'code': invite.json()['code'],
                                              'name': 'Fixture B', 'deviceName': 'Other device'})
                assert second.ok
                page.reload(wait_until='domcontentloaded')
                page.get_by_role('button', name='Библиотека').click(timeout=15000)
                expect(page.locator('app-media-card')).to_have_count(0)
                assert page.evaluate('''() => new Promise((resolve, reject) => {
                    const r = indexedDB.open('ytgrabber-offline-covers-v1', 1);
                    r.onsuccess = () => {
                        const db = r.result;
                        const q = db.transaction('covers').objectStore('covers').count();
                        q.onsuccess = () => { resolve(q.result); db.close(); };
                        q.onerror = () => reject(q.error);
                    };
                    r.onerror = () => reject(r.error);
                })''') == 0
                context.set_offline(True)
                page.reload(wait_until='domcontentloaded')
                expect(page.get_by_text('Последняя синхронизация', exact=False)).to_be_visible(timeout=15000)
                expect(page.locator('app-media-card')).to_have_count(0)
                assert not errors, errors
                print('Account switch purged previous cover storage, no offline leakage', flush=True)
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
