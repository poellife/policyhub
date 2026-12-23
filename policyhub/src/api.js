import express from 'express';
import { createHash } from 'node:crypto';
// The rate engine lives under public/ because the browser loads it too: the
// what-if calculator recomputes as you type, and a second implementation
// would eventually disagree with this one.
import { analyzeFlows, poolFlows, ledgerFlows, flowsAfterCarry, netOfCarry, carryOn, CARRY_PCT,
         today, OUTFLOW_TYPES, afterCostOfCapital } from '../public/irr.js';
import { analyseOpportunity, addMonths } from './opportunity-analysis.js';
import { cleanArrangement } from '../public/policy-fields.js';
/* The same initials rule the one-pager and the covering email use. One
   implementation, so a name cannot leak from one of them and not the
   others. */
import { initialsOf, namesLeftIn } from '../public/initials.js';
import { recordExport, describeOrigin, clientIp } from './security.js';
import { cleanReport, reportPdf } from './report-pdf.js';
import { opportunityPdf } from './opportunity-pdf.js';
import { maturityPdf } from './maturity-pdf.js';
import { opportunityEmail } from './opportunity-email.js';
import { parse as parseCsv } from 'csv-parse/sync';
import {
  runSweep, runVendorFile, checkOnce, currentRun, syncPeople, estimateQueries, person as mwPerson,
  keyPresent, PROVIDERS, SOURCE_KINDS, VENDOR_FIELDS, scheduleSettings, LIKELY,
  LIFE_KINDS, overdueDays, overduePeople,
} from './mortality-watch.js';
import { createCase, caseStatus, casePdf, purgeCase, headline,
         leConfigured, leRunning } from './le-service.js';
import { sendMail, flushMail, mailReady, MAIL_KINDS, choosableKinds, appUrlProblem,
  appUrlMissing, mailFromProblem,
  MAIL_FIELDS, templateList, composeWith, forgetTemplates, queueMail } from './mail.js';
// The agreement template is under public/ for the same reason the rate engine
// is: the browser renders it for preview, and a second copy of the clauses
// would eventually differ from the one that was signed.
import { readPremiumStream, byYear } from './premium-stream.js';
import { renderAgreement, canonicalText, AGREEMENT_FIELDS } from '../public/agreement-template.js';
// One constant, read by both halves, so a half-updated deployment says so
// rather than failing later as an unexplained error code.
import { BUILD } from '../public/build.js';
import { agreementPdf } from './agreement-pdf.js';
import { q, pool, audit } from './db.js';
import { authenticate, requireRole, login, changePassword,
         createUser, updateUser, deleteUser, resetPassword, clearToken,
         hashPassword, issueToken } from './auth.js';
import { issueReset, lookupReset, consumeReset, tooManyResets, noteResetRequest,
         clearResetLocks, pause, RESET_REASON, RESET_TTL_MS, RESET_TTL_WORDS,
         INVITE_TTL_MS, INVITE_TTL_WORDS } from './password-reset.js';
// A tax number is the one field here that is encrypted rather than merely
// scoped: see the file for why, and for how the key is chosen.
import { sealField, openField, digitsOf, maskTaxId } from './secret-field.js';

const router = express.Router();
const canEdit = requireRole('admin', 'editor', 'manager');
const adminOrManager = requireRole('admin', 'manager');
/** Internal staff. Investors are deliberately excluded from every one of these. */
const staffOnly = requireRole('admin', 'editor', 'viewer', 'manager');

/* ------------------------------------------------------------------ *
 * Investor scoping
 *
 * An investor login may only ever reach policies it holds a percentage
 * of. That is enforced here, in the SQL, rather than in the UI — every
 * read endpoint passes `scopeId(req)` into an EXISTS check. A null scope
 * (staff) matches everything.
 * ------------------------------------------------------------------ */

const isInvestor = (req) => req.user?.role === 'investor';
const isManager  = (req) => req.user?.role === 'manager';
/* A CFO login: read-only, sees every policy owned by the entities it is
   given, through the investor's screens. Data scope is the manager's
   (fundScope below); what it may reach at all is the allowlist further
   down, CFO_PATHS. */
const isCfo      = (req) => req.user?.role === 'cfo';

/**
 * Two independent visibility scopes, never both active on one account:
 *   inv   — an investor sees only policies they hold a percentage of
 *   funds — a portfolio manager sees only policies owned by their entities
 * Both null for admin / editor / viewer, which means "the whole book".
 */
const scopeId = (req) => (isInvestor(req) ? Number(req.user.iid) || -1 : null);
const fundScope = (req) =>
  isManager(req) || isCfo(req)
    ? (req.user.fundIds && req.user.fundIds.length ? req.user.fundIds : [-1]) : null;

/**
 * Investors an administrator has put in this manager's hands by name.
 *
 * Null for anybody who is not a manager, meaning "no extra grants" rather
 * than "everybody" — it is only ever OR-ed with the entity scope, so a null
 * here can never widen an admin's or an investor's view.
 */
const grantedInvestors = (req) =>
  isManager(req) && req.user.investorIds?.length ? req.user.investorIds : null;

/**
 * Which of these investors is this caller allowed to name?
 *
 * Reading a directory and writing a name into it are different acts, and a
 * manager should not be able to hand a deal to — or allocate a policy to —
 * an investor they have no relationship with, even though guessing an id
 * costs nothing. Returns the ids that are out of bounds; empty means fine.
 *
 * The three grounds are exactly the three the investor directory admits, and
 * they have to stay exactly the same three. This once recognised only two of
 * them, and left out the plainest one — an investor an administrator filed
 * under the manager's own entity. The effect was a dropdown that offered a
 * name and a Save that refused it, which reads as a broken screen rather
 * than as a rule: a manager could see their own client, and could not
 * allocate a policy to them.
 */
async function investorsOutOfScope(req, ids) {
  if (!isManager(req) || !ids.length) return [];
  const { rows } = await q(
    `SELECT inv.id FROM investors inv
      WHERE inv.id = ANY($1)
        -- 1. filed under one of this manager's entities
        AND NOT EXISTS (SELECT 1 FROM investor_funds xf
                         WHERE xf.investor_id = inv.id AND xf.fund_id = ANY($2))
        -- 2. granted to them by name
        AND inv.id <> ALL(COALESCE($3::int[], '{}'))
        -- 3. already holding a position inside one of their entities
        AND NOT EXISTS (SELECT 1 FROM policy_investors pj JOIN policies pp ON pp.id = pj.policy_id
                         WHERE pj.investor_id = inv.id AND pp.fund_id = ANY($2))`,
    [ids, fundScope(req), grantedInvestors(req)]);
  return rows.map((r) => r.id);
}

/**
 * WHERE fragment limiting a row to what the caller may see.
 * `iP` is the investor-scope parameter index, `fP` the fund-scope one.
 */
const visibleTo = (policyCol, fundCol, iP, fP) =>
  `(($${iP}::int IS NULL OR EXISTS (
        SELECT 1 FROM policy_investors pix
         WHERE pix.policy_id = ${policyCol} AND pix.investor_id = $${iP}))
    AND ($${fP}::int[] IS NULL OR ${fundCol} = ANY($${fP})))`;

/** Back-compat shorthand where the fund column is the standard one. */
const ownedBy = (policyCol, iP, fP = null, fundCol = null) =>
  fP === null
    ? `($${iP}::int IS NULL OR EXISTS (
         SELECT 1 FROM policy_investors pix
          WHERE pix.policy_id = ${policyCol} AND pix.investor_id = $${iP}))`
    : visibleTo(policyCol, fundCol, iP, fP);

/** The investor's percentage of a policy, or 100 for everyone else. */
const shareOf = (policyCol, paramIndex) =>
  `COALESCE((SELECT pix.pct FROM policy_investors pix
              WHERE pix.policy_id = ${policyCol} AND pix.investor_id = $${paramIndex}), 100)`;

/* ------------------------------------------------------------------ *
 * Carried interest, in SQL
 *
 * The managing partner takes CARRY_PCT of the profit on each case, and an
 * investor is shown what is left. Every figure that represents money coming
 * BACK to them passes through this; nothing they have paid in is touched.
 *
 * Staff see the gross figures. `scopeParam` is the investor id, which is
 * NULL for everybody else, so the same query serves both without a second
 * code path — and an investor can never be served the staff branch by
 * accident, because the parameter that decides it is the same one that
 * decides what they are allowed to see at all.
 *
 * Carry is linear in the size of a holding, so it does not matter whether
 * the share weighting is applied before or after. These fragments work on
 * whole-policy columns and are multiplied by the share afterwards.
 * ------------------------------------------------------------------ */

/**
 * @param gross  what comes back — a death benefit, or a claim actually paid
 * @param basis  every dollar that went out on that policy
 * @param scopeParam  $n holding the investor id, NULL for staff
 */
/* The rate for the entity that holds the policy. Carried interest is a term
   of an operating agreement and not every entity has one — some books are
   managed for a fee instead — so the rate belongs to the entity. A policy in
   no entity has no agreement to charge under and carries none. */
/* The policy's own commission first, then the entity's standing rate.
   A commission set on a case is the exception that overrides the
   agreement, and 0 on a policy is a real answer -- "nothing on this
   one" -- which is why the fallback is COALESCE on NULL rather than on
   a falsy value. */
const carryRate = (fundCol = 'pl.fund_id', policyCol = 'pl.id') =>
  `COALESCE((SELECT px.commission_pct FROM policies px WHERE px.id = ${policyCol}),
            (SELECT fx.carry_pct FROM funds fx WHERE fx.id = ${fundCol}), 0)`;

/**
 * Average insured age weighted by death benefit.
 *
 * The same people the plain average counts -- every living life on an
 * active policy, primary or second, dated -- but each weighted by the death
 * benefit riding on them: the sum over the policies they are on. Two
 * policies on one person weigh her by both; a survivorship contract weighs
 * both lives by its whole benefit, since either death moves it. `polWhere`
 * narrows policy_latest pl to what the reader may see; `weight` multiplies
 * the benefit (an investor's share, or 1).
 */
const weightedAgeSql = (polWhere, weight = '1') => `
  WITH pol AS (
    SELECT pl.id, COALESCE(pl.death_benefit, pl.face_amount, 0) * ${weight} AS db
      FROM policy_latest pl
     WHERE pl.status NOT IN ('Lapsed','Sold','Matured') AND ${polWhere}),
  links AS (
    SELECT p.id AS policy_id, p.insured_id FROM policies p WHERE p.insured_id IS NOT NULL
    UNION
    SELECT pi.policy_id, pi.insured_id FROM policy_insureds pi),
  lives AS (
    SELECT l.insured_id, SUM(pol.db) AS w
      FROM pol JOIN links l ON l.policy_id = pol.id GROUP BY l.insured_id)
  SELECT ROUND((SUM(EXTRACT(YEAR FROM age(CURRENT_DATE, i.dob)) * lives.w)
               / NULLIF(SUM(lives.w), 0))::numeric, 1) AS avg_age_db
    FROM lives JOIN insureds i ON i.id = lives.insured_id
   WHERE i.date_of_death IS NULL AND i.dob IS NOT NULL AND lives.w > 0`;

const afterCarry = (gross, basis, scopeParam, fundCol = 'pl.fund_id', policyCol = 'pl.id') => `
  CASE WHEN $${scopeParam}::int IS NULL THEN (${gross})
       ELSE (${gross}) - (${carryRate(fundCol, policyCol)} / 100.0)
            * GREATEST(0, COALESCE(${gross}, 0) - COALESCE(${basis}, 0))
  END`;

/**
 * What the managing partner's share comes to on one policy — for us, not
 * for them. The investor's screens show their figures with this already
 * taken out and never name it; ours show the amount itself.
 *
 * `flows` must be the GROSS flows, which is what `portfolioFlows` builds for
 * a staff caller. `earned` says whether the claim was actually collected:
 * carry on a policy still running is what WOULD be due if it matured today,
 * and the two must not be added together as though they were the same money.
 */
function policyCarry(flows, { earned = false } = {}) {
  const a = analyzeFlows(flows || []);
  const carry = carryOn(a.returned, a.invested);
  return {
    basis: a.invested,
    gross_return: a.returned,
    gross_profit: a.profit,
    carry,
    net_return: a.returned - carry,
    net_profit: a.profit - carry,
    earned,
  };
}

/** Blocks investors from routes meant for internal users. */
function blockInvestors(req, res, next) {
  if (isInvestor(req))
    return res.status(403).json({ error: 'Not available on an investor account' });
  if (isCfo(req))
    return res.status(403).json({ error: 'Not available on a CFO account' });
  next();
}

/**
 * Blocks anyone who isn't full internal staff — the Settings surface, the
 * activity log, and creating or renaming an owner entity.
 *
 * The message names which kind of account was refused. "Not available on
 * this account" is true but useless in front of somebody who cannot see
 * what kind of account they have, and the one place this surfaces is a
 * form — where an error that does not say what to do instead is just a
 * dead end.
 */
function blockScoped(req, res, next) {
  if (isManager(req))
    return res.status(403).json({
      error: 'Not available on a portfolio manager account — an administrator has to do this' });
  if (isInvestor(req))
    return res.status(403).json({ error: 'Not available on an investor account' });
  if (isCfo(req))
    return res.status(403).json({ error: 'Not available on a CFO account' });
  next();
}

/** A manager may only touch a policy inside one of their entities. */
async function assertPolicyInScope(req, policyId) {
  const funds = fundScope(req);
  if (funds === null) return true;
  const { rows } = await q('SELECT fund_id FROM policies WHERE id = $1', [policyId]);
  if (!rows[0]) return false;
  return funds.includes(rows[0].fund_id);
}

const wrapMw = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Middleware form of the above, for routes carrying the policy id as :id. */
const inPolicyScope = (param = 'id') => wrapMw(async (req, res, next) => {
  if (await assertPolicyInScope(req, req.params[param])) return next();
  res.status(404).json({ error: 'Policy not found' });
});

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const num = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = parseFloat(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const int = (v) => {
  const n = num(v);
  return n === null ? null : Math.round(n);
};
/* A tick box, on its way to a boolean column.
 *
 * Written out rather than `!!v` because the values that arrive here are
 * not JavaScript booleans: an HTML form sends the string "yes" or sends
 * nothing at all, and JSON from a script may send "false" or 0, both of
 * which are truthy as strings. Absent is handled upstream -- `buildSet`
 * skips a key that is not in the body -- so this only has to decide what
 * a present value means. */
const bool = (v) => (v === true || v === 1 ? true
  : v === false || v === 0 || v === null || v === undefined ? false
    : !['', 'no', 'off', 'false', '0', 'null'].includes(String(v).trim().toLowerCase()));
/* Text on its way to a text column.
 *
 * Trimmed, and stripped of the control characters a keyboard cannot
 * produce but a clipboard can. This is not tidiness: PostgreSQL text
 * cannot hold a NUL byte at all, and one pasted in from a PDF or a Word
 * document -- which is exactly how a medical summary or an underwriter's
 * note arrives -- makes the INSERT fail with `invalid byte sequence for
 * encoding "UTF8": 0x00`. That reached the browser as a five-word
 * apology and a reference number, for a paste that looked perfectly
 * ordinary on the screen.
 *
 * Tab, newline and carriage return are kept: the free-text fields are
 * written one bullet per line, and stripping those would flatten them. */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const str = (v) => (v === null || v === undefined ? ''
  : String(v).replace(CONTROL_CHARS, '').trim());

/**
 * The owner entities a screen is asking about.
 *
 * One code, several, or none at all. The picker sends them comma
 * separated and every filtered query reads the parameter the same way --
 * blank still means the whole book, and a single code is simply a list of
 * one, so nothing that worked when this was a single choice stops working.
 *
 * Cleaned here rather than trusted: blanks dropped, duplicates dropped,
 * and a ceiling on how many, because the string is handed to
 * string_to_array in the SQL and there is no reason for it to be long.
 */
const fundParam = (v) => {
  const seen = [];
  for (const part of str(v).split(',')) {
    const code = part.trim();
    if (code && !seen.includes(code)) seen.push(code);
  }
  return seen.slice(0, 60).join(',');
};

/**
 * A link somebody will click. Only http and https survive: a stored
 * `javascript:` address would run in the reader's session the moment they
 * clicked it, so the scheme is checked here rather than trusted at render
 * time. A bare `dropbox.com/...` is read as https, since that is what the
 * person pasting it means.
 */
const url = (v) => {
  const s = str(v);
  if (!s) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`;
  let u;
  try { u = new URL(withScheme); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.href.slice(0, 2000);
};

/** Accepts 07/06/1929, 1929-07-06, 7-6-29 etc. Returns YYYY-MM-DD or null. */
export const date = (v) => {
  if (!v) return null;
  const s = String(v).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (m) {
    let [, mo, d, y] = m;
    if (y.length === 2) y = (parseInt(y, 10) > 30 ? '19' : '20') + y;
    return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  return null;
};

/* ------------------------- what will actually fit --------------------
 *
 * `num`, `int` and `date` are forgiving on purpose: they strip currency
 * symbols, read a date four ways, and return null for anything they
 * cannot make sense of. What they do NOT do is ask whether the result
 * fits the column it is bound for — so a face amount with four extra
 * digits, or a year typed as 19666, reached Postgres, came back as
 * "numeric field overflow", and left the person looking at a five-word
 * apology and a reference number.
 *
 * That is a validation failure wearing a server error's clothes. The
 * limits below are the column types, checked at the door, and the reply
 * names the field and says what will fit.
 */
const INT4_MAX = 2147483647;

/* Where the column type is not the real limit.
 *
 * `le_months` is an INTEGER, so Postgres will take two billion of them
 * quite happily — and then the analysis adds that many months to a date
 * and throws, which took out the whole Opportunities list rather than the
 * one bad row. A life expectancy is a number of months a person might
 * live; a hundred years of them is already generous. */
const FIELD_RANGE = {
  le_months: [0, 1200], le_months_2: [0, 1200], insured2_le_months: [0, 1200],
  issue_age: [0, 120], grace_period_days: [0, 1825],
};
const NUMERIC_16_2_MAX = 1e14;      // NUMERIC(16,2): 14 digits before the point
const YEAR_MIN = 1850, YEAR_MAX = 2200;

/** A refusal the person reading it can act on, not a 500. */
const bad = (message) => Object.assign(new Error(message), { status: 400 });

/* Column names as the forms say them. Anything not listed reads well
   enough with its underscores taken out. */
const FIELD_LABEL = {
  face_amount: 'Death benefit', death_benefit: 'Death benefit',
  asking_price: 'Asking price', annual_premium: 'Annual premium',
  premium_required: 'Premium', acquisition_cost: 'Acquisition cost',
  account_value: 'Account value', cash_surrender_value: 'Cash surrender value',
  cost_of_insurance: 'Cost of insurance', loan_balance: 'Loan balance',
  premium_paid_to_date: 'Premium paid to date', monthly_deduction: 'Monthly deduction',
  le_months: 'Life expectancy (months)', le_months_2: 'Second life expectancy (months)',
  insured2_le_months: 'The second insured’s life expectancy (months)',
  insured2_dob: 'The second insured’s date of birth',
  insured_dob: 'Date of birth', dob: 'Date of birth',
  issue_age: 'Issue age', grace_period_days: 'Grace period (days)',
  amount: 'Amount', face: 'Death benefit',
  changing_death_benefit: 'Changing death benefit',
};
const fieldLabel = (col) => FIELD_LABEL[col] || col.replace(/_/g, ' ');

/** Refuse a coerced value the column could not hold. */
function fits(col, coerce, value) {
  if (value === null || value === undefined) return value;
  const range = FIELD_RANGE[col];
  if (range && (coerce === int || coerce === num)) {
    const [lo, hi] = range;
    if (!Number.isFinite(value) || value < lo || value > hi)
      throw bad(`${fieldLabel(col)} must be between ${lo} and ${hi}.`);
    return value;
  }
  if (coerce === int) {
    if (!Number.isFinite(value) || Math.abs(value) > INT4_MAX)
      throw bad(`${fieldLabel(col)} is too large. Enter a whole number under `
        + `${INT4_MAX.toLocaleString('en-US')}.`);
  } else if (coerce === num) {
    if (!Number.isFinite(value) || Math.abs(value) >= NUMERIC_16_2_MAX)
      throw bad(`${fieldLabel(col)} is too large — the most this field holds is `
        + '99,999,999,999,999.99. Check for an extra digit.');
  } else if (coerce === date) {
    /* `date` reads four notations and is deliberately forgiving about
       which one it was given. What it does not do is ask whether the
       result is a day that exists: "2030-13-45" satisfies the pattern,
       reaches Postgres, and comes back as a date/time field overflow.
       A month of 13 is a typo, and should read as one. */
    /* Shape first, then the calendar. A year typed with five digits comes
       back out of `date` as something that is not a date at all, and
       telling somebody to check the month when the year is the problem
       sends them looking in the wrong place. */
    const shape = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
    const y = shape && Number(shape[1]);
    if (!shape || !(y >= YEAR_MIN && y <= YEAR_MAX))
      throw bad(`${fieldLabel(col)} does not look like a real date — check the year.`);
    const m = Number(shape[2]), d = Number(shape[3]);
    const real = new Date(Date.UTC(y, m - 1, d));
    const exists = real.getUTCFullYear() === y
      && real.getUTCMonth() === m - 1 && real.getUTCDate() === d;
    if (!exists)
      throw bad(`${fieldLabel(col)} is not a day that exists — check the month and the day.`);
  }
  return value;
}

/** Build a parameterised INSERT/UPDATE from a whitelist of columns. */
function buildSet(fields, body, start = 1) {
  const cols = [], vals = [], sets = [];
  let i = start;
  for (const [col, coerce] of Object.entries(fields)) {
    if (!(col in body)) continue;
    cols.push(col);
    vals.push(fits(col, coerce, coerce(body[col])));
    sets.push(`${col} = $${i++}`);
  }
  return { cols, vals, sets, next: i };
}

const POLICY_FIELDS = {
  policy_number: str, unique_case_id: str, insured_id: int, fund_id: int,
  carrier_name: str, carrier_phone: str, plan_name: str, product_type: str,
  issue_date: date, issue_age: int, issue_state: str,
  face_amount: num, owner_account: str, beneficiary: str,
  status: str, status_date: date,
  premium_required: num, premium_mode: str, next_premium_due: date,
  grace_period_days: int,
  acquisition_date: date, acquisition_cost: num, notes: str,
  documents_url: url,
  /* The folder the investors are given, which is not the case folder.
     Same guard: http and https only. */
  investor_url: url,
  /* Return of premium, and an age-100 issue: two ticks the desk keeps. */
  rop: bool, age100_issue: bool,
  /* The desk's valuation range, in dollars. */
  valuation_low: num, valuation_high: num,
};

const INSURED_FIELDS = {
  first_name: str, last_name: str, display_name: str, dob: date, gender: str,
  state: str, smoker: str, le_months: int, le_provider: str, le_date: date,
  /* Our own doctor's reading, beside the provider's and never on top of
     it. Written by a returned medical review; editable here. */
  internal_le_months: int, internal_le_provider: str, internal_le_date: date,
  date_of_death: date, notes: str,
};

const VALUE_FIELDS = {
  as_of_date: date, account_value: num, cash_surrender_value: num,
  cost_of_insurance: num, death_benefit: num, premium_paid_to_date: num,
  monthly_deduction: num, loan_balance: num, date_of_last_withdrawal: date,
  notes: str,
};

const TXN_FIELDS = { txn_date: date, txn_type: str, amount: num, remarks: str };

/* ------------------------------------------------------------------ *
 * auth
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * investor registration
 *
 * The one route in this API that anybody on the internet can reach, so
 * it is written as if that is the case:
 *
 *   - it is throttled per address, on the same counter the sign-in form
 *     uses, so it cannot be used to grind or to flood the queue;
 *   - it answers the same way whether or not the mailbox is already
 *     known, because "that email already has an account" tells a
 *     stranger who our investors are;
 *   - it stores a hash of the chosen password and never the password;
 *   - the tax number is encrypted on the way in, and only its last four
 *     digits are readable afterwards without a deliberate, audited
 *     request by an administrator;
 *   - it creates nothing. No investor, no login, no access. All it does
 *     is put a form in front of somebody here.
 * ------------------------------------------------------------------ */

const INVESTOR_TYPES = ['Individual', 'Joint', 'Entity', 'Trust', 'IRA', 'Other'];
const APPLICATION_STATUSES = ['Pending', 'Approved', 'Declined'];

/** A tax number is nine digits, whether it is an SSN or an EIN. */
const looksLikeTaxId = (digits) => digits.length === 9;

router.post('/register', wrap(async (req, res) => {
  const ip = req.ip || 'unknown';
  if (await tooManyRegistrations(ip))
    return res.status(429).json({
      error: 'Too many registrations from this connection. Try again in a little while.' });

  const b = req.body || {};
  const email = str(b.email).toLowerCase();
  const password = String(b.password || '');
  const fullName = str(b.full_name);
  const problems = [];

  if (!fullName) problems.push('your name');
  if (!/^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(email)) problems.push('a valid email address');
  if (password.length < 10) problems.push('a password of at least 10 characters');
  if (!str(b.phone)) problems.push('a phone number');
  if (!str(b.address_line1) || !str(b.city) || !str(b.state) || !str(b.postal_code))
    problems.push('your full home address');

  /* A tax number is NOT asked for at sign-up.
   *
   * It is needed eventually — a K-1 cannot be issued without one — but not to
   * open an account, and a stranger's first interaction with the firm is the
   * worst possible moment to ask for it: they are typing it into a form on a
   * site they have no reason to trust yet, over a connection nobody has
   * vouched for. It is collected afterwards, on the investor's own record,
   * once there is a relationship.
   *
   * The field is still accepted here if something sends one, because the
   * column and the encryption already exist and silently discarding a number
   * somebody deliberately supplied would be worse than storing it properly.
   * It is simply never required, and the form no longer asks. */
  const taxDigits = digitsOf(b.tax_id);
  if (taxDigits && !looksLikeTaxId(taxDigits))
    problems.push('a nine-digit Social Security number or tax ID, or none at all');

  if (problems.length)
    return res.status(400).json({ error: `Please give ${problems.join(', ')}.` });

  let sealed = null;
  if (taxDigits) {
    try {
      sealed = sealField(taxDigits);
    } catch (e) {
      /* The key is missing or malformed. Storing the number in the clear
         instead would be the worst possible response, so the form fails and
         says so plainly rather than quietly downgrading. */
      console.error('[register] tax id could not be encrypted:', e.message);
      return res.status(503).json({
        error: 'Registrations are temporarily unavailable. Please call the office.' });
    }
  }

  const hash = await hashPassword(password);
  const type = INVESTOR_TYPES.includes(str(b.investor_type)) ? str(b.investor_type) : 'Individual';

  /* An address that already has a login here is dropped on the floor. The
     sender is told nothing — the answer below is the same one everybody
     gets — because "that email already has an account" is precisely the
     fact a stranger would be fishing for. It also keeps the queue clean:
     an application nobody could ever approve is not work, it is noise. */
  const { rows: existing } = await q(
    'SELECT 1 FROM users WHERE lower(email) = lower($1)', [email]);
  if (existing.length) {
    await noteRegistration(ip);
    return res.status(202).json({ ok: true });
  }

  try {
    const { rows } = await q(
      `INSERT INTO investor_applications
         (full_name, entity_name, investor_type, email, phone,
          address_line1, address_line2, city, state, postal_code, country,
          tax_id_enc, tax_id_last4, tax_id_key, password_hash, note, submitted_ip)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING id`,
      [fullName, str(b.entity_name), type, email, str(b.phone),
       str(b.address_line1), str(b.address_line2), str(b.city), str(b.state),
       str(b.postal_code), str(b.country) || 'United States',
       /* Empty string, not null: `tax_id_last4` and `tax_id_key` are NOT NULL
          with a default, and an account opened without a number is the
          ordinary case now rather than the exception. */
       sealed?.ciphertext ?? null, taxDigits ? taxDigits.slice(-4) : '',
       sealed?.keyId ?? '', hash,
       str(b.note).slice(0, 1000), String(ip).slice(0, 64)]
    );
    await audit(null, 'application', rows[0].id, 'create', `${fullName} · ${email}`);
    /* Two messages, in opposite directions. The applicant is told we have it
       and that a person reads it, so the wait is a promise rather than a
       silence. The office is told somebody is waiting, so the queue does not
       depend on whoever happens to open the page. */
    await sendMail('registration_received', { to: email, name: fullName });
    await tellStaff('registration_new', await staffAudience({}), {
      name: fullName, email, entity: str(b.entity_name),
      when: new Date().toISOString().replace('T', ' ').slice(0, 16),
    });
  } catch (e) {
    /* A second application from the same mailbox, or an account that
       already exists. Neither is told to the sender: an error that
       distinguishes "already registered" from "not registered" turns this
       form into a way of testing whether somebody is a client of ours. */
    if (e.code !== '23505') throw e;
  }

  await noteRegistration(ip);
  res.status(202).json({ ok: true });
}));

/* The same per-address counter the sign-in throttle uses, under its own
   label so a burst of registrations cannot lock anybody out of signing in.
   The cap is set to stop an automated firehose rather than to ration
   honest use: an adviser registering half a dozen clients from one office
   in an afternoon, or a couple filing separately from the same house,
   must not be turned away. */
const REGISTRATION_WINDOW = '1 hour';
const REGISTRATIONS_PER_IP = 20;

async function tooManyRegistrations(ip) {
  const { rows } = await q(
    `SELECT COUNT(*)::int AS n FROM login_attempts
      WHERE ident = $1 AND created_at > now() - INTERVAL '${REGISTRATION_WINDOW}'`,
    [`register:${ip}`]);
  return (rows[0]?.n || 0) >= REGISTRATIONS_PER_IP;
}
const noteRegistration = (ip) =>
  q('INSERT INTO login_attempts (ident) VALUES ($1)', [`register:${ip}`]);

router.post('/auth/login', wrap(login));
router.post('/auth/logout', (req, res) => { clearToken(res); res.json({ ok: true }); });

/* ------------------------------------------------------------------ *
 * Forgotten passwords
 *
 * Three routes, none of them signed in, so they sit up here with the
 * sign-in and the registration form rather than below `router.use(
 * authenticate)`.
 *
 * The rules they enforce are set out at the top of password-reset.js.
 * The one worth repeating where somebody editing these will see it: the
 * answer to "is there an account at this address" is always the same
 * sentence and always takes about as long, whichever it is. An investor
 * list is worth fishing for and this is the form you would fish with.
 * ------------------------------------------------------------------ */

/** Said to everybody, whatever happened. */
const RESET_SENT = 'If there is an account at that address, a link to set a new password is '
  + `on its way. It works once and lasts ${RESET_TTL_WORDS}. Check the spam folder if it does `
  + 'not appear — it comes from the same address as your statements.';

/**
 * Ask for a link.
 *
 * Answers 202 and the same sentence in every case: no account, a
 * suspended account, a real one. The only reply that differs is 429,
 * which reveals nothing about the address — it is keyed on the caller as
 * much as on the mailbox.
 */
router.post('/auth/forgot', wrap(async (req, res) => {
  const startedAt = Date.now();
  const email = str(req.body?.email).toLowerCase().slice(0, 320);
  const ip = clientIp(req) || 'unknown';

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    await pause(startedAt);
    return res.status(202).json({ ok: true, message: RESET_SENT });
  }

  if (await tooManyResets(email, ip)) {
    await pause(startedAt);
    return res.status(429).json({
      error: 'That is a lot of reset requests. Give it an hour, or ring the office and '
        + 'somebody will send you a link.' });
  }
  await noteResetRequest(email, ip);

  /* A link nobody can follow is worse than no link: it reads as a broken
     product. So a deployment with no address to build one from refuses
     out loud rather than posting dead letters. */
  const problem = appUrlMissing();
  if (problem) {
    await audit(null, 'user', null, 'update',
      `a password reset could not be sent — ${problem}`);
    return res.status(503).json({
      error: 'Password reset is not configured on this server yet. Ring the office and '
        + 'somebody will let you in.' });
  }

  const { rows } = await q(
    'SELECT id, email, full_name, is_active FROM users WHERE email = $1', [email]);
  const user = rows[0];

  /* Logged either way, and the miss is logged too: a run of requests for
     addresses that do not exist is somebody working through a list, and
     that should be visible on the record rather than silently discarded. */
  if (!user || !user.is_active) {
    await audit(null, 'user', user ? user.id : null, 'update',
      `a password reset was asked for ${user ? 'a suspended account' : 'an address with no account'}`
      + ` · ${describeOrigin(req)}`);
    await pause(startedAt);
    return res.status(202).json({ ok: true, message: RESET_SENT });
  }

  const token = await issueReset(user.id, { origin: describeOrigin(req) });
  await sendMail('password_reset', { to: user.email, userId: user.id,
    name: user.full_name, email: user.email, token });
  await audit(null, 'user', user.id, 'update',
    `a password reset link was sent to ${user.email} · ${describeOrigin(req)}`);

  /* Pushed out now rather than on the worker's next minute. Somebody
     staring at a mailbox waiting to get back into their account is the
     one case where a minute is a long time. */
  flushMail({ limit: 5 }).catch(() => {});

  await pause(startedAt);
  res.status(202).json({ ok: true, message: RESET_SENT });
}));

/**
 * Is this link still good?
 *
 * Asked by the reset screen before it draws the form, so somebody
 * holding an expired link is told on arrival rather than after choosing
 * a password, typing it twice and pressing the button.
 */
router.get('/auth/reset/:token', wrap(async (req, res) => {
  const found = await lookupReset(req.params.token);
  if (!found.ok)
    return res.status(400).json({ error: RESET_REASON[found.reason] || RESET_REASON.unknown,
      reason: found.reason });
  /* The address is echoed so the screen can say whose account this is —
     somebody with three mailboxes should not have to guess. Nothing else
     about the account goes out over an unauthenticated route. */
  res.json({ ok: true, email: found.user.email });
}));

/**
 * Set the new password.
 *
 * Everything that has to happen together happens here: the token is
 * spent, the password is replaced, every other session dies, the
 * must-change flag clears, the lockout is lifted, and the account is
 * told by email that it happened.
 */
router.post('/auth/reset', wrap(async (req, res) => {
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 10)
    return res.status(400).json({ error: 'New password must be at least 10 characters' });

  const found = await consumeReset(req.body?.token);
  if (!found.ok)
    return res.status(400).json({ error: RESET_REASON[found.reason] || RESET_REASON.unknown,
      reason: found.reason });

  const user = found.user;
  const hash = await hashPassword(newPassword);
  /* Bumped, so every cookie issued before this stops working. The usual
     reason somebody cannot get into their account is that somebody else
     can, and a reset that left those sessions alive would be theatre.
     `must_change_password` clears too: an investor who has forgotten the
     password the office set has just chosen their own, which is the whole
     point of that flag. */
  const { rows: bumped } = await q(
    `UPDATE users SET password_hash = $1, token_version = token_version + 1,
                      must_change_password = FALSE
      WHERE id = $2 RETURNING id, email, role, full_name, investor_id, token_version`,
    [hash, user.user_id]);

  /* And the failures are cleared. Eight wrong guesses lock an account for
     fifteen minutes; somebody who then did exactly what they were told
     and reset it must not be met by that lockout. */
  await clearResetLocks(String(user.email).toLowerCase(), clientIp(req) || 'unknown');

  await sendMail('password_changed', { to: user.email, userId: user.user_id,
    name: user.full_name, when: new Date().toLocaleDateString('en-US',
      { year: 'numeric', month: 'long', day: 'numeric' }),
    how: 'using a link sent to this address' });
  flushMail({ limit: 5 }).catch(() => {});

  await audit(user.user_id, 'user', user.user_id, 'update',
    `password set with a reset link · ${describeOrigin(req)}`);

  /* Signed in on the spot. They have just proved they hold the mailbox
     and have chosen the password; sending them back to a sign-in screen
     to type it again is a step that protects nobody. */
  issueToken(res, bumped[0]);
  res.json({ ok: true, email: bumped[0].email });
}));
router.get('/auth/me', authenticate, wrap(async (req, res) => {
  const out = { id: req.user.uid, email: req.user.email, name: req.user.name, role: req.user.role,
                must_change_password: !!req.user.mustChangePassword,
                /* Whether this account may reach Policy Valuation, so the
                   menu can draw the entry. The door checks for itself; this
                   only decides whether the tab is offered. */
                can_value: !!req.user.canValue,
                /* And whether LE reports have been granted, for the same
                   reason and with the same caveat: this draws the tab,
                   the routes decide. */
                can_le: !!req.user.canLe,
                /* Which build is actually answering. The page compares it
                   with its own and says so if they differ. */
                build: BUILD };
  if (req.user.role === 'investor' && req.user.iid) {
    /* Only the last four digits of the tax number, and only so the Account
       page can say whether one is on file. An investor knows their own
       number; reading it back to them adds risk and answers nothing. */
    const { rows } = await q(
      'SELECT id, name, investor_type, tax_id_last4 FROM investors WHERE id = $1',
      [req.user.iid]);
    out.investor = rows[0] || null;
  }
  if (req.user.role === 'manager') {
    const { rows } = await q(
      `SELECT f.id, f.code, f.name FROM user_funds uf
         JOIN funds f ON f.id = uf.fund_id
        WHERE uf.user_id = $1 ORDER BY f.code`, [req.user.uid]);
    out.funds = rows;
  }
  res.json(out);
}));
router.post('/auth/password', authenticate, wrap(changePassword));

/**
 * An investor supplying their own tax number.
 *
 * It is not asked for at sign-up — a stranger's first minute on the site is
 * the worst moment to ask for a Social Security number — so this is how it
 * arrives afterwards, from the person it belongs to, over a session that has
 * already been authenticated.
 *
 * Two deliberate limits:
 *
 *   - it fills a blank, it does not replace. Once a number is on file,
 *     changing it goes through the office. An investor account is the one
 *     most likely to be phished, and a quietly altered tax number sends
 *     somebody else's K-1 to the wrong place.
 *   - it never reads back. `GET /investors/:id/tax-id` stays administrators
 *     only. The Account page shows the last four digits and nothing more.
 */
router.put('/me/tax-id', authenticate, wrap(async (req, res) => {
  if (req.user.role !== 'investor' || !req.user.iid)
    return res.status(403).json({ error: 'Not an investor account' });

  const digits = digitsOf(req.body?.tax_id);
  if (!looksLikeTaxId(digits))
    return res.status(400).json({
      error: 'A tax number is nine digits — a Social Security number or an EIN.' });

  const { rows: cur } = await q(
    'SELECT tax_id_last4 FROM investors WHERE id = $1', [req.user.iid]);
  if (!cur[0]) return res.status(404).json({ error: 'Investor not found' });
  if (cur[0].tax_id_last4)
    return res.status(409).json({
      error: `A tax number ending ${cur[0].tax_id_last4} is already on file. `
           + 'Call the office to change it.' });

  let sealed;
  try {
    sealed = sealField(digits);
  } catch (e) {
    console.error('[me/tax-id] could not encrypt:', e.message);
    return res.status(503).json({
      error: 'That cannot be stored safely right now. Please call the office.' });
  }
  await q(
    `UPDATE investors SET tax_id_enc = $1, tax_id_key = $2, tax_id_last4 = $3,
                          updated_at = now() WHERE id = $4`,
    [sealed.ciphertext, sealed.keyId, digits.slice(-4), req.user.iid]);
  await audit(req.user.uid, 'investor', req.user.iid, 'update',
    `investor supplied their own tax number · ending ${digits.slice(-4)}`);
  res.json({ ok: true, tax_id_last4: digits.slice(-4) });
}));
/* ------------------------------------------------------------------ *
 * Preferences
 *
 * How somebody has arranged a screen — at present, which columns they
 * want on the policies grid and in what order. Personal, not shared: two
 * people reading the same book lay it out differently, and neither should
 * be able to move the other's furniture.
 *
 * Three rules, and they are the whole of the security story here:
 *
 *   - it is always the caller's own row. There is no user id in the path
 *     and no way to write anybody else's, so an administrator cannot
 *     rearrange an investor's screen by accident or otherwise.
 *   - only names this file knows are accepted, so the table cannot be
 *     used as a general-purpose store for whatever a client posts.
 *   - the value is rebuilt from the field catalogue rather than stored as
 *     it arrived. What comes back out is a list of known column keys, so
 *     nothing that reaches the grid can carry anything else with it.
 * ------------------------------------------------------------------ */

/**
 * Who at the firm hears when an investor does something.
 *
 * An investor asking for a piece of a deal, signing an agreement or saying
 * they have wired money is a thing that needs answering. Left to a queue,
 * it waits until somebody happens to open the right page. So the people
 * whose job it is are told:
 *
 *   - the managers of the entity it concerns, and any manager an
 *     administrator has put that investor in the hands of. "Their
 *     investors" is exactly the relationship the scope tables already
 *     describe, so it is read from them rather than guessed.
 *   - every active administrator.
 *   - whoever specifically set the thing in motion, if they are neither.
 *
 * Deduplicated by user id: somebody who is both the manager and the person
 * who issued it gets one message, not three.
 */
async function staffAudience({ fundId = null, investorId = null, alsoUserId = null } = {}) {
  const { rows } = await q(
    `SELECT DISTINCT u.id, u.email, u.full_name
       FROM users u
      WHERE u.is_active = TRUE
        AND u.email <> ''
        AND (
          u.role = 'admin'
          OR (u.role = 'manager' AND $1::int IS NOT NULL
              AND EXISTS (SELECT 1 FROM user_funds uf
                           WHERE uf.user_id = u.id AND uf.fund_id = $1))
          OR (u.role = 'manager' AND $2::int IS NOT NULL
              AND EXISTS (SELECT 1 FROM investor_funds xf
                            JOIN user_funds uf ON uf.fund_id = xf.fund_id
                           WHERE xf.investor_id = $2 AND uf.user_id = u.id))
          OR (u.role = 'manager' AND $2::int IS NOT NULL
              AND EXISTS (SELECT 1 FROM user_investors ui
                           WHERE ui.user_id = u.id AND ui.investor_id = $2))
          /* A manager whose entity holds a policy this investor is in, even
             where neither link above was set by hand. */
          OR (u.role = 'manager' AND $2::int IS NOT NULL
              AND EXISTS (SELECT 1
                            FROM policy_investors pi
                            JOIN policies p ON p.id = pi.policy_id
                            JOIN user_funds uf ON uf.fund_id = p.fund_id
                           WHERE pi.investor_id = $2 AND uf.user_id = u.id))
          OR u.id = $3::int
        )`,
    [fundId, investorId, alsoUserId]);
  return rows;
}

/** Tell all of them the same thing. Never throws into a route. */
async function tellStaff(kind, audience, vars) {
  let told = 0;
  for (const person of audience) {
    const sent = await sendMail(kind, { to: person.email, userId: person.id, ...vars });
    if (sent.id) told++;
  }
  return told;
}

/* ------------------------------------------------------------------ *
 * Security notices
 *
 * Things one person needs to be told, as opposed to things the system
 * needs to remember — which is why they are not the audit log. A notice is
 * addressed to somebody, it stays in front of them until they have seen
 * it, and it says what to do about it.
 *
 * Two kinds so far: a sign-in from a location this account has not used
 * before, which goes to the account holder; and a bulk export, which goes
 * to every other administrator.
 * ------------------------------------------------------------------ */

router.get('/me/notices', authenticate, wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT id, kind, detail, created_at, seen_at
       FROM security_notices
      WHERE user_id = $1 AND created_at > now() - INTERVAL '60 days'
      ORDER BY created_at DESC LIMIT 50`, [req.user.uid]);
  res.json({
    unseen: rows.filter((r) => !r.seen_at),
    recent: rows,
    /* Where they are right now, in the same words a notice uses — so
       somebody reading "Chrome on Windows · 71.12.34.x" can tell at a glance
       whether it is the machine in front of them. */
    here: describeOrigin(req),
  });
}));

/** Read and understood. Only ever the caller's own. */
router.post('/me/notices/seen', authenticate, wrap(async (req, res) => {
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.map((n) => parseInt(n, 10)).filter(Number.isFinite).slice(0, 50)
    : null;
  await q(
    `UPDATE security_notices SET seen_at = now()
      WHERE user_id = $1 AND seen_at IS NULL
        AND ($2::int[] IS NULL OR id = ANY($2::int[]))`,
    [req.user.uid, ids]);
  res.json({ ok: true });
}));

/**
 * Where this account has been used, and what it has been told.
 *
 * An admin may read anybody's, because "has somebody else been signing in
 * as Ellen" is a question only an administrator can answer. Everybody else
 * reads their own and nobody else's.
 */
router.get('/security/locations', authenticate, wrap(async (req, res) => {
  const asked = int(req.query.user_id);
  if (asked && asked !== req.user.uid && req.user.role !== 'admin')
    return res.status(403).json({ error: 'Not yours to read' });
  const uid = asked || req.user.uid;
  const { rows } = await q(
    `SELECT label, first_seen, last_seen, sign_ins
       FROM login_locations WHERE user_id = $1
      ORDER BY last_seen DESC LIMIT 50`, [uid]);
  res.json(rows);
}));

/**
 * Start the list again.
 *
 * Only ever the caller's own. Useful after something in front of the
 * application changes — a new office, a CDN in the way — and every recorded
 * place is suddenly the wrong shape. The next sign-in is treated as a first
 * sign-in, which raises nothing, and the list rebuilds from there.
 */
router.delete('/security/locations', authenticate, wrap(async (req, res) => {
  const { rowCount } = await q('DELETE FROM login_locations WHERE user_id = $1', [req.user.uid]);
  await q(`UPDATE security_notices SET seen_at = now()
            WHERE user_id = $1 AND kind = 'new_location' AND seen_at IS NULL`, [req.user.uid]);
  await audit(req.user.uid, 'user', req.user.uid, 'update',
    `cleared ${rowCount} recorded sign-in location(s)`);
  res.json({ ok: true, cleared: rowCount });
}));

/** The whole firm's, for an administrator. */
router.get('/security/notices', authenticate, blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT n.id, n.kind, n.detail, n.created_at, n.seen_at,
            u.full_name AS user_name, u.email AS user_email,
            a.full_name AS actor_name
       FROM security_notices n
       JOIN users u ON u.id = n.user_id
       LEFT JOIN users a ON a.id = n.actor_id
      WHERE n.created_at > now() - INTERVAL '90 days'
      ORDER BY n.created_at DESC LIMIT 200`);
  res.json(rows);
}));

/* An export is an administrator's act, recorded with what it contained, and
   every other administrator hears about it. The client asks first and writes
   no file if the answer is no, so the check is the server's, not the
   button's. */
router.post('/exports', authenticate, blockInvestors, requireRole('admin'),
  wrap((req, res) => recordExport(req, res)));

/**
 * A report, drawn as a PDF and handed straight back.
 *
 * The browser will not save a PDF without asking where to put it, so a
 * one-press download has to be drawn here. The client posts the tables it
 * is already showing — including whichever columns the reader arranged —
 * and this lays them out, which is what keeps the file and the screen
 * saying the same thing without two implementations of every report.
 *
 * Recorded like any other export, and an administrator's act like any
 * other export: the client asks /exports first, and this refuses anybody
 * else on its own account rather than trusting it to.
 */
router.post('/reports/pdf', authenticate, blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const spec = cleanReport(req.body);
    if (spec.error) return res.status(400).json({ error: spec.error });
    const pdf = reportPdf(spec);
    await audit(req.user.uid, 'export', null, 'read',
      `downloaded "${spec.title}" as PDF · ${
        spec.sheets.reduce((n, s) => n + s.rows.length, 0)} rows · ${describeOrigin(req)}`);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="report.pdf"');
    res.send(pdf);
  }));

/* ------------------------------------------------------------------ *
 * Email
 *
 * What each person hears about, and whether the sending works at all.
 * Preferences are the caller's own; the health of the queue is an
 * administrator's business.
 * ------------------------------------------------------------------ */

router.get('/me/notifications', authenticate, wrap(async (req, res) => {
  const { rows } = await q(
    'SELECT kind, enabled FROM notification_prefs WHERE user_id = $1', [req.user.uid]);
  const off = new Set(rows.filter((r) => !r.enabled).map((r) => r.kind));
  /* Only the kinds that would ever be addressed to somebody in this role —
     an investor has no opinion to express about bulk exports — and only the
     ones there is any point offering a choice about. */
  const mine = choosableKinds(req.user.role);
  res.json({
    email: req.user.email,
    sending: mailReady(),
    kinds: mine.map((k) => ({ ...k, enabled: k.forced || !off.has(k.kind) })),
  });
}));

router.put('/me/notifications', authenticate, wrap(async (req, res) => {
  const wanted = req.body?.kinds && typeof req.body.kinds === 'object' ? req.body.kinds : null;
  if (!wanted) return res.status(400).json({ error: 'Nothing to change' });
  for (const k of MAIL_KINDS) {
    if (!(k.kind in wanted)) continue;
    /* A forced kind cannot be switched off — an administrator does not get
       to stop hearing that somebody signed in from a new country. */
    const on = k.forced ? true : wanted[k.kind] !== false;
    await q(
      `INSERT INTO notification_prefs (user_id, kind, enabled) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, kind) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
      [req.user.uid, k.kind, on]);
  }
  res.json({ ok: true });
}));

/** Is the post going out? Counts only — never the contents of a message. */
router.get('/mail/health', authenticate, blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const { rows } = await q(
      `SELECT status, COUNT(*)::int AS n, MAX(created_at) AS latest
         FROM email_outbox GROUP BY status`);
    const { rows: stuck } = await q(
      `SELECT kind, to_email, last_error, attempts, created_at
         FROM email_outbox WHERE status = 'Failed'
        ORDER BY created_at DESC LIMIT 10`);
    res.json({
      configured: mailReady(),
      from: process.env.MAIL_FROM || null,
      /* What every link in every message points at, and whether it looks
         usable. A placeholder left in the setting is invisible until an
         investor clicks it and lands nowhere. */
      link: process.env.APP_URL || null,
      link_problem: appUrlProblem(),
      from_problem: mailFromProblem(),
      counts: Object.fromEntries(rows.map((r) => [r.status, r.n])),
      latest: rows.reduce((d, r) => (!d || r.latest > d ? r.latest : d), null),
      failures: stuck,
    });
  }));

/**
 * Was a particular message written, and what happened to it?
 *
 * Counts and subjects, never bodies — "did the investor get the capital
 * call" is a question somebody will ask, and answering it should not mean
 * reading their post. Administrators only, for the same reason.
 */
router.get('/mail/outbox', authenticate, blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const kind = str(req.query.kind);
    const to = str(req.query.to);
    const { rows } = await q(
      `SELECT id, kind, to_email, subject, status, attempts, last_error, created_at, sent_at
         FROM email_outbox
        WHERE ($1 = '' OR kind = $1) AND ($2 = '' OR lower(to_email) = lower($2))
        ORDER BY created_at DESC LIMIT 50`, [kind, to]);
    res.json({
      count: rows.length,
      latest_subject: rows[0]?.subject || null,
      latest_status: rows[0]?.status || null,
      messages: rows,
    });
  }));

/** Prove it end to end, to the address of whoever asks. */
router.post('/mail/test', authenticate, blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    if (!mailReady())
      return res.status(503).json({
        error: 'No mail key is set on the server, so nothing can be sent yet. '
          + 'Add RESEND_API_KEY and MAIL_FROM and restart.' });
    const queued = await sendMail('test', {
      to: req.user.email, userId: req.user.uid, who: req.user.name || req.user.email });
    if (queued.error) return res.status(500).json({ error: queued.error });
    const out = await flushMail({ limit: 5 });
    await audit(req.user.uid, 'user', req.user.uid, 'update', 'sent a test email');
    res.json({ ok: true, to: req.user.email, ...out });
  }));

/* ==================================================================== *
 * The wording of the automated messages
 *
 * Administrators only, and for a reason worth saying out loud: these
 * are the words the firm says to its investors in writing, and a
 * sentence about a capital call is as much the firm's voice as a
 * letter on headed paper. Managers run a book; they do not speak for
 * the house.
 *
 * Nothing here can break a message. An override is plain text with
 * {{fields}} in it, the defaults stay in source and are a click away,
 * and a kind with no row behaves exactly as it did before this screen
 * existed.
 * ==================================================================== */
router.get('/mail-templates', authenticate, blockInvestors, requireRole('admin'), wrap(async (req, res) => {
    res.json({ templates: await templateList(), samples: MAIL_FIELDS });
  }));

/** Save one. An empty subject AND body is the same as reverting it. */
router.put('/mail-templates/:kind', authenticate, blockInvestors, requireRole('admin'), wrap(async (req, res) => {
    const kind = str(req.params.kind);
    if (!MAIL_FIELDS[kind]) return res.status(404).json({ error: 'No such message' });
    const subject = str(req.body.subject).trim().slice(0, 300);
    const body = str(req.body.body).slice(0, 20000).trim();
    if (!subject || !body)
      return res.status(400).json({
        error: 'A message needs both a subject and a body. '
          + 'To go back to the wording the application ships with, use Revert.' });
    await q(
      `INSERT INTO mail_templates (kind, subject, body, updated_by, updated_at)
       VALUES ($1,$2,$3,$4, now())
       ON CONFLICT (kind) DO UPDATE SET subject = $2, body = $3, updated_by = $4,
                                        updated_at = now()`,
      [kind, subject, body, req.user.uid]);
    forgetTemplates();
    await audit(req.user.uid, 'user', req.user.uid, 'update',
      `rewrote the wording of the "${kind}" email`);
    res.json({ ok: true });
  }));

/** Back to the wording the application ships with. */
router.delete('/mail-templates/:kind', authenticate, blockInvestors, requireRole('admin'), wrap(async (req, res) => {
    const kind = str(req.params.kind);
    await q('DELETE FROM mail_templates WHERE kind = $1', [kind]);
    forgetTemplates();
    await audit(req.user.uid, 'user', req.user.uid, 'update',
      `put the "${kind}" email back to the wording it ships with`);
    res.json({ ok: true });
  }));

/**
 * Send one to yourself, as it would go out.
 *
 * To the signed-in administrator's own address and nowhere else — the
 * one thing a screen like this must not become is a way to send
 * arbitrary words to an arbitrary address. The specimen values are the
 * server's, not the browser's, so what arrives is what the preview
 * showed.
 */
router.post('/mail-templates/:kind/test', authenticate, blockInvestors, requireRole('admin'), wrap(async (req, res) => {
    const kind = str(req.params.kind);
    if (!MAIL_FIELDS[kind]) return res.status(404).json({ error: 'No such message' });
    if (!mailReady())
      return res.status(503).json({
        error: 'No mail key is set on the server, so nothing can be sent yet.' });
    /* Whatever is in the editor at this moment, saved or not — the point
       of a test is to read the thing before committing to it. */
    const draft = (str(req.body.subject).trim() || str(req.body.body).trim())
      ? { subject: str(req.body.subject).slice(0, 300), body: str(req.body.body).slice(0, 20000) }
      : null;
    const made = composeWith(kind, draft, MAIL_FIELDS[kind]);
    if (!made) return res.status(404).json({ error: 'No such message' });
    /* Queued as a `test`, never as the real kind: a specimen capital
       call sitting in the outbox under that name is a specimen somebody
       will one day mistake for a real one in the log. */
    const queued = await queueMail({ to: req.user.email, userId: null, kind: 'test',
      subject: `[Specimen] ${made.subject}`,
      text: `${made.text}\n\n— — —\nThis is a specimen of the "${kind}" message, sent to you `
        + 'from the portal. The names and figures in it are made up.' });
    if (queued.error) return res.status(500).json({ error: queued.error });
    const out = await flushMail({ limit: 5 });
    await audit(req.user.uid, 'user', req.user.uid, 'update',
      `sent themselves a specimen of the "${kind}" email`);
    res.json({ ok: true, to: req.user.email, ...out });
  }));

/* Two surfaces arranged separately by the same machinery: the policies
   grid somebody works from, and the Policy Schedule report they hand to
   somebody else. Different jobs, different columns, one validator. */
/* The statuses the policies toolbar offers. Kept here so a stored default
   can be checked against the same list the screen draws. */
const VIEW_STATUSES = ['Inforce', 'Grace', 'Lapsed', 'Matured', 'Sold', 'Pending'];

/**
 * A remembered view: which owner entities somebody works in, and which
 * status they usually want, restored the next time they sign in.
 *
 * It is a convenience, not a permission. Nothing stored here widens what
 * the reader may see -- the entity list is intersected with their scope by
 * the same SQL that filters everything else, so a code they no longer have
 * simply shows nothing rather than showing somebody else's book.
 *
 * Like an arrangement, a malformed one is ignored rather than refused.
 */
const cleanView = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const funds = [];
  for (const code of Array.isArray(value.funds) ? value.funds : []) {
    /* Codes only. Anything else -- a number, an object, a null -- is a
       client sending something it made up, and String() would turn it
       into "[object Object]" and store that forever. */
    if (typeof code !== 'string') continue;
    const c = code.trim().slice(0, 40);
    if (c && !funds.includes(c)) funds.push(c);
  }
  const status = VIEW_STATUSES.includes(str(value.status)) ? str(value.status) : '';
  /* An empty view is a real answer -- it is what "remember that I want the
     whole book" looks like -- so it is stored rather than rejected. */
  return { funds: funds.slice(0, 60), status };
};

/**
 * How this person wants policy returns combined into a book return.
 *
 *   weighted -- total profit over total dollar-years. A $10m position
 *     counts for ten times a $1m one and a policy held eight years for
 *     more than one held eight months. This is what the book did.
 *
 *   simple -- the plain average of the policies' own rates, each counted
 *     once whatever it is attached to. This is how the cases did.
 *
 * Both are true and they answer different questions, so this is a setting
 * rather than a correction. Weighted is the default because it is the one
 * a figure headed "portfolio return" is normally taken to mean.
 *
 * It changes nothing about what is stored or computed -- both numbers are
 * worked out either way and travel together -- so it can never make a
 * document disagree with the database.
 */
const RATE_BASES = ['weighted', 'simple'];
const cleanRateBasis = (value) => {
  const want = typeof value === 'string' ? value
    : (value && typeof value === 'object' ? str(value.basis) : '');
  return RATE_BASES.includes(want) ? { basis: want } : null;
};

/* Simple interest, the compounding equivalent, or both side by side.
   A different axis from rate_basis above -- that one is how several
   policies are combined into one figure; this one is how a single
   return is expressed. Kept apart deliberately, because one control
   carrying two meanings is how somebody quotes the wrong number. */
const INTEREST_SHOWN = ['simple', 'compound', 'both'];
const cleanInterestShown = (value) => {
  const want = typeof value === 'string' ? value
    : (value && typeof value === 'object' ? str(value.shown) : '');
  return INTEREST_SHOWN.includes(want) ? { shown: want } : null;
};

/* Average insured age, weighted by life (each person once) or by death
   benefit (each person by the death benefit riding on them). */
/* This person's overall cost of capital, % a year: used on every policy
   and deal that has no rate of its own. null clears it. */
const cleanCocPref = (value) => {
  const raw = value && typeof value === 'object' ? value.pct : value;
  if (raw === null || raw === undefined || String(raw).trim() === '') return { pct: null };
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? { pct: n } : null;
};

/* The order this person last put a report in. */
const cleanReportSort = (value) => {
  const key = value && typeof value === 'object' ? str(value.key) : '';
  if (!['', 'insured', 'carrier', 'entity', 'age', 'death_benefit', 'invested', 'policy'].includes(key))
    return null;
  return { key, dir: value?.dir === 'desc' ? 'desc' : 'asc' };
};

const cleanAgeBasis = (value) => {
  const want = typeof value === 'string' ? value
    : (value && typeof value === 'object' ? str(value.basis) : '');
  return ['lives', 'db'].includes(want) ? { basis: want } : null;
};

/* How often the compounded rate compounds when it is shown. */
const cleanCompoundingPref = (value) => {
  const want = typeof value === 'string' ? value
    : (value && typeof value === 'object' ? str(value.how) : '');
  return ['annual', 'monthly', 'daily'].includes(want) ? { how: want } : null;
};

const PREF_CLEANERS = {
  policy_columns: cleanArrangement,
  report_columns: cleanArrangement,
  view_defaults: cleanView,
  rate_basis: cleanRateBasis,
  interest_shown: cleanInterestShown,
  compounding: cleanCompoundingPref,
  age_basis: cleanAgeBasis,
  report_sort: cleanReportSort,
  cost_of_capital: cleanCocPref,
};

router.get('/me/prefs', authenticate, wrap(async (req, res) => {
  const { rows } = await q(
    'SELECT name, value FROM user_prefs WHERE user_id = $1', [req.user.uid]);
  const out = {};
  for (const r of rows) {
    const clean = PREF_CLEANERS[r.name];
    if (!clean) continue;                       // a name we no longer use
    const value = clean(r.value);
    /* An empty view -- no entity, no status -- is a deliberate answer, so
       only a value the cleaner rejected outright is dropped. */
    if (value !== null && value !== undefined) out[r.name] = value;
  }
  res.json(out);
}));

router.put('/me/prefs/:name', authenticate, wrap(async (req, res) => {
  const clean = PREF_CLEANERS[req.params.name];
  if (!clean) return res.status(404).json({ error: 'Unknown preference' });
  const value = clean(req.body);
  if (!value)
    return res.status(400).json({ error: 'That is not an arrangement this screen understands.' });
  await q(
    `INSERT INTO user_prefs (user_id, name, value) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, name)
     DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [req.user.uid, req.params.name, JSON.stringify(value)]
  );
  res.json(value);
}));

/** Back to the catalogue's own idea of the screen. */
router.delete('/me/prefs/:name', authenticate, wrap(async (req, res) => {
  if (!PREF_CLEANERS[req.params.name])
    return res.status(404).json({ error: 'Unknown preference' });
  await q('DELETE FROM user_prefs WHERE user_id = $1 AND name = $2',
    [req.user.uid, req.params.name]);
  res.json({ ok: true });
}));

router.get('/users', authenticate, blockScoped, requireRole('admin'), wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT u.id, u.email, u.full_name, u.role, u.is_active, u.last_login_at,
            u.investor_id, i.name AS investor_name, u.can_value, u.can_le,
            /* Who has been invited and has not yet chosen a password.
               An invitation that quietly went to a mistyped address
               leaves an account that never gets used and nobody
               chasing it; this is what puts it on the screen. */
            u.must_change_password,
            (SELECT r.expires_at FROM password_resets r
              WHERE r.user_id = u.id AND r.used_at IS NULL
                AND r.expires_at > now()
              ORDER BY r.id DESC LIMIT 1) AS invite_expires_at,
            COALESCE((SELECT string_agg(f.code, ', ' ORDER BY f.code)
                        FROM user_funds uf JOIN funds f ON f.id = uf.fund_id
                       WHERE uf.user_id = u.id), '') AS fund_codes,
            COALESCE((SELECT array_agg(uf.fund_id)
                        FROM user_funds uf WHERE uf.user_id = u.id), '{}') AS fund_ids,
            COALESCE((SELECT string_agg(iv.name, ', ' ORDER BY iv.name)
                        FROM user_investors ui JOIN investors iv ON iv.id = ui.investor_id
                       WHERE ui.user_id = u.id), '') AS investor_names,
            COALESCE((SELECT array_agg(ui.investor_id)
                        FROM user_investors ui WHERE ui.user_id = u.id), '{}') AS granted_investor_ids
       FROM users u LEFT JOIN investors i ON i.id = u.investor_id
      ORDER BY u.id`
  );
  res.json(rows);
}));
router.post('/users', authenticate, blockScoped, requireRole('admin'), wrap(createUser));
router.put('/users/:id', authenticate, blockScoped, requireRole('admin'), wrap(updateUser));
router.delete('/users/:id', authenticate, blockScoped, requireRole('admin'), wrap(deleteUser));
router.post('/users/:id/password', authenticate, blockScoped,
  requireRole('admin'), wrap(resetPassword));

/**
 * Send somebody a reset link, from the office.
 *
 * The telephone case: an investor rings up saying they cannot get in.
 * Better than typing a password for them and reading it down the line —
 * nothing is spoken aloud, nothing is written down, and the link dies in
 * an hour whether or not they use it.
 *
 * Administrators only, like every other route on this screen and for the
 * same reason: sending a link is choosing which mailbox may take over an
 * account. A portfolio manager who needs one sent asks an administrator,
 * and an investor does not need to ask anybody -- "Forgotten your
 * password?" on the sign-in screen is theirs, which is the point of the
 * whole feature.
 */
router.post('/users/:id/reset-link', authenticate, blockScoped,
  requireRole('admin'), wrap(async (req, res) => {
    const id = int(req.params.id);
    const { rows } = await q(
      `SELECT id, email, full_name, role, is_active, must_change_password, last_login_at
         FROM users WHERE id = $1`, [id]);
    const user = rows[0];
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!user.is_active)
      return res.status(400).json({
        error: 'That account is suspended. Reactivate it first — a reset link will not '
          + 'let a suspended account in.' });

    const problem = appUrlMissing();
    if (problem)
      return res.status(503).json({
        error: `A reset link cannot be built on this server: ${problem}` });

    /* An INVITATION or a RESET, decided from the account rather than
       from which button was pressed.
       An account that has been invited and never used has no password to
       reset -- "use this link and choose a new one" is the wrong sentence
       to send somebody who has never had one -- and it needs the seven
       days an invitation gets, not the hour a reset gets. The button on
       the Users screen says "Resend invitation" for exactly these rows,
       and it would have quietly downgraded a seven-day invitation to a
       one-hour link, which is the Friday-evening problem the longer
       window exists to prevent. */
    const firstTime = !!user.must_change_password && !user.last_login_at;
    const token = await issueReset(user.id, {
      requestedBy: req.user.uid,
      origin: describeOrigin(req),
      ttlMs: firstTime ? INVITE_TTL_MS : RESET_TTL_MS,
    });
    const lasts = firstTime ? INVITE_TTL_WORDS : RESET_TTL_WORDS;
    await sendMail(firstTime ? 'account_invite' : 'password_reset', {
      to: user.email, userId: user.id, name: user.full_name, email: user.email,
      token, lasts, who: req.user.name || 'The office', role: user.role });
    flushMail({ limit: 5 }).catch(() => {});
    await audit(req.user.uid, 'user', user.id, 'update',
      `${firstTime ? 'resent the invitation' : 'sent a password reset link'} to `
      + `${user.email} · ${describeOrigin(req)}`);
    res.json({ ok: true, email: user.email, expires_in: lasts, invitation: firstTime });
  }));

// Everything below requires a session AND a fresh read of the account.
// authenticate is the pair; nothing may sit between its two halves.
router.use(authenticate);

/* ------------------------------------------------------------------ *
 * The reviewing doctor's door
 * ------------------------------------------------------------------ */

/**
 * A `medical` login reaches the review queue and nothing else.
 *
 * Written as an ALLOWLIST rather than as a guard on each route, and that
 * is the only defensible way round. There are several hundred routes in
 * this file and there will be more next month; a rule that has to be
 * remembered on every one of them is a rule that will be forgotten on
 * one of them, and the one it is forgotten on will be the one that
 * quotes a price. Anything not named here is 403 for this role,
 * including every route added after this comment was written.
 *
 * What is on the list, and why each is on it:
 *   auth      - to sign in, sign out, change a password, and be told who
 *               they are. Without these the account cannot be used.
 *   me/prefs  - their own screen settings. Their own row, nobody else's.
 *   medical-reviews - the work.
 *
 * Not on it, deliberately: policies, opportunities, investors, funds,
 * documents in general, valuations, LE reports, exports, reports, the
 * activity log. A reviewing doctor who can see the asking price is no
 * longer giving an independent opinion, and a queue that can be walked
 * sideways into the book is not a queue, it is an account.
 */
const MEDICAL_PATHS = [
  /^\/auth\//,
  /^\/me\/prefs$/,
  /^\/medical-reviews(\/|$)/,
];
const isMedical = (req) => req.user?.role === 'medical';
router.use((req, res, next) => {
  if (!isMedical(req)) return next();
  if (MEDICAL_PATHS.some((re) => re.test(req.path))) return next();
  /* Said as "not available on this account" rather than "not found":
     the reviewer is a colleague who has clicked something, not somebody
     probing, and a bare 404 would read as a broken application. */
  return res.status(403).json({
    error: 'This is a medical review account. It reaches the review queue and nothing else.' });
});

/**
 * A CFO login reaches its entities' policies and nothing else.
 *
 * An allowlist, for the reason the reviewer's is one: a route added next
 * month is refused to this role by default. Reads only, apart from signing
 * in and out, changing their own password and their own screen settings.
 *
 * On it: the portfolio dashboard, the policies and each policy, its return,
 * the premium calendar and the realized maturities -- the investor's own
 * screens -- plus their own account. Every one of those routes is already
 * scoped by entity for a portfolio manager, and fundScope gives a CFO the
 * same scope. Not on it: investors, opportunities, agreements, capital
 * calls, documents, reports, exports, valuations, LE reports, the activity
 * log, anything that writes.
 */
const CFO_READS = [
  /^\/policies$/,
  /^\/policies\/\d+$/,
  /^\/policies\/\d+\/irr$/,
  /^\/analytics\/summary$/,
  /^\/servicing$/,
  /^\/funds$/,
  /^\/me\/notices$/,
  /^\/me\/notifications$/,
  /^\/security\/locations$/,
];
const CFO_ANY = [/^\/auth\//, /^\/me\/prefs(\/[a-z_]+)?$/, /^\/me\/notices\/seen$/,
  // The one thing a CFO may write: the cost of capital on one of its policies.
  /^\/policies\/\d+\/cost-of-capital$/];
router.use((req, res, next) => {
  if (!isCfo(req)) return next();
  if (CFO_ANY.some((re) => re.test(req.path))) return next();
  if (req.method === 'GET' && CFO_READS.some((re) => re.test(req.path))) return next();
  return res.status(403).json({
    error: 'This is a read-only CFO account. It reaches its entities\' policies and nothing else.' });
});

/** The other direction: keep the desk out of the reviewer's chair. */
const blockMedical = (req, res, next) => (isMedical(req)
  ? res.status(403).json({ error: 'Not available on a medical review account' })
  : next());

/**
 * Medical review is the administrators' and the doctor's, and nobody
 * else's.
 *
 * Everything in this family carries clinical material: an insured's
 * name against a diagnosis, the records the office shared, a
 * physician's written opinion of how long somebody has. A portfolio
 * manager runs a book — that work needs the life expectancy, which is
 * on the deal, and not the chart behind it.
 *
 * Enforced here rather than route by route, for the same reason the
 * reviewer's allowlist is: a route added next month is covered by
 * default, and the one it was forgotten on would be the one carrying a
 * diagnosis.
 */
router.use((req, res, next) => {
  if (!/^\/medical-reviews(\/|$)/.test(req.path)) return next();
  if (isMedical(req) || req.user?.role === 'admin') return next();
  return res.status(403).json({
    error: 'Medical review is open to administrators and to the reviewing doctor.' });
});

/* Mortality Watch is the administrators', the whole family of routes, in
   one place: it is a list of named people the firm is watching for news
   of a death, matched against obituaries, and nobody else's work needs
   that. Refused here rather than route by route so the one added next
   month is refused too. */
router.use((req, res, next) => {
  if (!/^\/mortality-watch(\/|$)/.test(req.path)) return next();
  if (req.user?.role === 'admin') return next();
  return res.status(403).json({ error: 'Mortality Watch is open to administrators only.' });
});

/* ------------------------------------------------------------------ *
 * de-identification for investors
 * ------------------------------------------------------------------ */

/**
 * An investor is entitled to know what they own. They are not entitled to
 * know who is insured under it, and a name attached to a life expectancy and
 * a set of impairments is health information about an identifiable person.
 * So the name is reduced to initials before it leaves the building.
 *
 * This is done once, at the edge, rather than at each of the twenty-odd
 * places a name is selected. A screen added next year is covered by default;
 * a screen someone forgets to mask is not a possibility. It also covers what
 * the browser does downstream — every export, print and report is built from
 * this response, so none of them can carry a name the API never sent.
 */
const NAME_KEYS = new Set([
  'display_name', 'insured', 'insured_name', 'primary_insured',
  'insured_first', 'insured_last', 'first_name', 'last_name',
  'insured_first_name', 'insured_last_name',
]);
const FIRST_KEYS = ['insured_first', 'first_name', 'insured_first_name'];
const LAST_KEYS = ['insured_last', 'last_name', 'insured_last_name'];
const WHOLE_KEYS = ['display_name', 'insured', 'insured_name', 'primary_insured'];

/* The second life on a survivorship deal, masked separately.
 *
 * It cannot join the lists above. `initialsFor` takes the first non-empty
 * of FIRST_KEYS to build one set of initials for the row, so adding these
 * to it would print the FIRST insured's initials against both people --
 * which is worse than not masking at all, because it looks masked and is
 * wrong. A second person needs their own initial, taken from their own
 * field. */
const SECOND_KEYS = ['insured2_first_name', 'insured2_last_name'];

const initialOf = (v) => {
  const t = str(v).replace(/[^\p{L}]/gu, '');
  return t ? `${t[0].toUpperCase()}.` : '';
};

/** "Margaret", "Ashford" -> { first: "M.", last: "A.", whole: "M. A." } */
function initialsFor(row) {
  let first = initialOf(FIRST_KEYS.map((k) => row[k]).find((v) => str(v)));
  let last = initialOf(LAST_KEYS.map((k) => row[k]).find((v) => str(v)));
  if (!first && !last) {
    const whole = str(WHOLE_KEYS.map((k) => row[k]).find((v) => str(v)));
    const parts = whole.split(/[\s,]+/).filter(Boolean);
    if (parts.length === 1) last = initialOf(parts[0]);
    else if (parts.length > 1) {
      // "Ashford, Margaret" reads the other way round from "Margaret Ashford".
      const reversed = /,/.test(whole);
      first = initialOf(reversed ? parts[1] : parts[0]);
      last = initialOf(reversed ? parts[0] : parts[parts.length - 1]);
    }
  }
  return { first, last, whole: [first, last].filter(Boolean).join(' ') || '—' };
}

function deidentify(value, seen = new WeakSet()) {
  if (Array.isArray(value)) return value.map((v) => deidentify(v, seen));
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  if (seen.has(value)) return value;
  seen.add(value);

  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = deidentify(v, seen);

  const named = [...NAME_KEYS].filter((k) => k in out);
  if (named.length) {
    const { first, last, whole } = initialsFor(value);
    /* A first-name field keeps the first initial and a last-name field the
       last one, so a screen with two columns reads "H." and "F." while a
       screen that composes them still reads "H. F." — and so does one that
       prints display_name. No caller has to know it is looking at a mask. */
    for (const k of FIRST_KEYS) if (k in out && out[k] !== null) out[k] = first || whole;
    for (const k of LAST_KEYS) if (k in out && out[k] !== null) out[k] = last || whole;
    for (const k of WHOLE_KEYS) if (k in out && out[k] !== null) out[k] = whole;
    if (!WHOLE_KEYS.some((k) => k in out)) out.display_name = whole;
  }
  /* Outside the block above, deliberately. It has to run whether or not
     the first life is on the same object, and it must not drag a
     display_name onto a row that never had one. A field that is empty
     stays empty -- an ordinary deal has no second insured, and writing a
     mask into a blank would invent one. */
  for (const k of SECOND_KEYS)
    if (k in out && str(out[k])) out[k] = initialOf(value[k]);
  return out;
}

/*
 * One exception, set per-response rather than per-route so it has to be
 * asked for: an operating agreement. The member is a party to it, the
 * document names what the LLC was formed to hold, and the clauses are
 * rendered as prose that no field-level mask could reach — half-masking
 * it would leave the summary and the body disagreeing about the same
 * document. Whether the insured is named at all is a drafting decision,
 * made once when the agreement is written, and the field is optional.
 */
router.use((req, res, next) => {
  if (!isInvestor(req) && !isCfo(req)) return next();
  const send = res.json.bind(res);
  /* A CFO holds no share of anything, so the per-row "my_pct" (always 100
     for a reader with no investor scope) is taken off rather than left to
     read as "you own all of this". */
  /* A CFO is the entity's own officer and sees the insured's full name;
     only an investor gets initials. */
  if (isCfo(req)) {
    /* No matured policies on a CFO login: the realized book is not theirs.
       Taken out of the policy list, and a matured policy's own page and
       return are "not found", the same as one outside their entities. */
    res.json = (body) => {
      if (res.statusCode < 400) {
        if (req.path === '/policies' && Array.isArray(body))
          body = body.filter((r) => r?.status !== 'Matured');
        else if (/^\/policies\/\d+(\/irr)?$/.test(req.path) && body?.status === 'Matured') {
          res.status(404);
          return send({ error: 'Policy not found' });
        }
      }
      return send(withoutShare(body));
    };
    return next();
  }
  res.json = (body) => send(withoutKeys(res.locals.identified ? body : deidentify(body), DESK_FLAGS));
  next();
});

/* ------------------------------------------------------------------ *
 * Carried interest is the administrators' and nobody else's
 *
 * What the managing partner takes -- the rate an entity charges, the
 * amount on each policy, the commission, the return "net to investors"
 * after it -- is shown to administrators only. Every other account
 * (editor, viewer, portfolio manager, investor, CFO) gets responses with
 * those fields taken out, here at the edge, so no screen, export or
 * report built from a response can show what the API never sent.
 *
 * An investor's own figures are still net of it where they always were;
 * that is their money, computed in the SQL, and it does not name it.
 * ------------------------------------------------------------------ */
const CARRY_KEYS = new Set(['carry', 'carry_pct', 'charges_carry', 'commission',
  'commission_pct', 'net_rate', 'net_compound_rate', 'net_profit', 'net_return',
  'policies_without_carry']);
/* The firm's cost of capital and the return after it: administrators,
   portfolio managers and CFO logins. Taken off for everybody else. */
const COC_ROLES = ['admin', 'manager', 'cfo'];
const mayCoc = (req) => COC_ROLES.includes(req.user?.role);
const COC_KEYS = new Set(['cost_of_capital_pct', 'cost_of_capital', 'cost_of_capital_overall']);

/* The rate that applies: the record's own, else this person's overall rate.
   The overall rate is read once per request. */
async function overallCoc(req) {
  if (req._coc !== undefined) return req._coc;
  const { rows } = await q(`SELECT value FROM user_prefs WHERE user_id = $1 AND name = 'cost_of_capital'`,
    [req.user.uid]);
  const v = rows[0]?.value?.pct;
  req._coc = v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
  return req._coc;
}
const effectiveCoc = (own, overall) => (own != null ? Number(own) : overall);
function withoutKeys(value, keys) {
  if (Array.isArray(value)) return value.map((v) => withoutKeys(v, keys));
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) if (!keys.has(k)) out[k] = withoutKeys(v, keys);
  return out;
}
router.use((req, res, next) => {
  if (!req.user || req.user.role === 'admin') return next();
  const keys = mayCoc(req) ? CARRY_KEYS : new Set([...CARRY_KEYS, ...COC_KEYS]);
  const send = res.json.bind(res);
  res.json = (body) => send(withoutKeys(body, keys));
  next();
});

/* The desk's two policy flags (ROP, age-100 issue) are staff working notes:
   not sent to an investor or a CFO login. */
const DESK_FLAGS = new Set(['rop', 'age100_issue', 'valuation_low', 'valuation_high']);
function withoutShare(value) {
  if (Array.isArray(value)) return value.map(withoutShare);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out = {};
  for (const [k, v] of Object.entries(value))
    if (k !== 'my_pct' && !DESK_FLAGS.has(k)) out[k] = withoutShare(v);
  return out;
}

/**
 * Every route parameter in this API is a database serial. Reject anything that
 * is not one before it reaches a query: otherwise Postgres raises the type
 * error, and a message naming the column type it expected is a free hint to
 * anyone probing. A bad id is "not found", which is also simply true.
 */
const serialParam = (req, res, next, v) =>
  /^\d{1,9}$/.test(String(v)) ? next() : res.status(404).json({ error: 'Not found' });
router.param('id', serialParam);
router.param('linkId', serialParam);

/* ------------------------------------------------------------------ *
 * funds
 * ------------------------------------------------------------------ */

router.get('/funds', (req, res, next) => (isCfo(req) ? next() : blockInvestors(req, res, next)),
  wrap(async (req, res) => {
  const funds = fundScope(req);
  const { rows } = await q(
    /* Average insured age, per owner entity.
       Counted over distinct lives rather than over policies: an entity
       holding two contracts on the same person has one life in its book,
       not two, and averaging per policy would quietly double-weight them.
       Every life the entity is exposed to is included — the second life on
       a survivorship contract as much as the primary — because that is
       what the entity's mortality actually depends on. Lives with no date
       of birth are left out of the mean rather than counted as zero, and
       the count of lives is returned beside it so the reader can see how
       much the figure is standing on. */
    `SELECT f.*,
            COUNT(p.id)::int AS policy_count,
            COALESCE(SUM(COALESCE(pl.death_benefit, p.face_amount)), 0) AS total_death_benefit,
            COALESCE(SUM(pl.total_invested), 0) AS total_invested,
            lives.n            AS lives_count,
            lives.dated        AS lives_with_dob,
            lives.avg_age      AS avg_insured_age
       FROM funds f
       LEFT JOIN policies p ON p.fund_id = f.id
                           AND p.status NOT IN ('Lapsed','Sold','Matured')
       LEFT JOIN policy_latest pl ON pl.id = p.id
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int                                            AS n,
                COUNT(i.dob)::int                                        AS dated,
                ROUND(AVG(EXTRACT(YEAR FROM age(CURRENT_DATE, i.dob)))::numeric, 1)
                                                                         AS avg_age
           FROM insureds i
          WHERE i.id IN (
            SELECT pol.insured_id
              FROM policies pol
             WHERE pol.fund_id = f.id
               AND pol.status NOT IN ('Lapsed','Sold','Matured')
               AND pol.insured_id IS NOT NULL
            UNION
            SELECT pi.insured_id
              FROM policy_insureds pi
              JOIN policies pol2 ON pol2.id = pi.policy_id
             WHERE pol2.fund_id = f.id
               AND pol2.status NOT IN ('Lapsed','Sold','Matured'))
            AND i.date_of_death IS NULL
       ) lives ON TRUE
      WHERE ($1::int[] IS NULL OR f.id = ANY($1))
      GROUP BY f.id, lives.n, lives.dated, lives.avg_age
      ORDER BY f.code`,
    [funds]
  );
  /* The same average, weighted by death benefit, per entity. */
  for (const r of rows) {
    const { rows: wa } = await q(weightedAgeSql('pl.fund_id = $1'), [r.id]);
    r.avg_insured_age_db = wa[0]?.avg_age_db ?? null;
  }
  res.json(rows);
}));

/**
 * The carried interest an entity charges, from a form.
 *
 * Absent means leave it alone, which is what lets a rename not silently
 * change the terms. "Not charged" is simply zero — a book managed for a fee
 * is not a special case, it is the same field with nothing in it.
 */
function carryPctFrom(body) {
  if (body.charges_carry === false || body.charges_carry === 'false') return 0;
  if (!('carry_pct' in body) && !('charges_carry' in body)) return null;
  const v = num(body.carry_pct);
  if (v === null) return body.charges_carry ? CARRY_PCT : 0;
  if (v < 0 || v > 100) return { error: 'Carried interest is a percentage between 0 and 100.' };
  return v;
}

router.post('/funds', blockScoped, requireRole('admin','editor'), wrap(async (req, res) => {
  const code = str(req.body.code);
  if (!code) return res.status(400).json({ error: 'A code is required' });
  // The rate is an administrator's to set; anyone else's request leaves it alone.
  const carry = req.user.role === 'admin' ? carryPctFrom(req.body) : null;
  if (carry && carry.error) return res.status(400).json({ error: carry.error });
  const { rows } = await q(
    `INSERT INTO funds (code, name, notes, carry_pct) VALUES ($1,$2,$3,COALESCE($4, 10))
     ON CONFLICT (code) DO UPDATE SET
       name  = COALESCE(NULLIF(EXCLUDED.name,''),  funds.name),
       notes = COALESCE(NULLIF(EXCLUDED.notes,''), funds.notes),
       carry_pct = COALESCE($4, funds.carry_pct)
     RETURNING *`,
    [code, str(req.body.name), str(req.body.notes), carry]
  );
  await audit(req.user.uid, 'fund', rows[0].id, 'create',
    req.user.role === 'admin' ? `${code} · carried interest ${rows[0].carry_pct}%` : code);
  res.status(201).json(rows[0]);
}));

router.put('/funds/:id', blockScoped, requireRole('admin','editor'), wrap(async (req, res) => {
  const code = str(req.body.code);
  if (!code) return res.status(400).json({ error: 'A code is required' });
  try {
    const carry = req.user.role === 'admin' ? carryPctFrom(req.body) : null;
    if (carry && carry.error) return res.status(400).json({ error: carry.error });
    const { rows: was } = await q('SELECT carry_pct FROM funds WHERE id = $1', [req.params.id]);
    const { rows } = await q(
      `UPDATE funds SET code = $1, name = $2, notes = $3,
              carry_pct = COALESCE($4, carry_pct)
        WHERE id = $5 RETURNING *`,
      [code, str(req.body.name), str(req.body.notes), carry, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Entity not found' });
    /* Changing the rate changes what every investor in that entity is shown,
       so it is written down in its own words rather than as "update". */
    const changed = was[0] && Number(was[0].carry_pct) !== Number(rows[0].carry_pct);
    await audit(req.user.uid, 'fund', rows[0].id, 'update',
      changed
        ? `${code} · carried interest ${was[0].carry_pct}% → ${rows[0].carry_pct}%`
        : code);
    res.json(rows[0]);
  } catch (e) {
    if (e.code === '23505')
      return res.status(409).json({ error: 'Another entity already uses that code' });
    throw e;
  }
}));

/** Refuses to orphan policies — reassign them first. */
router.delete('/funds/:id', blockScoped, requireRole('admin','editor'), wrap(async (req, res) => {
  const { rows: used } = await q(
    'SELECT COUNT(*)::int AS n FROM policies WHERE fund_id = $1', [req.params.id]
  );
  if (used[0].n > 0)
    return res.status(409).json({
      error: `${used[0].n} ${used[0].n === 1 ? 'policy is' : 'policies are'} still owned by this entity. ` +
             'Reassign them to another owner first.' });

  const { rows } = await q('DELETE FROM funds WHERE id = $1 RETURNING code', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Entity not found' });
  await audit(req.user.uid, 'fund', Number(req.params.id), 'delete', rows[0].code);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ *
 * insureds
 * ------------------------------------------------------------------ */

router.get('/insureds', wrap(async (req, res) => {
  const search = str(req.query.search);
  const scope = scopeId(req);
  const funds = fundScope(req);
  // Narrow to one owner entity, the same way the dashboard does. It joins
  // through the policies the person is insured under, so a life covered by
  // two entities appears under either — which is the truth about them.
  const fund = fundParam(req.query.fund);
  const { rows } = await q(
    `SELECT i.*, COUNT(p.id)::int AS policy_count
       FROM insureds i
       JOIN policies p ON p.insured_id = i.id AND ${visibleTo('p.id', 'p.fund_id', 2, 3)}
       LEFT JOIN funds f ON f.id = p.fund_id
      WHERE ($1 = '' OR i.first_name ILIKE '%'||$1||'%' OR i.last_name ILIKE '%'||$1||'%'
             OR i.display_name ILIKE '%'||$1||'%')
        AND ($4 = '' OR f.code = ANY(string_to_array($4, ',')))
      GROUP BY i.id ORDER BY i.last_name, i.first_name`,
    [search, scope, funds, fund]
  );
  res.json(rows);
}));

router.get('/insureds/:id', wrap(async (req, res) => {
  const scope = scopeId(req);
  const funds = fundScope(req);
  const { rows } = await q(
    `SELECT i.* FROM insureds i
      WHERE i.id = $1
        AND EXISTS (SELECT 1 FROM policies p
                     WHERE p.insured_id = i.id AND ${visibleTo('p.id', 'p.fund_id', 2, 3)})`,
    [req.params.id, scope, funds]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Insured not found' });
  const pol = await q(
    `SELECT pl.* FROM policy_latest pl
      WHERE pl.insured_id = $1 AND ${visibleTo('pl.id', 'pl.fund_id', 2, 3)}`,
    [req.params.id, scope, funds]
  );
  res.json({ ...rows[0], policies: pol.rows });
}));

router.post('/insureds', blockInvestors, canEdit, wrap(async (req, res) => {
  const { cols, vals } = buildSet(INSURED_FIELDS, req.body);
  if (!cols.length) return res.status(400).json({ error: 'No fields supplied' });
  const ph = cols.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await q(
    `INSERT INTO insureds (${cols.join(',')}) VALUES (${ph}) RETURNING *`, vals
  );
  await audit(req.user.uid, 'insured', rows[0].id, 'create', rows[0].last_name);
  res.status(201).json(rows[0]);
}));

router.put('/insureds/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const mFunds = fundScope(req);
  if (mFunds !== null) {
    const { rows: own } = await q(
      `SELECT 1 FROM policies WHERE insured_id = $1 AND fund_id = ANY($2) LIMIT 1`,
      [req.params.id, mFunds]
    );
    if (!own[0]) return res.status(404).json({ error: 'Insured not found' });
  }
  const { sets, vals, next } = buildSet(INSURED_FIELDS, req.body);
  if (!sets.length) return res.status(400).json({ error: 'No fields supplied' });
  const { rows } = await q(
    `UPDATE insureds SET ${sets.join(',')}, updated_at = now() WHERE id = $${next} RETURNING *`,
    [...vals, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Insured not found' });
  await audit(req.user.uid, 'insured', rows[0].id, 'update', sets.join(','));

  // Recording a death moves policies out of the active book by database
  // trigger. Report which ones, so the person who typed the date is told
  // rather than discovering it later.
  let maturityChanges = [];
  if ('date_of_death' in req.body) {
    const { rows: affected } = await q(
      `SELECT p.id, p.policy_number, p.carrier_name, p.status, p.matured_on
         FROM policies p
        WHERE p.insured_id = $1
           OR p.id IN (SELECT policy_id FROM policy_insureds WHERE insured_id = $1)`,
      [rows[0].id]
    );
    maturityChanges = affected.map((p) => ({
      id: p.id, policy_number: p.policy_number, carrier_name: p.carrier_name,
      matured: p.status === 'Matured' && p.matured_on !== null,
    }));
    for (const p of affected.filter((x) => x.status === 'Matured' && x.matured_on))
      await audit(req.user.uid, 'policy', p.id, 'update',
        `matured on ${p.matured_on} (death recorded for ${rows[0].last_name || rows[0].display_name})`);
  }
  res.json({ ...rows[0], policies: maturityChanges });
}));

/* ------------------------------------------------------------------ *
 * policies
 * ------------------------------------------------------------------ */

router.get('/policies', wrap(async (req, res) => {
  const search = str(req.query.search);
  const status = str(req.query.status);
  const fund = fundParam(req.query.fund);
  const scope = scopeId(req);
  const funds = fundScope(req);
  const { rows } = await q(
    /* `pl.*` first, then the two money-back columns written over it: a
       death benefit and a claim paid are what the investor receives, so
       they read net of the managing partner's share. The client multiplies
       by the share afterwards, which carry is indifferent to. */
    `SELECT pl.*,
            ${afterCarry('COALESCE(pl.death_benefit, pl.face_amount)', 'pl.total_invested', 4)}
                                                     AS death_benefit,
            ${afterCarry('pl.proceeds_amount', 'pl.total_invested', 4)} AS proceeds_amount,
            /* The next premium actually scheduled against this policy.
               premium_required and next_premium_due on the record beside
               them describe how the policy was written; these are what
               somebody entered on the servicing calendar, which is the only
               thing any screen or report that says money is due may read. */
            (SELECT r.due_date FROM policy_reminders r
              WHERE r.policy_id = pl.id AND r.kind = 'Premium' AND r.done_at IS NULL
                AND r.due_date >= CURRENT_DATE
              ORDER BY r.due_date LIMIT 1)            AS next_scheduled_due,
            (SELECT r.amount FROM policy_reminders r
              WHERE r.policy_id = pl.id AND r.kind = 'Premium' AND r.done_at IS NULL
                AND r.due_date >= CURRENT_DATE
              ORDER BY r.due_date LIMIT 1)            AS next_scheduled_amount,
            (SELECT COALESCE(SUM(r.amount), 0) FROM policy_reminders r
              WHERE r.policy_id = pl.id AND r.kind = 'Premium' AND r.done_at IS NULL
                AND r.due_date >= CURRENT_DATE
                AND r.due_date < CURRENT_DATE + 365)  AS scheduled_next_12mo,
            ${shareOf('pl.id', 4)} AS my_pct
       FROM policy_latest pl
      WHERE ($1 = '' OR pl.policy_number ILIKE '%'||$1||'%'
             OR pl.carrier_name ILIKE '%'||$1||'%'
             OR pl.insured_last ILIKE '%'||$1||'%'
             OR pl.insured_first ILIKE '%'||$1||'%'
             OR pl.display_name ILIKE '%'||$1||'%')
        AND ($2 = '' OR pl.status = $2)
        -- Matured policies belong to the Maturities register, not the active
        -- book. They come back only when explicitly asked for by status.
        AND ($2 <> '' OR pl.status <> 'Matured')
        AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))
        AND ${visibleTo('pl.id', 'pl.fund_id', 4, 5)}
      ORDER BY pl.insured_last, pl.insured_first, pl.policy_number`,
    [search, status, fund, scope, funds]
  );
  res.json(rows);
}));

router.get('/policies/:id', wrap(async (req, res) => {
  const scope = scopeId(req);
  const funds = fundScope(req);
  const { rows } = await q(
    // Same rule as the grid: what comes back reads net for an investor.
    `SELECT pl.*,
            ${afterCarry('COALESCE(pl.death_benefit, pl.face_amount)', 'pl.total_invested', 2)}
                                                     AS death_benefit,
            ${afterCarry('pl.proceeds_amount', 'pl.total_invested', 2)} AS proceeds_amount,
            /* The next premium actually scheduled against this policy.
               premium_required and next_premium_due on the record beside
               them describe how the policy was written; these are what
               somebody entered on the servicing calendar, which is the only
               thing any screen or report that says money is due may read. */
            (SELECT r.due_date FROM policy_reminders r
              WHERE r.policy_id = pl.id AND r.kind = 'Premium' AND r.done_at IS NULL
                AND r.due_date >= CURRENT_DATE
              ORDER BY r.due_date LIMIT 1)            AS next_scheduled_due,
            (SELECT r.amount FROM policy_reminders r
              WHERE r.policy_id = pl.id AND r.kind = 'Premium' AND r.done_at IS NULL
                AND r.due_date >= CURRENT_DATE
              ORDER BY r.due_date LIMIT 1)            AS next_scheduled_amount,
            (SELECT COALESCE(SUM(r.amount), 0) FROM policy_reminders r
              WHERE r.policy_id = pl.id AND r.kind = 'Premium' AND r.done_at IS NULL
                AND r.due_date >= CURRENT_DATE
                AND r.due_date < CURRENT_DATE + 365)  AS scheduled_next_12mo,
            ${shareOf('pl.id', 2)} AS my_pct
       FROM policy_latest pl
      WHERE pl.id = $1 AND ${visibleTo('pl.id', 'pl.fund_id', 2, 3)}`,
    [req.params.id, scope, funds]
  );
  // A policy the investor doesn't hold is reported as missing, not forbidden —
  // "forbidden" would confirm it exists.
  if (!rows[0]) return res.status(404).json({ error: 'Policy not found' });
  const [values, txns, extra, reminders] = await Promise.all([
    q(`SELECT v.*,
              r.id        AS statement_premium_id,
              r.due_date  AS next_premium_due,
              r.amount    AS next_premium_amount
         FROM policy_values v
         LEFT JOIN policy_reminders r
           ON r.from_value_id = v.id AND r.done_at IS NULL
        WHERE v.policy_id = $1 ORDER BY v.as_of_date DESC`, [req.params.id]),
    q('SELECT * FROM transactions WHERE policy_id = $1 ORDER BY txn_date DESC, id DESC', [req.params.id]),
    q(`SELECT pi.id AS link_id, pi.role, pi.notes AS link_notes, i.*
         FROM policy_insureds pi JOIN insureds i ON i.id = pi.insured_id
        WHERE pi.policy_id = $1 ORDER BY pi.id`, [req.params.id]),
    /* A scheduled premium is money the investor will be asked for, so it
       belongs in front of them. The rest of the follow-up schedule — chase
       this form, call that carrier — is servicing work and stays internal. */
    q(`SELECT r.*, u.full_name AS done_by_name
         FROM policy_reminders r LEFT JOIN users u ON u.id = r.done_by
        WHERE r.policy_id = $1
          AND ($2::boolean IS NOT TRUE OR (r.kind = 'Premium' AND r.done_at IS NULL))
        ORDER BY (r.done_at IS NOT NULL), r.due_date, r.id`,
      [req.params.id, isInvestor(req) || isCfo(req)]),
  ]);
  // Staff see the whole cap table; an investor sees only their own line.
  const owners = await q(
    `SELECT pi.id, pi.pct, pi.acquired_on, pi.notes,
            i.id AS investor_id, i.name, i.investor_type
       FROM policy_investors pi JOIN investors i ON i.id = pi.investor_id
      WHERE pi.policy_id = $1 AND ($2::int IS NULL OR pi.investor_id = $2)
      ORDER BY pi.pct DESC, i.name`,
    [req.params.id, scope]
  );

  res.json({
    ...rows[0],
    values: values.rows,
    transactions: txns.rows,
    additionalInsureds: extra.rows,
    /* A CFO sees the policy, not who holds it: no investor names. */
    owners: isCfo(req) ? [] : owners.rows,
    /* Staff only, the same rule the opportunity follows. What the desk
       paid is the investor's business; what the desk's model thinks the
       policy is worth is the desk's. */
    valuations: scope === null && !isCfo(req) ? await valuationsFor('policy', req.params.id) : undefined,
    /* One level tighter than the valuations beside them: a
       life-expectancy report is a reading of somebody's medical file, and
       the headline still says how long they are expected to live. An
       administrator holds it inherently; anybody else only if one has
       granted it by name. */
    le_reports: scope === null && req.user?.canLe
      ? await leReportsFor('policy', req.params.id, req) : undefined,
    /* The reports somebody was SENT, as opposed to the ones this
       application ran. Same grant, same reason -- see `leDocsFor`. */
    le_documents: scope === null && req.user?.canLe
      ? await leDocsFor('policy', req.params.id) : undefined,
    reminders: reminders.rows,
  });
}));

/* ---- additional lives on a policy (survivorship / joint) ---- */

router.post('/policies/:id/insureds', blockInvestors, canEdit, inPolicyScope('id'), wrap(async (req, res) => {
  const insuredId = await resolveInsured(req.body);
  if (!insuredId) return res.status(400).json({ error: 'A last name is required' });

  const { rows: pol } = await q('SELECT insured_id FROM policies WHERE id = $1', [req.params.id]);
  if (!pol[0]) return res.status(404).json({ error: 'Policy not found' });
  if (pol[0].insured_id === insuredId)
    return res.status(409).json({ error: 'That person is already the primary insured on this policy' });

  const role = ['Joint', 'Survivorship', 'Secondary', 'Other'].includes(req.body.role)
    ? req.body.role : 'Joint';
  try {
    const { rows } = await q(
      `INSERT INTO policy_insureds (policy_id, insured_id, role, notes)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [req.params.id, insuredId, role, str(req.body.notes)]
    );
    await audit(req.user.uid, 'policy_insured', rows[0].id, 'create', `policy ${req.params.id}`);
    res.status(201).json(rows[0]);
  } catch (e) {
    if (e.code === '23505')
      return res.status(409).json({ error: 'That person is already listed on this policy' });
    throw e;
  }
}));

router.delete('/policy-insureds/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const { rows: link } = await q('SELECT policy_id FROM policy_insureds WHERE id = $1', [req.params.id]);
  if (!link[0] || !(await assertPolicyInScope(req, link[0].policy_id)))
    return res.status(404).json({ error: 'Not found' });
  const { rowCount } = await q('DELETE FROM policy_insureds WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Not found' });
  await audit(req.user.uid, 'policy_insured', req.params.id, 'delete', '');
  res.json({ ok: true });
}));

router.post('/policies', blockInvestors, canEdit, wrap(async (req, res) => {
  const body = { ...req.body };
  body.insured_id = await resolveInsured(body);
  body.fund_id = await resolveFund(body);
  const funds = fundScope(req);
  if (funds !== null && !funds.includes(body.fund_id))
    return res.status(403).json({ error: 'Assign the policy to one of your own entities' });
  const { cols, vals } = buildSet(POLICY_FIELDS, body);
  if (!cols.includes('policy_number'))
    return res.status(400).json({ error: 'Policy number is required' });
  const ph = cols.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await q(
    `INSERT INTO policies (${cols.join(',')}) VALUES (${ph}) RETURNING *`, vals
  );
  await audit(req.user.uid, 'policy', rows[0].id, 'create', rows[0].policy_number);
  res.status(201).json(rows[0]);
}));

router.put('/policies/:id', blockInvestors, canEdit, inPolicyScope('id'), wrap(async (req, res) => {
  const body = { ...req.body };
  if (body.insured_name || body.insured_last_name) body.insured_id = await resolveInsured(body);
  // Present-but-empty means "no owner", so test for the key rather than truthiness.
  if ('fund_code' in body || 'fund_id' in body) body.fund_id = await resolveFund(body);
  // A manager must not be able to move a policy out of their own entities.
  const mgrFunds = fundScope(req);
  if (mgrFunds !== null && 'fund_id' in body && !mgrFunds.includes(body.fund_id))
    return res.status(403).json({ error: 'You can only move a policy between your own entities' });
  /* A valuation range has to be a range: neither figure negative, and the
     low one not above the high one -- judged against what is already on
     the record, because the two are typed one at a time. */
  if ('valuation_low' in body || 'valuation_high' in body) {
    const { rows: cur } = await q('SELECT valuation_low, valuation_high FROM policies WHERE id = $1',
      [req.params.id]);
    const low = 'valuation_low' in body ? num(body.valuation_low) : (cur[0]?.valuation_low == null ? null : Number(cur[0].valuation_low));
    const high = 'valuation_high' in body ? num(body.valuation_high) : (cur[0]?.valuation_high == null ? null : Number(cur[0].valuation_high));
    if ((low !== null && low < 0) || (high !== null && high < 0))
      return res.status(400).json({ error: 'A valuation cannot be negative.' });
    if (low !== null && high !== null && low > high)
      return res.status(400).json({ error: 'The low valuation is above the high one.' });
  }
  const { sets, vals, next } = buildSet(POLICY_FIELDS, body);
  if (!sets.length) return res.status(400).json({ error: 'No fields supplied' });
  const { rows } = await q(
    `UPDATE policies SET ${sets.join(',')}, updated_at = now() WHERE id = $${next} RETURNING *`,
    [...vals, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Policy not found' });
  await audit(req.user.uid, 'policy', rows[0].id, 'update', sets.join(','));
  res.json(rows[0]);
}));

/**
 * Hard delete. Cascades to value snapshots, transactions and additional-insured
 * links, so the audit entry captures what was destroyed before it goes — the
 * activity log is the only remaining record afterwards.
 */
router.delete('/policies/:id', blockInvestors, adminOrManager, inPolicyScope('id'), wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT p.*, i.first_name, i.last_name,
            (SELECT COUNT(*)::int FROM policy_values v WHERE v.policy_id = p.id) AS value_count,
            (SELECT COUNT(*)::int FROM transactions t WHERE t.policy_id = p.id) AS txn_count,
            (SELECT COALESCE(SUM(amount),0) FROM transactions t WHERE t.policy_id = p.id) AS invested
       FROM policies p LEFT JOIN insureds i ON i.id = p.insured_id
      WHERE p.id = $1`,
    [req.params.id]
  );
  const p = rows[0];
  if (!p) return res.status(404).json({ error: 'Policy not found' });

  // Typed confirmation must match the policy number exactly.
  if (str(req.body?.confirm) !== str(p.policy_number))
    return res.status(400).json({ error: 'Confirmation text does not match the policy number' });

  await q('DELETE FROM policies WHERE id = $1', [req.params.id]);
  await audit(req.user.uid, 'policy', Number(req.params.id), 'delete',
    `${p.policy_number} · ${p.carrier_name} · ${[p.last_name, p.first_name].filter(Boolean).join(', ')} · ` +
    `face ${p.face_amount} · ${p.value_count} value snapshots · ${p.txn_count} transactions · ` +
    `${p.invested} invested`);

  res.json({ ok: true, deleted: {
    policy_number: p.policy_number, values: p.value_count, transactions: p.txn_count } });
}));

/**
 * Deleting a lot of policies at once.
 *
 * This exists because of imports. A file loaded with the wrong owner
 * column, or twice, or from the wrong export, leaves a hundred rows that
 * have to come out — and doing that one policy at a time, typing each
 * policy number into a confirmation box, is how somebody gives up half
 * way and leaves the book in a worse state than either extreme.
 *
 * It is the most destructive thing in the application, so:
 *
 *   - administrators only. A portfolio manager can delete a policy in
 *     their own entity one at a time; nobody clears a shelf but an admin.
 *   - all or nothing, inside one transaction. A bulk delete that half
 *     worked is worse than one that did not run.
 *   - the confirmation carries the count, so a number typed for one
 *     selection cannot authorise a different one.
 *   - what goes with them is counted and shown first. Transactions and
 *     value snapshots are obvious; the documents filed against a policy
 *     are not, and those are files that do not come back.
 */

/** Beyond this, do it in two goes — one transaction should stay bounded. */
const BULK_DELETE_LIMIT = 500;

/** The exact words. Tied to the count, so it changes with the selection. */
export const bulkDeletePhrase = (n) => `DELETE ${n}`;

async function bulkDeleteTally(ids) {
  const { rows } = await q(
    `SELECT p.id, p.policy_number, p.carrier_name, p.face_amount, p.status,
            i.first_name, i.last_name,
            (SELECT COUNT(*)::int FROM policy_values v   WHERE v.policy_id = p.id) AS value_count,
            (SELECT COUNT(*)::int FROM transactions t    WHERE t.policy_id = p.id) AS txn_count,
            (SELECT COUNT(*)::int FROM policy_investors a WHERE a.policy_id = p.id) AS holder_count,
            (SELECT COUNT(*)::int FROM documents d       WHERE d.policy_id = p.id) AS document_count,
            (SELECT COALESCE(SUM(amount),0) FROM transactions t WHERE t.policy_id = p.id) AS invested
       FROM policies p LEFT JOIN insureds i ON i.id = p.insured_id
      WHERE p.id = ANY($1::int[])
      ORDER BY p.policy_number`,
    [ids]
  );
  const sum = (k) => rows.reduce((a, r) => a + Number(r[k] || 0), 0);
  return {
    policies: rows,
    count: rows.length,
    values: sum('value_count'),
    transactions: sum('txn_count'),
    holders: sum('holder_count'),
    documents: sum('document_count'),
    invested: sum('invested'),
    face_amount: sum('face_amount'),
    confirm_phrase: bulkDeletePhrase(rows.length),
  };
}

/** Which ids were asked for, cleaned up — no duplicates, no rubbish. */
function bulkIds(body) {
  const raw = Array.isArray(body?.ids) ? body.ids : [];
  const ids = [...new Set(raw.map((v) => int(v)).filter((v) => Number.isInteger(v) && v > 0))];
  if (!ids.length) return { error: 'Choose at least one policy to delete.' };
  if (ids.length > BULK_DELETE_LIMIT)
    return { error: `That is ${ids.length} policies. Delete at most ${BULK_DELETE_LIMIT} at a time.` };
  return { ids };
}

/** What would go, before anything does. */
router.post('/policies/bulk-delete/preview', blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const { ids, error } = bulkIds(req.body);
    if (error) return res.status(400).json({ error });
    const tally = await bulkDeleteTally(ids);
    const missing = ids.filter((id) => !tally.policies.some((p) => p.id === id));
    res.json({ ...tally, missing });
  }));

router.post('/policies/bulk-delete', blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const { ids, error } = bulkIds(req.body);
    if (error) return res.status(400).json({ error });

    const tally = await bulkDeleteTally(ids);
    if (tally.count !== ids.length) {
      // Somebody else got there first, or the page was open a long time.
      const gone = ids.length - tally.count;
      return res.status(409).json({
        error: `${gone} of those policies no longer ${gone === 1 ? 'exists' : 'exist'}. `
             + 'Reload and choose again.',
        found: tally.count,
      });
    }
    if (str(req.body?.confirm) !== tally.confirm_phrase)
      return res.status(400).json({
        error: `Type ${tally.confirm_phrase} to confirm.`,
        confirm_phrase: tally.confirm_phrase,
      });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(
        'DELETE FROM policies WHERE id = ANY($1::int[])', [ids]);
      if (rowCount !== ids.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'The selection changed while it was being deleted. Nothing was removed.' });
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    /* One audit entry per policy, in the same shape a single deletion
       writes, so the log reads the same however the policy was removed —
       and marked as part of a batch, because thirty entries at the same
       second with no explanation is its own kind of alarming. */
    for (const p of tally.policies)
      await audit(req.user.uid, 'policy', p.id, 'delete',
        `${p.policy_number} · ${p.carrier_name} · ` +
        `${[p.last_name, p.first_name].filter(Boolean).join(', ')} · face ${p.face_amount} · ` +
        `${p.value_count} value snapshots · ${p.txn_count} transactions · ${p.invested} invested · ` +
        `bulk delete of ${tally.count}`);

    res.json({ ok: true, deleted: tally.count, values: tally.values,
      transactions: tally.transactions, documents: tally.documents,
      policy_numbers: tally.policies.map((p) => p.policy_number) });
  }));

/* ------------------------------------------------------------------ *
 * documents
 *
 * The paperwork the fund runs on: LLC agreements, subscription
 * documents, K-1s, carrier letters. Small in number, awkward in
 * visibility -- some belong to the firm, some to one owning entity, and
 * a K-1 belongs to exactly one person and nobody else.
 * ------------------------------------------------------------------ */

const DOC_CATEGORIES = [
  'LLC Agreement', 'Subscription Agreement', 'K-1', 'Tax', 'Statement',
  'Policy Document', 'Correspondence', 'Other',
  /* A provider's life-expectancy report. Filed against the case it
     belongs to and kept off the general cabinet listing below: it is a
     medical document, and the Documents tab is where the office
     browses. */
  'LE Report',
];

/**
 * What a document may be, on the way in.
 *
 * A whitelist rather than a blocklist, and deliberately without text/html
 * or svg: those execute in a browser, and a file somebody uploaded is a
 * file somebody chose. Everything is served as an attachment as well, so
 * neither measure is load-bearing on its own.
 */
const DOC_TYPES = new Map([
  ['pdf',  'application/pdf'],
  ['doc',  'application/msword'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xls',  'application/vnd.ms-excel'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt',  'application/vnd.ms-powerpoint'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['csv',  'text/csv'],
  ['txt',  'text/plain'],
  ['rtf',  'application/rtf'],
  ['png',  'image/png'],
  ['jpg',  'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif',  'image/gif'],
  ['tif',  'image/tiff'],
  ['tiff', 'image/tiff'],
  ['zip',  'application/zip'],
]);

const docExt = (name) => String(name || '').toLowerCase().split('.').pop();

/** Strip any path, and any control character, a client may have volunteered. */
const safeName = (name) => String(name || 'document')
  .replace(/[\\/]/g, '_')
  .replace(/[\x00-\x1f\x7f]/g, '')
  .trim().slice(0, 200) || 'document';

/**
 * WHERE fragment for the documents a caller may see.
 *
 * An investor sees only what is addressed to them AND marked shared -- a
 * draft K-1 sitting against their name is not theirs until somebody says
 * so. A manager sees the firm's documents plus anything belonging to their
 * own entities or to an investor they may reach. Other staff see the
 * cabinet.
 */
function documentScope(req) {
  if (isInvestor(req))
    return { sql: 'd.investor_id = $1 AND d.shared IS TRUE', params: [Number(req.user.iid) || -1] };
  const funds = fundScope(req);
  if (funds === null) return { sql: 'TRUE', params: [] };
  const granted = grantedInvestors(req);
  return {
    sql: `(d.fund_id IS NULL OR d.fund_id = ANY($1))
          AND (d.investor_id IS NULL
               OR d.investor_id = ANY(COALESCE($2::int[], '{}'))
               OR EXISTS (SELECT 1 FROM policy_investors pj JOIN policies pp ON pp.id = pj.policy_id
                           WHERE pj.investor_id = d.investor_id AND pp.fund_id = ANY($1)))`,
    params: [funds, granted],
  };
}

router.get('/documents', wrap(async (req, res) => {
  const scope = documentScope(req);
  const n = scope.params.length;
  const search = str(req.query.search);
  const category = str(req.query.category);
  const { rows } = await q(
    `SELECT * FROM document_list d
      WHERE ${scope.sql}
        ${''/* Papers uploaded for a reviewing doctor are filed against the
               review, not in the cabinet. They are somebody's medical
               records; they belong on the case they were sent with and
               nowhere else. Read off the table rather than the view so
               that a database which has not yet rebuilt `document_list`
               still filters them out. */}
        AND (SELECT dd.medical_review_id FROM documents dd WHERE dd.id = d.id) IS NULL
        ${''/* And a provider's LE report, which belongs on the case it
               was written about rather than in the cabinet: it is a
               medical document and this list is where the office
               browses. */}
        AND d.category <> 'LE Report'
        AND ($${n + 1} = '' OR d.title ILIKE '%'||$${n + 1}||'%'
             OR d.file_name ILIKE '%'||$${n + 1}||'%'
             OR d.notes ILIKE '%'||$${n + 1}||'%'
             OR d.investor_name ILIKE '%'||$${n + 1}||'%')
        AND ($${n + 2} = '' OR d.category = $${n + 2})
      ORDER BY d.doc_year DESC NULLS LAST, d.created_at DESC`,
    [...scope.params, search, category]);
  res.json(rows);
}));

router.get('/documents/categories', wrap(async (req, res) => res.json(DOC_CATEGORIES)));

/** The bytes. Always as an attachment, never rendered in place. */
router.get('/documents/:id/download', wrap(async (req, res) => {
  const scope = documentScope(req);
  const { rows } = await q(
    `SELECT d.file_name, d.mime_type, d.byte_size, doc.content
       FROM document_list d JOIN documents doc ON doc.id = d.id
      WHERE d.id = $${scope.params.length + 1} AND ${scope.sql}`,
    [...scope.params, req.params.id]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'Document not found' });

  await audit(req.user.uid, 'document', Number(req.params.id), 'read', doc.file_name);
  /* Content-Disposition: attachment, with nosniff beside it. Between them a
     stored file cannot be talked into executing in the browser as this
     origin, which is the whole risk in letting people upload and each other
     download. */
  res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
  res.setHeader('Content-Length', doc.byte_size);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Disposition',
    `attachment; filename="${safeName(doc.file_name).replace(/"/g, '')}"`);
  res.send(doc.content);
}));

router.put('/documents/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const scope = documentScope(req);
  const { rows: found } = await q(
    `SELECT d.id FROM document_list d
      WHERE d.id = $${scope.params.length + 1} AND ${scope.sql}`,
    [...scope.params, req.params.id]);
  if (!found[0]) return res.status(404).json({ error: 'Document not found' });

  const category = DOC_CATEGORIES.includes(str(req.body.category))
    ? str(req.body.category) : 'Other';
  const investorId = int(req.body.investor_id);
  if (investorId && (await investorsOutOfScope(req, [investorId])).length)
    return res.status(403).json({ error: 'That investor is not one of yours' });

  const { rows } = await q(
    `UPDATE documents SET title = $1, category = $2, doc_year = $3, notes = $4,
            fund_id = $5, investor_id = $6, shared = $7, updated_at = now()
      WHERE id = $8 RETURNING id`,
    [str(req.body.title) || 'Untitled', category, int(req.body.doc_year), str(req.body.notes),
     int(req.body.fund_id), investorId,
     req.body.shared === true || req.body.shared === 'true', req.params.id]);
  await audit(req.user.uid, 'document', rows[0].id, 'update', str(req.body.title));
  res.json({ ok: true });
}));

router.delete('/documents/:id', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    const scope = documentScope(req);
    const { rows } = await q(
      `SELECT d.id, d.title FROM document_list d
        WHERE d.id = $${scope.params.length + 1} AND ${scope.sql}`,
      [...scope.params, req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Document not found' });
    await q('DELETE FROM documents WHERE id = $1', [req.params.id]);
    await audit(req.user.uid, 'document', Number(req.params.id), 'delete', rows[0].title);
    res.json({ ok: true });
  }));

/**
 * Store an uploaded document. Called from server.js, which owns multer --
 * exported rather than routed here so the byte limits and the parser stay
 * together with the other upload routes.
 */
export async function storeDocument(req, res) {
  const file = (req.files?.file || [])[0] || (req.files?.files || [])[0];
  if (!file) return res.status(400).json({ error: 'Choose a file to upload' });

  const ext = docExt(file.originalname);
  if (!DOC_TYPES.has(ext))
    return res.status(400).json({
      error: `A .${ext} file cannot be stored here. Accepted: ${[...DOC_TYPES.keys()].join(', ')}.` });
  if (!file.buffer?.length) return res.status(400).json({ error: 'That file is empty' });

  const funds = fundScope(req);
  const fundId = int(req.body.fund_id);
  if (funds && fundId && !funds.includes(fundId))
    return res.status(403).json({ error: 'That owner entity is not one of yours' });
  const investorId = int(req.body.investor_id);
  if (investorId && (await investorsOutOfScope(req, [investorId])).length)
    return res.status(403).json({ error: 'That investor is not one of yours' });

  const category = DOC_CATEGORIES.includes(str(req.body.category))
    ? str(req.body.category) : 'Other';
  // The mime type comes from the extension just whitelisted, never from the
  // browser: a client is free to claim anything, and often does.
  const mime = DOC_TYPES.get(ext);
  const checksum = createHash('sha256').update(file.buffer).digest('hex');

  const { rows } = await q(
    `INSERT INTO documents (title, category, doc_year, notes, fund_id, investor_id,
                            policy_id, shared, file_name, mime_type, byte_size,
                            checksum, content, uploaded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [str(req.body.title) || safeName(file.originalname), category, int(req.body.doc_year),
     str(req.body.notes), fundId, investorId, int(req.body.policy_id),
     req.body.shared === 'true' || req.body.shared === true,
     safeName(file.originalname), mime, file.buffer.length, checksum, file.buffer, req.user.uid]);

  await audit(req.user.uid, 'document', rows[0].id, 'create',
    `${category} - ${safeName(file.originalname)} - ${file.buffer.length} bytes`);
  res.status(201).json({ id: rows[0].id, ok: true });
}

/* ------------------------------------------------------------------ *
 * scheduled next steps
 *
 * A dated intention against a policy: a premium expected in three years
 * at roughly this figure, or a piece of work — chase the change of
 * ownership, refresh the LE report — that has no figure at all. Both are
 * estimates until they happen. Marking one done records that it did; the
 * transaction ledger, not this list, remains the record of what was paid.
 * ------------------------------------------------------------------ */

const REMINDER_KINDS = ['Premium', 'Reminder'];

// Staff only. These are internal servicing notes — "chase the change of
// ownership form" is not something to put in front of an investor, and
// inPolicyScope alone would not keep them out: it constrains entities, and an
// investor has no entity scope to constrain.
router.get('/policies/:id/reminders', blockInvestors, staffOnly, inPolicyScope('id'),
  wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT r.*, u.full_name AS done_by_name
       FROM policy_reminders r LEFT JOIN users u ON u.id = r.done_by
      WHERE r.policy_id = $1
      ORDER BY (r.done_at IS NOT NULL), r.due_date, r.id`, [req.params.id]);
    res.json(rows);
  }));

router.post('/policies/:id/reminders', blockInvestors, canEdit, inPolicyScope('id'),
  wrap(async (req, res) => {
    const due = date(req.body.due_date);
    const kind = REMINDER_KINDS.includes(str(req.body.kind)) ? str(req.body.kind) : 'Reminder';
    const amount = kind === 'Premium' ? num(req.body.amount) : null;
    const note = str(req.body.note);
    if (!due) return res.status(400).json({ error: 'A date is required' });
    if (amount !== null && amount < 0)
      return res.status(400).json({ error: 'An estimated amount cannot be negative' });
    // A reminder with no words is a dot on a calendar nobody can act on.
    if (kind === 'Reminder' && !note)
      return res.status(400).json({ error: 'Say what the reminder is for' });
    const { rows } = await q(
      `INSERT INTO policy_reminders (policy_id, due_date, kind, amount, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [req.params.id, due, kind, amount, note, req.user.uid]);
    await audit(req.user.uid, 'policy_reminder', rows[0].id, 'create',
      `policy ${req.params.id} · ${kind} ${due}`);
    res.status(201).json(rows[0]);
  }));

/** Edit one, or tick it off. `done` is sent as a boolean either way. */
router.put('/policy-reminders/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const { rows: found } = await q('SELECT * FROM policy_reminders WHERE id = $1', [req.params.id]);
  if (!found[0] || !(await assertPolicyInScope(req, found[0].policy_id)))
    return res.status(404).json({ error: 'Not found' });
  const r = found[0];

  const due = req.body.due_date === undefined ? r.due_date : date(req.body.due_date);
  if (!due) return res.status(400).json({ error: 'A date is required' });
  const kind = req.body.kind === undefined ? r.kind
    : (REMINDER_KINDS.includes(str(req.body.kind)) ? str(req.body.kind) : r.kind);
  const amount = kind !== 'Premium' ? null
    : (req.body.amount === undefined ? r.amount : num(req.body.amount));
  const note = req.body.note === undefined ? r.note : str(req.body.note);
  if (kind === 'Reminder' && !note)
    return res.status(400).json({ error: 'Say what the reminder is for' });

  // Ticking it off stamps who and when; un-ticking clears both, so a mistake
  // leaves no misleading trail of somebody having done something they did not.
  const doneAt = req.body.done === undefined ? r.done_at : (req.body.done ? new Date() : null);
  const doneBy = req.body.done === undefined ? r.done_by : (req.body.done ? req.user.uid : null);

  /* ---- the ledger, which is the half that used to be forgotten ----
     A premium marked done on the calendar and the payment entered in the
     ledger were two acts, and the second is the one the return is solved
     from: doing the first and forgetting the second leaves a policy
     whose IRR is computed off money it does not know was spent. So Done
     posts it, once, and Reopen takes back the row it posted.

     The AMOUNT COMES FROM THE CALLER, not from the reminder. The figure
     on the calendar is an estimate -- the screen says "about" -- and
     what left the bank is what belongs in a ledger the return is
     computed from. */
  let txnId = r.paid_txn_id;
  let posted = null;
  let reopened = null;
  const marking = req.body.done === true && !r.done_at;
  const unmarking = req.body.done === false && !!r.done_at;

  if (marking && kind === 'Premium' && req.body.post_payment && !txnId) {
    const paidOn = date(req.body.paid_on) || due;
    const paidAmount = num(req.body.paid_amount) || amount;
    if (!paidAmount || paidAmount <= 0)
      return res.status(400).json({
        error: 'A payment needs an amount. Give one, or mark it done without posting.' });
    const { rows: t } = await q(
      `INSERT INTO transactions (policy_id, txn_date, txn_type, amount, remarks)
       VALUES ($1,$2,'Premium Payment',$3,$4) RETURNING *`,
      [r.policy_id, paidOn, paidAmount,
        str(req.body.remarks) || `Premium due ${String(due).slice(0, 10)}`]);
    txnId = t[0].id;
    posted = t[0];
    await audit(req.user.uid, 'transaction', t[0].id, 'create',
      `policy ${r.policy_id} · premium payment posted from the servicing calendar`);
  }

  if (unmarking && txnId) {
    /* Only the row we wrote, and only if it is still the row we wrote.
       Somebody who has since corrected the figure has taken ownership of
       it, and silently deleting their correction because a calendar
       entry was reopened is not ours to do. */
    const { rows: t } = await q('SELECT * FROM transactions WHERE id = $1', [txnId]);
    const untouched = t[0] && t[0].txn_type === 'Premium Payment';
    if (untouched) {
      await q('DELETE FROM transactions WHERE id = $1', [txnId]);
      await audit(req.user.uid, 'transaction', txnId, 'delete',
        `policy ${r.policy_id} · premium payment withdrawn when the calendar entry was reopened`);
      reopened = { removed_txn: txnId, amount: t[0].amount, txn_date: t[0].txn_date };
    } else if (t[0]) {
      reopened = { kept_txn: txnId };
    }
    txnId = null;
  }

  const { rows } = await q(
    `UPDATE policy_reminders SET due_date=$1, kind=$2, amount=$3, note=$4, done_at=$5, done_by=$6,
            paid_txn_id=$8
      WHERE id=$7 RETURNING *`,
    [due, kind, amount, note, doneAt, doneBy, req.params.id, txnId]);
  await audit(req.user.uid, 'policy_reminder', Number(req.params.id), 'update',
    req.body.done === undefined ? `${kind} ${due}`
      : (req.body.done ? `marked done${posted ? ' · payment posted' : ''}`
        : `reopened${reopened?.removed_txn ? ' · payment withdrawn' : ''}`));
  res.json({ ...rows[0], posted_payment: posted, reopened });
}));

router.delete('/policy-reminders/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const { rows } = await q('SELECT policy_id FROM policy_reminders WHERE id = $1', [req.params.id]);
  if (!rows[0] || !(await assertPolicyInScope(req, rows[0].policy_id)))
    return res.status(404).json({ error: 'Not found' });
  await q('DELETE FROM policy_reminders WHERE id = $1', [req.params.id]);
  await audit(req.user.uid, 'policy_reminder', Number(req.params.id), 'delete',
    `policy ${rows[0].policy_id}`);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ *
 * value snapshots
 * ------------------------------------------------------------------ */

/**
 * The premium a statement says is next, kept in step with the snapshot.
 *
 * The dialog that records a snapshot also offers "the next premium, as
 * the statement gives it", and what that does is put a row on the
 * servicing calendar. That used to be a separate POST from the browser,
 * which could only ever CREATE one — so saving the same statement twice
 * put the same premium on the calendar twice, and the edit dialog came
 * up blank because nothing pointed back at what had been entered.
 *
 * So the route that owns the snapshot owns the reminder too, and the
 * operation is a SYNC rather than an insert: at most one statement-born
 * premium per snapshot, created, moved or removed to match what was
 * typed. Saving the same thing twice is a no-op, which is the property
 * that was missing.
 *
 * Two things it will not do, both about not destroying somebody's work:
 *
 *   - A premium already marked DONE is history. Somebody paid it. It is
 *     left exactly as it is, and a changed figure starts a new row
 *     rather than rewriting the record of what was paid.
 *   - Fields left blank on a snapshot that never had a premium do
 *     nothing at all. Only clearing a premium that IS linked removes it.
 */
async function syncStatementPremium(req, policyId, valueId, body, asOf) {
  const hasDue = 'next_premium_due' in body;
  const hasAmount = 'next_premium_amount' in body;
  if (!hasDue && !hasAmount) return null;      // the caller said nothing about it

  const due = date(body.next_premium_due);
  const amount = num(body.next_premium_amount);
  const wanted = due && amount > 0;

  const { rows: linked } = await q(
    `SELECT * FROM policy_reminders WHERE from_value_id = $1
      ORDER BY done_at NULLS FIRST, id DESC`, [valueId]);
  const open = linked.find((r) => !r.done_at) || null;

  if (!wanted) {
    /* Cleared. Only the outstanding one goes; a premium that was paid
       stays on the record whatever the snapshot now says. */
    if (open) {
      await q('DELETE FROM policy_reminders WHERE id = $1', [open.id]);
      await audit(req.user.uid, 'policy_reminder', open.id, 'delete',
        `policy ${policyId} · cleared on the statement it came from`);
    }
    return null;
  }

  const note = `Per the carrier statement of ${String(asOf || '').slice(0, 10)}`;
  if (open) {
    const { rows } = await q(
      `UPDATE policy_reminders SET due_date = $1, amount = $2, note = $3
        WHERE id = $4 RETURNING *`, [due, amount, note, open.id]);
    await audit(req.user.uid, 'policy_reminder', open.id, 'update',
      `policy ${policyId} · restated from the statement of ${String(asOf || '').slice(0, 10)}`);
    return rows[0];
  }

  const { rows } = await q(
    `INSERT INTO policy_reminders (policy_id, due_date, kind, amount, note,
                                   created_by, from_value_id)
     VALUES ($1,$2,'Premium',$3,$4,$5,$6) RETURNING *`,
    [policyId, due, amount, note, req.user.uid, valueId]);
  await audit(req.user.uid, 'policy_reminder', rows[0].id, 'create',
    `policy ${policyId} · from the statement of ${String(asOf || '').slice(0, 10)}`);
  return rows[0];
}

router.post('/policies/:id/values', blockInvestors, canEdit, inPolicyScope('id'), wrap(async (req, res) => {
  const { cols, vals } = buildSet(VALUE_FIELDS, req.body);
  if (!cols.includes('as_of_date'))
    return res.status(400).json({ error: 'An "as of" date is required' });
  const allCols = ['policy_id', ...cols];
  const allVals = [req.params.id, ...vals];
  const ph = allCols.map((_, i) => `$${i + 1}`).join(',');
  const updates = cols.map((c) => `${c} = EXCLUDED.${c}`).join(',');
  const { rows } = await q(
    `INSERT INTO policy_values (${allCols.join(',')}) VALUES (${ph})
     ON CONFLICT (policy_id, as_of_date) DO UPDATE SET ${updates} RETURNING *`,
    allVals
  );
  await audit(req.user.uid, 'policy_value', rows[0].id, 'create', `policy ${req.params.id}`);
  /* The premium the statement names, kept in step with the snapshot
     rather than posted separately by the browser. See the note on
     `syncStatementPremium` for why that mattered. */
  const premium = await syncStatementPremium(
    req, Number(req.params.id), rows[0].id, req.body, rows[0].as_of_date);
  res.status(201).json({ ...rows[0], statement_premium: premium });
}));

/**
 * Correct one.
 *
 * A carrier statement gets typed in wrong, or the same statement arrives
 * again with a figure restated. Deleting the row and entering it afresh
 * loses the fact that it was ever there — and on a date that already has a
 * snapshot, re-entering it is a conflict rather than a correction.
 *
 * The date may move: a statement filed under the wrong month is one of the
 * commoner mistakes, and the row that fixes it is the same row.
 */
router.put('/values/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const { rows: cur } = await q('SELECT * FROM policy_values WHERE id = $1', [req.params.id]);
  if (!cur[0] || !(await assertPolicyInScope(req, cur[0].policy_id)))
    return res.status(404).json({ error: 'Snapshot not found' });

  const { sets, vals, next } = buildSet(VALUE_FIELDS, req.body);
  /* The two premium fields are not columns on this table, so a request
     that only changes them produces no SETs. Refusing it would mean the
     one edit somebody most often makes -- the statement's next premium,
     typed wrong -- could not be made on its own. */
  if (!sets.length) {
    const only = await syncStatementPremium(
      req, cur[0].policy_id, cur[0].id, req.body, cur[0].as_of_date);
    if ('next_premium_due' in req.body || 'next_premium_amount' in req.body)
      return res.json({ ...cur[0], statement_premium: only });
    return res.status(400).json({ error: 'No fields supplied' });
  }

  try {
    const { rows } = await q(
      `UPDATE policy_values SET ${sets.join(',')} WHERE id = $${next} RETURNING *`,
      [...vals, req.params.id]);
    const moved = String(rows[0].as_of_date) !== String(cur[0].as_of_date);
    await audit(req.user.uid, 'policy_value', rows[0].id, 'update',
      `policy ${cur[0].policy_id} · ${moved
        ? `moved ${String(cur[0].as_of_date).slice(0, 10)} → ${String(rows[0].as_of_date).slice(0, 10)}`
        : String(rows[0].as_of_date).slice(0, 10)}`);
    const premium = await syncStatementPremium(
      req, cur[0].policy_id, rows[0].id, req.body, rows[0].as_of_date);
    res.json({ ...rows[0], statement_premium: premium });
  } catch (e) {
    /* One snapshot per policy per date, which is what makes re-importing a
       statement an update rather than a duplicate. Moving a row onto a date
       that already has one has to be refused, not silently merged. */
    if (e.code === '23505')
      return res.status(409).json({
        error: 'This policy already has a snapshot on that date.' });
    throw e;
  }
}));

router.delete('/values/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const { rows } = await q('SELECT policy_id FROM policy_values WHERE id = $1', [req.params.id]);
  if (!rows[0] || !(await assertPolicyInScope(req, rows[0].policy_id)))
    return res.status(404).json({ error: 'Not found' });
  await q('DELETE FROM policy_values WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ *
 * transactions
 * ------------------------------------------------------------------ */

router.post('/policies/:id/transactions', blockInvestors, canEdit, inPolicyScope('id'), wrap(async (req, res) => {
  const { cols, vals } = buildSet(TXN_FIELDS, req.body);
  if (!cols.includes('txn_date') || !cols.includes('txn_type'))
    return res.status(400).json({ error: 'Date and type are required' });
  const allCols = ['policy_id', ...cols];
  const allVals = [req.params.id, ...vals];
  const ph = allCols.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await q(
    `INSERT INTO transactions (${allCols.join(',')}) VALUES (${ph}) RETURNING *`, allVals
  );
  await audit(req.user.uid, 'transaction', rows[0].id, 'create', `policy ${req.params.id}`);
  res.status(201).json(rows[0]);
}));

/**
 * Correct a ledger entry.
 *
 * The ledger is the basis of every return figure in the application --
 * change an acquisition cost and you have changed the rate on that
 * policy, the entity subtotal it sits in, the book, and the number on
 * somebody's statement. Before this, a wrong figure could only be deleted
 * and retyped, which did the same damage and left a thinner trail.
 *
 * So the change is allowed and the record of it is thorough: what was
 * touched, what it was, and what it became, field by field. An amount
 * quietly moved by a decimal place is exactly the thing somebody has to
 * be able to find afterwards.
 *
 * Same authority as adding and deleting one. Restricting a correction
 * more tightly than the delete-and-retype that achieves the same end
 * would be a rule that only slows down honest work.
 */
router.put('/transactions/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const { rows: cur } = await q(
    'SELECT * FROM transactions WHERE id = $1', [req.params.id]);
  if (!cur[0] || !(await assertPolicyInScope(req, cur[0].policy_id)))
    return res.status(404).json({ error: 'Not found' });

  const { cols, vals } = buildSet(TXN_FIELDS, req.body);
  if (!cols.length)
    return res.status(400).json({ error: 'There is nothing in that to change.' });
  /* Present but empty is not a correction, it is a deletion of the two
     things every entry has to have. Say so rather than writing a row the
     rate engine will silently skip. */
  for (const [name, label] of [['txn_date', 'A date'], ['txn_type', 'A type']]) {
    const at = cols.indexOf(name);
    if (at >= 0 && (vals[at] === null || vals[at] === ''))
      return res.status(400).json({ error: `${label} is required on a transaction.` });
  }

  const set = cols.map((c, i) => `${c} = $${i + 1}`).join(', ');
  const { rows } = await q(
    `UPDATE transactions SET ${set} WHERE id = $${cols.length + 1} RETURNING *`,
    [...vals, req.params.id]
  );

  /* Field by field, old to new. A summary that said only "transaction
     updated" would make the audit log a list of times somebody was in
     here rather than a record of what they did. */
  const same = (a, b) => String(a ?? '') === String(b ?? '')
    || (Number.isFinite(Number(a)) && Number(a) === Number(b));
  const changed = cols
    .map((c, i) => [c, cur[0][c], vals[i]])
    .filter(([c, was, now]) => !same(
      c === 'txn_date' ? String(was ?? '').slice(0, 10) : was, now))
    .map(([c, was, now]) => `${c} ${
      was === null || was === '' ? '(blank)' : String(was).slice(0, 10 + (c === 'txn_date' ? 0 : 30))
    } -> ${now === null || now === '' ? '(blank)' : now}`);
  await audit(req.user.uid, 'transaction', rows[0].id, 'update',
    changed.length
      ? `policy ${cur[0].policy_id} · ${changed.join(' · ')}`
      : `policy ${cur[0].policy_id} · nothing changed`);
  res.json(rows[0]);
}));

router.delete('/transactions/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  const { rows } = await q('SELECT policy_id FROM transactions WHERE id = $1', [req.params.id]);
  if (!rows[0] || !(await assertPolicyInScope(req, rows[0].policy_id)))
    return res.status(404).json({ error: 'Not found' });
  await q('DELETE FROM transactions WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ *
 * portfolio analytics
 * ------------------------------------------------------------------ */

router.get('/analytics/summary', wrap(async (req, res) => {
  const scope = scopeId(req);
  const funds = fundScope(req);
  /* Narrow the whole dashboard to one owner entity. Blank means the book
     as a whole, which is what a person means by "all". The filter sits
     inside the scope predicate rather than replacing it, so choosing an
     entity can only ever show less than the reader is already allowed. */
  const fund = fundParam(req.query.fund);
  // For an investor every money figure is multiplied by their percentage, so
  // the dashboard reads as *their* portfolio rather than the whole book.
  const w = `(${shareOf('pl.id', 1)} / 100.0)`;
  const vis = visibleTo('pl.id', 'pl.fund_id', 1, 2);

  const [totals, byCarrier, invested, ages] = await Promise.all([
    q(`SELECT
         COUNT(*)::int                                            AS policy_count,
         COUNT(*) FILTER (WHERE pl.status = 'Inforce')::int        AS inforce_count,
         COALESCE(SUM(pl.face_amount * ${w}),0)                    AS total_face,
         COALESCE(SUM(${afterCarry('COALESCE(pl.death_benefit, pl.face_amount)',
           'pl.total_invested', 1)} * ${w}),0)                      AS total_death_benefit,
         COALESCE(SUM(pl.cash_surrender_value * ${w}),0)           AS total_csv,
         COALESCE(SUM(pl.account_value * ${w}),0)                  AS total_av,
         COALESCE(SUM(pl.total_invested * ${w}),0)                 AS total_invested,
         COALESCE(SUM(pl.total_acquisition * ${w}),0)              AS total_acquisition,
         COALESCE(SUM(pl.total_premiums * ${w}),0)                 AS total_premiums,
         COALESCE(SUM(pl.cost_of_insurance * ${w}),0)              AS monthly_coi
       FROM policy_latest pl
      WHERE pl.status NOT IN ('Lapsed','Sold','Matured') AND ${vis} AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))`, [scope, funds, fund]),
    q(`SELECT pl.carrier_name, COUNT(*)::int AS n,
              COALESCE(SUM(pl.face_amount * ${w}),0) AS face
         FROM policy_latest pl
        WHERE pl.status NOT IN ('Lapsed','Sold','Matured') AND ${vis}
          AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))
        GROUP BY pl.carrier_name ORDER BY face DESC`, [scope, funds, fund]),
    q(`SELECT to_char(date_trunc('month', t.txn_date),'YYYY-MM') AS month,
              SUM(t.amount * (COALESCE((SELECT pix.pct FROM policy_investors pix
                    WHERE pix.policy_id = t.policy_id AND pix.investor_id = $1), 100) / 100.0)) AS amount
         FROM transactions t
        WHERE t.txn_type IN ('Acquisition Cost','Premium Payment','Fee','Servicing','Commission')
          AND ${visibleTo('t.policy_id', '(SELECT fund_id FROM policies WHERE id = t.policy_id)', 1, 2)}
          AND ($3 = '' OR (SELECT f.code FROM funds f
                 WHERE f.id = (SELECT fund_id FROM policies WHERE id = t.policy_id))
                       = ANY(string_to_array($3, ',')))
        GROUP BY 1 ORDER BY 1`, [scope, funds, fund]),
    /* Average age of the lives the book is exposed to.
       Counted over distinct people, not over policies, and every life on
       a contract rather than only the primary — two policies on the same
       person is one life, and a survivorship contract is two. The same
       rule the per-entity figure uses, so the dashboard and the entity
       table can never disagree about the same book. */
    q(`SELECT
         COUNT(*)::int                                                    AS lives,
         COUNT(i.dob)::int                                                AS with_dob,
         COALESCE(AVG(EXTRACT(YEAR FROM age(CURRENT_DATE, i.dob))), 0)    AS avg_age
       FROM insureds i
      WHERE i.date_of_death IS NULL
        AND i.id IN (
          SELECT pl.insured_id
            FROM policy_latest pl
           WHERE pl.insured_id IS NOT NULL
             AND pl.status NOT IN ('Lapsed','Sold','Matured')
             AND ${vis} AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))
          UNION
          SELECT pi.insured_id
            FROM policy_insureds pi
            JOIN policy_latest pl2 ON pl2.id = pi.policy_id
           WHERE pl2.status NOT IN ('Lapsed','Sold','Matured')
             AND ${visibleTo('pl2.id', 'pl2.fund_id', 1, 2)}
             AND ($3 = '' OR pl2.fund_code = ANY(string_to_array($3, ','))))`, [scope, funds, fund]),
  ]);

  // Running total of capital deployed. Months with no activity are filled in
  // so the time axis stays linear (gaps would distort the trend).
  const byMonth = new Map(invested.rows.map((r) => [r.month, Number(r.amount) || 0]));
  const cumulative = [];
  if (invested.rows.length) {
    const [firstY, firstM] = invested.rows[0].month.split('-').map(Number);
    const last = invested.rows[invested.rows.length - 1].month;
    const cursor = new Date(Date.UTC(firstY, firstM - 1, 1));
    let running = 0;
    for (let guard = 0; guard < 1200; guard++) {
      const key = `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, '0')}`;
      const amount = byMonth.get(key) || 0;
      running += amount;
      cumulative.push({ month: key, monthly: amount, cumulative: running });
      if (key === last) break;
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    }
  }

  // Book-level return. Every policy's dated flows in one series, with each
  // live policy carrying a death benefit dated today — "what the book has
  // returned if every remaining insured died this morning". Realized
  // policies contribute the cheque that actually arrived, on the day it
  // arrived, so this converges on the true number as the book runs off.
  const { byPolicy: bookFlows } = await portfolioFlows(req, { fund });
  /* Pooled per policy, not poured into one series: simple interest measures
     each dollar against one end date, and a book has one per policy. See
     `poolFlows` in public/irr.js. */
  const returnOnBook = poolFlows([...bookFlows.values()]);

  /* Carry is totalled over the LIVE book only. What a matured policy has
     produced belongs to the Maturities register, which splits it into earned
     and still-to-come; adding it in here as well would report the same money
     twice under a heading that says "if every policy matured today". */
  const { policies: flowPolicies, byPolicy } = scope !== null
    ? { policies: [], byPolicy: new Map() }
    : await portfolioFlows(req, { basis: 'active', fund });

  /* What the managing partner's share would come to if every policy still
     running matured today — ours to see, never sent to an investor. It is a
     projection and is labelled as one; carry actually earned is on the
     Maturities register, where the claims that produced it are. */
  const carry = scope !== null ? null : (() => {
    let total = 0, charged = 0, none = 0;
    for (const p of flowPolicies) {
      const rate = Number(p.carry_pct) || 0;
      if (!rate) { none++; continue; }
      const a = analyzeFlows(byPolicy.get(p.id) || []);
      const amount = carryOn(a.returned, a.invested, rate);
      if (amount > 0) charged++;
      total += amount;
    }
    return { total, policies: charged, policies_without_carry: none, projected: true };
  })();

  res.json({
    fund,
    totals: totals.rows[0],
    // Spread, not `carry: null`: the key name alone would announce it.
    ...(carry ? { carry } : {}),
    byCarrier: byCarrier.rows,
    capitalDeployed: cumulative,
    avgInsuredAge: Number(ages.rows[0].avg_age) || 0,
    avgInsuredAgeByBenefit: Number((await q(weightedAgeSql(
      `${vis} AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))`, w),
      [scope, funds, fund])).rows[0]?.avg_age_db) || 0,
    lives: Number(ages.rows[0].lives) || 0,
    livesWithDob: Number(ages.rows[0].with_dob) || 0,
    rate: returnOnBook,
    scopedToInvestor: scope !== null,
  });
}));


/* ------------------------------------------------------------------ *
 * Opportunities
 *
 * A policy being offered rather than owned. Managers and above create
 * them, choose which investors see each one, and confirm the requests
 * that come back. An investor sees only what has been shared with them,
 * how much is left, and what the return looks like if the insured lives
 * two years past life expectancy.
 * ------------------------------------------------------------------ */

const oppEdit = requireRole('admin', 'editor', 'manager');

/** The entity filter for opportunities, mirroring the policy rules. */
const oppFundScope = (req) => (isManager(req) ? (req.user.fundIds?.length ? req.user.fundIds : [-1]) : null);

/**
 * Can this caller see this opportunity at all?
 * Investors: only if it has been shared with them and is still open.
 * Managers: only inside their entities. Everyone else: yes.
 */
/**
 * A passed deal is one we decided against. It is kept — the reasoning, the
 * medical file and the price we would not pay are worth having the next time
 * the same policy comes round — but it disappears from everybody's list
 * except an administrator's. Only an admin can bring it back.
 */
const isAdmin = (req) => req.user?.role === 'admin';
/* And a portfolio manager, for the deals in their own entities (or lent to
   them): they passed on most of them themselves, and need to find one
   again when the same policy comes back round. The entity scope still
   applies, so this never shows a manager somebody else's deal. */
const canSeePassed = (req) => isAdmin(req) || req.user?.role === 'manager';

async function oppVisible(req, id) {
  const { rows } = await q(
    `SELECT o.id, o.fund_id, o.status,
            EXISTS (SELECT 1 FROM opportunity_shares s
                     WHERE s.opportunity_id = o.id AND s.investor_id = $2) AS shared
       FROM opportunities o WHERE o.id = $1`,
    [id, scopeId(req) ?? -1]
  );
  const o = rows[0];
  if (!o) return null;
  if (o.status === 'Passed' && !canSeePassed(req)) return null;
  if (isInvestor(req)) return o.shared && o.status === 'Open' ? o : null;
  const funds = oppFundScope(req);
  if (funds && !funds.includes(o.fund_id)) {
    /* Not in his entities, but lent to him by name. He works it like one
       of his own; `o.by_grant` is how the few routes that act on the
       ENTITY (funding, reopening, deleting) tell the difference. */
    if (!(await hasOppGrant(req, o.id))) return null;
    o.by_grant = true;
  }
  return o;
}

/** Has an administrator lent this one deal to this manager? */
async function hasOppGrant(req, oppId) {
  if (!req.user?.uid) return false;
  const { rows } = await q(
    'SELECT 1 FROM opportunity_access WHERE opportunity_id = $1 AND user_id = $2',
    [oppId, req.user.uid]);
  return !!rows[0];
}

/* Open → live. Passed → we said no; admin-only. Closed/Withdrawn → off the
   table without a decision recorded. Funded → it became a policy. */
const OPP_STATUSES = ['Open', 'Passed', 'Closed', 'Withdrawn', 'Funded'];

/**
 * The smallest slice an investor may ask for.
 *
 * A life settlement is not a liquid instrument — every position carries years
 * of premium calls, servicing and paperwork, and a cap table of twenty
 * two-per-cent holders costs more to administer than the small tickets are
 * worth. Ten per cent is the floor.
 *
 * The one exception is the last slice. If fewer than ten points are left, an
 * investor may take exactly what remains: a floor that could leave a deal
 * permanently six per cent short would be a worse rule than no floor at all.
 * So the effective minimum is `min(10, what is left)`.
 *
 * It binds what an INVESTOR may request. A manager confirming a request is
 * making a commercial decision and is not held to it.
 */
export const MIN_COMMITMENT_PCT = 10;

/** The smallest request that can be accepted right now, given what is left. */
export const minimumTake = (remainingPct) =>
  Math.min(MIN_COMMITMENT_PCT, Math.max(0, Number(remainingPct) || 0));

/** "10%" rather than "10.0000%", but "6.25%" when the figure needs it. */
const pctText = (n) => {
  const v = Number(n) || 0;
  return `${v % 1 ? String(Number(v.toFixed(2))) : String(Math.round(v))}%`;
};

const OPP_FIELDS = {
  policy_number: str, carrier_name: str, product_type: str, face_amount: num,
  /* The carrier's issue date. Same column name as on a policy, because it
     is the same fact and the deal hands it over when it is funded. */
  issue_date: date,
  insured_last_name: str, insured_first_name: str, insured_dob: date,
  insured_gender: str, insured_state: str,
  le_months: int, le_provider: str, le_date: date,
  /* Our own doctor's reading, held beside the provider's rather than on
     top of it. Written by a returned medical review; editable here so a
     wrong one can be corrected or cleared. */
  internal_le_months: int, internal_le_provider: str, internal_le_date: date,
  insured2_internal_le_months: int, insured2_internal_le_provider: str,
  insured2_internal_le_date: date,
  asking_price: num, annual_premium: num, expected_close: date, offer_closes_on: date,
  fund_id: int, status: str, notes: str,
  // The one-pager's narrative. Free text, one bullet per line.
  le_provider_2: str, le_months_2: int, impairments: str, mitigating: str,
  underwriter_note: str, thesis: str, records_through: date,
  // The carrier's current statement of what the policy holds.
  account_value: num, cash_surrender_value: num, values_as_of: date,
  /* Whether the benefit steps year by year. The figures themselves are
     on the premium schedule; this says whether to read them. */
  changing_death_benefit: bool,
  /* The second life on a survivorship contract, with its own estimate.
     `insured2_` rather than `_2` on purpose: `le_months_2` beside it is a
     second opinion on the FIRST insured, and two fields a keystroke apart
     meaning different things is how a deal gets priced off the wrong
     person's estimate. */
  insured2_last_name: str, insured2_first_name: str, insured2_dob: date,
  insured2_gender: str, insured2_state: str,
  insured2_le_months: int, insured2_le_provider: str, insured2_le_date: date,
  /* The shared folder the case file lives in. Validated by `url`, which
     is the same guard the policy link uses -- only http and https
     survive, so a stored `javascript:` address cannot be clicked into
     somebody's session. */
  documents_url: url,
  /* The folder the investors are given, which is not the case folder.
     Same guard: http and https only. */
  investor_url: url,
  /* The desk's private running commentary on the deal. It is on the
     whitelist so an administrator can write it; `onlyAdmin` below takes
     it out of the body of anybody else before this list is ever read,
     and `hideDealNotes` takes it out of every reply that is not going
     to an administrator. */
  deal_notes: str,
  /* Who introduced the deal. Same gate as `deal_notes` -- `onlyAdmin`
     keeps it out of anybody else's body, `hideDealNotes` keeps it out
     of anybody else's reply. */
  source_name: str, source_contact: str, source_on: date,
};

/* ---------------------------------------------------------------------
   The admin-only field on the deal, in both directions.

   One column, two guards, because a field like this fails in two
   different ways. A manager who can WRITE it has not read anything, but
   he has put words in a place the author believed only administrators
   could reach -- so the write is dropped. A manager who can READ it has
   the whole of it, and that is the real harm, so every path that
   returns an opportunity row goes through hideDealNotes rather than
   only the ones that looked likely: loadOpportunity, yes, but also the
   bare RETURNING * on create and on update, which is where a field
   added later is most often forgotten.
   --------------------------------------------------------------------- */
/* The fields on a deal that are the administrators' alone: the desk's
   private commentary, and where the deal came from. One list, used in
   both directions, so adding a third of them is one line rather than
   three edits somebody can do two of. */
const ADMIN_ONLY_OPP = ['deal_notes', 'deal_note_log',
  'source_name', 'source_contact', 'source_on'];

const onlyAdmin = (req) => {
  if (isAdmin(req) || !req.body) return req.body;
  if (!ADMIN_ONLY_OPP.some((k) => k in req.body)) return req.body;
  const b = { ...req.body };
  for (const k of ADMIN_ONLY_OPP) delete b[k];
  return b;
};
const hideDealNotes = (req, row) => {
  if (!row || isAdmin(req)) return row;
  const r = { ...row };
  for (const k of ADMIN_ONLY_OPP) delete r[k];
  return r;
};

/* ---------------------------------------------------------------------
   Scenarios: the deal priced off numbers it does not carry.

   A scenario holds only what it changes. `applyScenario` is the one
   place that knows how to lay one over a deal, so the figures on the
   desk's comparison, the figures an investor is shown and the figures
   on the one-pager cannot drift apart -- they are the same function.
   An empty field on a scenario means "as the deal has it", which is
   why this tests for null rather than for falsy: a price of zero is a
   price somebody meant to type.
   --------------------------------------------------------------------- */
const applyScenario = (o, s) => (!s ? o : {
  ...o,
  le_months: s.le_months == null ? o.le_months : s.le_months,
  insured2_le_months: s.insured2_le_months == null
    ? o.insured2_le_months : s.insured2_le_months,
  asking_price: s.asking_price == null ? o.asking_price : s.asking_price,
});

async function scenariosFor(id) {
  const { rows } = await q(
    `SELECT s.id, s.name, s.le_months, s.insured2_le_months, s.asking_price, s.note,
            s.shown_to_investors, s.created_at, u.full_name AS created_by_name
       FROM opportunity_scenarios s
       LEFT JOIN users u ON u.id = s.created_by
      WHERE s.opportunity_id = $1 ORDER BY s.id`, [id]);
  return rows.map((r) => ({
    ...r,
    le_months: r.le_months == null ? null : Number(r.le_months),
    insured2_le_months: r.insured2_le_months == null ? null : Number(r.insured2_le_months),
    asking_price: r.asking_price == null ? null : Number(r.asking_price),
  }));
}

/** The running log beside the standing note. Newest first. */
async function dealNoteLog(id) {
  const { rows } = await q(
    `SELECT n.id, n.body, n.created_at, u.full_name AS created_by_name
       FROM opportunity_notes n
       LEFT JOIN users u ON u.id = n.created_by
      WHERE n.opportunity_id = $1
      ORDER BY n.created_at DESC, n.id DESC`, [id]);
  return rows;
}

/** Everything an opportunity carries, with its analysis. */
async function loadOpportunity(req, id) {
  const { rows } = await q(
    `SELECT o.*, f.code AS fund_code,
            t.taken_pct, t.confirmed_pct, t.requested_pct, t.investor_count
       FROM opportunities o
       LEFT JOIN funds f ON f.id = o.fund_id
       LEFT JOIN opportunity_taken t ON t.opportunity_id = o.id
      WHERE o.id = $1`, [id]);
  const o = rows[0];
  if (!o) return null;

  const [prem, shares, commits, passes] = await Promise.all([
    q('SELECT * FROM opportunity_premiums WHERE opportunity_id = $1 ORDER BY due_date', [id]),
    /* Who this was shown to, and when. Sharing is the moment an
       opportunity leaves the office, so it is recorded rather than
       inferred from who happens to have access today. */
    q(`SELECT s.investor_id, i.name, s.shared_at, u.full_name AS shared_by_name
         FROM opportunity_shares s
         JOIN investors i ON i.id = s.investor_id
         LEFT JOIN users u ON u.id = s.shared_by
        WHERE s.opportunity_id = $1 ORDER BY s.shared_at, i.name`, [id]),
    q(`SELECT c.*, i.name AS investor_name, eu.full_name AS entered_by_name
         FROM opportunity_commitments c
         JOIN investors i ON i.id = c.investor_id
         LEFT JOIN users eu ON eu.id = c.entered_by
        WHERE c.opportunity_id = $1 ORDER BY c.requested_at`, [id]),
    q(`SELECT x.investor_id, x.reason, x.passed_at, i.name AS investor_name
         FROM opportunity_passes x JOIN investors i ON i.id = x.investor_id
        WHERE x.opportunity_id = $1 ORDER BY x.passed_at`, [id]),
  ]);

  o.premiums = prem.rows;
  /* Staff only: an investor is shown the deal, not the desk's pricing of
     it. `loadOpportunity` is what an investor reads too. */
  o.valuations = scopeId(req) === null ? await valuationsFor('opportunity', id) : undefined;
  o.le_reports = scopeId(req) === null && req.user?.canLe
    ? await leReportsFor('opportunity', id, req) : undefined;
  /* The provider's own reports, attached to the case. Behind the same
     grant as the runs beside them: both are readings of a medical file. */
  o.le_documents = scopeId(req) === null && req.user?.canLe
    ? await leDocsFor('opportunity', id) : undefined;
  /* Administrators only, like the rest of the family. A review is a
     physician's written opinion about a named person's health; running
     a book does not require reading one, and the life expectancy it
     produces is on the deal itself for everybody who needs it. */
  o.medical_reviews = scopeId(req) === null && req.user?.role === 'admin'
    ? await medicalReviewsFor('opportunity', id) : undefined;
  /* The running log. Loaded only for an administrator -- `hideDealNotes`
     would strip it anyway, but there is no sense reading somebody's
     private correspondence out of the database to throw it away. */
  o.deal_note_log = isAdmin(req) ? await dealNoteLog(id) : undefined;
  o.taken_pct = Number(o.taken_pct) || 0;
  o.confirmed_pct = Number(o.confirmed_pct) || 0;
  o.remaining_pct = Math.max(0, 100 - o.taken_pct);

  const me = scopeId(req);
  if (me === null) {
    o.shares = shares.rows;
    o.commitments = commits.rows;
    /* Who has looked and said no, and why. The thing the desk could not
       tell from silence, and the list it works from when deciding whom
       to chase. */
    o.passes = passes.rows;
    /* Which managers can work this deal, and why: their entity, or a loan
       of this one deal. Administrators only -- it is who-has-access, and
       granting is theirs. A manager is told only whether he himself is
       here on loan. */
    if (isAdmin(req)) {
      o.manager_access = (await q(
        `SELECT u.id AS user_id, u.full_name, u.email,
                (o.fund_id = ANY(COALESCE(
                  (SELECT array_agg(mf.fund_id) FROM user_funds mf WHERE mf.user_id = u.id),
                  '{}'))) AS via_entity,
                g.granted_at, gb.full_name AS granted_by_name
           FROM users u
           JOIN opportunities o ON o.id = $1
           LEFT JOIN opportunity_access g ON g.opportunity_id = o.id AND g.user_id = u.id
           LEFT JOIN users gb ON gb.id = g.granted_by
          WHERE u.role = 'manager' AND u.is_active = TRUE
          ORDER BY u.full_name, u.email`, [id])).rows;
    } else if (isManager(req)) {
      const funds = oppFundScope(req) || [];
      o.by_grant = !funds.includes(o.fund_id);
    }
    /* Who was emailed the sheet from here, and whether it went. The
       outbox status rides along so a bounced address shows on the deal
       rather than only in the mail log nobody opens. */
    o.sends = (await q(
      `SELECT s.id, s.investor_id, s.to_email, s.subject, s.share_pct, s.sent_at,
              i.name AS investor_name, u.full_name AS sent_by_name,
              e.status AS mail_status, e.last_error AS mail_error
         FROM opportunity_sends s
         LEFT JOIN investors i ON i.id = s.investor_id
         LEFT JOIN users u ON u.id = s.sent_by
         LEFT JOIN email_outbox e ON e.id = s.outbox_id
        WHERE s.opportunity_id = $1 ORDER BY s.sent_at DESC`, [id])).rows;
  } else {
    /* Their own answer only -- whether anybody else passed is nobody's
       business but the desk's. */
    const mine = passes.rows.find((x) => x.investor_id === me);
    o.my_pass = mine ? { reason: mine.reason, passed_at: mine.passed_at } : null;
    // An investor sees their own line and nothing about anybody else —
    // the same rule the policy cap table follows.
    o.shares = undefined;
    /* The case-file link is desk-only. A shared folder is named after the
       client as often as not -- "Sommers, Gerald - 2026" -- so sending the
       link to an investor would hand over the name that every other field
       on this page has had scrubbed to initials. Staff keep it; the people
       the sheet is written for do not get it. */
    o.documents_url = undefined;
    /* `investor_url` is NOT stripped: it is the one folder on this
       record that exists to be shown to them. */
    /* Nor the house's own doctor's reading. The sheet quotes the
       provider's report, which is the one the price is built on and the
       one a buyer can ask to see; our internal second opinion is how the
       desk argues with itself and is not part of what is offered. */
    o.internal_le_months = undefined;
    o.internal_le_provider = undefined;
    o.internal_le_date = undefined;
    o.insured2_internal_le_months = undefined;
    o.insured2_internal_le_provider = undefined;
    o.insured2_internal_le_date = undefined;
    o.commitments = commits.rows.filter((c) => c.investor_id === me)
      .map((c) => ({ id: c.id, pct: Number(c.pct), status: c.status,
                     requested_at: c.requested_at, notes: c.notes }));
    o.my_commitment = o.commitments[0] || null;
  }

  /* Sent rather than assumed, so the portal never states a floor the server
     would disagree with — including on the last slice, where it is smaller.
     Their own existing request is added back, because replacing it is not
     competing with it. */
  o.min_commitment_pct = minimumTake(
    o.remaining_pct + (Number(o.my_commitment?.pct) || 0));

  /* ------------------------------------------------------------------
     The scenarios, and which figures this reader is actually shown.

     Staff get the whole set, each one solved, so the comparison is on
     one screen. An investor gets none of them -- a list of the prices
     the office considered is the office's business -- but if one has
     been marked, it is the one their figures are built from, headline
     and one-pager alike. The deal's own columns stay exactly as typed:
     a scenario is a lens, never an edit.
     ------------------------------------------------------------------ */
  const scenarios = await scenariosFor(id);
  const shown = scenarios.find((s) => s.shown_to_investors) || null;
  if (me === null) {
    o.scenarios = scenarios;
  } else {
    o.scenarios = undefined;
    if (shown) {
      Object.assign(o, applyScenario(o, shown));
      /* Said rather than hidden. They are being shown a case built on an
         estimate and a price, and which ones those are is part of the
         offer -- not a footnote the office keeps to itself. */
      o.scenario_shown = { name: shown.name || 'Base case', note: shown.note || '' };
    }
  }

  const share = me === null ? 1 : (Number(o.my_commitment?.pct) || 0) / 100;
  /* Net for an investor: they are weighing up what they would actually
     receive, and every figure on that page has to be the same money. */
  const { rows: fr } = await q('SELECT carry_pct FROM funds WHERE id = $1', [o.fund_id]);
  const oppCarry = me === null ? 0 : Number(fr[0]?.carry_pct) || 0;
  /* Same rule as the list: a deal whose figures cannot be run through the
     analysis still has a page, showing everything else it holds. Refusing
     to open it at all would hide the very record somebody needs to see in
     order to correct it. */
  try {
    o.analysis = analyseOpportunity(o, 1, oppCarry);
    // Alongside the whole-policy figures, what their own slice would cost.
    o.my_analysis = share > 0 ? analyseOpportunity(o, share, oppCarry) : null;
  } catch (e) {
    console.error(`[opportunity ${o.id}] could not be analysed:`, e.message);
    o.analysis = null;
    o.my_analysis = null;
    o.analysis_error = 'The scenarios could not be worked out from the figures on this '
      + 'record — check the life expectancy, the dates and the premium schedule.';
  }

  /* Each scenario solved with the same engine the deal itself goes
     through, so the comparison is like for like. One that cannot be
     solved carries a null analysis rather than taking the page down
     with it -- a scenario is somebody trying numbers out, and a typo in
     one of them should cost that row and nothing else. */
  if (o.scenarios) {
    for (const s of o.scenarios) {
      try {
        s.analysis = analyseOpportunity(applyScenario(o, s), 1, 0);
      } catch { s.analysis = null; }
    }
  }
  /* The firm's cost of capital, if an administrator has entered one: the
     financing cost and the return after it, on the base case and on each
     maturity scenario, and on each modelled pricing scenario. Nobody else
     gets the block (it is also stripped at the edge). */
  if (mayCoc(req)) o.cost_of_capital_overall = await overallCoc(req);
  if (mayCoc(req) && effectiveCoc(o.cost_of_capital_pct, o.cost_of_capital_overall) != null) {
    const pct = effectiveCoc(o.cost_of_capital_pct, o.cost_of_capital_overall);
    const attach = (an) => {
      if (!an) return;
      if (an.base) an.base.cost_of_capital = afterCostOfCapital(an.base.flows, pct);
      for (const sc of an.scenarios || []) sc.cost_of_capital = afterCostOfCapital(sc.flows, pct);
    };
    attach(o.analysis);
    for (const s of o.scenarios || []) attach(s.analysis);
  }
  /* Last, so that nothing added to this function above can smuggle the
     desk's private notes out with it. Everything that reads a whole
     opportunity -- the detail screen, the sheet, funding, sharing --
     comes through here. */
  return hideDealNotes(req, o);
}

/* Setting the cost of capital: administrators only, on a deal or a policy.
   A blank or null clears it. */
const cocValue = (body) => {
  const raw = body?.cost_of_capital_pct;
  if (raw === null || raw === undefined || String(raw).trim() === '') return { value: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100)
    return { error: 'Cost of capital is a percentage a year between 0 and 100.' };
  return { value: n };
};
router.put('/opportunities/:id/cost-of-capital', requireRole(...COC_ROLES),
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const v = cocValue(req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    const { rows } = await q('UPDATE opportunities SET cost_of_capital_pct = $2 WHERE id = $1 RETURNING id',
      [req.params.id, v.value]);
    if (!rows[0]) return res.status(404).json({ error: 'Opportunity not found' });
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      v.value === null ? 'cost of capital cleared' : `cost of capital ${v.value}%`);
    res.json({ cost_of_capital_pct: v.value });
  }));
router.put('/policies/:id/cost-of-capital', requireRole(...COC_ROLES), inPolicyScope('id'),
  wrap(async (req, res) => {
    const v = cocValue(req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    const { rows } = await q('UPDATE policies SET cost_of_capital_pct = $2 WHERE id = $1 RETURNING id',
      [req.params.id, v.value]);
    if (!rows[0]) return res.status(404).json({ error: 'Policy not found' });
    await audit(req.user.uid, 'policy', Number(req.params.id), 'update',
      v.value === null ? 'cost of capital cleared' : `cost of capital ${v.value}%`);
    res.json({ cost_of_capital_pct: v.value });
  }));

router.get('/opportunities', wrap(async (req, res) => {
  const me = scopeId(req);
  const funds = oppFundScope(req);
  const { rows } = await q(
    `SELECT o.id, o.policy_number, o.carrier_name, o.product_type, o.face_amount,
            o.insured_last_name, o.insured_first_name, o.insured_dob, o.insured_gender,
            o.insured_state, o.le_months, o.le_date, o.asking_price, o.annual_premium,
            o.expected_close, o.offer_closes_on, o.issue_date, o.status, o.fund_id, o.notes,
            /* The list solves the same analysis the detail does, so it has
               to be told the same things. Without this the flag is absent
               here, the benefit schedule goes unread, and the list quotes
               a rate off the face amount while the detail quotes one off
               the figure actually collected -- two numbers for one deal,
               which is worse than none. */
            o.changing_death_benefit,
            /* The second life, for the same reason: the list solves the
               same analysis the detail does, and a maturity date read off
               one life here and two lives there is two answers to one
               question. Caught by a test that compares them. */
            o.insured2_last_name, o.insured2_first_name, o.insured2_dob,
            o.insured2_gender, o.insured2_le_months, o.insured2_le_provider,
            o.insured2_le_date,
            o.created_at, f.code AS fund_code,
            COALESCE(f.carry_pct, 0)      AS carry_pct,
            COALESCE(t.taken_pct, 0)      AS taken_pct,
            COALESCE(t.confirmed_pct, 0)  AS confirmed_pct,
            (SELECT COUNT(*)::int FROM opportunity_shares s WHERE s.opportunity_id = o.id) AS shared_with,
            (SELECT c.pct FROM opportunity_commitments c
              WHERE c.opportunity_id = o.id AND c.investor_id = $1
                AND c.status IN ('Requested','Confirmed')) AS my_pct,
            (SELECT c.status FROM opportunity_commitments c
              WHERE c.opportunity_id = o.id AND c.investor_id = $1) AS my_status,
            /* Whether they have said "not for me". Null for staff, whose
               $1 is null and so matches nobody. */
            (SELECT x.passed_at FROM opportunity_passes x
              WHERE x.opportunity_id = o.id AND x.investor_id = $1) AS my_passed_at
       FROM opportunities o
       LEFT JOIN funds f ON f.id = o.fund_id
       LEFT JOIN opportunity_taken t ON t.opportunity_id = o.id
      WHERE ($1::int IS NULL OR (o.status = 'Open' AND EXISTS (
               SELECT 1 FROM opportunity_shares s
                WHERE s.opportunity_id = o.id AND s.investor_id = $1)))
        AND ($2::int[] IS NULL OR o.fund_id = ANY($2)
             -- or lent to this manager by name, one deal at a time
             OR EXISTS (SELECT 1 FROM opportunity_access g
                         WHERE g.opportunity_id = o.id AND g.user_id = $5))
        -- A passed deal is on file but off the list, for everybody but an admin or a manager.
        AND (o.status <> 'Passed' OR $3::boolean)
        /* The entity picker, the same one the policies grid and the
           dashboard read. A narrowing only: $2 above is what this person
           may see at all, and this can choose among those but never add
           to them -- a manager who names somebody else's entity gets an
           empty list rather than a look at it. Ignored for an investor,
           who holds percentages of deals rather than entities. */
        AND ($4 = '' OR $1::int IS NOT NULL OR f.code = ANY(string_to_array($4, ',')))
      ORDER BY (o.status = 'Open') DESC, o.offer_closes_on NULLS LAST, o.created_at DESC`,
    [me, funds, canSeePassed(req), fundParam(req.query.fund), req.user?.uid ?? -1]
  );

  // Pull every schedule in one query: a rate computed from the stated
  // annual premium would not match the one on the detail page, and two
  // different numbers for the same deal is worse than none.
  const { rows: prem } = rows.length
    ? await q(`SELECT opportunity_id, due_date, amount, death_benefit FROM opportunity_premiums
                WHERE opportunity_id = ANY($1) ORDER BY due_date`, [rows.map((r) => r.id)])
    : { rows: [] };
  const schedules = new Map();
  for (const p of prem) {
    if (!schedules.has(p.opportunity_id)) schedules.set(p.opportunity_id, []);
    schedules.get(p.opportunity_id).push(p);
  }

  /* The list has to agree with the detail page it leads to. An investor
     reading a deal built on a chosen scenario must see that deal's rate
     in the list too -- one number on the card and another on the page
     behind it is the kind of discrepancy nobody reports and everybody
     stops trusting. Staff see the deal's own figures here; the
     scenarios are on the detail page, where they can be compared. */
  const picked = new Map();
  if (me !== null && rows.length) {
    const { rows: sc } = await q(
      `SELECT opportunity_id, le_months, insured2_le_months, asking_price
         FROM opportunity_scenarios
        WHERE opportunity_id = ANY($1) AND shown_to_investors`, [rows.map((r) => r.id)]);
    for (const x of sc) picked.set(x.opportunity_id, x);
  }

  const list = rows.map((row) => {
    const o = applyScenario(row, picked.get(row.id) || null);
    const taken = Number(o.taken_pct) || 0;
    const withPremiums = { ...o, premiums: schedules.get(o.id) || [] };
    /* The analysis is arithmetic over dates and figures somebody typed,
       and one impossible row must not take the list down with it. A deal
       that cannot be analysed still belongs on the screen — without its
       projected rate, which is the honest way to show that it has none. */
    let a = {};
    try {
      a = analyseOpportunity(withPremiums, 1, me === null ? 0 : Number(o.carry_pct) || 0);
    } catch (e) {
      console.error(`[opportunity ${o.id}] could not be analysed:`, e.message);
    }
    return {
      ...o,
      taken_pct: taken,
      remaining_pct: Math.max(0, 100 - taken),
      min_commitment_pct: minimumTake(
        Math.max(0, 100 - taken) + (Number(o.my_pct) || 0)),
      rate_at_le: a.base?.rate ?? null,
      rate_at_le_compound: a.base?.compound_rate ?? null,
      matures_on: a.base?.matures_on ?? null,
      shared_with: me === null ? o.shared_with : undefined,
    };
  });
  res.json(list);
}));

/** Just the count, for the badge in the menu. */
router.get('/opportunities/summary', wrap(async (req, res) => {
  const me = scopeId(req);
  const funds = oppFundScope(req);
  const { rows } = await q(
    `SELECT COUNT(*)::int AS open,
            /* Undecided means no request AND no pass. A deal somebody has
               said no to is answered, and a badge that went on counting
               it would be asking them the same question forever. */
            COUNT(*) FILTER (WHERE c.id IS NULL AND x.investor_id IS NULL)::int AS undecided
       FROM opportunities o
       LEFT JOIN opportunity_commitments c
              ON c.opportunity_id = o.id AND c.investor_id = $1
       LEFT JOIN opportunity_passes x
              ON x.opportunity_id = o.id AND x.investor_id = $1
      WHERE o.status = 'Open'
        AND ($1::int IS NULL OR EXISTS (SELECT 1 FROM opportunity_shares s
              WHERE s.opportunity_id = o.id AND s.investor_id = $1))
        AND ($2::int[] IS NULL OR o.fund_id = ANY($2)
             OR EXISTS (SELECT 1 FROM opportunity_access g
                         WHERE g.opportunity_id = o.id AND g.user_id = $3))`,
    [me, funds, req.user?.uid ?? -1]
  );
  // For an investor the badge counts what they have not answered yet; for
  // staff it counts what is live.
  res.json({ open: rows[0].open, undecided: me === null ? rows[0].open : rows[0].undecided });
}));

router.get('/opportunities/:id', wrap(async (req, res) => {
  if (!(await oppVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Opportunity not found' });
  const o = await loadOpportunity(req, req.params.id);
  if (!o) return res.status(404).json({ error: 'Opportunity not found' });
  res.json(o);
}));

/**
 * The one-pager, as a file.
 *
 * A GET so the button can be a plain link and the browser saves it
 * without a print dialog, the margins argument, or the "tick background
 * graphics" instruction that went with it.
 *
 * Drawn from `loadOpportunity` rather than from anything the client
 * posts: the figures on the paper are then the same figures the screen
 * asked the server for, and there is no second implementation of the
 * arithmetic to drift. Scope is the ordinary opportunity scope, so an
 * investor can download a deal they were shown and nothing else.
 *
 * Recorded, because a document carrying an insured's medical picture
 * leaving the building is worth a line in the log even when the person
 * taking it is entitled to it.
 */
/**
 * The deal as an investor is shown it.
 *
 * The one-pager is the thing that actually reaches an investor, so it is
 * built on whichever scenario they are shown -- including when a member
 * of staff is the one pressing the button. An investor's own copy already
 * carries the override from `loadOpportunity`; this is the desk's, and
 * without it the paper going out of the office would quote figures nobody
 * on the portal can see.
 *
 * One function for the three things that put this deal in front of an
 * investor -- the download, the covering note and the email that carries
 * both -- because three copies of this rule is how the figure in the
 * email came to disagree with the figure on the paper the first time.
 */
function sheetFor(o) {
  const picked = (o.scenarios || []).find((x) => x.shown_to_investors) || null;
  if (!picked) return o;
  const sheet = applyScenario(o, picked);
  try {
    sheet.analysis = analyseOpportunity(sheet, 1, 0);
  } catch { /* the sheet copes with a null analysis as the page does */ }
  return sheet;
}

/** The participation and the interest convention, read the same way everywhere. */
const sheetOptions = (src) => {
  const asked = Number(src.share);
  const share = Number.isFinite(asked) && asked > 0 && asked <= 100 ? asked : 100;
  const interest = ['simple', 'compound', 'both'].includes(str(src.interest))
    ? str(src.interest) : 'simple';
  const compounding = ['annual', 'monthly', 'daily'].includes(str(src.compounding))
    ? str(src.compounding) : 'annual';
  return { share, interest, compounding };
};

/* Named for the deal rather than "sheet.pdf", because it lands in a
   downloads folder beside forty other files. No insured name in it, for
   the same reason there is none on the page. */
const sheetFilename = (o) => `${String(o.policy_number || `opportunity-${o.id}`)
  .replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60)}-one-pager.pdf`;

router.get('/opportunities/:id/sheet.pdf', wrap(async (req, res) => {
  if (!(await oppVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Opportunity not found' });
  const o = await loadOpportunity(req, req.params.id);
  if (!o) return res.status(404).json({ error: 'Opportunity not found' });

  const sheet = sheetFor(o);
  const { share, interest, compounding } = sheetOptions(req.query);

  const pdf = opportunityPdf(sheet, { share, interest, compounding });
  await audit(req.user.uid, 'opportunity', Number(req.params.id), 'read',
    `downloaded the one-pager${share < 100 ? ` at ${share}%` : ''} · ${describeOrigin(req)}`);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${sheetFilename(o)}"`);
  res.send(pdf);
}));

/**
 * The covering note that goes out with the one-pager.
 *
 * Built every time the sheet is, from the same `loadOpportunity` object,
 * so the figure in the email and the figure on the paper cannot drift.
 * It is COMPOSED rather than sent: it comes back as text, and somebody
 * reads it, edits it and sends it from their own mail client. A covering
 * note is a letter from a person and ought to be signed by one.
 *
 * Staff only. An investor has no covering note to write — they are the
 * recipient — and the draft names the participation being offered, which
 * is a negotiating position rather than something to hand over.
 *
 * The recipient list is the investors this deal has already been shared
 * with, with their email addresses, so the draft can be addressed and the
 * mail client opened without going and looking somebody up. Scope is the
 * ordinary opportunity scope; nothing here reaches an investor the caller
 * could not already see on the deal.
 */
router.get('/opportunities/:id/email', blockInvestors, wrap(async (req, res) => {
  if (!(await oppVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Opportunity not found' });
  const o = await loadOpportunity(req, req.params.id);
  if (!o) return res.status(404).json({ error: 'Opportunity not found' });

  const { share, interest, compounding } = sheetOptions(req.query);

  /* Signed by whoever is composing it, not by "the system". */
  const from = [req.user.name || '', 'Poel Capital'].filter(Boolean).join('\n');
  /* From the same sheet the PDF is drawn from -- including the scenario
     investors are shown, which this used to skip, so a deal on its
     "If we get him to 260" case went out with 260 on the paper and 300
     in the note. */
  const draft = opportunityEmail(sheetFor(o), {
    share, interest, compounding, from,
    to: str(req.query.to) || '',
  });

  res.json({ ...draft, attachment: sheetFilename(o),
    recipients: await sheetRecipients(req, o),
    mail_ready: mailReady(),
    sender_email: req.user.email || '' });
}));

/**
 * Who this deal can be sent to.
 *
 * Every investor the caller may write to, not only the ones already shown
 * it: sending a sheet to somebody new is the ordinary way a deal reaches
 * them, and sending it shares it (see below). Those already shown it come
 * first, because they are who the covering note is usually for.
 *
 * The address is the one they sign in with where they have a login, and
 * the one on their record otherwise -- the same rule the draft has always
 * used, so a person is not written to at an address the portal does not
 * think is theirs.
 */
async function sheetRecipients(req, o) {
  const shown = new Set((o.shares || []).map((x) => x.investor_id));
  const { rows } = await q(
    `SELECT i.id, i.name, COALESCE(u.email, i.email) AS email
       FROM investors i
       LEFT JOIN users u ON u.investor_id = i.id AND u.is_active = TRUE
      ORDER BY i.name`);
  const barred = new Set(await investorsOutOfScope(req, rows.map((r) => r.id)));
  return rows.filter((r) => !barred.has(r.id))
    .map((r) => ({ id: r.id, name: r.name, email: r.email || '', shown: shown.has(r.id) }))
    .sort((a, b) => Number(b.shown) - Number(a.shown) || a.name.localeCompare(b.name));
}

/* ==================================================================== *
 * Sending the one-pager from the portal
 *
 * The covering note, edited on screen, sent to one investor with the
 * PDF attached. No download, no mail client, no attaching last week's
 * sheet by mistake -- the document is drawn here, from the deal as it
 * stands, at the moment Send is pressed.
 *
 * What it will not do:
 *
 *   Put the insured's name in an email. The draft is written in
 *   initials, but the box is editable, and a sender who types "re James
 *   Coleman" has undone the rule in one keystroke. So the finished text
 *   is checked before anything is queued, and refused with the word it
 *   found. Last names are matched however they are typed; first names
 *   only as written on the record, capitalised, so that an insured
 *   called Will does not stop anybody writing "we will".
 *
 *   Send to an address the caller could not otherwise reach. The
 *   recipient is named by investor, not typed, and must be one of the
 *   investors this person may write to.
 *
 *   Send a deal nobody can open. A closed deal is not on an investor's
 *   portal, so the link in the note would lead nowhere; an open one is
 *   shared with them as it is sent, so the link works when they click it.
 *
 * `preview: true` sends the same thing to the sender's own address
 * instead, marked as a preview, shares nothing and records nothing --
 * the way to read it as the investor will before committing.
 * ==================================================================== */
router.post('/opportunities/:id/send-sheet', blockInvestors, blockMedical, oppEdit,
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const o = await loadOpportunity(req, req.params.id);
    if (!o) return res.status(404).json({ error: 'Opportunity not found' });
    if (!mailReady())
      return res.status(503).json({
        error: 'Email is not set up on the server yet, so nothing can be sent from here. '
          + 'Use Download PDF and your own mail for now.' });

    const preview = !!req.body.preview;
    const subject = str(req.body.subject).trim().slice(0, 300);
    const body = str(req.body.body).replace(/\r\n/g, '\n').trim().slice(0, 20000);
    if (!subject || !body)
      return res.status(400).json({ error: 'The email needs a subject and a message.' });

    /* Who it is going to. Named by investor id, never typed, so the
       address is one the portal already holds for that person. */
    let to = '', investor = null;
    if (preview) {
      to = req.user.email || '';
      if (!to) return res.status(400).json({ error: 'Your own account has no email address.' });
    } else {
      const id = int(req.body.investor_id);
      if (!id) return res.status(400).json({ error: 'Choose who to send it to.' });
      investor = (await sheetRecipients(req, o)).find((r) => r.id === id) || null;
      if (!investor) return res.status(404).json({ error: 'That investor is not one you can write to.' });
      if (!investor.email)
        return res.status(400).json({
          error: `There is no email address on file for ${investor.name}. `
            + 'Add one on their investor record first.' });
      to = investor.email;
      if (o.status !== 'Open')
        return res.status(409).json({
          error: `This deal is ${String(o.status).toLowerCase()}, so it is not on any investor's `
            + 'portal and the link in the email would lead nowhere. Reopen it first, or send '
            + 'yourself a preview.' });
    }

    /* The rule with no exceptions. The recipient's own name is taken out
       before looking, so writing to Ada Coleman about a James Coleman is
       not mistaken for naming him -- but her name WHOLE, never word by
       word. Taking out every "Coleman" would take out his as well, which
       is the one case this check exists for. "Ms Coleman" on its own is
       therefore refused: there is no telling from the word whose it is,
       and the error says to write her name in full. */
    const own = investor ? String(investor.name || '').trim() : '';
    const text = `${subject}\n${body}`.replace(own.length >= 3
      ? new RegExp(own.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'gi')
      : /$^/, '');
    const found = [
      ...namesLeftIn(text, { insured_last_name: o.insured_last_name,
        insured2_last_name: o.insured2_last_name }),
      ...[o.insured_first_name, o.insured2_first_name]
        .map((n) => String(n || '').trim())
        .filter((n) => n.length >= 3
          && new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text)),
    ];
    if (found.length)
      return res.status(400).json({
        error: `The email names the insured (${[...new Set(found)].join(', ')}). `
          + 'Use initials — a name never goes out by email.'
          + (own && found.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(own))
            ? ` If that is ${own}'s own name, write it in full.` : ''),
        names: [...new Set(found)] });

    /* The document, drawn now, from the deal as it stands. */
    const sheet = sheetFor(o);
    const { share, interest, compounding } = sheetOptions(req.body);
    const pdf = opportunityPdf(sheet, { share, interest, compounding });
    const filename = sheetFilename(o);

    const queued = await queueMail({
      to,
      userId: null,
      kind: 'one_pager',
      subject: preview ? `[Preview] ${subject}` : subject,
      text: preview
        ? `${body}\n\n— — —\nThis is a preview, sent only to you. Nothing has been shared `
          + 'and nobody else has been written to.'
        : body,
      attachments: [{ filename, content: Buffer.from(pdf).toString('base64'),
        content_type: 'application/pdf' }],
      /* Replies go to the person who wrote it. */
      replyTo: req.user.email || '',
    });
    if (queued.error) return res.status(500).json({ error: 'The email could not be queued.' });

    if (!preview) {
      /* Shared as it is sent, so the link in the note opens the deal.
         Quietly: no "a new opportunity is available" message on top of
         the one they are about to read. */
      await q(
        `INSERT INTO opportunity_shares (opportunity_id, investor_id, shared_by)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [o.id, investor.id, req.user.uid]);
      await q(
        `INSERT INTO opportunity_sends (opportunity_id, investor_id, to_email, subject,
                                        share_pct, outbox_id, sent_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [o.id, investor.id, to, subject, share, queued.id || null, req.user.uid]);
    }
    await audit(req.user.uid, 'opportunity', o.id, preview ? 'read' : 'update',
      preview ? 'sent themselves a preview of the one-pager email'
        : `emailed the one-pager to ${investor.name}${share < 100 ? ` at ${share}%` : ''}`);

    /* Sent now rather than at the worker's next minute, so the screen can
       say "sent" and mean it -- or say what went wrong while the person
       is still looking at it. */
    if (queued.id) await flushMail({ ids: [queued.id] });
    const { rows: st } = queued.id
      ? await q('SELECT status, last_error FROM email_outbox WHERE id = $1', [queued.id])
      : { rows: [] };
    res.json({ ok: true, to, preview, status: st[0]?.status || 'Queued',
      error: st[0]?.status === 'Failed' ? st[0].last_error : undefined });
  }));

router.post('/opportunities', blockInvestors, oppEdit, wrap(async (req, res) => {
  const funds = oppFundScope(req);
  const fundId = int(req.body.fund_id);
  if (funds && !funds.includes(fundId))
    return res.status(403).json({ error: 'Choose one of your own owner entities' });
  if (!str(req.body.insured_last_name) && !str(req.body.policy_number))
    return res.status(400).json({ error: 'A policy number or an insured last name is required' });
  if ('status' in req.body && !OPP_STATUSES.includes(str(req.body.status)))
    return res.status(400).json({ error: `Status must be one of ${OPP_STATUSES.join(', ')}` });

  const { cols, vals } = buildSet(OPP_FIELDS, onlyAdmin(req));
  cols.push('created_by'); vals.push(req.user.uid);
  const ph = cols.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await q(
    `INSERT INTO opportunities (${cols.join(',')}) VALUES (${ph}) RETURNING *`, vals);
  await audit(req.user.uid, 'opportunity', rows[0].id, 'create',
    `${rows[0].policy_number || rows[0].insured_last_name} · ${rows[0].carrier_name}`);
  res.status(201).json(hideDealNotes(req, rows[0]));
}));

/**
 * Keep the deal's death benefit and its benefit schedule saying the same thing.
 *
 * A changing benefit is recorded in two places that both claim to be
 * "what the policy pays now": `face_amount` on the deal, and the first
 * row of the schedule. They are the same fact, and two records of one
 * fact drift the moment somebody edits either -- which is exactly what
 * happened: the benefit was changed on the deal, the schedule went on
 * governing every date from its first row, and the one-pager printed a
 * figure nobody recognised.
 *
 * So there is one record and the other follows it. The SCHEDULE governs,
 * because it is the thing with dates on it; `face_amount` is set to the
 * benefit in force at the expected close and is therefore always the
 * headline figure a reader expects. When the schedule starts after the
 * close there is a genuine stretch it does not cover, and `face_amount`
 * is left alone to cover it.
 *
 * Returns the figure it settled on, or null if it changed nothing.
 */
async function syncBenefitToSchedule(oppId) {
  const { rows } = await q(
    `SELECT o.id, o.face_amount, o.expected_close, o.changing_death_benefit
       FROM opportunities o WHERE o.id = $1`, [oppId]);
  const o = rows[0];
  if (!o || !o.changing_death_benefit) return null;

  const { rows: sched } = await q(
    `SELECT due_date, death_benefit FROM opportunity_premiums
      WHERE opportunity_id = $1 AND death_benefit IS NOT NULL
      ORDER BY due_date`, [oppId]);
  if (!sched.length) return null;

  const close = o.expected_close ? String(o.expected_close).slice(0, 10) : null;
  /* The last figure dated on or before the close. Before the first row
     the schedule says nothing about today, so neither does this. */
  let now = null;
  for (const r of sched) {
    if (close && String(r.due_date).slice(0, 10) > close) break;
    now = Number(r.death_benefit);
  }
  if (now === null || Number(o.face_amount) === now) return null;
  await q('UPDATE opportunities SET face_amount = $1, updated_at = now() WHERE id = $2',
    [now, oppId]);
  return now;
}

/**
 * And the other direction: the benefit typed on the deal is year one.
 *
 * Somebody correcting the death benefit on the deal form means the
 * policy pays a different amount now, not that they want a second
 * opinion stored beside the schedule. So the row the close falls in is
 * moved to match, and the later steps -- which are separate figures --
 * are left exactly as they were.
 */
async function syncScheduleToBenefit(oppId, faceAmount) {
  const { rows } = await q(
    'SELECT expected_close, changing_death_benefit FROM opportunities WHERE id = $1', [oppId]);
  const o = rows[0];
  if (!o || !o.changing_death_benefit || faceAmount === null || faceAmount === undefined)
    return null;
  const close = o.expected_close ? String(o.expected_close).slice(0, 10) : null;
  if (!close) return null;
  const { rows: gov } = await q(
    `SELECT id FROM opportunity_premiums
      WHERE opportunity_id = $1 AND death_benefit IS NOT NULL AND due_date <= $2
      ORDER BY due_date DESC LIMIT 1`, [oppId, close]);
  if (!gov[0]) return null;
  await q('UPDATE opportunity_premiums SET death_benefit = $1 WHERE id = $2',
    [faceAmount, gov[0].id]);
  return gov[0].id;
}

router.put('/opportunities/:id', blockInvestors, oppEdit, wrap(async (req, res) => {
  const seen = await oppVisible(req, req.params.id);
  if (!seen) return res.status(404).json({ error: 'Opportunity not found' });
  /* A deal lent to a manager stays in the entity it belongs to. Without
     this, the rule below -- "the new entity must be one of yours" -- would
     let him move it into his own book, which turns a loan into a transfer. */
  if (seen.by_grant && 'fund_id' in req.body && int(req.body.fund_id) !== seen.fund_id)
    return res.status(403).json({
      error: 'This deal was lent to you to work on and stays in its own owner entity. '
        + 'An administrator can move it.' });
  const funds = oppFundScope(req);
  if (funds && 'fund_id' in req.body && !funds.includes(int(req.body.fund_id)))
    return res.status(403).json({ error: 'That owner entity is not one of yours' });
  if ('status' in req.body && !OPP_STATUSES.includes(str(req.body.status)))
    return res.status(400).json({ error: `Status must be one of ${OPP_STATUSES.join(', ')}` });
  // Funded is a consequence of creating the policy, never a label typed on by
  // hand: setting it here would leave an opportunity claiming a policy that
  // does not exist. Use POST /opportunities/:id/fund.
  if (str(req.body.status) === 'Funded') {
    const cur = await q('SELECT policy_id FROM opportunities WHERE id = $1', [req.params.id]);
    if (!cur.rows[0]?.policy_id)
      return res.status(400).json({
        error: 'Use "Fund it" to mark this funded — that creates the policy in the portfolio, '
          + 'or links it to one already there.' });
  }

  const { sets, vals, next } = buildSet(OPP_FIELDS, onlyAdmin(req));
  if (!sets.length) return res.status(400).json({ error: 'No fields supplied' });
  const { rows } = await q(
    `UPDATE opportunities SET ${sets.join(',')}, updated_at = now() WHERE id = $${next} RETURNING *`,
    [...vals, req.params.id]);

  /* The death benefit and the benefit schedule are one fact. Whichever
     was just edited, the other is brought to it rather than left to
     disagree -- see syncBenefitToSchedule. */
  let synced = null;
  if ('face_amount' in req.body) {
    const moved = await syncScheduleToBenefit(rows[0].id, num(req.body.face_amount));
    if (moved) synced = 'schedule';
  }
  if (!synced && 'changing_death_benefit' in req.body) {
    const settled = await syncBenefitToSchedule(rows[0].id);
    if (settled !== null) synced = 'benefit';
  }
  const { rows: back } = synced
    ? await q('SELECT * FROM opportunities WHERE id = $1', [rows[0].id]) : { rows };

  await audit(req.user.uid, 'opportunity', rows[0].id, 'update',
    `${sets.join(',')}${synced === 'schedule' ? ' · year one of the benefit schedule moved with it'
      : synced === 'benefit' ? ' · death benefit taken from the benefit schedule' : ''}`);
  res.json(hideDealNotes(req, back[0]));
}));

/* ==================================================================== *
 * Scenarios on a deal
 *
 * Written by whoever may edit the deal -- trying a price out is the
 * ordinary work of pricing one, not an administrator's privilege. What
 * IS gated is the last route: deciding which of them an investor is
 * shown changes what the house is offering, and that is an
 * administrator's.
 * ==================================================================== */
const SCEN_FIELDS = {
  name: str, note: str,
  le_months: int, insured2_le_months: int, asking_price: num,
};

router.post('/opportunities/:id/scenarios', blockInvestors, blockMedical, oppEdit,
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const { cols, vals } = buildSet(SCEN_FIELDS, req.body);
    /* A scenario that changes nothing is the deal, and a row saying so
       is a row somebody has to read and discard. */
    if (!cols.some((c) => ['le_months', 'insured2_le_months', 'asking_price'].includes(c)))
      return res.status(400).json({
        error: 'Change at least one of the life expectancy or the price — '
          + 'otherwise this is the deal as it stands.' });
    cols.push('opportunity_id', 'created_by');
    vals.push(int(req.params.id), req.user.uid);
    const ph = cols.map((_, i) => `$${i + 1}`).join(',');
    const { rows } = await q(
      `INSERT INTO opportunity_scenarios (${cols.join(',')}) VALUES (${ph}) RETURNING id`, vals);
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `added the scenario "${str(req.body.name) || 'unnamed'}"`);
    res.status(201).json({ id: rows[0].id });
  }));

/**
 * Which one the investors see.
 *
 * `scenario_id` names it; null puts them back on the deal's own
 * figures. Administrators only: this is not a working assumption, it is
 * what the house is offering, and the people who have been shown the
 * old one are not told it moved.
 *
 * Cleared first and set second, in one statement each, because the
 * unique index will not have two marked at once -- and a failure
 * between them leaves nothing marked, which is the base case, which is
 * the safe end to fail towards.
 */
router.put('/opportunities/:id/scenarios/shown', blockInvestors, blockMedical,
  requireRole('admin'), wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const wanted = int(req.body.scenario_id);
    await q(`UPDATE opportunity_scenarios SET shown_to_investors = false
              WHERE opportunity_id = $1 AND shown_to_investors`, [int(req.params.id)]);
    if (!wanted) {
      await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
        'investors are shown the deal’s own figures');
      return res.json({ ok: true, shown: null });
    }
    const { rows } = await q(
      `UPDATE opportunity_scenarios SET shown_to_investors = true
        WHERE id = $1 AND opportunity_id = $2 RETURNING name`,
      [wanted, int(req.params.id)]);
    if (!rows[0]) return res.status(404).json({ error: 'That scenario is not on this deal' });
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `investors are shown the scenario "${rows[0].name || 'unnamed'}"`);
    res.json({ ok: true, shown: wanted });
  }));

router.put('/opportunities/:id/scenarios/:scenarioId', blockInvestors, blockMedical, oppEdit,
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const { sets, vals, next } = buildSet(SCEN_FIELDS, req.body);
    if (!sets.length) return res.status(400).json({ error: 'No fields supplied' });
    const { rows } = await q(
      `UPDATE opportunity_scenarios SET ${sets.join(',')}
        WHERE id = $${next} AND opportunity_id = $${next + 1} RETURNING id`,
      [...vals, int(req.params.scenarioId), int(req.params.id)]);
    if (!rows[0]) return res.status(404).json({ error: 'That scenario is not on this deal' });
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `changed a scenario — ${sets.join(',')}`);
    res.json({ ok: true });
  }));

router.delete('/opportunities/:id/scenarios/:scenarioId', blockInvestors, blockMedical, oppEdit,
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const { rows } = await q(
      `DELETE FROM opportunity_scenarios WHERE id = $1 AND opportunity_id = $2
       RETURNING name, shown_to_investors`,
      [int(req.params.scenarioId), int(req.params.id)]);
    if (!rows[0]) return res.status(404).json({ error: 'That scenario is not on this deal' });
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `deleted the scenario "${rows[0].name || 'unnamed'}"${
        rows[0].shown_to_investors ? ' — investors are back on the deal’s own figures' : ''}`);
    res.json({ ok: true });
  }));

/* ==================================================================== *
 * The running log on a deal
 *
 * Entries rather than a box, because a negotiation arrives one call at
 * a time and a box makes you choose between overwriting last week and
 * typing above it. Each entry is stamped with who and when and is not
 * editable afterwards: a note that can be quietly rewritten is not a
 * record of anything, and the honest correction is another entry
 * saying so. Deleting one is allowed -- for the line typed onto the
 * wrong deal -- and is audited.
 *
 * Administrators only, both routes, like the field they sit beside.
 * ==================================================================== */
router.post('/opportunities/:id/notes', blockInvestors, blockMedical, requireRole('admin'),
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const body = str(req.body.body).trim().slice(0, 20000);
    if (!body) return res.status(400).json({ error: 'Nothing to add — type the note first.' });
    const { rows } = await q(
      `INSERT INTO opportunity_notes (opportunity_id, body, created_by)
       VALUES ($1, $2, $3) RETURNING id`, [int(req.params.id), body, req.user.uid]);
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `added a deal note — ${body.slice(0, 80)}${body.length > 80 ? '…' : ''}`);
    res.status(201).json({ id: rows[0].id, log: await dealNoteLog(int(req.params.id)) });
  }));

router.delete('/opportunities/:id/notes/:noteId', blockInvestors, blockMedical,
  requireRole('admin'), wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    /* Scoped to the deal in the URL rather than deleted by id alone, so
       a note cannot be removed through a deal somebody happens to be
       allowed to see. */
    const { rows } = await q(
      `DELETE FROM opportunity_notes WHERE id = $1 AND opportunity_id = $2 RETURNING body`,
      [int(req.params.noteId), int(req.params.id)]);
    if (!rows[0]) return res.status(404).json({ error: 'That note is not on this deal' });
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `deleted a deal note — ${String(rows[0].body).slice(0, 80)}`);
    res.json({ ok: true, log: await dealNoteLog(int(req.params.id)) });
  }));

router.delete('/opportunities/:id', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    const seen = await oppVisible(req, req.params.id);
    if (!seen) return res.status(404).json({ error: 'Opportunity not found' });
    /* A deal lent to a manager is worked, not owned: deleting it would
       take a record out of somebody else's entity. */
    if (seen.by_grant)
      return res.status(403).json({
        error: 'This deal belongs to another owner entity and was lent to you to work on. '
          + 'Ask an administrator to delete it.' });
    const { rows } = await q('SELECT * FROM opportunities WHERE id = $1', [req.params.id]);
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'delete',
      `${rows[0].policy_number || rows[0].insured_last_name} · ${rows[0].carrier_name}`);
    await q('DELETE FROM opportunities WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  }));

/* ------------------------------------------------------------------ *
 * Clearing several at once
 *
 * A shelf of opportunities goes stale faster than anything else here —
 * deals that were never taken, duplicates from a broker's list, a batch
 * keyed in for a fund that never happened. Removing them one page at a
 * time is the kind of chore that ends with somebody leaving the mess.
 *
 * Only an administrator, and only with the count typed out. A manager can
 * still delete one at a time from its own page, which is the deliberate
 * act this is not.
 * ------------------------------------------------------------------ */

/** Which ids were asked for, cleaned up — no duplicates, no rubbish. */
function bulkOppIds(body) {
  const raw = Array.isArray(body?.ids) ? body.ids : [];
  const ids = [...new Set(raw.map((v) => int(v)).filter((v) => Number.isInteger(v) && v > 0))];
  if (!ids.length) return { error: 'Choose at least one opportunity to delete.' };
  if (ids.length > BULK_DELETE_LIMIT)
    return { error: `That is ${ids.length}. Delete at most ${BULK_DELETE_LIMIT} at a time.` };
  return { ids };
}

/**
 * What would go, before anything does.
 *
 * Scoped exactly as reading is: an administrator sees every entity, so this
 * is not narrowed further — but it is still built from a query rather than
 * from the ids as posted, so an id for something that does not exist simply
 * does not come back rather than being deleted blind.
 */
async function bulkOppTally(ids) {
  const { rows } = await q(
    `SELECT o.id, o.policy_number, o.carrier_name, o.status, o.face_amount,
            o.insured_last_name, o.insured_first_name, f.code AS fund_code,
            o.policy_id,
            (SELECT COUNT(*)::int FROM opportunity_shares s
              WHERE s.opportunity_id = o.id) AS shared_with,
            (SELECT COUNT(*)::int FROM opportunity_commitments c
              WHERE c.opportunity_id = o.id AND c.status IN ('Requested','Confirmed'))
                                              AS live_requests,
            (SELECT COUNT(*)::int FROM opportunity_premiums pm
              WHERE pm.opportunity_id = o.id) AS premium_rows
       FROM opportunities o
       LEFT JOIN funds f ON f.id = o.fund_id
      WHERE o.id = ANY($1::int[])
      ORDER BY o.insured_last_name, o.policy_number`,
    [ids]);
  const sum = (k) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);
  return {
    count: rows.length,
    opportunities: rows,
    shares: sum('shared_with'),
    requests: sum('live_requests'),
    premiums: sum('premium_rows'),
    /* A deal that was funded became a policy. Deleting the opportunity does
       not touch the policy, but it does throw away where it came from, so it
       is called out separately rather than counted in with the rest. */
    funded: rows.filter((r) => r.policy_id || r.status === 'Funded').length,
    confirm_phrase: bulkDeletePhrase(rows.length),
  };
}

router.post('/opportunities/bulk-delete/preview', blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const { ids, error } = bulkOppIds(req.body);
    if (error) return res.status(400).json({ error });
    const tally = await bulkOppTally(ids);
    const missing = ids.filter((id) => !tally.opportunities.some((o) => o.id === id));
    res.json({ ...tally, missing });
  }));

router.post('/opportunities/bulk-delete', blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const { ids, error } = bulkOppIds(req.body);
    if (error) return res.status(400).json({ error });

    const tally = await bulkOppTally(ids);
    if (tally.count !== ids.length) {
      const gone = ids.length - tally.count;
      return res.status(409).json({
        error: `${gone} of those no longer ${gone === 1 ? 'exists' : 'exist'}. `
             + 'Reload and choose again.',
        found: tally.count,
      });
    }
    if (str(req.body?.confirm) !== tally.confirm_phrase)
      return res.status(400).json({
        error: `Type ${tally.confirm_phrase} to confirm.`,
        confirm_phrase: tally.confirm_phrase,
      });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rowCount } = await client.query(
        'DELETE FROM opportunities WHERE id = ANY($1::int[])', [ids]);
      if (rowCount !== ids.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'The selection changed while it was being deleted. Nothing was removed.' });
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    /* One entry each, in the same shape a single deletion writes, so the log
       reads the same however a deal was removed — and marked as part of a
       batch, because thirty entries at the same second with no explanation is
       its own kind of alarming. */
    for (const o of tally.opportunities)
      await audit(req.user.uid, 'opportunity', o.id, 'delete',
        `${o.policy_number || o.insured_last_name} · ${o.carrier_name} · ${o.status} · `
        + `${o.shared_with} shared · ${o.live_requests} live request(s) · `
        + `bulk delete of ${tally.count}`);

    res.json({ ok: true, deleted: tally.count, shares: tally.shares,
      requests: tally.requests, premiums: tally.premiums });
  }));

/* ==================================================================== *
 * Capital calls
 *
 * The ask, and the trail of what came back. A call is raised over a
 * window of premiums that are coming due, split across the investors who
 * hold those policies, and given ONE date the money has to be in by —
 * which is the thing a premium schedule cannot tell anybody, because a
 * carrier's due date is when the carrier wants it, not when the office
 * needs it in the account.
 *
 * Three properties this has to hold:
 *
 *   - a notice does not change after it is sent. The premiums it covers
 *     are copied onto the call, not joined to; a schedule that moves
 *     afterwards does not rewrite what somebody was asked for.
 *   - what an investor says and what the office saw are separate facts.
 *     An investor marking a line paid is a claim. Confirming it is a
 *     receipt. Collapsing the two would mean either treating a claim as
 *     money in the bank or giving the investor no way to say anything.
 *   - nobody is asked for somebody else's share. A line is that
 *     investor's percentage of each policy in the call, and an investor
 *     sees their own line and the total of the call, never anybody
 *     else's.
 * ==================================================================== */

const CALL_STATUSES = ['Open', 'Closed', 'Cancelled'];

/** Which calls this reader may see at all. */
function callScope(req) {
  if (isInvestor(req))
    return { sql: `EXISTS (SELECT 1 FROM capital_call_lines l
                            WHERE l.call_id = c.id AND l.investor_id = $1)`,
             params: [Number(req.user.iid)] };
  const funds = fundScope(req);
  if (funds) return { sql: '(c.fund_id IS NULL OR c.fund_id = ANY($1))', params: [funds] };
  return { sql: 'TRUE', params: [] };
}

/** A call with its items and lines, or null. */
async function loadCall(id) {
  const { rows } = await q(
    `SELECT c.*, f.code AS fund_code, u.full_name AS raised_by
       FROM capital_calls c
       LEFT JOIN funds f ON f.id = c.fund_id
       LEFT JOIN users u ON u.id = c.created_by
      WHERE c.id = $1`, [id]);
  const call = rows[0];
  if (!call) return null;
  const [items, lines] = await Promise.all([
    q(`SELECT * FROM capital_call_items WHERE call_id = $1 ORDER BY due_date, insured_name`, [id]),
    q(`SELECT l.*, i.name AS investor_name, i.email AS investor_email,
              u.email AS login_email, u.id AS user_id
         FROM capital_call_lines l
         JOIN investors i ON i.id = l.investor_id
         LEFT JOIN users u ON u.investor_id = i.id AND u.is_active = TRUE
        WHERE l.call_id = $1 ORDER BY i.name`, [id]),
  ]);
  call.items = items.rows;
  call.lines = lines.rows;
  call.total = call.lines.reduce((n, l) => n + Number(l.amount || 0), 0);
  call.collected = call.lines.filter((l) => l.confirmed_at)
    .reduce((n, l) => n + Number(l.amount || 0), 0);
  call.claimed = call.lines.filter((l) => l.marked_paid_at && !l.confirmed_at)
    .reduce((n, l) => n + Number(l.amount || 0), 0);
  return call;
}

const callVisible = async (req, id) => {
  const scope = callScope(req);
  const { rows } = await q(
    `SELECT c.id FROM capital_calls c
      WHERE c.id = $${scope.params.length + 1} AND ${scope.sql}`, [...scope.params, id]);
  return !!rows[0];
};

/**
 * What is coming due, and who would be asked for what.
 *
 * The same figures the premium forecast produces, turned round: by
 * investor rather than by month, because that is the shape of the ask.
 * Nothing is written — this is what the form shows before anybody commits
 * to sending it.
 */
/**
 * Money for buying a policy, rather than for keeping one alive.
 *
 * An acquisition is the other half of this. The figures come from the
 * opportunity — its asking price, and the percentages investors have
 * actually been confirmed for — because those are the numbers everybody
 * has already agreed to. Requests that have not been confirmed are left
 * out: asking somebody for money against a share nobody has granted them
 * is how a request becomes an argument.
 */
router.get('/capital-calls/draft/acquisition', blockInvestors, canEdit, wrap(async (req, res) => {
  const oppId = int(req.query.opportunity_id);
  if (!oppId) {
    /* Nothing chosen yet: what there is to choose from. Anything still open
       with a price on it and somebody confirmed against it. */
    const funds = oppFundScope(req);
    const { rows } = await q(
      `SELECT o.id, o.policy_number, o.carrier_name, o.face_amount, o.asking_price,
              o.insured_first_name, o.insured_last_name, o.expected_close, o.status,
              f.code AS fund_code,
              COALESCE((SELECT SUM(c.pct) FROM opportunity_commitments c
                         WHERE c.opportunity_id = o.id AND c.status = 'Confirmed'), 0)
                AS confirmed_pct,
              (SELECT COUNT(*)::int FROM opportunity_commitments c
                WHERE c.opportunity_id = o.id AND c.status = 'Confirmed') AS parties
         FROM opportunities o LEFT JOIN funds f ON f.id = o.fund_id
        WHERE o.status IN ('Open','Closed')
          AND COALESCE(o.asking_price, 0) > 0
          AND ($1::int[] IS NULL OR o.fund_id = ANY($1))
        ORDER BY o.expected_close NULLS LAST, o.id DESC`, [funds]);
    return res.json({ opportunities: rows });
  }

  if (!(await oppVisible(req, oppId)))
    return res.status(404).json({ error: 'Opportunity not found' });
  const { rows: found } = await q(
    `SELECT o.*, f.code AS fund_code FROM opportunities o
       LEFT JOIN funds f ON f.id = o.fund_id WHERE o.id = $1`, [oppId]);
  const o = found[0];
  const price = Number(o.asking_price) || 0;
  if (!price)
    return res.status(400).json({
      error: 'That deal has no asking price on it, so there is no figure to call for.' });

  const { rows: committed } = await q(
    `SELECT c.investor_id, c.pct, c.status, i.name
       FROM opportunity_commitments c JOIN investors i ON i.id = c.investor_id
      WHERE c.opportunity_id = $1 AND c.status IN ('Confirmed','Requested')
      ORDER BY c.status, i.name`, [oppId]);
  const confirmed = committed.filter((c) => c.status === 'Confirmed');
  const label = [[o.insured_last_name, o.insured_first_name].filter(Boolean).join(', ')
    || o.policy_number || 'a policy', o.carrier_name].filter(Boolean).join(' · ');

  res.json({
    opportunity: { id: o.id, label, asking_price: price, fund_id: o.fund_id,
                   fund_code: o.fund_code, policy_number: o.policy_number,
                   carrier_name: o.carrier_name,
                   insured_name: [o.insured_last_name, o.insured_first_name]
                     .filter(Boolean).join(', ') },
    items: [{ opportunity_id: o.id, kind: 'Acquisition', policy_number: o.policy_number,
              carrier_name: o.carrier_name,
              insured_name: [o.insured_last_name, o.insured_first_name].filter(Boolean).join(', '),
              amount: price, due_date: o.expected_close || null }],
    investors: confirmed.map((c) => ({ investor_id: c.investor_id, name: c.name,
      pct: Number(c.pct), amount: price * Number(c.pct) / 100, policies: 1 })),
    /* Named rather than folded in: a request is not an allocation, and the
       person raising the call is the one who should decide whether to wait
       for it or to call what has been confirmed. */
    unconfirmed: committed.filter((c) => c.status === 'Requested')
      .map((c) => ({ investor_id: c.investor_id, name: c.name, pct: Number(c.pct),
                     amount: price * Number(c.pct) / 100 })),
    total: price,
    unallocated: price * Math.max(0, 100 - confirmed.reduce((n, c) => n + Number(c.pct), 0)) / 100,
  });
}));

router.get('/capital-calls/draft', blockInvestors, canEdit, wrap(async (req, res) => {
  const days = Math.min(400, Math.max(1, parseInt(req.query.days, 10) || 30));
  const fund = fundParam(req.query.fund);
  const scope = scopeId(req);
  const funds = fundScope(req);
  const to = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

  /* One source: the servicing calendar.
     A capital call asks somebody for a specific number of dollars by a
     specific date, so the number has to be one a person entered against a
     dated obligation — not the annual figure typed into the policy form
     when the policy was set up, which is an illustration and moves. If
     nothing is scheduled in the window, there is nothing to call for, and
     saying so is better than inventing an amount from a stale field. */
  const { rows: posted } = await q(
    `SELECT pl.id AS policy_id, pl.policy_number, pl.carrier_name,
            COALESCE(NULLIF(pl.display_name, ''),
                     TRIM(COALESCE(pl.insured_first,'') || ' ' || COALESCE(pl.insured_last,'')))
              AS insured_name,
            r.due_date, r.amount, pl.fund_id, r.note
       FROM policy_reminders r
       JOIN policy_latest pl ON pl.id = r.policy_id
      WHERE r.kind = 'Premium' AND r.done_at IS NULL
        AND COALESCE(r.amount, 0) > 0
        AND r.due_date >= CURRENT_DATE AND r.due_date <= $4::date
        AND pl.status NOT IN ('Lapsed','Sold','Matured')
        AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))
        AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}
      ORDER BY r.due_date`,
    [scope, funds, fund, to]);

  const items = posted.map((r) => ({
    ...r, amount: Number(r.amount) || 0,
    due_date: String(r.due_date).slice(0, 10),
  }));
  if (!items.length)
    return res.json({ days, to, items: [], investors: [], total: 0, unallocated: 0 });

  /* Who holds what, at the percentages on file now. A call is a snapshot:
     somebody who buys in next week is not asked for this one. */
  const { rows: holders } = await q(
    `SELECT pi.policy_id, pi.investor_id, pi.pct, i.name
       FROM policy_investors pi JOIN investors i ON i.id = pi.investor_id
      WHERE pi.policy_id = ANY($1)`, [items.map((i) => i.policy_id)]);

  const byInvestor = new Map();
  let unallocated = 0;
  for (const item of items) {
    const mine = holders.filter((h) => h.policy_id === item.policy_id);
    const held = mine.reduce((n, h) => n + Number(h.pct), 0);
    /* The house's own share. Named rather than spread over the investors,
       because asking somebody for a percentage they do not hold is how a
       capital call becomes an argument. */
    unallocated += item.amount * Math.max(0, 100 - held) / 100;
    for (const h of mine) {
      const at = byInvestor.get(h.investor_id)
        || { investor_id: h.investor_id, name: h.name, amount: 0, policies: 0 };
      at.amount += item.amount * Number(h.pct) / 100;
      at.policies++;
      byInvestor.set(h.investor_id, at);
    }
  }

  res.json({
    days, to, items,
    investors: [...byInvestor.values()].sort((a, b) => b.amount - a.amount),
    total: items.reduce((n, i) => n + i.amount, 0),
    unallocated,
  });
}));

router.get('/capital-calls', wrap(async (req, res) => {
  const scope = callScope(req);
  const mine = isInvestor(req) ? Number(req.user.iid) : null;
  const { rows } = await q(
    `SELECT c.*, f.code AS fund_code,
            (SELECT COUNT(*)::int FROM capital_call_lines l WHERE l.call_id = c.id) AS parties,
            (SELECT COALESCE(SUM(l.amount),0) FROM capital_call_lines l WHERE l.call_id = c.id)
              AS total,
            (SELECT COALESCE(SUM(l.amount),0) FROM capital_call_lines l
              WHERE l.call_id = c.id AND l.confirmed_at IS NOT NULL) AS collected,
            (SELECT l.amount FROM capital_call_lines l
              WHERE l.call_id = c.id AND l.investor_id = $${scope.params.length + 1}) AS my_amount,
            (SELECT l.marked_paid_at FROM capital_call_lines l
              WHERE l.call_id = c.id AND l.investor_id = $${scope.params.length + 1})
              AS my_marked_at,
            (SELECT l.confirmed_at FROM capital_call_lines l
              WHERE l.call_id = c.id AND l.investor_id = $${scope.params.length + 1})
              AS my_confirmed_at
       FROM capital_calls c
       LEFT JOIN funds f ON f.id = c.fund_id
      WHERE ${scope.sql}
      ORDER BY (c.status = 'Open') DESC, c.due_date DESC, c.id DESC`,
    [...scope.params, mine]);

  /* What each call is actually about.
   *
   * "Premium capital call · 09/03/2026 · $37,500" does not say which
   * policies, and two of them side by side are indistinguishable — the
   * title is the same on every one. So each row carries the lives it
   * covers, taken from the items frozen onto the call rather than from the
   * policies as they stand now.
   *
   * Sent as objects with an `insured_name` key on purpose: that is one of
   * the keys the de-identification pass at the edge of this API rewrites,
   * so an investor's copy comes back as initials without this route
   * knowing anything about it. A pre-joined string would sail straight
   * through it. */
  if (rows.length) {
    const { rows: items } = await q(
      `SELECT call_id, policy_id, opportunity_id, policy_number, insured_name, carrier_name
         FROM capital_call_items WHERE call_id = ANY($1)
        ORDER BY insured_name, policy_number`,
      [rows.map((c) => c.id)]);
    const byCall = new Map(rows.map((c) => [c.id, []]));
    const seen = new Map(rows.map((c) => [c.id, new Set()]));
    for (const i of items) {
      const key = `${i.policy_id || 0}:${i.opportunity_id || 0}:${i.policy_number}`;
      if (seen.get(i.call_id)?.has(key)) continue;      // one line per policy, not per premium
      seen.get(i.call_id)?.add(key);
      byCall.get(i.call_id)?.push({
        insured_name: i.insured_name || '',
        policy_number: i.policy_number || '',
        carrier_name: i.carrier_name || '',
      });
    }
    for (const c of rows) c.covers = byCall.get(c.id) || [];
  }
  res.json(rows);
}));

/**
 * Calls that are the same call.
 *
 * Signatures only started being written when this was fixed, so this works
 * the honest way — it reads the open calls and computes what each one's
 * signature would be. Anything that comes out identical is one obligation
 * that got asked for more than once.
 *
 * Must be declared before `/capital-calls/:id`, or "duplicates" is read as
 * an id and this route never runs.
 */
router.get('/capital-calls/duplicates', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    const scope = callScope(req);
    const { rows: open } = await q(
      `SELECT c.id, c.title, c.purpose, c.due_date, c.fund_id, c.created_at
         FROM capital_calls c WHERE c.status = 'Open' AND ${scope.sql}
        ORDER BY c.id`, scope.params);
    if (open.length < 2) return res.json({ groups: [] });

    const { rows: items } = await q(
      `SELECT call_id, policy_id, opportunity_id, due_date, amount, kind
         FROM capital_call_items WHERE call_id = ANY($1)`, [open.map((c) => c.id)]);
    const { rows: lines } = await q(
      `SELECT l.call_id, l.investor_id, l.amount, l.marked_paid_at, l.confirmed_at,
              i.name AS investor_name
         FROM capital_call_lines l JOIN investors i ON i.id = l.investor_id
        WHERE l.call_id = ANY($1)`, [open.map((c) => c.id)]);

    const byCall = new Map(open.map((c) => [c.id, { ...c, items: [], lines: [] }]));
    for (const i of items) byCall.get(i.call_id)?.items.push(i);
    for (const l of lines) byCall.get(l.call_id)?.lines.push(l);

    const groups = new Map();
    for (const c of byCall.values()) {
      if (!c.items.length) continue;             // nothing to compare
      const sig = signatureOfCall(c);
      if (!groups.has(sig)) groups.set(sig, []);
      groups.get(sig).push({
        id: c.id, title: c.title, purpose: c.purpose, due_date: c.due_date,
        created_at: c.created_at,
        total: c.lines.reduce((n, l) => n + Number(l.amount || 0), 0),
        parties: c.lines.length,
        investors: c.lines.map((l) => l.investor_name).sort(),
        settled: c.lines.some((l) => l.marked_paid_at || l.confirmed_at),
      });
    }
    res.json({
      groups: [...groups.entries()]
        .filter(([, calls]) => calls.length > 1)
        .map(([signature, calls]) => ({
          signature, keep: calls[0].id, calls,
          parties: new Set(calls.flatMap((c) => c.investors)).size,
        })),
    });
  }));

/**
 * Fold the duplicates into one.
 *
 * The earliest call survives and every line moves onto it. A line the
 * survivor already has is left alone unless the copy carries something the
 * survivor does not — somebody having said they paid it is a fact worth
 * keeping whichever row it happens to be sitting on. The emptied calls are
 * cancelled rather than deleted, with a note saying where they went, so the
 * trail of what was asked for still reads.
 */
router.post('/capital-calls/:id/absorb', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    const keepId = int(req.params.id);
    if (!keepId || !(await callVisible(req, keepId)))
      return res.status(404).json({ error: 'Capital call not found' });
    const keep = await loadCall(keepId);
    if (keep.status !== 'Open')
      return res.status(409).json({ error: 'That call is not open' });
    const signature = signatureOfCall(keep);

    const ids = (Array.isArray(req.body.ids) ? req.body.ids : [])
      .map((n) => int(n)).filter((n) => n && n !== keepId);
    if (!ids.length) return res.status(400).json({ error: 'Nothing to fold in' });

    /* Every one of them has to be the same ask, still open, and one this
       person may see. Folding two different calls together would silently
       forgive one of them. */
    const folded = [];
    for (const id of ids) {
      if (!(await callVisible(req, id)))
        return res.status(403).json({ error: `Capital call ${id} is not one of yours` });
      const other = await loadCall(id);
      if (!other || other.status !== 'Open')
        return res.status(409).json({ error: `Capital call ${id} is not open` });
      if (signatureOfCall(other) !== signature)
        return res.status(409).json({
          error: `Capital call ${id} is not the same ask, so it cannot be folded in` });
      folded.push(other);
    }

    const client = await pool.connect();
    let moved = 0, kept = 0;
    try {
      await client.query('BEGIN');
      for (const other of folded) {
        for (const line of other.lines) {
          const mine = keep.lines.find((l) => l.investor_id === line.investor_id);
          if (!mine) {
            await client.query(
              'UPDATE capital_call_lines SET call_id = $1 WHERE id = $2', [keepId, line.id]);
            keep.lines.push({ ...line, call_id: keepId });
            moved++;
            continue;
          }
          /* Both rows have this investor. Keep the survivor's line, but do
             not lose a claim or a receipt recorded against the copy. */
          if ((line.marked_paid_at && !mine.marked_paid_at)
              || (line.confirmed_at && !mine.confirmed_at)) {
            await client.query(
              `UPDATE capital_call_lines
                  SET marked_paid_at = COALESCE(marked_paid_at, $2),
                      marked_paid_by = COALESCE(marked_paid_by, $3),
                      marked_note    = CASE WHEN marked_note = '' THEN $4 ELSE marked_note END,
                      confirmed_at   = COALESCE(confirmed_at, $5),
                      confirmed_by   = COALESCE(confirmed_by, $6)
                WHERE id = $1`,
              [mine.id, line.marked_paid_at, line.marked_paid_by, line.marked_note,
               line.confirmed_at, line.confirmed_by]);
          }
          kept++;
        }
        await client.query(
          `UPDATE capital_calls
              SET status = 'Cancelled', closed_at = now(), updated_at = now(),
                  note = TRIM(BOTH ' ' FROM note || ' · folded into capital call #' || $2)
            WHERE id = $1`, [other.id, keepId]);
      }
      await client.query(
        'UPDATE capital_calls SET signature = $2, updated_at = now() WHERE id = $1',
        [keepId, signature]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    await audit(req.user.uid, 'capital_call', keepId, 'update',
      `folded ${folded.length} duplicate call(s) in — ${moved} investor line(s) moved, `
      + `${kept} already here · ${folded.map((c) => `#${c.id}`).join(', ')}`);
    for (const other of folded)
      await audit(req.user.uid, 'capital_call', other.id, 'update',
        `cancelled — the same ask as capital call #${keepId}, folded into it`);

    res.json({ ...(await loadCall(keepId)), folded: folded.length, moved });
  }));

router.get('/capital-calls/:id', wrap(async (req, res) => {
  if (!(await callVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Capital call not found' });
  const call = await loadCall(req.params.id);
  if (isInvestor(req)) {
    /* Their own line, the total of the call, and what it is for. Who else
       was asked and for how much is somebody else's business. */
    const mine = Number(req.user.iid);
    call.lines = call.lines.filter((l) => l.investor_id === mine)
      .map((l) => ({ ...l, investor_email: undefined, login_email: undefined }));
    call.me = call.lines[0] || null;
  }
  res.json(call);
}));

/**
 * What makes two capital calls the same call.
 *
 * The purpose, the date the money is wanted, the entity it is for, and the
 * exact set of things it covers. Nothing else — not who was selected, and
 * not the note, because raising the same ask again while remembering one
 * more investor is the commonest way this happens and it should reach that
 * investor, not produce a second debt on everybody else's screen.
 *
 * Amounts are in, rounded to the cent. A call for a different amount is a
 * different ask and deserves its own row.
 */
function callSignature({ purpose, due, fundId, rows }) {
  const parts = rows
    .map((r) => [r.policyId || 0, r.oppId || 0,
                 r.due ? String(r.due).slice(0, 10) : '',
                 Math.round((Number(r.amount) || 0) * 100), r.kind || 'Premium'].join(':'))
    .sort();
  return createHash('sha256')
    .update(JSON.stringify([purpose, String(due), fundId || 0, parts]))
    .digest('hex').slice(0, 40);
}

/** The same signature, computed from a call already written down. */
const signatureOfCall = (call) => callSignature({
  purpose: call.purpose, due: String(call.due_date).slice(0, 10), fundId: call.fund_id,
  rows: (call.items || []).map((i) => ({
    policyId: i.policy_id, oppId: i.opportunity_id,
    due: i.due_date ? String(i.due_date).slice(0, 10) : '',
    amount: Number(i.amount) || 0, kind: i.kind,
  })),
});

const openCallLike = async (signature) => (await q(
  `SELECT id FROM capital_calls WHERE signature = $1 AND status = 'Open' LIMIT 1`,
  [signature])).rows[0] || null;

/**
 * Tell people what they have been asked for.
 *
 * `only` is the set of investors to write to. On a fresh call that is
 * everybody; on a repeat it is whoever was not on the call already, because
 * a second copy of a notice somebody has already acted on is how a paid call
 * gets paid twice.
 */
async function tellAboutCall(call, { purpose, due, items, only }) {
  let told = 0;
  for (const line of call.lines) {
    if (only && !only.has(line.investor_id)) continue;
    const to = line.login_email || line.investor_email;
    if (!to) continue;
    const sent = await sendMail('capital_call', {
      to, userId: line.user_id || null, name: line.investor_name,
      amount: `$${Number(line.amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
      due, title: call.title, purpose,
      policies: items, note: call.note,
    });
    if (sent.id) told++;
  }
  return told;
}

/**
 * Fold a repeat into the call that is already open.
 *
 * Anybody not yet on it is added at the figure just worked out. Anybody
 * already on it is left exactly as they are — including whatever they have
 * since said about paying it, which is the whole point of not making a
 * second row.
 */
async function foldIntoCall(callId, lines) {
  const held = new Set((await q(
    'SELECT investor_id FROM capital_call_lines WHERE call_id = $1', [callId]))
    .rows.map((r) => r.investor_id));
  const added = new Set();
  for (const [investorId, amount] of lines) {
    if (held.has(investorId)) continue;
    await q(`INSERT INTO capital_call_lines (call_id, investor_id, amount)
             VALUES ($1,$2,$3) ON CONFLICT (call_id, investor_id) DO NOTHING`,
      [callId, investorId, Math.round(amount * 100) / 100]);
    added.add(investorId);
  }
  await q('UPDATE capital_calls SET updated_at = now() WHERE id = $1', [callId]);
  return added;
}

/** Raise one. This is the moment the figures stop moving. */
router.post('/capital-calls', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    const due = date(req.body.due_date);
    if (!due) return res.status(400).json({ error: 'Give the date the money has to be in by' });
    if (due < today())
      return res.status(400).json({ error: 'That date has already passed' });
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length)
      return res.status(400).json({ error: 'A call has to cover at least one thing' });

    /* What it is for. Premiums keep a policy alive and an acquisition buys
       one; not paying has very different consequences, so the notice says
       which it is rather than leaving the investor to work it out. */
    const purpose = ['Premiums', 'Acquisition', 'Other'].includes(str(req.body.purpose))
      ? str(req.body.purpose) : 'Premiums';

    /* Who to ask.
     *
     * Two things, kept apart on purpose. `lines` is what each investor owes,
     * which for an acquisition comes from what they were confirmed for rather
     * than from a cap table that does not exist yet. `investor_ids` is who to
     * actually call — somebody excluded is simply not asked, and their share
     * is NOT spread over the others: nobody is ever asked for a percentage
     * they did not agree to. */
    const chosen = Array.isArray(req.body.investor_ids)
      ? new Set(req.body.investor_ids.map((n) => int(n)).filter(Boolean)) : null;
    const given = Array.isArray(req.body.lines)
      ? req.body.lines.map((l) => ({ investorId: int(l.investor_id), amount: num(l.amount) }))
        .filter((l) => l.investorId && l.amount > 0)
      : null;

    const fundId = int(req.body.fund_id);
    const scoped = fundScope(req);
    if (fundId && scoped && !scoped.includes(fundId))
      return res.status(403).json({ error: 'That owner entity is not one of yours' });

    /* Every policy named has to be one this person may see. Otherwise a call
       is a way to read a premium out of somebody else's book. */
    /* An acquisition has no policy yet — it is an opportunity, and the
       figures are the ones confirmed against it. So the policy check runs
       over whatever policies WERE named, which for an acquisition is none. */
    const policyIds = [...new Set(items.map((i) => int(i.policy_id)).filter(Boolean))];
    const { rows: allowed } = await q(
      `SELECT pl.id, pl.policy_number, pl.carrier_name,
              COALESCE(NULLIF(pl.display_name, ''),
                       TRIM(COALESCE(pl.insured_first,'') || ' ' || COALESCE(pl.insured_last,'')))
                AS insured_name
         FROM policy_latest pl
        WHERE pl.id = ANY($3) AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}`,
      [scopeId(req), fundScope(req), policyIds]);
    if (allowed.length !== policyIds.length)
      return res.status(403).json({ error: 'One of those policies is not one of yours' });
    const byId = new Map(allowed.map((p) => [p.id, p]));

    const { rows: holders } = await q(
      `SELECT policy_id, investor_id, pct FROM policy_investors WHERE policy_id = ANY($1)`,
      [policyIds]);

    const lines = new Map();
    const rows = [];
    for (const raw of items) {
      const policyId = int(raw.policy_id);
      const oppId = int(raw.opportunity_id);
      const amount = num(raw.amount);
      if (!amount || amount <= 0) continue;
      if (!policyId && !oppId) continue;
      const p = policyId ? byId.get(policyId) : null;
      rows.push({ policyId, oppId, amount, due: date(raw.due_date),
        kind: policyId ? (str(raw.kind) || 'Premium') : 'Acquisition',
        number: p ? p.policy_number : str(raw.policy_number),
        carrier: p ? p.carrier_name : str(raw.carrier_name),
        insured: p ? p.insured_name : str(raw.insured_name),
        note: str(raw.note) });
      /* Only a policy has a cap table to read. An acquisition's split has to
         come with the request, because the thing being bought is not owned
         by anybody yet. */
      if (policyId && !given)
        for (const h of holders.filter((x) => x.policy_id === policyId))
          lines.set(h.investor_id,
            (lines.get(h.investor_id) || 0) + amount * Number(h.pct) / 100);
    }
    if (!rows.length) return res.status(400).json({ error: 'None of those had an amount' });

    if (given) {
      lines.clear();
      for (const l of given) lines.set(l.investorId, (lines.get(l.investorId) || 0) + l.amount);
      const barred = await investorsOutOfScope(req, [...lines.keys()]);
      if (barred.length)
        return res.status(403).json({ error: 'One of those investors is not one of yours' });
    }
    /* Anybody deselected is dropped here, at the end, so the arithmetic above
       never has to know about it. */
    if (chosen) for (const id of [...lines.keys()]) if (!chosen.has(id)) lines.delete(id);
    if (!lines.size)
      return res.status(400).json({
        error: 'Nobody holds a share of those policies, so there is nobody to ask.' });

    /* Has this exact ask already gone out?
       If it has and it is still open, the right answer is not a second call
       — it is to make sure everybody who should be on the first one is. */
    const signature = callSignature({ purpose, due, fundId, rows });
    const already = await openCallLike(signature);
    if (already) {
      const added = await foldIntoCall(already.id, lines);
      const call = await loadCall(already.id);
      await audit(req.user.uid, 'capital_call', already.id, 'update',
        added.size
          ? `raised again — folded into the open call, ${added.size} investor(s) added`
          : 'raised again — identical to the open call, nothing changed');
      const told = await tellAboutCall(call, { purpose, due, items: rows.length,
        only: added });
      return res.json({ ...call, merged: true, added: added.size, notified: told });
    }

    const client = await pool.connect();
    let callId;
    try {
      await client.query('BEGIN');
      const { rows: made } = await client.query(
        `INSERT INTO capital_calls (reference, title, fund_id, due_date, covers_from, covers_to,
                                    note, created_by, purpose, signature)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [str(req.body.reference),
         str(req.body.title) || (purpose === 'Acquisition'
           ? 'Capital call — acquisition' : 'Premium capital call'), fundId, due,
         rows.reduce((d, r) => (!d || (r.due && r.due < d) ? r.due : d), null),
         rows.reduce((d, r) => (!d || (r.due && r.due > d) ? r.due : d), null),
         str(req.body.note), req.user.uid, purpose, signature]);
      callId = made[0].id;
      for (const r of rows)
        await client.query(
          `INSERT INTO capital_call_items (call_id, policy_id, opportunity_id, policy_number,
                                           carrier_name, insured_name, due_date, amount, note,
                                           kind)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [callId, r.policyId || null, r.oppId || null, r.number, r.carrier, r.insured,
           r.due, r.amount, r.note, r.kind]);
      for (const [investorId, amount] of lines)
        await client.query(
          `INSERT INTO capital_call_lines (call_id, investor_id, amount) VALUES ($1,$2,$3)`,
          [callId, investorId, Math.round(amount * 100) / 100]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      /* Two clicks, both in flight, both past the check above. The index
         settles it: whichever lost folds into whichever won. */
      if (e.code === '23505') {
        const won = await openCallLike(signature);
        if (won) {
          const added = await foldIntoCall(won.id, lines);
          const call = await loadCall(won.id);
          await audit(req.user.uid, 'capital_call', won.id, 'update',
            'raised twice at once — folded into the call that was already written');
          const told = await tellAboutCall(call, { purpose, due, items: rows.length,
            only: added });
          return res.json({ ...call, merged: true, added: added.size, notified: told });
        }
      }
      throw e;
    } finally {
      client.release();
    }

    const call = await loadCall(callId);
    await audit(req.user.uid, 'capital_call', callId, 'create',
      `${call.title} · ${rows.length} premium(s) · ${call.lines.length} investor(s) · `
      + `${call.total.toFixed(2)} due ${due}`);

    /* And they are told, once, with their own figure and the date. An ask
       nobody hears about is not an ask. */
    const told = await tellAboutCall(call, { purpose, due, items: rows.length, only: null });
    res.status(201).json({ ...call, notified: told });
  }));

/** An investor says the money has gone. A claim, not a receipt. */
router.post('/capital-calls/:id/paid', wrap(async (req, res) => {
  const mine = scopeId(req);
  if (mine === null) return res.status(403).json({ error: 'Not an investor account' });
  const { rows } = await q(
    `UPDATE capital_call_lines
        SET marked_paid_at = now(), marked_paid_by = $1, marked_note = $2
      WHERE call_id = $3 AND investor_id = $4 AND confirmed_at IS NULL
      RETURNING id, amount`,
    [req.user.uid, str(req.body.note).slice(0, 300), req.params.id, mine]);
  if (!rows[0])
    return res.status(409).json({
      error: 'Either this is not your call, or the office has already confirmed it.' });
  await audit(req.user.uid, 'capital_call', Number(req.params.id), 'update',
    `investor ${mine} says ${rows[0].amount} has been sent`);
  /* A claim needs somebody to go and look at a bank account, which nobody
     does on a schedule. */
  const { rows: ctx } = await q(
    `SELECT c.title, c.fund_id, i.name FROM capital_calls c, investors i
      WHERE c.id = $1 AND i.id = $2`, [req.params.id, mine]);
  await tellStaff('capital_call_paid',
    await staffAudience({ fundId: ctx[0]?.fund_id, investorId: mine }), {
      investor: ctx[0]?.name || `investor ${mine}`,
      amount: `$${Number(rows[0].amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
      title: ctx[0]?.title || 'a capital call',
      note: str(req.body.note).slice(0, 300),
    });
  res.json({ ok: true });
}));

/** The office saw it arrive. A receipt. */
router.put('/capital-calls/:id/lines/:lineId', blockInvestors, canEdit, wrap(async (req, res) => {
  if (!(await callVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Capital call not found' });
  const action = str(req.body.action);
  if (!['confirm', 'unconfirm', 'waive'].includes(action))
    return res.status(400).json({ error: 'Say what to do: confirm, unconfirm or waive' });

  const sets = action === 'confirm'
    ? `confirmed_at = now(), confirmed_by = ${req.user.uid}, waived_at = NULL`
    : action === 'waive'
      ? `waived_at = now(), confirmed_at = NULL, confirmed_by = NULL`
      : `confirmed_at = NULL, confirmed_by = NULL`;
  const { rows } = await q(
    `UPDATE capital_call_lines SET ${sets}
      WHERE id = $1 AND call_id = $2 RETURNING investor_id, amount`,
    [req.params.lineId, req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'That line is not on this call' });
  await audit(req.user.uid, 'capital_call', Number(req.params.id), 'update',
    `${action} ${rows[0].amount} from investor ${rows[0].investor_id}`);

  /* Everything in and confirmed closes the call on its own — a list that
     stays open with nothing outstanding is a list nobody trusts. */
  const call = await loadCall(req.params.id);
  const outstanding = call.lines.filter((l) => !l.confirmed_at && !l.waived_at);
  if (!outstanding.length && call.status === 'Open')
    await q(`UPDATE capital_calls SET status = 'Closed', closed_at = now(), updated_at = now()
              WHERE id = $1`, [req.params.id]);
  res.json({ ok: true, outstanding: outstanding.length });
}));

router.put('/capital-calls/:id', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    if (!(await callVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Capital call not found' });
    const status = str(req.body.status);
    if (!CALL_STATUSES.includes(status))
      return res.status(400).json({ error: 'Status must be Open, Closed or Cancelled' });
    await q(
      `UPDATE capital_calls SET status = $1, note = COALESCE(NULLIF($2,''), note),
                                closed_at = CASE WHEN $1 = 'Open' THEN NULL ELSE now() END,
                                updated_at = now()
        WHERE id = $3`, [status, str(req.body.note), req.params.id]);
    await audit(req.user.uid, 'capital_call', Number(req.params.id), 'update', status);
    res.json({ ok: true });
  }));

router.delete('/capital-calls/:id', blockInvestors, requireRole('admin'), wrap(async (req, res) => {
  const call = await loadCall(req.params.id);
  if (!call) return res.status(404).json({ error: 'Capital call not found' });
  const paid = call.lines.filter((l) => l.confirmed_at).length;
  if (paid)
    return res.status(409).json({
      error: `${paid} payment${paid === 1 ? ' has' : 's have'} been confirmed against this call. `
        + 'Cancel it instead — that keeps the record of what was asked and what came in.' });
  await q('DELETE FROM capital_calls WHERE id = $1', [req.params.id]);
  await audit(req.user.uid, 'capital_call', Number(req.params.id), 'delete', call.title);
  res.json({ ok: true });
}));

/* ------------------------- premium schedule ------------------------- */

router.post('/opportunities/:id/premiums', blockInvestors, oppEdit, wrap(async (req, res) => {
  if (!(await oppVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Opportunity not found' });
  const due = date(req.body.due_date);
  const amount = num(req.body.amount);
  if (!due) return res.status(400).json({ error: 'A due date is required' });
  if (!amount || amount <= 0) return res.status(400).json({ error: 'An amount is required' });
  const { rows } = await q(
    `INSERT INTO opportunity_premiums (opportunity_id, due_date, amount, notes)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (opportunity_id, due_date) DO UPDATE SET amount = EXCLUDED.amount
     RETURNING *`,
    [req.params.id, due, amount, str(req.body.notes)]);
  res.status(201).json(rows[0]);
}));

/**
 * Lay out a whole schedule at once.
 *
 * Two ways in. `rows` is the honest one: every year typed out individually,
 * which is what an actual carrier illustration gives you — the amounts step
 * up unevenly as cost of insurance rises, and no growth rate reproduces
 * that. `start_date`/`amount`/`years` is the shortcut for when the numbers
 * really are level, and only ever a starting point.
 *
 * Either way the write is all-or-nothing: the rows are validated in full
 * before anything is deleted, so a bad amount in year nine cannot leave a
 * half-replaced schedule behind.
 */
router.post('/opportunities/:id/premium-schedule', blockInvestors, oppEdit, wrap(async (req, res) => {
  if (!(await oppVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Opportunity not found' });

  if (Array.isArray(req.body.rows)) {
    const rows = [];
    const seen = new Map();
    if (req.body.rows.length > 60)
      return res.status(400).json({ error: 'A schedule cannot run past 60 payments' });
    for (const [i, r] of req.body.rows.entries()) {
      const due = date(r.due_date);
      const amount = num(r.amount);
      if (!due) return res.status(400).json({ error: `Row ${i + 1} needs a due date` });
      if (amount === null || amount < 0)
        return res.status(400).json({ error: `Row ${i + 1} needs an amount of zero or more` });
      // Two payments cannot share a due date — the table enforces it, and
      // reporting it here names the year rather than throwing a constraint.
      if (seen.has(due))
        return res.status(400).json({ error: `Two payments are both dated ${due}` });
      seen.set(due, true);
      /* The benefit in force from this date. Optional on every row: a
         level policy sends none, and a changing one may still leave a
         year blank to mean "same as last year". Refused rather than
         quietly zeroed if it is negative, because a zero benefit is a
         real and catastrophic figure and nobody types it by accident. */
      const benefit = num(r.death_benefit);
      if (benefit !== null && benefit < 0)
        return res.status(400).json({ error: `Row ${i + 1} cannot have a negative death benefit` });
      rows.push({ due, amount, notes: str(r.notes),
        death_benefit: fits('death_benefit', num, benefit) });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM opportunity_premiums WHERE opportunity_id = $1', [req.params.id]);
      for (const r of rows)
        await client.query(
          `INSERT INTO opportunity_premiums (opportunity_id, due_date, amount, notes, death_benefit)
           VALUES ($1,$2,$3,$4,$5)`,
          [req.params.id, r.due, r.amount, r.notes, r.death_benefit]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    /* The schedule governs, so the deal's headline figure is taken from
       it rather than left at whatever was typed before the schedule
       existed. */
    const settled = await syncBenefitToSchedule(Number(req.params.id));
    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `premium schedule: ${rows.length} payment${rows.length === 1 ? '' : 's'} entered by hand${
        settled === null ? '' : ` · death benefit now ${settled}`}`);
    return res.json({ ok: true, written: rows.length, death_benefit: settled });
  }

  const start = date(req.body.start_date);
  const amount = num(req.body.amount);
  const years = Math.min(40, Math.max(1, int(req.body.years) || 10));
  const growth = Number(req.body.growth_pct) || 0;
  if (!start || !amount) return res.status(400).json({ error: 'A start date and amount are required' });
  if (req.body.replace) await q('DELETE FROM opportunity_premiums WHERE opportunity_id = $1', [req.params.id]);

  let written = 0;
  for (let n = 0; n < years; n++) {
    const due = addMonths(start, 12 * n);
    const amt = Math.round(amount * (1 + growth / 100) ** n * 100) / 100;
    await q(
      `INSERT INTO opportunity_premiums (opportunity_id, due_date, amount)
       VALUES ($1,$2,$3) ON CONFLICT (opportunity_id, due_date) DO UPDATE SET amount = EXCLUDED.amount`,
      [req.params.id, due, amt]);
    written++;
  }
  await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
    `premium schedule: ${written} years from ${start}`);
  res.json({ ok: true, written });
}));

/** Correct one payment — the date, the amount, or the note against it. */
router.put('/opportunity-premiums/:id', blockInvestors, oppEdit, wrap(async (req, res) => {
  const { rows } = await q('SELECT * FROM opportunity_premiums WHERE id = $1', [req.params.id]);
  if (!rows[0] || !(await oppVisible(req, rows[0].opportunity_id)))
    return res.status(404).json({ error: 'Not found' });
  const due = req.body.due_date === undefined ? rows[0].due_date : date(req.body.due_date);
  const amount = req.body.amount === undefined ? Number(rows[0].amount) : num(req.body.amount);
  if (!due) return res.status(400).json({ error: 'A due date is required' });
  if (amount === null || amount < 0)
    return res.status(400).json({ error: 'An amount of zero or more is required' });
  const clash = await q(
    'SELECT 1 FROM opportunity_premiums WHERE opportunity_id = $1 AND due_date = $2 AND id <> $3',
    [rows[0].opportunity_id, due, req.params.id]);
  if (clash.rows.length)
    return res.status(400).json({ error: 'Another payment is already dated that day' });
  const updated = await q(
    `UPDATE opportunity_premiums SET due_date = $1, amount = $2, notes = $3
     WHERE id = $4 RETURNING *`,
    [due, amount, req.body.notes === undefined ? rows[0].notes : str(req.body.notes), req.params.id]);
  await audit(req.user.uid, 'opportunity', Number(rows[0].opportunity_id), 'update',
    `premium ${String(rows[0].due_date).slice(0, 10)} → ${due} ${amount}`);
  res.json(updated.rows[0]);
}));

router.delete('/opportunity-premiums/:id', blockInvestors, oppEdit, wrap(async (req, res) => {
  const { rows } = await q('SELECT opportunity_id FROM opportunity_premiums WHERE id = $1', [req.params.id]);
  if (!rows[0] || !(await oppVisible(req, rows[0].opportunity_id)))
    return res.status(404).json({ error: 'Not found' });
  await q('DELETE FROM opportunity_premiums WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

/* ---------------------------- sharing ------------------------------- */

/** Replace the list of investors who can see this. */
router.put('/opportunities/:id/shares', blockInvestors, oppEdit, wrap(async (req, res) => {
  if (!(await oppVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Opportunity not found' });
  const ids = (Array.isArray(req.body.investor_ids) ? req.body.investor_ids : [])
    .map((n) => parseInt(n, 10)).filter(Number.isInteger);

  // Someone who has already asked for a piece cannot be un-shared out from
  // under their own request; that would leave a commitment nobody can see.
  const { rows: held } = await q(
    `SELECT investor_id FROM opportunity_commitments
      WHERE opportunity_id = $1 AND status IN ('Requested','Confirmed')`, [req.params.id]);
  const locked = held.map((r) => r.investor_id);
  const missing = locked.filter((id) => !ids.includes(id));
  if (missing.length)
    return res.status(400).json({
      error: 'Those investors have already asked for a piece — decline their request before removing them.' });

  const barred = await investorsOutOfScope(req, ids);
  if (barred.length)
    return res.status(403).json({
      error: 'You can only share with investors in your own entities, or ones an administrator '
        + 'has given you access to.' });

  /* Who is newly on the list, worked out before the write — afterwards there
     is no way to tell somebody who was just added from somebody who has been
     able to see it for a month, and telling the second group again is how a
     notice becomes noise. */
  const { rows: had } = await q(
    'SELECT investor_id FROM opportunity_shares WHERE opportunity_id = $1', [req.params.id]);
  const fresh = ids.filter((id) => !had.some((h) => h.investor_id === id));

  await q('DELETE FROM opportunity_shares WHERE opportunity_id = $1 AND investor_id <> ALL($2)',
    [req.params.id, ids.length ? ids : [-1]]);
  for (const id of ids)
    await q(`INSERT INTO opportunity_shares (opportunity_id, investor_id, shared_by)
             VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [req.params.id, id, req.user.uid]);
  await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
    `shared with ${ids.length} investor(s)`);

  let told = 0;
  if (fresh.length) {
    const { rows: oppRows } = await q(
      `SELECT o.*, f.code AS fund_code FROM opportunities o
         LEFT JOIN funds f ON f.id = o.fund_id WHERE o.id = $1`, [req.params.id]);
    const opp = oppRows[0] || {};
    const { rows: people } = await q(
      `SELECT i.id, i.name, i.email, u.email AS login_email, u.id AS user_id
         FROM investors i LEFT JOIN users u ON u.investor_id = i.id AND u.is_active = TRUE
        WHERE i.id = ANY($1)`, [fresh]);
    /* What the deal is called in a sentence: enough to recognise it
       without opening anything, and not so much that the email is the
       deal sheet.
       INITIALS, NOT THE NAME. This used to read "Sommers, Gerald ·
       Pacific Life · $10,000,000 death benefit" and go out to an
       investor's ordinary mailbox — the one rule this file's own header
       states, broken in the one place nobody looked. The one-pager and
       the covering note both mask it; so does the notice that says a
       deal has arrived. */
    const initialsOf = (first, last) => [first, last]
      .map((v) => String(v || '').trim().replace(/[^\p{L}\p{N}]/gu, '').charAt(0))
      .filter(Boolean).map((c) => `${c.toUpperCase()}.`).join('');
    const who = [initialsOf(opp.insured_first_name, opp.insured_last_name),
      initialsOf(opp.insured2_first_name, opp.insured2_last_name)]
      .filter(Boolean).join(' & ');
    const headline = [
      who || 'a policy',
      opp.carrier_name,
      opp.face_amount
        ? `$${Number(opp.face_amount).toLocaleString('en-US')} death benefit` : '',
    ].filter(Boolean).join(' · ');
    for (const person of people) {
      const to = person.login_email || person.email;
      if (!to) continue;
      const sent = await sendMail('opportunity_shared', {
        to, userId: person.user_id || null, name: person.name, headline,
        closes: opp.offer_closes_on ? String(opp.offer_closes_on).slice(0, 10) : '',
      });
      if (sent.id) told++;
    }
  }
  res.json({ ok: true, shared_with: ids.length, notified: told });
}));

/* --------------------------- commitments ---------------------------- */

/**
 * An investor asks for a percentage.
 *
 * Taken inside a transaction that locks the opportunity row: two people
 * clicking at the same moment must not between them take 130% of a policy.
 */
router.post('/opportunities/:id/commit', wrap(async (req, res) => {
  const me = scopeId(req);
  if (me === null)
    return res.status(403).json({ error: 'Only an investor account can take a share' });
  const pct = num(req.body.pct);
  if (!pct || pct <= 0) return res.status(400).json({ error: 'Enter the percentage you want' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: lock } = await client.query(
      `SELECT o.id, o.status, o.offer_closes_on
         FROM opportunities o WHERE o.id = $1 FOR UPDATE`, [req.params.id]);
    const o = lock[0];
    if (!o) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Opportunity not found' }); }

    const { rows: sh } = await client.query(
      'SELECT 1 FROM opportunity_shares WHERE opportunity_id = $1 AND investor_id = $2',
      [o.id, me]);
    if (!sh[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Opportunity not found' }); }
    if (o.status !== 'Open') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This opportunity is no longer open' });
    }
    if (o.offer_closes_on && String(o.offer_closes_on).slice(0, 10) < today()) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'The offer period for this opportunity has closed' });
    }

    const { rows: sum } = await client.query(
      `SELECT COALESCE(SUM(pct),0) AS taken FROM opportunity_commitments
        WHERE opportunity_id = $1 AND status IN ('Requested','Confirmed') AND investor_id <> $2`,
      [o.id, me]);
    const remaining = 100 - Number(sum[0].taken);
    if (pct > remaining + 1e-9) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: remaining <= 0
          ? 'This opportunity has just been fully spoken for.'
          : `Only ${remaining.toFixed(remaining % 1 ? 4 : 0)}% is still available.`,
        remaining_pct: Math.max(0, remaining),
      });
    }

    /* The floor, checked here rather than only in the browser: the rule is
       about what the firm will accept, so it has to hold for anything that
       can reach this route. */
    const floor = minimumTake(remaining);
    if (pct < floor - 1e-9) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: floor < MIN_COMMITMENT_PCT
          ? `Only ${pctText(remaining)} is left, and the last slice has to be taken whole — `
            + `ask for ${pctText(floor)}.`
          : `The smallest share we can take is ${pctText(MIN_COMMITMENT_PCT)}.`,
        min_commitment_pct: floor,
        remaining_pct: Math.max(0, remaining),
      });
    }

    const { rows } = await client.query(
      `INSERT INTO opportunity_commitments (opportunity_id, investor_id, pct, notes)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (opportunity_id, investor_id) DO UPDATE
         SET pct = EXCLUDED.pct, status = 'Requested', notes = EXCLUDED.notes,
             requested_at = now(), decided_at = NULL, decided_by = NULL
       RETURNING *`,
      [o.id, me, pct, str(req.body.notes)]);
    await client.query('COMMIT');
    await audit(req.user.uid, 'opportunity', o.id, 'update', `investor ${me} requested ${pct}%`);

    /* Somebody has to confirm or decline this, so somebody has to know it
       happened. The manager whose client it is, and the administrators. */
    const { rows: about } = await q(
      `SELECT o.fund_id, o.policy_number, o.carrier_name, o.face_amount,
              o.insured_first_name, o.insured_last_name, i.name AS investor_name
         FROM opportunities o, investors i WHERE o.id = $1 AND i.id = $2`, [o.id, me]);
    const ctx = about[0] || {};
    await tellStaff('investor_interest',
      await staffAudience({ fundId: ctx.fund_id, investorId: me }), {
        investor: ctx.investor_name || `investor ${me}`,
        pct: `${pctText(pct)}`,
        headline: [[ctx.insured_last_name, ctx.insured_first_name].filter(Boolean).join(', ')
          || ctx.policy_number, ctx.carrier_name].filter(Boolean).join(' · '),
        note: str(req.body.notes),
        remaining: pctText(Math.max(0, remaining - pct)),
      });
    res.status(201).json(rows[0]);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}));

/** An investor changes their mind before it is confirmed. */
router.delete('/opportunities/:id/commit', wrap(async (req, res) => {
  const me = scopeId(req);
  if (me === null) return res.status(403).json({ error: 'Not an investor account' });
  const { rows } = await q(
    `UPDATE opportunity_commitments SET status = 'Withdrawn', decided_at = now()
      WHERE opportunity_id = $1 AND investor_id = $2 AND status = 'Requested'
      RETURNING id`, [req.params.id, me]);
  if (!rows[0])
    return res.status(409).json({ error: 'That request has already been decided — speak to your manager.' });
  await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update', `investor ${me} withdrew`);
  res.json({ ok: true });
}));

/* ==================================================================== *
 * An investor passing on a deal
 *
 * The third answer, beside asking for a piece and saying nothing. It
 * takes the deal off their working list and out of the count on the
 * menu badge, and it tells the desk the one thing silence never could:
 * that this person has looked and is not interested, so nobody needs to
 * chase them.
 *
 * Refused while they have a request in. "I would like 20%" and "not for
 * me" are not both true, and quietly withdrawing the request as a side
 * effect of a pass would release a slice the desk may be about to
 * confirm. The screen says to withdraw it first, which is one click.
 *
 * Only for a deal that has actually been put in front of them -- the
 * same rule `oppVisible` applies to reading one.
 * ==================================================================== */
router.post('/opportunities/:id/pass', wrap(async (req, res) => {
  const me = scopeId(req);
  if (me === null)
    return res.status(403).json({ error: 'Only an investor account can pass on a deal.' });
  if (!(await oppVisible(req, req.params.id)))
    return res.status(404).json({ error: 'Opportunity not found' });
  const { rows: live } = await q(
    `SELECT pct FROM opportunity_commitments
      WHERE opportunity_id = $1 AND investor_id = $2 AND status IN ('Requested','Confirmed')`,
    [req.params.id, me]);
  if (live[0])
    return res.status(409).json({
      error: 'You have asked for a share of this one. Withdraw that request first if you '
        + 'would rather pass — or, if it has been confirmed, speak to the office.' });
  const reason = str(req.body.reason).trim().slice(0, 1000);
  await q(
    `INSERT INTO opportunity_passes (opportunity_id, investor_id, reason)
     VALUES ($1, $2, $3)
     ON CONFLICT (opportunity_id, investor_id) DO UPDATE SET reason = $3, passed_at = now()`,
    [int(req.params.id), me, reason]);
  await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
    `investor ${me} passed${reason ? ` — ${reason.slice(0, 80)}` : ''}`);
  res.json({ ok: true });
}));

/** Changing their mind. The deal is back on their list, undecided. */
router.delete('/opportunities/:id/pass', wrap(async (req, res) => {
  const me = scopeId(req);
  if (me === null) return res.status(403).json({ error: 'Not an investor account' });
  const { rows } = await q(
    `DELETE FROM opportunity_passes WHERE opportunity_id = $1 AND investor_id = $2
     RETURNING opportunity_id`, [int(req.params.id), me]);
  if (!rows[0]) return res.status(404).json({ error: 'You had not passed on this one.' });
  await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
    `investor ${me} took back their pass`);
  res.json({ ok: true });
}));

/* ==================================================================== *
 * A request taken down for an investor
 *
 * An investor who rings and says "put me down for 20%" has asked as
 * surely as one who typed it into the portal, and the request should
 * hold the space the same way -- so an administrator or a portfolio
 * manager can enter it for them, as a request still to be confirmed or
 * as already confirmed.
 *
 * Every rule the investor's own request is held to holds here too: the
 * deal must be open, the slice must fit in what is left, and it must
 * clear the minimum take. The one difference is recorded rather than
 * hidden: `entered_by` says who took it down, so nobody later mistakes
 * a telephone request for one the investor typed.
 *
 * Entering it also shares the deal with the investor if it was not
 * already -- they have a piece of it, so they should be able to see it
 * -- and clears a "not for me" they had given, since they have plainly
 * changed their mind.
 * ==================================================================== */
router.post('/opportunities/:id/commitments', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const investorId = int(req.body.investor_id);
    if (!investorId) return res.status(400).json({ error: 'Choose the investor.' });
    const pct = num(req.body.pct);
    if (!pct || pct <= 0 || pct > 100)
      return res.status(400).json({ error: 'Enter the percentage, between 0 and 100.' });
    const status = str(req.body.status) === 'Confirmed' ? 'Confirmed' : 'Requested';
    const { rows: inv } = await q('SELECT id, name FROM investors WHERE id = $1', [investorId]);
    if (!inv[0]) return res.status(404).json({ error: 'That investor is not on file.' });
    if ((await investorsOutOfScope(req, [investorId])).length)
      return res.status(403).json({
        error: `${inv[0].name} is not one of your investors. An administrator can enter it, `
          + 'or grant you that investor first.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: lock } = await client.query(
        'SELECT id, status FROM opportunities WHERE id = $1 FOR UPDATE', [req.params.id]);
      const o = lock[0];
      if (o.status !== 'Open') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `This deal is ${String(o.status).toLowerCase()}, not open.` });
      }
      const { rows: sum } = await client.query(
        `SELECT COALESCE(SUM(pct),0) AS taken FROM opportunity_commitments
          WHERE opportunity_id = $1 AND status IN ('Requested','Confirmed') AND investor_id <> $2`,
        [o.id, investorId]);
      const remaining = 100 - Number(sum[0].taken);
      if (pct > remaining + 1e-9) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: remaining <= 0 ? 'This deal is fully spoken for.'
            : `Only ${pctText(Math.max(0, remaining))} is still available.`,
          remaining_pct: Math.max(0, remaining) });
      }
      const floor = minimumTake(remaining);
      if (pct < floor - 1e-9) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: floor < MIN_COMMITMENT_PCT
            ? `Only ${pctText(remaining)} is left, and the last slice is taken whole — enter ${pctText(floor)}.`
            : `The smallest share is ${pctText(MIN_COMMITMENT_PCT)}.`,
          min_commitment_pct: floor });
      }
      const note = str(req.body.notes).trim().slice(0, 1000);
      const { rows } = await client.query(
        `INSERT INTO opportunity_commitments (opportunity_id, investor_id, pct, status, notes,
                                              entered_by, decided_at, decided_by)
         VALUES ($1,$2,$3,$4,$5,$6,
                 CASE WHEN $4 = 'Confirmed' THEN now() END,
                 CASE WHEN $4 = 'Confirmed' THEN $6::int END)
         ON CONFLICT (opportunity_id, investor_id) DO UPDATE
           SET pct = EXCLUDED.pct, status = EXCLUDED.status, notes = EXCLUDED.notes,
               entered_by = EXCLUDED.entered_by, requested_at = now(),
               decided_at = EXCLUDED.decided_at, decided_by = EXCLUDED.decided_by
         RETURNING *`,
        [o.id, investorId, pct, status, note, req.user.uid]);
      await client.query(
        `INSERT INTO opportunity_shares (opportunity_id, investor_id, shared_by)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [o.id, investorId, req.user.uid]);
      await client.query(
        'DELETE FROM opportunity_passes WHERE opportunity_id = $1 AND investor_id = $2',
        [o.id, investorId]);
      await client.query('COMMIT');
      await audit(req.user.uid, 'opportunity', o.id, 'update',
        `entered ${pctText(pct)} for ${inv[0].name} on their behalf (${status.toLowerCase()})`);
      res.status(201).json(rows[0]);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }));

/* ==================================================================== *
 * Lending one deal to a manager
 *
 * Administrators only. The manager works it like one of his own deals --
 * it appears on his list and in his count -- but funding, reopening and
 * deleting stay with whoever manages the entity it belongs to. Taking it
 * back is immediate: the next thing he opens is refused.
 * ==================================================================== */
router.post('/opportunities/:id/access', blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const userId = int(req.body.user_id);
    const { rows: u } = await q(
      "SELECT id, full_name, email FROM users WHERE id = $1 AND role = 'manager' AND is_active = TRUE",
      [userId]);
    if (!u[0]) return res.status(400).json({ error: 'Choose an active portfolio manager.' });
    await q(
      `INSERT INTO opportunity_access (opportunity_id, user_id, granted_by)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [int(req.params.id), userId, req.user.uid]);
    await audit(req.user.uid, 'opportunity', int(req.params.id), 'update',
      `lent this deal to ${u[0].full_name || u[0].email}`);
    res.json({ ok: true });
  }));

router.delete('/opportunities/:id/access/:userId', blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const { rows } = await q(
      `DELETE FROM opportunity_access WHERE opportunity_id = $1 AND user_id = $2
       RETURNING user_id`, [int(req.params.id), int(req.params.userId)]);
    if (!rows[0]) return res.status(404).json({ error: 'That manager had not been lent this deal.' });
    await audit(req.user.uid, 'opportunity', int(req.params.id), 'update',
      `took this deal back from manager ${int(req.params.userId)}`);
    res.json({ ok: true });
  }));

/** A manager confirms or declines a request. */
router.put('/opportunity-commitments/:id', blockInvestors, oppEdit, wrap(async (req, res) => {
  const decision = str(req.body.status);
  if (!['Confirmed', 'Declined'].includes(decision))
    return res.status(400).json({ error: 'Decision must be Confirmed or Declined' });
  const { rows: cur } = await q(
    'SELECT * FROM opportunity_commitments WHERE id = $1', [req.params.id]);
  if (!cur[0] || !(await oppVisible(req, cur[0].opportunity_id)))
    return res.status(404).json({ error: 'Not found' });

  const { rows } = await q(
    `UPDATE opportunity_commitments
        SET status = $1, decided_at = now(), decided_by = $2, notes = COALESCE(NULLIF($3,''), notes)
      WHERE id = $4 RETURNING *`,
    [decision, req.user.uid, str(req.body.notes), req.params.id]);
  await audit(req.user.uid, 'opportunity', cur[0].opportunity_id, 'update',
    `${decision.toLowerCase()} ${cur[0].pct}% for investor ${cur[0].investor_id}`);
  res.json(rows[0]);
}));

/**
 * Turn a closed deal into a real policy.
 *
 * Creates the policy and its insured, seeds the ledger with the purchase
 * price, and writes the cap table from the confirmed commitments — so the
 * book of record starts out matching what was actually agreed, with no
 * re-keying.
 */
router.post('/opportunities/:id/fund', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    const seen = await oppVisible(req, req.params.id);
    if (!seen) return res.status(404).json({ error: 'Opportunity not found' });
    /* Funding puts a policy into the deal's owner entity. A manager the
       deal was lent to does not manage that entity, so the step is left
       to whoever does. */
    if (seen.by_grant)
      return res.status(403).json({
        error: 'This deal belongs to another owner entity and was lent to you to work on. '
          + 'Funding puts the policy into that entity, so an administrator or its own manager '
          + 'does that step.' });
    const o = await loadOpportunity(req, req.params.id);
    if (o.policy_id) return res.status(409).json({ error: 'This opportunity has already been funded' });
    if (!str(o.policy_number) || !str(o.carrier_name))
      return res.status(400).json({ error: 'A policy number and carrier are needed before funding' });

    const insuredId = await resolveInsured({
      insured_last_name: o.insured_last_name, insured_first_name: o.insured_first_name,
      dob: o.insured_dob, gender: o.insured_gender, state: o.insured_state,
      le_months: o.le_months, le_provider: o.le_provider, le_date: o.le_date,
    });
    // A policy number is unique across the portfolio. The usual cause of a
    // collision is that the deal was keyed in by hand as well as posted as an
    // opportunity, and the right answer is to join the two records rather than
    // to create a second one or to refuse outright. So: say which policy it
    // is, and take `link` as the instruction to adopt it.
    const clash = await q(
      'SELECT id, carrier_name FROM policies WHERE lower(policy_number) = lower($1)',
      [str(o.policy_number)]);
    if (clash.rows.length && !req.body.link)
      return res.status(409).json({
        error: `Policy ${o.policy_number} is already in the portfolio (${
          clash.rows[0].carrier_name || 'no carrier'}). Link this opportunity to that policy, `
          + 'or change the policy number here first.',
        policy_id: clash.rows[0].id,
        can_link: true,
      });

    const acquired = date(req.body.acquisition_date) || o.expected_close || today();

    /* Adopting a policy that is already on the books. Nothing about the
       policy is rewritten — it is the record of what was actually bought,
       and an opportunity's asking price is what was hoped for. Only the
       confirmed allocations are carried across, and only where the policy
       does not already have that investor. */
    if (clash.rows.length) {
      const policyId = clash.rows[0].id;
      let linked = 0;
      for (const c of o.commitments.filter((x) => x.status === 'Confirmed')) {
        const ins = await q(
          `INSERT INTO policy_investors (policy_id, investor_id, pct, acquired_on, notes)
           VALUES ($1,$2,$3,$4,'From opportunity') ON CONFLICT DO NOTHING RETURNING id`,
          [policyId, c.investor_id, c.pct, acquired]);
        linked += ins.rows.length;
      }
      // Adopted, not created: this policy was in the portfolio before the
      // deal, so unwinding the deal must never delete it.
      await q(`UPDATE valuations SET policy_id = $1, opportunity_id = NULL, carried_from = $2
                WHERE opportunity_id = $2`, [policyId, req.params.id]);
      await q(`UPDATE le_reports SET policy_id = $1, opportunity_id = NULL, carried_from = $2
                WHERE opportunity_id = $2`, [policyId, req.params.id]);
      await q(`UPDATE opportunities
                  SET status = 'Funded', policy_id = $1, policy_created = FALSE,
                      updated_at = now()
                WHERE id = $2`, [policyId, req.params.id]);
      await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
        `linked to existing policy ${o.policy_number} with ${linked} allocation(s)`);
      return res.status(200).json({ policy_id: policyId, allocations: linked, linked: true });
    }

    // All of it or none of it: a half-funded deal — a policy with no
    // acquisition cost, or a cap table with no policy behind it — is worse
    // than a failure you can retry.
    const client = await pool.connect();
    let policyId; let policyNumber; let allocated = 0;
    try {
      await client.query('BEGIN');
      const { rows: pol } = await client.query(
        /* `documents_url` travels with it. The folder that held the
           medical records while the case was being priced is the same
           folder that holds them once it is owned, and a link that has
           to be pasted in a second time is a link that ends up missing
           from half the book. */
        `INSERT INTO policies (policy_number, carrier_name, product_type, face_amount,
                               insured_id, fund_id, status, premium_required, premium_mode,
                               acquisition_date, acquisition_cost, notes, documents_url,
                               issue_date, investor_url)
         VALUES ($1,$2,$3,$4,$5,$6,'Inforce',$7,'Annual',$8,$9,$10,$11,$12,$13)
         RETURNING id, policy_number`,
        [o.policy_number, o.carrier_name, o.product_type, o.face_amount, insuredId, o.fund_id,
         o.annual_premium, acquired, o.asking_price, o.notes, o.documents_url || null,
         o.issue_date || null, o.investor_url || null]);
      policyId = pol[0].id;
      policyNumber = pol[0].policy_number;

      if (Number(o.asking_price))
        await client.query(
          `INSERT INTO transactions (policy_id, txn_date, txn_type, amount, remarks, source)
           VALUES ($1,$2,'Acquisition Cost',$3,'Funded from opportunity','app')`,
          [policyId, acquired, o.asking_price]);

      /* The carrier values quoted in the deal become the policy's opening
         statement, so a newly funded policy is not blank until the next
         statement arrives — the servicing alerts have something to read on
         day one. Dated as quoted, not as funded: it is the carrier's figure
         on the carrier's date. */
      if (o.account_value != null || o.cash_surrender_value != null)
        await client.query(
          `INSERT INTO policy_values (policy_id, as_of_date, account_value,
                                      cash_surrender_value, death_benefit, notes)
           VALUES ($1,$2,$3,$4,$5,'Quoted on the opportunity')
           ON CONFLICT DO NOTHING`,
          [policyId, o.values_as_of || acquired, o.account_value,
           o.cash_surrender_value, o.face_amount]);

      for (const c of o.commitments.filter((x) => x.status === 'Confirmed')) {
        await client.query(
          `INSERT INTO policy_investors (policy_id, investor_id, pct, acquired_on, notes)
           VALUES ($1,$2,$3,$4,'From opportunity') ON CONFLICT DO NOTHING`,
          [policyId, c.investor_id, c.pct, acquired]);
        allocated++;
      }

      /* The pricing the deal was agreed on follows it onto the policy.
         `carried_from` keeps the opportunity it came from, so the trail
         from the price somebody said yes to and the policy that was
         bought is readable afterwards rather than inferred. */
      await client.query(
        `UPDATE valuations SET policy_id = $1, opportunity_id = NULL,
                               carried_from = $2
          WHERE opportunity_id = $2`, [policyId, req.params.id]);
      /* The life expectancy the deal was underwritten on is part of the
         policy's story for the same reason the price is. */
      await client.query(
        `UPDATE le_reports SET policy_id = $1, opportunity_id = NULL,
                               carried_from = $2
          WHERE opportunity_id = $2`, [policyId, req.params.id]);
      await client.query(
        `UPDATE opportunities
            SET status = 'Funded', policy_id = $1, policy_created = TRUE, updated_at = now()
          WHERE id = $2`, [policyId, req.params.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      if (e.code === '23505')
        return res.status(409).json({
          error: `Policy ${o.policy_number} was created by somebody else while this was `
            + 'being funded. Reload the opportunity and try again.' });
      throw e;
    } finally {
      client.release();
    }

    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `funded as policy ${policyNumber} with ${allocated} allocation(s)`);
    res.status(201).json({ policy_id: policyId, allocations: allocated });
  }));

/* ------------------------------------------------------------------ *
 * Sending a funded deal back to the list
 *
 * Deals come apart after they are marked funded. An investor who confirmed
 * a piece backs out, the money never moves, and the deal has to go back in
 * front of the other investors with that piece available again.
 *
 * The rule is that funding is undone, not papered over:
 *
 *   - the investors who are staying keep their confirmed positions, exactly
 *     as they were, at the same percentages;
 *   - the ones backing out are marked Withdrawn, which is what releases
 *     their share — `opportunity_taken` counts Requested and Confirmed and
 *     nothing else, so the remaining figure becomes honest by itself;
 *   - the policy that funding created is deleted, along with the
 *     acquisition cost and cap table written with it. There was no
 *     purchase, so a policy on the books claiming otherwise is worse than
 *     no record at all;
 *   - a policy that funding merely ADOPTED is left alone. It was in the
 *     portfolio before this deal and is not this deal's to delete.
 *
 * Nothing here is silent. What the delete would destroy is counted first
 * and returned to the caller, and once anything at all has happened to the
 * policy since funding — a premium paid, a document filed, a capital call
 * raised — the policy number has to be typed before it will proceed.
 * ------------------------------------------------------------------ */

/**
 * What funding put on the policy, and what has happened to it since.
 *
 * The two rows funding seeds itself — the acquisition cost and the carrier
 * values quoted in the deal — are not "activity": deleting them destroys
 * nothing that was not created by the funding being undone. Everything else
 * is somebody's later work, and is counted so it can be shown before it goes.
 */
/* The two rows funding seeds on the policy it creates. Discounted when
   the funding is being undone — deleting them destroys nothing that was
   not created by the act being reversed — and counted like anything else
   when the policy was entered by hand and never had a funding to undo. */
const SEEDED_TXN = "(t.txn_type = 'Acquisition Cost' "
  + "AND t.remarks = 'Funded from opportunity' AND t.source = 'app')";
const SEEDED_VALUE = "(v.notes = 'Quoted on the opportunity')";

/**
 * Everything hanging off a policy that would go if the policy went.
 *
 * Used before any offer to destroy one, so the warning names what is
 * actually at stake rather than saying "this cannot be undone" and
 * leaving the reader to imagine the rest.
 */
async function policyActivity(policyId, { discountSeeded = false } = {}) {
  const base = {
    policy_id: policyId || null,
    policy_number: '',
    carrier_name: '',
    allocations: 0,
    transactions_since: 0,
    paid_since: 0,
    values_since: 0,
    documents: 0,
    capital_call_items: 0,
    reminders: 0,
    premium_streams: 0,
    agreements: 0,
  };
  if (!policyId) return { ...base, activity: 0 };
  const txnCut = discountSeeded ? `AND NOT ${SEEDED_TXN}` : '';
  const valCut = discountSeeded ? `AND NOT ${SEEDED_VALUE}` : '';

  const { rows } = await q(
    `SELECT p.policy_number, p.carrier_name,
       (SELECT COUNT(*)::int FROM policy_investors a WHERE a.policy_id = p.id) AS allocations,
       (SELECT COUNT(*)::int FROM transactions t WHERE t.policy_id = p.id ${txnCut})
                                                                    AS transactions_since,
       (SELECT COALESCE(SUM(ABS(t.amount)), 0) FROM transactions t
         WHERE t.policy_id = p.id ${txnCut})                        AS paid_since,
       (SELECT COUNT(*)::int FROM policy_values v WHERE v.policy_id = p.id ${valCut})
                                                                    AS values_since,
       (SELECT COUNT(*)::int FROM documents d        WHERE d.policy_id = p.id) AS documents,
       (SELECT COUNT(*)::int FROM capital_call_items c WHERE c.policy_id = p.id) AS capital_call_items,
       (SELECT COUNT(*)::int FROM policy_reminders r WHERE r.policy_id = p.id) AS reminders,
       (SELECT COUNT(*)::int FROM premium_streams s  WHERE s.policy_id = p.id) AS premium_streams,
       (SELECT COUNT(*)::int FROM agreements g       WHERE g.policy_id = p.id) AS agreements
     FROM policies p WHERE p.id = $1`, [policyId]);

  if (!rows[0]) return { ...base, policy_id: null, activity: 0, missing: true };
  const t = { ...base, ...rows[0] };
  for (const k of ['allocations', 'transactions_since', 'values_since', 'documents',
    'capital_call_items', 'reminders', 'premium_streams', 'agreements'])
    t[k] = Number(t[k]) || 0;
  t.paid_since = Number(t.paid_since) || 0;
  /* The cap table is not counted as activity by either caller: it is the
     thing being rewritten, not collateral damage. */
  t.activity = t.transactions_since + t.values_since + t.documents
    + t.capital_call_items + t.reminders + t.premium_streams + t.agreements;
  return t;
}

async function reopenTally(o) {
  const t = await policyActivity(o.policy_id, { discountSeeded: true });
  return { ...t, policy_id: o.policy_id || null, policy_created: !!o.policy_created };
}

/** English for what is about to be destroyed, in the order it matters. */
function reopenLosses(t) {
  const bits = [];
  const n = (c, one, many) => (c === 1 ? `1 ${one}` : `${c} ${many || `${one}s`}`);
  if (t.transactions_since) bits.push(n(t.transactions_since, 'transaction'));
  if (t.values_since) bits.push(n(t.values_since, 'value snapshot'));
  if (t.documents) bits.push(n(t.documents, 'document'));
  if (t.premium_streams) bits.push(n(t.premium_streams, 'premium schedule'));
  if (t.reminders) bits.push(n(t.reminders, 'reminder'));
  if (t.capital_call_items) bits.push(n(t.capital_call_items, 'capital call line'));
  if (t.agreements) bits.push(n(t.agreements, 'agreement'));
  return bits;
}

/**
 * What sending this back would cost, before anybody commits to it.
 *
 * The dialog needs the tally to write its warning, and the warning has to
 * come from the same query the endpoint enforces on — otherwise the screen
 * and the server can disagree about what is at stake.
 */
router.get('/opportunities/:id/reopen-check', blockInvestors, adminOrManager,
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const o = await loadOpportunity(req, req.params.id);
    const funds = oppFundScope(req);
    if (funds && !funds.includes(o.fund_id))
      return res.status(403).json({ error: 'That owner entity is not one of yours' });
    const t = await reopenTally(o);
    res.json({
      status: o.status,
      can_reopen: o.status === 'Funded',
      unwinds_policy: t.policy_created && !!t.policy_id,
      needs_confirm: t.policy_created && !!t.policy_id && t.activity > 0,
      losses: reopenLosses(t),
      taken_pct: o.taken_pct,
      remaining_pct: o.remaining_pct,
      ...t,
    });
  }));

/**
 * Put a funded opportunity back on the list.
 *
 * Admins and portfolio managers only, and a manager only within their own
 * entities — the same reach that funded it in the first place.
 */
router.post('/opportunities/:id/reopen', blockInvestors, adminOrManager,
  wrap(async (req, res) => {
    if (!(await oppVisible(req, req.params.id)))
      return res.status(404).json({ error: 'Opportunity not found' });
    const o = await loadOpportunity(req, req.params.id);
    const funds = oppFundScope(req);
    if (funds && !funds.includes(o.fund_id))
      return res.status(403).json({ error: 'That owner entity is not one of yours' });
    if (o.status !== 'Funded')
      return res.status(409).json({
        error: 'Only a funded opportunity can be sent back to the list.' });

    /* Who is leaving. A live commitment is one that is still holding space —
       Requested or Confirmed. Anything else has already been released and
       cannot be withdrawn twice. */
    const live = (o.commitments || []).filter((c) => ['Requested', 'Confirmed'].includes(c.status));
    const asked = [...new Set([].concat(req.body?.backing_out || [])
      .map((x) => int(x)).filter(Boolean))];
    const leaving = live.filter((c) => asked.includes(Number(c.investor_id)));
    const unknown = asked.filter((id) => !live.some((c) => Number(c.investor_id) === id));
    if (unknown.length)
      return res.status(400).json({
        error: 'One of the investors selected has no live commitment on this opportunity. '
          + 'Reload the page and try again.' });

    const t = await reopenTally(o);
    const unwind = t.policy_created && !!t.policy_id;

    // Typed confirmation, but only when the delete would take somebody's
    // later work with it. Undoing a funding that nothing has happened to
    // yet destroys nothing, and should not demand a ceremony.
    if (unwind && t.activity > 0 && str(req.body?.confirm) !== str(t.policy_number))
      return res.status(409).json({
        error: `Policy ${t.policy_number} has picked up ${reopenLosses(t).join(', ')} since it `
          + 'was funded. Type the policy number to confirm that going back to the list '
          + 'should destroy that record too.',
        needs_confirm: true,
        losses: reopenLosses(t),
        policy_number: t.policy_number,
      });

    const freed = leaving.reduce((s, c) => s + Number(c.pct), 0);
    const closes = date(req.body?.offer_closes_on);
    const note = str(req.body?.notes);

    const client = await pool.connect();
    let insuredCleared = false;
    try {
      await client.query('BEGIN');

      for (const c of leaving)
        await client.query(
          `UPDATE opportunity_commitments
              SET status = 'Withdrawn', decided_at = now(), decided_by = $1,
                  notes = COALESCE(NULLIF($2,''), notes)
            WHERE id = $3`, [req.user.uid, note, c.id]);

      if (unwind) {
        /* The insured was created by this funding and belongs to a person
           whose policy is not ours. Once the policy goes, an insured with
           nothing left pointing at it should not stay in the directory —
           that is the whole reason an opportunity holds its insured on its
           own row rather than in `insureds`. */
        const { rows: pol } = await client.query(
          'SELECT insured_id FROM policies WHERE id = $1', [o.policy_id]);
        await client.query('DELETE FROM policies WHERE id = $1', [o.policy_id]);
        const insuredId = pol[0]?.insured_id;
        if (insuredId) {
          const { rowCount } = await client.query(
            `DELETE FROM insureds i WHERE i.id = $1
               AND NOT EXISTS (SELECT 1 FROM policies p WHERE p.insured_id = i.id)
               AND NOT EXISTS (SELECT 1 FROM policy_insureds pi WHERE pi.insured_id = i.id)`,
            [insuredId]);
          insuredCleared = rowCount > 0;
        }
      }

      /* The price goes back where it came from.
         A valuation that followed this deal onto the policy is the deal's
         pricing, and the deal is on the list again — so it returns to the
         opportunity, and `carried_from` is cleared because it is no longer
         somewhere it was carried to. A valuation filed against the policy
         by hand is untouched: it was never this deal's. */
      await client.query(
        `UPDATE valuations
            SET opportunity_id = carried_from, policy_id = NULL, carried_from = NULL
          WHERE carried_from = $1`, [req.params.id]);
      await client.query(
        `UPDATE le_reports
            SET opportunity_id = carried_from, policy_id = NULL, carried_from = NULL
          WHERE carried_from = $1`, [req.params.id]);
      await client.query(
        `UPDATE opportunities
            SET status = 'Open', policy_id = NULL, policy_created = FALSE,
                offer_closes_on = COALESCE($1::date, offer_closes_on),
                updated_at = now()
          WHERE id = $2`, [closes, req.params.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    await audit(req.user.uid, 'opportunity', Number(req.params.id), 'update',
      `sent back to the list · ${leaving.length} investor(s) withdrawn releasing ${freed}% · `
      + (unwind
        ? `policy ${t.policy_number} unwound (${t.allocations} allocation(s), `
          + `${reopenLosses(t).join(', ') || 'nothing else'} destroyed`
          + `${insuredCleared ? ', insured removed' : ''})`
        : `policy ${t.policy_number || 'none'} kept — it was adopted, not created here`));

    const after = await loadOpportunity(req, req.params.id);
    res.json({
      ok: true,
      withdrew: leaving.length,
      freed_pct: freed,
      remaining_pct: after.remaining_pct,
      unwound: unwind,
      policy_number: t.policy_number,
      policy_kept: !unwind && !!t.policy_id,
      destroyed: unwind ? reopenLosses(t) : [],
    });
  }));

/* ------------------------------------------------------------------ *
 * Offering a policy that was never an opportunity
 *
 * Not every deal starts on the Opportunities tab. A policy keyed straight
 * into the portfolio has no opportunity behind it to send back, and when
 * one of its investors backs out there is still a share to place and no
 * screen to place it from.
 *
 * So this builds the opportunity the deal never had. Everything the
 * one-pager needs is already on the policy — carrier, face, the insured,
 * the premium, what was paid for it — and copying it across by hand is
 * how a price ends up transcribed wrong on the page an investor reads.
 *
 * The investors who are staying are carried over as confirmed
 * commitments at the percentages they already hold, which is what makes
 * the remaining figure honest: an offer that says 100% available when
 * three quarters of it is spoken for is worse than no offer at all.
 *
 * What happens to the policy is asked rather than assumed. Undoing a
 * funding is unambiguous — the app created that policy and the purchase
 * never completed. This is not: a policy entered by hand is a primary
 * record, and whether the whole purchase is collapsing or one investor
 * is simply leaving is a fact only the person doing it knows. It stays
 * by default, and removing it demands the same typed confirmation that
 * deleting a policy anywhere else does.
 * ------------------------------------------------------------------ */

/** What the offer would carry across, and what removing the policy would cost. */
router.get('/policies/:id/offer-check', blockInvestors, adminOrManager, inPolicyScope('id'),
  wrap(async (req, res) => {
    const { rows } = await q(
      `SELECT p.*, f.code AS fund_code,
              i.first_name AS insured_first, i.last_name AS insured_last, i.dob AS insured_dob
         FROM policies p
         LEFT JOIN funds f ON f.id = p.fund_id
         LEFT JOIN insureds i ON i.id = p.insured_id
        WHERE p.id = $1`, [req.params.id]);
    const p = rows[0];
    if (!p) return res.status(404).json({ error: 'Policy not found' });

    const owners = await q(
      `SELECT a.investor_id, a.pct, inv.name
         FROM policy_investors a JOIN investors inv ON inv.id = a.investor_id
        WHERE a.policy_id = $1 ORDER BY a.pct DESC, inv.name`, [req.params.id]);
    const t = await policyActivity(Number(req.params.id));
    /* An offer already on the table for this policy. Two live offers for
       one policy is how the same share gets promised twice. */
    const open = await q(
      `SELECT id, status FROM opportunities
        WHERE lower(policy_number) = lower($1) AND status IN ('Open','Closed')
        ORDER BY id DESC LIMIT 1`, [str(p.policy_number)]);

    const held = owners.rows.reduce((s, o) => s + Number(o.pct), 0);
    res.json({
      policy_id: p.id,
      policy_number: p.policy_number,
      carrier_name: p.carrier_name,
      insured: [p.insured_last, p.insured_first].filter(Boolean).join(', '),
      fund_code: p.fund_code,
      asking_price: p.acquisition_cost,
      annual_premium: p.premium_required,
      face_amount: p.face_amount,
      owners: owners.rows.map((o) => ({ ...o, pct: Number(o.pct) })),
      held_pct: held,
      unheld_pct: Math.max(0, 100 - held),
      existing_offer: open.rows[0] || null,
      losses: reopenLosses(t),
      activity: t.activity,
      paid_since: t.paid_since,
      needs_confirm: t.activity > 0,
    });
  }));

/**
 * Build the opportunity this policy never had, and put the freed share on it.
 */
router.post('/policies/:id/offer', blockInvestors, adminOrManager, inPolicyScope('id'),
  wrap(async (req, res) => {
    const { rows } = await q(
      `SELECT p.*, i.first_name AS ins_first, i.last_name AS ins_last, i.dob AS ins_dob,
              i.gender AS ins_gender, i.state AS ins_state, i.le_months AS ins_le,
              i.le_provider AS ins_le_provider, i.le_date AS ins_le_date
         FROM policies p LEFT JOIN insureds i ON i.id = p.insured_id
        WHERE p.id = $1`, [req.params.id]);
    const p = rows[0];
    if (!p) return res.status(404).json({ error: 'Policy not found' });

    const dup = await q(
      `SELECT id FROM opportunities
        WHERE lower(policy_number) = lower($1) AND status IN ('Open','Closed') LIMIT 1`,
      [str(p.policy_number)]);
    if (dup.rows[0] && !req.body?.anyway)
      return res.status(409).json({
        error: `Policy ${p.policy_number} is already on the Opportunities list. Take the `
          + 'share off that offer rather than starting a second one for the same policy.',
        opportunity_id: dup.rows[0].id,
      });

    const owners = await q(
      `SELECT a.investor_id, a.pct FROM policy_investors a WHERE a.policy_id = $1`,
      [req.params.id]);
    const asked = [...new Set([].concat(req.body?.backing_out || [])
      .map((x) => int(x)).filter(Boolean))];
    const unknown = asked.filter((id) => !owners.rows.some((o) => Number(o.investor_id) === id));
    if (unknown.length)
      return res.status(400).json({
        error: 'One of the investors selected does not hold a piece of this policy. '
          + 'Reload the page and try again.' });

    const leaving = owners.rows.filter((o) => asked.includes(Number(o.investor_id)));
    const staying = owners.rows.filter((o) => !asked.includes(Number(o.investor_id)));
    const freed = leaving.reduce((s, o) => s + Number(o.pct), 0);

    const remove = !!req.body?.remove_policy;
    const t = await policyActivity(Number(req.params.id));
    if (remove && t.activity > 0 && str(req.body?.confirm) !== str(p.policy_number))
      return res.status(409).json({
        error: `Policy ${p.policy_number} carries ${reopenLosses(t).join(', ')}. Type the `
          + 'policy number to confirm that taking it out of the portfolio should '
          + 'destroy that record too.',
        needs_confirm: true,
        losses: reopenLosses(t),
        policy_number: p.policy_number,
      });

    /* The carrier's latest word on what the policy is worth, so the offer
       does not go out with the values column blank. */
    const val = await q(
      `SELECT as_of_date, account_value, cash_surrender_value FROM policy_values
        WHERE policy_id = $1 ORDER BY as_of_date DESC LIMIT 1`, [req.params.id]);
    const v = val.rows[0] || {};

    const price = num(req.body?.asking_price);
    const client = await pool.connect();
    let oppId; let insuredCleared = false;
    try {
      await client.query('BEGIN');
      const { rows: made } = await client.query(
        `INSERT INTO opportunities
           (policy_number, carrier_name, product_type, face_amount,
            insured_last_name, insured_first_name, insured_dob, insured_gender, insured_state,
            le_months, le_provider, le_date,
            asking_price, annual_premium, expected_close, offer_closes_on,
            account_value, cash_surrender_value, values_as_of,
            fund_id, status, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
                 'Open',$21,$22)
         RETURNING id`,
        [p.policy_number, p.carrier_name, p.product_type, p.face_amount,
         str(p.ins_last), str(p.ins_first), p.ins_dob, p.ins_gender, p.ins_state,
         p.ins_le, str(p.ins_le_provider), p.ins_le_date,
         price === null ? p.acquisition_cost : price, p.premium_required,
         date(req.body?.expected_close), date(req.body?.offer_closes_on),
         v.account_value ?? null, v.cash_surrender_value ?? null, v.as_of_date ?? null,
         p.fund_id, str(req.body?.notes), req.user.uid]);
      oppId = made[0].id;

      /* Everyone who was on the cap table can see it: those staying are in
         it already, and the one leaving is being shown the thing they just
         stepped out of, which they plainly know exists. */
      for (const o of owners.rows)
        await client.query(
          `INSERT INTO opportunity_shares (opportunity_id, investor_id, shared_by)
           VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [oppId, o.investor_id, req.user.uid]);

      for (const o of staying)
        await client.query(
          `INSERT INTO opportunity_commitments
             (opportunity_id, investor_id, pct, status, decided_at, decided_by, notes)
           VALUES ($1,$2,$3,'Confirmed',now(),$4,'Carried over from the policy')`,
          [oppId, o.investor_id, o.pct, req.user.uid]);

      /* The ones leaving are recorded as Withdrawn rather than left out.
         Withdrawn holds no space, so the share reads as available — and
         the offer still says who was in it and stepped away. */
      for (const o of leaving)
        await client.query(
          `INSERT INTO opportunity_commitments
             (opportunity_id, investor_id, pct, status, decided_at, decided_by, notes)
           VALUES ($1,$2,$3,'Withdrawn',now(),$4,$5)`,
          [oppId, o.investor_id, o.pct, req.user.uid,
           str(req.body?.notes) || 'Backed out after the policy was entered']);

      if (remove) {
        await client.query('DELETE FROM policies WHERE id = $1', [req.params.id]);
        if (p.insured_id) {
          const { rowCount } = await client.query(
            `DELETE FROM insureds i WHERE i.id = $1
               AND NOT EXISTS (SELECT 1 FROM policies pp WHERE pp.insured_id = i.id)
               AND NOT EXISTS (SELECT 1 FROM policy_insureds pi WHERE pi.insured_id = i.id)`,
            [p.insured_id]);
          insuredCleared = rowCount > 0;
        }
      } else if (leaving.length) {
        /* The policy stays, so the cap table has to stop claiming the
           investor who left still owns a piece of it. */
        await client.query(
          `DELETE FROM policy_investors
            WHERE policy_id = $1 AND investor_id = ANY($2::int[])`,
          [req.params.id, leaving.map((o) => o.investor_id)]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      if (e.code === '23505')
        return res.status(409).json({
          error: 'An offer for this policy was created by somebody else a moment ago. '
            + 'Reload and look at the Opportunities list.' });
      throw e;
    } finally {
      client.release();
    }

    await audit(req.user.uid, 'opportunity', oppId, 'create',
      `offered from policy ${p.policy_number} · ${staying.length} holder(s) carried over · `
      + `${leaving.length} backed out releasing ${freed}% · `
      + (remove
        ? `policy removed from the portfolio (${reopenLosses(t).join(', ') || 'nothing else'} `
          + `destroyed${insuredCleared ? ', insured removed' : ''})`
        : 'policy kept on the books'));

    const after = await loadOpportunity(req, oppId);
    res.status(201).json({
      ok: true,
      opportunity_id: oppId,
      carried: staying.length,
      withdrew: leaving.length,
      freed_pct: freed,
      remaining_pct: after.remaining_pct,
      policy_removed: remove,
      destroyed: remove ? reopenLosses(t) : [],
    });
  }));

/* ------------------------------------------------------------------ *
 * Valuations, and what they were run against
 *
 * The desk prices a policy before there is anything to attach the price
 * to as often as after. So the link is makeable from either end and in
 * either order: from the list of runs, or from the policy or the
 * opportunity itself.
 *
 * The run stays where it belongs — in the valuation service, with its
 * inputs and its workbook. What is kept here is the headline and the
 * link, refreshed from that service whenever the list is read, so a run
 * priced five minutes ago is attachable without anybody syncing anything
 * by hand.
 * ------------------------------------------------------------------ */

/** The headline of every run the valuation service holds. */
async function fetchRuns() {
  const target = String(process.env.VALUATION_URL || '').replace(/\/+$/, '');
  if (!target) return null;
  const user = process.env.VALUATION_USER;
  const headers = user
    ? { Authorization: `Basic ${Buffer.from(`${user}:${process.env.VALUATION_PASSWORD || ''}`)
      .toString('base64')}` }
    : {};
  try {
    const res = await fetch(`${target}/api/valuations`,
      { headers, signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    const body = await res.json();
    return Array.isArray(body?.valuations) ? body.valuations : null;
  } catch {
    /* The service being down is not a reason to fail the screen: what is
       already known is still worth showing, and it says so. */
    return null;
  }
}

/**
 * Bring the local record of what has been run up to date.
 *
 * Inserts what is new and refreshes the headline of what is not. The
 * attachment is never touched — that is this application's own fact, and
 * the valuation service has no opinion about it.
 */
async function syncRuns() {
  const runs = await fetchRuns();
  if (!runs) return { synced: false, added: 0 };
  let added = 0;
  for (const r of runs) {
    if (!str(r.job)) continue;
    const { rows } = await q(
      `INSERT INTO valuations (job, ran_at, ran_by, case_name, insured, face, price, irr,
                               mode, target, mean_le, seen_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
       ON CONFLICT (job) DO UPDATE SET
         ran_at = COALESCE(EXCLUDED.ran_at, valuations.ran_at),
         ran_by = CASE WHEN EXCLUDED.ran_by <> '' THEN EXCLUDED.ran_by ELSE valuations.ran_by END,
         case_name = EXCLUDED.case_name, insured = EXCLUDED.insured,
         face = EXCLUDED.face, price = EXCLUDED.price, irr = EXCLUDED.irr,
         mode = EXCLUDED.mode, target = EXCLUDED.target, mean_le = EXCLUDED.mean_le,
         seen_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [str(r.job), r.ts || null, str(r.who), str(r.name), str(r.insured),
       num(r.face), num(r.price), num(r.irr), str(r.mode), num(r.value), num(r.mean_le)]);
    if (rows[0]?.inserted) added++;
  }
  return { synced: true, added };
}

/* What a manager may see. A run attached to something is scoped by the
   entity of the thing it is attached to; an unattached run belongs to
   nobody yet, so anybody who may attach one may see it. */
const VALUATION_SELECT = `
  SELECT v.*, p.policy_number, p.carrier_name,
         o.policy_number AS opp_policy_number, o.insured_last_name AS opp_insured,
         COALESCE(p.fund_id, o.fund_id) AS fund_id,
         COALESCE(pf.code, of_.code)    AS fund_code,
         u.full_name AS attached_by_name
    FROM valuations v
    LEFT JOIN policies p       ON p.id = v.policy_id
    LEFT JOIN opportunities o  ON o.id = v.opportunity_id
    LEFT JOIN funds pf         ON pf.id = p.fund_id
    LEFT JOIN funds of_        ON of_.id = o.fund_id
    LEFT JOIN users u          ON u.id = v.attached_by`;

const valuationScope = (req) => {
  const funds = fundScope(req);
  return funds
    ? { where: 'AND (COALESCE(p.fund_id, o.fund_id) IS NULL '
        + 'OR COALESCE(p.fund_id, o.fund_id) = ANY($1))', params: [funds] }
    : { where: '', params: [] };
};

router.get('/valuations', blockInvestors, requireRole('admin', 'editor', 'manager'),
  wrap(async (req, res) => {
    const sync = await syncRuns();
    const { where, params } = valuationScope(req);
    const { rows } = await q(
      `${VALUATION_SELECT} WHERE TRUE ${where} ORDER BY v.ran_at DESC NULLS LAST, v.id DESC`,
      params);
    res.json({
      /* Said plainly rather than left to be inferred from a short list:
         a screen that quietly shows yesterday's runs is worse than one
         that admits it could not reach the service. */
      live: sync.synced,
      note: sync.synced ? '' : 'The valuation service could not be reached, so this list '
        + 'is what was known at the last successful read.',
      valuations: rows,
    });
  }));

/**
 * Attach a run to a policy or an opportunity, or take it off one.
 *
 * An empty body detaches. Only one end is ever set; naming both is a
 * mistake worth refusing rather than resolving.
 */
router.put('/valuations/:job', blockInvestors, requireRole('admin', 'editor', 'manager'),
  wrap(async (req, res) => {
    const job = str(req.params.job);
    const { rows: cur } = await q('SELECT * FROM valuations WHERE job = $1', [job]);
    if (!cur[0]) {
      await syncRuns();
      const { rows: again } = await q('SELECT * FROM valuations WHERE job = $1', [job]);
      if (!again[0]) return res.status(404).json({ error: 'That valuation is not on file' });
      cur[0] = again[0];
    }

    const policyId = int(req.body?.policy_id);
    const oppId = int(req.body?.opportunity_id);
    if (policyId && oppId)
      return res.status(400).json({
        error: 'A valuation belongs to one thing or the other, not both.' });

    if (policyId && !(await assertPolicyInScope(req, policyId)))
      return res.status(404).json({ error: 'Policy not found' });
    if (oppId && !(await oppVisible(req, oppId)))
      return res.status(404).json({ error: 'Opportunity not found' });

    const { rows } = await q(
      /* Every placeholder cast: a CASE whose branches are a parameter and
         a bare NULL gives the planner nothing to infer a type from, and
         it refuses the statement rather than guessing. */
      `UPDATE valuations
          SET policy_id = $1::int, opportunity_id = $2::int,
              attached_by = CASE WHEN $1::int IS NULL AND $2::int IS NULL
                                 THEN NULL ELSE $3::int END,
              attached_at = CASE WHEN $1::int IS NULL AND $2::int IS NULL
                                 THEN NULL ELSE now() END
        WHERE job = $4 RETURNING *`,
      [policyId || null, oppId || null, req.user.uid, job]);

    await audit(req.user.uid, 'valuation', rows[0].id, 'update',
      policyId ? `attached to policy ${policyId}`
        : oppId ? `attached to opportunity ${oppId}`
          : 'detached');
    res.json(rows[0]);
  }));

/** The runs attached to one record, for its own page. */
export async function valuationsFor(kind, id) {
  const col = kind === 'policy' ? 'v.policy_id' : 'v.opportunity_id';
  const { rows } = await q(
    `${VALUATION_SELECT} WHERE ${col} = $1 ORDER BY v.ran_at DESC NULLS LAST, v.id DESC`, [id]);
  return rows;
}


/* ------------------------------------------------------------------ *
 * Life-expectancy reports
 *
 * Medical records go to the report service; a Medical Summary &
 * Estimated Life-Expectancy Analysis comes back. What is kept here is
 * the headline -- initials, age, the central estimate, the range, the
 * confidence -- and never the report itself. The service purges its own
 * copy after a day; the PDF is fetched through this application while
 * that copy exists.
 *
 * Administrators only, on both counts that matter: the input is somebody
 * else's medical file and each run costs real money on the far side.
 * ------------------------------------------------------------------ */

const LE_SELECT = `
  SELECT r.*, p.policy_number, p.carrier_name,
         o.policy_number AS opp_policy_number, o.insured_last_name AS opp_insured,
         u.full_name AS ran_by_name, a.full_name AS attached_by_name
    FROM le_reports r
    LEFT JOIN policies p      ON p.id = r.policy_id
    LEFT JOIN opportunities o ON o.id = r.opportunity_id
    LEFT JOIN users u         ON u.id = r.ran_by
    LEFT JOIN users a         ON a.id = r.attached_by`;

/**
 * Bring one row up to date with the service.
 *
 * Called whenever a row is read and is not finished. A poll that cannot
 * reach the service returns null and the row keeps what it last knew --
 * a screen that blanks a running case because the network hiccuped is
 * worse than one showing a slightly stale stage.
 */
async function refreshLeReport(row) {
  if (!leRunning(row.status)) return row;
  const state = await caseStatus(row.case_id);
  if (!state) return row;

  /* The service's own progress messages, passed through live and never
     written down. They are the most useful thing it says while it works
     -- "scanned document detected, running OCR", "OCR pages 41-60 of
     240" -- and without them a case that is busy for twenty minutes is
     indistinguishable from one that has died. They carry page counts and
     character counts, no filenames and nothing about the person. */
  const live = Array.isArray(state.log)
    ? state.log.slice(-40).map((l) => ({ t: str(l?.t).slice(11, 19), msg: str(l?.msg).slice(0, 300) }))
    : [];

  const status = String(state.status || row.status);
  if (status === 'expired') {
    /* The service has forgotten it. If it finished, the headline here is
       still the answer and only the PDF is gone; if it never finished,
       the case died with it and says so. */
    const { rows } = await q(
      `UPDATE le_reports SET status = CASE WHEN central_years IS NOT NULL THEN 'done'
                                           ELSE 'expired' END,
              error = CASE WHEN central_years IS NOT NULL THEN ''
                           ELSE 'The report service purged this case before it finished.' END
        WHERE id = $1 RETURNING *`, [row.id]);
    return { ...row, ...rows[0], log: live };
  }

  if (status !== 'done') {
    const { rows } = await q(
      'UPDATE le_reports SET status = $1, error = $2 WHERE id = $3 RETURNING *',
      [status, str(state.error).slice(0, 600), row.id]);
    return { ...row, ...rows[0], log: live };
  }

  const h = headline(state);
  const { rows } = await q(
    `UPDATE le_reports
        SET status = 'done', error = '', finished_at = COALESCE(finished_at, now()),
            initials = $1, sex = $2, age = $3, one_liner = $4,
            central_years = $5, range_low_years = $6, range_high_years = $7,
            le_path = $8, confidence = $9, pages = $10, ocr_used = $11
      WHERE id = $12 RETURNING *`,
    [h.initials, h.sex, h.age, h.one_liner, h.central_years, h.range_low_years,
     h.range_high_years, h.path, h.confidence, h.pages, h.ocr_used, row.id]);
  return { ...row, ...rows[0], log: live };
}

/** Refresh whatever is still running, then hand the list back. */
async function withFreshStatus(rows) {
  const out = [];
  for (const r of rows) out.push(await refreshLeReport(r));
  return out;
}

/**
 * Hand the records over and open a case.
 *
 * Exported because the multipart route lives in server.js with the other
 * uploads; everything it does afterwards is here with the rest of the
 * table.
 */
export async function startLeReport(req, res) {
  const list = req.files?.files || [];
  if (!list.length) return res.status(400).json({ error: 'No records uploaded' });

  const { caseId, status } = await createCase(list, {
    mode: str(req.body?.mode) === 'summary' ? 'summary' : 'full',
    initials: str(req.body?.initials).slice(0, 12),
  });

  const { rows } = await q(
    `INSERT INTO le_reports (case_id, status, mode, ran_by, initials)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [caseId, status, str(req.body?.mode) === 'summary' ? 'summary' : 'full',
     req.user.uid, str(req.body?.initials).slice(0, 12)]);

  /* The filenames go on the record and the contents emphatically do not --
     the same rule the document reader follows. */
  await audit(req.user.uid, 'le_report', rows[0].id, 'create',
    `sent ${list.length} record file(s) for a life-expectancy report: `
    + `${list.map((f) => f.originalname).join(', ')} · ${describeOrigin(req)}`);

  /* Attach it to whatever it was run from, if anything, in the same
     breath -- so a report started from a deal is that deal's from the
     first poll rather than after somebody remembers. */
  const oppId = int(req.body?.opportunity_id);
  const polId = int(req.body?.policy_id);
  if (oppId && await oppVisible(req, oppId))
    await q('UPDATE le_reports SET opportunity_id = $1, attached_by = $2, attached_at = now() '
      + 'WHERE id = $3', [oppId, req.user.uid, rows[0].id]);
  else if (polId && await assertPolicyInScope(req, polId))
    await q('UPDATE le_reports SET policy_id = $1, attached_by = $2, attached_at = now() '
      + 'WHERE id = $3', [polId, req.user.uid, rows[0].id]);

  const { rows: back } = await q(`${LE_SELECT} WHERE r.id = $1`, [rows[0].id]);
  res.status(201).json(back[0]);
}

/**
 * Who may work with life-expectancy reports.
 *
 * Administrators inherently; anybody else only if an administrator has
 * granted it by name in Settings. A role check would be the wrong shape,
 * the same way it is for Policy Valuation: one manager runs the medical
 * files and another has no business in them, and that is a decision about
 * people rather than about ranks.
 *
 * `canLe` is recomputed from the account on every request, so withdrawing
 * a grant applies on the next click rather than at the end of a session.
 * Investors never hold it whatever the column says -- the door says so
 * again here rather than trusting the column, because this is the screen
 * that carries somebody's oncology summary.
 *
 * Exported because the upload route lives in server.js with the other
 * multipart handlers.
 */
export const mayLe = (req, res, next) => {
  if (req.user?.canLe && req.user.role !== 'investor') return next();
  res.status(403).json({ error: 'LE reports have to be granted to an account. '
    + 'An administrator can do that from Settings.' });
};

/**
 * Whose cases these are.
 *
 * An administrator sees the whole book, because somebody has to: cases
 * cost money, they carry PHI, and a case nobody can see is a case nobody
 * can delete. Everybody else sees only what they themselves ran.
 *
 * The reason is not tidiness. A life-expectancy report is a reading of a
 * named person's medical file, and a grant that hands one manager the
 * tool should not also hand them every other manager's cases and every
 * insured the desk has ever looked at. The grant is permission to run
 * reports, not permission to read the firm's medical files.
 *
 * Returns a fragment and its parameter so the same rule can be dropped
 * into a list query and a single-row lookup without either restating it.
 */
const leMine = (req) => (req.user?.role === 'admin'
  ? { sql: '', args: [] }
  : { sql: 'r.ran_by = $MINE', args: [req.user.uid] });

/* A case somebody else ran is not hidden, it is absent -- 404 rather
   than 403, so the list and the address agree with each other and
   neither confirms that a case exists. */
const LE_NOT_YOURS = { error: 'That report is not on file' };

router.get('/le-reports', blockInvestors, mayLe, wrap(async (req, res) => {
  const mine = leMine(req);
  const { rows } = await q(
    `${LE_SELECT} ${mine.sql ? `WHERE ${mine.sql.replace('$MINE', '$1')}` : ''}
      ORDER BY r.ran_at DESC, r.id DESC LIMIT 200`, mine.args);
  res.json({ configured: leConfigured(), reports: await withFreshStatus(rows),
    /* So the screen can say whose list this is rather than leaving a
       manager wondering where the desk's other cases went. */
    scope: req.user.role === 'admin' ? 'all' : 'mine' });
}));

/** One case, always with a fresh reading of where it has got to. */
router.get('/le-reports/:id', blockInvestors, mayLe, wrap(async (req, res) => {
  const mine = leMine(req);
  const { rows } = await q(
    `${LE_SELECT} WHERE r.id = $1${mine.sql ? ` AND ${mine.sql.replace('$MINE', '$2')}` : ''}`,
    [int(req.params.id), ...mine.args]);
  if (!rows[0]) return res.status(404).json(LE_NOT_YOURS);
  res.json(await refreshLeReport(rows[0]));
}));

/**
 * The report itself, while the service still holds it.
 *
 * Streamed through rather than stored: this application never writes a
 * medical summary down, and the access key never leaves the server.
 */
router.get('/le-reports/:id/report.pdf', blockInvestors, mayLe,
  wrap(async (req, res) => {
    const mine = leMine(req);
    const { rows } = await q(
      `SELECT * FROM le_reports r WHERE r.id = $1${
        mine.sql ? ` AND ${mine.sql.replace('$MINE', '$2')}` : ''}`,
      [int(req.params.id), ...mine.args]);
    if (!rows[0]) return res.status(404).json(LE_NOT_YOURS);
    const pdf = await casePdf(rows[0].case_id);
    await audit(req.user.uid, 'le_report', rows[0].id, 'read',
      `downloaded the life-expectancy report · ${describeOrigin(req)}`);
    const who = String(rows[0].initials || 'XX').replace(/[^A-Za-z0-9]/g, '') || 'XX';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      `attachment; filename="${who}_Medical_Summary_and_LE_Analysis.pdf"`);
    res.send(pdf);
  }));

/** Attach to a policy or an opportunity, or take it off one. */
router.put('/le-reports/:id', blockInvestors, mayLe, wrap(async (req, res) => {
  const mine = leMine(req);
  const { rows: cur } = await q(
    `SELECT * FROM le_reports r WHERE r.id = $1${
      mine.sql ? ` AND ${mine.sql.replace('$MINE', '$2')}` : ''}`,
    [int(req.params.id), ...mine.args]);
  if (!cur[0]) return res.status(404).json(LE_NOT_YOURS);

  const policyId = int(req.body?.policy_id);
  const oppId = int(req.body?.opportunity_id);
  if (policyId && oppId)
    return res.status(400).json({
      error: 'A report belongs to one thing or the other, not both.' });
  if (policyId && !(await assertPolicyInScope(req, policyId)))
    return res.status(404).json({ error: 'Policy not found' });
  if (oppId && !(await oppVisible(req, oppId)))
    return res.status(404).json({ error: 'Opportunity not found' });

  const { rows } = await q(
    `UPDATE le_reports
        SET policy_id = $1::int, opportunity_id = $2::int,
            attached_by = CASE WHEN $1::int IS NULL AND $2::int IS NULL
                               THEN NULL ELSE $3::int END,
            attached_at = CASE WHEN $1::int IS NULL AND $2::int IS NULL
                               THEN NULL ELSE now() END
      WHERE id = $4 RETURNING *`,
    [policyId || null, oppId || null, req.user.uid, int(req.params.id)]);

  await audit(req.user.uid, 'le_report', rows[0].id, 'update',
    policyId ? `attached to policy ${policyId}`
      : oppId ? `attached to opportunity ${oppId}` : 'detached');
  res.json(rows[0]);
}));

/** Forget it here, and ask the service to forget it too. */
router.delete('/le-reports/:id', blockInvestors, mayLe, wrap(async (req, res) => {
  const mine = leMine(req);
  const { rows } = await q(
    `DELETE FROM le_reports r WHERE r.id = $1${
      mine.sql ? ` AND ${mine.sql.replace('$MINE', '$2')}` : ''} RETURNING *`,
    [int(req.params.id), ...mine.args]);
  if (!rows[0]) return res.status(404).json(LE_NOT_YOURS);
  await purgeCase(rows[0].case_id);
  await audit(req.user.uid, 'le_report', rows[0].id, 'delete',
    `deleted the life-expectancy report for ${rows[0].initials || 'an unnamed case'}`);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ *
 * Keeping up with cases nobody is watching
 *
 * The report service runs a case as a background task of its own, so
 * closing the browser does not stop it. What DOES stop is this
 * application noticing -- a row is only brought up to date when somebody
 * reads it. Left alone that is a real way to lose a report: the service
 * finishes, purges its copy after a day, and the headline was never
 * collected because nobody happened to look in between.
 *
 * So the server keeps its own eye on anything still running. It is a
 * status read per case every couple of minutes, which is nothing, and it
 * is what makes "you can close the window" true rather than hopeful.
 * ------------------------------------------------------------------ */

const SWEEP_MS = 2 * 60 * 1000;

/** Refresh every case still in flight. Quiet: a sweep is not an event. */
async function sweepLeReports() {
  try {
    const { rows } = await q(
      `SELECT * FROM le_reports
        WHERE status NOT IN ('done', 'error', 'expired')
        ORDER BY ran_at DESC LIMIT 25`);
    for (const row of rows) await refreshLeReport(row);
  } catch (e) {
    /* A sweep that fails is not worth waking anybody for -- the next one
       is two minutes away, and every screen refreshes on its own read. */
    console.error('[le] sweep failed:', e.message);
  }
}

/** Started once, from server.js, and only when there is a service to ask. */
export function startLeSweeper() {
  if (!leConfigured()) return null;
  const t = setInterval(sweepLeReports, SWEEP_MS);
  /* Not a reason to hold the process open. */
  if (typeof t.unref === 'function') t.unref();
  return t;
}

/** The reports attached to one record, for its own page. */
/**
 * The provider reports attached to a case — 21st, Fasano, ITM.
 *
 * Behind the SAME grant as the reports this application runs, and the
 * argument is the document rather than the cost: a life-expectancy
 * report is a reading of somebody's medical file, whoever wrote it. An
 * administrator holds the grant inherently; anybody else holds it
 * because one handed it over by name.
 */
export async function leDocsFor(kind, id) {
  const col = kind === 'policy' ? 'policy_id' : 'opportunity_id';
  const { rows } = await q(
    `SELECT d.id, d.title, d.notes, d.file_name, d.byte_size, d.created_at,
            u.full_name AS uploaded_by_name
       FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by
      WHERE d.category = 'LE Report' AND d.${col} = $1
      ORDER BY d.created_at DESC`, [id]);
  return rows;
}

export async function leReportsFor(kind, id, req = null) {
  const col = kind === 'policy' ? 'r.policy_id' : 'r.opportunity_id';
  /* The panel on a deal follows the same rule as the list. Without this
     a manager could not see another manager's case on the LE screen but
     could read it off the opportunity, which is the same leak with a
     longer route. */
  const mine = req ? leMine(req) : { sql: '', args: [] };
  const { rows } = await q(
    `${LE_SELECT} WHERE ${col} = $1${mine.sql ? ` AND ${mine.sql.replace('$MINE', '$2')}` : ''}
      ORDER BY r.ran_at DESC, r.id DESC`, [id, ...mine.args]);
  return rows;
}

/* ------------------------------------------------------------------ *
 * Medical review
 *
 * The report service reads the records and produces an estimate. It is a
 * good first read and it is not a physician. So a case goes to a
 * reviewing doctor, who reads the same file and returns HIS number and
 * his reasoning, and the two sit on the case side by side.
 *
 * The reviewer's login reaches these routes and nothing else -- see
 * `MEDICAL_PATHS` above the de-identifier. Two consequences run through
 * everything below.
 *
 * HE IS BLIND TO THE ECONOMICS. Nothing here sends him the asking price,
 * the death benefit, the modelled return or the estimate already on
 * file. That is the point of a second opinion: it is worth having
 * precisely because it was formed without knowing what answer the deal
 * needs. `reviewPacket` is the whole of what he sees, and it is short on
 * purpose.
 *
 * HE SEES THE NAME. Everywhere else an insured is initials. He is
 * reading that person's records, every page of which carries the name,
 * and matching a chart to the wrong patient is a clinical error rather
 * than a privacy nicety. Every open is written to the log.
 * ------------------------------------------------------------------ */

const REVIEW_STATUSES = ['Requested', 'Opened', 'Returned', 'Declined', 'Cancelled'];
const RECOMMENDATIONS = ['Proceed', 'Pass', 'More records needed', ''];
const LE_BASIS = ['median', 'mean'];

/* Enough for the desk's panel: who has it, where it has got to, and
   what came back. The insured comes from the case, not from here. */
const REVIEW_SELECT = `
  SELECT m.*, u.full_name AS reviewer_name, u.email AS reviewer_email,
         rq.full_name AS requested_by_name,
         ad.full_name AS adopted_by_name,
         /* Who took the answer down, when the doctor did not type it
            himself. Null on an ordinary review, which is how every
            screen tells the two apart. */
         rc.full_name AS recorded_by_name,
         o.policy_number AS opportunity_number, o.carrier_name AS opportunity_carrier,
         p.policy_number AS policy_number,
         /* Who the case is about, for the register. Staff only ever read
            this route -- an investor is refused at the door -- so the
            name is the name rather than initials, which is the whole
            point of a list somebody has to recognise a case in. */
         o.insured_last_name, o.insured_first_name,
         o.insured2_last_name, o.insured2_first_name,
         i.last_name AS policy_insured_last, i.first_name AS policy_insured_first
    FROM medical_reviews m
    LEFT JOIN users u  ON u.id = m.reviewer_id
    LEFT JOIN users rq ON rq.id = m.requested_by
    LEFT JOIN users ad ON ad.id = m.adopted_by
    LEFT JOIN users rc ON rc.id = m.recorded_by
    LEFT JOIN opportunities o ON o.id = m.opportunity_id
    LEFT JOIN policies p ON p.id = m.policy_id
    LEFT JOIN insureds i ON i.id = p.insured_id`;

/**
 * The insured this review is about, read off whichever case it hangs on.
 *
 * A survivorship deal has two people and `life` says which. Getting this
 * wrong would send a doctor one person's records under another person's
 * name, so it is solved in one place rather than at each caller.
 */
async function reviewSubject(row) {
  if (row.opportunity_id) {
    const { rows } = await q(
      `SELECT insured_first_name, insured_last_name, insured_dob, insured_gender,
              insured_state, insured2_first_name, insured2_last_name, insured2_dob,
              insured2_gender, insured2_state, impairments, mitigating, records_through,
              face_amount
         FROM opportunities WHERE id = $1`, [row.opportunity_id]);
    const o = rows[0];
    if (!o) return null;
    const two = row.life === 2;
    return {
      first_name: two ? o.insured2_first_name : o.insured_first_name,
      last_name: two ? o.insured2_last_name : o.insured_last_name,
      dob: two ? o.insured2_dob : o.insured_dob,
      gender: two ? o.insured2_gender : o.insured_gender,
      state: (two ? o.insured2_state : o.insured_state) || o.insured_state,
      /* The file's own summary of the medicine, as somebody typed it.
         Background, not an answer -- and it is the only free text he is
         sent. The investment case and the underwriter's note stay on the
         desk's side, because both are about what the desk wants. */
      impairments: o.impairments || '',
      mitigating: o.mitigating || '',
      records_through: o.records_through || null,
      /* NOT the case's own documents folder. That one holds the
         illustration, the offer and the correspondence -- the price, in
         other words -- and this account is arranged not to see it. The
         medical records are shared as their own folder, on the review,
         and that link is added to the packet below. */
      /* The size of the policy, which the office asked to have on his
         screen. It is a fact about the contract rather than about the
         deal: what is still withheld is the PRICE and the RATE OF
         RETURN, which are what the desk hopes to make, and knowing
         those is what would bend an opinion. */
      face_amount: o.face_amount || null,
    };
  }
  const { rows } = await q(
    `SELECT i.first_name, i.last_name, i.dob, i.gender, i.state, pol.face_amount
       FROM policies pol LEFT JOIN insureds i ON i.id = pol.insured_id
      WHERE pol.id = $1`, [row.policy_id]);
  const i = rows[0];
  return i ? { ...i, impairments: '', mitigating: '', records_through: null,
    face_amount: i.face_amount || null } : null;
}

/**
 * The papers filed against one review.
 *
 * Never the bytes -- a listing that carried the content would pull a
 * hundred megabytes of scanned chart into memory to draw a table of
 * file names.
 */
/** The extra records links on one review, in the order they arrived. */
async function reviewLinks(id) {
  const { rows } = await q(
    `SELECT l.id, l.url, l.label, l.created_at, u.full_name AS added_by_name
       FROM medical_review_links l LEFT JOIN users u ON u.id = l.added_by
      WHERE l.review_id = $1 ORDER BY l.created_at, l.id`, [id]);
  return rows;
}

async function reviewFiles(id) {
  const { rows } = await q(
    `SELECT d.id, d.file_name, d.mime_type, d.byte_size, d.created_at,
            u.full_name AS uploaded_by_name
       FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by
      WHERE d.medical_review_id = $1 ORDER BY d.created_at, d.id`, [id]);
  return rows;
}

/** Everything the reviewer is sent, and nothing else. */
async function reviewPacket(row) {
  const subject = await reviewSubject(row);
  let summary = null;
  if (row.le_report_id) {
    const { rows } = await q(
      `SELECT id, case_id, status, initials, sex, age, one_liner, central_years,
              range_low_years, range_high_years, confidence, pages, ran_at
         FROM le_reports WHERE id = $1`, [row.le_report_id]);
    summary = rows[0] || null;
  }
  return {
    id: row.id,
    life: row.life,
    status: row.status,
    ask: row.ask,
    requested_at: row.requested_at,
    requested_by_name: row.requested_by_name,
    opened_at: row.opened_at,
    returned_at: row.returned_at,
    /* What came back, so he can reopen his own opinion and change it
       before the desk has taken it. */
    le_months: row.le_months,
    le_basis: row.le_basis,
    confidence: row.confidence,
    findings: row.findings,
    impairments: row.impairments,
    mitigating: row.mitigating,
    recommendation: row.recommendation,
    adopted_at: row.adopted_at,
    /* Who typed this, when it was not the reviewer. Null on an ordinary
       review. Sent to the doctor too, deliberately: if the office took
       his answer down over the telephone he should be able to see what
       they wrote and correct it. */
    recorded_by_name: row.recorded_by_name || null,
    recorded_at: row.recorded_at || null,
    recorded_how: row.recorded_how || '',
    subject,
    /* The machine's reading, offered as a reading rather than as an
       answer. He may agree with it, and he may not. */
    summary,
    /* The records themselves: the folder the office shared for this
       reading, and anything uploaded onto the review. This is the thing
       he was asked to read; everything else on his screen is somebody's
       summary of it. */
    records_url: row.records_url || null,
    /* Whatever arrived afterwards: a second folder, a hospital's own
       portal, the cardiology somebody had to send separately. */
    links: await reviewLinks(row.id),
    files: await reviewFiles(row.id),
    /* A survivorship case has a second person in the same file. Said, so
       he knows which chart he is being asked about, and not who the
       other one is. */
    survivorship: row.life === 2 || undefined,
  };
}

/**
 * Whose queue is this? A reviewer only ever sees their own.
 *
 * And not the withdrawn ones. When the office takes a case back the
 * doctor should stop seeing it entirely -- not see it greyed out with a
 * badge saying somebody changed their mind, which is how a chart stays
 * readable on a screen after the reason for sending it has gone. The
 * row survives for the office's own record; his queue does not show it,
 * and `oneReview` below will not open it, so the files attached to it
 * are unreachable from that account the moment it is withdrawn.
 */
const reviewScope = (req) => (isMedical(req)
  ? { sql: "m.reviewer_id = $MINE AND m.status <> 'Cancelled'", args: [req.user.uid] }
  : { sql: '', args: [] });

/**
 * The queue, or the reviews on one case.
 *
 * One route with two readers. A reviewer gets their own errands with the
 * economics stripped out; the desk gets the panel for a case it can
 * already see. Both are the same rows, and neither can widen into the
 * other's answer, because the scope is decided from the role rather than
 * from a parameter.
 */
router.get('/medical-reviews', blockInvestors, wrap(async (req, res) => {
  const mine = reviewScope(req);
  const where = [];
  const args = [];
  if (mine.sql) { args.push(...mine.args); where.push(mine.sql.replace('$MINE', `$${args.length}`)); }

  if (!isMedical(req)) {
    const oppId = int(req.query.opportunity_id);
    const polId = int(req.query.policy_id);
    if (oppId) {
      if (!(await oppVisible(req, oppId)))
        return res.status(404).json({ error: 'Opportunity not found' });
      args.push(oppId); where.push(`m.opportunity_id = $${args.length}`);
    } else if (polId) {
      if (!(await assertPolicyInScope(req, polId)))
        return res.status(404).json({ error: 'Policy not found' });
      args.push(polId); where.push(`m.policy_id = $${args.length}`);
    } else if (str(req.query.scope) !== 'all') {
      /* No case named: the desk's own outstanding errands, so a request
         sent last week does not need somebody to remember which deal it
         was on. */
      args.push(req.user.uid);
      where.push(`(m.requested_by = $${args.length} OR m.status = 'Returned')`);
    }
    /* scope=all is the register -- everything that has ever been sent,
       whoever sent it. Not filtered in SQL, because what a person may
       see is decided by the CASE and that question is asked below
       rather than duplicated into this query. */
  }
  const { rows } = await q(
    `${REVIEW_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY CASE m.status WHEN 'Requested' THEN 0 WHEN 'Opened' THEN 1 ELSE 2 END,
               m.requested_at DESC LIMIT 200`, args);

  if (!isMedical(req)) {
    if (str(req.query.scope) !== 'all') return res.json(rows);
    /* Every row on the register is checked against the case it hangs
       on. A manager's register shows their own book and an
       administrator's shows the lot, and neither is arranged by
       remembering to pass a fund filter. */
    const out = [];
    for (const r of rows) {
      if (r.opportunity_id && !(await oppVisible(req, r.opportunity_id))) continue;
      if (r.policy_id && !(await assertPolicyInScope(req, r.policy_id))) continue;
      out.push(r);
    }
    return res.json(out);
  }
  res.json(await Promise.all(rows.map(reviewPacket)));
}));

/** The reviewing doctors an administrator has opened an account for. */
router.get('/medical-reviews/reviewers', blockInvestors, blockMedical,
  wrap(async (req, res) => {
    const { rows } = await q(
      `SELECT id, full_name, email FROM users
        WHERE role = 'medical' AND is_active = TRUE ORDER BY full_name, email`);
    res.json(rows);
  }));

/** One review. */
router.get('/medical-reviews/:id', blockInvestors, wrap(async (req, res) => {
  const row = await oneReview(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'That review is not on file' });
  /* The desk sees the same list of papers the doctor does, so "what did
     we actually send him?" is answered on the screen rather than from
     somebody's memory of which PDF they attached. */
  if (!isMedical(req)) return res.json({ ...row, files: await reviewFiles(row.id),
    links: await reviewLinks(row.id), subject: await reviewSubject(row) });
  /* Reading a chart is worth a line in the log even when the person
     reading it is the person we asked to. */
  if (row.status === 'Requested')
    await q(`UPDATE medical_reviews SET status = 'Opened', opened_at = now()
              WHERE id = $1 AND status = 'Requested'`, [row.id]);
  await audit(req.user.uid, 'medical_review', row.id, 'read',
    `opened the file for review · ${describeOrigin(req)}`);
  const fresh = await oneReview(req, req.params.id);
  res.json(await reviewPacket(fresh));
}));

/** The row, scoped: a reviewer's own, or a case the desk can see. */
async function oneReview(req, id) {
  const mine = reviewScope(req);
  const { rows } = await q(
    `${REVIEW_SELECT} WHERE m.id = $1${
      mine.sql ? ` AND ${mine.sql.replace('$MINE', '$2')}` : ''}`,
    [int(id), ...mine.args]);
  /* A withdrawn request is not on file as far as the reviewer is
     concerned -- see `reviewScope`. The clause above already does it;
     this is the same rule said where somebody reading `oneReview`
     will see it. */
  const row = rows[0];
  if (!row) return null;
  if (isMedical(req)) return row;
  if (row.opportunity_id && !(await oppVisible(req, row.opportunity_id))) return null;
  if (row.policy_id && !(await assertPolicyInScope(req, row.policy_id))) return null;
  return row;
}

/**
 * Send a case for medical review.
 *
 * The summary is optional but expected: the ordinary path is that the
 * desk has already run the records through the report service and is
 * asking a doctor to read the same file. Sending without one is allowed
 * because a case can arrive with a provider's own report and no run of
 * ours, and refusing would make the feature unusable on exactly those
 * cases.
 */
router.post('/medical-reviews', blockInvestors, blockMedical, canEdit,
  wrap(async (req, res) => {
    const oppId = int(req.body.opportunity_id);
    const polId = int(req.body.policy_id);
    if (!!oppId === !!polId)
      return res.status(400).json({
        error: 'A review is about one case or the other, not both and not neither.' });
    if (oppId && !(await oppVisible(req, oppId)))
      return res.status(404).json({ error: 'Opportunity not found' });
    if (polId && !(await assertPolicyInScope(req, polId)))
      return res.status(404).json({ error: 'Policy not found' });

    /* ONE CASE, SEVERAL DOCTORS.
     *
     * Two opinions on the same chart is the ordinary way a difficult
     * file is handled, and it only means anything if neither doctor
     * knows what the other said -- which is already true, because each
     * account reaches its own errands and nothing else. So the desk
     * names as many reviewers as it likes and each gets their own
     * review of the same life.
     *
     * `reviewer_id` is still accepted on its own, because that is what
     * every existing caller sends. */
    const wanted = [...new Set([
      ...(Array.isArray(req.body.reviewer_ids) ? req.body.reviewer_ids : []),
      req.body.reviewer_id,
    ].map((n) => int(n)).filter(Boolean))];
    if (!wanted.length)
      return res.status(400).json({
        error: 'Choose a reviewing doctor. An administrator opens the account under Users.' });
    const { rows: whoAll } = await q(
      `SELECT id, full_name, email FROM users
        WHERE id = ANY($1) AND role = 'medical' AND is_active = TRUE ORDER BY full_name`,
      [wanted]);
    if (whoAll.length !== wanted.length)
      return res.status(400).json({
        error: 'One of those is not a reviewing doctor. An administrator opens the account '
          + 'under Users.' });

    const life = int(req.body.life) === 2 ? 2 : 1;
    /* A second life must actually exist before a chart can be asked for.
       Without this the doctor is sent an empty name and a real file. */
    if (life === 2 && oppId) {
      const { rows: o } = await q(
        'SELECT insured2_last_name FROM opportunities WHERE id = $1', [oppId]);
      if (!str(o[0]?.insured2_last_name))
        return res.status(400).json({
          error: 'This case has no second insured to review.' });
    }

    /* A report is only worth sending if it is one of ours and finished. */
    const leId = int(req.body.le_report_id);
    if (leId) {
      const { rows: r } = await q(
        `SELECT id, status FROM le_reports WHERE id = $1
           AND (opportunity_id = $2::int OR policy_id = $3::int)`,
        [leId, oppId || null, polId || null]);
      if (!r[0])
        return res.status(400).json({ error: 'That summary is not attached to this case.' });
    }

    /* One open errand PER DOCTOR per life. Sending the same life to the
       same reviewer twice is a second click rather than a second
       opinion, and two identical rows in one queue is how one gets
       answered and the other sits there looking unanswered for a
       month. Sending it to a different doctor is exactly the point. */
    const { rows: open } = await q(
      `SELECT id, reviewer_id FROM medical_reviews
        WHERE life = $1 AND status IN ('Requested','Opened')
          AND reviewer_id = ANY($4)
          AND (opportunity_id = $2::int OR policy_id = $3::int)`,
      [life, oppId || null, polId || null, wanted]);
    if (open.length === whoAll.length)
      return res.status(409).json({
        error: whoAll.length === 1
          ? 'That doctor already has this case. Withdraw the request first.'
          : 'Every one of those doctors already has this case.',
        review_id: open[0].id });
    const already = new Set(open.map((r) => r.reviewer_id));
    const sendTo = whoAll.filter((u) => !already.has(u.id));

    const made = [];
    for (const who of sendTo) {
      const { rows } = await q(
        `INSERT INTO medical_reviews
           (opportunity_id, policy_id, life, reviewer_id, requested_by, ask, le_report_id,
            records_url)
         VALUES ($1::int,$2::int,$3,$4,$5,$6,$7::int,$8) RETURNING *`,
        [oppId || null, polId || null, life, who.id, req.user.uid,
          str(req.body.ask).slice(0, 4000), leId || null, url(req.body.records_url)]);
      made.push({ row: rows[0], who });
    }
    const rows = made.map((m) => m.row);

    for (const { row, who } of made)
      await audit(req.user.uid, 'medical_review', row.id, 'create',
        `sent ${oppId ? `opportunity ${oppId}` : `policy ${polId}`}${
          life === 2 ? ' (second life)' : ''} to ${who.email} for review`);
    /* NO NAME IN THE EMAIL, the same rule as everywhere else. Initials
       and the size of the policy, which are enough to tell two cases
       apart in an inbox and identify nobody; he signs in to see whose
       file it is. */
    const subj = await reviewSubject(rows[0]);
    const benefit = Number(subj?.face_amount) > 0
      ? Number(subj.face_amount).toLocaleString('en-US',
        { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
      : '';
    for (const { row, who } of made)
      await sendMail('medical_review_requested', {
        to: who.email, userId: who.id, name: who.full_name,
        initials: initialsOf(subj?.first_name, subj?.last_name),
        benefit,
        /* Each doctor is linked to HIS review, not to the case: the
           other one's row is not his to open. */
        reviewId: row.id,
      });
    /* One review is returned as itself, so every existing caller reads
       the same answer it always did; several come back as a list. */
    res.status(201).json(rows.length === 1 ? rows[0] : { sent: rows.length, reviews: rows });
  }));

/**
 * The doctor's answer.
 *
 * Only his, only while it is his to give, and it cannot be edited once
 * the desk has taken the number onto the case -- at that point the deal
 * has been repriced off it and a silent change would move a rate nobody
 * asked to move.
 */
router.put('/medical-reviews/:id', wrap(async (req, res) => {
  if (!isMedical(req))
    return res.status(403).json({
      error: 'Only the reviewing doctor writes the review.' });
  const row = await oneReview(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'That review is not on file' });
  if (row.adopted_at)
    return res.status(409).json({
      error: 'The office has already taken this estimate onto the case. '
        + 'Telephone them if it needs to change.' });
  if (row.status === 'Cancelled')
    return res.status(409).json({ error: 'The office withdrew this request.' });

  const months = int(req.body.le_months);
  if (months !== null && (months < 0 || months > 1200))
    return res.status(400).json({ error: 'A life expectancy in months, between 0 and 1200.' });
  /* Anything the form does not send is LEFT AS IT WAS rather than
     blanked. The reviewer's screen was cut back to the two things he was
     ever asked for -- an estimate and his reasoning -- plus the call at
     the bottom, and a PUT that wrote empty strings over the rest would
     erase an older review's detail the first time somebody reopened it. */
  const keep = (k, current, max = 20000) =>
    (k in req.body ? str(req.body[k]).slice(0, max) : (current || ''));
  const basis = 'le_basis' in req.body
    ? (LE_BASIS.includes(str(req.body.le_basis)) ? str(req.body.le_basis) : 'median')
    : (row.le_basis || 'median');
  const rec = 'recommendation' in req.body
    ? (RECOMMENDATIONS.includes(str(req.body.recommendation))
      ? str(req.body.recommendation) : '')
    : (row.recommendation || '');
  /* A draft can be saved without an estimate; returning it needs one, or
     the desk is told an answer has arrived and finds a blank. The
     reasoning is asked for on the screen and not insisted on here: one
     button that refuses twice is a button people stop trusting, and a
     doctor who has written the number has given the office something to
     telephone him about. */
  const finish = !!req.body.returned;
  if (finish && !months)
    return res.status(400).json({
      error: 'Enter the life expectancy in months before marking the review complete.' });

  const { rows } = await q(
    `UPDATE medical_reviews
        SET le_months = $1::int, le_basis = $2, confidence = $3, findings = $4,
            impairments = $5, mitigating = $6, recommendation = $7,
            status = CASE WHEN $8 THEN 'Returned' ELSE 'Opened' END,
            returned_at = CASE WHEN $8 THEN now() ELSE NULL END,
            opened_at = COALESCE(opened_at, now()),
            /* If the office had taken his answer down over the
               telephone, it is his own now. The stamp comes off rather
               than sitting under words he has since typed himself. */
            recorded_by = NULL, recorded_at = NULL, recorded_how = ''
      WHERE id = $9 RETURNING *`,
    [months, basis, keep('confidence', row.confidence, 200),
      keep('findings', row.findings), keep('impairments', row.impairments),
      keep('mitigating', row.mitigating), rec, finish, row.id]);

  await audit(req.user.uid, 'medical_review', row.id, 'update',
    finish ? `returned a review — ${months} months${rec ? `, ${rec}` : ''}`
      : 'saved a draft review');

  /* Attached to the case on its own, when there is nothing to overwrite.
     "His notes and LE automatically get attached to that case" is the
     requirement, and on a case with no estimate yet that is simply
     right: there is no price built on an older number, nothing quoted,
     nobody shown a rate. Where an estimate DOES exist the deal has been
     priced off it and the desk takes it by hand -- see /adopt. */
  if (finish) {
    const already = await caseHasLe(rows[0]);
    if (!already) {
      await adoptReview({ ...rows[0], reviewer_name: req.user.name }, null);
      await audit(req.user.uid, 'medical_review', row.id, 'update',
        `estimate taken onto the case automatically — it had none`);
    }
  }

  if (finish) {
    const { rows: desk } = await q(
      'SELECT id, email, full_name FROM users WHERE id = $1', [row.requested_by]);
    if (desk[0]?.email)
      await sendMail('medical_review_returned', {
        to: desk[0].email, userId: desk[0].id, name: desk[0].full_name,
        who: req.user.name || 'the reviewing doctor',
        months, recommendation: rec,
      });
  }
  res.json(await reviewPacket(rows[0]));
}));

/* ==================================================================== *
 * A provider's own life-expectancy report, attached to a case
 *
 * The panel on a deal lists the reports this application RAN. A case
 * usually arrives with one or two it did not -- 21st Services, Fasano,
 * ITM -- and those are the documents somebody asks for six months
 * later when the question is where the number came from. They had
 * nowhere to live, so they lived in an email.
 *
 * Filed in the same `documents` table as everything else, against the
 * case, under their own category so they stay off the cabinet listing:
 * a life-expectancy report is a medical document and the Documents tab
 * is where the whole office browses.
 * ==================================================================== */

/** Scope: the case has to be one this person may see. */
async function leDocCase(req, body) {
  const oppId = int(body.opportunity_id);
  const polId = int(body.policy_id);
  if (!!oppId === !!polId) return { error: 'A report belongs to one case or the other.' };
  if (oppId && !(await oppVisible(req, oppId))) return { error: 'Opportunity not found' };
  if (polId && !(await assertPolicyInScope(req, polId))) return { error: 'Policy not found' };
  return { oppId: oppId || null, polId: polId || null };
}

router.get('/le-documents', blockInvestors, blockMedical, mayLe, wrap(async (req, res) => {
  const where = await leDocCase(req, req.query);
  if (where.error) return res.status(404).json({ error: where.error });
  const { rows } = await q(
    `SELECT d.id, d.title, d.notes, d.doc_year, d.file_name, d.mime_type, d.byte_size,
            d.created_at, u.full_name AS uploaded_by_name
       FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by
      WHERE d.category = 'LE Report'
        AND ($1::int IS NULL OR d.opportunity_id = $1::int)
        AND ($2::int IS NULL OR d.policy_id = $2::int)
      ORDER BY d.created_at DESC`, [where.oppId, where.polId]);
  res.json(rows);
}));

router.get('/le-documents/:id/download', blockInvestors, blockMedical, mayLe, wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT opportunity_id, policy_id, file_name, mime_type, byte_size, content
       FROM documents WHERE id = $1 AND category = 'LE Report'`, [int(req.params.id)]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'That report is not on file' });
  /* Read through the case, so a report cannot be pulled out of a book
     this person may not see by guessing at a number. */
  const where = await leDocCase(req, doc);
  if (where.error) return res.status(404).json({ error: 'That report is not on file' });

  await audit(req.user.uid, 'document', Number(req.params.id), 'read',
    `${doc.file_name} · ${describeOrigin(req)}`);
  res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
  res.setHeader('Content-Length', doc.byte_size);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Disposition',
    `attachment; filename="${safeName(doc.file_name).replace(/"/g, '')}"`);
  res.send(doc.content);
}));

router.delete('/le-documents/:id', blockInvestors, blockMedical, mayLe, canEdit,
  wrap(async (req, res) => {
    const { rows: found } = await q(
      `SELECT opportunity_id, policy_id, file_name FROM documents
        WHERE id = $1 AND category = 'LE Report'`, [int(req.params.id)]);
    if (!found[0]) return res.status(404).json({ error: 'That report is not on file' });
    const where = await leDocCase(req, found[0]);
    if (where.error) return res.status(404).json({ error: 'That report is not on file' });
    await q('DELETE FROM documents WHERE id = $1', [int(req.params.id)]);
    await audit(req.user.uid, 'document', Number(req.params.id), 'delete',
      `removed the report ${found[0].file_name}`);
    res.json({ ok: true });
  }));

/**
 * Attaching one.
 *
 * Mounted in `server.js` for the multipart reader, decided here with
 * everything else that says who may do what.
 */
export async function storeLeDocument(req, res) {
  if (isMedical(req) || isInvestor(req))
    return res.status(403).json({ error: 'Not available on this account' });
  /* The same grant the rest of this family is behind. Said here rather
     than as middleware because the upload is mounted in `server.js`, and
     a rule that lives in only one of two places is a rule that will be
     forgotten in the other. */
  if (!req.user?.canLe)
    return res.status(403).json({
      error: 'Life-expectancy reports are granted to an account by an administrator.' });
  const where = await leDocCase(req, req.body);
  if (where.error) return res.status(404).json({ error: where.error });

  const file = (req.files?.file || [])[0] || (req.files?.files || [])[0];
  if (!file) return res.status(400).json({ error: 'Choose a file to attach' });
  const ext = docExt(file.originalname);
  if (!DOC_TYPES.has(ext))
    return res.status(400).json({
      error: `A .${ext} file cannot be attached. Accepted: ${[...DOC_TYPES.keys()].join(', ')}.` });
  if (!file.buffer?.length) return res.status(400).json({ error: 'That file is empty' });

  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  const { rows } = await q(
    `INSERT INTO documents (title, category, notes, opportunity_id, policy_id, file_name,
                            mime_type, byte_size, checksum, content, uploaded_by)
     VALUES ($1,'LE Report',$2,$3::int,$4::int,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [str(req.body.title).slice(0, 200) || safeName(file.originalname),
      str(req.body.notes).slice(0, 2000), where.oppId, where.polId,
      safeName(file.originalname), DOC_TYPES.get(ext), file.buffer.length,
      checksum, file.buffer, req.user.uid]);

  await audit(req.user.uid, 'document', rows[0].id, 'create',
    `attached the report ${safeName(file.originalname)} to ${
      where.oppId ? `opportunity ${where.oppId}` : `policy ${where.polId}`}`);
  res.status(201).json({ id: rows[0].id, ok: true });
}

/* ------------------------------------------------------------------ *
 * The papers
 *
 * What the desk uploads for the doctor to read. Deliberately hung off
 * the REVIEW rather than the case: the review is the only thing that
 * account can see, and a file attached to the case would either be
 * invisible to him or would open a door onto the case itself.
 *
 * Both ends go through `oneReview`, which is the same scope every other
 * route on this family uses -- a reviewer reaches their own errands and
 * the desk reaches cases it can already see. Nothing here decides
 * access on its own.
 * ------------------------------------------------------------------ */

/** One file, as bytes. Always an attachment, never rendered in place. */
router.get('/medical-reviews/:id/files/:docId', blockInvestors, wrap(async (req, res) => {
  const row = await oneReview(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'That review is not on file' });
  const { rows } = await q(
    `SELECT file_name, mime_type, byte_size, content FROM documents
      WHERE id = $1 AND medical_review_id = $2`, [int(req.params.docId), row.id]);
  const doc = rows[0];
  if (!doc) return res.status(404).json({ error: 'That file is not on this review' });

  /* A chart being opened is worth a line in the log even when the person
     opening it is the person we sent it to. */
  await audit(req.user.uid, 'medical_review', row.id, 'read',
    `opened ${doc.file_name} · ${describeOrigin(req)}`);
  res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
  res.setHeader('Content-Length', doc.byte_size);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Disposition',
    `attachment; filename="${safeName(doc.file_name).replace(/"/g, '')}"`);
  res.send(doc.content);
}));

/**
 * More records, after the first lot.
 *
 * The same `url` guard as everywhere else -- http and https only, so a
 * stored `javascript:` address cannot run in his session -- and a label
 * beside it, because "the cardiology, from the hospital's portal" is
 * the difference between a second link and a mystery.
 */
router.post('/medical-reviews/:id/links', blockInvestors, blockMedical, canEdit,
  wrap(async (req, res) => {
    const row = await oneReview(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'That review is not on file' });
    if (row.status === 'Cancelled')
      return res.status(409).json({ error: 'That request was withdrawn.' });
    const link = url(req.body.url);
    if (!link)
      return res.status(400).json({
        error: 'That does not read as a link. Paste the address — it has to start http:// '
          + 'or https://.' });
    await q(
      `INSERT INTO medical_review_links (review_id, url, label, added_by)
       VALUES ($1,$2,$3,$4)`,
      [row.id, link, str(req.body.label).slice(0, 200), req.user.uid]);
    await audit(req.user.uid, 'medical_review', row.id, 'update',
      'added another records link for the reviewer');
    res.status(201).json({ links: await reviewLinks(row.id) });
  }));

router.delete('/medical-reviews/:id/links/:linkId', blockInvestors, blockMedical, canEdit,
  wrap(async (req, res) => {
    const row = await oneReview(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'That review is not on file' });
    const { rows } = await q(
      `DELETE FROM medical_review_links WHERE id = $1 AND review_id = $2 RETURNING url`,
      [int(req.params.linkId), row.id]);
    if (!rows[0]) return res.status(404).json({ error: 'That link is not on this review' });
    await audit(req.user.uid, 'medical_review', row.id, 'update', 'removed a records link');
    res.json({ ok: true, links: await reviewLinks(row.id) });
  }));

/** Taking one back off. The desk's, not his: he reads them, he does not file them. */
router.delete('/medical-reviews/:id/files/:docId', blockInvestors, blockMedical, canEdit,
  wrap(async (req, res) => {
    const row = await oneReview(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'That review is not on file' });
    const { rows } = await q(
      `DELETE FROM documents WHERE id = $1 AND medical_review_id = $2
        RETURNING file_name`, [int(req.params.docId), row.id]);
    if (!rows[0]) return res.status(404).json({ error: 'That file is not on this review' });
    await audit(req.user.uid, 'medical_review', row.id, 'update',
      `removed ${rows[0].file_name} from the review`);
    res.json({ ok: true });
  }));

/**
 * Uploading one.
 *
 * Mounted in `server.js` because it needs the multipart reader, and
 * written here because everything that decides who may do it lives
 * here. The same type whitelist as the document cabinet: a file
 * somebody uploaded is a file somebody chose, and neither this nor the
 * attachment header is load-bearing on its own.
 */
export async function storeReviewFile(req, res) {
  if (isMedical(req))
    return res.status(403).json({ error: 'Not available on a medical review account' });
  if (isInvestor(req)) return res.status(403).json({ error: 'Not available' });
  const row = await oneReview(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'That review is not on file' });
  if (row.status === 'Cancelled')
    return res.status(409).json({ error: 'That request was withdrawn.' });

  const file = (req.files?.file || [])[0] || (req.files?.files || [])[0];
  if (!file) return res.status(400).json({ error: 'Choose a file to upload' });
  const ext = docExt(file.originalname);
  if (!DOC_TYPES.has(ext))
    return res.status(400).json({
      error: `A .${ext} file cannot be sent. Accepted: ${[...DOC_TYPES.keys()].join(', ')}.` });
  if (!file.buffer?.length) return res.status(400).json({ error: 'That file is empty' });

  const checksum = createHash('sha256').update(file.buffer).digest('hex');
  const { rows } = await q(
    `INSERT INTO documents (title, category, notes, medical_review_id, file_name,
                            mime_type, byte_size, checksum, content, uploaded_by)
     VALUES ($1,'Medical','',$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [safeName(file.originalname), row.id, safeName(file.originalname),
      DOC_TYPES.get(ext), file.buffer.length, checksum, file.buffer, req.user.uid]);

  await audit(req.user.uid, 'medical_review', row.id, 'update',
    `sent ${safeName(file.originalname)} to the reviewer — ${file.buffer.length} bytes`);
  res.status(201).json({ id: rows[0].id, files: await reviewFiles(row.id) });
}

/** Not this one. A reason is required, because "no" without one is not an answer. */
router.post('/medical-reviews/:id/decline', wrap(async (req, res) => {
  if (!isMedical(req))
    return res.status(403).json({ error: 'Only the reviewing doctor declines a review.' });
  const row = await oneReview(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'That review is not on file' });
  const why = str(req.body.reason).slice(0, 4000);
  if (!why) return res.status(400).json({ error: 'Say why, so the office knows what to do next.' });
  await q(`UPDATE medical_reviews SET status = 'Declined', returned_at = now(),
             findings = $1 WHERE id = $2`, [why, row.id]);
  await audit(req.user.uid, 'medical_review', row.id, 'update', 'declined the review');
  const { rows: desk } = await q(
    'SELECT id, email, full_name FROM users WHERE id = $1', [row.requested_by]);
  if (desk[0]?.email)
    await sendMail('medical_review_declined', {
      to: desk[0].email, userId: desk[0].id, name: desk[0].full_name,
      who: req.user.name || 'the reviewing doctor', reason: why });
  res.json({ ok: true });
}));

/**
 * The folder the medical records are in, for this review.
 *
 * Its own field and its own route, deliberately apart from the case's
 * own documents link. The deal folder holds the price, the offer and
 * the correspondence; handing it to a reviewing doctor would show him
 * everything the arrangement exists to keep from him. So the office
 * shares a second folder -- the medical file, and nothing else -- and
 * that is the one address this account is ever given.
 *
 * Only a link somebody can click: `url` refuses anything that is not
 * http or https, so a stored `javascript:` address cannot run in his
 * session. An empty value takes the link away again.
 */
router.put('/medical-reviews/:id/records-url', blockInvestors, blockMedical, canEdit,
  wrap(async (req, res) => {
    const row = await oneReview(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'That review is not on file' });
    const given = str(req.body.records_url);
    const link = given ? url(given) : null;
    if (given && !link)
      return res.status(400).json({
        error: 'That does not read as a link. Paste the folder address — it has to start '
          + 'http:// or https://.' });
    const { rows } = await q(
      `UPDATE medical_reviews SET records_url = $1 WHERE id = $2 RETURNING *`,
      [link, row.id]);
    await audit(req.user.uid, 'medical_review', row.id, 'update',
      link ? 'set the records folder for the reviewer' : 'removed the records folder');
    res.json({ ...rows[0], files: await reviewFiles(row.id) });
  }));

/**
 * Taking a review off the record altogether.
 *
 * Withdrawing and deleting are different acts and both are wanted.
 * Withdraw says "we changed our mind": the doctor loses the case at
 * once, and the office keeps the row saying it was sent. Delete is for
 * a request that should never have existed -- the wrong case, the wrong
 * life, a test -- and removes it from the register with the papers that
 * went with it.
 *
 * Administrators only. It destroys a record of a chart having been sent
 * to a physician, which is exactly the sort of thing a book of record
 * should not lose on a mis-click.
 */
router.delete('/medical-reviews/:id', blockInvestors, blockMedical, requireRole('admin'),
  wrap(async (req, res) => {
    const row = await oneReview(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'That review is not on file' });
    /* The uploaded papers go with it -- `documents.medical_review_id`
       cascades -- which is the point: they are that review's copy of
       somebody's medical file and have nowhere else to belong. */
    await q('DELETE FROM medical_reviews WHERE id = $1', [row.id]);
    await audit(req.user.uid, 'medical_review', Number(req.params.id), 'delete',
      `deleted the review sent to ${row.reviewer_email || 'a reviewer'}${
        row.status === 'Returned' ? ' — it had been answered' : ''}`);
    res.json({ ok: true });
  }));

/** The desk withdrawing the errand. */
router.post('/medical-reviews/:id/cancel', blockInvestors, blockMedical, canEdit,
  wrap(async (req, res) => {
    const row = await oneReview(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'That review is not on file' });
    if (row.status === 'Returned')
      return res.status(409).json({
        error: 'It has already come back. There is nothing to withdraw.' });
    await q(`UPDATE medical_reviews SET status = 'Cancelled' WHERE id = $1`, [row.id]);
    await audit(req.user.uid, 'medical_review', row.id, 'update', 'withdrew the request');
    res.json({ ok: true });
  }));

/**
 * Taking his estimate onto the case.
 *
 * The one thing that is NOT automatic, and the comment is the argument.
 *
 * When the case has no life expectancy yet there is nothing to overwrite
 * and adopting is obviously right, so it happens on its own the moment
 * the review comes back -- see the caller above. When the case already
 * has one, the deal has been priced off it, quoted at that price, and
 * possibly shown to investors at that rate. Replacing it silently would
 * move every figure on the one-pager without anybody pressing anything.
 * So that case is one click, and the screen shows the rate before and
 * after.
 */
/* ==================================================================== *
 * Taking the answer down for him
 *
 * Not every doctor is going to sit at a screen, and the office should
 * not lose a review because of it. The usual way an estimate arrives is
 * a telephone call: a number, and two minutes on why. This route is
 * that call, written into the same record the doctor would have filled
 * in himself, so the estimate is adopted onto the case the ordinary way
 * and the Med Review register is not quietly missing half of what the
 * office actually knows.
 *
 * Three things keep it honest.
 *
 *   It is an administrator's. The doctor's own route refuses everybody
 *   who is not the reviewer; this is its opposite number and refuses
 *   everybody who is not an admin, so there is no role that can write
 *   both and no way for a manager to put words in a physician's mouth.
 *
 *   It never pretends he typed it. `recorded_by`, `recorded_at` and
 *   `recorded_how` are stamped on every write, and every screen that
 *   shows the review says who took it down and how it came in. A review
 *   with those columns empty is one the doctor entered himself; that is
 *   the only difference between the two, and it is the one somebody
 *   asks about six months later.
 *
 *   It will not overwrite his own words. If the doctor has returned the
 *   review himself, this refuses rather than silently replacing an
 *   opinion that is on the record under his name.
 * ==================================================================== */
router.post('/medical-reviews/:id/record', blockInvestors, blockMedical, requireRole('admin'),
  wrap(async (req, res) => {
    const row = await oneReview(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'That review is not on file' });
    if (row.status === 'Cancelled')
      return res.status(409).json({ error: 'That request was withdrawn.' });
    if (row.status === 'Declined')
      return res.status(409).json({ error: 'The reviewer declined this one.' });
    if (row.status === 'Returned' && !row.recorded_by)
      return res.status(409).json({
        error: 'The reviewer has already written this one himself. '
          + 'His own words stand — telephone him if the estimate has changed.' });

    const months = int(req.body.le_months);
    if (!months || months < 0 || months > 1200)
      return res.status(400).json({
        error: 'A life expectancy in months, between 1 and 1200 — it is the one thing '
          + 'the office is writing down for him.' });
    const basis = LE_BASIS.includes(str(req.body.le_basis)) ? str(req.body.le_basis) : 'median';
    const rec = RECOMMENDATIONS.includes(str(req.body.recommendation))
      ? str(req.body.recommendation) : '';
    const findings = str(req.body.findings).slice(0, 20000);
    /* How it came in, in whoever took it down's own words — "by
       telephone, 6 Oct", "read out at the Tuesday call". Free text on
       purpose: a dropdown of three options would be wrong by the fourth
       week, and this is a sentence somebody reads rather than a field
       anything sorts on. */
    const how = str(req.body.recorded_how).slice(0, 300)
      || 'taken down by the office';

    const { rows } = await q(
      `UPDATE medical_reviews
          SET le_months = $1::int, le_basis = $2, findings = $3, recommendation = $4,
              status = 'Returned',
              returned_at = COALESCE(returned_at, now()),
              opened_at = COALESCE(opened_at, now()),
              recorded_by = $5, recorded_at = now(), recorded_how = $6
        WHERE id = $7 RETURNING *`,
      [months, basis, findings, rec, req.user.uid, how, row.id]);

    await audit(req.user.uid, 'medical_review', row.id, 'update',
      `recorded the reviewer's answer on his behalf — ${months} months${
        rec ? `, ${rec}` : ''} · ${how}`);

    /* Onto the case by itself only where there is nothing to overwrite —
       the same rule the doctor's own return follows, and for the same
       reason: a case that has been priced off an older estimate is
       repriced by hand or not at all. */
    if (!(await caseHasLe(rows[0]))) {
      await adoptReview({ ...rows[0], reviewer_name: row.reviewer_name }, req.user.uid);
      await audit(req.user.uid, 'medical_review', row.id, 'update',
        'estimate taken onto the case automatically — it had none');
    }

    /* No mail. The desk is the one holding the telephone; telling it
       what it has just typed is noise. */
    /* Read back through `oneReview` rather than handing back the bare
       RETURNING row: the names the screens print -- the reviewer's, and
       now whoever took this down -- come from joins, and a row straight
       out of the UPDATE has neither. */
    res.json(await reviewPacket((await oneReview(req, row.id)) || rows[0]));
  }));

router.post('/medical-reviews/:id/adopt', blockInvestors, blockMedical, canEdit,
  wrap(async (req, res) => {
    const row = await oneReview(req, req.params.id);
    if (!row) return res.status(404).json({ error: 'That review is not on file' });
    if (row.status !== 'Returned')
      return res.status(409).json({ error: 'That review has not come back yet.' });
    if (!row.le_months)
      return res.status(400).json({ error: 'That review carries no estimate to take.' });
    const out = await adoptReview(row, req.user.uid);
    await audit(req.user.uid, 'medical_review', row.id, 'update',
      `took the reviewer's ${row.le_months}-month estimate onto the case`);
    res.json(out);
  }));

/**
 * Write a returned estimate onto the case it belongs to.
 *
 * Both lives are handled, because on a survivorship deal the doctor may
 * have been asked about either and the second one is a different set of
 * columns. The provider is recorded as the reviewer's name so that six
 * months later the sheet says where the number came from -- an estimate
 * whose source is blank is an estimate nobody can defend.
 */
/**
 * Does the case already carry a life expectancy for this life?
 *
 * The question that decides whether a returned review lands on the case
 * by itself or waits for a click. Asked of the record rather than
 * remembered from when the review was sent, because weeks pass in
 * between and somebody may have typed one in the meantime -- adopting
 * over a number entered yesterday because the case was empty last month
 * is exactly the silent repricing this is arranged to avoid.
 */
async function caseHasLe(row) {
  if (row.opportunity_id) {
    const col = row.life === 2 ? 'insured2_le_months' : 'le_months';
    const { rows } = await q(
      `SELECT ${col} AS months FROM opportunities WHERE id = $1`, [row.opportunity_id]);
    return Number(rows[0]?.months) > 0;
  }
  /* On a policy the estimate lives on the INSURED, not on the contract —
     two policies on the same life share one life expectancy, which is
     correct and is why this join exists. */
  const { rows } = await q(
    `SELECT i.le_months FROM policies p
       LEFT JOIN insureds i ON i.id = p.insured_id WHERE p.id = $1`, [row.policy_id]);
  return Number(rows[0]?.le_months) > 0;
}

async function adoptReview(row, uid) {
  const provider = row.reviewer_name || 'Medical review';
  /* `returned_at` comes back from pg as a Date, and String(a Date) is
     "Thu Sep 10 2026 ..." — sliced to ten characters that is "Thu Sep 10",
     which the date validator quite rightly refuses. Normalised here, once,
     because every caller has the same problem. */
  const at = row.returned_at ? new Date(row.returned_at) : new Date();
  const on = (Number.isNaN(at.getTime()) ? new Date() : at).toISOString().slice(0, 10);
  /* WHERE IT LANDS, and this is the whole of the rule.
   *
   * A case that already carries a life expectancy keeps it. The
   * provider's report is what the deal was priced off, what was quoted,
   * and what a buyer on the other side will ask to see; replacing it
   * with our own doctor's number would destroy the one fact worth
   * knowing -- that the two disagree, and by how much. So his estimate
   * is written as the INTERNAL one, beside it.
   *
   * A case with no estimate at all has nothing to preserve, so his goes
   * in the ordinary fields and prices the deal. That is the automatic
   * path: there is no older number, nothing quoted and nobody shown a
   * rate built on one. */
  const existing = await caseHasLe(row);
  if (row.opportunity_id) {
    const cols = existing
      ? (row.life === 2
        ? ['insured2_internal_le_months', 'insured2_internal_le_provider',
          'insured2_internal_le_date']
        : ['internal_le_months', 'internal_le_provider', 'internal_le_date'])
      : (row.life === 2
        ? ['insured2_le_months', 'insured2_le_provider', 'insured2_le_date']
        : ['le_months', 'le_provider', 'le_date']);
    await q(`UPDATE opportunities SET ${cols[0]} = $1, ${cols[1]} = $2, ${cols[2]} = $3
              WHERE id = $4`, [row.le_months, provider, on, row.opportunity_id]);
  } else if (row.policy_id) {
    const cols = existing
      ? ['internal_le_months', 'internal_le_provider', 'internal_le_date']
      : ['le_months', 'le_provider', 'le_date'];
    await q(
      `UPDATE insureds SET ${cols[0]} = $1, ${cols[1]} = $2, ${cols[2]} = $3,
              updated_at = now()
        WHERE id = (SELECT insured_id FROM policies WHERE id = $4)`,
      [row.le_months, provider, on, row.policy_id]);
  }
  const { rows } = await q(
    `UPDATE medical_reviews SET adopted_at = now(), adopted_by = $1::int
      WHERE id = $2 RETURNING *`, [uid || null, row.id]);
  return rows[0];
}

/**
 * The machine summary, streamed to the reviewer.
 *
 * The same route the desk has under /le-reports, reached through the
 * review instead -- the doctor holds no `can_le` grant and should not,
 * because that grant is permission to SPEND MONEY running the service.
 * He is reading what the desk already ran, on the one case he was asked
 * about. Never written down here; the service still holds it or it has
 * gone, and the screen says which.
 */
router.get('/medical-reviews/:id/summary.pdf', blockInvestors, wrap(async (req, res) => {
  const row = await oneReview(req, req.params.id);
  if (!row) return res.status(404).json({ error: 'That review is not on file' });
  if (!row.le_report_id)
    return res.status(404).json({ error: 'No summary was sent with this review.' });
  const { rows } = await q('SELECT * FROM le_reports WHERE id = $1', [row.le_report_id]);
  if (!rows[0]) return res.status(404).json({ error: 'That summary is no longer on file.' });
  const pdf = await casePdf(rows[0].case_id);
  await audit(req.user.uid, 'medical_review', row.id, 'read',
    `read the medical summary · ${describeOrigin(req)}`);
  const who = String(rows[0].initials || 'XX').replace(/[^A-Za-z0-9]/g, '') || 'XX';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition',
    `attachment; filename="${who}_Medical_Summary_and_LE_Analysis.pdf"`);
  res.send(pdf);
}));

/** The reviews on one case, for its own page. */
export async function medicalReviewsFor(kind, id) {
  const col = kind === 'policy' ? 'm.policy_id' : 'm.opportunity_id';
  const { rows } = await q(
    `${REVIEW_SELECT} WHERE ${col} = $1 ORDER BY m.requested_at DESC`, [id]);
  return rows;
}

/* ------------------------------------------------------------------ *
 * internal rate of return
 *
 * Every figure here comes from dated cash flows, never from an average.
 * A policy's return depends entirely on *when* each premium left and when
 * the check arrived, so the ledger is replayed date by date and solved.
 * ------------------------------------------------------------------ */

/**
 * The terminal inflow for a policy, and what to call it.
 *
 *  - paid claim      → the actual cheque, on the day it was received
 *  - matured, unpaid → the death benefit, assumed collected today
 *  - still in force  → the death benefit, as if the insured died today
 *  - lapsed          → nothing; a lapse is a total loss and should read as one
 *
 * The claim lands on the date the money arrived rather than the date of
 * death: carriers take weeks to pay, and that delay is a real cost to the
 * return, not an accounting nicety.
 */
function terminalFlow(p, asOf, lastOutflow = null) {
  const benefit = Number(p.benefit) || 0;
  if (p.status === 'Lapsed') return null;
  if (p.proceeds_amount != null)
    return { date: p.proceeds_received_on || p.matured_on || asOf,
             amount: Number(p.proceeds_amount), label: 'Death benefit received', actual: true };
  if (!benefit) return null;
  /* You cannot be paid before you have paid.
   *
   * A policy acquired next month, asked "what if the insured died today",
   * produces a claim dated before the purchase that funds it — and no rate
   * satisfies flows that arrive before the money that bought them, so the
   * screen showed a dash. Anchoring the assumption at the last outflow keeps
   * the timeline coherent and the question answerable. */
  const at = lastOutflow && lastOutflow > asOf ? lastOutflow : asOf;
  return { date: at, amount: benefit, actual: false,
           label: p.status === 'Matured' ? 'Death benefit (claim outstanding)' : 'Death benefit if matured today' };
}

/**
 * Cash flows for every policy the caller can see, share-weighted for an
 * investor. Two queries regardless of how many policies — the ledger is
 * fetched in one pass and bucketed in memory.
 */
/** Which policies each basis covers. Anything else is reported, not dropped. */
const BASIS_FILTER = {
  all: "pl.status <> 'Sold'",
  active: "pl.status NOT IN ('Matured','Sold','Lapsed')",
  realized: "pl.status = 'Matured'",
};

async function portfolioFlows(req, { onlyMatured = false, basis, fund = '' } = {}) {
  const scope = scopeId(req);
  const funds = fundScope(req);
  const vis = visibleTo('pl.id', 'pl.fund_id', 1, 2);
  const asOf = today();
  const filter = BASIS_FILTER[basis] || (onlyMatured ? BASIS_FILTER.realized : BASIS_FILTER.all);

  const { rows: policies } = await q(
    `SELECT pl.id, pl.policy_number, pl.status, pl.matured_on, pl.fund_code,
            pl.carrier_name, pl.product_type, pl.display_name,
            pl.insured_first, pl.insured_last, pl.insured_dob, pl.insured_gender,
            pl.proceeds_amount, pl.proceeds_received_on, pl.face_amount,
            COALESCE(pl.death_benefit, pl.face_amount) AS benefit,
            ${carryRate()} AS carry_pct,
            (${shareOf('pl.id', 1)}) AS my_pct,
            (${shareOf('pl.id', 1)}) / 100.0 AS factor
       FROM policy_latest pl
      WHERE ${filter} AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ','))) AND ${vis}`,
    [scope, funds, fund]
  );
  if (!policies.length) return { policies: [], byPolicy: new Map(), asOf };

  const { rows: txns } = await q(
    `SELECT policy_id, txn_date, txn_type, amount FROM transactions
      WHERE policy_id = ANY($1) ORDER BY txn_date, id`,
    [policies.map((p) => p.id)]
  );
  const ledger = new Map();
  for (const t of txns) {
    if (!ledger.has(t.policy_id)) ledger.set(t.policy_id, []);
    ledger.get(t.policy_id).push(t);
  }

  const byPolicy = new Map();
  for (const p of policies) {
    const factor = Number(p.factor) || 0;
    const raw = ledgerFlows(ledger.get(p.id) || [], factor);
    const lastOut = raw.reduce(
      (d, f) => (f.amount < 0 && (!d || f.date > d) ? f.date : d), null);
    const terminal = terminalFlow(p, asOf, lastOut);
    if (terminal) raw.push({ ...terminal, amount: terminal.amount * factor });
    /* An investor is shown their return after the managing partner's share
       of the profit, per case. Done here rather than at each of the dozen
       places a rate is displayed, so no screen can be missed — every rate,
       profit and multiple in the application is solved from these flows. */
    const pct = Number(p.carry_pct) || 0;
    const flows = scope === null || !pct ? raw : flowsAfterCarry(raw, pct);
    byPolicy.set(p.id, flows);
  }
  /* Deliberately no single combined series: every rate above this is pooled
     per policy by `poolFlows`, because simple interest needs one end date
     per policy and a book has more than one. */
  return { policies, byPolicy, asOf };
}

/** The policy's own cash-flow schedule, with both scenarios spelled out. */
router.get('/policies/:id/irr', wrap(async (req, res) => {
  const scope = scopeId(req);
  const funds = fundScope(req);
  const { rows } = await q(
    `SELECT pl.id, pl.policy_number, pl.status, pl.matured_on,
            pl.proceeds_amount, pl.proceeds_received_on,
            COALESCE(pl.death_benefit, pl.face_amount) AS benefit,
            pl.face_amount, pl.cash_surrender_value, pl.fund_id, pl.fund_code,
            ${carryRate()} AS carry_pct, pl.cost_of_capital_pct,
            (${shareOf('pl.id', 2)}) AS my_pct
       FROM policy_latest pl
      WHERE pl.id = $1 AND ${visibleTo('pl.id', 'pl.fund_id', 2, 3)}`,
    [req.params.id, scope, funds]
  );
  const p = rows[0];
  if (!p) return res.status(404).json({ error: 'Policy not found' });

  const { rows: txns } = await q(
    `SELECT txn_date, txn_type, amount, remarks FROM transactions
      WHERE policy_id = $1 ORDER BY txn_date, id`, [req.params.id]
  );

  // Investors see their slice. The rate itself is unchanged by scaling every
  // flow — a rate has no size — but the dollars beside it must be theirs.
  const factor = scope === null ? 1 : (Number(p.my_pct) || 0) / 100;
  const asOf = today();
  const base = ledgerFlows(txns, factor);

  const lastOutflow = base.reduce(
    (d, f) => (f.amount < 0 && (!d || f.date > d) ? f.date : d), null);
  const terminal = terminalFlow(p, asOf, lastOutflow);
  const gross = terminal
    ? [...base, { ...terminal, amount: terminal.amount * factor }]
    : base;
  const rate = Number(p.carry_pct) || 0;
  const withTerminal = scope === null || !rate ? gross : flowsAfterCarry(gross, rate);

  /* The dollar figures beside the rate have to be the same money the rate
     was solved on. `basis` is every dollar that went out on this policy at
     this investor's share — the same denominator the flows use — so the
     death benefit and any claim paid read net for them and gross for us. */
  const basis = base.reduce((sum, f) => sum + (f.amount < 0 ? -f.amount : 0), 0);
  const net = (v) => (v == null ? null
    : scope === null ? Number(v) : netOfCarry(Number(v), basis, rate));

  /* For us, the amount itself rather than the deduction. An investor never
     receives this block: `scope` is their id, and it is only built when
     there isn't one. Carry on a policy still running is what WOULD be due if
     it matured today; on a paid claim it is earned. The two are labelled
     rather than added. */
  const carry = scope === null && rate
    ? { ...policyCarry(gross), rate, earned: p.proceeds_amount != null,
        fund_code: p.fund_code }
    : null;

  res.json({
    policy_id: p.id,
    policy_number: p.policy_number,
    status: p.status,
    matured_on: p.matured_on,
    ...(carry ? { carry } : {}),
    proceeds_amount: p.proceeds_amount == null ? null
      : net(Number(p.proceeds_amount) * factor),
    proceeds_received_on: p.proceeds_received_on,
    death_benefit: net(Number(p.benefit || 0) * factor),
    cash_surrender_value: Number(p.cash_surrender_value || 0) * factor,
    my_pct: scope === null ? null : Number(p.my_pct),
    as_of: asOf,
    settled: p.proceeds_amount != null,
    ledger: base,                                    // outflows only, dated
    result: analyzeFlows(withTerminal),
    /* The firm's cost of capital on this policy, and the return after it.
       Administrators only (and stripped for anyone else at the edge). */
    ...(mayCoc(req) ? await (async () => {
      const overall = await overallCoc(req);
      const pct = effectiveCoc(p.cost_of_capital_pct, overall);
      return {
        cost_of_capital_pct: p.cost_of_capital_pct == null ? null : Number(p.cost_of_capital_pct),
        cost_of_capital_overall: overall,
        cost_of_capital: pct == null ? null : afterCostOfCapital(withTerminal, pct),
      };
    })() : {}),
  });
}));

/* ------------------------------------------------------------------ *
 * carried interest
 *
 * Ours, and only ever ours. An investor's screens have this deducted and
 * never name it; this endpoint is the other side of the same arithmetic and
 * is closed to them twice over — `blockInvestors` refuses the request, and
 * `requireRole('admin')` refuses everyone else besides.
 *
 * Administrators only rather than staff generally: what the firm earns is
 * not a portfolio manager's business, and a manager scoped to one entity
 * asking for "all entities" would be a question with an awkward answer.
 * ------------------------------------------------------------------ */

/* The words the screen uses, against the words `portfolioFlows` knows.
   Kept as a map rather than passed straight through: "matured" reading as
   "all" because the filter did not recognise it is the kind of silence that
   looks like working software. */
const CARRY_BASIS = { active: 'active', matured: 'realized', all: 'all' };

router.get('/carry', blockInvestors, requireRole('admin'), wrap(async (req, res) => {
  const asked = str(req.query.status) || 'all';
  const basis = CARRY_BASIS[asked];
  if (!basis)
    return res.status(400).json({ error: 'Status must be active, matured or all.' });
  const fund = fundParam(req.query.fund);
  const { policies, byPolicy } = await portfolioFlows(req, { basis, fund });

  const rows = policies.map((p) => {
    const rate = Number(p.carry_pct) || 0;
    const a = analyzeFlows(byPolicy.get(p.id) || []);
    const earned = p.proceeds_amount != null;
    return {
      id: p.id, policy_number: p.policy_number, carrier_name: p.carrier_name,
      product_type: p.product_type, fund_code: p.fund_code || '',
      display_name: p.display_name, insured_first: p.insured_first,
      insured_last: p.insured_last, status: p.status, matured_on: p.matured_on,
      carry_pct: rate,
      basis: a.invested, gross_return: a.returned, gross_profit: a.profit,
      carry: rate ? carryOn(a.returned, a.invested, rate) : 0,
      net_profit: a.profit - (rate ? carryOn(a.returned, a.invested, rate) : 0),
      /* Earned means the carrier has paid. Everything else is what WOULD be
         due if the claim were collected today — real, but not money. The two
         are never added together. */
      earned,
      rate: a.rate,
    };
  }).sort((x, y) => y.carry - x.carry);

  const byFund = new Map();
  let earned = 0, projected = 0;
  for (const r of rows) {
    const key = r.fund_code || '(no entity)';
    if (!byFund.has(key))
      byFund.set(key, { fund_code: key, carry_pct: r.carry_pct, policies: 0,
                        earned: 0, projected: 0, basis: 0, gross_profit: 0 });
    const b = byFund.get(key);
    b.policies++; b.basis += r.basis; b.gross_profit += r.gross_profit;
    if (r.earned) { b.earned += r.carry; earned += r.carry; }
    else { b.projected += r.carry; projected += r.carry; }
  }

  res.json({
    status: asked,
    fund,
    rows,
    totals: { earned, projected, policies: rows.length,
              charged: rows.filter((r) => r.carry_pct > 0).length },
    byFund: [...byFund.values()].sort((a2, b2) => (a2.fund_code < b2.fund_code ? -1 : 1)),
  });
}));

/* ------------------------------------------------------------------ *
 * premium optimization
 *
 * A servicing firm is paid to work out the smallest premium stream that
 * keeps a policy in force to maturity, and sends back a workbook: sixty
 * years of monthly figures, with a note on the reasoning.
 *
 * It is filed here as REFERENCE and it stays reference. Nothing reads it
 * to decide what is due — a premium that has to be paid is an entry
 * somebody made on the servicing calendar, and it stays that way. Wiring
 * a stream into premiums due would turn seven hundred rows of somebody
 * else's model into seven hundred bills nobody approved.
 *
 * Administrators and managers only. It is working material for whoever
 * decides what to fund; an investor is asked for money, not for an
 * opinion on the actuarial model behind it.
 * ------------------------------------------------------------------ */

/** The policy a stream says it is about, if the reader may see it. */
async function matchStreamPolicy(req, policyNumber) {
  const wanted = String(policyNumber || '').replace(/[\s-]/g, '').toUpperCase();
  if (!wanted) return null;
  const { rows } = await q(
    `SELECT pl.id, pl.policy_number, pl.carrier_name, pl.status, pl.fund_code,
            pl.face_amount,
            COALESCE(NULLIF(pl.display_name, ''),
                     TRIM(COALESCE(pl.insured_first,'') || ' ' || COALESCE(pl.insured_last,'')))
              AS insured_name
       FROM policy_latest pl
      WHERE UPPER(REPLACE(REPLACE(pl.policy_number, ' ', ''), '-', '')) = $3
        AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}
      LIMIT 2`,
    [scopeId(req), fundScope(req), wanted]);
  /* Two policies with the same number is a data problem, not a match. Say
     so rather than picking one. */
  if (rows.length !== 1) return rows.length ? { ambiguous: true } : null;
  return rows[0];
}

/**
 * Read the file and say what it contains — without writing anything.
 *
 * The confirm step exists because a premium optimization is a document
 * about one policy, and attaching it to the wrong one would put somebody
 * else's numbers in front of whoever is deciding what to fund. So the
 * parse comes back with the policy it matched and the insured's name, and
 * a person says yes.
 */
export async function previewPremiumStream(req, res) {
  const file = (req.files?.file || [])[0];
  if (!file) return res.status(400).json({ error: 'No file uploaded' });
  let read;
  try {
    read = readPremiumStream(file.buffer, file.originalname || '');
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (!read.rows.length)
    return res.status(400).json({ error: 'That file has no dated premiums in it' });

  const match = await matchStreamPolicy(req, read.header.policy_number);
  res.json({
    ...read,
    match: match && !match.ambiguous ? match : null,
    matched: !!(match && !match.ambiguous),
    ambiguous: !!match?.ambiguous,
    years: byYear(read.rows).map((y) => ({ year: y.year, total: y.total, payments: y.payments })),
  });
}

/** File it, against the policy the caller confirmed. */
export async function storePremiumStream(req, res) {
  const file = (req.files?.file || [])[0];
  if (!file) return res.status(400).json({ error: 'No file uploaded' });
  const policyId = int(req.body.policy_id);
  if (!policyId) return res.status(400).json({ error: 'Choose the policy this belongs to' });
  if (!(await assertPolicyInScope(req, policyId)))
    return res.status(404).json({ error: 'Policy not found' });

  let read;
  try {
    read = readPremiumStream(file.buffer, file.originalname || '');
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (!read.rows.length)
    return res.status(400).json({ error: 'That file has no dated premiums in it' });

  const h = read.header;
  const client = await pool.connect();
  let streamId;
  try {
    await client.query('BEGIN');
    const { rows: made } = await client.query(
      `INSERT INTO premium_streams (policy_id, file_name, policy_number, insured_name,
                                    carrier_name, face_amount, effective_date, maturity_date,
                                    premium_type, comments, source, note, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [policyId, h.file_name, h.policy_number, h.insured_name, h.carrier_name,
       h.face_amount, h.effective_date, h.maturity_date, h.premium_type, h.comments,
       str(req.body.source), str(req.body.note), req.user.uid]);
    streamId = made[0].id;
    /* One statement rather than seven hundred round trips. */
    const values = read.rows.map((_, i) =>
      `($1, $${i * 3 + 2}, $${i * 3 + 3}, $${i * 3 + 4})`).join(',');
    const params = [streamId];
    for (const r of read.rows) params.push(r.due_date, r.amount, r.death_benefit);
    await client.query(
      `INSERT INTO premium_stream_rows (stream_id, due_date, amount, death_benefit)
       VALUES ${values}`, params);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }

  await audit(req.user.uid, 'premium_stream', streamId, 'create',
    `${h.file_name || 'premium optimization'} · ${h.policy_number || 'no policy number'} · `
    + `${read.rows.length} dated premiums · ${h.premium_type || 'type not stated'}`);
  res.status(201).json({ id: streamId, ...read.summary, skipped: read.problems.length });
}

router.get('/premium-streams', blockInvestors, adminOrManager, wrap(async (req, res) => {
  const policyId = int(req.query.policy_id);
  const { rows } = await q(
    `SELECT s.id, s.policy_id, s.file_name, s.policy_number, s.insured_name, s.carrier_name,
            s.face_amount, s.effective_date, s.maturity_date, s.premium_type, s.comments,
            s.source, s.note, s.uploaded_at, u.full_name AS uploaded_by,
            pl.policy_number AS on_policy_number, pl.carrier_name AS on_carrier,
            pl.fund_code,
            COALESCE(NULLIF(pl.display_name, ''),
                     TRIM(COALESCE(pl.insured_first,'') || ' ' || COALESCE(pl.insured_last,'')))
              AS on_insured,
            (SELECT COUNT(*)::int FROM premium_stream_rows r WHERE r.stream_id = s.id) AS payments,
            (SELECT MIN(r.due_date) FROM premium_stream_rows r WHERE r.stream_id = s.id) AS first_due,
            (SELECT MAX(r.due_date) FROM premium_stream_rows r WHERE r.stream_id = s.id) AS last_due,
            (SELECT COALESCE(SUM(r.amount),0) FROM premium_stream_rows r
              WHERE r.stream_id = s.id AND r.due_date < CURRENT_DATE + 365) AS next_12mo
       FROM premium_streams s
       JOIN policy_latest pl ON pl.id = s.policy_id
       LEFT JOIN users u ON u.id = s.uploaded_by
      WHERE ($3::int IS NULL OR s.policy_id = $3)
        AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}
      ORDER BY pl.insured_last, pl.policy_number, s.uploaded_at DESC`,
    [scopeId(req), fundScope(req), policyId || null]);
  res.json(rows);
}));

router.get('/premium-streams/:id', blockInvestors, adminOrManager, wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT s.*, u.full_name AS uploaded_by_name, pl.fund_code,
            pl.policy_number AS on_policy_number,
            COALESCE(NULLIF(pl.display_name, ''),
                     TRIM(COALESCE(pl.insured_first,'') || ' ' || COALESCE(pl.insured_last,'')))
              AS on_insured
       FROM premium_streams s
       JOIN policy_latest pl ON pl.id = s.policy_id
       LEFT JOIN users u ON u.id = s.uploaded_by
      WHERE s.id = $3 AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}`,
    [scopeId(req), fundScope(req), int(req.params.id)]);
  const stream = rows[0];
  if (!stream) return res.status(404).json({ error: 'Premium optimization not found' });

  const { rows: paid } = await q(
    `SELECT due_date, amount, death_benefit FROM premium_stream_rows
      WHERE stream_id = $1 ORDER BY due_date`, [stream.id]);
  const years = byYear(paid.map((r) => ({
    due_date: String(r.due_date).slice(0, 10),
    amount: Number(r.amount) || 0,
    death_benefit: r.death_benefit === null ? null : Number(r.death_benefit),
  })));
  res.json({ ...stream, years,
    payments: paid.length,
    total: years.reduce((n, y) => n + y.total, 0) });
}));

router.delete('/premium-streams/:id', blockInvestors, adminOrManager, wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT s.id, s.file_name, s.policy_number FROM premium_streams s
       JOIN policy_latest pl ON pl.id = s.policy_id
      WHERE s.id = $3 AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}`,
    [scopeId(req), fundScope(req), int(req.params.id)]);
  if (!rows[0]) return res.status(404).json({ error: 'Premium optimization not found' });
  await q('DELETE FROM premium_streams WHERE id = $1', [rows[0].id]);
  await audit(req.user.uid, 'premium_stream', rows[0].id, 'delete',
    `${rows[0].file_name || 'premium optimization'} · ${rows[0].policy_number}`);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ *
 * maturities
 *
 * A policy leaves the active book the moment its qualifying death is
 * recorded — the database trigger does that, so it happens no matter which
 * route the date arrived by. This endpoint is the register of what has
 * matured and what has been collected against it.
 * ------------------------------------------------------------------ */

router.get('/maturities', wrap(async (req, res) => {
  const scope = scopeId(req);
  const funds = fundScope(req);
  // Same entity filter as the dashboard, applied to the rows, the totals
  // and the realized return together — a return computed over one book and
  // shown above totals for another would be worse than no filter at all.
  const fund = fundParam(req.query.fund);
  const w = `(${shareOf('pl.id', 1)} / 100.0)`;
  const vis = `${visibleTo('pl.id', 'pl.fund_id', 1, 2)} AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))`;

  // Death benefit at maturity is the carrier's last reported figure, falling
  // back to the face amount when no snapshot was ever taken.
  const benefit = 'COALESCE(pl.death_benefit, pl.face_amount)';
  /* Money coming back, after the managing partner's share of the profit —
     gross for staff, net for an investor. The basis is that policy's own
     ledger, which is what the carry is calculated against. */
  const netBenefit = afterCarry(benefit, 'pl.total_invested', 1);
  const netProceeds = afterCarry('pl.proceeds_amount', 'pl.total_invested', 1);

  const [rows, totals] = await Promise.all([
    q(`SELECT pl.id, pl.policy_number, pl.carrier_name, pl.product_type,
              pl.fund_code, pl.display_name, pl.insured_first, pl.insured_last,
              pl.insured_dob, pl.insured_gender, pl.status,
              pl.matured_on, ${netProceeds}       AS proceeds_amount,
              pl.proceeds_received_on,
              pl.face_amount, ${netBenefit}       AS death_benefit,
              pl.total_invested, pl.total_acquisition, pl.total_premiums,
              /* Staff only, and absent rather than nulled for an investor:
                 what the house takes is not on their register, and their
                 figures above are already net of it. */
              /* Administrators only — see the strip below. Selected for
                 every staff caller and removed in JS rather than
                 branched on here, because the role is not a query
                 parameter and a second SQL path is a second thing to
                 keep right. */
              CASE WHEN $1::int IS NULL THEN pl.commission_pct END AS commission_pct,
              CASE WHEN $1::int IS NULL THEN ${carryRate()} END    AS effective_pct,
              CASE WHEN $1::int IS NULL THEN pl.sheet_show_ledger END
                                                                  AS sheet_show_ledger,
              CASE WHEN $1::int IS NULL THEN pl.cost_of_capital_pct END
                                                                  AS cost_of_capital_pct,
              ${shareOf('pl.id', 1)}              AS my_pct,
              (SELECT COUNT(*)::int FROM policy_insureds pi WHERE pi.policy_id = pl.id) + 1
                                                   AS lives_count
         FROM policy_latest pl
        WHERE pl.status = 'Matured' AND ${vis}
        ORDER BY pl.matured_on DESC NULLS LAST, pl.policy_number`,
      [scope, funds, fund]),
    q(`SELECT COUNT(*)::int                                     AS policy_count,
              COUNT(pl.proceeds_amount)::int                    AS paid_count,
              COALESCE(SUM(${netBenefit} * ${w}), 0)            AS total_death_benefit,
              COALESCE(SUM(${netProceeds} * ${w}), 0)           AS total_proceeds,
              COALESCE(SUM(pl.total_invested * ${w}), 0)        AS total_invested,
              COALESCE(SUM(pl.total_acquisition * ${w}), 0)     AS total_acquisition,
              COALESCE(SUM(CASE WHEN pl.proceeds_amount IS NULL
                                THEN ${netBenefit} * ${w} END), 0)
                                                                AS outstanding_benefit
         FROM policy_latest pl
        WHERE pl.status = 'Matured' AND ${vis}`, [scope, funds, fund]),
  ]);

  // Return on each matured policy, and one rate across all of them together.
  const admin = req.user?.role === 'admin';
  const { policies, byPolicy } = await portfolioFlows(req, { onlyMatured: true, fund });
  const cocOverall = mayCoc(req) ? await overallCoc(req) : null;
  const withReturn = rows.rows.map((row) => {
    /* WHAT THE HOUSE TAKES IS THE ADMINISTRATORS'.
       Absent rather than null, and absent for a manager as much as for
       an investor: a portfolio manager runs a book, and what the firm
       earns out of it is not part of that work. A key called
       `commission_pct` sitting in the payload — even empty — is the
       arrangement announcing itself on a screen it has no business
       on. */
    const r = { ...row };
    if (!admin) {
      delete r.commission_pct; delete r.effective_pct; delete r.sheet_show_ledger;
    }
    const flows = byPolicy.get(r.id) || [];
    const a = analyzeFlows(flows);
    /* For staff these flows are GROSS -- `portfolioFlows` only nets an
       investor's -- so the investor's own answer has to be solved here.
       Solved rather than estimated: the commission comes off the final
       inflow, on its own date, which is what the rate is sensitive to.
       A percentage subtracted from the gross rate would be a different
       number and a wrong one. */
    const pct = admin ? Number(row.effective_pct) || 0 : 0;
    const net = pct ? analyzeFlows(flowsAfterCarry(flows, pct)) : a;
    return { ...r, rate: a.rate, rate_days: a.days, rate_short: a.short_period,
             rate_ambiguous: a.ambiguous, multiple: a.multiple,
             ...(admin ? {
               commission: pct ? carryOn(a.returned, a.invested, pct) : 0,
               gross_profit: a.profit,
               /* What the investor is left with, and the rate they see.
                  Equal to the gross pair when nothing is charged, which
                  is the honest answer rather than a blank. */
               net_profit: a.profit - (pct ? carryOn(a.returned, a.invested, pct) : 0),
               net_rate: net.rate,
               net_compound_rate: net.compound_rate,
             } : {}),
             ...(mayCoc(req) && effectiveCoc(row.cost_of_capital_pct, cocOverall) != null ? {
               cost_of_capital: afterCostOfCapital(flows,
                 effectiveCoc(row.cost_of_capital_pct, cocOverall)),
             } : {}),
             /* Both, always. Simple interest is the headline because it is
                what the office quotes; the compounded rate is what an
                investor comparing this against a bond will reach for, and
                sending only one invites somebody to assume it is the
                other. */
             compound_rate: a.compound_rate };
  });

  /* Two different questions, and the headline is the first one.
   *
   *   realized — what the book has actually returned. Only claims the
   *     carrier has paid, and each one's inflow dated the day the cheque
   *     arrived. That is a fact, and it is what every paid row on the
   *     screen already shows.
   *
   *   assumed — the same calculation with every outstanding claim treated
   *     as if it were collected today. Useful, but it is a projection, and
   *     showing it under the word "realized" overstates the return on a
   *     book with claims still in the post: an unpaid claim assumed
   *     collected today has had no time to run, so it flatters the rate.
   *
   * Both go over, so the screen can lead with whichever it actually has and
   * label it honestly. Neither is an average of the per-policy rates — that
   * would weight a $50k position the same as a $5m one. */
  const paidIds = new Set(policies.filter((p) => p.proceeds_amount != null).map((p) => p.id));
  const paidFlows = [...paidIds].map((id) => byPolicy.get(id) || []);

  /* Carried interest on the maturities — ours, and only ever ours. Split the
     way the register itself splits: earned on claims the carrier has paid,
     and outstanding on claims still to come. Adding them together would
     report money that has not arrived as though it had. */
  const carryRows = scope !== null ? null : policies.map((p) => {
    const rate = Number(p.carry_pct) || 0;
    const a = analyzeFlows(byPolicy.get(p.id) || []);
    return {
      policy_id: p.id, fund_code: p.fund_code || '', rate,
      paid: p.proceeds_amount != null,
      carry: rate ? carryOn(a.returned, a.invested, rate) : 0,
    };
  });
  const carrySummary = carryRows === null ? null : (() => {
    const byFund = new Map();
    let earned = 0, outstanding = 0;
    for (const r of carryRows) {
      const key = r.fund_code || '(no entity)';
      if (!byFund.has(key))
        byFund.set(key, { fund_code: key, earned: 0, outstanding: 0, policies: 0, rate: r.rate });
      const b = byFund.get(key);
      b.policies++;
      if (r.paid) { b.earned += r.carry; earned += r.carry; }
      else { b.outstanding += r.carry; outstanding += r.carry; }
    }
    return {
      earned, outstanding,
      byFund: [...byFund.values()].sort((a2, b2) => (a2.fund_code < b2.fund_code ? -1 : 1)),
      byPolicy: Object.fromEntries(carryRows.map((r) => [r.policy_id, r.carry])),
    };
  })();

  res.json({
    rows: withReturn,
    totals: totals.rows[0],
    /* Kept under its old name so nothing reading this endpoint breaks, and
       it remains the right figure for "what if everything landed today". */
    portfolio: poolFlows([...byPolicy.values()]),
    realized: { ...poolFlows(paidFlows), policy_count: paidIds.size },
    ...(carrySummary ? { carry: carrySummary } : {}),
    scopedToInvestor: scope !== null,
  });
}));

/**
 * The maturity one-pager: what a closed case looks like on one sheet.
 *
 * Assembled here and drawn in `maturity-pdf.js`, from this policy's own
 * ledger rather than from anything a screen posted — so the paper and
 * the register cannot drift.
 *
 * Staff only. It was briefly offered to investors as their own share,
 * net; it is not, because the sheet is the desk's reading of a closed
 * case — gross figures, the commission, the whole ledger — and what an
 * investor is owed is already on their register and their statements.
 */
router.get('/policies/:id/maturity.pdf', blockInvestors, blockMedical,
  inPolicyScope('id'), wrap(async (req, res) => {
  /* The office's sheet, and only the office's. An investor's statement
     is the Realized register and the reports built for them; this page
     carries the gross figures and what the house took out of them,
     which is the desk's side of the same trade. */
  const scope = null;
  const { rows } = await q(
    `SELECT pl.*, ${carryRate()} AS carry_pct, ${shareOf('pl.id', 1)} AS my_pct,
            /* terminalFlow reads a column called "benefit", and a
               SELECT of pl.* has no such column -- without this the
               claim never enters the flows and a paid case reads as a
               total loss. */
            COALESCE(pl.death_benefit, pl.face_amount) AS benefit,
            i.first_name, i.last_name, i.dob, i.date_of_death,
            i.le_months, i.le_provider
       FROM policy_latest pl
       LEFT JOIN insureds i ON i.id = pl.insured_id
      WHERE pl.id = $2`, [scope, req.params.id]);
  const p = rows[0];
  if (!p) return res.status(404).json({ error: 'Policy not found' });
  if (p.status !== 'Matured')
    return res.status(400).json({
      error: 'This sheet is for a matured policy. Record the date of death first.' });

  const { rows: txns } = await q(
    `SELECT txn_date, txn_type, amount, remarks FROM transactions
      WHERE policy_id = $1 ORDER BY txn_date, id`, [req.params.id]);

  /* Whole-policy figures throughout: this is the desk's sheet and the
     desk owns the case, not a slice of it. */
  const factor = 1;
  const asOf = today();
  const base = ledgerFlows(txns, factor);
  const lastOut = base.reduce((d, f) => (f.amount < 0 && (!d || f.date > d) ? f.date : d), null);
  const terminal = terminalFlow(p, asOf, lastOut);
  const gross = terminal ? [...base, { ...terminal, amount: terminal.amount * factor }] : base;

  /* GROSS, and only gross. This sheet reports the case: what it cost,
     what came back, and the rate that pair produced. The commission and
     the return after it are the office's own reading of the same case
     and live in the portal, on the Maturities register, where the
     person who set the rate can see both sides of it. */
  const g = analyzeFlows(gross);

  const sum = (types) => txns
    .filter((t) => types.includes(t.txn_type))
    .reduce((x, t) => x + Number(t.amount || 0) * factor, 0);
  const premiumCount = txns.filter((t) => t.txn_type === 'Premium Payment').length;
  const acquired = txns.find((t) => t.txn_type === 'Acquisition Cost')?.txn_date
    || p.acquisition_date || null;

  const ageAt = (dob, on) => {
    if (!dob || !on) return null;
    const b = new Date(`${String(dob).slice(0, 10)}T00:00:00Z`);
    const d = new Date(`${String(on).slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(b.getTime()) || Number.isNaN(d.getTime())) return null;
    let age = d.getUTCFullYear() - b.getUTCFullYear();
    if (d.getUTCMonth() < b.getUTCMonth()
      || (d.getUTCMonth() === b.getUTCMonth() && d.getUTCDate() < b.getUTCDate())) age -= 1;
    return age >= 0 && age < 130 ? age : null;
  };

  const name = String(p.display_name
    || `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'The insured');

  const sheet = {
    policy_number: p.policy_number,
    carrier_name: p.carrier_name,
    product_type: p.product_type,
    fund_code: p.fund_code,
    insured: name,
    acquired_on: acquired,
    matured_on: p.matured_on,
    proceeds_received_on: p.proceeds_received_on,
    settled: p.proceeds_amount != null,
    days: g.days,
    age_at_death: ageAt(p.dob, p.matured_on),
    le_months: p.le_months || null,
    acquisition_cost: sum(['Acquisition Cost']),
    premiums_paid: sum(['Premium Payment']),
    premium_count: premiumCount,
    other_costs: sum(['Fee', 'Servicing', 'Commission']),
    other_income: sum(['Withdrawal']),
    total_invested: g.invested,
    death_benefit: Number(p.death_benefit || p.face_amount || 0),
    proceeds_amount: p.proceeds_amount == null ? null : Number(p.proceeds_amount),
    returned: g.returned,
    profit: g.profit,
    /* NO COMMISSION ON THE PAPER. The sheet is the case as it
       performed; what the house takes out of it is read in the portal,
       by the people who set it. Kept out of the payload entirely rather
       than passed and ignored, so it cannot be printed by accident. */
    /* Whether the sheet itemises the ledger. Off, it stops at the
       totals — which is the whole of what most readers want, and the
       page stays one page. */
    show_flows: !!p.sheet_show_ledger,
    multiple: g.multiple,
    /* Gross, always. The rate on this page is what the case returned,
       before anything the office charges against it. */
    rate: g.rate,
    compound_rate: g.compound_rate,
    flows: gross.map((f) => ({
      date: f.date,
      what: f.label || (Number(f.amount) < 0 ? 'Paid out' : 'Received'),
      amount: f.amount,
    })),
    /* `as_of` still goes over — the sheet dates an unpaid claim's
       assumed collection by it. Who prepared it does not: the footer
       that said so came off the page. */
    as_of: asOf,
    /* How often the IRR on the sheet compounds, as the screen it was
       downloaded from was set. Annually unless asked. */
    compounding: ['annual', 'monthly', 'daily'].includes(str(req.query.compounding))
      ? str(req.query.compounding) : 'annual',
  };

  await audit(req.user.uid, 'policy', Number(req.params.id), 'read',
    `downloaded the maturity summary · ${describeOrigin(req)}`);
  const slug = String(p.policy_number || `policy-${p.id}`)
    .replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${slug}-maturity.pdf"`);
  res.send(maturityPdf(sheet));
}));

/**
 * The commission on one policy.
 *
 * A percentage of the profit after costs, charged on this case instead
 * of the entity's standing rate. Administrators only: it decides what
 * the investors on that policy are paid, and it is not a servicing
 * detail.
 *
 * An empty value CLEARS it, which is not the same as zero. Cleared
 * means "the entity's agreement stands"; zero means "nothing is charged
 * on this one", and a book of record has to be able to say both.
 */
router.put('/policies/:id/commission', blockInvestors, blockMedical, requireRole('admin'),
  inPolicyScope('id'), wrap(async (req, res) => {
    const given = req.body.commission_pct;
    const clear = given === null || given === undefined || String(given).trim() === '';
    const pct = clear ? null : num(given);
    if (!clear && (pct === null || pct < 0 || pct > 100))
      return res.status(400).json({ error: 'A commission between 0 and 100 per cent.' });
    /* Whether it is named on the one-pager. Sent with the rate because
       the two are decided in the same breath, and left as it was when
       the client does not mention it. */
    /* Null when the client did not mention it, so a dialog that only
       changes the rate cannot silently clear a tick box. */
    const flag = (k) => (k in req.body
      ? !!(req.body[k] === true || req.body[k] === 'true') : null);
    /* Whether the sheet itemises the ledger. Set from the same dialog
       because it is the other answer to "what does this page say", and
       left alone when the client does not mention it. */
    const ledger = flag('show_ledger');
    const { rows } = await q(
      `UPDATE policies SET commission_pct = $1::numeric,
              sheet_show_ledger = COALESCE($3::boolean, sheet_show_ledger),
              updated_at = now()
        WHERE id = $2
        RETURNING policy_number, commission_pct, sheet_show_ledger`,
      [pct, req.params.id, ledger]);
    if (!rows[0]) return res.status(404).json({ error: 'Policy not found' });
    await audit(req.user.uid, 'policy', Number(req.params.id), 'update',
      clear ? `${rows[0].policy_number} · commission cleared — the entity's rate stands`
        : `${rows[0].policy_number} · commission set to ${pct}% of the profit`);
    res.json(rows[0]);
  }));

/** Record (or clear) what the carrier actually paid on a matured policy. */
router.put('/policies/:id/proceeds', canEdit, inPolicyScope('id'), wrap(async (req, res) => {
  const { rows: cur } = await q(
    'SELECT policy_number, status, matured_on FROM policies WHERE id = $1', [req.params.id]);
  if (!cur[0]) return res.status(404).json({ error: 'Policy not found' });
  if (cur[0].status !== 'Matured')
    return res.status(400).json({
      error: 'Proceeds can only be recorded once the policy has matured. Add the date of death first.' });

  const amount = num(req.body.proceeds_amount);
  const on = date(req.body.proceeds_received_on);
  if (amount !== null && amount < 0)
    return res.status(400).json({ error: 'Proceeds cannot be negative' });

  const { rows } = await q(
    `UPDATE policies SET proceeds_amount = $1, proceeds_received_on = $2, updated_at = now()
      WHERE id = $3 RETURNING id, proceeds_amount, proceeds_received_on`,
    [amount, on, req.params.id]
  );
  await audit(req.user.uid, 'policy', Number(req.params.id), 'update',
    amount === null
      ? `proceeds cleared on ${cur[0].policy_number}`
      : `proceeds ${amount} received ${on || 'date not given'} on ${cur[0].policy_number}`);
  res.json(rows[0]);
}));

/* ------------------------------------------------------------------ *
 * servicing calendar + lapse risk
 * ------------------------------------------------------------------ */

router.get('/servicing', wrap(async (req, res) => {
  const scope = scopeId(req);
  const funds = fundScope(req);
  // Same entity filter the dashboard uses, so the two agree when one is set.
  const fund = fundParam(req.query.fund);
  /* The whole-book query that used to stand here is gone with the
     derived alerts it fed. It read every in-force policy with its latest
     snapshot on every load of this screen, to compute months of cover
     and how stale each statement was — and nothing on the page reads
     either any more. A query kept for a caller that no longer exists is
     a page that is slower for no reason. What the screen needs now comes
     from the servicing calendar, which is queried below. */

  /* Investors get dates, not servicing work.
     Lapse risk, stale carrier statements and overdue premiums are things
     somebody here is already chasing. On an investor's screen they are an
     alarm about a policy they hold a fraction of and cannot act on, and the
     only effect is a phone call. They see what is coming and what it costs
     them; the rest is the manager's job. */
  /* ALERTS ARE SCHEDULED PREMIUMS, AND NOTHING ELSE.
     This list used to be derived as well as scheduled: months of cover
     the account value could absorb at the current cost of insurance, and
     how long since a carrier statement. Both were true and neither was
     an errand. A book of forty policies raised an alert on most of them
     every day, none of which asked anybody to do anything, and a list
     that is red every morning is a list nobody reads — which is how the
     one row that IS an errand gets lost.
     What remains is a premium somebody put on the calendar with a date
     against it. That is a thing a person must do, on a day, or the
     policy lapses.
     The coverage figure has not gone anywhere: it is on the policy's own
     page, beside the account value it is computed from, which is where
     somebody weighing that policy is already looking. */
  const alerts = [];

  /* Scheduled next steps join the calendar as alerts of their own. A note
     written six months ago is only useful if it comes back at you on the day
     it matters, and the servicing screen is where somebody is already
     looking. Investors get none of these — they are internal work. */
  /* For staff this is the next 45 days of work. For an investor it is every
     scheduled premium still ahead, whenever it falls, weighted to their share
     — they are being told what they will be asked to fund, not chased. */
  const steps = await q(
    `SELECT r.id AS reminder_id, r.due_date, r.kind, r.note,
            r.amount * (CASE WHEN $1::int IS NULL THEN 1 ELSE ${shareOf('pl.id', 1)} / 100.0 END)
                                                        AS amount,
            r.amount                                    AS amount_full,
            ${shareOf('pl.id', 1)}                      AS my_pct,
            (r.due_date - CURRENT_DATE) AS days_until_due,
            pl.id, pl.policy_number, pl.carrier_name, pl.display_name,
            pl.insured_first, pl.insured_last, pl.insured_gender, pl.status
       FROM policy_reminders r JOIN policy_latest pl ON pl.id = r.policy_id
      WHERE r.done_at IS NULL
        AND ($1::int IS NULL OR (r.kind = 'Premium' AND r.due_date >= CURRENT_DATE))
        /* Staff: follow-ups for the next six weeks, but EVERY scheduled
           premium still ahead — this is now the only source of what is due,
           so cutting it at 45 days would cut the forecast off with it. */
        AND ($1::int IS NOT NULL
             OR r.due_date <= CURRENT_DATE + 45
             OR (r.kind = 'Premium' AND r.due_date >= CURRENT_DATE))
        AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))
        AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}
      ORDER BY r.due_date`,
    [scope, funds, fund]);
  if (!isInvestor(req)) {
    for (const r of steps.rows) {
      /* Premiums only. A follow-up is a note somebody wrote to
         themselves and it is on that policy's own schedule, where they
         will find it; a premium is money that has to leave a bank
         account by a date or the policy lapses. */
      if (r.kind !== 'Premium') continue;
      // The list reaches years out; the alert list is this month and next.
      if (r.days_until_due > 45) continue;
      const name = r.display_name || `${r.insured_first || ''} ${r.insured_last || ''}`.trim();
      const d = r.days_until_due;
      const when = d < 0 ? `${Math.abs(d)} day${Math.abs(d) === 1 ? '' : 's'} overdue`
        : d === 0 ? 'due today'
          : `due in ${d} day${d === 1 ? '' : 's'}`;
      const what = `Scheduled premium${r.amount
        ? ` of about ${Number(r.amount).toLocaleString('en-US',
          { style: 'currency', currency: 'USD' })}` : ''}`;
      /* RED MEANS THE DATE HAS PASSED, and nothing else means red.
         An amber band for "due in a fortnight" put half the list in a
         warning colour permanently, and a colour that is always on
         carries no information. A premium that is merely coming up is
         information; a premium that is late is a problem. */
      alerts.push({
        ...r, insured: name, scheduled: true,
        severity: d < 0 ? 'critical' : 'info',
        reason: `${what} ${when}${r.note ? ` — ${r.note}` : ''}`,
      });
    }
  }

  const rank = { critical: 0, serious: 1, warning: 2, info: 3 };
  alerts.sort((a, b) => rank[a.severity] - rank[b.severity]);

  /* What is coming up, from the servicing calendar and nowhere else.
     `premium_required` and `next_premium_due` on the policy record describe
     the policy; a premium that has to be paid is an entry somebody made on
     this screen, with the amount they entered. Shaped like the old rows so
     the page reads the same field names. */
  const upcoming = steps.rows
    .filter((r) => r.kind === 'Premium' && r.days_until_due >= 0)
    .map((r) => ({
      id: r.id, policy_number: r.policy_number, carrier_name: r.carrier_name,
      display_name: r.display_name, insured_first: r.insured_first,
      insured_last: r.insured_last, insured_gender: r.insured_gender,
      status: r.status,
      next_premium_due: r.due_date,
      premium_required: r.amount, premium_required_full: r.amount_full,
      my_pct: r.my_pct, premium_mode: 'Scheduled',
      days_until_due: r.days_until_due, note: r.note, reminder_id: r.reminder_id,
    }));
  res.json({ upcoming, alerts, scheduled: steps.rows });
}));

/* ------------------------------------------------------------------ *
 * investors and fractional ownership
 * ------------------------------------------------------------------ */

const INVESTOR_FIELDS = {
  name: str, legal_name: str, investor_type: str, email: str,
  phone: str, tax_id_last4: str, notes: str,
  address_line1: str, address_line2: str, city: str, state: str,
  postal_code: str, country: str,
  // Whose client they are. Only an administrator may set it.
  fund_id: int,
  /* Whether they are still a client. The softer answer to "delete this
     investor": every figure and every signature stays exactly where it is,
     and they drop off the lists. Administrators only, like the entity. */
  is_active: (v) => v === true || v === 'true',
};

router.get('/investors', blockInvestors, staffOnly, wrap(async (req, res) => {
  const search = str(req.query.search);
  const funds = fundScope(req);
  /* A manager sees three kinds of investor:
       - the ones assigned to one of their entities, which is the
         relationship an administrator set when the account was opened;
       - the ones holding a position inside one of their entities, which
         is where the money actually is;
       - any an administrator has granted them by name, so a new deal can
         be taken to an existing client without keying in a duplicate.
     The figures shown still cover only their own entities, so somebody
     visible for one of the other two reasons reads as zero here rather
     than exposing a book that is not theirs to see. */
  const granted = grantedInvestors(req);
  const { rows } = await q(
    `SELECT inv.*, f.code AS fund_code, f.name AS fund_name,
            COALESCE((SELECT array_agg(xf.fund_id ORDER BY ff.code) FROM investor_funds xf
                        JOIN funds ff ON ff.id = xf.fund_id WHERE xf.investor_id = inv.id), '{}') AS fund_ids,
            COALESCE((SELECT string_agg(ff.code, ', ' ORDER BY ff.code) FROM investor_funds xf
                        JOIN funds ff ON ff.id = xf.fund_id WHERE xf.investor_id = inv.id), '') AS fund_codes,
            /* Whether they can sign in, and as what. Staff-only — this route
               already is — and it is the address, never anything about the
               password. It is here so the investor form can say "already
               signs in as…" rather than offering to open a second login. */
            (SELECT u.email FROM users u WHERE u.investor_id = inv.id LIMIT 1) AS login_email,
            /* pl.id, not pi.id: the scope and status filters live on the
               join to policy_latest, so counting the link row would count
               a position held in somebody else's entity even while its
               money reads as zero. */
            COUNT(pl.id)::int AS position_count,
            COALESCE(SUM(COALESCE(pl.death_benefit, pl.face_amount) * pi.pct / 100.0), 0) AS death_benefit,
            COALESCE(SUM(pl.total_invested * pi.pct / 100.0), 0) AS invested,
            COALESCE(SUM(pl.cash_surrender_value * pi.pct / 100.0), 0) AS csv
       FROM investors inv
       LEFT JOIN funds f ON f.id = inv.fund_id
       LEFT JOIN policy_investors pi ON pi.investor_id = inv.id
       LEFT JOIN policy_latest pl ON pl.id = pi.policy_id
                                 AND pl.status NOT IN ('Lapsed','Sold','Matured')
                                 AND ($2::int[] IS NULL OR pl.fund_id = ANY($2))
      WHERE ($1 = '' OR inv.name ILIKE '%'||$1||'%' OR inv.legal_name ILIKE '%'||$1||'%'
             OR inv.email ILIKE '%'||$1||'%')
        AND ($4 = '' OR EXISTS (SELECT 1 FROM investor_funds xf JOIN funds ff ON ff.id = xf.fund_id
               WHERE xf.investor_id = inv.id AND ff.code = ANY(string_to_array($4, ','))))
        AND ($2::int[] IS NULL OR EXISTS (SELECT 1 FROM investor_funds xf
               WHERE xf.investor_id = inv.id AND xf.fund_id = ANY($2))
             OR inv.id = ANY(COALESCE($3::int[], '{}')) OR EXISTS (
              SELECT 1 FROM policy_investors pj JOIN policies pp ON pp.id = pj.policy_id
               WHERE pj.investor_id = inv.id AND pp.fund_id = ANY($2)))
      GROUP BY inv.id, f.code, f.name ORDER BY inv.name`,
    [search, funds, granted, fundParam(req.query.fund)]
  );
  res.json(rows);
}));

router.get('/investors/:id', blockInvestors, staffOnly, wrap(async (req, res) => {
  const funds = fundScope(req);
  const granted = grantedInvestors(req);
  const { rows } = await q(
    `SELECT inv.*, f.code AS fund_code, f.name AS fund_name,
            COALESCE((SELECT array_agg(xf.fund_id ORDER BY ff.code) FROM investor_funds xf
                        JOIN funds ff ON ff.id = xf.fund_id WHERE xf.investor_id = inv.id), '{}') AS fund_ids,
            COALESCE((SELECT string_agg(ff.code, ', ' ORDER BY ff.code) FROM investor_funds xf
                        JOIN funds ff ON ff.id = xf.fund_id WHERE xf.investor_id = inv.id), '') AS fund_codes
       FROM investors inv
       LEFT JOIN funds f ON f.id = inv.fund_id
      WHERE inv.id = $1
        AND ($2::int[] IS NULL OR EXISTS (SELECT 1 FROM investor_funds xf
               WHERE xf.investor_id = inv.id AND xf.fund_id = ANY($2))
             OR inv.id = ANY(COALESCE($3::int[], '{}')) OR EXISTS (
              SELECT 1 FROM policy_investors pj JOIN policies pp ON pp.id = pj.policy_id
               WHERE pj.investor_id = inv.id AND pp.fund_id = ANY($2)))`,
    [req.params.id, funds, granted]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Investor not found' });
  const positions = await q(
    `SELECT pi.id AS link_id, pi.pct, pi.acquired_on, pi.notes AS link_notes,
            pl.id, pl.policy_number, pl.carrier_name, pl.product_type, pl.status,
            pl.insured_first, pl.insured_last, pl.insured_gender, pl.display_name, pl.fund_code,
            pl.face_amount, pl.death_benefit, pl.cash_surrender_value,
            pl.account_value, pl.cost_of_insurance, pl.premium_required,
            pl.total_invested
       FROM policy_investors pi JOIN policy_latest pl ON pl.id = pi.policy_id
      WHERE pi.investor_id = $1 AND ($2::int[] IS NULL OR pl.fund_id = ANY($2))
      ORDER BY pl.insured_last, pl.policy_number`,
    [req.params.id, funds]
  );
  // Login details are account administration — managers don't get them.
  const logins = funds === null
    ? await q('SELECT id, email, full_name, is_active, last_login_at FROM users WHERE investor_id = $1',
        [req.params.id])
    : { rows: [] };
  res.json({ ...rows[0], positions: positions.rows, logins: logins.rows });
}));

/**
 * Which entity an investor belongs to is an administrator's decision.
 *
 * A manager assigning one to their own entity would be handing themselves
 * a client they were not given — a small escalation, but the kind that is
 * only obvious in hindsight. The field is dropped from anybody else's
 * request rather than refused, so a manager editing a phone number does
 * not get an error about a field they never touched.
 */
const adminOnlyInvestorFields = (req) => {
  if (req.user.role === 'admin') return req.body;
  /* Whose client they are, and whether they are still a client at all: both
     decide what other people can see, so both are an administrator's. */
  const { fund_id: _fund, fund_ids: _funds, is_active: _active, ...rest } = req.body || {};
  return rest;
};

/**
 * The owner entities an investor belongs to -- any number of them.
 *
 * Administrators only, like the single entity before it. `fund_ids` is the
 * whole list and replaces what was there; an older client that still sends
 * one `fund_id` is read as a list of one. investors.fund_id is kept as the
 * first entity on the list (or none), so a screen that shows one entity
 * still has one to show. Returns an error object, or null.
 */
async function applyInvestorFunds(req, investorId) {
  if (req.user.role !== 'admin' || !req.body) return null;
  let ids;
  if (Array.isArray(req.body.fund_ids)) ids = req.body.fund_ids;
  else if ('fund_id' in req.body) ids = req.body.fund_id === null || req.body.fund_id === '' ? [] : [req.body.fund_id];
  else return null;
  ids = [...new Set(ids.map((n) => parseInt(n, 10)).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length) {
    const { rows } = await q('SELECT id FROM funds WHERE id = ANY($1)', [ids]);
    if (rows.length !== ids.length) return { error: 'One of those owner entities does not exist.' };
  }
  const { rows: before } = await q(
    'SELECT fund_id FROM investor_funds WHERE investor_id = $1', [investorId]);
  /* The primary stays primary while it is still on the list; otherwise
     the first one chosen. */
  const { rows: cur } = await q('SELECT fund_id FROM investors WHERE id = $1', [investorId]);
  const primary = ids.includes(cur[0]?.fund_id) ? cur[0].fund_id : (ids[0] ?? null);
  await q('DELETE FROM investor_funds WHERE investor_id = $1 AND fund_id <> ALL($2::int[])',
    [investorId, ids]);
  for (const id of ids)
    await q(`INSERT INTO investor_funds (investor_id, fund_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING`, [investorId, id]);
  await q('UPDATE investors SET fund_id = $2, updated_at = now() WHERE id = $1', [investorId, primary]);
  const was = before.map((r) => r.fund_id).sort((a, b) => a - b).join(',');
  const now = [...ids].sort((a, b) => a - b).join(',');
  if (was !== now) {
    const { rows: codes } = await q(
      "SELECT string_agg(code, ', ' ORDER BY code) AS c FROM funds WHERE id = ANY($1)", [ids]);
    await audit(req.user.uid, 'investor', Number(investorId), 'update',
      `owner entities: ${codes[0]?.c || 'none'}`);
  }
  return null;
}

/**
 * A replacement tax number, sealed on the way in. Only an administrator
 * can set one, and only the last four digits are readable afterwards —
 * the same rule the registration form follows, because it is the same
 * number.
 */
async function applyTaxId(req, investorId) {
  if (req.user.role !== 'admin') return null;
  const raw = str(req.body?.tax_id);
  if (!raw) return null;
  const digits = digitsOf(raw);
  if (digits.length !== 9)
    return { error: 'A tax number is nine digits — a Social Security number or an EIN.' };
  const sealed = sealField(digits);
  await q(
    `UPDATE investors SET tax_id_enc = $1, tax_id_key = $2, tax_id_last4 = $3,
                          updated_at = now() WHERE id = $4`,
    [sealed.ciphertext, sealed.keyId, digits.slice(-4), investorId]);
  await audit(req.user.uid, 'investor', Number(investorId), 'update',
    `tax number replaced · ending ${digits.slice(-4)}`);
  return null;
}

/** The whole number, for an administrator, on the record. */
router.get('/investors/:id/tax-id', blockInvestors, requireRole('admin'), wrap(async (req, res) => {
  const { rows } = await q(
    'SELECT name, tax_id_enc FROM investors WHERE id = $1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Investor not found' });
  const value = openField(rows[0].tax_id_enc);
  await audit(req.user.uid, 'investor', Number(req.params.id), 'read',
    `revealed tax id for ${rows[0].name}`);
  if (!value)
    return res.status(409).json({
      error: 'There is no readable tax number on this record. Enter it again to store one.' });
  res.json({ tax_id: value });
}));

/* ------------------------------------------------------------------ *
 * Opening the portal for an investor
 *
 * An investor who registers themselves arrives with a login already —
 * they chose the password and nobody else ever knew it. An investor the
 * office opens an account for has no such thing, and used to need a
 * second trip through Settings by an administrator, which a manager could
 * not make at all. So the login is set up on the same screen as the
 * record, by whoever is doing the setting up.
 *
 * Three things hold it in:
 *
 *   - only ever an INVESTOR login, tied to that investor. This is not a
 *     way for a manager to create staff accounts; the role is not taken
 *     from the request at all.
 *   - only for an investor they may already work with, which for a manager
 *     means their own entities.
 *   - the password is marked as borrowed. Staff typed it, so staff know
 *     it, and the account can do nothing until the investor replaces it.
 * ------------------------------------------------------------------ */

const LOGIN_MIN = 10;

/** What was asked for, if anything, and whether it makes sense. */
function loginRequest(body) {
  const wanted = body?.login_email || body?.login_password || body?.create_login;
  if (!wanted) return { none: true };
  const email = String(body.login_email || '').trim().toLowerCase();
  const password = String(body.login_password || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return { error: 'That is not an email address the portal can sign in with.' };
  if (password.length < LOGIN_MIN)
    return { error: `A password must be at least ${LOGIN_MIN} characters.` };
  return {
    email,
    password,
    /* Off only if somebody deliberately says so — for the case where the
       investor is sitting there and typed it themselves. */
    mustChange: body.must_change_password !== false && body.must_change_password !== 'false',
  };
}

/** Create the login inside whatever transaction the caller is running. */
async function openInvestorLogin(client, { email, password, mustChange }, investor) {
  const { rows: clash } = await client.query(
    'SELECT id FROM users WHERE lower(email) = lower($1)', [email]);
  if (clash.length) return { error: `${email} already has a login.` };
  const hash = await hashPassword(password);
  const { rows } = await client.query(
    `INSERT INTO users (email, password_hash, full_name, role, investor_id,
                        must_change_password)
     VALUES ($1,$2,$3,'investor',$4,$5) RETURNING id, email`,
    [email, hash, investor.name, investor.id, !!mustChange]);
  return { user: rows[0] };
}

/** Who may hand out a login at all. */
const mayOpenLogin = (req) => ['admin', 'manager'].includes(req.user.role);

router.post('/investors/:id/login', blockInvestors, canEdit, wrap(async (req, res) => {
  if (!mayOpenLogin(req))
    return res.status(403).json({
      error: 'Opening a login is for an administrator or the entity manager.' });
  const wanted = loginRequest({ ...req.body, create_login: true });
  if (wanted.error) return res.status(400).json({ error: wanted.error });

  const { rows } = await q('SELECT id, name FROM investors WHERE id = $1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Investor not found' });
  if ((await investorsOutOfScope(req, [rows[0].id])).length)
    return res.status(403).json({ error: 'That investor is not one of yours' });
  const { rows: already } = await q(
    'SELECT email FROM users WHERE investor_id = $1', [req.params.id]);
  if (already[0])
    return res.status(409).json({
      error: `${rows[0].name} already signs in as ${already[0].email}.` });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const made = await openInvestorLogin(client, wanted, rows[0]);
    if (made.error) { await client.query('ROLLBACK'); return res.status(409).json({ error: made.error }); }
    await client.query('COMMIT');
    await audit(req.user.uid, 'user', made.user.id, 'create',
      `${made.user.email} · investor login for ${rows[0].name}`
      + `${wanted.mustChange ? ' · password set by staff, must be changed on first sign-in' : ''}`);
    /* Tells them the account exists and what address it is under. Never the
       password — that goes down a telephone, not through a mail server. */
    await sendMail('portal_open', { to: made.user.email, userId: made.user.id,
      name: rows[0].name, email: made.user.email });
    res.status(201).json({ ok: true, email: made.user.email,
      must_change_password: !!wanted.mustChange });
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}));

router.post('/investors', blockInvestors, canEdit, wrap(async (req, res) => {
  if (!str(req.body.name)) return res.status(400).json({ error: 'A name is required' });

  /* A login, if one was asked for on the same screen. Checked BEFORE the
     record is written: an investor created and then refused a login because
     the address was already taken leaves somebody half-set-up, and the next
     attempt makes a duplicate investor. */
  const wanted = loginRequest(req.body);
  if (wanted.error) return res.status(400).json({ error: wanted.error });
  if (!wanted.none && !mayOpenLogin(req))
    return res.status(403).json({
      error: 'Opening a login is for an administrator or the entity manager. '
        + 'Save the investor without one and ask them to set it up.' });
  if (!wanted.none) {
    const { rows: clash } = await q(
      'SELECT id FROM users WHERE lower(email) = lower($1)', [wanted.email]);
    if (clash.length)
      return res.status(409).json({ error: `${wanted.email} already has a login.` });
  }

  const { cols, vals } = buildSet(INVESTOR_FIELDS, adminOnlyInvestorFields(req));
  const ph = cols.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await q(
    `INSERT INTO investors (${cols.join(',')}) VALUES (${ph}) RETURNING *`, vals
  );
  const bad = await applyTaxId(req, rows[0].id);
  if (bad) return res.status(400).json(bad);
  const badFunds = await applyInvestorFunds(req, rows[0].id);
  if (badFunds) return res.status(400).json(badFunds);
  await audit(req.user.uid, 'investor', rows[0].id, 'create', rows[0].name);

  /* A manager's own investor, theirs from the moment they enter it.
   *
   * A manager sees the investors who hold a position in one of their
   * entities, plus whoever an administrator has put in their hands by name.
   * A brand new investor is neither — they hold nothing yet — so without
   * this the record a manager had just typed in disappeared from their
   * directory on the next page load, and they could not give them a login
   * or allocate them anything. Adding the grant here is what makes "I look
   * after this investor" true at the moment they say it, rather than after
   * somebody else confirms it. */
  if (isManager(req)) {
    await q(`INSERT INTO user_investors (user_id, investor_id) VALUES ($1,$2)
             ON CONFLICT DO NOTHING`, [req.user.uid, rows[0].id]);
    await audit(req.user.uid, 'investor', rows[0].id, 'update',
      `${rows[0].name} is in ${req.user.name || req.user.email}'s hands — `
      + 'granted automatically to the manager who entered them');
    req.user.investorIds = [...(req.user.investorIds || []), rows[0].id];
  }

  let login = null;
  if (!wanted.none) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const made = await openInvestorLogin(client, wanted, rows[0]);
      if (made.error) {
        await client.query('ROLLBACK');
        /* The record stands — it is good work either way — and the message
           says exactly what is missing so it can be finished from Edit. */
        return res.status(409).json({
          error: `${rows[0].name} was saved, but the login was not: ${made.error}`,
          investor_id: rows[0].id });
      }
      await client.query('COMMIT');
      login = made.user;
      await audit(req.user.uid, 'user', made.user.id, 'create',
        `${made.user.email} · investor login for ${rows[0].name}`
        + `${wanted.mustChange ? ' · password set by staff, must be changed on first sign-in' : ''}`);
      await sendMail('portal_open', { to: made.user.email, userId: made.user.id,
        name: rows[0].name, email: made.user.email });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  // Read it back rather than returning the row as it was inserted: the tax
  // number is sealed in a second statement, and a response that omitted it
  // would say the record has no number on it when it does.
  const { rows: fresh } = await q(
    `SELECT inv.*, f.code AS fund_code,
            COALESCE((SELECT array_agg(xf.fund_id ORDER BY ff.code) FROM investor_funds xf
                        JOIN funds ff ON ff.id = xf.fund_id WHERE xf.investor_id = inv.id), '{}') AS fund_ids,
            COALESCE((SELECT string_agg(ff.code, ', ' ORDER BY ff.code) FROM investor_funds xf
                        JOIN funds ff ON ff.id = xf.fund_id WHERE xf.investor_id = inv.id), '') AS fund_codes FROM investors inv
       LEFT JOIN funds f ON f.id = inv.fund_id WHERE inv.id = $1`, [rows[0].id]);
  res.status(201).json({ ...fresh[0],
    ...(login ? { login_email: login.email,
                  must_change_password: !!wanted.mustChange } : {}) });
}));

router.put('/investors/:id', blockInvestors, canEdit, wrap(async (req, res) => {
  /* The entity list is written by applyInvestorFunds, not by buildSet, so
     the single column can never say something the list does not. */
  const { fund_id: _f, ...plain } = adminOnlyInvestorFields(req) || {};
  const { sets, vals, next } = buildSet(INVESTOR_FIELDS, plain);
  const listed = req.user.role === 'admin'
    && (Array.isArray(req.body?.fund_ids) || 'fund_id' in (req.body || {}));
  if (!sets.length && !str(req.body?.tax_id) && !listed)
    return res.status(400).json({ error: 'No fields supplied' });
  const { rows: exists } = await q('SELECT 1 FROM investors WHERE id = $1', [req.params.id]);
  if (!exists.length) return res.status(404).json({ error: 'Investor not found' });
  const badFunds = await applyInvestorFunds(req, req.params.id);
  if (badFunds) return res.status(400).json(badFunds);
  if (sets.length) {
    const { rowCount } = await q(
      `UPDATE investors SET ${sets.join(',')}, updated_at = now() WHERE id = $${next}`,
      [...vals, req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'Investor not found' });
  }
  const bad = await applyTaxId(req, req.params.id);
  if (bad) return res.status(400).json(bad);
  const { rows } = await q(
    `SELECT inv.*, f.code AS fund_code,
            COALESCE((SELECT array_agg(xf.fund_id ORDER BY ff.code) FROM investor_funds xf
                        JOIN funds ff ON ff.id = xf.fund_id WHERE xf.investor_id = inv.id), '{}') AS fund_ids,
            COALESCE((SELECT string_agg(ff.code, ', ' ORDER BY ff.code) FROM investor_funds xf
                        JOIN funds ff ON ff.id = xf.fund_id WHERE xf.investor_id = inv.id), '') AS fund_codes FROM investors inv
       LEFT JOIN funds f ON f.id = inv.fund_id WHERE inv.id = $1`, [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Investor not found' });
  await audit(req.user.uid, 'investor', rows[0].id, 'update', rows[0].name);
  res.json(rows[0]);
}));

/**
 * Everything that would go with an investor, before anything does.
 *
 * Deleting a person is not like deleting a policy: a policy is a thing the
 * firm owns, and an investor is somebody the firm has a relationship with,
 * with a signature on a document and money in an account. So this counts it
 * all first, and separates what is merely attached from what is a RECORD —
 * an executed agreement they signed, or a capital call they actually paid.
 * Those cannot be quietly taken out of the filing cabinet.
 */
async function investorFootprint(id) {
  const one = async (sql, params = [id]) => Number((await q(sql, params)).rows[0].n);
  const [positions, logins, calls, paidCalls, agreements, signedAgreements,
         documents, applications, commitments, shares, granted] = await Promise.all([
    one('SELECT COUNT(*)::int AS n FROM policy_investors WHERE investor_id = $1'),
    one('SELECT COUNT(*)::int AS n FROM users WHERE investor_id = $1'),
    one('SELECT COUNT(*)::int AS n FROM capital_call_lines WHERE investor_id = $1'),
    one(`SELECT COUNT(*)::int AS n FROM capital_call_lines
          WHERE investor_id = $1 AND confirmed_at IS NOT NULL`),
    one('SELECT COUNT(*)::int AS n FROM agreement_signers WHERE investor_id = $1'),
    one(`SELECT COUNT(*)::int AS n FROM agreement_signers s
           JOIN agreements a ON a.id = s.agreement_id
          WHERE s.investor_id = $1 AND s.signed_at IS NOT NULL
            AND a.status IN ('Executed','Out for signature')`),
    one('SELECT COUNT(*)::int AS n FROM documents WHERE investor_id = $1'),
    one(`SELECT COUNT(*)::int AS n FROM investor_applications
          WHERE lower(email) IN (SELECT lower(email) FROM investors WHERE id = $1)
            AND email <> ''`),
    one('SELECT COUNT(*)::int AS n FROM opportunity_commitments WHERE investor_id = $1'),
    one('SELECT COUNT(*)::int AS n FROM opportunity_shares WHERE investor_id = $1'),
    one('SELECT COUNT(*)::int AS n FROM user_investors WHERE investor_id = $1'),
  ]);
  const { rows: money } = await q(
    `SELECT COALESCE(SUM(pl.total_invested * pi.pct / 100.0), 0) AS invested,
            COALESCE(SUM(COALESCE(pl.death_benefit, pl.face_amount) * pi.pct / 100.0), 0)
              AS death_benefit
       FROM policy_investors pi JOIN policy_latest pl ON pl.id = pi.policy_id
      WHERE pi.investor_id = $1`, [id]);
  return {
    positions, logins, calls, paid_calls: paidCalls, agreements,
    signed_agreements: signedAgreements, documents, applications,
    commitments, shares, granted,
    invested: Number(money[0].invested), death_benefit: Number(money[0].death_benefit),
    /* The two things that make this a records question rather than a tidying
       one. Everything else can go; these mean the answer is "make them
       inactive", which keeps every figure and every signature exactly where
       it is. */
    keeps_records: signedAgreements > 0 || paidCalls > 0,
  };
}

router.get('/investors/:id/footprint', blockScoped, requireRole('admin'),
  wrap(async (req, res) => {
    const { rows } = await q('SELECT id, name, is_active FROM investors WHERE id = $1',
      [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Investor not found' });
    res.json({ ...rows[0], ...(await investorFootprint(req.params.id)) });
  }));

/**
 * Delete one.
 *
 * An administrator may, and the name has to be typed — this takes their
 * positions, their login, their share of any capital call and their place on
 * any draft agreement with it. What it will not do is rewrite history: an
 * investor who has signed an agreement that went out, or paid a capital call
 * that was confirmed, is made INACTIVE instead. A signature that disappears
 * from an executed document, or money that arrives from nobody, is worse
 * than a name left on a list.
 */
router.delete('/investors/:id', blockScoped, requireRole('admin'), wrap(async (req, res) => {
  const { rows: found } = await q('SELECT id, name FROM investors WHERE id = $1',
    [req.params.id]);
  if (!found[0]) return res.status(404).json({ error: 'Investor not found' });
  const investor = found[0];
  const foot = await investorFootprint(req.params.id);

  if (foot.keeps_records)
    return res.status(409).json({
      error: `${investor.name} has ${[
        foot.signed_agreements ? `signed ${foot.signed_agreements} agreement${
          foot.signed_agreements === 1 ? '' : 's'}` : '',
        foot.paid_calls ? `paid ${foot.paid_calls} capital call${
          foot.paid_calls === 1 ? '' : 's'}` : '',
      ].filter(Boolean).join(' and ')}. Deleting them would take a signature off an executed `
        + 'document, or make money arrive from nobody. Make them inactive instead — every '
        + 'figure and every signature stays exactly where it is, and they drop off the lists.',
      footprint: foot,
    });

  /* The name, typed — but only when there is something to lose. An investor
     record with nothing attached is a typo somebody is tidying up, and making
     them type a name to remove an empty row is friction that teaches people
     to type names without reading them. */
  const attached = foot.positions + foot.logins + foot.calls + foot.agreements
    + foot.documents + foot.commitments + foot.shares;
  if (attached > 0 && str(req.body?.confirm) !== investor.name)
    return res.status(400).json({
      error: `Type ${investor.name} exactly to confirm.`,
      confirm_phrase: investor.name,
      footprint: foot,
    });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    /* The login goes explicitly rather than by cascade: `users.investor_id`
       is ON DELETE SET NULL, which would otherwise leave an investor account
       signed in and attached to nobody — able to reach the portal and see
       whatever an investor with no investor sees. */
    await client.query('DELETE FROM users WHERE investor_id = $1', [req.params.id]);
    await client.query('DELETE FROM investors WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }

  await audit(req.user.uid, 'investor', Number(req.params.id), 'delete',
    `${investor.name} · ${foot.positions} position(s) · ${foot.logins} login(s) · `
    + `${foot.documents} document(s) · ${foot.commitments} opportunity request(s) · `
    + `$${Number(foot.invested).toLocaleString('en-US', { maximumFractionDigits: 2 })} invested`);
  res.json({ ok: true, removed: foot });
}));

/* ---- allocations on a policy ---- */

/** Total already allocated on a policy, optionally ignoring one row. */
async function allocatedPct(policyId, excludeLinkId = null) {
  const { rows } = await q(
    `SELECT COALESCE(SUM(pct),0) AS total FROM policy_investors
      WHERE policy_id = $1 AND ($2::int IS NULL OR id <> $2)`,
    [policyId, excludeLinkId]
  );
  return Number(rows[0].total) || 0;
}

router.post('/policies/:id/investors', blockInvestors, canEdit, inPolicyScope('id'), wrap(async (req, res) => {
  const investorId = int(req.body.investor_id);
  const pct = num(req.body.pct);
  if (!investorId) return res.status(400).json({ error: 'Choose an investor' });
  if (pct === null || pct <= 0 || pct > 100)
    return res.status(400).json({ error: 'Percentage must be between 0 and 100' });
  if ((await investorsOutOfScope(req, [investorId])).length)
    return res.status(403).json({
      error: 'That investor is not one of yours. Ask an administrator to give you access.' });

  const already = await allocatedPct(req.params.id);
  if (already + pct > 100.000001)
    return res.status(400).json({
      error: `That would allocate ${(already + pct).toFixed(4)}%. Only ${(100 - already).toFixed(4)}% is unallocated.` });

  try {
    const { rows } = await q(
      `INSERT INTO policy_investors (policy_id, investor_id, pct, acquired_on, notes)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [req.params.id, investorId, pct, date(req.body.acquired_on), str(req.body.notes)]
    );
    await audit(req.user.uid, 'policy_investor', rows[0].id, 'create',
      `policy ${req.params.id} · investor ${investorId} · ${pct}%`);
    res.status(201).json(rows[0]);
  } catch (e) {
    if (e.code === '23505')
      return res.status(409).json({ error: 'That investor already holds a piece of this policy' });
    throw e;
  }
}));

router.put('/policy-investors/:linkId', blockInvestors, canEdit, wrap(async (req, res) => {
  const pct = num(req.body.pct);
  if (pct === null || pct <= 0 || pct > 100)
    return res.status(400).json({ error: 'Percentage must be between 0 and 100' });
  const { rows: cur } = await q('SELECT * FROM policy_investors WHERE id = $1', [req.params.linkId]);
  if (!cur[0] || !(await assertPolicyInScope(req, cur[0].policy_id)))
    return res.status(404).json({ error: 'Allocation not found' });

  const others = await allocatedPct(cur[0].policy_id, cur[0].id);
  if (others + pct > 100.000001)
    return res.status(400).json({
      error: `That would allocate ${(others + pct).toFixed(4)}%. Only ${(100 - others).toFixed(4)}% is available.` });

  const { rows } = await q(
    `UPDATE policy_investors SET pct = $1, acquired_on = $2, notes = $3
      WHERE id = $4 RETURNING *`,
    [pct, date(req.body.acquired_on), str(req.body.notes), req.params.linkId]
  );
  await audit(req.user.uid, 'policy_investor', rows[0].id, 'update', `${pct}%`);
  res.json(rows[0]);
}));

router.delete('/policy-investors/:linkId', blockInvestors, canEdit, wrap(async (req, res) => {
  const { rows: cur } = await q('SELECT policy_id FROM policy_investors WHERE id = $1', [req.params.linkId]);
  if (!cur[0] || !(await assertPolicyInScope(req, cur[0].policy_id)))
    return res.status(404).json({ error: 'Allocation not found' });
  const { rows } = await q('DELETE FROM policy_investors WHERE id = $1 RETURNING *', [req.params.linkId]);
  if (!rows[0]) return res.status(404).json({ error: 'Allocation not found' });
  await audit(req.user.uid, 'policy_investor', Number(req.params.linkId), 'delete',
    `policy ${rows[0].policy_id} · investor ${rows[0].investor_id}`);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ *
 * reports
 * ------------------------------------------------------------------ */

/**
 * Return analysis, in one of two bases.
 *
 *   active   — policies still in force, each valued as if the insured died
 *              today and the carrier paid the current death benefit
 *   realized — matured policies, using the cheque that actually arrived on
 *              the day it arrived (or the benefit assumed collected today
 *              where the claim is still outstanding)
 *
 * Owner entities get their own rate pooled from the policies inside them —
 * total profit over total dollar-years — not by averaging their rates. A $5m
 * position and a $50k one do not contribute equally, and averaging pretends
 * they do.
 */
router.get('/reports/returns', wrap(async (req, res) => {
  const basis = req.query.basis === 'realized' ? 'realized' : 'active';
  const fund = fundParam(req.query.fund);

  const { policies, byPolicy, asOf } = await portfolioFlows(req, { basis, fund });

  const scoped = scopeId(req) !== null;
  const rows = policies.map((p) => {
    /* The rate already carries the deduction — `portfolioFlows` applied it
       to the flows — so the dollars beside it have to as well, or the table
       would show a profit that its own rate disagrees with. */
    const a = analyzeFlows(byPolicy.get(p.id) || []);
    const factor = Number(p.factor) || 0;
    const basisOf = a.invested;
    const net = (v) => (v == null ? null
      : scoped ? netOfCarry(Number(v), basisOf, Number(p.carry_pct) || 0) : Number(v));
    return {
      id: p.id, policy_number: p.policy_number, carrier_name: p.carrier_name,
      product_type: p.product_type, fund_code: p.fund_code, status: p.status,
      display_name: p.display_name, insured_first: p.insured_first,
      insured_last: p.insured_last, insured_dob: p.insured_dob,
      my_pct: scopeId(req) === null ? null : Number(p.my_pct),
      face_amount: Number(p.face_amount || 0) * factor,
      death_benefit: net(Number(p.benefit || 0) * factor),
      matured_on: p.matured_on,
      proceeds_amount: p.proceeds_amount == null ? null
        : net(Number(p.proceeds_amount) * factor),
      proceeds_received_on: p.proceeds_received_on,
      settled: p.proceeds_amount != null,
      rate: a.rate, compound_rate: a.compound_rate,
      invested: a.invested, returned: a.returned, profit: a.profit,
      multiple: a.multiple, days: a.days, years: a.years,
      first_flow: a.first_flow, last_flow: a.last_flow,
      short_period: a.short_period, extreme: a.extreme, ambiguous: a.ambiguous,
    };
  }).sort((x, y) => {
    // Highest return first; anything without a computable rate sinks to the
    // bottom rather than sorting as if it were zero.
    if (x.rate === null && y.rate === null) return y.invested - x.invested;
    if (x.rate === null) return 1;
    if (y.rate === null) return -1;
    return y.rate - x.rate;
  });

  const groups = new Map();
  for (const p of policies) {
    const key = p.fund_code || 'Unassigned';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p.id);
  }
  const byFund = [...groups.entries()].map(([fund_code, ids]) => {
    const a = poolFlows(ids.map((id) => byPolicy.get(id) || []));
    /* Both ways of combining them, so the report can be read either way
       without asking the server again. */
    return { fund_code, n: ids.length, rate: a.rate, invested: a.invested,
             returned: a.returned, profit: a.profit, multiple: a.multiple, days: a.days,
             mean_rate: a.mean_rate, rated_count: a.rated_count };
  }).sort((x, y) => (y.rate ?? -Infinity) - (x.rate ?? -Infinity));

  // Anything the basis leaves out is named, so the reader can see the shape of
  // what is missing instead of assuming the table is the whole book.
  const scope = scopeId(req);
  const funds = fundScope(req);
  const { rows: excluded } = await q(
    `SELECT pl.status, COUNT(*)::int AS n,
            COALESCE(SUM(pl.total_invested * (${shareOf('pl.id', 1)} / 100.0)), 0) AS invested
       FROM policy_latest pl
      WHERE NOT (${BASIS_FILTER[basis]}) AND ($3 = '' OR pl.fund_code = ANY(string_to_array($3, ',')))
        AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}
      GROUP BY pl.status ORDER BY pl.status`,
    [scope, funds, fund]
  );

  /* Entities the reader asked for that put nothing in this table.
   *
   * Now that several can be chosen at once, adding one that holds no
   * matured policies to a realized-return report produces a document
   * identical to the one before it except for the line naming the
   * entities -- which reads exactly like a filter that was ignored. It
   * was not; there was simply nothing in it on this basis. Saying so is
   * the difference between a document that answers the question and one
   * that raises it.
   *
   * Each is reported with what it actually holds, because "nothing
   * matured yet" and "no policies at all" are different facts and the
   * reader is about to act on one of them.
   */
  const askedCodes = fund ? fund.split(',').filter(Boolean) : [];
  let emptyFunds = [];
  if (askedCodes.length) {
    const present = new Set(policies.map((p) => p.fund_code).filter(Boolean));
    const missing = askedCodes.filter((c) => !present.has(c));
    if (missing.length) {
      const { rows: held } = await q(
        `SELECT pl.fund_code, COUNT(*)::int AS n,
                COUNT(*) FILTER (WHERE pl.status = 'Matured')::int AS matured
           FROM policy_latest pl
          WHERE pl.fund_code = ANY($3::text[])
            AND ${visibleTo('pl.id', 'pl.fund_id', 1, 2)}
          GROUP BY pl.fund_code`,
        [scope, funds, missing]
      );
      const byCode = new Map(held.map((h) => [h.fund_code, h]));
      emptyFunds = missing.map((code) => ({
        fund_code: code,
        policies: byCode.get(code)?.n || 0,
        matured: byCode.get(code)?.matured || 0,
      }));
    }
  }

  const portfolio = poolFlows([...byPolicy.values()]);
  // The simple mean is reported alongside, because the gap between it and the
  // capital-weighted rate is itself worth seeing.
  const rated = rows.filter((r) => r.rate !== null);
  const meanIrr = rated.length ? rated.reduce((s, r) => s + r.rate, 0) / rated.length : null;

  res.json({
    basis, as_of: asOf, fund,
    rows, byFund, excluded, emptyFunds, portfolio,
    mean_rate: meanIrr,
    rated_count: rated.length,
    scopedToInvestor: scope !== null,
  });
}));

/**
 * One statement per investor, for the people who run the book.
 *
 * The investor portal answers "what do I hold". This answers the question a
 * manager actually gets asked on the phone — what has this person put in,
 * what do they own, what is coming out of their pocket next, and what has it
 * returned so far — with every figure already multiplied by their percentage
 * so nobody is doing arithmetic in their head while talking.
 *
 * Staff only, and scoped: a manager sees the investors they may reach and
 * only the positions inside their own entities, so the totals on this
 * document are the totals *they* are responsible for.
 */
router.get('/reports/investors', blockInvestors, staffOnly, wrap(async (req, res) => {
  const fund = fundParam(req.query.fund);
  const wanted = String(req.query.investor_ids || '')
    .split(',').map((n) => parseInt(n, 10)).filter(Number.isInteger);
  const funds = fundScope(req);
  const granted = grantedInvestors(req);
  const asOf = today();

  const { rows: investors } = await q(
    `SELECT inv.id, inv.name, inv.legal_name, inv.investor_type, inv.email, inv.phone,
            inv.is_active, inv.notes
       FROM investors inv
      WHERE ($1::int[] IS NULL OR inv.id = ANY($1))
        AND ($2::int[] IS NULL OR inv.id = ANY(COALESCE($3::int[], '{}')) OR EXISTS (
              SELECT 1 FROM policy_investors pj JOIN policies pp ON pp.id = pj.policy_id
               WHERE pj.investor_id = inv.id AND pp.fund_id = ANY($2)))
      ORDER BY inv.name`,
    [wanted.length ? wanted : null, funds, granted]);
  if (!investors.length) return res.json({ as_of: asOf, investors: [] });

  const ids = investors.map((i) => i.id);
  const { rows: positions } = await q(
    `SELECT pi.investor_id, pi.pct, pi.acquired_on, pi.notes AS position_notes,
            pl.id, pl.policy_number, pl.carrier_name, pl.product_type, pl.fund_code,
            pl.display_name, pl.insured_first, pl.insured_last, pl.insured_dob,
            pl.insured_gender, pl.status, pl.matured_on, pl.proceeds_amount, pl.proceeds_received_on,
            pl.face_amount, COALESCE(pl.death_benefit, pl.face_amount) AS death_benefit,
            pl.premium_required, pl.premium_mode, pl.next_premium_due, pl.le_months
       FROM policy_investors pi JOIN policy_latest pl ON pl.id = pi.policy_id
      WHERE pi.investor_id = ANY($1)
        AND ($2 = '' OR pl.fund_code = ANY(string_to_array($2, ',')))
        AND ($3::int[] IS NULL OR pl.fund_id = ANY($3))
      ORDER BY pl.insured_last, pl.policy_number`,
    [ids, fund, funds]);

  const policyIds = [...new Set(positions.map((p) => p.id))];
  const [{ rows: txns }, { rows: steps }] = policyIds.length
    ? await Promise.all([
      q(`SELECT policy_id, txn_date, txn_type, amount FROM transactions
          WHERE policy_id = ANY($1) ORDER BY txn_date, id`, [policyIds]),
      q(`SELECT policy_id, due_date, amount, note FROM policy_reminders
          WHERE policy_id = ANY($1) AND kind = 'Premium' AND done_at IS NULL
            AND due_date >= CURRENT_DATE
          ORDER BY due_date`, [policyIds]),
    ])
    : [{ rows: [] }, { rows: [] }];

  const ledger = new Map();
  for (const t of txns) {
    if (!ledger.has(t.policy_id)) ledger.set(t.policy_id, []);
    ledger.get(t.policy_id).push(t);
  }
  const planned = new Map();
  for (const r of steps) {
    if (!planned.has(r.policy_id)) planned.set(r.policy_id, []);
    planned.get(r.policy_id).push(r);
  }

  const byInvestor = new Map(investors.map((i) => [i.id, []]));
  for (const p of positions) byInvestor.get(p.investor_id)?.push(p);

  const out = investors.map((inv) => {
    const mine = byInvestor.get(inv.id) || [];
    /* One flow array per position, kept apart rather than concatenated.
       `poolFlows` needs them separate to measure each policy against its
       own end date; pouring them into one series is the mistake its note
       in public/irr.js exists to describe. */
    const groups = [];
    const paid = {};          // what has actually left this investor, by kind
    const upcoming = [];      // what is due to leave next

    const rows = mine.map((p) => {
      const factor = Number(p.pct) / 100;
      const flows = ledgerFlows(ledger.get(p.id) || [], factor);
      for (const t of ledger.get(p.id) || []) {
        if (!OUTFLOW_TYPES.includes(t.txn_type)) continue;
        paid[t.txn_type] = (paid[t.txn_type] || 0) + Number(t.amount) * factor;
      }
      const lastOut = flows.reduce(
        (d, f) => (f.amount < 0 && (!d || f.date > d) ? f.date : d), null);
      const terminal = terminalFlow(
        { ...p, benefit: p.death_benefit }, asOf, lastOut);
      const withTerminal = terminal
        ? [...flows, { ...terminal, amount: terminal.amount * factor }] : flows;
      groups.push(withTerminal);
      const a = analyzeFlows(withTerminal);

      /* What this investor will be asked for comes from the servicing
         calendar only — see the premium forecast. The policy's own annual
         figure is reference data and is reported separately below. */
      for (const r of planned.get(p.id) || [])
        upcoming.push({ policy_id: p.id, policy_number: p.policy_number,
          insured: p.display_name || `${p.insured_first || ''} ${p.insured_last || ''}`.trim(),
          date: String(r.due_date).slice(0, 10),
          amount: Number(r.amount || 0) * factor,
          amount_full: Number(r.amount || 0),
          source: 'scheduled', note: r.note });

      return {
        id: p.id, policy_number: p.policy_number, carrier_name: p.carrier_name,
        product_type: p.product_type, fund_code: p.fund_code, status: p.status,
        insured: p.display_name || `${p.insured_first || ''} ${p.insured_last || ''}`.trim(),
        insured_dob: p.insured_dob, le_months: p.le_months,
        pct: Number(p.pct), acquired_on: p.acquired_on,
        face_amount: Number(p.face_amount || 0) * factor,
        death_benefit: Number(p.death_benefit || 0) * factor,
        premium_required: Number(p.premium_required || 0) * factor,
        premium_mode: p.premium_mode, next_premium_due: p.next_premium_due,
        /* What is actually scheduled against this policy, at this
           investor's share. The two lines above are the policy record and
           stay for reference; nothing that says money is due reads them. */
        next_scheduled_due: (planned.get(p.id) || [])[0]?.due_date || null,
        next_scheduled_amount: Number((planned.get(p.id) || [])[0]?.amount || 0) * factor,
        scheduled_next_12mo: (planned.get(p.id) || [])
          .filter((r) => String(r.due_date).slice(0, 10) <= addMonths(asOf, 12))
          .reduce((s, r) => s + Number(r.amount || 0), 0) * factor,
        matured_on: p.matured_on,
        proceeds_amount: p.proceeds_amount == null ? null : Number(p.proceeds_amount) * factor,
        proceeds_received_on: p.proceeds_received_on,
        settled: p.proceeds_amount != null,
        invested: a.invested, returned: a.returned, profit: a.profit,
        multiple: a.multiple, rate: a.rate, days: a.days,
        short_period: a.short_period, extreme: a.extreme, ambiguous: a.ambiguous,
      };
    });

    /* This investor's return across everything they hold.
     *
     * Pooled, not poured into one series. Simple interest measures every
     * dollar against ONE end date, and a person holding a policy that
     * settled in 2019 and another still running has two: run as one
     * series, the 2019 cheque is read as capital handed back and left
     * idle for the years since, its dollar-years come out large and
     * negative, and the denominator the whole rate stands on is wrong --
     * it can pass through zero and take the rate with it.
     *
     * Pooling measures each position against its own end and then adds:
     * total profit over total dollar-years. That is what makes the figure
     * weighted by the size of each position and by how long it has been
     * held, so a $10m holding counts for ten times a $1m one rather than
     * the two being averaged as equals. */
    const overall = poolFlows(groups);
    const live = rows.filter((r) => r.status !== 'Matured');
    const realized = rows.filter((r) => r.status === 'Matured');
    upcoming.sort((a, b) => (a.date < b.date ? -1 : 1));

    return {
      investor: inv,
      positions: rows,
      totals: {
        position_count: rows.length,
        live_count: live.length,
        realized_count: realized.length,
        death_benefit: rows.reduce((s, r) => s + r.death_benefit, 0),
        live_death_benefit: live.reduce((s, r) => s + r.death_benefit, 0),
        invested: rows.reduce((s, r) => s + r.invested, 0),
        annual_premium: live.reduce((s, r) => s + r.premium_required, 0),
        proceeds: realized.reduce((s, r) => s + (r.proceeds_amount || 0), 0),
        rate: overall.rate,
        /* The same positions with each rate counted once. Which of the two
           a statement leads with is the reader's choice, made once and
           kept; both travel so the choice costs nothing. */
        mean_rate: overall.mean_rate,
        rated_count: overall.rated_count,
        multiple: overall.multiple,
        profit: overall.profit,
        short_period: overall.short_period, extreme: overall.extreme,
        ambiguous: overall.ambiguous,
      },
      paid: Object.entries(paid).map(([kind, amount]) => ({ kind, amount }))
        .sort((a, b) => b.amount - a.amount),
      upcoming: upcoming.slice(0, 24),
      upcoming_12mo: upcoming
        .filter((u) => u.date <= addMonths(asOf, 12))
        .reduce((s, u) => s + u.amount, 0),
    };
  });

  res.json({ as_of: asOf, fund, investors: out });
}));

router.get('/reports/premium-forecast', wrap(async (req, res) => {
  const asked = Math.min(60, Math.max(1, parseInt(req.query.months, 10) || 24));
  /* A horizon in days, for the short questions. "What is due this week" is not
     a shorter version of "what is due over five years" — a month bucket cannot
     answer it — so when `days` is given the reply is a dated list of payments
     rather than a column of monthly totals. */
  const days = req.query.days ? Math.min(400, Math.max(1, parseInt(req.query.days, 10) || 0)) : 0;
  /* The dated window is filtered out of the month buckets, so the buckets have
     to reach past it — otherwise "the next 400 days" quietly stops at whatever
     the month horizon happened to be. Two months of headroom covers a window
     ending mid-month and a payment dated the last day of it. */
  const months = days ? Math.min(60, Math.max(asked, Math.ceil(days / 28) + 1)) : asked;
  const fund = fundParam(req.query.fund);

  const scope = scopeId(req);
  const funds = fundScope(req);
  /* The live book, for one purpose only: saying which policies have nothing
     scheduled against them. No figure in this report comes from these rows.
     A premium is money that has to be found on a date, and the only record
     of that is what somebody entered on the servicing calendar. */
  const { rows } = await q(
    `SELECT pl.id, pl.policy_number, pl.carrier_name, pl.display_name,
            pl.insured_first, pl.insured_last, pl.insured_gender,
            pl.fund_code, pl.premium_mode, pl.status,
            pl.face_amount, pl.cost_of_insurance, pl.account_value,
            ${shareOf('pl.id', 2)} AS my_pct
       FROM policy_latest pl
      WHERE pl.status NOT IN ('Lapsed','Sold','Matured')
        AND ($1 = '' OR pl.fund_code = ANY(string_to_array($1, ',')))
        AND ${visibleTo('pl.id', 'pl.fund_id', 2, 3)}
      ORDER BY pl.insured_last, pl.insured_first`,
    [fund, scope, funds]
  );

  const now = new Date();
  const startMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  const buckets = new Map();
  const monthKey = (d) =>
    `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  for (let i = 0; i < months; i++) {
    const d = new Date(startMonth);
    d.setUTCMonth(d.getUTCMonth() + i);
    buckets.set(monthKey(d), { month: monthKey(d), total: 0, payments: [] });
  }

  const schedule = [...buckets.values()];

  /* Every premium on the servicing calendar, and nothing else.
     This report used to also project forward from the policy record — the
     annual figure and the carrier's next due date, repeated by mode for
     five years. Those are an illustration typed in when the policy was set
     up; they drift, and a forecast built on them disagreed with the capital
     call raised from it. What is forecast now is what has actually been
     scheduled. */
  const { rows: posted } = await q(
    `SELECT r.id, r.due_date, r.amount, r.note, pl.id AS policy_id,
            pl.policy_number, pl.carrier_name, pl.fund_code,
            pl.display_name, pl.insured_first, pl.insured_last,
            r.amount * (${shareOf('pl.id', 2)} / 100.0) AS my_amount
       FROM policy_reminders r
       JOIN policy_latest pl ON pl.id = r.policy_id
      WHERE r.kind = 'Premium' AND r.done_at IS NULL AND r.due_date >= CURRENT_DATE
        AND pl.status NOT IN ('Lapsed','Sold','Matured')
        AND ($1 = '' OR pl.fund_code = ANY(string_to_array($1, ',')))
        AND ${visibleTo('pl.id', 'pl.fund_id', 2, 3)}
      ORDER BY r.due_date, pl.insured_last`,
    [fund, scope, funds]
  );
  const postedRows = posted.map((r) => ({
    policy_id: r.policy_id, policy_number: r.policy_number, carrier_name: r.carrier_name,
    insured: r.display_name || `${r.insured_first || ''} ${r.insured_last || ''}`.trim() || '—',
    fund_code: r.fund_code, amount: Number(r.my_amount) || 0, mode: 'Scheduled',
    due_date: String(r.due_date).slice(0, 10), overdue: false,
    note: r.note || '', source: 'scheduled', reminder_id: r.id,
  }));
  for (const r of postedRows) {
    const b = buckets.get(r.due_date.slice(0, 7));
    if (b) { b.total += r.amount; b.payments.push(r); }
  }

  /* Policies carrying no scheduled premium at all. Not shown in the report
     — it is a working list, and one that says "nothing has been entered
     here yet" rather than "this policy needs no premium". */
  const scheduledPolicies = new Set(postedRows.map((r) => r.policy_id));
  const noSchedule = rows
    .filter((p) => !scheduledPolicies.has(p.id))
    .map((p) => ({ ...p,
      insured: p.display_name
        || `${p.insured_first || ''} ${p.insured_last || ''}`.trim() || '—',
      reason: 'Nothing scheduled on the servicing calendar' }));
  // Re-run the cumulative column now that the posted rows are in their buckets.
  let cum = 0;
  for (const b of schedule) {
    b.payments.sort((x, y) => (x.due_date < y.due_date ? -1 : 1));
    cum += b.total; b.cumulative = cum;
  }

  /* The dated window. Everything due between today and today plus `days`,
     in one list — which is also exactly what a capital call is made of. */
  const from = today();
  const to = new Date(Date.now() + (days || 0) * 86400000).toISOString().slice(0, 10);
  const inWindow = days
    ? schedule.flatMap((b) => b.payments)
        // Anything already overdue belongs in front of somebody now, whatever
        // window was asked for — it is the most urgent thing on the list.
        .filter((x) => x.overdue || (x.due_date >= from && x.due_date <= to))
        .sort((a, b2) => (a.due_date < b2.due_date ? -1 : 1))
    : [];

  res.json({
    months,
    days,
    window: days
      ? { days, from, to, total: inWindow.reduce((s2, x) => s2 + x.amount, 0),
          payments: inWindow,
          policies: new Set(inWindow.map((x) => x.policy_id)).size }
      : null,
    generatedAt: new Date().toISOString(),
    schedule,
    grandTotal: cum,
    policiesScheduled: scheduledPolicies.size,
    noSchedule,
  });
}));

/** Everything a portfolio summary needs that /analytics/summary doesn't cover. */
router.get('/reports/portfolio', wrap(async (req, res) => {
  const fund = fundParam(req.query.fund);
  const scope = scopeId(req);
  const funds = fundScope(req);
  const w = `(${shareOf('pl.id', 2)} / 100.0)`;
  const vis3 = visibleTo('pl.id', 'pl.fund_id', 2, 3);
  const [totals, byCarrier, byProduct, byFund, ages] = await Promise.all([
    q(`SELECT COUNT(*)::int AS policy_count,
              COALESCE(SUM(pl.face_amount * ${w}),0) AS total_face,
              COALESCE(SUM(${afterCarry('COALESCE(pl.death_benefit, pl.face_amount)',
                'pl.total_invested', 2)} * ${w}),0) AS total_death_benefit,
              COALESCE(SUM(pl.cash_surrender_value * ${w}),0) AS total_csv,
              COALESCE(SUM(pl.account_value * ${w}),0) AS total_av,
              COALESCE(SUM(pl.total_invested * ${w}),0) AS total_invested,
              COALESCE(SUM(pl.total_acquisition * ${w}),0) AS total_acquisition,
              COALESCE(SUM(pl.total_premiums * ${w}),0) AS total_premiums,
              COALESCE(SUM(pl.cost_of_insurance * ${w}),0) AS monthly_coi,
              COALESCE(SUM(pl.premium_required * ${w}),0) AS annual_premium,
              /* What is actually scheduled to go out over the next year.
                 The line above is the sum of the annual figures on the
                 policy forms and is kept as reference; this is the one
                 that answers "what do we have to find". */
              COALESCE(SUM((SELECT COALESCE(SUM(r.amount), 0) FROM policy_reminders r
                             WHERE r.policy_id = pl.id AND r.kind = 'Premium'
                               AND r.done_at IS NULL
                               AND r.due_date >= CURRENT_DATE
                               AND r.due_date < CURRENT_DATE + 365) * ${w}), 0)
                                                        AS scheduled_12mo
         FROM policy_latest pl
        WHERE pl.status NOT IN ('Lapsed','Sold','Matured')
          AND ($1 = '' OR pl.fund_code = ANY(string_to_array($1, ','))) AND ${vis3}`, [fund, scope, funds]),
    q(`SELECT pl.carrier_name, COUNT(*)::int AS n,
              COALESCE(SUM(COALESCE(pl.death_benefit, pl.face_amount) * ${w}),0) AS face
         FROM policy_latest pl
        WHERE pl.status NOT IN ('Lapsed','Sold','Matured')
          AND ($1 = '' OR pl.fund_code = ANY(string_to_array($1, ','))) AND ${vis3}
        GROUP BY pl.carrier_name ORDER BY face DESC`, [fund, scope, funds]),
    q(`SELECT COALESCE(NULLIF(pl.product_type,''),'Unclassified') AS product_type,
              COUNT(*)::int AS n,
              COALESCE(SUM(COALESCE(pl.death_benefit, pl.face_amount) * ${w}),0) AS face
         FROM policy_latest pl
        WHERE pl.status NOT IN ('Lapsed','Sold','Matured')
          AND ($1 = '' OR pl.fund_code = ANY(string_to_array($1, ','))) AND ${vis3}
        GROUP BY 1 ORDER BY face DESC`, [fund, scope, funds]),
    q(`SELECT COALESCE(pl.fund_code,'Unassigned') AS fund_code, COUNT(*)::int AS n,
              COALESCE(SUM(COALESCE(pl.death_benefit, pl.face_amount) * ${w}),0) AS face,
              COALESCE(SUM(pl.total_invested * ${w}),0) AS invested
         FROM policy_latest pl
        WHERE pl.status NOT IN ('Lapsed','Sold','Matured')
          AND ($1 = '' OR pl.fund_code = ANY(string_to_array($1, ','))) AND ${vis3}
        GROUP BY 1 ORDER BY face DESC`, [fund, scope, funds]),
    q(`SELECT COALESCE(AVG(EXTRACT(YEAR FROM age(pl.insured_dob))),0) AS avg_age,
              COALESCE(SUM(EXTRACT(YEAR FROM age(pl.insured_dob)) * COALESCE(pl.death_benefit, pl.face_amount, 0))
                / NULLIF(SUM(COALESCE(pl.death_benefit, pl.face_amount, 0)), 0), 0) AS avg_age_db,
              COALESCE(MIN(EXTRACT(YEAR FROM age(pl.insured_dob))),0) AS min_age,
              COALESCE(MAX(EXTRACT(YEAR FROM age(pl.insured_dob))),0) AS max_age
         FROM policy_latest pl
        WHERE pl.status NOT IN ('Lapsed','Sold','Matured') AND pl.insured_dob IS NOT NULL
          AND ($1 = '' OR pl.fund_code = ANY(string_to_array($1, ','))) AND ${vis3}`, [fund, scope, funds]),
  ]);

  res.json({
    generatedAt: new Date().toISOString(),
    totals: totals.rows[0],
    byCarrier: byCarrier.rows,
    byProduct: byProduct.rows,
    byFund: byFund.rows,
    ages: ages.rows[0],
    scopedToInvestor: scope !== null,
  });
}));

/* ------------------------------------------------------------------ *
 * lookup helpers used by create/import
 * ------------------------------------------------------------------ */

export async function resolveFund(body) {
  if (body.fund_id) return int(body.fund_id);
  const code = str(body.fund_code || body.owner || body.fund);
  if (!code) return null;
  const { rows } = await q(
    `INSERT INTO funds (code, name) VALUES ($1,$1)
     ON CONFLICT (code) DO UPDATE SET code = EXCLUDED.code RETURNING id`,
    [code]
  );
  return rows[0].id;
}

export async function resolveInsured(body) {
  if (body.insured_id) return int(body.insured_id);

  let first = str(body.insured_first_name || body.first_name);
  let last = str(body.insured_last_name || body.last_name);
  const display = str(body.insured_name || body.display_name || body.primary_insured);

  // "Wolfe, Dean & Cheryl"  ->  last "Wolfe", first "Dean & Cheryl"
  if (!last && display.includes(',')) {
    const [l, f] = display.split(',');
    last = str(l);
    first = str(f);
  } else if (!last && display) {
    const parts = display.split(/\s+/);
    last = parts.pop();
    first = parts.join(' ');
  }
  if (!first && !last && !display) return null;

  const dob = date(body.dob || body.insured_dob);
  const { rows: found } = await q(
    `SELECT id FROM insureds
      WHERE lower(last_name) = lower($1)
        AND lower(first_name) = lower($2)
        AND ($3::date IS NULL OR dob IS NULL OR dob = $3::date)
      LIMIT 1`,
    [last, first, dob]
  );
  if (found[0]) {
    /* Fill in what the record does not have yet. Somebody entering a policy
       knows the sex and the state of the person they are entering; if the
       insured was created by an import that carried neither, this is the
       moment it becomes known. Nothing already recorded is overwritten —
       correcting a value is what the insured's own form is for. */
    const fill = {
      gender: str(body.gender) || null,
      state: str(body.state) || null,
      le_months: int(body.le_months),
    };
    const sets = Object.entries(fill).filter(([, v]) => v !== null && v !== '');
    if (sets.length)
      await q(
        `UPDATE insureds SET ${sets.map(([k], i) => `${k} = COALESCE(${k}, $${i + 1})`).join(', ')}
          WHERE id = $${sets.length + 1}`,
        [...sets.map(([, v]) => v), found[0].id]);
    return found[0].id;
  }

  const { rows } = await q(
    `INSERT INTO insureds (first_name, last_name, display_name, dob, gender, state, le_months)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [first, last, display || `${first} ${last}`.trim(), dob,
     str(body.gender) || null, str(body.state) || null, int(body.le_months)]
  );
  return rows[0].id;
}

/* ------------------------------------------------------------------ *
 * operating agreements
 *
 * A manager fills in the blanks, names the members, and issues it. Each
 * member then signs it in their own portal. Three rules make that worth
 * anything:
 *
 *   - the text is frozen at issue, by hash. Editing an agreement that is
 *     out for signature is refused, because the alternative is a member
 *     bound to words they never read.
 *   - a signature records who, when, from where, and against which text.
 *   - only the person the signature belongs to can make it. Nobody signs
 *     on anybody else's behalf, manager included.
 * ------------------------------------------------------------------ */

const AGREEMENT_STATUSES = ['Draft', 'Out for signature', 'Executed', 'Void'];

/* What kind of party is on the signature line.
 *
 * Everything except an individual signs through a human being: a company by
 * an officer or manager, a trust by its trustee, an IRA by its custodian.
 * The list mirrors `investors.investor_type` so a party's kind is read from
 * the record rather than guessed from the shape of its name — "Ward Family
 * Holdings" and "Ward Family" are not distinguishable by eye, and getting it
 * wrong in either direction produces a signature that does not bind. */
const PARTY_TYPES = ['Individual', 'Entity', 'Trust', 'IRA', 'Other'];
const signsThroughAPerson = (partyType) =>
  !!partyType && partyType !== 'Individual';

/* Where the kind of party comes from, in order of how much it is worth
   trusting:
 *
 *   1. what somebody chose on the form. A party who is not an investor on
 *      file has no record to read, and whoever drew the agreement knows.
 *   2. the investor record, which is where this is normally kept.
 *   3. the legal suffix on the name, as a default only.
 *
 * The third is a guess, but a narrow one: these are the endings a legal name
 * carries BECAUSE it is an entity, not a pattern in ordinary names. "Ward
 * Family Holdings" and "Ward Family" are not distinguishable by eye and this
 * does not try — it reads "Holdings LLC" and nothing else. A manager called
 * "Alan Spiegel" is a person and signs as one; "Poel Capital LLC" is not. */
const ENTITY_SUFFIX =
  /\b(l\.?l\.?c|l\.?l\.?l?\.?p|inc|incorporated|corp|corporation|co|company|ltd|limited|plc|pllc|partners|partnership|fund|foundation|holdings)\.?$/i;
const TRUST_WORD = /\btrust(ee|s)?\b|\bfamily trust\b|\brevocable\b/i;
const looksLikeAnEntity = (name) => {
  const n = String(name || '').trim().replace(/,\s*$/, '');
  if (!n) return null;
  if (TRUST_WORD.test(n)) return 'Trust';
  return ENTITY_SUFFIX.test(n) ? 'Entity' : null;
};
/* What to call the human being's authority, for the message rather than for
   validation — we do not police job titles. */
const CAPACITY_HINT = {
  Trust: 'Trustee', IRA: 'Custodian or account holder',
  Entity: 'Manager, Member, President…', Other: 'the capacity you sign in',
};
const TERM_KEYS = new Set(AGREEMENT_FIELDS.map((f) => f.key));

/** Only the blanks the template knows about, coerced to their own type. */
function cleanTerms(input) {
  const out = {};
  for (const field of AGREEMENT_FIELDS) {
    const raw = input?.[field.key];
    if (raw === undefined) continue;
    if (field.type === 'pct' || field.type === 'int') {
      const n = num(raw);
      if (n !== null) out[field.key] = field.type === 'int' ? Math.round(n) : n;
    } else if (field.type === 'date') {
      const d = date(raw);
      if (d) out[field.key] = d;
    } else {
      const v = str(raw);
      if (v) out[field.key] = v.slice(0, 500);
    }
  }
  return out;
}

/** The agreement, its parties, and the text as it stands. */
async function loadAgreement(id) {
  const { rows } = await q(
    `SELECT a.*, f.code AS fund_code, p.policy_number,
            u.full_name AS created_by_name, iu.full_name AS issued_by_name
       FROM agreements a
       LEFT JOIN funds f     ON f.id = a.fund_id
       LEFT JOIN policies p  ON p.id = a.policy_id
       LEFT JOIN users u     ON u.id = a.created_by
       LEFT JOIN users iu    ON iu.id = a.issued_by
      WHERE a.id = $1`, [id]);
  const a = rows[0];
  if (!a) return null;
  const { rows: signers } = await q(
    `SELECT s.*, i.name AS investor_name
       FROM agreement_signers s
       LEFT JOIN investors i ON i.id = s.investor_id
      WHERE s.agreement_id = $1
      ORDER BY (s.role = 'Manager') DESC, s.sort_order, s.id`, [id]);
  a.signers = signers;
  a.blocks = renderAgreement(a.terms || {}, signers);
  a.current_hash = createHash('sha256').update(canonicalText(a.blocks)).digest('hex');
  a.signed_count = signers.filter((x) => x.signed_at).length;
  a.member_count = signers.filter((x) => x.role !== 'Manager').length;
  return a;
}

/** Which agreements this reader may see at all. */
function agreementScope(req) {
  if (isInvestor(req))
    return {
      sql: `a.status <> 'Draft' AND EXISTS (SELECT 1 FROM agreement_signers s
             WHERE s.agreement_id = a.id AND s.investor_id = $1)`,
      params: [Number(req.user.iid) || -1],
    };
  const funds = fundScope(req);
  if (funds === null) return { sql: 'TRUE', params: [] };
  return { sql: '(a.fund_id IS NULL OR a.fund_id = ANY($1))', params: [funds] };
}

const canSeeAgreement = async (req, id) => {
  const scope = agreementScope(req);
  const { rows } = await q(
    `SELECT 1 FROM agreements a WHERE a.id = $${scope.params.length + 1} AND ${scope.sql}`,
    [...scope.params, id]);
  return rows.length > 0;
};

/** The blanks, so the form can be built from the template rather than guessed. */
router.get('/agreement-template', blockInvestors, wrap(async (req, res) => {
  res.json({ fields: AGREEMENT_FIELDS });
}));

router.get('/agreements', wrap(async (req, res) => {
  const scope = agreementScope(req);
  const { rows } = await q(
    `SELECT a.id, a.title, a.status, a.fund_id, a.policy_id, a.issued_at, a.executed_at,
            a.created_at, a.terms->>'llc_name' AS llc_name,
            a.terms->>'effective_date' AS effective_date,
            f.code AS fund_code, p.policy_number,
            (SELECT COUNT(*)::int FROM agreement_signers s
              WHERE s.agreement_id = a.id AND s.role <> 'Manager')          AS member_count,
            -- Everybody who has to sign, the manager included: "2 of 3
            -- signed" is a sentence, "2 signed" against "1 member" is a
            -- puzzle.
            (SELECT COUNT(*)::int FROM agreement_signers s
              WHERE s.agreement_id = a.id)                                  AS party_count,
            (SELECT COUNT(*)::int FROM agreement_signers s
              WHERE s.agreement_id = a.id AND s.signed_at IS NOT NULL)      AS signed_count,
            ${isInvestor(req)
              ? `(SELECT s.signed_at FROM agreement_signers s
                   WHERE s.agreement_id = a.id AND s.investor_id = $1)`
              : 'NULL::timestamptz'}                                        AS my_signed_at
       FROM agreements a
       LEFT JOIN funds f    ON f.id = a.fund_id
       LEFT JOIN policies p ON p.id = a.policy_id
      WHERE ${scope.sql}
      ORDER BY a.created_at DESC`, scope.params);
  res.json(rows);
}));

router.get('/agreements/:id', wrap(async (req, res) => {
  res.locals.identified = true;      // a party reads their own agreement whole
  if (!(await canSeeAgreement(req, req.params.id)))
    return res.status(404).json({ error: 'Agreement not found' });
  const a = await loadAgreement(req.params.id);
  if (!a) return res.status(404).json({ error: 'Agreement not found' });
  /* An investor is shown the document and their own line on it. Who else
     was asked, what they put in and what they hold is somebody else's
     business — except on the Schedule, which is part of the agreement
     they are signing and which they are entitled to read in full. */
  if (isInvestor(req)) {
    const mine = Number(req.user.iid);
    a.me = a.signers.find((s) => s.investor_id === mine) || null;
    a.signers = a.signers.map((s) => ({
      id: s.id, role: s.role, name: s.name, pct: s.pct, contribution: s.contribution,
      signed_at: s.signed_at, is_me: s.investor_id === mine,
      /* What kind of party each one is, and who signed for it, are part of the
         signature block on a document they are a party to — not somebody
         else's business the way a contribution is. */
      party_type: s.party_type, signed_by_name: s.signed_by_name,
      signed_by_title: s.signed_by_title,
    }));
  }
  res.json(a);
}));

router.post('/agreements', blockInvestors, requireRole('admin', 'manager'), wrap(async (req, res) => {
  const funds = fundScope(req);
  const fundId = int(req.body.fund_id);
  if (funds && fundId && !funds.includes(fundId))
    return res.status(403).json({ error: 'That owner entity is not one of yours' });
  const terms = cleanTerms(req.body.terms);
  const { rows } = await q(
    `INSERT INTO agreements (title, fund_id, policy_id, terms, created_by)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [str(req.body.title) || terms.llc_name || 'Operating agreement',
     fundId, int(req.body.policy_id), JSON.stringify(terms), req.user.uid]);
  await audit(req.user.uid, 'agreement', rows[0].id, 'create', terms.llc_name || '');
  res.status(201).json({ id: rows[0].id });
}));

router.put('/agreements/:id', blockInvestors, requireRole('admin', 'manager'), wrap(async (req, res) => {
  if (!(await canSeeAgreement(req, req.params.id)))
    return res.status(404).json({ error: 'Agreement not found' });
  const { rows: cur } = await q('SELECT status FROM agreements WHERE id = $1', [req.params.id]);
  if (cur[0].status !== 'Draft')
    return res.status(409).json({
      error: 'This agreement has already gone out for signature. Recall it first — anyone who has '
        + 'signed will have to sign again, which is the point.' });

  const terms = cleanTerms(req.body.terms);
  const fundId = int(req.body.fund_id);
  const funds = fundScope(req);
  if (funds && fundId && !funds.includes(fundId))
    return res.status(403).json({ error: 'That owner entity is not one of yours' });
  await q(
    `UPDATE agreements SET title = $1, fund_id = $2, policy_id = $3, terms = $4, updated_at = now()
      WHERE id = $5`,
    [str(req.body.title) || terms.llc_name || 'Operating agreement',
     fundId, int(req.body.policy_id), JSON.stringify(terms), req.params.id]);
  await audit(req.user.uid, 'agreement', Number(req.params.id), 'update', terms.llc_name || '');
  res.json({ ok: true });
}));

/** Replace the list of parties. Draft only, for the same reason. */
router.put('/agreements/:id/signers', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    if (!(await canSeeAgreement(req, req.params.id)))
      return res.status(404).json({ error: 'Agreement not found' });
    const { rows: cur } = await q('SELECT status, terms FROM agreements WHERE id = $1', [req.params.id]);
    if (cur[0].status !== 'Draft')
      return res.status(409).json({ error: 'Recall the agreement before changing who is on it' });

    const incoming = Array.isArray(req.body.signers) ? req.body.signers : [];
    const investorIds = incoming.map((s) => int(s.investor_id)).filter(Boolean);
    const barred = await investorsOutOfScope(req, investorIds);
    if (barred.length)
      return res.status(403).json({
        error: 'You can only put investors on an agreement if they are in your own entities, or '
          + 'an administrator has given you access to them.' });

    /* What kind of party each one is, read from the investor record now and
       then frozen on the agreement. A company, a trust or an IRA signs
       through a human being, and which of the two it is must not change
       because somebody edited a record while the document was out. */
    const types = new Map();
    if (investorIds.length) {
      const { rows: kinds } = await q(
        'SELECT id, investor_type FROM investors WHERE id = ANY($1)', [investorIds]);
      for (const k of kinds) types.set(k.id, k.investor_type || 'Individual');
    }

    const seen = new Set();
    const rows = [];
    for (const s of incoming) {
      const investorId = int(s.investor_id);
      if (investorId && seen.has(investorId)) continue;
      if (investorId) seen.add(investorId);
      const name = str(s.name);
      if (!name && !investorId) continue;
      rows.push({
        investor_id: investorId,
        role: s.role === 'Manager' ? 'Manager' : 'Member',
        name, email: str(s.email), address: str(s.address),
        contribution: num(s.contribution), pct: num(s.pct),
        party_type: PARTY_TYPES.includes(str(s.party_type)) ? str(s.party_type)
          : types.get(investorId)
          || looksLikeAnEntity(name)
          || 'Individual',
      });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM agreement_signers WHERE agreement_id = $1', [req.params.id]);
      for (const [i, r] of rows.entries())
        await client.query(
          `INSERT INTO agreement_signers (agreement_id, investor_id, role, name, email, address,
                                          contribution, pct, sort_order, party_type)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [req.params.id, r.investor_id, r.role, r.name, r.email, r.address,
           r.contribution, r.pct, i, r.party_type]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(req.user.uid, 'agreement', Number(req.params.id), 'update',
      `${rows.length} part${rows.length === 1 ? 'y' : 'ies'}`);
    res.json({ ok: true, signers: rows.length });
  }));

/**
 * Issue it. This is the moment the text stops moving: the rendered
 * document is hashed and the hash is stored, and every signature from
 * here on is checked against it.
 */
router.post('/agreements/:id/issue', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    if (!(await canSeeAgreement(req, req.params.id)))
      return res.status(404).json({ error: 'Agreement not found' });
    const a = await loadAgreement(req.params.id);
    if (a.status !== 'Draft')
      return res.status(409).json({ error: 'This agreement is already out for signature' });

    const missing = AGREEMENT_FIELDS.filter((f) => f.required && !str(a.terms?.[f.key]))
      .map((f) => f.label);
    if (missing.length)
      return res.status(400).json({ error: `Still to fill in: ${missing.join(', ')}.` });
    if (!a.signers.some((s) => s.role !== 'Manager'))
      return res.status(400).json({ error: 'Add at least one member before sending it out' });

    await q(
      `UPDATE agreements SET status = 'Out for signature', body_hash = $1,
                             issued_at = now(), issued_by = $2, updated_at = now()
        WHERE id = $3`, [a.current_hash, req.user.uid, req.params.id]);
    await audit(req.user.uid, 'agreement', Number(req.params.id), 'update',
      `issued to ${a.member_count} member(s) · ${a.current_hash.slice(0, 16)}`);

    /* Each party who has a portal login is told it is waiting. An agreement
       nobody knows about is an agreement nobody signs. */
    const { rows: parties } = await q(
      `SELECT u.id, u.email, s.name
         FROM agreement_signers s
         JOIN users u ON u.investor_id = s.investor_id AND u.is_active = TRUE
        WHERE s.agreement_id = $1 AND s.role <> 'Manager'`, [req.params.id]);
    for (const party of parties)
      await sendMail('agreement_out', {
        to: party.email, userId: party.id, name: party.name,
        title: a.terms?.llc_name || a.title || 'An operating agreement',
        parties: `${a.member_count} ${a.member_count === 1 ? 'member is' : 'members are'} `
          + 'party to it, and the manager signs as well.',
      });
    res.json({ ok: true, body_hash: a.current_hash, sent_to: a.member_count });
  }));

/** Pull it back to draft. Signatures already given are cleared, and said so. */
router.post('/agreements/:id/recall', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    if (!(await canSeeAgreement(req, req.params.id)))
      return res.status(404).json({ error: 'Agreement not found' });
    const { rows: cur } = await q('SELECT status FROM agreements WHERE id = $1', [req.params.id]);
    if (cur[0].status === 'Executed')
      return res.status(409).json({
        error: 'This agreement is fully executed. Void it and issue a replacement rather than '
          + 'unpicking signatures.' });
    const { rowCount } = await q(
      `UPDATE agreement_signers SET signed_at = NULL, signed_name = NULL, signed_ip = NULL,
                                    signed_agent = NULL, signed_hash = NULL,
                                    signed_by_name = '', signed_by_title = '',
                                    declined_at = NULL, decline_note = ''
        WHERE agreement_id = $1 AND (signed_at IS NOT NULL OR declined_at IS NOT NULL)`,
      [req.params.id]);
    await q(
      `UPDATE agreements SET status = 'Draft', body_hash = NULL, issued_at = NULL,
                             executed_at = NULL, updated_at = now()
        WHERE id = $1`, [req.params.id]);
    await audit(req.user.uid, 'agreement', Number(req.params.id), 'update',
      `recalled to draft, ${rowCount} signature(s) cleared`);
    res.json({ ok: true, cleared: rowCount });
  }));

router.post('/agreements/:id/void', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    if (!(await canSeeAgreement(req, req.params.id)))
      return res.status(404).json({ error: 'Agreement not found' });
    const reason = str(req.body.reason);
    if (!reason) return res.status(400).json({ error: 'Say why it is being voided' });
    await q(
      `UPDATE agreements SET status = 'Void', void_reason = $1, updated_at = now() WHERE id = $2`,
      [reason, req.params.id]);
    await audit(req.user.uid, 'agreement', Number(req.params.id), 'update', `voided: ${reason}`);
    res.json({ ok: true });
  }));

router.delete('/agreements/:id', blockInvestors, requireRole('admin'), wrap(async (req, res) => {
  const { rows } = await q('SELECT status, title FROM agreements WHERE id = $1', [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Agreement not found' });
  if (rows[0].status !== 'Draft')
    return res.status(409).json({
      error: 'Only a draft can be deleted. An agreement that has been sent out is part of the '
        + 'record — void it instead.' });
  await q('DELETE FROM agreements WHERE id = $1', [req.params.id]);
  await audit(req.user.uid, 'agreement', Number(req.params.id), 'delete', rows[0].title);
  res.json({ ok: true });
}));

/**
 * Sign it.
 *
 * The signer types their own name, and it has to match the name on the
 * agreement — not as a security measure, but because a signature that
 * reads differently from the party it is under invites an argument later.
 * The hash of what they were shown is checked against the issued hash,
 * so a document that changed under them cannot be signed by accident.
 */
router.post('/agreements/:id/sign', wrap(async (req, res) => {
  if (!(await canSeeAgreement(req, req.params.id)))
    return res.status(404).json({ error: 'Agreement not found' });
  const a = await loadAgreement(req.params.id);
  if (a.status !== 'Out for signature')
    return res.status(409).json({
      error: a.status === 'Executed'
        ? 'This agreement is already fully executed'
        : 'This agreement is not out for signature' });

  const mine = isInvestor(req) ? Number(req.user.iid) : null;
  const signer = mine
    ? a.signers.find((s) => s.investor_id === mine)
    : a.signers.find((s) => s.role === 'Manager');
  if (!signer)
    return res.status(403).json({ error: 'You are not a party to this agreement' });
  if (signer.signed_at)
    return res.status(409).json({ error: 'You have already signed this agreement' });

  const typed = str(req.body.signed_name);
  if (!typed) return res.status(400).json({ error: 'Type your name to sign' });
  const tidy = (v) => String(v).toLowerCase().replace(/[^a-z]/g, '');
  if (tidy(typed) !== tidy(signer.name))
    return res.status(400).json({
      error: `Sign as "${signer.name}" — that is the name this agreement is drawn in.` });

  /* A company, trust or IRA cannot hold a pen.
   *
   * Where the party is one, the signature line needs both halves: the entity,
   * which is the party bound, and the person signing for it in the capacity
   * that gives them the authority. The entity name alone is not a signature,
   * and the person's name alone binds the person rather than the entity —
   * which is the failure worth preventing, because it is invisible until
   * somebody tries to enforce the agreement. */
  const byName = str(req.body.signed_by_name);
  const byTitle = str(req.body.signed_by_title);
  const entity = signsThroughAPerson(signer.party_type);
  if (entity) {
    if (!byName)
      return res.status(400).json({
        error: `${signer.name} is ${signer.party_type === 'Trust' ? 'a trust'
          : signer.party_type === 'IRA' ? 'an account' : 'an entity'}, so it signs through a `
          + 'person. Give the name of the individual signing on its behalf.' });
    if (byName.length < 2 || !/[a-z]/i.test(byName))
      return res.status(400).json({ error: 'That does not look like a person’s name.' });
    if (tidy(byName) === tidy(signer.name))
      return res.status(400).json({
        error: `The person signing has to be named as well as ${signer.name}. `
          + 'Repeating the entity name does not say who signed.' });
    if (!byTitle)
      return res.status(400).json({
        error: 'Give the capacity you are signing in — '
          + `${CAPACITY_HINT[signer.party_type] || 'Manager, Trustee…'}.` });
  }

  if (req.body.agreed !== true)
    return res.status(400).json({ error: 'Tick the box to confirm you intend to sign' });
  if (a.body_hash && str(req.body.body_hash) && str(req.body.body_hash) !== a.body_hash)
    return res.status(409).json({
      error: 'The agreement changed since this page was opened. Reload it and read it again '
        + 'before signing.' });

  /* The same resolution the sign-in fingerprint uses: behind a CDN the
     socket address is the CDN, and a signature stamped with a Cloudflare
     machine's address records nothing about who signed. */
  const ip = clientIp(req) || req.socket?.remoteAddress || '';

  await q(
    `UPDATE agreement_signers
        SET signed_at = now(), signed_name = $1, signed_ip = $2, signed_agent = $3,
            signed_hash = $4, declined_at = NULL, decline_note = '',
            signed_by_name = $5, signed_by_title = $6
      WHERE id = $7`,
    [typed, ip.slice(0, 64), String(req.headers['user-agent'] || '').slice(0, 300),
     a.body_hash || a.current_hash,
     entity ? byName.slice(0, 120) : '', entity ? byTitle.slice(0, 80) : '',
     signer.id]);

  // Everyone who had to sign has signed: file it.
  const after = await loadAgreement(req.params.id);
  const outstanding = after.signers.filter((s) => !s.signed_at);
  let documentId = null;
  if (!outstanding.length) {
    documentId = await fileExecutedAgreement(after, req.user.uid);
    await q(
      `UPDATE agreements SET status = 'Executed', executed_at = now(), document_id = $1,
                             updated_at = now() WHERE id = $2`, [documentId, req.params.id]);
  }
  await audit(req.user.uid, 'agreement', Number(req.params.id), 'update',
    `signed by ${typed}${entity ? ` (by ${byName}, ${byTitle})` : ''}${
      outstanding.length ? `, ${outstanding.length} to go` : ' — fully executed'}`);

  /* Whoever sent it out is waiting on it, so they hear about each signature
     rather than having to keep opening the page to look. */
  await tellStaff('agreement_signed',
    await staffAudience({ fundId: a.fund_id, investorId: signer.investor_id,
      alsoUserId: a.issued_by }), {
      title: a.terms?.llc_name || a.title || 'the operating agreement',
      who: `${typed}${entity ? ` (by ${byName}, ${byTitle})` : ''}`,
      outstanding: outstanding.length,
    });
  res.json({ ok: true, executed: !outstanding.length, outstanding: outstanding.length });
}));

/** A party can also say no, which is information rather than an error. */
router.post('/agreements/:id/decline', wrap(async (req, res) => {
  if (!(await canSeeAgreement(req, req.params.id)))
    return res.status(404).json({ error: 'Agreement not found' });
  const a = await loadAgreement(req.params.id);
  const mine = isInvestor(req) ? Number(req.user.iid) : null;
  const signer = mine
    ? a.signers.find((s) => s.investor_id === mine)
    : a.signers.find((s) => s.role === 'Manager');
  if (!signer) return res.status(403).json({ error: 'You are not a party to this agreement' });
  if (signer.signed_at)
    return res.status(409).json({ error: 'You have already signed this agreement' });
  await q(
    `UPDATE agreement_signers SET declined_at = now(), decline_note = $1 WHERE id = $2`,
    [str(req.body.note).slice(0, 500), signer.id]);
  await audit(req.user.uid, 'agreement', Number(req.params.id), 'update',
    `declined by ${signer.name}`);
  /* A refusal needs answering more urgently than a signature does, and it is
     the one thing nobody thinks to go and look for. */
  await tellStaff('agreement_declined',
    await staffAudience({ fundId: a.fund_id, investorId: signer.investor_id,
      alsoUserId: a.issued_by }), {
      title: a.terms?.llc_name || a.title || 'the operating agreement',
      who: signer.name, note: str(req.body.note).slice(0, 300),
    });
  res.json({ ok: true });
}));

/**
 * The PDF, at any stage.
 *
 * A draft prints with empty signature lines and a watermark of sorts in
 * its filename; an executed one prints with the signatures and the audit
 * line under each. Same renderer either way, so what a member reads
 * before signing is what they get afterwards.
 */
router.get('/agreements/:id/pdf', wrap(async (req, res) => {
  if (!(await canSeeAgreement(req, req.params.id)))
    return res.status(404).json({ error: 'Agreement not found' });
  const a = await loadAgreement(req.params.id);
  const pdf = agreementPdf(a.blocks, {
    title: a.title,
    hash: a.body_hash || a.current_hash,
  });
  const stem = safeName(`${a.terms?.llc_name || a.title || 'agreement'}`)
    .replace(/\.[^.]*$/, '').slice(0, 60) || 'agreement';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition',
    `inline; filename="${stem}-${a.status === 'Executed' ? 'executed' : 'draft'}.pdf"`);
  res.setHeader('Content-Length', pdf.length);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(pdf);
}));

/**
 * File the executed agreement in the cabinet, one copy per member.
 *
 * A copy each rather than one shared copy: the documents cabinet shares a
 * row with exactly one investor, and an agreement every member can see is
 * an agreement whose Schedule tells each of them what the others put in.
 * They are entitled to that on their own copy and nowhere else.
 */
async function fileExecutedAgreement(a, userId) {
  const pdf = agreementPdf(a.blocks, { title: a.title, hash: a.body_hash || a.current_hash });
  const checksum = createHash('sha256').update(pdf).digest('hex');
  const stem = safeName(`${a.terms?.llc_name || a.title || 'agreement'}`)
    .replace(/\.[^.]*$/, '').slice(0, 60) || 'agreement';
  const fileName = `${stem}-executed.pdf`;
  const year = Number(String(a.terms?.effective_date || '').slice(0, 4)) || null;

  let firstId = null;
  const members = a.signers.filter((s) => s.role !== 'Manager' && s.investor_id);
  const targets = members.length ? members : [{ investor_id: null }];
  for (const m of targets) {
    const { rows } = await q(
      `INSERT INTO documents (title, category, doc_year, notes, fund_id, investor_id,
                              policy_id, shared, file_name, mime_type, byte_size,
                              checksum, content, uploaded_by)
       VALUES ($1,'LLC Agreement',$2,$3,$4,$5,$6,TRUE,$7,'application/pdf',$8,$9,$10,$11)
       RETURNING id`,
      [a.title || a.terms?.llc_name || 'Operating agreement', year,
       `Executed ${new Date().toISOString().slice(0, 10)} · document ${
         (a.body_hash || a.current_hash).slice(0, 16)}`,
       a.fund_id, m.investor_id, a.policy_id, fileName, pdf.length, checksum, pdf, userId]);
    firstId = firstId ?? rows[0].id;
  }
  return firstId;
}

/* ---------------------- the queue, for the firm --------------------- */

const applicationRow = (a) => ({
  ...a,
  tax_id_enc: undefined,
  tax_id_key: undefined,
  password_hash: undefined,
  tax_id_masked: maskTaxId(a.tax_id_last4, a.investor_type),
});

router.get('/applications', blockInvestors, requireRole('admin', 'manager', 'editor'),
  wrap(async (req, res) => {
    const status = APPLICATION_STATUSES.includes(str(req.query.status))
      ? str(req.query.status) : '';
    const { rows } = await q(
      `SELECT a.*, u.full_name AS decided_by_name, i.name AS investor_name
         FROM investor_applications a
         LEFT JOIN users u     ON u.id = a.decided_by
         LEFT JOIN investors i ON i.id = a.investor_id
        WHERE ($1 = '' OR a.status = $1)
        ORDER BY (a.status = 'Pending') DESC, a.submitted_at DESC`, [status]);
    res.json(rows.map(applicationRow));
  }));

/**
 * Lift the registration cap for an address that has hit it.
 *
 * The cap is deliberately blunt, so somebody legitimate will occasionally
 * run into it — an adviser onboarding a group, a family filing separately
 * from one house. When they telephone, this is the answer, rather than
 * telling them to wait an hour. Administrators only, and on the record.
 */
router.delete('/register-throttle', blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const ip = str(req.body?.ip);
    const { rowCount } = await q(
      `DELETE FROM login_attempts
        WHERE ident LIKE 'register:%' AND ($1 = '' OR ident = 'register:' || $1)`, [ip]);
    await audit(req.user.uid, 'user', null, 'update',
      `cleared the registration limit${ip ? ` for ${ip}` : ' for every address'} · ${rowCount} row(s)`);
    res.json({ ok: true, cleared: rowCount });
  }));

/** How many are waiting — for the badge, so the menu can say so. */
router.get('/applications/summary', blockInvestors, wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT COUNT(*)::int AS pending FROM investor_applications WHERE status = 'Pending'`);
  res.json({ pending: rows[0].pending });
}));

/**
 * The full tax number, once, deliberately, and on the record.
 *
 * Administrators only, and every read is written to the audit log with the
 * name of the person who asked. If somebody ever needs to answer "who has
 * looked at this investor's Social Security number", the answer is here.
 */
router.get('/applications/:id/tax-id', blockInvestors, requireRole('admin'),
  wrap(async (req, res) => {
    const { rows } = await q(
      'SELECT full_name, email, tax_id_enc FROM investor_applications WHERE id = $1',
      [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Application not found' });
    const value = openField(rows[0].tax_id_enc);
    await audit(req.user.uid, 'application', Number(req.params.id), 'read',
      `revealed tax id for ${rows[0].full_name}`);
    if (!value)
      return res.status(409).json({
        error: 'That number cannot be decrypted with the current key. It was stored under a '
          + 'different one — ask the applicant to supply it again.' });
    res.json({ tax_id: value });
  }));

/**
 * Approve.
 *
 * Creates the investor record and the login from what the applicant typed,
 * with the password they chose — they never have to be sent one, and
 * nobody here ever knows it. All of it in one transaction: an investor
 * with no login, or a login pointing at no investor, are both worse than
 * a failure that can be retried.
 */
router.post('/applications/:id/approve', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    const { rows: found } = await q(
      'SELECT * FROM investor_applications WHERE id = $1', [req.params.id]);
    const a = found[0];
    if (!a) return res.status(404).json({ error: 'Application not found' });
    if (a.status !== 'Pending')
      return res.status(409).json({ error: `This application was already ${a.status.toLowerCase()}` });

    const { rows: clash } = await q('SELECT id FROM users WHERE lower(email) = lower($1)', [a.email]);
    if (clash.length)
      return res.status(409).json({
        error: `${a.email} already has a login. Decline this application and use the existing `
          + 'account, or change the address on the account first.' });

    // The name the money is held in, if they gave one; otherwise their own.
    const investorName = str(a.entity_name) || str(a.full_name);

    /* Which of our entities this relationship belongs to. Optional — an
       investor can be opened before it is settled which LLC they will
       come in through — but naming it here is what puts them in front of
       that entity's manager straight away, rather than only once they
       hold something. A manager approving may only assign their own. */
    const fundId = int(req.body.fund_id);
    const scoped = fundScope(req);
    if (fundId && scoped && !scoped.includes(fundId))
      return res.status(403).json({ error: 'That owner entity is not one of yours' });
    const client = await pool.connect();
    let investorId; let userId;
    try {
      await client.query('BEGIN');
      const { rows: inv } = await client.query(
        `INSERT INTO investors (name, legal_name, investor_type, email, phone,
                                address_line1, address_line2, city, state, postal_code,
                                country, tax_id_last4, tax_id_enc, tax_id_key, fund_id, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [investorName, str(a.full_name), a.investor_type, a.email, a.phone,
         a.address_line1, a.address_line2, a.city, a.state, a.postal_code,
         a.country, a.tax_id_last4, a.tax_id_enc, a.tax_id_key, fundId,
         `Registered ${String(a.submitted_at).slice(0, 10)}${a.note ? ` · ${a.note}` : ''}`]);
      investorId = inv[0].id;

      const { rows: usr } = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role, investor_id)
         VALUES ($1,$2,$3,'investor',$4) RETURNING id`,
        [a.email, a.password_hash, a.full_name, investorId]);
      userId = usr[0].id;

      await client.query(
        `UPDATE investor_applications
            SET status = 'Approved', decided_at = now(), decided_by = $1,
                decision_note = $2, investor_id = $3, user_id = $4,
                password_hash = 'moved-to-account'
          WHERE id = $5`,
        [req.user.uid, str(req.body.note), investorId, userId, req.params.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      if (e.code === '23505')
        return res.status(409).json({
          error: 'Somebody else approved this application, or that email was taken while this '
            + 'one was open. Reload the list.' });
      throw e;
    } finally {
      client.release();
    }

    await audit(req.user.uid, 'application', Number(req.params.id), 'update',
      `approved ${a.full_name} · investor ${investorId} · user ${userId}${
        fundId ? ` · entity ${fundId}` : ' · no entity assigned'}`);
    /* They were told to expect this, so it has to arrive. Their password is
       the one they chose when they registered — nobody here has ever known
       it — so the message says to use that rather than carrying anything. */
    await sendMail('registration_approved', {
      to: a.email, userId, name: a.full_name, email: a.email });
    res.json({ ok: true, investor_id: investorId, user_id: userId,
               name: investorName, fund_id: fundId });
  }));

/**
 * Decline. The application is kept — a record of who asked and what was
 * decided is worth more than a tidy table — but the password hash is
 * thrown away, because there is no longer any account for it to become.
 */
router.post('/applications/:id/decline', blockInvestors, requireRole('admin', 'manager'),
  wrap(async (req, res) => {
    const { rows } = await q(
      `UPDATE investor_applications
          SET status = 'Declined', decided_at = now(), decided_by = $1, decision_note = $2,
              password_hash = 'declined'
        WHERE id = $3 AND status = 'Pending'
        RETURNING full_name, email`,
      [req.user.uid, str(req.body.note), req.params.id]);
    if (!rows[0])
      return res.status(409).json({ error: 'That application is no longer pending' });
    await audit(req.user.uid, 'application', Number(req.params.id), 'update',
      `declined ${rows[0].full_name}${str(req.body.note) ? ` · ${str(req.body.note)}` : ''}`);
    res.json({ ok: true });
  }));

/**
 * Delete. Administrators only, and the reason to keep it is stated in the
 * refusal: an approved application is the provenance of a live account.
 */
router.delete('/applications/:id', blockInvestors, requireRole('admin'), wrap(async (req, res) => {
  const { rows } = await q(
    'SELECT status, full_name, investor_id, user_id FROM investor_applications WHERE id = $1',
    [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Application not found' });
  /* An approved application is the provenance of a live account, so it
     stays. Once that account and that investor have both been deleted
     there is nothing left for it to be the provenance of, and keeping it
     is not record-keeping — it is litter. */
  if (rows[0].status === 'Approved' && (rows[0].investor_id || rows[0].user_id))
    return res.status(409).json({
      error: 'This application is where a live investor account came from. It stays on the '
        + 'record; disable the account instead if the relationship has ended.' });
  await q('DELETE FROM investor_applications WHERE id = $1', [req.params.id]);
  await audit(req.user.uid, 'application', Number(req.params.id), 'delete', rows[0].full_name);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ *
 * audit trail
 * ------------------------------------------------------------------ */

router.get('/audit', blockScoped, requireRole('admin'), wrap(async (req, res) => {
  const { rows } = await q(
    `SELECT a.*, u.email FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
      ORDER BY a.created_at DESC LIMIT 300`
  );
  res.json(rows);
}));

/* ==================================================================== *
 * Mortality Watch
 *
 * The routes behind the tab. The engine -- extraction, scoring, sources,
 * the sweep -- is src/mortality-watch.js; this is the part that reads
 * and writes on an administrator's behalf. Every route here is behind
 * the admin-only guard near the top of the file.
 * ==================================================================== */

/**
 * The email after a sweep. To every active administrator, each through
 * their own preference, and only when something was filed. Initials and
 * a score, never a name and never the notice's own address.
 */
export async function mortalityAlert(result) {
  const all = result?.filed || [];
  const filed = all.filter((f) => f.kind !== 'life');
  const lifeCount = all.length - filed.length;
  const overdue = result?.overdue || [];
  if (!filed.length && !overdue.length && !lifeCount) return;
  const ids = [...new Set([...filed.map((f) => f.person_id), ...overdue.map((o) => o.id)])];
  const { rows: ppl } = await q('SELECT id, name FROM watch_people WHERE id = ANY($1)', [ids]);
  const nameOf = new Map(ppl.map((p) => [p.id, p.name]));
  const initials = (full) => {
    const parts = String(full || '').trim().split(/\s+/);
    return initialsOf(parts[0], parts[parts.length - 1]) || '—';
  };
  const sorted = [...filed].sort((a, b) => b.score - a.score);
  const lines = sorted.slice(0, 25).map((f) => `· ${initials(nameOf.get(f.person_id))} — ${f.score}, ${
    f.score >= LIKELY ? 'likely' : 'possible'}${f.obit_dod ? ` · died ${
    new Date(`${String(f.obit_dod).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC' })}` : ''}${
    f.obit_place ? ` · ${f.obit_place}` : ''}`);
  if (sorted.length > 25) lines.push(`· and ${sorted.length - 25} more on the tab`);
  const likely = filed.filter((f) => f.score >= LIKELY).length;
  const { rows: admins } = await q(
    `SELECT id, email, full_name FROM users WHERE role = 'admin' AND is_active = TRUE
       AND email <> ''`);
  const usDate = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00Z`)
    .toLocaleDateString('en-US', { timeZone: 'UTC' });
  const overdueLines = overdue.slice(0, 25).map((o) => `· ${initials(o.name)} — ${
    o.last_alive ? `last confirmed alive ${usDate(o.last_alive)}` : 'nothing recorded yet'}`);
  if (overdue.length > 25) overdueLines.push(`· and ${overdue.length - 25} more on the tab`);
  for (const a of admins)
    await sendMail('mortality_alert', { to: a.email, userId: a.id, name: a.full_name,
      likely: String(likely), possible: String(filed.length - likely),
      checked: String(result.checked), matches: lines.join('\n'),
      overdue_count: String(overdue.length), overdue: overdueLines.join('\n'),
      overdue_days: String(overdue[0]?.days ?? await overdueDays()),
      life_count: String(lifeCount) });
}

/** Everything the tab shows, in one read. */
router.get('/mortality-watch', wrap(async (req, res) => {
  await syncPeople();
  const [pending, reviewed, people, sources, runs, lifePending, overdue, days] = await Promise.all([
    q(`SELECT m.*, w.name AS person_name, w.insured_id, w.dob AS person_dob,
              w.city AS person_city, w.state AS person_state,
              /* The last proof of life beside every death notice: a notice
                 that says "died the 21st" reads differently next to a call
                 with them on the 25th. */
              (SELECT json_build_object('observed_on', e.observed_on, 'kind', e.kind)
                 FROM watch_life_evidence e WHERE e.person_id = w.id
                ORDER BY e.observed_on DESC, e.id DESC LIMIT 1) AS last_alive,
              i.display_name, i.first_name AS insured_first, i.last_name AS insured_last,
              (SELECT json_agg(json_build_object('id', p.id, 'policy_number', p.policy_number,
                        'carrier', p.carrier_name, 'status', p.status, 'fund', f.code,
                        'benefit', COALESCE(p.face_amount, 0)) ORDER BY p.policy_number)
                 FROM policies p LEFT JOIN funds f ON f.id = p.fund_id
                WHERE p.insured_id = w.insured_id) AS policies
         FROM watch_matches m
         JOIN watch_people w ON w.id = m.person_id
         JOIN insureds i ON i.id = w.insured_id
        WHERE m.status = 'pending' AND m.kind = 'death'
        ORDER BY m.score DESC, m.found_at DESC`),
    q(`SELECT m.id, m.kind, m.status, m.score, m.obit_name, m.obit_dod, m.source_name, m.source_url,
              m.reviewed_at, m.reviewer_note, w.name AS person_name, w.insured_id,
              u.full_name AS reviewed_by_name
         FROM watch_matches m
         JOIN watch_people w ON w.id = m.person_id
         LEFT JOIN users u ON u.id = m.reviewed_by
        WHERE m.status <> 'pending'
        ORDER BY m.reviewed_at DESC NULLS LAST LIMIT 50`),
    q(`SELECT w.*,
              i.date_of_death AS insured_dod,
              EXISTS (SELECT 1 FROM policies p WHERE p.insured_id = w.insured_id
                       AND p.status = ANY('{Inforce,Grace,Pending}')) AS in_book,
              (SELECT COUNT(*)::int FROM watch_matches m
                WHERE m.person_id = w.id AND m.status = 'pending' AND m.kind = 'death') AS pending,
              (SELECT json_build_object('observed_on', e.observed_on, 'kind', e.kind)
                 FROM watch_life_evidence e WHERE e.person_id = w.id
                ORDER BY e.observed_on DESC, e.id DESC LIMIT 1) AS last_alive,
              (SELECT json_agg(json_build_object('id', p.id, 'policy_number', p.policy_number,
                        'status', p.status) ORDER BY p.policy_number)
                 FROM policies p WHERE p.insured_id = w.insured_id) AS policies
         FROM watch_people w JOIN insureds i ON i.id = w.insured_id
        ORDER BY (w.needs_attention <> '') DESC, w.name`),
    q('SELECT * FROM watch_sources ORDER BY id'),
    q(`SELECT r.*, u.full_name AS triggered_by_name FROM watch_runs r
         LEFT JOIN users u ON u.id = r.triggered_by
        ORDER BY r.started_at DESC LIMIT 15`),
    q(`SELECT m.*, w.name AS person_name, w.insured_id, w.dob AS person_dob,
              w.city AS person_city, w.state AS person_state
         FROM watch_matches m JOIN watch_people w ON w.id = m.person_id
        WHERE m.status = 'pending' AND m.kind = 'life'
        ORDER BY m.score DESC, m.found_at DESC`),
    overduePeople(),
    overdueDays(),
  ]);
  const overdueIds = new Set(overdue.map((o) => o.id));
  const watched = people.rows.filter((p) => p.watching && p.in_book && !p.insured_dod
    && p.status !== 'confirmed');
  const sched = scheduleSettings();
  res.json({
    pending: pending.rows,
    life_pending: lifePending.rows,
    reviewed: reviewed.rows,
    people: people.rows.map((p) => ({ ...p, overdue: overdueIds.has(p.id) })),
    overdue_count: overdue.length,
    overdue_days: days,
    life_kinds: LIFE_KINDS,
    sources: sources.rows,
    runs: runs.rows,
    running: currentRun(),
    watched_count: watched.length,
    estimate: estimateQueries(sources.rows, watched),
    schedule: sched,
    providers: Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) =>
      [k, { label: v.label, env: v.env, key: keyPresent(k) }])),
    kinds: Object.fromEntries(Object.entries(SOURCE_KINDS).map(([k, v]) => [k, v.label])),
    vendor_fields: VENDOR_FIELDS,
  });
}));

/**
 * Run a sweep now. Started and left running: a sweep of a whole book
 * takes minutes, and the tab polls /status rather than holding a
 * request open that a proxy would cut.
 */
router.post('/mortality-watch/run', wrap(async (req, res) => {
  if (currentRun()) return res.status(409).json({ error: 'A sweep is already running.' });
  const started = runSweep({ trigger: 'manual', userId: req.user.uid, onDone: mortalityAlert });
  const first = await Promise.race([started, new Promise((r) => { setTimeout(() => r(null), 400); })]);
  if (first?.busy) return res.status(409).json({ error: 'A sweep is already running.' });
  started.catch((e) => console.error('[mortality] sweep failed:', e.message));
  await audit(req.user.uid, 'mortality_watch', null, 'update', 'started a Mortality Watch sweep');
  res.status(202).json({ started: true, running: currentRun(), finished: first || null });
}));

router.get('/mortality-watch/status', wrap(async (req, res) => {
  const { rows } = await q('SELECT * FROM watch_runs ORDER BY started_at DESC LIMIT 1');
  res.json({ running: currentRun(), last: rows[0] || null });
}));

const oneMatch = async (id) => (await q(
  `SELECT m.*, w.insured_id, w.name AS person_name FROM watch_matches m
     JOIN watch_people w ON w.id = m.person_id WHERE m.id = $1`, [int(id)])).rows[0];

/**
 * "This notice is them." Marks the match, stops searching for the
 * person, and closes their other waiting notices as superseded. Does
 * NOT touch the insured's date of death: that is entered by hand, on
 * the insured, once a certificate or the carrier confirms it.
 */
router.post('/mortality-watch/matches/:id/confirm', wrap(async (req, res) => {
  const m = await oneMatch(req.params.id);
  if (!m) return res.status(404).json({ error: 'That notice is not on file' });
  if (m.kind === 'life')
    return res.status(400).json({ error: 'That is a sign of life, not a death notice — accept it as proof of life instead.' });
  if (m.status !== 'pending') return res.status(409).json({ error: 'That notice has already been decided.' });
  const note = str(req.body.note).trim().slice(0, 1000);
  await q(`UPDATE watch_matches SET status = 'confirmed', reviewed_at = now(), reviewed_by = $2,
                  reviewer_note = $3 WHERE id = $1`, [m.id, req.user.uid, note]);
  await q(`UPDATE watch_matches SET status = 'dismissed', reviewed_at = now(), reviewed_by = $2,
                  reviewer_note = 'Superseded — another notice was confirmed'
            WHERE person_id = $1 AND status = 'pending' AND kind = 'death'`, [m.person_id, req.user.uid]);
  await q(`UPDATE watch_people SET status = 'confirmed', updated_at = now() WHERE id = $1`,
    [m.person_id]);
  await audit(req.user.uid, 'insured', m.insured_id, 'update',
    `Mortality Watch: confirmed a death notice (score ${m.score}) — date of death still to be entered`);
  res.json({ ok: true, insured_id: m.insured_id });
}));

router.post('/mortality-watch/matches/:id/dismiss', wrap(async (req, res) => {
  const m = await oneMatch(req.params.id);
  if (!m) return res.status(404).json({ error: 'That notice is not on file' });
  if (m.status !== 'pending') return res.status(409).json({ error: 'That notice has already been decided.' });
  const note = str(req.body.note).trim().slice(0, 1000);
  await q(`UPDATE watch_matches SET status = 'dismissed', reviewed_at = now(), reviewed_by = $2,
                  reviewer_note = $3 WHERE id = $1`, [m.id, req.user.uid, note]);
  /* Back to plain watching once nothing is waiting on them. */
  await q(`UPDATE watch_people SET status = 'active', updated_at = now()
            WHERE id = $1 AND status = 'under_review'
              AND NOT EXISTS (SELECT 1 FROM watch_matches WHERE person_id = $1 AND status = 'pending'
                                AND kind = 'death')`,
  [m.person_id]);
  await audit(req.user.uid, 'insured', m.insured_id, 'update',
    `Mortality Watch: dismissed a notice (score ${m.score})${note ? ` — ${note.slice(0, 80)}` : ''}`);
  res.json({ ok: true });
}));

/** Undo a decision made by mistake: back to waiting, and the person back under review. */
router.post('/mortality-watch/matches/:id/reopen', wrap(async (req, res) => {
  const m = await oneMatch(req.params.id);
  if (!m) return res.status(404).json({ error: 'That notice is not on file' });
  if (m.status === 'pending') return res.status(409).json({ error: 'That notice is already waiting.' });
  await q(`UPDATE watch_matches SET status = 'pending', reviewed_at = NULL, reviewed_by = NULL,
                  reviewer_note = '' WHERE id = $1`, [m.id]);
  if (m.kind === 'life') {
    /* An accepted sign of life put a piece of evidence on file; reopening
       it takes that piece away again. */
    await q('DELETE FROM watch_life_evidence WHERE match_id = $1', [m.id]);
  } else {
    await q(`UPDATE watch_people SET status = 'under_review', updated_at = now() WHERE id = $1`,
      [m.person_id]);
  }
  await audit(req.user.uid, 'insured', m.insured_id, 'update',
    `Mortality Watch: reopened a ${m.status} notice`);
  res.json({ ok: true });
}));

const PERSON_FIELDS = {
  name: str, aka: str, dob: date, city: str, state: str, prior_residence: str, family: str,
  watching: bool,
};

/** The details the scorer leans on, as typed on the tab. */
router.put('/mortality-watch/people/:id', wrap(async (req, res) => {
  const body = { ...req.body };
  if ('state' in body) body.state = str(body.state).trim().toUpperCase().slice(0, 2);
  if ('name' in body && !str(body.name).trim())
    return res.status(400).json({ error: 'A full name is needed — first and last at least.' });
  const { sets, vals, next } = buildSet(PERSON_FIELDS, body);
  if (!sets.length) return res.status(400).json({ error: 'No fields supplied' });
  /* Typing a date of birth answers the question a joint insured was
     flagged with; anything else leaves the flag where it is. */
  const clears = 'dob' in body && body.dob ? ", needs_attention = ''" : '';
  const { rows } = await q(
    `UPDATE watch_people SET ${sets.join(',')}, updated_at = now()${clears}
      WHERE id = $${next} RETURNING *`, [...vals, int(req.params.id)]);
  if (!rows[0]) return res.status(404).json({ error: 'Not on the watch list' });
  await audit(req.user.uid, 'insured', rows[0].insured_id, 'update',
    `Mortality Watch: updated the watch record (${sets.map((x) => x.split(' ')[0]).join(', ')})`);
  res.json(rows[0]);
}));

/** A source, checked: the kind exists, and an address is an address. */
function cleanSource(body) {
  const kind = str(body.kind);
  if (!SOURCE_KINDS[kind]) return { error: `A source is one of: ${Object.keys(SOURCE_KINDS).join(', ')}.` };
  const name = str(body.name).trim().slice(0, 120);
  if (!name) return { error: 'Give the source a name.' };
  const o = body.options && typeof body.options === 'object' ? body.options : {};
  const options = {};
  if (kind === 'web_search' || kind === 'life_search') {
    options.provider = PROVIDERS[o.provider] ? o.provider : 'brave';
    const domains = (Array.isArray(o.domains) ? o.domains : String(o.domains || '').split(/[\s,]+/))
      .map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
    if (domains.length) options.domains = [...new Set(domains)].slice(0, 20);
    const n = (v, lo, hi, dflt) => {
      const x = Math.round(Number(v));
      return Number.isFinite(x) && x >= lo && x <= hi ? x : dflt;
    };
    options.max_queries = n(o.max_queries, 1, 8, domains.length || kind === 'life_search' ? 2 : 5);
    options.freshness_days = n(o.freshness_days, 1, 3650, kind === 'life_search' ? 60 : 120);
    options.fetch_pages = o.fetch_pages !== false;
    if (options.provider === 'google_cse') options.cx = str(o.cx).trim().slice(0, 100);
  } else {
    const u = url(o.url);
    if (!u) return { error: 'An address starting http:// or https:// is needed.' };
    options.url = u;
  }
  const states = (Array.isArray(body.states) ? body.states : String(body.states || '').split(/[\s,]+/))
    .map((x) => String(x).trim().toUpperCase()).filter((x) => /^[A-Z]{2}$/.test(x));
  return { kind, name, states: [...new Set(states)], options,
    enabled: body.enabled === undefined ? true : !!body.enabled };
}

router.post('/mortality-watch/sources', wrap(async (req, res) => {
  const s = cleanSource(req.body);
  if (s.error) return res.status(400).json({ error: s.error });
  const { rows } = await q(
    `INSERT INTO watch_sources (kind, name, enabled, states, options) VALUES ($1,$2,$3,$4,$5::jsonb)
     RETURNING *`, [s.kind, s.name, s.enabled, s.states, JSON.stringify(s.options)]);
  await audit(req.user.uid, 'mortality_watch', rows[0].id, 'create', `added the source "${s.name}"`);
  res.status(201).json(rows[0]);
}));

router.put('/mortality-watch/sources/:id', wrap(async (req, res) => {
  const { rows: cur } = await q('SELECT * FROM watch_sources WHERE id = $1', [int(req.params.id)]);
  if (!cur[0]) return res.status(404).json({ error: 'No such source' });
  /* A bare on/off from the switch on the list, without the rest. */
  if (Object.keys(req.body || {}).length === 1 && 'enabled' in req.body) {
    await q('UPDATE watch_sources SET enabled = $1 WHERE id = $2', [!!req.body.enabled, cur[0].id]);
    await audit(req.user.uid, 'mortality_watch', cur[0].id, 'update',
      `${req.body.enabled ? 'switched on' : 'switched off'} the source "${cur[0].name}"`);
    return res.json({ ok: true });
  }
  const s = cleanSource({ ...cur[0], ...req.body });
  if (s.error) return res.status(400).json({ error: s.error });
  const { rows } = await q(
    `UPDATE watch_sources SET kind = $1, name = $2, enabled = $3, states = $4, options = $5::jsonb
      WHERE id = $6 RETURNING *`,
    [s.kind, s.name, s.enabled, s.states, JSON.stringify(s.options), cur[0].id]);
  await audit(req.user.uid, 'mortality_watch', cur[0].id, 'update', `changed the source "${s.name}"`);
  res.json(rows[0]);
}));

router.delete('/mortality-watch/sources/:id', wrap(async (req, res) => {
  const { rows } = await q('DELETE FROM watch_sources WHERE id = $1 RETURNING name', [int(req.params.id)]);
  if (!rows[0]) return res.status(404).json({ error: 'No such source' });
  await audit(req.user.uid, 'mortality_watch', int(req.params.id), 'delete',
    `deleted the source "${rows[0].name}"`);
  res.json({ ok: true });
}));

/** A one-off lookup. Runs the sources, scores, saves nothing. */
router.post('/mortality-watch/check', wrap(async (req, res) => {
  const name = str(req.body.name).trim();
  if (name.split(/\s+/).length < 2)
    return res.status(400).json({ error: 'Type a first and last name at least.' });
  const out = await checkOnce({ name, aka: str(req.body.aka), dob: date(req.body.dob),
    city: str(req.body.city), state: str(req.body.state).toUpperCase().slice(0, 2),
    prior_residence: str(req.body.prior_residence), family: str(req.body.family) });
  await audit(req.user.uid, 'mortality_watch', null, 'read', 'ran a one-off Mortality Watch lookup');
  res.json(out);
}));

/* ------------------------------------------------------------------ *
 * Proof of life
 *
 * Dated evidence that a person was alive on a day, recorded by hand or
 * accepted from the sweep. The latest date is their "last confirmed
 * alive"; anybody without one inside the setting is flagged on the tab
 * and, once per lapse, in the daily email.
 * ------------------------------------------------------------------ */
const onePerson = async (id) => (await q('SELECT * FROM watch_people WHERE id = $1', [int(id)])).rows[0];

router.get('/mortality-watch/people/:id/evidence', wrap(async (req, res) => {
  const p = await onePerson(req.params.id);
  if (!p) return res.status(404).json({ error: 'Not on the watch list' });
  const { rows } = await q(
    `SELECT e.*, u.full_name AS recorded_by_name FROM watch_life_evidence e
       LEFT JOIN users u ON u.id = e.recorded_by
      WHERE e.person_id = $1 ORDER BY e.observed_on DESC, e.id DESC`, [p.id]);
  res.json(rows);
}));

/** A date in the past or today, in the office's sense of today. */
const pastDate = (v) => {
  const d = date(v);
  if (!d) return null;
  return d > new Date().toISOString().slice(0, 10) ? 'future' : d;
};

router.post('/mortality-watch/people/:id/evidence', wrap(async (req, res) => {
  const p = await onePerson(req.params.id);
  if (!p) return res.status(404).json({ error: 'Not on the watch list' });
  const kind = LIFE_KINDS[str(req.body.kind)] && str(req.body.kind) !== 'web_mention'
    ? str(req.body.kind) : null;
  if (!kind) return res.status(400).json({ error: 'Say what the evidence was.' });
  const on = pastDate(req.body.observed_on);
  if (!on) return res.status(400).json({ error: 'The date they were known to be alive is needed.' });
  if (on === 'future') return res.status(400).json({ error: 'That date is in the future.' });
  const src = req.body.source_url ? url(req.body.source_url) : null;
  if (req.body.source_url && !src)
    return res.status(400).json({ error: 'A link has to be a web address starting http:// or https://.' });
  const { rows } = await q(
    `INSERT INTO watch_life_evidence (person_id, kind, observed_on, note, source_url, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [p.id, kind, on, str(req.body.note).trim().slice(0, 1000), src, req.user.uid]);
  await audit(req.user.uid, 'insured', p.insured_id, 'update',
    `Mortality Watch: recorded proof of life (${LIFE_KINDS[kind]}, ${on})`);
  res.status(201).json(rows[0]);
}));

router.delete('/mortality-watch/evidence/:id', wrap(async (req, res) => {
  const { rows } = await q(
    `DELETE FROM watch_life_evidence e USING watch_people w
      WHERE e.id = $1 AND w.id = e.person_id RETURNING e.kind, e.observed_on, e.match_id, w.insured_id`,
    [int(req.params.id)]);
  if (!rows[0]) return res.status(404).json({ error: 'Not on file' });
  /* Evidence that came from an accepted web mention takes the mention
     back to the queue with it, so the two never disagree. */
  if (rows[0].match_id)
    await q(`UPDATE watch_matches SET status = 'pending', reviewed_at = NULL, reviewed_by = NULL
              WHERE id = $1`, [rows[0].match_id]);
  await audit(req.user.uid, 'insured', rows[0].insured_id, 'update',
    'Mortality Watch: removed a piece of proof of life');
  res.json({ ok: true });
}));

/** A public mention the sweep filed: "yes, that is them, alive on this date". */
router.post('/mortality-watch/matches/:id/accept-life', wrap(async (req, res) => {
  const m = await oneMatch(req.params.id);
  if (!m) return res.status(404).json({ error: 'That mention is not on file' });
  if (m.kind !== 'life') return res.status(400).json({ error: 'That is a death notice, not a sign of life.' });
  if (m.status !== 'pending') return res.status(409).json({ error: 'That mention has already been decided.' });
  const on = pastDate(req.body.observed_on);
  if (!on) return res.status(400).json({ error: 'The date the mention shows them alive is needed.' });
  if (on === 'future') return res.status(400).json({ error: 'That date is in the future.' });
  const note = str(req.body.note).trim().slice(0, 1000);
  await q(`UPDATE watch_matches SET status = 'confirmed', reviewed_at = now(), reviewed_by = $2,
                  reviewer_note = $3 WHERE id = $1`, [m.id, req.user.uid, note]);
  await q(
    `INSERT INTO watch_life_evidence (person_id, kind, observed_on, note, source_url, match_id, recorded_by)
     VALUES ($1,'web_mention',$2,$3,$4,$5,$6)`,
    [m.person_id, on, note || m.obit_name || '', /^https?:\/\//i.test(m.source_url) ? m.source_url : null,
      m.id, req.user.uid]);
  await audit(req.user.uid, 'insured', m.insured_id, 'update',
    `Mortality Watch: accepted a public mention as proof of life (${on})`);
  res.json({ ok: true });
}));

router.put('/mortality-watch/settings', wrap(async (req, res) => {
  const n = Math.round(Number(req.body.life_overdue_days));
  if (!Number.isFinite(n) || n < 7 || n > 1095)
    return res.status(400).json({ error: 'Between 7 and 1,095 days.' });
  await q(`INSERT INTO watch_meta (k, v) VALUES ('life_overdue_days', $1)
           ON CONFLICT (k) DO UPDATE SET v = $1`, [String(n)]);
  await audit(req.user.uid, 'mortality_watch', null, 'update',
    `set the proof-of-life warning to ${n} days`);
  res.json({ ok: true, life_overdue_days: n });
}));

/**
 * A vendor's death file. Sent as text by the browser (it reads the CSV
 * itself), scored against everybody watched the moment it arrives, and
 * not kept: the matches it produced are what is worth keeping.
 */
router.post('/mortality-watch/vendor-file', wrap(async (req, res) => {
  const csv = str(req.body.csv);
  if (!csv.trim()) return res.status(400).json({ error: 'The file is empty.' });
  let rows;
  try {
    rows = parseCsv(csv.replace(/^﻿/, ''), { columns: true, skip_empty_lines: true,
      relax_column_count: true, trim: true });
  } catch (e) {
    return res.status(400).json({ error: `That file could not be read as CSV: ${e.message}` });
  }
  if (!rows.length) return res.status(400).json({ error: 'The file has a header and no records.' });
  const cols = req.body.columns && typeof req.body.columns === 'object' ? req.body.columns : {};
  const columns = Object.fromEntries(VENDOR_FIELDS.filter((f) => str(cols[f]).trim())
    .map((f) => [f, str(cols[f]).trim()]));
  const headers = Object.keys(rows[0]).map((h) => h.trim().toLowerCase());
  const need = ['last_name', 'first_name'].map((f) => (columns[f] || f).toLowerCase());
  const missing = need.filter((h) => !headers.includes(h));
  if (missing.length)
    return res.status(400).json({
      error: `The file has no ${missing.join(' or ')} column. Its columns are: ${
        Object.keys(rows[0]).join(', ')}. Say which is which under "Column names".` });
  const label = str(req.body.filename).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'upload';
  const result = await runVendorFile({ name: str(req.body.source_name).trim() || 'Vendor death file',
    rows, columns, fileLabel: label, userId: req.user.uid, onDone: mortalityAlert });
  await audit(req.user.uid, 'mortality_watch', result.id, 'create',
    `scored a vendor death file (${rows.length} records, ${result.filed.length} filed for review)`);
  res.json({ records: rows.length, checked: result.checked, filed: result.filed.length });
}));

export default router;
export { wrap, num, int, str, url };
