/* =====================================================================
   A matured policy stays in the Maturities section.

     - Clicking a row of the Maturities register opens the policy under the
       Maturities tab (#/maturity/id), not under Policies.
     - Previous / Next (and the arrow keys) walk the matured policies, in
       the order the register shows them, with "n of N" counting only them.
     - The way back is "All maturities".
     - A matured policy reached any other way (an old #/policy link) is
       sent into the Maturities section too.
     - An active policy is unchanged: Policies tab, walks the active book.
   Idempotent: fixtures use a fixed prefix, removed first and last.
   ===================================================================== */
import { chromium } from 'playwright';
import { BASE, ADMIN, login } from './test-config.mjs';

const PREFIX = 'MATWALK';
const fails = [], errs = [];
const check = (name, ok, extra = '') => {
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!ok) fails.push(name);
};
const iso = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
const admin = await login(ADMIN.email, ADMIN.password);
const api = async (p, o = {}) => { const r = await fetch(`${BASE}/api${p}`, { ...o,
  body: o.body ? JSON.stringify(o.body) : undefined, headers: { Cookie: admin, 'Content-Type': 'application/json' } });
  try { return await r.json(); } catch { return null; } };
const wipe = async () => {
  for (const st of ['', 'Matured'])
    for (const x of ((await api(`/policies?status=${st}`)) || []).filter((y) => String(y.policy_number).startsWith(PREFIX))) {
      const d = await api(`/policies/${x.id}`);
      if (d?.insured_id) await api(`/insureds/${d.insured_id}`, { method: 'PUT', body: { date_of_death: null } });
      await api(`/policies/${x.id}`, { method: 'DELETE', body: { confirm: x.policy_number } });
    }
};
await wipe();
const mk = async (tag, last, died) => {
  const p = await api('/policies', { method: 'POST', body: { policy_number: `${PREFIX}-${tag}`, carrier_name: 'Walk Life',
    product_type: 'UL', fund_code: 'LCG1', face_amount: 1000000, insured_last_name: last,
    insured_first_name: 'Mo', dob: '1936-01-01' } });
  if (died) await api(`/insureds/${p.insured_id}`, { method: 'PUT', body: { date_of_death: iso(-died) } });
  return p;
};
/* Three matured, on different dates (the register opens newest first), and
   two still running. */
const M1 = await mk('M1', 'Walkone', 10), M2 = await mk('M2', 'Walktwo', 20), M3 = await mk('M3', 'Walkthree', 30);
const A1 = await mk('A1', 'Activeone'), A2 = await mk('A2', 'Activetwo');

const br = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const p = await (await br.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
p.on('pageerror', (e) => errs.push(e.message));
await p.goto(BASE);
await p.fill('#email', ADMIN.email);
await p.fill('#password', ADMIN.password);
await p.click('button[type=submit]');
await p.waitForSelector('.kpi-row', { timeout: 20000 });
const activeTab = async () => (await p.locator('.nav a.active').first().innerText()).trim();
const title = async () => (await p.locator('h1').first().innerText()).trim();
const count = async () => (await p.locator('.policy-walk .muted').innerText()).trim();

console.log('FROM THE MATURITIES REGISTER');
await p.goto(`${BASE}/#/maturities`);
await p.waitForSelector(`tr[data-id="${M1.id}"]`, { timeout: 20000 });
const order = await p.locator('tr.clickable[data-id]').evaluateAll((trs) => trs.map((t) => Number(t.dataset.id)));
const total = order.length;
const first = order[0];
await p.click(`tr[data-id="${first}"] td:nth-child(2)`);
await p.waitForSelector('#nextPolicyBtn', { timeout: 20000 });
check('the policy opens at a Maturities address', new RegExp(`#/maturity/${first}$`).test(p.url()), p.url());
check('under the Maturities tab', /maturities/i.test(await activeTab()), await activeTab());
check('with the way back to the register', /all maturities/i.test(await p.locator('.policy-walk a').innerText()));
check('counting only matured policies', (await count()) === `1 of ${total}`, await count());
check('Previous is off on the first one', await p.locator('#prevPolicyBtn').isDisabled());
await p.click('#nextPolicyBtn');
await p.waitForFunction((id) => location.hash === `#/maturity/${id}`, order[1], { timeout: 20000 });
await p.waitForTimeout(600);
check('Next goes to the next matured policy, in the register’s order', (await count()) === `2 of ${total}`, await count());
check('still under Maturities', /maturities/i.test(await activeTab()));
await p.keyboard.press('ArrowRight');
await p.waitForFunction((id) => location.hash === `#/maturity/${id}`, order[2], { timeout: 20000 });
check('the right arrow key walks on', true);
await p.click('#prevPolicyBtn');
await p.waitForFunction((id) => location.hash === `#/maturity/${id}`, order[1], { timeout: 20000 });
check('and Previous walks back', true);
const walked = new Set(order);
check('the walk never leaves the matured policies', !walked.has(A1.id) && !walked.has(A2.id)
  && [M1.id, M2.id, M3.id].every((id) => walked.has(id)));
await p.click('.tabs button[data-tab="transactions"]');
await p.waitForTimeout(800);
check('changing tab on the policy keeps it in Maturities', /#\/maturity\//.test(p.url()) && /maturities/i.test(await activeTab()));
await p.click('.tabs button[data-tab="overview"]');
await p.click('.policy-walk a');
await p.waitForSelector(`tr[data-id="${M1.id}"]`, { timeout: 20000 });
check('the way back lands on the register', /#\/maturities$/.test(p.url()));

console.log('\nREACHED ANOTHER WAY');
await p.goto(`${BASE}/#/policy/${M2.id}`);
await p.waitForFunction((id) => location.hash === `#/maturity/${id}`, M2.id, { timeout: 20000 });
await p.waitForSelector('#nextPolicyBtn', { timeout: 20000 });
check('an old policy link to a matured policy is sent into Maturities', /maturities/i.test(await activeTab()));
await p.reload();
await p.waitForSelector('#nextPolicyBtn', { timeout: 20000 });
check('and a reload there still has the walk', /of \d+/.test(await count()) && (await count()).endsWith(`of ${total}`), await count());

console.log('\nAN ACTIVE POLICY IS UNCHANGED');
await p.goto(`${BASE}/#/policies`);
await p.waitForSelector(`tr[data-id="${A1.id}"]`, { timeout: 20000 });
await p.click(`tr[data-id="${A1.id}"] td:nth-child(3)`);
await p.waitForSelector('.policy-walk', { timeout: 20000 });
check('it opens under Policies', new RegExp(`#/policy/${A1.id}$`).test(p.url()) && /policies/i.test(await activeTab()), `${p.url()} ${await activeTab()}`);
check('with "All policies" as the way back', /all policies/i.test(await p.locator('.policy-walk a').innerText()));
check('no script errors', errs.length === 0, errs.slice(0, 2).join(' | '));
await br.close();
await wipe();
console.log(`\n${fails.length ? `FAILED: ${fails.join(', ')}` : 'All maturity walk checks passed.'}`);
process.exit(fails.length ? 1 : 0);
