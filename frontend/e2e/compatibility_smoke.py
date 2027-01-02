"""Real server/Chromium compatibility workflow, synthetic media only."""
import argparse
import json
import os
import pathlib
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
server = args.server.resolve(strict=True)
web = args.web.resolve(strict=True)

with tempfile.TemporaryDirectory(prefix='ytg-codec-') as tmp:
    root = pathlib.Path(tmp)
    for folder in ('data', 'media', 'home'):
        (root / folder).mkdir()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        address = f'127.0.0.1:{sock.getsockname()[1]}'
    base = f'http://{address}'
    with (root / 'server.log').open('w') as log:
        proc = subprocess.Popen(
            [str(server), '-listen', address, '-data', str(root/'data'),
             '-media', str(root/'media'), '-web', str(web)],
            env=os.environ | {
                'HOME': str(root/'home'), 'YTG_TOKEN': 'codec-e2e-local-code',
                'YTG_TOOLS': 'system', 'YTG_YTDLP_UPDATE': '0',
            },
            stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            time.sleep(1)
            with sync_playwright() as pw:
                browser = pw.chromium.launch(
                    executable_path=str(args.chromium) if args.chromium else None,
                    headless=True, args=['--no-proxy-server'],
                )
                context = browser.new_context(
                    viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True
                )
                auth = context.request.post(base+'/api/v1/session', data={
                    'code': 'codec-e2e-local-code', 'name': 'Fixture', 'deviceName': 'Phone',
                })
                assert auth.ok, auth.status
                user_id = auth.json()['user']['id']
                media_dir = root/'media' if user_id == 'local' else root/'media'/user_id
                media_dir.mkdir(exist_ok=True)
                source = media_dir/'synthetic.webm'
                subprocess.run([
                    'ffmpeg', '-hide_banner', '-loglevel', 'error',
                    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
                    '-t', '3', '-c:v', 'libvpx-vp9', '-c:a', 'libopus', str(source),
                ], check=True)
                original_revision = '2027-01-01T00:00:00Z'
                with sqlite3.connect(root/'data'/'ytgrabber.db') as db:
                    db.execute(
                        "INSERT INTO videos (id,title,source_url,media_kind,file_path,thumbnail_path,"
                        "duration_seconds,downloaded_at,position_seconds,user_id) VALUES (?,?,?,?,?,?,?,?,?,?)",
                        ('v1','Compatibility fixture','','video',str(source),'',3,original_revision,0,user_id),
                    )
                page = context.new_page()
                errors = []
                page.on('pageerror', lambda e: errors.append(str(e)))
                page.goto(base, wait_until='domcontentloaded')
                page.get_by_role('button', name='Библиотека').click(timeout=15000)
                card = page.locator('app-media-card').filter(has_text='Compatibility fixture')
                expect(card).to_be_visible(timeout=15000)
                # Record offline bytes before conversion to prove the old copy is invalidated on revision change.
                menu = card.get_by_role('button', name='Действия: Compatibility fixture')
                actions = page.get_by_role('dialog', name='Действия: Compatibility fixture')
                menu.click()
                actions.get_by_role('button', name='Сохранить офлайн', exact=True).click()
                expect(card.get_by_text('Офлайн', exact=True)).to_be_visible(timeout=15000)
                menu.click()
                actions.get_by_role('button', name='Совместимость видео').click()
                diag = page.get_by_role('dialog', name='Совместимость видео')
                expect(diag).to_contain_text('vp9', timeout=15000)
                expect(diag).to_contain_text('opus')
                expect(diag).to_contain_text('файл будет удалён')
                assert source.exists(), 'diagnosis must not replace original'
                diag.get_by_role('button', name='Преобразовать и заменить').click()
                expect(diag).to_contain_text('Файл заменён проверенной совместимой версией', timeout=60000)
                diag.get_by_role('button', name='Готово').click()
                expect(card.get_by_text('Офлайн', exact=True)).to_have_count(0, timeout=15000)
                with sqlite3.connect(root/'data'/'ytgrabber.db') as db:
                    path, revision = db.execute(
                        'SELECT file_path, downloaded_at FROM videos WHERE id=?', ('v1',)
                    ).fetchone()
                assert revision != original_revision
                result = pathlib.Path(path)
                assert result.is_file() and result.suffix == '.mp4'
                assert result != source and not source.exists(), (result, source)
                probe = json.loads(subprocess.check_output([
                    'ffprobe', '-v', 'error', '-show_streams', '-of', 'json', str(result)
                ]))
                assert {s['codec_name'] for s in probe['streams']} >= {'h264', 'aac'}
                menu.click()
                actions.get_by_role('button', name='Сохранить офлайн', exact=True).click()
                expect(card.get_by_text('Офлайн', exact=True)).to_be_visible(timeout=15000)
                context.set_offline(True)
                page.reload(wait_until='domcontentloaded')
                expect(page.get_by_text('Последняя синхронизация', exact=False)).to_be_visible(timeout=15000)
                card.get_by_role('button', name='Открыть: Compatibility fixture').click()
                page.wait_for_function("document.querySelector('video')?.readyState >= 2", timeout=15000)
                assert page.locator('video').evaluate("v=>v.src.startsWith('blob:')")
                assert not errors, errors
                print('PASS: probe -> explicit verified replacement -> old offline copy invalidated -> new offline playback')
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
