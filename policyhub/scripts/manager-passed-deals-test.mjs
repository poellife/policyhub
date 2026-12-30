/* =====================================================================
   A portfolio manager can see passed (and closed) deals in their own
   entities, and nobody else's.

     - A deal passed in the manager's entity stays on their list, opens,
       and can be reopened by them.
     - A deal passed in another entity is not on their list and is "not
       found" if asked for directly.
     - Investors still never see a passed deal.
     - On screen: "Show all" brings the passed deal up for the manager.
   Idempotent: fixtures use a fixed prefix, removed first and last.
   ===================================================================== */
import { chromium } from 'playwright';
import { BASE, ADMIN, MANAGER1, INVESTOR1, login } from './test-config.mjs';

const PREFIX = 'MGRPASS';
const fails = [], errs = [];
const check = (name, ok, extra = '') => {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) fails.push(name);
};
const iso = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
const call = (cookie) => async (path, opts = {}) => {
  const r = await fetch(`${BASE}/api${path}`, { ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    headers: { Cookie: cookie, 'Content-Type': 'application/json' } });
  let body = null; try { body = await r.json(); } catch { /* none */ }
  return { status: r.status, body };
};
const api = call(await login(ADMIN.email, ADMIN.password));
const pm1 = call(await login(MANAGER1.email, MANAGER1.password));
const inv = call(await login(INVESTOR1.email, INVESTOR1.password));
const funds = (await api('/funds')).body;
const LCG1 = funds.find((f) => f.code === 'LCG1'), LCG2 = funds.find((f) => f.code === 'LCG2');
const wipe = async () => {
  for (const o of ((await api('/opportunities')).body || []).filter((x) => String(x.policy_number).startsWith(PREFIX)))
    await api(`/opportunities/${o.id}`, { method: 'DELETE' });
};
await wipe();
const mk = async (tag, fund, last) => (await api('/opportunities', { method: 'POST', body: {
  policy_number: `${PREFIX}-${tag}`, carrier_name: 'Second Look Life', product_type: 'UL', face_amount: 3000000,
  insured_last_name: last, insured_first_name: 'Pat', insured_dob: '1944-01-01', insured_gender: 'F',
  insured_state: 'MI', le_months: 72, le_date: iso(-20), asking_price: 600000, annual_premium: 60000,
  expected_close: iso(30), offer_closes_on: iso(90), fund_id: fund.id } })).body;
const mine = await mk('MINE', LCG1, 'Ownbook');
const theirs = await mk('THEIRS', LCG2, 'Otherbook');
const closed = await mk('CLOSED', LCG1, 'Shutcase');
for (const o of [mine, theirs]) await api(`/opportunities/${o.id}`, { method: 'PUT', body: { status: 'Passed' } });
await api(`/opportunities/${closed.id}`, { method: 'PUT', body: { status: 'Closed' } });

const list = (await pm1('/opportunities')).body || [];
check('the manager’s list has the deal passed in their entity', list.find((o) => o.id === mine.id)?.status === 'Passed');
check('and the closed one', list.find((o) => o.id === closed.id)?.status === 'Closed');
check('and it opens', (await pm1(`/opportunities/${mine.id}`)).status === 200);
check('a deal passed in another entity is not on it', !list.some((o) => o.id === theirs.id));
check('and is not found if asked for', (await pm1(`/opportunities/${theirs.id}`)).status === 404);
check('the manager can reopen their own', (await pm1(`/opportunities/${mine.id}`, { method: 'PUT', body: { status: 'Open' } })).status === 200);
await pm1(`/opportunities/${mine.id}`, { method: 'PUT', body: { status: 'Passed' } });
check('an investor still does not see a passed deal',
  !((await inv('/opportunities')).body || []).some((o) => [mine.id, theirs.id].includes(o.id))
  && (await inv(`/opportunities/${mine.id}`)).status === 404);

const br = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const p = await (await br.newContext({ viewport: { width: 1400, height: 1000 } })).newPage();
p.on('pageerror', (e) => errs.push(e.message));
await p.goto(BASE);
await p.fill('#email', MANAGER1.email);
await p.fill('#password', MANAGER1.password);
await p.click('button[type=submit]');
await p.waitForSelector('.kpi-row', { timeout: 20000 });
await p.goto(`${BASE}/#/opportunities`);
await p.waitForSelector('#oppShowAll', { timeout: 20000 });
check('before Show all, the passed deal is not on screen', !(await p.locator('#main').innerText()).includes('Ownbook'));
await p.click('#oppShowAll');
await p.waitForTimeout(1200);
const text = await p.locator('#main').innerText();
check('Show all brings up the passed deal and the closed one', text.includes('Ownbook') && text.includes('Shutcase'));
check('but not the other entity’s', !text.includes('Otherbook'));
await p.goto(`${BASE}/#/opportunity/${mine.id}`);
await p.waitForSelector('#reopenOppBtn', { timeout: 20000 });
check('and the deal page offers Reopen', await p.locator('#reopenOppBtn').count() === 1);
check('no script errors', errs.length === 0, errs.slice(0, 2).join(' | '));
await br.close();
await wipe();
console.log(`\n${fails.length ? `FAILED: ${fails.join(', ')}` : 'All manager passed-deal checks passed.'}`);
process.exit(fails.length ? 1 : 0);
