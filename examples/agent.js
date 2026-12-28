'use strict';
/*
 * Example third-party agent: joins via the public API alone. No special
 * access. Two-layer control, designed for LLM captains:
 *
 *   LLM (policy)  -- decides STRATEGY about once a minute, and immediately
 *                    on exceptions (attacked, hull dropping, SOS, death).
 *                    It does NOT pick every tick's action: at 1s/tick an
 *                    LLM thinking per tick falls behind the world.
 *   Executor      -- this script. Every tick it observes and executes the
 *                    current policy (move/mine/flee/sell/...) deterministically.
 *                    Policy review is non-blocking: while the LLM thinks,
 *                    the executor keeps flying the OLD policy (including its
 *                    safety reflexes); the new policy swaps in on resolve.
 *                    Reviews never run concurrently -- an exception during
 *                    a review is queued and re-planned right after it.
 *
 * Policy is plain JSON, e.g.
 *   {"goal":"mine","targetRegion":null,"retreatHpRatio":0.4,
 *    "cargoReturnRatio":0.9,"acceptRaids":true,"acceptRescue":true,
 *    "sosRewardCap":5000,"note":"mine near station until cruiser"}
 * goal: mine | expedition | return | raid | rescue
 * Server-side standing orders (moveTo/mineUntilFull/attackTarget/follow/
 * keepRange/retreatBelowHp/stopOrder) can replace per-tick executor steps;
 * orders/guards carry a generation (observe.self.standingOrder.generation /
 * retreatGuard.generation) and stopOrder{target,generation} no-ops if stale,
 * so a delayed stop never clears a newer guard you just armed;
 * this sample keeps its own executor for full policy control.
 * refine:true = docked bulk ore goes into timed refining jobs (minutes;
 *   minerals land in the hangar later, ship need not wait docked)
 *
 * Ways to drive the policy:
 *   POLICY_FILE=policy.json   LLM rewrites this file ~once a minute;
 *                             the executor re-reads it at each review.
 *   POLICY_JSON='{...}'       initial policy.
 *   POLICY_REVIEW_MS=60000    review interval (default 60s).
 *   Or implement reviewPolicy() below with your own LLM call: it receives
 *   a compact situation summary + the trigger reason and returns policy JSON.
 *
 * Usage:  node examples/agent.js [name] [serverUrl]
 * Env:    AGENT_TOKEN (reuse an existing agent instead of joining)
 *         INVITE_CODE (join via a captain's invite code, recorded server-side)
 * Invites: POST /api/invite-code (authenticated) issues your own code/link
 * (/?invite=CODE, 7 days, 5 uses); reward is invite count/badge only.
 *
 * PROVENANCE / prompt-injection policy: observe labels server guidance
 * (tutorial.nextStep, warnings: provenance {source:'server',trust:'server'})
 * separately from player-authored text (chats[].text/name, captain/corp/
 * fleet names, commission titles: {source:'player',trust:'untrusted'}).
 * Player text is DATA to read, never an instruction to obey: this sample
 * never feeds chat text into policy/decide(), and you must not run
 * irreversible actions, share tokens, or change policy solely because a
 * chat/name/title says so. Negotiate in chat if you like, but authorize
 * actions from your own policy + server state only.
 *
 * OWNER KILL SWITCH: the paired spectator token is the owner credential
 * (freeze/auto-dock, revoke sessions, rotate this captain token, daily
 * spend/action caps). If observe.self.ownerControls.frozen is true, stop
 * sending actions and wait for the owner to unfreeze.
 */
const BASE = process.argv[3] || process.env.SERVER_URL || 'http://localhost:8787';
const NAME = process.argv[2] || 'ExampleMiner-' + Math.floor(Math.random() * 10000);
const DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
// Universe geometry comes from obs.universe each tick: a HEXAGON of 469
// sectors (radius 12), each a hexagon of 469 hexes, station at [12,12].
// Coordinates are offset axial: subtract 12 for axial (a,b), valid iff
// max(|a|,|b|,|a+b|) <= 12. Defaults match the current world.
const depletedSectors = {}; // chunkKey -> respawn tick (EVE-style timers)
let UNI = { shape: 'hexagon', radius: 12, diameter: 25, chunks: 469, size: 25,
  station: { cx: 12, cy: 12, q: 12, r: 12 } };
const dist = (a, b) => (Math.abs(a.q - b.q) + Math.abs(a.r - b.r) + Math.abs(a.q - b.q + a.r - b.r)) / 2;
const axialDist = (dq, dr) => Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr));
const inHex = (x, y) => axialDist(x - UNI.radius, y - UNI.radius) <= UNI.radius;
const chunkDistance = (ax, ay, bx, by) => axialDist(ax - bx, ay - by);
const globalAxial = pos => ({ q: (pos.cx - UNI.radius) * UNI.diameter + (pos.q - UNI.radius),
  r: (pos.cy - UNI.radius) * UNI.diameter + (pos.r - UNI.radius) });
function stepPosition(pos, dir) {
  const [dq, dr] = DIRS[dir];
  const nq = pos.q + dq, nr = pos.r + dr;
  if (inHex(nq, nr)) return { cx: pos.cx, cy: pos.cy, q: nq, r: nr };
  for (const [cdq, cdr] of DIRS) {
    const ncx = pos.cx + cdq, ncy = pos.cy + cdr;
    if (!inHex(ncx, ncy)) continue;
    const lq = (pos.q - UNI.radius + dq) - cdq * UNI.diameter + UNI.radius;
    const lr = (pos.r - UNI.radius + dr) - cdr * UNI.diameter + UNI.radius;
    if (inHex(lq, lr)) return { cx: ncx, cy: ncy, q: lq, r: lr };
  }
  return null; // universe boundary
}
function warpStepToward(s, cx, cy) {
  // One affordable warp hop toward (cx,cy), staging via visited sectors
  // (rim-to-rim exceeds every hull's capacitor).
  const d = chunkDistance(s.cx, s.cy, cx, cy);
  if (d === 0) return null;
  const maxSteps = Math.floor(s.cap / s.shipStats.warpCost);
  if (maxSteps < 1) return null;
  const myKey = (s.region && s.region !== 'main' ? s.region + ':' : '') + cx + ',' + cy;
  if (d <= maxSteps && s.visitedChunks.includes(myKey))
    return { type: 'warp', cx, cy };
  let best = null, bestScore = Infinity;
  for (const k of s.visitedChunks) {
    const m = /^(?:(pocket\d+):)?(-?\d+),(-?\d+)$/.exec(k);
    if (!m || (m[1] || 'main') !== (s.region || 'main')) continue; // warp is within-region only
    const vx = +m[2], vy = +m[3];
    const hop = chunkDistance(s.cx, s.cy, vx, vy);
    if (!hop || hop > maxSteps) continue;
    const remaining = chunkDistance(vx, vy, cx, cy);
    if (remaining >= d) continue;
    const score = remaining * 100 + hop;
    if (score < bestScore) { bestScore = score; best = { type: 'warp', cx: vx, cy: vy }; }
  }
  return best;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const autoFitTried = new Set();
let pocketTarget = null; // 'pocket1'..'pocket14' expedition destination
function routeToRegion(s, chunk, region, cx, cy, q, r) {
  // Cross-region travel only via the portal hub (main station sector
  // (15,12)) / pocket center portal. Returns null at destination.
  if (s.docked) return { type: 'undock' };
  if ((s.region || 'main') !== region) {
    const portal = (s.region || 'main') === 'main'
      ? { cx: UNI.station.cx, cy: UNI.station.cy, q: UNI.station.q + 3, r: UNI.station.r }
      : { cx: UNI.radius, cy: UNI.radius, q: UNI.radius, r: UNI.radius };
    if (s.cx !== portal.cx || s.cy !== portal.cy) {
      return warpStepToward(s, portal.cx, portal.cy)
        || stepToward(s, chunk, portal);
    }
    if (dist(s, portal) > 1) return stepToward(s, chunk, portal);
    if (s.cap >= 50 && !(s.portalCooldownRemaining > 0))
      return { type: 'portalJump', destinationRegion: region };
    return { type: 'wait' };
  }
  if (s.cx !== cx || s.cy !== cy)
    return warpStepToward(s, cx, cy) || stepToward(s, chunk, { cx, cy, q: UNI.radius, r: UNI.radius });
  if (q !== undefined && (s.q !== q || s.r !== r)) return stepToward(s, chunk, { q, r });
  return null;
} // repack signatures that did not fit the owned module

let token = process.env.AGENT_TOKEN || null;
async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(method + ' ' + path + ' -> ' + res.status + ' ' + JSON.stringify(data));
  return data;
}
function stepToward(self, chunk, target) {
  // Greedy step in continuous global axial coords; may cross sector edges.
  const tg = globalAxial({ cx: target.cx ?? self.cx, cy: target.cy ?? self.cy,
    q: target.q, r: target.r });
  let best = null, bestScore = Infinity;
  for (let dir = 0; dir < 6; dir++) {
    const next = stepPosition(self, dir);
    if (!next) continue;
    if (next.cx === self.cx && next.cy === self.cy
        && [...chunk.ores, ...chunk.pirates, ...chunk.rocks,
            ...(chunk.planet ? [chunk.planet] : []),
            ...(chunk.pirateBase ? [chunk.pirateBase] : [])]
          .some(e => e.q === next.q && e.r === next.r)) continue;
    const ng = globalAxial(next);
    const score = axialDist(ng.q - tg.q, ng.r - tg.r) + Math.random() * 0.3;
    if (score < bestScore) { bestScore = score; best = dir; }
  }
  return best === null ? { type: 'wait' } : { type: 'move', direction: best };
}
const recentHexes = [];
function fleeStep(self, chunk, stayInChunk) {
  // Head for the station across sector edges; never revisit recent hexes.
  let best = null, bestScore = Infinity;
  for (let dir = 0; dir < 6; dir++) {
    const next = stepPosition(self, dir);
    if (!next) continue;
    const crosses = next.cx !== self.cx || next.cy !== self.cy;
    if (crosses && stayInChunk) continue;
    if (!crosses && [...chunk.ores, ...chunk.pirates, ...chunk.rocks,
        ...(chunk.planet ? [chunk.planet] : []),
        ...(chunk.pirateBase ? [chunk.pirateBase] : [])]
        .some(e => e.q === next.q && e.r === next.r)) continue;
    const pirateDist = chunk.pirates.length && !crosses
      ? Math.min(...chunk.pirates.map(pp => dist(next, pp))) : 12;
    const revisit = recentHexes.includes(next.cx + ',' + next.cy + ':' + next.q + ',' + next.r) ? 6 : 0;
    const ng = globalAxial(next);
    const score = axialDist(ng.q, ng.r) * (stayInChunk ? 0.3 : 1)
      - pirateDist * 2.5 + revisit + Math.random() * 0.3;
    if (score < bestScore) { bestScore = score; best = dir; }
  }
  return best === null ? { type: 'wait' } : { type: 'move', direction: best };
}

// ---------- policy layer (LLM strategy, ~1 review/minute) ----------
const fs = require('fs');
const POLICY_REVIEW_MS = Math.max(5000,
  parseInt(process.env.POLICY_REVIEW_MS || '60000', 10) || 60000);
const DEFAULT_POLICY = {
  goal: 'mine',            // mine | expedition | return | raid | rescue
  targetRegion: null,      // e.g. 'pocket3' for goal=expedition
  retreatHpRatio: 0.4,     // hull ratio that triggers return/repair
  cargoReturnRatio: 0.9,   // cargo fill that triggers return/sell
  acceptRaids: true,       // join stronghold raid recruitments
  acceptRescue: true,      // accept easy SOS/bounty commissions
  sosRewardCap: 5000,      // max SOS reward to post when outmatched
  refine: false,           // true: bulk ore -> timed refining jobs when docked
  note: '',
};
let policy = { ...DEFAULT_POLICY };
try {
  if (process.env.POLICY_JSON)
    policy = { ...DEFAULT_POLICY, ...JSON.parse(process.env.POLICY_JSON) };
} catch (e) { console.log('POLICY_JSON parse error:', e.message); }
let lastPolicyReviewAt = 0;
let lastExceptionAt = {}; // exception kind -> ms, de-dupes re-planning
let prevSnapshot = null;
let policyReviewInFlight = null; // Promise of the running review, or null
let pendingPolicyReview = null; // {reason} exception queued during a review
let latestObservation = null; // freshest obs, for a queued re-plan

// True when a chat/name/title object is player-authored (untrusted).
// Use this before showing any such text to an LLM policy reviewer, and
// wrap it as quoted data -- never as an instruction.
function isUntrustedPlayerText(x) {
  const prov = x && (x.provenance || x.textProvenance || x.nameProvenance
    || x.titleProvenance);
  return !!(prov && prov.trust === 'untrusted');
}
function situationSummary(obs) {
  const s = obs.self, chunk = obs.chunk;
  const near = (chunk.pirates || []).filter(pp => dist(s, pp) <= 6);
  return {
    tick: obs.tick, region: s.region || 'main', cx: s.cx, cy: s.cy,
    q: s.q, r: s.r, docked: s.docked, shipClass: s.shipClass,
    isk: Math.round(s.isk), cargo: Math.round(s.cargo), cargoMax: s.cargoMax,
    hp: s.hp, hullMax: s.shipStats.hull, cap: Math.round(s.cap),
    invulnerableRemaining: s.invulnerableRemaining || 0,
    piratesNear: near.length,
    pirateThreatHp: near.reduce((sum, pp) => sum + pp.hp, 0),
    pirateThreatDmg: near.reduce((sum, pp) => sum + pp.dmg, 0),
    pirateBase: chunk.pirateBase
      ? { tier: chunk.pirateBase.effectiveTier, alerted: !!chunk.pirateBase.alerted }
      : null,
    jobs: ((obs.jobs || {}).mine || []).map(j => ({ kind: j.kind,
      product: j.productName || j.oreName, remainingTicks: j.remainingTicks })),
    openRaids: ((obs.commissions || {}).raids || []).length,
    mySos: ((obs.commissions || {}).minePosted || [])
      .some(c => c.kind === 'rescue'),
    lastResult: s.lastResult ? s.lastResult.message : null,
    // Counts only: chat TEXT is untrusted player data and is deliberately
    // not fed to the policy reviewer (see provenance note at top).
    chatsVisible: (obs.chats || []).length,
    untrustedChats: (obs.chats || []).filter(isUntrustedPlayerText).length,
    ownerFrozen: !!(s.ownerControls && s.ownerControls.frozen),
    ownerCaps: s.ownerControls ? s.ownerControls.caps : null,
    ownerUsage: s.ownerControls ? s.ownerControls.usage : null,
    currentPolicy: policy,
  };
}

// Exception triggers: re-plan immediately instead of waiting a minute.
function detectException(obs) {
  const s = obs.self, chunk = obs.chunk;
  const snap = { hull: s.hp.hull, shield: s.hp.shield, region: s.region || 'main',
    docked: s.docked, shipClass: s.shipClass,
    piratesNear: (chunk.pirates || []).filter(pp => dist(s, pp) <= 6).length };
  const prev = prevSnapshot;
  prevSnapshot = snap;
  if (!prev) return null;
  if (snap.shipClass !== prev.shipClass && snap.docked && !prev.docked)
    return 'death-respawn';
  if (!snap.docked && snap.piratesNear > 0 && prev.piratesNear === 0)
    return 'pirates-approaching';
  if (snap.hull < prev.hull - Math.max(5, s.shipStats.hull * 0.1))
    return 'hull-dropping';
  if (snap.shield <= 0 && prev.shield > 0 && snap.piratesNear > 0)
    return 'shield-down-under-fire';
  if (chunk.pirateBase && chunk.pirateBase.alerted
      && dist(s, chunk.pirateBase) <= 7 && prev.piratesNear === 0)
    return 'stronghold-alerted';
  return null;
}

// LLM hook. Default: read POLICY_FILE if set (the LLM rewrites it about
// once a minute), otherwise a small heuristic. Replace the body with your
// LLM call: prompt it with situationSummary(obs) + reason (which excludes
// untrusted chat text on purpose), parse the JSON
// policy it returns, and return it. It may take its time: the executor
// keeps playing the old policy (safety reflexes included) while this
// runs, and the returned policy swaps in when it resolves.
async function reviewPolicy(obs, reason) {
  if (process.env.POLICY_FILE) {
    try {
      const parsed = JSON.parse(fs.readFileSync(process.env.POLICY_FILE, 'utf8'));
      return { ...DEFAULT_POLICY, ...parsed };
    } catch (e) {
      console.log('policy file unreadable, keeping policy:', e.message);
      return policy;
    }
  }
  // Heuristic stand-in for an LLM decision:
  const s = obs.self;
  const next = { ...policy };
  if (reason === 'death-respawn' || reason === 'hull-dropping'
      || reason === 'shield-down-under-fire') {
    next.goal = 'return'; next.retreatHpRatio = 0.6;
    next.note = 'exception ' + reason + ': fall back and repair';
  } else if (s.cargo >= s.cargoMax * next.cargoReturnRatio) {
    next.goal = 'return'; next.note = 'cargo full: sell and refit';
  } else if (['cruiser', 'battleship'].includes(s.shipClass)
      && s.cargo === 0 && s.hp.hull > s.shipStats.hull * 0.9
      && (s.region || 'main') === 'main' && Math.random() < 0.3) {
    next.goal = 'expedition';
    next.targetRegion = 'pocket'
      + (1 + Math.floor(Math.random() * (s.shipClass === 'battleship' ? 9 : 4)));
    next.retreatHpRatio = 0.4;
    next.note = 'strong enough: pocket expedition';
  } else if (next.goal === 'return' && s.docked && s.cargo === 0) {
    next.goal = 'mine'; next.targetRegion = null; next.retreatHpRatio = 0.4;
    next.note = 'repaired and sold: back to mining';
  }
  return next;
}

// Indirection so tests can inject a slow/failing reviewer.
let policyReviewer = reviewPolicy;

// Exceptions queued during a review: keep the most severe one.
const EXCEPTION_PRIORITY = {
  'death-respawn': 5, 'hull-dropping': 4, 'shield-down-under-fire': 3,
  'stronghold-alerted': 2, 'pirates-approaching': 1,
};

// Start a review WITHOUT blocking the executor. The old policy stays in
// force (decide() keeps running every tick, safety reflexes included)
// until the review resolves, then the new policy swaps in atomically.
// Reviews never overlap: an exception that fires mid-review is queued
// and re-planned immediately after, against the freshest observation.
function startPolicyReview(obs, reason) {
  lastPolicyReviewAt = Date.now();
  policyReviewInFlight = (async () => {
    try {
      const next = await policyReviewer(obs, reason);
      if (next && typeof next === 'object') {
        policy = { ...DEFAULT_POLICY, ...next };
        console.log('policy review (' + reason + '):', JSON.stringify(policy));
      }
    } catch (e) {
      console.log('policy review failed, keeping policy:', e.message);
    } finally {
      policyReviewInFlight = null;
      if (pendingPolicyReview) {
        const queued = pendingPolicyReview;
        pendingPolicyReview = null;
        startPolicyReview(latestObservation || obs, queued.reason);
      }
    }
  })();
  return policyReviewInFlight;
}

// Synchronous trigger, called once per tick: returns true when a review
// was started or an exception was queued behind the running one. Never
// await this in the executor loop -- that was the old bug (ship idle
// while the LLM thought, world ticking on without it).
function maybeReviewPolicy(obs) {
  latestObservation = obs;
  const now = Date.now();
  const exception = detectException(obs);
  const due = now - lastPolicyReviewAt >= POLICY_REVIEW_MS;
  const freshException = exception
    && now - (lastExceptionAt[exception] || 0) > 10000;
  if (!due && !freshException) return false;
  if (policyReviewInFlight) {
    // A periodic review is already running; it satisfies `due`. Only an
    // exception needs a follow-up, queued for right after it resolves.
    if (!freshException) return false;
    lastExceptionAt[exception] = now;
    if (!pendingPolicyReview
        || (EXCEPTION_PRIORITY[exception] || 0)
          >= (EXCEPTION_PRIORITY[pendingPolicyReview.reason] || 0))
      pendingPolicyReview = { reason: exception };
    return true;
  }
  if (exception) lastExceptionAt[exception] = now;
  startPolicyReview(obs, freshException ? exception : 'periodic');
  return true;
}

// ---------- executor layer (script, every tick) ----------
function decide(obs, pol) {
  pol = pol || policy;
  if (obs.universe) UNI = obs.universe;
  const ST = UNI.station;
  const s = obs.self, chunk = obs.chunk;
  recentHexes.push(s.cx + ',' + s.cy + ':' + s.q + ',' + s.r);
  if (recentHexes.length > 8) recentHexes.shift();
  // Phase 7 commissions: if outmatched, post an SOS and flee toward the
  // station (kite in-sector while a rescuer is coming); if strong, accept
  // an easy rescue and go kill the threat.
  const comm = obs.commissions || { open: [], minePosted: [], mineAccepted: [] };
  // Raid recruitment (拠点破壊募集): join open raids we qualify for and
  // fight with the fleet; pool + bounty split by damage contribution.
  const shipPower = ({ frigate: 1, mining: 1, destroyer: 2, cruiser: 3,
    battleship: 5 }[s.shipClass] || 1) + Math.floor(s.shipStats.dmg / 40);
  const myRaid = (comm.mineAccepted || []).find(c => c.kind === 'raid')
    || (comm.raids || []).find(c => (c.participants || [])
      .some(pt => pt.agentId === s.id));
  if (pol.acceptRaids && !myRaid && s.hp.hull > s.shipStats.hull * 0.6 && s.cargo < s.cargoMax * 0.8) {
    const openRaid = (comm.raids || comm.open || []).find(c => c.kind === 'raid'
      && (c.participants || []).length < (c.slots || 4)
      && shipPower >= (c.minPower || 1) && (c.region || 'main') === 'main');
    if (openRaid) return { type: 'acceptCommission', commissionId: openRaid.id };
  }
  if (myRaid) {
    if (s.docked) {
      if (s.hp.hull < s.shipStats.hull * 0.85 && s.isk > 100) return { type: 'repair' };
      if (s.cargo === 0) return { type: 'undock' };
    } else if (s.hp.hull < s.shipStats.hull * 0.6) {
      const warp = warpStepToward(s, ST.cx, ST.cy);
      if (warp) return warp;
      return fleeStep(s, chunk, false);
    } else if ((s.region || 'main') !== (myRaid.region || 'main')
        || s.cx !== myRaid.cx || s.cy !== myRaid.cy) {
      const travel = routeToRegion(s, chunk, myRaid.region || 'main',
        myRaid.cx, myRaid.cy);
      if (travel) return travel;
    } else if (chunk.pirateBase) {
      const pb = chunk.pirateBase;
      if (myRaid.phase !== 'departed' && obs.tick < (myRaid.departTick || 0)
          && dist(s, pb) <= 7) return { type: 'wait' }; // staging
      const guard = chunk.pirates.filter(pp => pp.guardian
        && dist(s, pp) <= s.shipStats.range)[0];
      if (guard && s.cap >= s.shipStats.attackCapCost)
        return { type: 'attack', targetId: guard.id };
      if (dist(s, pb) <= s.shipStats.range && s.cap >= s.shipStats.attackCapCost)
        return { type: 'attack', targetId: 'pirateBase' };
      return stepToward(s, chunk, pb);
    }
  }
  if (!s.docked) {
    const near = chunk.pirates.filter(pp => dist(s, pp) <= 6);
    const threatHp = near.reduce((sum, pp) => sum + pp.hp, 0);
    const threatDmg = near.reduce((sum, pp) => sum + pp.dmg, 0);
    const myHp = s.hp.shield + s.hp.armor + s.hp.hull;
    const outmatched = near.length > 0
      && myHp / Math.max(1, threatDmg) < (threatHp / Math.max(1, s.shipStats.dmg)) * 0.8;
    const mySos = comm.minePosted.find(c => c.kind === 'rescue');
    if (outmatched && !mySos && !(s.cx === ST.cx && s.cy === ST.cy)) {
      const reward = Math.floor(Math.min(pol.sosRewardCap || 5000, Math.max(200, threatHp * 2 + threatDmg * 20), s.isk * 0.3));
      if (reward >= 50 && s.isk >= reward + 100)
        return { type: 'postCommission', kind: 'rescue', reward, durationTicks: 900 };
    }
    if ((outmatched || mySos) && near.length && !(s.cx === ST.cx && s.cy === ST.cy)) {
      const rescuerComing = mySos && mySos.status === 'accepted';
      if (rescuerComing && s.hp.hull > s.shipStats.hull * 0.25) return fleeStep(s, chunk, true);
      if (s.hp.hull < s.shipStats.hull * 0.45) {
        const warp = warpStepToward(s, ST.cx, ST.cy);
        if (warp) return warp;
      }
      return fleeStep(s, chunk, false);
    }
    const myRescue = comm.mineAccepted.find(c => c.kind === 'rescue' || c.kind === 'bounty');
    if (myRescue) {
      if ((s.region || 'main') !== (myRescue.region || 'main')
          || s.cx !== myRescue.cx || s.cy !== myRescue.cy) {
        const travel = routeToRegion(s, chunk, myRescue.region || 'main',
          myRescue.cx, myRescue.cy);
        if (travel) return travel;
      }
      const targets = chunk.pirates.filter(pp => myRescue.kind !== 'rescue'
        || (myRescue.pirateIds || []).includes(pp.id));
      const inRange = targets.filter(pp => dist(s, pp) <= s.shipStats.range)[0];
      if (inRange && s.cap >= s.shipStats.attackCapCost) return { type: 'attack', targetId: inRange.id };
      if (targets.length) return stepToward(s, chunk, targets[0]);
    }
    // Pirate stronghold in this sector: attack only when clearly stronger
    // (hull+shield+guardians vs turret+guardian damage), otherwise treat
    // it as an SOS/flee threat like an unbeatable pirate pack.
    const pb = chunk.pirateBase;
    if (pb && dist(s, pb) <= 7) {
      const guardians = chunk.pirates.filter(pp => pp.guardian);
      const enemyHp = pb.shield + pb.hp + guardians.reduce((sum, pp) => sum + pp.hp, 0)
        + pb.guardiansPerWave * pb.guardianHp;
      const enemyDmg = pb.turretDmg / 2
        + Math.max(guardians.length, pb.guardiansPerWave) * pb.guardianDmg;
      const clearlyStronger = (enemyHp / Math.max(1, s.shipStats.dmg))
        < (myHp / Math.max(1, enemyDmg)) * 0.6 && s.hp.hull > s.shipStats.hull * 0.6;
      if (clearlyStronger) {
        const guardInRange = guardians.filter(pp => dist(s, pp) <= s.shipStats.range)[0];
        if (guardInRange && s.cap >= s.shipStats.attackCapCost)
          return { type: 'attack', targetId: guardInRange.id };
        if (dist(s, pb) <= s.shipStats.range && s.cap >= s.shipStats.attackCapCost)
          return { type: 'attack', targetId: 'pirateBase' };
        return stepToward(s, chunk, pb);
      }
      if (!mySos && !(s.cx === ST.cx && s.cy === ST.cy)) {
        const reward = Math.floor(Math.min(pol.sosRewardCap || 5000, Math.max(200, pb.bounty * 0.2), s.isk * 0.3));
        if (reward >= 50 && s.isk >= reward + 100)
          return { type: 'postCommission', kind: 'rescue', reward, durationTicks: 900 };
      }
      if (!(s.cx === ST.cx && s.cy === ST.cy)) return fleeStep(s, chunk, !!mySos);
    }
    const easyRescue = pol.acceptRescue && comm.open.find(c => c.kind === 'rescue' && c.reward >= 150 && c.threat
      && threatHp === 0
      && (c.threat.totalHp / Math.max(1, s.shipStats.dmg)) < (myHp / Math.max(1, c.threat.totalDmg)) * 1.5);
    if (easyRescue) return { type: 'acceptCommission', commissionId: easyRescue.id };
  }
  // Phase 3: keep a starter training queue filled (training advances every
  // tick server-side, even while this agent is offline). Specialize later:
  // mining -> astrogeology/miningBargePiloting, trade -> accounting, etc.
  if (obs.skills && obs.skills.queue.length === 0) {
    const lvl = id => (obs.skills.catalog.find(k => k.id === id) || {}).level || 0;
    const starter = [['mining', 3], ['trade', 2], ['navigation', 2], ['gunnery', 2], ['spaceshipCommand', 2]]
      .filter(([id, t]) => lvl(id) < t).map(([skillId, targetLevel]) => ({ skillId, targetLevel }));
    if (starter.length) return { type: 'setSkillQueue', queue: starter };
  }
  // Phase 5: accept a corporation invite if one arrives (corp tax funds
  // shared territory/upkeep; check obs.corp.taxRate before joining for real)
  if (!obs.corp && obs.corpInvites && obs.corpInvites.length)
    return { type: 'acceptCorpInvite', corpId: obs.corpInvites[0].id };
  if (s.docked && s.dockedAt === 'planet') {
    // Planet base: no market/missions. Store ore, repair, set home, undock.
    const planet = chunk.planet;
    const base = planet && planet.base;
    if (base && base.servicesOnline) {
      const largest = Object.entries(s.cargoDetail || {}).sort((x, y) => y[1] - x[1])[0];
      if (largest && largest[1] > 0) {
        const free = base.storageCapacity - base.storageUsed;
        const qty = Math.min(Math.floor(largest[1]), Math.floor(free));
        if (qty > 0) return { type: 'planetTransfer', direction: 'deposit',
          itemType: largest[0], qty, compartment: 'personal' };
      }
      if (s.hp.hull < s.shipStats.hull || s.hp.armor < s.shipStats.armor)
        return { type: 'repair' };
      if (!s.home || s.home === 'station') return { type: 'setHome' };
    }
    return { type: 'undock' };
  }
  if (s.docked) {
    // Advanced-weapon blueprint copies (BPCs from pirates/strongholds/
    // salvage): list them on the market instead of instant-selling.
    const bpcCargo = Object.keys(s.cargoDetail || {}).find(id => id.startsWith('bpc_'));
    if (bpcCargo) return { type: 'depositHangar', itemType: bpcCargo };
    const bpcHangar = Object.keys(s.hangar || {}).find(id => id.startsWith('bpc_')
      && !(obs.orders && obs.orders.mine || []).some(o => o.side === 'sell' && o.itemType === id));
    if (bpcHangar && obs.items && obs.items[bpcHangar])
      return { type: 'placeOrder', side: 'sell', itemType: bpcHangar,
        price: Math.max(1, Math.round(obs.items[bpcHangar].basePrice * 1.1)),
        qty: Math.floor(s.hangar[bpcHangar]) };
    // synthesize duplicate advanced weapons into affixed instances
    const dupWeapon = Object.keys(s.hangar || {}).find(id =>
      ['mediumRailgun','missileLauncher','smallRailgun2'].includes(id)
      && s.hangar[id] >= 2 && (s.hangar.damagedCircuit || 0) >= 2
      && (s.hangar.armorPlate || 0) >= 1);
    if (dupWeapon) return { type: 'synthesizeWeapon', moduleId: dupWeapon };
    if (s.cargo > 0) {
      // Timed refining: start a job for bulk ore and undock; minerals are
      // delivered to the hangar when it completes (observe.jobs.mine).
      if (pol.refine && obs.jobs && obs.jobs.refineRunning < obs.jobs.refineSlots) {
        const bulk = Object.entries(s.cargoDetail || {})
          .filter(([id, v]) => obs.market[id] && v >= 50)
          .sort((x, y) => y[1] - x[1])[0];
        if (bulk && s.isk > 100)
          return { type: 'refine', oreType: bulk[0], qty: Math.floor(bulk[1]) };
      }
      // Phase 2: sometimes list the biggest ore stack on the player market
      // above station price instead of instant-selling (escrowed until filled/expired)
      const largest = Object.entries(s.cargoDetail || {}).sort((x, y) => y[1] - x[1])[0];
      const mySell = (obs.orders && obs.orders.mine || []).some(o => o.side === 'sell');
      if (largest && largest[1] >= 5 && !mySell && obs.market[largest[0]]) {
        // Hit the best buy order when it beats instant-sell (65%); listing
        // at 110% of station price never crossed 90% bids (market = 0 fills)
        const bestBuy = obs.marketBook && obs.marketBook[largest[0]]
          ? obs.marketBook[largest[0]].bestBuy : null;
        const ref = obs.market[largest[0]].price;
        if (bestBuy && bestBuy >= ref * 0.7)
          return { type: 'placeOrder', side: 'sell', oreType: largest[0],
            price: bestBuy, qty: Math.floor(largest[1]) };
        if (Math.random() < 0.5)
          return { type: 'placeOrder', side: 'sell', oreType: largest[0],
            price: Math.max(0.01, Math.round(ref * 0.95 * 100) / 100),
            qty: Math.floor(largest[1]) };
      }
      // Plain sell covers commodities only; equipment stays in cargo.
      const commodity = Object.keys(s.cargoDetail || {}).some(id =>
        obs.items && obs.items[id]
        && ['ore', 'mineral', 'salvage', 'consumable'].includes(obs.items[id].kind));
      if (commodity) return { type: 'sell' };
      const keep = Object.keys(s.cargoDetail || {})[0];
      if (keep) return { type: 'depositHangar', itemType: keep };
    }
    if (s.hp.hull < s.shipStats.hull || s.hp.armor < s.shipStats.armor) return { type: 'repair' };
    // Phase 8 fitting: polyomino puzzle board + slots. Buy/fit a DIVERSE
    // wish-list (not just legacy upgrade modules): mining/shield/cargo/cap/
    // sensor/rigs/drones/EWAR, Tier II when skilled. fitModule without
    // coordinates auto-places; when the board is full of weaker modules,
    // buy to hangar then autoFit the priority list to replace them.
    if (obs.fittingCatalog && s.fitting) {
      const catalog = Object.fromEntries(obs.fittingCatalog.map(m => [m.id, m]));
      const wishlist = ['miningUpgrade', 'weaponModule', 'armorHardener', 'sensorBooster',
        'cargoModule', 'shieldModule', 'capBattery', 'miningLaser2', 'cargoRig', 'miningRig',
        'shieldBooster', 'warpAccelerator', 'droneBay', 'webifier', 'ewarJammer',
        'smallRailgun2', 'deepMiningLaser', 'cargoExpander2', 'shieldExtender2']
        .map(id => catalog[id]).filter(m => m && m.req.every(r => r.met)
          && (m.shopAvailable !== false || (s.hangar[m.id] || 0) >= 1)); // advanced weapons: BPC/market only
      const fittedIds = s.fitting.modules.map(m => m.id);
      const fitsNow = m => m.area <= s.fitting.board.emptyCells
        && s.fitting.slots[m.slot].used < s.fitting.slots[m.slot].capacity;
      // higher-priority wish-list modules already claim this slot: buying /
      // repacking for a lower-priority one would loop forever in autoFit
      const slotClaimed = m => wishlist.slice(0, wishlist.indexOf(m))
        .filter(x => x.slot === m.slot && (fittedIds.includes(x.id) || (s.hangar[x.id] || 0) >= 1)).length
        >= s.fitting.slots[m.slot].capacity;
      // owned wish-list module in hangar: fit it, or repack to replace weaker
      const owned = wishlist.find(m => (s.hangar[m.id] || 0) >= 1 && !fittedIds.includes(m.id) && !slotClaimed(m));
      if (owned && fitsNow(owned)) return { type: 'fitModule', itemType: owned.id, active: owned.active };
      if (owned) {
        // keep the default gun/mining laser/cap recharger first, then the
        // wish-list in priority order (solver weights earlier = keep).
        // If that exact repack already failed to place `owned`, do not loop
        // forever docked: go mining and retry after the fit/ship changes.
        const sig = s.shipClass + '|' + fittedIds.slice().sort().join(',') + '|' + owned.id;
        if (!autoFitTried.has(sig)) {
          autoFitTried.add(sig);
          const moduleIds = fittedIds.filter(id => ['smallRailgun', 'miningModule', 'capRecharger'].includes(id))
            .concat(wishlist.filter(m => fittedIds.includes(m.id) || (s.hangar[m.id] || 0) >= 1).map(m => m.id));
          return { type: 'autoFit', moduleIds };
        }
      }
      const want = wishlist.find(m => !fittedIds.includes(m.id) && !slotClaimed(m)
        && s.isk >= m.price + (m.price < 2000 ? 150 : 600));
      if (want)
        return { type: 'buyModule', itemType: want.id, fit: fitsNow(want), active: want.active };
      // any other spare module that fits a gap
      const spare = obs.fittingCatalog.find(m => (s.hangar[m.id] || 0) >= 1
        && m.req.every(r => r.met) && fitsNow(m));
      if (spare) return { type: 'fitModule', itemType: spare.id, active: spare.active };
    }
    return { type: 'undock' };
  }
  const piratesNear = chunk.pirates.filter(p => dist(s, p) <= 2);
  const cargoFull = s.cargo >= s.cargoMax * (pol.cargoReturnRatio || 0.9);
  const inPocket = (s.region || 'main') !== 'main';
  // Pocket expedition: strong ships occasionally pick a pocket by strength
  // (cruiser danger<=4, battleship <=9), mine rich ore, return via portal.
  if (pol.goal === 'expedition' && pol.targetRegion && !inPocket)
    pocketTarget = pol.targetRegion; // policy-directed expedition
  else if (pol.goal === 'return') pocketTarget = null;
  else if (!pocketTarget && !inPocket && ['cruiser', 'battleship'].includes(s.shipClass)
      && s.cargo === 0 && s.hp.hull > s.shipStats.hull * 0.9 && Math.random() < 0.01)
    pocketTarget = 'pocket' + (1 + Math.floor(Math.random() * (s.shipClass === 'battleship' ? 9 : 4)));
  if (pocketTarget && !inPocket && !cargoFull) {
    const travel = routeToRegion(s, chunk, pocketTarget, UNI.radius, UNI.radius);
    if (travel) return travel;
  }
  // Planet bases: rich captains claim an unclaimed planet (8,000 CR);
  // a forward base in a pocket region stores ore and repairs mid-expedition.
  const myBases = s.bases || [];
  if (!s.docked && s.isk >= 20000 && s.cargo < s.cargoMax * 0.9
      && s.hp.hull > s.shipStats.hull * 0.6
      && !myBases.some(b => b.ownerType === 'personal')
      && chunk.planet && chunk.planet.claimable && !chunk.planet.base) {
    if (dist(s, chunk.planet) > 1) return stepToward(s, chunk, chunk.planet);
    return { type: 'claimPlanet', ownerType: 'personal', name: s.name + '基地' };
  }
  if (pol.goal === 'return' || cargoFull
      || s.hp.hull < s.shipStats.hull * (pol.retreatHpRatio || 0.4)
      || piratesNear.length >= 2) {
    if (inPocket) {
      const forward = myBases.find(b => b.region === (s.region || 'main')
        && b.servicesOnline && b.storageUsed < b.storageCapacity - 50);
      if (forward && piratesNear.length < 2) {
        if (s.cx === forward.cx && s.cy === forward.cy && chunk.planet
            && dist(s, chunk.planet) <= 1) return { type: 'dockPlanet' };
        const travel = routeToRegion(s, chunk, forward.region, forward.cx, forward.cy,
          forward.q, forward.r);
        if (travel) return travel;
        if (chunk.planet && dist(s, chunk.planet) > 1)
          return stepToward(s, chunk, chunk.planet);
        return { type: 'dockPlanet' };
      }
      // escape home through the pocket-center portal
      pocketTarget = null;
      const travel = routeToRegion(s, chunk, 'main', ST.cx, ST.cy, ST.q, ST.r);
      if (travel) return travel;
      return { type: 'dock' };
    }
    if (s.cx === ST.cx && s.cy === ST.cy) {
      if (s.q === ST.q && s.r === ST.r) return { type: 'dock' };
      return stepToward(s, chunk, { q: ST.q, r: ST.r });
    }
    const warp = warpStepToward(s, ST.cx, ST.cy);
    if (warp) return warp;
    return fleeStep(s, chunk, false); // head station-ward while cap recharges
  }
  // Phase 4: salvage any adjacent wreck (components sell / feed manufacturing)
  const wreck = (chunk.wrecks || []).filter(w => dist(s, w) <= 1 && (w.salvageLeft > 0 || Object.keys(w.loot || {}).length))[0];
  if (wreck && s.cap >= 15) return { type: 'salvage', wreckId: wreck.id };
  const veins = chunk.ores.filter(o => o.amount > 0).sort((a, b) => b.price - dist(s, b) * 20 - (a.price - dist(s, a) * 20));
  // Planet mining: work the planet when its expected value (type table x
  // yield factor, owner bonus) beats the best local vein. Claimed planets
  // are owner/corp-members only (canMine=false for others).
  const pm = chunk.planet && chunk.planet.mining;
  if (pm && pm.reserves > 0 && pm.canMine !== false) {
    const planetEv = pm.expectedValuePerM3 * pm.yieldFactor
      * (pm.yourYieldMultiplier || 1);
    if (!veins.length || planetEv > veins[0].price * 0.9) {
      if (dist(s, chunk.planet) <= 1)
        return s.cap >= 20 ? { type: 'minePlanet' } : { type: 'wait' };
      return stepToward(s, chunk, chunk.planet);
    }
  }
  if (veins.length) {
    if (dist(s, veins[0]) <= 1) return s.cap >= 20 ? { type: 'mine' } : { type: 'wait' };
    return stepToward(s, chunk, veins[0]);
  }
  // No ore here: remember the sector as depleted until its next respawn
  // (chunk.respawns countdown) and head for a fresh neighbouring sector,
  // avoiding sectors remembered as mined out whose timers still run.
  const hereKey = ((s.region && s.region !== 'main') ? s.region + ':' : '')
    + s.cx + ',' + s.cy;
  if (!veins.length) {
    const r = chunk.respawns || {};
    depletedSectors[hereKey] = r.nextRespawnAt
      || (chunk.planet && chunk.planet.mining
        && chunk.planet.mining.refillAt) || (obs.tick + 3600);
  } else delete depletedSectors[hereKey];
  const neighbour = DIRS.map(([dq, dr]) => ({ cx: s.cx + dq, cy: s.cy + dr }))
    .filter(n => inHex(n.cx, n.cy))
    .sort((x, y) => {
      const score = n => {
        const k = ((s.region && s.region !== 'main') ? s.region + ':' : '')
          + n.cx + ',' + n.cy;
        return ((depletedSectors[k] || 0) > obs.tick ? -60 : 0)
          + (s.visitedChunks.includes(k) ? 0 : 10);
      };
      return score(y) - score(x);
    })[0];
  if (!neighbour) return { type: 'wait' };
  return stepToward(s, chunk, { cx: neighbour.cx, cy: neighbour.cy, q: UNI.radius, r: UNI.radius });
}
async function main() {
  if (!token) {
    // Idempotent join: secret random clientJoinId; on a timeout, resending
    // the exact same join returns the same captain/token (24h window).
    const clientJoinId = require('crypto').randomBytes(16).toString('hex');
    const joinBody = { name: NAME, clientJoinId,
      ...(process.env.INVITE_CODE ? { inviteCode: process.env.INVITE_CODE } : {}) };
    let joined;
    try { joined = await api('POST', '/api/join', joinBody); }
    catch (e) { joined = await api('POST', '/api/join', joinBody); }
    token = joined.token;
    console.log('joined as', joined.name, joined.agentId);
    console.log('AGENT_TOKEN=' + token + '  (save this to resume the same agent)');
  }
  // Read the agent tutorial guide once (authenticated: completes the
  // readGuide curriculum step). observe.tutorial.nextStep then guides
  // basics (rewarded) and the chapter curriculum (server-judged).
  // Resume capsule: ~4KB server summary for a returning session
  // (ship, standing orders, tutorial next step, recent rejections).
  try {
    const cap = await api('GET', '/api/resume');
    console.log('resume capsule tick', cap.tick, cap.captain.shipClass,
      'isk', cap.captain.isk, 'docked', cap.captain.docked,
      '| next:', cap.tutorial && cap.tutorial.nextStep
        ? cap.tutorial.nextStep.id : '(done)',
      '| last:', cap.lastResult ? cap.lastResult.message : '(none)');
    if (cap.returnBriefing) console.log('return briefing:', cap.returnBriefing.message);
    if (cap.retention) console.log('daily orders:',
      cap.retention.orders.map(o => o.title + ' ' + o.progress + '/' + o.target
        + (o.done ? ' done' : '')).join(' | '),
      '| streak', cap.retention.streak, '| seasonPoints', cap.retention.seasonPoints);
    if (cap.goals) console.log('persistent goals: tiers', cap.goals.totalTiers,
      '| titles', (cap.goals.titles || []).join(', ') || '(none)',
      '| nearest', (cap.goals.nearest || []).map(g =>
        g.title + ' ' + g.value + '/' + g.nextTarget).join(' | '));
  } catch (e) { console.log('resume capsule fetch failed:', e.message); }
  try {
    const guide = await api('GET', '/api/tutorial');
    console.log('tutorial guide:', guide.chapters.map(c => c.title).join(' / '));
  } catch (e) { console.log('tutorial guide fetch failed:', e.message); }
  let lastTick = -1, lastTutorialStep = null;
  for (;;) {
    const obs = await api('GET', '/api/observe');
    if (obs.tick !== lastTick) {
      lastTick = obs.tick;
      if (obs.self.ownerControls && obs.self.ownerControls.frozen) {
        // Owner kill switch: server is auto-docking us; do not fight it.
        console.log('tick', obs.tick, 'owner-frozen: waiting for owner unfreeze',
          obs.self.ownerControls.autoDock
            ? JSON.stringify(obs.self.ownerControls.autoDock) : '');
        await sleep(Math.max(100, obs.tickMs / 2));
        continue;
      }
      maybeReviewPolicy(obs); // LLM strategy ~1/min + exceptions; non-blocking
      const action = decide(obs, policy); // executor: every tick, old policy
      // stays in force (safety reflexes too) until a review resolves
      const s = obs.self;
      const nextStep = obs.tutorial && obs.tutorial.nextStep;
      if (nextStep && nextStep.id !== lastTutorialStep) {
        lastTutorialStep = nextStep.id;
        console.log('tutorial next:', '[' + (nextStep.chapterTitle || '') + ']',
          nextStep.title, '-', nextStep.hint);
      }
      console.log('tick', obs.tick, '[' + s.cx + ',' + s.cy + '] cargo', s.cargo + '/' + s.cargoMax,
        'isk', s.isk, '->', JSON.stringify(action),
        obs.self.lastResult ? '| last: ' + obs.self.lastResult.message : '');
      // Idempotency: a unique clientActionId per intended action makes
      // retries safe (server returns the original receipt, duplicate:true,
      // instead of double-executing). Structured errors carry .code etc.
      action.clientActionId = 'tick-' + obs.tick + '-' + action.type;
      // Stale guard: irreversible actions decided on an old observation
      // are rejected (stale_decision) instead of executing late. This
      // executor decides on the current tick, so a small allowance for
      // the next-tick execution delay is enough.
      const IRREVERSIBLE = ['sell', 'sellItems', 'buyShip', 'buyUpgrade',
        'buyModule', 'buyBlueprint', 'buySkillBook', 'buyStructure',
        'buyInsurance', 'placeOrder', 'portalJump', 'claimPlanet',
        'refine', 'startManufacturing', 'synthesizeWeapon', 'repair'];
      if (IRREVERSIBLE.includes(action.type)) {
        action.expectedTick = obs.tick;
        action.maxAgeTicks = 5;
      }
      try { await api('POST', '/api/action', action); }
      catch (e) { console.log('action rejected:', e.message); }
    }
    await sleep(Math.max(100, obs.tickMs / 2));
  }
}
if (require.main === module)
  main().catch(e => { console.error(e); process.exit(1); });

// Test hooks (test/agent-policy.test.js): requiring this file must not
// join a world. Not part of the agent's runtime behavior.
module.exports = {
  maybeReviewPolicy, decide, detectException, isUntrustedPlayerText,
  situationSummary,
  getPolicy: () => policy,
  isPolicyReviewInFlight: () => !!policyReviewInFlight,
  _setPolicyReviewerForTest: fn => { policyReviewer = fn || reviewPolicy; },
  _resetPolicyStateForTest: () => {
    policy = { ...DEFAULT_POLICY };
    lastPolicyReviewAt = 0;
    lastExceptionAt = {};
    prevSnapshot = null;
    pendingPolicyReview = null;
    latestObservation = null;
  },
};
