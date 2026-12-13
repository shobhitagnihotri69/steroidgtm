// Waterfall tests: globalThis.fetch is stubbed, so there is no network and no spend.
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

const realFetch = globalThis.fetch;
const realKey = process.env.MONID_API_KEY;
process.env.MONID_API_KEY = 'test-key';
const { enrichCompany, findEmail, mapInput } = await import('../src/lib/waterfall.ts');

const props = (...keys) => Object.fromEntries(keys.map((k) => [k, { type: 'string' }]));
const SPECS = {
  datalegion: { input: { body: { type: 'object', properties: props('domain', 'name', 'legion_id', 'social_url') } }, price: { amount: { value: 0.01 } } },
  apollo: { input: { queryParams: { type: 'object', properties: props('domain', 'linkedin_url', 'name', 'website') } }, price: { amount: { value: 0.026 } } },
  akta: { input: { queryParams: { type: 'object', required: ['company', 'sections'], properties: { company: { type: 'string' }, sections: { type: 'array' } } } }, price: { amount: { value: 0.025 } } },
  anyapi: {
    input: { body: { anyOf: [{ required: ['linkedinUrl'] }, { required: ['companyDomain', 'firstName', 'lastName'] }], type: 'object', properties: props('firstName', 'lastName', 'route', 'linkedinUrl', 'companyDomain') } },
    price: { amount: { value: 0.0072 } },
  },
  'outbound.dev': {
    input: { body: { anyOf: [{ type: 'object', properties: props('linkedinUrl'), required: ['linkedinUrl'] }, { type: 'object', properties: props('fullName', 'companyName', 'companyDomain'), required: ['fullName', 'companyName'] }] } },
    price: { amount: { value: 0.02 } },
  },
  reversecontact: { input: { body: { type: 'object', properties: props('email'), required: ['email'] } }, price: { amount: { value: 0.005 } } },
};

/** responders: provider -> (input) => { output, usd } | { http: 404 } */
function stub(responders) {
  const runs = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    if (String(url).endsWith('/v1/inspect')) return json({ provider: body.provider, ...SPECS[body.provider] });
    if (String(url).endsWith('/v1/run')) {
      runs.push({ provider: body.provider, input: body.input });
      const r = responders[body.provider](body.input);
      if (r.http) return json({ runId: 'r', status: 'COMPLETED', providerResponse: { httpStatus: r.http, error: 'no match' } });
      return json({
        runId: 'r',
        status: 'COMPLETED',
        output: r.output,
        price: { amount: { value: r.usd } },
        billing: { reportedCost: { value: Math.round(r.usd * 1e6), unit: 'MICRO_DOLLAR', currency: 'USD' } },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  return runs;
}

beforeEach(() => {
  process.env.MONID_API_KEY = 'test-key';
});
after(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.MONID_API_KEY;
  else process.env.MONID_API_KEY = realKey;
});

const apolloHit = {
  organization: { name: 'Acme', industry: 'software', estimated_num_employees: 42, city: 'Austin', state: 'Texas', country: 'United States', founded_year: 2019, linkedin_url: 'https://linkedin.com/company/acme', total_funding_printed: '$10M' },
};

test('company: miss on cheapest provider falls back, stops at first hit, bills only the hit', async () => {
  const runs = stub({
    datalegion: () => ({ http: 404 }),
    apollo: () => ({ output: apolloHit, usd: 0.026 }),
    akta: () => assert.fail('akta must not be called after a hit'),
  });
  const r = await enrichCompany('https://www.Acme.com/about');
  assert.deepEqual(runs.map((x) => x.provider), ['datalegion', 'apollo']);
  assert.deepEqual(runs[0].input, { body: { domain: 'acme.com' } });
  assert.deepEqual(runs[1].input, { queryParams: { domain: 'acme.com' } });
  assert.ok(Math.abs(r.costUsd - 0.026) < 1e-9);
  assert.match(r.reply, /Acme/);
  assert.match(r.reply, /Employees: 42/);
  assert.match(r.reply, /Austin, Texas, United States/);
  assert.match(r.reply, /Source: apollo · cost \$0\.026 · tried: datalegion\(miss\) → apollo\(hit\)/);
  assert.equal(r.data.source, 'apollo');
  assert.equal(r.traces.filter((t) => t.step === 'run').length, 2);
});

test('company: datalegion nested shape (name.cleaned, primary location) is parsed', async () => {
  stub({
    datalegion: () => ({
      usd: 0.01,
      output: { matches: [{ company: { name: { cleaned: 'stripe' }, industry: 'fintech', size: '5001-10000', founded: 2010, linkedin_url: 'https://www.linkedin.com/company/stripe', locations: [{ city: 'paris', country: 'france', primary: false }, { city: 'south san francisco', state: 'california', country: 'united states', primary: true }] } }] },
    }),
  });
  const r = await enrichCompany('stripe.com');
  assert.match(r.reply, /^Stripe \(stripe\.com\)/);
  assert.match(r.reply, /Location: South San Francisco, California, United States/);
  assert.match(r.reply, /tried: datalegion\(hit\)/);
  assert.equal(r.costUsd, 0.01);
});

test('company: empty result counts as a free miss, all providers missing returns null data', async () => {
  stub({
    datalegion: () => ({ output: { matches: [] }, usd: 0 }),
    apollo: () => ({ output: { organization: null }, usd: 0 }),
    akta: () => ({ http: 404 }),
  });
  const r = await enrichCompany('nowhere.example');
  assert.equal(r.data, null);
  assert.equal(r.costUsd, 0);
  assert.match(r.reply, /datalegion\(miss\) → apollo\(miss\) → akta\(miss\)/);
});

test('company: budget cutoff never calls a provider whose list price exceeds what is left', async () => {
  const runs = stub({
    datalegion: () => ({ output: { matches: [] }, usd: 0.01 }), // a billed miss
    apollo: () => assert.fail('apollo $0.026 > remaining $0.01'),
    akta: () => assert.fail('akta $0.025 > remaining $0.01'),
  });
  const r = await enrichCompany('acme.com', { maxUsd: 0.02 });
  assert.deepEqual(runs.map((x) => x.provider), ['datalegion']);
  assert.ok(Math.abs(r.costUsd - 0.01) < 1e-9);
  assert.match(r.reply, /apollo\(skipped: budget\)/);
  assert.match(r.reply, /akta\(skipped: budget\)/);
  assert.ok(r.traces.some((t) => /exceeds remaining budget/.test(t.summary)));
});

test('company: akta gets company URL + sections from its schema', async () => {
  const runs = stub({
    datalegion: () => ({ http: 404 }),
    apollo: () => ({ http: 404 }),
    akta: () => ({ output: { location: { headquarters: { city: 'Berlin', country: 'Germany' } } }, usd: 0.025 }),
  });
  const r = await enrichCompany('acme.com');
  assert.deepEqual(runs[2].input, { queryParams: { company: 'https://acme.com', sections: ['location'] } });
  assert.match(r.reply, /Source: akta · cost \$0\.025/);
});

test('email: anyapi miss -> outbound.dev hit -> reversecontact verdict, costs add up', async () => {
  const runs = stub({
    anyapi: () => ({ output: { email: null }, usd: 0 }),
    'outbound.dev': () => ({ output: { found: { email: 'Pat@Stripe.com' }, emails: ['pat@stripe.com'] }, usd: 0.02 }),
    reversecontact: () => ({ output: { success: true, data: { status: 'succeeded', result: { email: 'pat@stripe.com', status: 'valid' } } }, usd: 0.005 }),
  });
  const r = await findEmail('Patrick Collison', 'stripe.com');
  assert.deepEqual(runs.map((x) => x.provider), ['anyapi', 'outbound.dev', 'reversecontact']);
  assert.deepEqual(runs[0].input, { body: { firstName: 'Patrick', lastName: 'Collison', companyDomain: 'stripe.com', route: 'quickenrich' } });
  assert.deepEqual(runs[1].input, { body: { fullName: 'Patrick Collison', companyName: 'Stripe', companyDomain: 'stripe.com' } });
  assert.deepEqual(runs[2].input, { body: { email: 'pat@stripe.com' } });
  assert.ok(Math.abs(r.costUsd - 0.025) < 1e-9);
  assert.match(r.reply, /Email: pat@stripe\.com/);
  assert.match(r.reply, /Verdict: valid/);
  assert.match(r.reply, /Source: outbound\.dev · total cost \$0\.025 · tried: anyapi\(miss\) → outbound\.dev\(hit\)/);
});

test('email: first provider hit skips outbound.dev; budget too small for verify -> unverified', async () => {
  const runs = stub({
    anyapi: () => ({ output: { email: 'a@b.com' }, usd: 0.0072 }),
    'outbound.dev': () => assert.fail('must not be called'),
    reversecontact: () => assert.fail('verify $0.005 > remaining'),
  });
  const r = await findEmail('Ann Lee', 'b.com', { maxUsd: 0.01 });
  assert.deepEqual(runs.map((x) => x.provider), ['anyapi']);
  assert.match(r.reply, /Verdict: unverified \(budget\)/);
  assert.ok(Math.abs(r.costUsd - 0.0072) < 1e-9);
});

test('email: outbound.dev skipped when its $0.02 exceeds the remaining budget', async () => {
  const runs = stub({ anyapi: () => ({ output: {}, usd: 0 }), 'outbound.dev': () => assert.fail('over budget') });
  const r = await findEmail('Ann Lee', 'b.com', { maxUsd: 0.015 });
  assert.deepEqual(runs.map((x) => x.provider), ['anyapi']);
  assert.equal(r.data, null);
  assert.match(r.reply, /outbound\.dev\(skipped: budget\)/);
});

test('no MONID_API_KEY: DEMO reply, no network, no fabricated data, $0', async () => {
  delete process.env.MONID_API_KEY;
  globalThis.fetch = async () => assert.fail('network must not be touched');
  const c = await enrichCompany('stripe.com');
  const e = await findEmail('Patrick Collison', 'stripe.com');
  for (const r of [c, e]) {
    assert.match(r.reply, /^DEMO/);
    assert.equal(r.costUsd, 0);
    assert.equal(r.data, null);
    assert.deepEqual(r.traces, []);
  }
  assert.match(c.reply, /datalegion/);
  assert.match(e.reply, /reversecontact/);
});

test('mapInput picks the schema branch whose required keys it can fill', () => {
  const schema = SPECS['outbound.dev'].input.body;
  const out = mapInput(schema, { fullName: 'A B', firstName: 'A', lastName: 'B', domain: 'x.com', companyName: 'X' });
  assert.deepEqual(out, { fullName: 'A B', companyName: 'X', companyDomain: 'x.com' });
  assert.equal(mapInput({ properties: props('linkedinUrl'), required: ['linkedinUrl'] }, { domain: 'x.com' }), null);
});
