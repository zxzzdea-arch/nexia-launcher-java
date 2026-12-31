// ทดสอบตัวเอง (เปิดด้วย env NEXIA_SELFTEST=<ไฟล์ผลลัพธ์>) — เรียก window.nexia ของจริงในหน้าจอจริง แล้วส่งผลกลับ
(async () => {
  const out = { pass: [], fail: [], errors: [], events: {} };
  window.addEventListener('error', (e) => out.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => out.errors.push('rej: ' + String(e.reason && e.reason.message || e.reason)));
  const ok = (name, cond, extra) => (cond ? out.pass : out.fail).push(name + (extra !== undefined ? ' → ' + JSON.stringify(extra).slice(0, 200) : ''));
  const t = async (name, fn) => { try { await fn(); } catch (e) { out.fail.push(name + ' ✗ ' + (e && e.message || e)); } };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const N = window.nexia;
  await wait(2500);
  ok('window.nexia มีครบ', N && Object.keys(N).length >= 80, N && Object.keys(N).length);
  ok('หน้าจอวาดแล้ว (.rail)', !!document.querySelector('.rail'));
  // ลากหน้าต่างได้ทั้ง Windows (app-region) และ Linux (--nx-region)
  { const reg = (sel) => { const el = document.querySelector(sel); if (!el) return 'missing'; const cs = getComputedStyle(el); return (cs.getPropertyValue('app-region') || cs.getPropertyValue('-webkit-app-region') || '').trim() || cs.getPropertyValue('--nx-region').trim(); };
    ok('แถบลากหน้าต่าง (.drag = drag, ปุ่ม = no-drag)', reg('.drag') === 'drag' && reg('.tb') === 'no-drag', reg('.drag') + '/' + reg('.tb')); }
  for (const ch of ['log', 'custom:importProgress']) out.events[ch] = 0;
  N.onLog(() => out.events.log++);
  await t('system', async () => { const s = await N.system(); ok('system: version + RAM', !!s.version && s.totalRam > 0, s); });
  await t('settings', async () => {
    await N.setSettings({ tone: 'light', defaultRam: 3072 });
    const s = await N.getSettings();
    ok('settings: บันทึกได้', s.tone === 'light' && s.defaultRam === 3072, s);
    await N.setSettings({ tone: 'dark', defaultRam: 0 });
    ok('settings: ทำงานเบื้องหลัง = เปิดเป็นค่าเริ่มต้น', s.background === true && !!document.getElementById('sBg'));
    ok('ปุ่มออกจากโปรแกรม', !!document.getElementById('quitBtn') && typeof document.getElementById('quitBtn').onclick === 'function');
  });
  await t('account', async () => { const a = await N.account(); ok('account: ยังไม่ล็อกอิน', a && a.current === null, a); });
  await t('list', async () => { try { await N.list(); ok('instances:list ต้องขอบัญชี', false); } catch (e) { ok('instances:list ไม่มีบัญชี → NO_ACCOUNT', /NO_ACCOUNT/.test(e.message), e.message); } });
  let cid = null;
  await t('custom', async () => {
    const m = await N.customCreate({ name: 'Self Test', mc_version: '1.20.1', loader: 'vanilla', ram_mb: 2048 });
    cid = m.id;
    ok('custom:create', /^c_/.test(m.id), m.id);
    const l = await N.customList();
    ok('custom:list มี instance ใหม่', l.some((x) => x.id === cid));
    const u = await N.customUpdate(cid, { name: 'Self Test 2' });
    ok('custom:update', u.name === 'Self Test 2');
    const mp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50, 0, 0, 0, 0]);
    const v = await N.customSetVideo(cid, mp4.buffer, 'video/mp4');
    ok('custom:setVideo (ส่งไฟล์ binary ผ่าน shim)', /^(http:\/\/asset\.localhost|asset:\/\/localhost)\//.test(v) && /t=video/.test(v), v);
    const ml = await N.modsLocal(cid);
    ok('mods:local', ml && Array.isArray(ml.disabled), ml);
    ok('content:watch', (await N.watchContent(cid)) === true);
    try { await N.play(cid); ok('play ต้องขอล็อกอิน', false); } catch (e) { ok('play ไม่มีบัญชี → LOGIN_REQUIRED', /LOGIN_REQUIRED/.test(e.message), e.message); }
    await N.customDelete(cid);
    ok('custom:delete', !(await N.customList()).some((x) => x.id === cid));
  });
  await t('java', async () => { const j = await N.javaDetect(); ok('java:detect', Array.isArray(j), j.length); });
  await t('versions', async () => { const v = await N.customMcVersions(false); ok('custom:mcVersions (เน็ต)', v.some((x) => x.id === '1.20.1'), v.length); });
  await t('loaders', async () => { const v = await N.customLoaderVersions('fabric', '1.20.1'); ok('custom:loaderVersions fabric', v.length > 0, v[0]); });
  await t('modrinth', async () => { const r = await N.exSearch({ kind: 'mod', query: 'sodium', inst: { mc_version: '1.20.1', loader: 'fabric' } }); ok('extras:search (Modrinth)', r.hits.length > 0, r.total); });
  await t('packs', async () => { const r = await N.packSearch({ query: '' }); ok('pack:search', r.hits.length > 0, r.total); });
  await t('updater', async () => { const u = await N.updaterState(); ok('updater:state', !!u.state, u); const c = await N.checkUpdate(); ok('updater:check', !!c.current, c); });
  await t('logs', async () => { const l = await N.launcherLog(); ok('logs:launcher', l.length > 0, l.length); });
  await t('presence', async () => { N.presence('settings'); ok('presence:view', true); });
  await t('running', async () => { ok('game:running = null', (await N.gameRunning()) === null); });
  await t('bad id', async () => { try { await N.modsLocal('../../etc'); ok('id แปลกต้องถูกปฏิเสธ', false); } catch (e) { ok('ปฏิเสธ id แปลก', /ไม่ถูกต้อง/.test(e.message), e.message); } });
  await t('net', async () => { const n = await N.netTest(); ok('net:test', n.res.length >= 10, n.res.filter((x) => !x.ok).map((x) => x.host)); });
  await wait(300);
  ok('event log ส่งมาถึงหน้าจอ', out.events.log > 0, out.events.log);
  ok('ไม่มี error ในหน้าจอ', out.errors.length === 0, out.errors);
  await window.__TAURI__.core.invoke('call', { ch: 'test:report', args: [out] });
})();
