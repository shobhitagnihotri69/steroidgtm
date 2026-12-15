// Playbook tests: pre-enrichment qualification, $0 role-inbox extraction, cold-email structures,
// spintax rotation and the linter. Pure functions, no network, no state.
import test from 'node:test';
import assert from 'node:assert/strict';

const REPO = process.cwd();
const Q = await import(`${REPO}/src/lib/qualify.ts`);
const M = await import(`${REPO}/src/lib/messaging.ts`);
const R = await import(`${REPO}/src/lib/revops.ts`);

// ======================= qualify.ts =======================
const ICP = {
  qualifiers: [
    { id: 'size', description: '10-500 employees', weight: 2, criterion: { field: 'employees', op: 'gte', value: 10 } },
    { id: 'small', description: 'not enterprise', weight: 1, criterion: { field: 'employees', op: 'lte', value: 500 } },
    { id: 'ai', description: 'builds AI agents', weight: 3, criterion: { field: 'description', op: 'includesAny', values: ['ai agent', 'coding agent', 'llm'] } },
    { id: 'hiring', description: 'hiring infra engineers', weight: 1, criterion: { field: 'hiringRoles', op: 'includesAny', values: ['infrastructure', 'platform'] } },
  ],
  disqualifiers: [
    { id: 'agency', description: 'is an agency', criterion: { field: 'industry', op: 'includesAny', values: ['agency', 'consulting'] } },
    { id: 'competitor', description: 'is a competitor', criterion: { field: 'domain', op: 'includesAny', values: ['e2b.dev', 'modal.com'] } },
  ],
};

const GOOD = {
  name: 'Acme AI',
  domain: 'acme.ai',
  employees: 40,
  description: 'We build coding agents for enterprises', // plural of the "coding agent" qualifier must match
  hiringRoles: ['Platform Engineer'],
  industry: 'Developer tools',
};

test('qualify: all qualifiers met -> 100, PASS, reason cites the real values', () => {
  const r = Q.qualifyAccount(GOOD, ICP);
  assert.equal(r.score, 100);
  assert.equal(r.pass, true);
  assert.match(r.reason, /^Acme AI: PASS 100\/100 \(threshold 80\)/);
  assert.match(r.reason, /employees = 40 \(needs >= 10\)/);
  assert.match(r.reason, /description mentions "coding agent"/);
  assert.match(r.reason, /No disqualifier hit/);
});

test('qualify: the 80 gate is inclusive; one missed qualifier below it fails', () => {
  // weights 2+1+3+1 = 7. Missing "hiring" (1) -> 6/7 = 86 PASS. Missing "ai" (3) -> 4/7 = 57 FAIL.
  const noHiring = Q.qualifyAccount({ ...GOOD, hiringRoles: ['Sales'] }, ICP);
  assert.equal(noHiring.score, 86);
  assert.equal(noHiring.pass, true);
  assert.match(noHiring.reason, /Not met: hiring infra engineers \(hiringRoles mentions none of "infrastructure", "platform"\)/);

  const noAi = Q.qualifyAccount({ ...GOOD, description: 'Accounting software' }, ICP);
  assert.equal(noAi.score, 57);
  assert.equal(noAi.pass, false);
  assert.match(noAi.reason, /FAIL 57\/100/);
  assert.match(noAi.reason, /Do not spend enrichment credits yet/);

  const exactly80 = Q.qualifyAccount({ employees: 1 }, {
    qualifiers: [
      { id: 'a', description: 'a', weight: 4, criterion: { field: 'employees', op: 'exists' } },
      { id: 'b', description: 'b', weight: 1, criterion: { field: 'employees', op: 'gte', value: 10 } },
    ],
  });
  assert.equal(exactly80.score, 80);
  assert.equal(exactly80.pass, true);
});

test('qualify: unknown data never counts as met, and the reason says so', () => {
  const r = Q.qualifyAccount({ name: 'Mystery', description: 'An LLM platform' }, ICP);
  // only "ai" (3/7) is known and met
  assert.equal(r.score, 43);
  assert.equal(r.pass, false);
  assert.match(r.reason, /Unknown, counted as not met: 10-500 employees \(no employees data\)/);
  assert.match(r.reason, /no hiringRoles data/);
  assert.match(r.reason, /Could not check disqualifier\(s\): is an agency \(no industry data\)/);
});

test('qualify: any disqualifier forces 0 and FAIL, even with every qualifier met', () => {
  const agency = Q.qualifyAccount({ ...GOOD, industry: 'AI consulting agency' }, ICP);
  assert.equal(agency.score, 0);
  assert.equal(agency.pass, false);
  assert.equal(agency.disqualifiedBy, 'agency');
  assert.match(agency.reason, /DISQUALIFIED by "is an agency" \(industry mentions "agency", "consulting"\)/);

  const comp = Q.qualifyAccount({ ...GOOD, domain: 'e2b.dev' }, ICP);
  assert.equal(comp.disqualifiedBy, 'competitor');
});

test('qualify: word-boundary matching and no qualifiers configured', () => {
  // "llm" must not match inside "fullmoon"; "platform" must match "Platform".
  assert.equal(Q.evaluate({ field: 'description', op: 'includesAny', values: ['llm'] }, { description: 'fullmoon labs' }).verdict, 'not_met');
  assert.equal(Q.evaluate({ field: 'hiringRoles', op: 'includesAny', values: ['platform'] }, { hiringRoles: ['Senior Platform Eng'] }).verdict, 'met');
  // simple plurals match; other suffixes and in-word matches don't
  const ca = { field: 'description', op: 'includesAny', values: ['coding agent'] };
  assert.equal(Q.evaluate(ca, { description: 'coding agents' }).verdict, 'met');
  assert.equal(Q.evaluate(ca, { description: 'coding agentic' }).verdict, 'not_met');
  assert.equal(Q.evaluate({ field: 'industry', op: 'includesAny', values: ['box'] }, { industry: 'boxes' }).verdict, 'met');
  assert.equal(Q.evaluate({ field: 'industry', op: 'includesAny', values: ['agency'] }, { industry: 'agencies' }).verdict, 'not_met');
  const none = Q.qualifyAccount(GOOD, { qualifiers: [] });
  assert.equal(none.pass, false);
  assert.match(none.reason, /no ICP qualifiers configured/);
});

test('extractPublicEmails: role inboxes on the domain only, de-obfuscated, ordered, de-duplicated', () => {
  const html = `
    <a href="mailto:Sales@Acme.ai?subject=hi">Sales</a>
    <p>Write to hello@acme.ai or HELLO@acme.ai</p>
    <p>support: info&#64;acme&#46;ai</p>
    <p>team [at] eu.acme.ai</p>
    <p>contact (at) acme (dot) ai</p>
    <p>jane@acme.ai presales@acme.ai info@gmail.com info@acme.ai.evil.com</p>
    <img src="/logo-info@2x.png">`;
  assert.deepEqual(Q.extractPublicEmails(html, 'https://www.acme.ai/about'), [
    'info@acme.ai',
    'hello@acme.ai',
    'contact@acme.ai',
    'sales@acme.ai',
    'team@eu.acme.ai',
  ]);
  assert.deepEqual(Q.extractPublicEmails('<p>no emails here</p>', 'acme.ai'), []);
  assert.deepEqual(Q.extractPublicEmails('info@acme.ai', ''), []);
});

// ======================= messaging.ts =======================
const VARS = {
  first_name: 'Ann',
  company: 'Acme',
  pain_point: 'slow sandbox cold starts',
  offer: 'We cut sandbox cold starts to under a second',
  outcome: 'ship agent features faster',
  lead_magnet: 'a cold-start benchmark',
  guarantee: "you don't pay",
  touchpoint: 'your Show HN post about coding agents',
  insight: 'Agent teams are moving code execution off shared runners',
  sender: 'Shobhit',
};

test('all 6 structures build, pass the linter, and carry a rotating opt-out', () => {
  assert.deepEqual([...M.STRUCTURE_IDS].sort(), ['direct-guarantee', 'lead-magnet', 'market-insight', 'one-line-offer', 'pain-solution', 'touchpoint-problem']);
  for (const id of M.STRUCTURE_IDS) {
    for (const seed of [0, 1, 2, 7]) {
      const r = M.buildMessage(id, VARS, seed);
      assert.equal(r.ok, true, id);
      assert.deepEqual(r.lint.errors, [], `${id} seed ${seed}: ${r.lint.errors.join('; ')}\n${r.subject}\n${r.body}`);
      assert.ok(r.lint.wordCount < 65, `${id}: ${r.lint.wordCount} words`);
      assert.match(r.body, /^(Hi|Hey) Ann,/);
      assert.ok(r.body.includes('Shobhit'));
      assert.ok(['banana', 'carrot', 'peanut'].includes(r.optOutKeyword));
      assert.ok(r.body.includes(`Reply "${r.optOutKeyword}" and I'll stop.`), r.body);
      assert.doesNotMatch(r.body, /[{}\u0000]/);
    }
  }
});

test('each structure uses its own inputs', () => {
  assert.ok(M.buildMessage('lead-magnet', VARS).body.includes('a cold-start benchmark'));
  assert.ok(M.buildMessage('one-line-offer', VARS).body.includes('We cut sandbox cold starts to under a second.'));
  assert.ok(M.buildMessage('direct-guarantee', VARS).body.includes("you don't pay."));
  assert.ok(M.buildMessage('pain-solution', VARS).body.includes('slow sandbox cold starts'));
  assert.ok(M.buildMessage('touchpoint-problem', VARS).body.includes('your Show HN post about coding agents'));
  assert.ok(M.buildMessage('market-insight', VARS).body.includes('Agent teams are moving code execution off shared runners.'));
});

test('missing required inputs refuse to build (nothing invented)', () => {
  const r = M.buildMessage('direct-guarantee', { first_name: 'Ann', company: 'Acme', sender: 'S', guarantee: '  ' });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ['outcome', 'guarantee']);
  assert.throws(() => M.buildMessage('nope', VARS), /unknown structure/);
});

test('user text with braces or pipes is never treated as spintax', () => {
  const r = M.buildMessage('one-line-offer', { ...VARS, offer: 'Try {fast|slow} mode' }, 0);
  assert.ok(r.body.includes('Try {fast|slow} mode.'));
  assert.equal(r.lint.ok, false, 'linter flags the leftover braces');
  assert.ok(r.lint.errors.some((e) => /braces/.test(e)));
});

test('expandSpintax: deterministic, nested, rotating across consecutive seeds, leaves non-spintax braces', () => {
  const t = '{Hi|Hey|Hello} {there|{friend|pal}}';
  assert.equal(M.expandSpintax(t, 5), M.expandSpintax(t, 5));
  assert.equal(M.expandSpintax(t, 'lead-42'), M.expandSpintax(t, 'lead-42'));
  for (let s = 0; s < 6; s++) assert.match(M.expandSpintax(t, s), /^(Hi|Hey|Hello) (there|friend|pal)$/);

  const kws = [0, 1, 2].map((s) => M.expandSpintax(M.OPT_OUT_SPIN, s));
  assert.deepEqual([...kws].sort(), ['banana', 'carrot', 'peanut'], 'three consecutive seeds cover every keyword');
  assert.equal(M.expandSpintax(M.OPT_OUT_SPIN, 3), kws[0], 'rotation wraps around');

  assert.equal(M.expandSpintax('keep {this} and {{that}}', 1), 'keep {this} and {{that}}');
  assert.equal(M.expandSpintax('no groups', 9), 'no groups');
});

test('lintMessage: subject rules', () => {
  const body = 'Hi Ann,\n\nWe cut cold starts.\n\nWorth a look?\n\nS\n\nWrong person? Reply "banana" and I\'ll stop.';
  assert.equal(M.lintMessage('quick idea', body).ok, true);
  const err = (subject) => M.lintMessage(subject, body).errors.join(' | ');
  assert.match(err(''), /1-3 words/);
  assert.match(err('one two three four'), /1-3 words/);
  assert.match(err('Quick idea'), /lowercase/);
  assert.match(err('2x faster'), /numbers/);
  assert.match(err('quick 🚀'), /emojis/);
  assert.match(err('quick, idea'), /plain words/);
  assert.match(err('quick—idea'), /em-dash/);
  assert.equal(M.lintMessage("founder's note", body).ok, true, 'apostrophes are fine');
});

test('lintMessage: body length, em-dash, hard vs soft CTA, opt-out', () => {
  const ok = 'Hi Ann,\n\nWe cut cold starts.\n\nWorth a look?\n\nS\n\nWrong person? Reply "banana" and I\'ll stop.';
  const long = `Hi Ann, ${'word '.repeat(70)}Worth a look?`;
  assert.match(M.lintMessage('hi', long).errors.join(), /under 65 words \(has \d+\)/);

  assert.match(M.lintMessage('hi', ok.replace('We cut', 'We cut — fast —')).errors.join(), /body contains an em-dash/);
  assert.match(M.lintMessage('hi', ok.replace('Worth a look?', 'Can we book a quick call this week.')).errors.join(), /hard CTA/);
  assert.match(M.lintMessage('hi', ok.replace('Worth a look?', 'Got 15 minutes Thursday?')).errors.join(), /hard CTA/);

  const noCta = M.lintMessage('hi', 'Hi Ann,\n\nWe cut cold starts.\n\nS\n\nWrong person? Reply "banana" and I\'ll stop.');
  assert.match(noCta.errors.join(), /no soft CTA/, 'the opt-out question must not count as the CTA');

  const noOptOut = M.lintMessage('hi', 'Hi Ann,\n\nWe cut cold starts.\n\nWorth a look?');
  assert.equal(noOptOut.ok, true);
  assert.match(noOptOut.warnings.join(), /no opt-out/);
});

// ======================= revops.ts =======================
const close = (a, b) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('computeGtmMetrics: full funnel, delivered-based rates, cost and ROI, no flags when healthy', () => {
  const m = R.computeGtmMetrics({
    leadsSourced: 500, leadsQualified: 200, sent: 1000, bounced: 10, replied: 50, positiveReplies: 20,
    meetingsBooked: 10, meetingsHeld: 8, dealsWon: 2, revenueUsd: 20000, spendUsd: 500, unsubscribes: 3,
  });
  assert.equal(m.delivered, 990);
  close(m.qualificationRate, 0.4);
  close(m.bounceRate, 0.01);
  close(m.replyRate, 50 / 990);
  close(m.positiveShareOfReplies, 0.4);
  close(m.meetingRate, 10 / 990);
  close(m.showRate, 0.8);
  close(m.winRate, 0.25);
  close(m.costPerReply, 10);
  close(m.costPerMeeting, 50);
  close(m.roi, 39);
  close(m.revenuePerSend, 20);
  assert.deepEqual(m.flags, []);
});

test('computeGtmMetrics: zero denominators and missing data are null, never invented', () => {
  const m = R.computeGtmMetrics({ sent: 0, replied: 0, meetingsBooked: 0 });
  for (const k of ['replyRate', 'meetingRate', 'bounceRate', 'showRate', 'winRate', 'costPerMeeting', 'roi', 'qualificationRate', 'positiveShareOfReplies']) {
    assert.equal(m[k], null, k);
  }
  assert.deepEqual(m.flags, []);
  assert.throws(() => R.computeGtmMetrics({ sent: 10, replied: -1, meetingsBooked: 0 }), /non-negative/);
  assert.throws(() => R.computeGtmMetrics({ sent: 10, bounced: 11, replied: 0, meetingsBooked: 0 }), /bounced cannot exceed sent/);
});

test('computeGtmMetrics: flags cite the number that broke the threshold; thresholds are overridable', () => {
  const m = R.computeGtmMetrics({ sent: 100, bounced: 5, replied: 0, positiveReplies: 0, meetingsBooked: 0 });
  assert.equal(m.flags.length, 2);
  assert.match(m.flags[0], /bounce rate 5\.0% > 2\.0%/);
  assert.match(m.flags[1], /reply rate 0\.0% < 1\.0%/);
  const lenient = R.computeGtmMetrics({ sent: 100, bounced: 5, replied: 0, meetingsBooked: 0 }, { ...R.DEFAULT_THRESHOLDS, maxBounceRate: 0.1, minReplyRate: 0 });
  assert.deepEqual(lenient.flags, []);
});

test('countsFromState maps outbox and enrollments; untracked fields stay undefined', () => {
  const c = R.countsFromState({
    config: {}, traces: [], leads: [{}, {}, {}], totalSpentUsd: 0.12,
    outbox: [{ status: 'sent' }, { status: 'sent' }, { status: 'pending_approval' }],
    enrollments: [{ status: 'replied' }, { status: 'meeting' }, { status: 'active' }],
  });
  assert.deepEqual(c, { leadsSourced: 3, sent: 2, replied: 2, meetingsBooked: 1, spendUsd: 0.12 });
});

test('auditVariants: significant winner, loser killed, summary', () => {
  const { variants, summary } = R.auditVariants([
    { id: 'A', sent: 200, replies: 20 },
    { id: 'B', sent: 200, replies: 6 },
  ]);
  const [a, b] = variants;
  assert.equal(a.decision, 'winner');
  close(a.replyRate, 0.1);
  assert.equal(b.decision, 'kill');
  assert.match(b.reason, /loses to A \(3\.0% vs 10\.0%, z=2\.8\d\)/);
  assert.equal(summary, 'Winner: A. Kill: B. Write a new challenger against A.');
});

test('auditVariants: small samples wait, close results keep testing, the floor kills', () => {
  const small = R.auditVariants([{ id: 'A', sent: 50, replies: 10 }, { id: 'B', sent: 200, replies: 6 }]);
  assert.equal(small.variants[0].decision, 'insufficient-data');
  assert.match(small.variants[0].reason, /50\/100 sends/);
  assert.equal(small.variants[1].decision, 'keep-testing');
  assert.match(small.summary, /No decision yet/);

  const tight = R.auditVariants([{ id: 'A', sent: 100, replies: 8 }, { id: 'B', sent: 100, replies: 6 }]);
  assert.deepEqual(tight.variants.map((v) => v.decision), ['keep-testing', 'keep-testing']);

  const floor = R.auditVariants([{ id: 'A', sent: 200, replies: 20 }, { id: 'C', sent: 150, replies: 1 }]);
  assert.equal(floor.variants[1].decision, 'kill');
  assert.match(floor.variants[1].reason, /below the 1\.0% floor after 150 sends/);
});

test('auditVariants: other metrics, missing data, and bad input', () => {
  const r = R.auditVariants(
    [{ id: 'A', sent: 200, replies: 30, meetings: 12 }, { id: 'B', sent: 200, replies: 30 }],
    { metric: 'meetings' }
  );
  assert.equal(r.variants[1].decision, 'insufficient-data');
  assert.match(r.variants[1].reason, /no meetings data recorded/);
  assert.throws(() => R.auditVariants([{ id: 'A', sent: 1, replies: 0 }, { id: 'A', sent: 1, replies: 0 }]), /duplicate/);
  assert.throws(() => R.auditVariants([{ id: 'A', sent: 1, replies: 2 }]), /replies <= sent/);
});

test('classifyReply: categories, precedence, opt-out keywords', () => {
  const cat = (t) => R.classifyReply(t).category;
  assert.equal(cat('banana'), 'unsubscribe');
  assert.equal(cat('Peanut.'), 'unsubscribe');
  assert.equal(cat('Please remove me from your list'), 'unsubscribe');
  assert.equal(cat('Delivery has failed to these recipients'), 'bounce');
  assert.equal(cat('Automatic reply: I am out of the office until Monday'), 'out_of_office');
  assert.equal(cat('Not interested, thanks'), 'not_interested', '"not interested" beats "interested"');
  assert.equal(cat('You should talk to Priya, she runs infra'), 'referral');
  assert.equal(cat('Happy to talk to you, send it over'), 'positive', '"talk to" alone is not a referral');
  assert.equal(cat('Not right now, maybe next quarter'), 'not_now');
  assert.equal(cat('We already use E2B. How is this different?'), 'objection');
  assert.equal(cat('Which regions do you support?'), 'question');
  assert.equal(cat('ok'), 'unknown');
  assert.equal(R.classifyReply('banana', { optOutWords: ['kiwi'] }).category, 'unknown', 'custom opt-out words replace the defaults');
});

test('classifyReply: 5-minute SLA, human routing, templates, quoted text ignored', () => {
  const at = new Date('2026-12-15T10:00:00Z');
  const pos = R.classifyReply('Sounds interesting, tell me more', { receivedAt: at });
  assert.equal(pos.category, 'positive');
  assert.equal(pos.confidence, 'high');
  assert.equal(pos.slaMinutes, 5);
  assert.equal(pos.dueAt, '2026-12-15T10:05:00.000Z');
  assert.equal(pos.needsHuman, true);
  assert.match(pos.template, /\{\{first_name\}\}/);

  const unsub = R.classifyReply('carrot', { receivedAt: at });
  assert.equal(unsub.slaMinutes, 0);
  assert.equal(unsub.template, null, 'never reply to an unsubscribe');
  assert.equal(unsub.dueAt, '2026-12-15T10:00:00.000Z');

  const ooo = R.classifyReply('I am on vacation until Jan 5', { receivedAt: at });
  assert.equal(ooo.slaMinutes, null);
  assert.equal(ooo.dueAt, undefined);
  assert.equal(ooo.template, null);

  const yes = R.classifyReply('Yes');
  assert.equal(yes.category, 'positive');
  assert.equal(yes.confidence, 'low');
  assert.equal(R.classifyReply('ok').needsHuman, true);

  const quoted = R.classifyReply('Thanks!\n\nOn Tue, Ann wrote:\n> Reply "banana" and I\'ll stop.\n> Interested?');
  assert.equal(quoted.category, 'unknown', 'only the new text is classified');
  assert.equal(R.latestReplyText('Sure\n-- \nAnn Lee\nCEO'), 'Sure');
});

test('fillReplyTemplate: fills names, reports human TODOs, refuses missing values', () => {
  const t = R.classifyReply('tell me more').template;
  const ok = R.fillReplyTemplate(t, { first_name: 'Ann', sender: 'Shobhit' });
  assert.equal(ok.ok, true);
  assert.match(ok.text, /^Great to hear, Ann\./);
  assert.deepEqual(ok.todo, ['time option 1', 'time option 2']);
  assert.doesNotMatch(ok.text, /—/);
  assert.deepEqual(R.fillReplyTemplate(t, { first_name: 'Ann' }), { ok: false, missing: ['sender'] });
});
