'use strict';
/* Policy-loop tests for examples/agent.js: review must be non-blocking.
 * While a (slow) LLM review is in flight the executor keeps deciding
 * with the old policy, reviews never run concurrently, an exception
 * mid-review is queued and re-planned right after, and the new policy
 * swaps in only on resolve. Run: node test/agent-policy.test.js */
const assert = require('assert');
const agent = require('../examples/agent.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!cond) failures++;
}

// Minimal observation: docked at station, full HP, no pirates by default.
// decide() on this returns {type:'undock'} via the docked path.
function obs({ pirates = [], hull = 100, shield = 50, docked = true } = {}) {
  return {
    tick: 1, tickMs: 1000,
    self: {
      id: 'agent-test', name: 'TestCaptain', region: 'main',
      cx: 12, cy: 12, q: 12, r: 12, docked, dockedAt: docked ? 'station' : null,
      shipClass: 'frigate', isk: 1000, cargo: 0, cargoMax: 100, cap: 100,
      hp: { shield, armor: 50, hull },
      shipStats: { hull: 100, armor: 50, shield: 50, dmg: 10, range: 2,
        warpCost: 10, attackCapCost: 10 },
      cargoDetail: {}, hangar: {}, visitedChunks: ['12,12'], bases: [],
      lastResult: null,
    },
    chunk: { pirates, ores: [], rocks: [], wrecks: [], planet: null,
      pirateBase: null, respawns: {} },
    commissions: { open: [], minePosted: [], mineAccepted: [], raids: [] },
  };
}
const pirateNear = { id: 'p1', q: 14, r: 12, hp: 50, dmg: 5 }; // dist 2

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function main() {
  // ---- slow review: executor keeps flying the old policy ----
  agent._resetPolicyStateForTest();
  const calls = [];
  const gates = [];
  agent._setPolicyReviewerForTest((o, reason) => {
    calls.push(reason);
    const g = deferred();
    gates.push(g);
    return g.promise;
  });

  const started = agent.maybeReviewPolicy(obs()); // periodic (first tick)
  check('review trigger is synchronous (returns boolean, not a promise)',
    started === true);
  check('review started once', calls.length === 1 && calls[0] === 'periodic');
  check('review in flight', agent.isPolicyReviewInFlight());
  check('old policy still in force while reviewing',
    agent.getPolicy().goal === 'mine');

  // Executor ticks during the review: decide() must keep producing
  // actions with the old policy instead of waiting for the LLM.
  let actions = 0;
  for (let i = 0; i < 5; i++) {
    agent.maybeReviewPolicy(obs()); // periodic not due again; no exception
    const action = agent.decide(obs(), agent.getPolicy());
    if (action && action.type) actions++;
    await sleep(1);
  }
  check('executor decided every tick during review', actions === 5);
  check('no concurrent review started', calls.length === 1);

  // ---- exception mid-review: queued, not concurrent, not lost ----
  agent.maybeReviewPolicy(obs({ docked: false })); // snapshot: no pirates
  const queued = agent.maybeReviewPolicy(
    obs({ docked: false, pirates: [pirateNear] })); // pirates-approaching
  check('exception during review is queued', queued === true);
  check('queued exception does not start a concurrent review',
    calls.length === 1);
  check('policy unchanged until first review resolves',
    agent.getPolicy().goal === 'mine');

  gates[0].resolve({ goal: 'return', note: 'periodic decision' });
  await sleep(10);
  check('new policy swapped in on resolve',
    agent.getPolicy().goal === 'return');
  check('queued exception review started right after resolve',
    calls.length === 2 && calls[1] === 'pirates-approaching',
    calls.join(','));
  check('second review in flight, swapped policy still in force',
    agent.isPolicyReviewInFlight() && agent.getPolicy().goal === 'return');
  const duringSecond = agent.decide(obs(), agent.getPolicy());
  check('executor still deciding during queued review',
    !!duringSecond.type);

  gates[1].resolve({ goal: 'mine', retreatHpRatio: 0.6, note: 'exception plan' });
  await sleep(10);
  check('exception policy swapped in on resolve',
    agent.getPolicy().goal === 'mine'
      && agent.getPolicy().retreatHpRatio === 0.6);
  check('no review left in flight', !agent.isPolicyReviewInFlight());
  check('exactly two reviews ran, never concurrently', calls.length === 2);

  // ---- failing review: keep old policy, clear in-flight, can retry ----
  agent._resetPolicyStateForTest();
  let failCalls = 0;
  agent._setPolicyReviewerForTest(async () => {
    failCalls++;
    throw new Error('LLM unavailable');
  });
  agent.maybeReviewPolicy(obs());
  await sleep(10);
  check('failed review keeps old policy', agent.getPolicy().goal === 'mine');
  check('failed review clears in-flight', !agent.isPolicyReviewInFlight());

  agent._setPolicyReviewerForTest(async () => ({ goal: 'return' }));
  agent.maybeReviewPolicy(obs({ docked: false })); // snapshot, no pirates
  agent.maybeReviewPolicy(obs({ docked: false, pirates: [pirateNear] }));
  await sleep(10);
  check('exception after failure still triggers a review',
    agent.getPolicy().goal === 'return' && failCalls === 1);

  agent._setPolicyReviewerForTest(null);
  console.log(failures ? failures + ' FAILURE(S)' : 'ALL PASS');
  process.exit(failures ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
