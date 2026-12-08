import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const puppeteer = require(require.resolve('puppeteer-core', {
  paths: [process.env.SMOKE_DEPS || new URL('../../../test/', import.meta.url).pathname, process.cwd()]
}));
const downloadDir = mkdtempSync(join(tmpdir(), 'yipiao-smoke-'));
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
  args: ['--no-sandbox']
});

try {
  for (const file of ['index.html', 'index-en.html']) {
    const cn = file === 'index.html';
    const newAddress = cn ? '上海市浦东新区临港大道 88 号' : '88 Lingang Avenue, Pudong New Area, Shanghai, China';
    const oldAddress = cn ? '上海市浦东新区临港大道 8 号' : '8 Lingang Avenue, Pudong New Area, Shanghai, China';
    const url = new URL('../' + file, import.meta.url);
    const scripts = [...readFileSync(url, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)];
    for (const [, script] of scripts) {
      execFileSync(process.execPath, ['--check', '-'], { input: script });
    }

    // Run the actual model and workflow helpers without a DOM or storage.
    const model = scripts.find(([, script]) => script.includes('function caseOrder'))[1];
    const actions = scripts.find(([, script]) => script.includes('function loadReturn'))[1];
    const helpers = scripts.find(([, script]) => script.includes('function checkedNow'))[1];
    const fixture = vm.createContext({ assert, nowStr: () => '00:00', render() {}, toast() {} });
    vm.runInContext(model + actions + helpers.slice(0, helpers.indexOf('function tourPhase')) + `
      const order = O();
      order.precheck = runPrecheck(order);
      assert.equal(keyDiffKeys(order).join(','), 'qty,addr');
      for (const [key, value] of [['qty', '100' + quantityUnit(order)], ['addr', ADDR_NEW]]) {
        order.confirmations[key] = { value, basis: 'Source verified', dataVersion: 2, status: 'Valid' };
      }
      applyConfirmations();
      assert.equal(order.dataVersion, 3);
      assert.equal(canGenerateDraft(order), false);
      order.precheck = runPrecheck(order);
      assert.equal(keyDiffKeys(order).length, 0);
      assert.equal(canGenerateDraft(order), true);
      genDraft();
      assert.equal(submitBlocker(order), '');
      recordSubmit();
      loadReturn('old');
      assert.equal(order.returnCheck.ok, false);
      loadReturn('fixed');
      assert.equal(verificationComplete(order), true);
    `, fixture);

    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const click = action => page.click('#page button[onclick="' + action + '"]');
    const nav = index => page.click('#nav button:nth-child(' + index + ')');
    const snapshot = () => page.evaluate(() => ({
      order: O(), role: S.role, landing: LANDING, tour: TOUR.active,
      keys: keyDiffKeys(O()), pending: pendingConfirmKeys(O()),
      canDraft: canGenerateDraft(O()), submitBlocker: submitBlocker(O()),
      complete: verificationComplete(O()), status: ticketStatus(O()),
      currentSubmission: currentSubmission(O())
    }));
    await page.goto(url.href);
    await page.evaluate(() => {
      const sample = O();
      [sample.from, sample.to] = [sample.to, sample.from];
      sample.docs.find(doc => doc.id === 'ci').fields.addr.v = 'Legacy sample address';
      sample.submissions = [{ version: 3 }];
      S.orders.push(blankOrder('YP-LEGACY-BLANK', { name: 'Saved blank order' }));
      save();
    });
    await page.reload();
    const migrated = (await snapshot()).order;
    assert.match(migrated.from, /Antwerp/);
    assert.match(migrated.to, /Shanghai/);
    assert.equal(migrated.docs.find(doc => doc.id === 'ci').fields.addr.v, newAddress);
    assert.equal(migrated.docs.find(doc => doc.id === 'si').fields.addr.v, oldAddress);
    assert.deepEqual(migrated.submissions, []);
    assert.equal(await page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem(LS_KEY));
      return saved.orders.some(order => order.id === 'YP-LEGACY-BLANK')
        && saved.orders.find(order => order.id === O().id).from === O().from;
    }), true);
    await page.click('.lp-main');
    await page.click('#appRoot button[onclick="loadCase(true)"]');
    await click('doPrecheck()');
    let state = await snapshot();
    assert.deepEqual(state.keys, ['qty', 'addr']);
    assert.equal(state.order.precheck.rows.find(row => row.key === 'marks').status, 'unc');
    assert.equal(state.canDraft, false);
    await nav(3);
    await click('sendConfirmRequest()');
    assert.equal((await snapshot()).order.confirmRequested, 2);
    await page.click('#appRoot button[onclick="showLanding()"]');
    await page.click('#landing button[onclick="openJoin()"]');
    await page.type('#jf_code', ' yp16a2b8 ');
    await page.click('#modalRoot button[onclick="doJoin()"]');
    state = await snapshot();
    assert.equal(state.landing, false);
    assert.equal(state.tour, false);
    assert.ok(['出口企业', 'Exporter'].includes(state.role));
    await page.type('#cf_qty', '100');
    await page.type('#cf_qty_basis', 'Packing list and invoice');
    await page.click('#page button[data-k="qty"]');
    await page.click('input[name="cf_addr"][value="' + newAddress + '"]');
    await page.type('#cf_addr_basis', 'Consignee written address update');
    await page.click('#page button[data-k="addr"]');
    assert.deepEqual((await snapshot()).pending, []);
    await page.reload();
    assert.equal((await snapshot()).order.confirmations.addr.dataVersion, 2);
    await page.click('#roles button:first-child');
    await nav(2);
    await click('applyConfirmations()');
    state = await snapshot();
    assert.equal(state.order.dataVersion, 3);
    assert.equal(state.canDraft, false);
    await click('doPrecheck()');
    state = await snapshot();
    assert.deepEqual(state.keys, []);
    assert.equal(state.canDraft, true);
    await nav(4);
    await click('genDraft()');
    assert.equal((await snapshot()).submitBlocker, '');
    const client = await page.createCDPSession();
    await client.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir });
    await click('exportDraft()');
    for (let i = 0; i < 50 && !readdirSync(downloadDir).some(name => name.endsWith('.xlsx')); i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const [xlsx] = readdirSync(downloadDir).filter(name => name.endsWith('.xlsx'));
    assert.match(xlsx, /V3\.xlsx$/);
    const sheet = execFileSync('unzip', ['-p', join(downloadDir, xlsx), 'xl/worksheets/sheet1.xml'], { encoding: 'utf8' });
    for (const expected of ['OL-ANR-20261120-001', 'Nord Living BV', 'Shanghai', 'Antwerp', newAddress, 'YP-ANR-100',
      cn ? '上海甬通家具有限公司' : 'Shanghai Yongtong Furniture Co., Ltd.']) {
      assert.ok(sheet.includes(expected), 'Missing from exported SI: ' + expected);
    }
    rmSync(join(downloadDir, xlsx));
    await click('recordSubmit()');
    state = await snapshot();
    assert.equal(state.currentSubmission.draftRevision, state.order.draft.revision);
    const submitted = state.currentSubmission;
    await click("loadReturn('old')");
    state = await snapshot();
    assert.equal(state.order.returnCheck.ok, false);
    assert.deepEqual(state.order.returnCheck.mism.map(m => m.key), ['addr']);
    assert.equal(state.complete, false);
    await click("loadReturn('fixed')");
    assert.equal((await snapshot()).complete, true);
    await page.reload();
    state = await snapshot();
    assert.equal(state.complete, true);
    assert.deepEqual(state.currentSubmission, submitted);

    await page.click('#appRoot button[onclick="openNew()"]');
    await page.type('#nf_name', 'Blank export smoke');
    await page.type('#nf_from', 'Shanghai');
    await page.type('#nf_to', 'Rotterdam');
    await page.type('#nf_shipper', 'Example Exporter');
    await page.type('#nf_booking', 'OL-SHA-SMOKE');
    await page.click('#modalRoot button[onclick="doNew()"]');
    const blank = (await snapshot()).order;
    assert.equal(blank.docs.length, 0);
    assert.match(blank.invite, /^YP[A-Z0-9]{6}$/);
    assert.equal(blank.bookingNo, 'OL-SHA-SMOKE');
    await nav(2);
    await click('importSample()');
    await click('doPrecheck()');
    const ignore = '#page button[onclick="ignoreDiff(this)"][data-k="qty"]';
    await page.click(ignore);
    assert.deepEqual((await snapshot()).pending, ['qty', 'addr']);
    await page.$eval(ignore, button => { button.parentElement.querySelector('input').value = 'Covered separately'; });
    await page.click(ignore);
    state = await snapshot();
    assert.deepEqual(state.keys, ['addr']);
    assert.deepEqual(state.pending, ['addr']);
    assert.equal(state.order.confirmations.qty.status, 'ignored');
    assert.equal(state.order.confirmations.qty.basis, 'Covered separately');
    assert.equal(state.order.docs.find(doc => doc.id === 'si').fields.qty.v, file === 'index.html' ? '120 箱' : '120 cartons');
    assert.equal(state.canDraft, false);
    await page.reload();
    state = await snapshot();
    assert.equal(state.order.id, blank.id);
    assert.equal(state.order.docs.length, 3);
    await page.click('#appRoot button[onclick="loadCase(true)"]');
    state = await snapshot();
    assert.equal(state.order.dataVersion, 2);
    assert.deepEqual(state.order.submissions, []);
    assert.equal(await page.evaluate(id => S.orders.find(o => o.id === id).docs.length, blank.id), 3);
    assert.deepEqual(errors, []);
    await context.close();
    console.log(file + ': syntax, saved sample migration, pure workflow, invite-to-return workflow, XLSX, blank order/import, ignore, reload and case reset passed');
  }
} finally {
  await browser.close();
  rmSync(downloadDir, { recursive: true, force: true });
}
