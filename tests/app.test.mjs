import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appAuth } from '../src/lib/appAuth.ts';
import { normalizeCompanies } from '../src/lib/market.ts';
import { signAccessToken, ACCESS_COOKIE } from '../src/lib/accessGate.ts';

const state = (status) => ({ config: {}, leads: [], traces: [], accessRequests: status ? { 'a@x.com': { email: 'a@x.com', status } } : {} });
const req = (headers = {}) => new Request('http://h/api/app', { headers });

test('appAuth: local dev with no secret is open, public with no secret is closed', () => {
  assert.equal(appAuth(req(), state(), { isPublic: false, secret: '', open: false }).ok, true);
  assert.equal(appAuth(req(), state(), { isPublic: true, secret: '', open: false }).ok, false);
});

test('appAuth: with a secret, only an approved session cookie passes', () => {
  const secret = 's3cret-value-long-enough';
  const cookie = `${ACCESS_COOKIE}=${signAccessToken('a@x.com', secret)}`;
  assert.equal(appAuth(req(), state('approved'), { isPublic: false, secret, open: false }).ok, false, 'no cookie, even locally');
  assert.equal(appAuth(req({ cookie }), state('approved'), { secret, open: false }).ok, true);
  assert.equal(appAuth(req({ cookie }), state('pending'), { secret, open: false }).ok, false);
  assert.equal(appAuth(req({ cookie }), state('revoked'), { secret, open: false }).ok, false);
  assert.equal(appAuth(req({ cookie: `${ACCESS_COOKIE}=forged.token` }), state('approved'), { secret, open: false }).ok, false);
});

test('appAuth: ADMIN_SECRET bearer passes', () => {
  const prev = process.env.ADMIN_SECRET;
  process.env.ADMIN_SECRET = 'admin-secret-xyz';
  try {
    assert.equal(appAuth(req({ authorization: 'Bearer admin-secret-xyz' }), state(), { isPublic: true, secret: 'other' }).ok, true);
    assert.equal(appAuth(req({ authorization: 'Bearer wrong' }), state(), { isPublic: true, secret: 'other', open: false }).ok, false);
  } finally {
    if (prev === undefined) delete process.env.ADMIN_SECRET; else process.env.ADMIN_SECRET = prev;
  }
});

test('appAuth: open mode (default unless APP_AUTH=on) lets everyone in', () => {
  const prev = process.env.APP_AUTH;
  try {
    delete process.env.APP_AUTH;
    const a = appAuth(req(), state(), { isPublic: true, secret: 's3cret-value-long-enough' });
    assert.equal(a.ok, true);
    assert.equal(a.mode, 'open');
    process.env.APP_AUTH = 'on';
    assert.equal(appAuth(req(), state(), { isPublic: true, secret: 's3cret-value-long-enough' }).ok, false);
  } finally {
    if (prev === undefined) delete process.env.APP_AUTH; else process.env.APP_AUTH = prev;
  }
});

test('normalizeCompanies maps fields and counts buyer mentions by whole-word name', () => {
  const raw = { companies: [
    { id: 1, name: 'Daytona', website: 'https://daytona.io', stars: 10, people: [{ name: 'Ivan', role: 'CEO' }], open_roles: ['SWE'] },
    { id: 2, name: 'E2B', stars: 5 },
    { id: 3, name: 'Morph (morph cloud)' },
  ] };
  const st = { leads: [
    { title: 'daytona alternative?', snippet: '' },
    { title: 'x', snippet: 'we use e2b and Daytona' },
    { title: 'morphing shapes', snippet: '' },
  ] };
  const c = normalizeCompanies(raw, st);
  assert.equal(c[0].leadMentions, 2);
  assert.equal(c[0].people[0].role, 'CEO');
  assert.deepEqual(c[0].openRoles, ['SWE']);
  assert.equal(c[1].leadMentions, 0, 'names under 4 chars are not matched');
  assert.equal(c[2].leadMentions, 0, '"morphing" is not "Morph"');
  assert.equal(c[1].lastPushDays, null);
});

test('companyTokens drops generic words and hosting domains', async () => {
  const { companyTokens } = await import('../src/lib/market.ts');
  assert.deepEqual(companyTokens('Daytona', 'https://www.daytona.io'), ['daytona']);
  assert.deepEqual(companyTokens('E2B', 'https://e2b.dev'), ['e2b']);
  assert.deepEqual(companyTokens('kernel', 'https://kernel.sh'), []);
  assert.deepEqual(companyTokens('case computer', 'https://case.dev'), []);
  assert.deepEqual(companyTokens('silo', 'https://acme.pages.dev'), ['silo']);
  assert.ok(!companyTokens('sandboxes (cased)', 'https://github.com/cased/sandboxes').includes('sandboxes'));
});
