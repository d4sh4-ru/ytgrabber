"""Optional real-browser integration smoke for offline PWA; synthetic media only.

Requires a locally built ytgrabber-server, a production Angular build,
Python Playwright + Chromium and ffmpeg. Never connects to a real ytgrabber.
"""
import argparse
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
        context=browser.new_context(viewport={'width':390,'height':844},device_scale_factor=2,is_mobile=True,has_touch=True)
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
        page.get_by_role('button',name='Настройки').click()
        quota=page.locator('#offline-limit')
        expect(quota).to_have_value(str(2*1024**3))
        quota.select_option(str(10*1024**3))
        expect(quota).to_have_value(str(10*1024**3))
        page.get_by_role('button',name='Библиотека').click()
        expect(page.locator('.library__offline')).to_contain_text('10 ГБ')
        page.reload(wait_until='domcontentloaded')
        page.get_by_role('button',name='Настройки').click(timeout=15000)
        expect(quota).to_have_value(str(10*1024**3))
        quota.select_option('none')
        expect(quota).to_have_value('none')
        if args.screenshots: page.locator('#s-offline').screenshot(path=str(args.screenshots/'quota.png'))
        page.get_by_role('button',name='Библиотека').click()
        expect(page.locator('.library__offline')).to_contain_text('без собственного лимита')
        print('QUOTA selection/reload/unlimited passed',flush=True)
        card=page.locator('app-media-card').filter(has_text='Synthetic clip 1')
        menu=card.get_by_role('button',name='Действия: Synthetic clip 1',exact=True)
        actions=page.get_by_role('dialog',name='Действия: Synthetic clip 1')
        expect(card.locator('.media-card__desktop-actions').first).not_to_be_visible()
        expect(menu).to_be_visible()
        assert menu.bounding_box()['width'] >= 44 and menu.bounding_box()['height'] >= 44
        menu.click()
        expect(actions).to_be_visible()
        expect(actions.get_by_role('link',name='Скачать на устройство')).to_be_visible()
        expect(actions.get_by_role('button',name='Поделиться ссылкой')).to_be_visible()
        expect(actions.get_by_role('button',name='Удалить',exact=True)).to_be_visible()
        save_action=actions.get_by_role('button',name='Сохранить офлайн',exact=True)
        expect(save_action).to_be_visible()
        assert save_action.bounding_box()['height'] >= 48
        assert save_action.evaluate("(el)=>getComputedStyle(el).display === 'flex'")
        expect(menu).to_have_attribute('aria-expanded','true')
        if args.screenshots: page.screenshot(path=str(args.screenshots/'mobile-menu.png'))
        page.keyboard.press('Escape')
        expect(actions).not_to_be_visible()
        expect(menu).to_have_attribute('aria-expanded','false')
        expect(menu).to_be_focused()
        menu.click()
        page.mouse.click(10,10)  # backdrop, not the player
        expect(actions).not_to_be_visible()
        expect(page.locator('video')).to_have_count(0)
        expect(menu).to_be_focused()

        # Desktop controls remain directly available and the overflow is hidden.
        desktop=browser.new_context(viewport={'width':1280,'height':900},
                                    storage_state=context.storage_state())
        desktop_page=desktop.new_page()
        desktop_page.goto(base,wait_until='domcontentloaded')
        desktop_page.get_by_role('button',name='Библиотека').click(timeout=15000)
        desktop_card=desktop_page.locator('app-media-card').filter(has_text='Synthetic clip 1')
        desktop_card.hover()
        expect(desktop_card.get_by_role('button',name='Действия: Synthetic clip 1')).not_to_be_visible()
        expect(desktop_card.get_by_role('link',name='Скачать на устройство')).to_be_visible()
        expect(desktop_card.get_by_role('button',name='Сохранить офлайн',exact=True)).to_be_visible()
        desktop.close()

        menu.click()
        actions.get_by_role('button',name='Сохранить офлайн',exact=True).click()
        expect(actions).not_to_be_visible()
        expect(card.get_by_text('Офлайн',exact=True)).to_be_visible(timeout=15000)
        expect(page.locator('video')).to_have_count(0)
        menu.click()
        expect(actions.get_by_role('button',name='Удалить копию',exact=True)).to_be_visible()
        actions.get_by_role('button',name='Закрыть меню').click()
        print('SAVED; mobile menu, keyboard/backdrop/focus and desktop controls passed',flush=True)
        page.get_by_role('button',name='Настройки').click()
        quota.select_option(str(2*1024**3))
        expect(quota).to_have_value(str(2*1024**3))
        page.get_by_role('button',name='Библиотека').click()
        expect(card.get_by_text('Офлайн',exact=True)).to_be_visible(timeout=15000)
        print('QUOTA lowering retained saved copy',flush=True)
        if args.screenshots: page.screenshot(path=str(args.screenshots/'online.png'))
        context.set_offline(True)
        page.reload(wait_until='domcontentloaded',timeout=30000)
        expect(page.get_by_text('Последняя синхронизация',exact=False)).to_be_visible(timeout=20000)
        expect(page.get_by_role('button',name='Открыть: Synthetic clip 1',exact=True)).to_be_visible()
        expect(page.get_by_text('Только онлайн',exact=True)).to_have_count(1)
        expect(page.get_by_role('button',name='Действия: Synthetic clip 2',exact=True)).to_have_count(0)
        menu.click()
        expect(actions.get_by_role('button',name='Удалить копию',exact=True)).to_be_visible()
        expect(actions.get_by_role('link',name='Скачать на устройство')).to_have_count(0)
        expect(actions.get_by_role('button',name='Удалить',exact=True)).to_have_count(0)
        expect(actions.get_by_role('button',name='Поделиться ссылкой')).to_have_count(0)
        if args.screenshots: page.screenshot(path=str(args.screenshots/'offline-menu.png'))
        actions.get_by_role('button',name='Закрыть меню').click()
        assert card.locator('img').get_attribute('src').startswith('blob:')
        print('OFFLINE cold reload and cover successful',flush=True)
        if args.screenshots: page.screenshot(path=str(args.screenshots/'offline.png'))
        page.get_by_role('button',name='Открыть: Synthetic clip 1',exact=True).click()
        video=page.locator('video')
        expect(video).to_be_visible()
        page.wait_for_function("document.querySelector('video').readyState >= 2",timeout=10000)
        print('LOCAL PLAYBACK',video.evaluate("(v)=>({src:v.src,duration:v.duration,readyState:v.readyState})"),flush=True)
        assert video.evaluate("(v)=>v.src.startsWith('blob:') && v.duration>=29")
        video.evaluate("(v)=>{v.currentTime=10;v.pause()}")
        page.wait_for_function("!document.querySelector('video').seeking && document.querySelector('video').currentTime >=9.9")
        page.get_by_role('button',name='Закрыть').click()
        page.wait_for_timeout(500)
        page.reload(wait_until='domcontentloaded')
        expect(page.get_by_text('Последняя синхронизация',exact=False)).to_be_visible(timeout=20000)
        page.get_by_role('button',name='Открыть: Synthetic clip 1',exact=True).click()
        page.wait_for_function("document.querySelector('video')?.readyState >= 2 && document.querySelector('video').currentTime >= 9.8",timeout=10000)
        print('OFFLINE POSITION persisted',flush=True)
        page.get_by_role('button',name='Закрыть').click()
        context.set_offline(False)
        expect(page.get_by_role('button',name='Настройки')).to_be_visible(timeout=15000)
        page.wait_for_function("!document.body.innerText.includes('Последняя синхронизация')")
        time.sleep(1.0)
        with sqlite3.connect(root/'data'/'ytgrabber.db') as db:
            pos=db.execute("select position_seconds from videos where id='v1'").fetchone()[0]
        print('POSITION sync',pos,flush=True)
        assert pos>=9.8, pos
        # Server response changes identity. Previous cache should disappear.
        invite=context.request.post(base+'/api/v1/users/invites',data={'role':'user'})
        print('INVITE',invite.status,flush=True); assert invite.ok
        other=context.request.post(base+'/api/v1/session',data={'code':invite.json()['code'],'name':'Fixture B','deviceName':'Test device B'})
        print('OTHER LOGIN',other.status,flush=True); assert other.ok
        page.reload(wait_until='domcontentloaded')
        page.get_by_role('button',name='Библиотека').click(timeout=15000)
        expect(page.get_by_role('button',name='Открыть: Synthetic clip 1',exact=True)).to_have_count(0,timeout=10000)
        marker=page.evaluate("JSON.parse(localStorage.getItem('ytgrabber.offline.owner.v1'))")
        assert marker['userId']==other.json()['user']['id'], marker
        print('ACCOUNT ISOLATION passed',flush=True)
        context.set_offline(True)
        page.reload(wait_until='domcontentloaded')
        expect(page.get_by_text('Последняя синхронизация',exact=False)).to_be_visible(timeout=15000)
        expect(page.get_by_role('button',name='Открыть: Synthetic clip 1',exact=True)).to_have_count(0)
        print('NEW ACCOUNT offline empty',flush=True)
        context.set_offline(False)
        expect(page.get_by_role('button',name='Настройки')).to_be_visible(timeout=15000)
        # Revoke the current account's device, then reload: the snapshot cannot grant access.
        logout=context.request.delete(base+'/api/v1/session')
        assert logout.status==204
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('app-login')).to_be_visible(timeout=15000)
        assert page.evaluate("localStorage.getItem('ytgrabber.offline.owner.v1')") is None
        context.set_offline(True)
        page.reload(wait_until='domcontentloaded')
        expect(page.locator('app-login')).to_be_visible(timeout=15000)
        expect(page.get_by_role('button',name='Открыть: Synthetic clip 1',exact=True)).to_have_count(0)
        print('REVOKED SESSION cannot restore offline library',flush=True)
        browser.close()
    print('PASS: offline reload, cover, seek, playback position, account isolation and session revocation',flush=True)
finally:
    proc.terminate(); proc.wait(timeout=10)
    shutil.rmtree(root, ignore_errors=True)
