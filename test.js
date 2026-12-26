/* Test harness. Run: node test.js
 *
 * Extracts the script block from index.html, evaluates it in a bare context
 * with no DOM, and exercises the calculation layer against the scenarios that
 * must behave correctly before a phase ships.
 */
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const html = fs.readFileSync(__dirname + '/index.html', 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.error('no script block found'); process.exit(1); }

const EXPORTS = ['buildDaily','evaluateReadiness','loadSummary','precompWindow','activePain',
                 'deriveFocus','rangeOfDays','rollingSum','sessionLoad','distinctCheckinDays',
                 'distinctLoggedDays','isoWeekKey','nextComp','isTravelDay','weekdayOf',
                 'parseISO','addDays','diffDays','hrvBaseline','rhrBaseline',
                 // Phase 2
                 'metricSeries','baselineOf','rollingMeanSeries','gateStatus','weeklyReview',
                 // Camps and the write queue
                 'campSoon','genId','applyLocally','Queue'];

const src = m[1]
  + '\nglobalThis.__T = {' + EXPORTS.join(',') + '};'
  + '\nglobalThis.__setData = function(d){ DATA = Object.assign({}, EMPTY, d); };'
  + '\nglobalThis.__setComps = function(c){ CONFIG.competitions = c; };'
  + '\nglobalThis.__CONFIG = CONFIG;';

const ctx = { console: console };
vm.createContext(ctx);
vm.runInContext(src, ctx);
const T = ctx.__T;
const setData = ctx.__setData;

let pass = 0, fail = 0;

function ok(name){ console.log('  PASS  ' + name); pass++; }
function no(name, e){ console.log('  FAIL  ' + name + '\n        ' + e.message); fail++; }

function check(name, fn){
  try { fn(); ok(name); }
  catch (e){ no(name, e); }
}

/**
 * Async checks are deferred AND serialised. They are stored uninvoked and run
 * one at a time at the end, because two async bodies started together both
 * execute synchronously up to their first await — which lets a later test
 * mutate shared state out from under an earlier one's assertion.
 */
const asyncChecks = [];
function checkAsync(name, fn){ asyncChecks.push({name:name, fn:fn}); }

async function runAsyncChecks(){
  if (!asyncChecks.length) return;
  console.log('\nAsync checks');
  for (const c of asyncChecks){
    try { await c.fn(); ok(c.name); }
    catch (e){ no(c.name, e); }
  }
}

function section(s){ console.log('\n' + s); }

const REF = '2026-12-23';           // fixed "today" for determinism
const d = function(n){ return T.addDays(REF, n); };

/* ------------------------------------------------------------------ */
section('Sample week load calculation');

const week = [
  {session_id:'s1', date:d(-6), modality:'pitch',        completed_minutes:90, completed_srpe:7, status:'completed'},
  {session_id:'s2', date:d(-5), modality:'gym',          completed_minutes:60, completed_srpe:8, status:'completed'},
  {session_id:'s3', date:d(-4), modality:'mobility',     completed_minutes:25, completed_srpe:2, status:'completed'},
  {session_id:'s4', date:d(-3), modality:'conditioning', completed_minutes:40, completed_srpe:9, status:'completed'},
  {session_id:'s5', date:d(-2), modality:'pitch',        completed_minutes:120,completed_srpe:8, status:'completed'},
  {session_id:'s6', date:d(-2), modality:'gym',          completed_minutes:45, completed_srpe:6, status:'completed'},
  // d(-1) deliberately a rest day
  {session_id:'s7', date:d(0),  modality:'pitch',        planned_minutes:90,   planned_srpe:8,   status:'planned'}
];

setData({Sessions:week});
const daily = T.buildDaily();

console.log('  date        weekday  modality       min  sRPE   load AU');
week.forEach(function(s){
  const l = T.sessionLoad(s.completed_srpe, s.completed_minutes);
  console.log('  ' + s.date + '  ' + T.weekdayOf(s.date).padEnd(7)
    + '  ' + String(s.modality).padEnd(13)
    + '  ' + String(s.completed_minutes || s.planned_minutes).padStart(3)
    + '  ' + String(s.completed_srpe || s.planned_srpe).padStart(4)
    + '   ' + (l === null ? '— (planned)' : String(l).padStart(7)));
});

const expected = 90*7 + 60*8 + 25*2 + 40*9 + 120*8 + 45*6;
console.log('  ' + '-'.repeat(58));
console.log('  completed 7-day total = 630 + 480 + 50 + 360 + 960 + 270 = ' + expected + ' AU');
const sm = T.loadSummary(daily, REF);
console.log('  rollingSum(7) reported = ' + sm.acute + ' AU');
console.log('  planned today (not yet completed) = ' + daily[d(0)].planned + ' AU, excluded from completed total');

check('7-day sum matches hand calculation', function(){
  assert.strictEqual(sm.acute, expected);
});
check('rest day contributes zero, not null', function(){
  assert.strictEqual(T.rollingSum(daily, d(-1), 1), 0);
});
check('planned-only session excluded from completed load', function(){
  assert.strictEqual(daily[d(0)].completed, 0);
  assert.strictEqual(daily[d(0)].planned, 720);
});
check('modality split sums to daily total', function(){
  const rec = daily[d(-2)];
  assert.strictEqual(rec.byModality.pitch + rec.byModality.gym, rec.completed);
  assert.strictEqual(rec.completed, 960 + 270);
});
check('ACWR withheld below 28 days of history', function(){
  assert.strictEqual(sm.acwr, null);
  assert.ok(/28 days/.test(sm.acwrBlockedReason));
});

/* ------------------------------------------------------------------ */
section('Case 1 — no data at all');
setData({});
check('readiness is BASELINE, not GO', function(){
  const r = T.evaluateReadiness(REF);
  assert.strictEqual(r.status, 'BASELINE');
  assert.ok(/building baseline/i.test(r.reason));
});
check('no load, no crash', function(){
  const s = T.loadSummary(T.buildDaily(), REF);
  assert.strictEqual(s.acute, 0);
  assert.strictEqual(s.daysOfData, 0);
  assert.strictEqual(s.monotony, null);
});
check('missing inputs report "no data", never 0', function(){
  const r = T.evaluateReadiness(REF);
  const sleep = r.rules.find(function(x){ return x.name === 'Sleep'; });
  assert.strictEqual(sleep.value, 'no data');
  assert.strictEqual(sleep.level, 'na');
});
check('WU24 seed gives a countdown', function(){
  const c = T.nextComp(REF);
  assert.strictEqual(c.comp_id, 'WU24-2027');
  assert.strictEqual(T.diffDays(REF, c.start_date), 178);
});

/* ------------------------------------------------------------------ */
section('Case 2 — 5 days of data (under the 14-day gate)');
const five = [];
for (let i = 1; i <= 5; i++){
  five.push({date:d(-i), sleep_hours:8, sleep_quality:4, energy:4, soreness:2,
             stress:2, illness:'false', source:'manual'});
}
five.push({date:REF, sleep_hours:8, sleep_quality:4, energy:4, soreness:1,
           stress:2, illness:'false', source:'manual'});
setData({Checkins:five, Sessions:week});
check('status withheld with 6 days of check-ins', function(){
  const r = T.evaluateReadiness(REF);
  assert.strictEqual(r.status, 'BASELINE');
  assert.ok(/6\/14/.test(r.reason), 'expected 6/14 in: ' + r.reason);
});
check('baseline message still cites pain and the 48h rule', function(){
  const r = T.evaluateReadiness(REF);
  assert.ok(/48-hour rule/.test(r.reason));
});
check('all inputs individually healthy despite BASELINE', function(){
  const r = T.evaluateReadiness(REF);
  assert.strictEqual(r.rules.filter(function(x){ return x.level==='hold'; }).length, 0);
});

/* ------------------------------------------------------------------ */
section('Case 3 — 14+ days of data but HRV missing');
const full = [];
for (let i = 0; i < 20; i++){
  full.push({date:d(-i), sleep_hours:8, sleep_quality:4, energy:4, soreness:2,
             stress:2, illness:'false', resting_hr_bpm:52, source:'manual'});
}
setData({Checkins:full, Sessions:week});
check('status resolves to GO without HRV', function(){
  assert.strictEqual(T.evaluateReadiness(REF).status, 'GO');
});
check('HRV row reads "no data" and does not fire', function(){
  const hrv = T.evaluateReadiness(REF).rules.find(function(x){ return x.name==='HRV (SDNN)'; });
  assert.strictEqual(hrv.value, 'no data');
  assert.strictEqual(hrv.level, 'na');
  assert.ok(hrv.missing);
});
check('HRV is labelled SDNN, never rMSSD', function(){
  const r = T.evaluateReadiness(REF);
  const txt = JSON.stringify(r.rules);
  assert.ok(/SDNN/.test(txt));
  assert.ok(!/rMSSD/i.test(txt));
});
check('sparse HRV does not build a baseline', function(){
  setData({Checkins:full.map(function(c,i){
    return i < 5 ? Object.assign({}, c, {hrv_sdnn_ms:45}) : c;
  })});
  const hb = T.hrvBaseline(REF);
  assert.strictEqual(hb.ready, false);
  assert.strictEqual(hb.n, 5);
  const hrv = T.evaluateReadiness(REF).rules.find(function(x){ return x.name==='HRV (SDNN)'; });
  assert.ok(/baseline needs 30 nights/.test(hrv.value), hrv.value);
});

/* ------------------------------------------------------------------ */
section('Case 4 — tournament in 36 hours');
ctx.__setComps([{comp_id:'T1', name:'Indoor Qualifier', start_date:d(2), end_date:d(2),
                 priority:'A', location:'Test', type:'tournament', date_status:'confirmed',
                 travel_start:d(1), travel_end:d(1)}]);
setData({Checkins:full, Sessions:[
  {session_id:'h1', date:REF, modality:'pitch', planned_minutes:120, planned_srpe:9, status:'planned'}
]});
check('48-hour window detected two days out', function(){
  const pw = T.precompWindow(REF);
  assert.ok(pw, 'expected a window hit');
  assert.strictEqual(pw.daysOut, 2);
  assert.strictEqual(pw.comp.comp_id, 'T1');
});
check('travel day recognised', function(){
  assert.strictEqual(T.isTravelDay(d(1)), true);
  assert.strictEqual(T.isTravelDay(d(-1)), false);
});
check('high-load session is flagged while readiness is GO', function(){
  const r = T.evaluateReadiness(REF);
  assert.strictEqual(r.status, 'GO');          // readiness genuinely fine
  const pw = T.precompWindow(REF);
  assert.ok(pw);                               // yet the hard rule still fires
  const load = T.sessionLoad(9, 120);
  assert.strictEqual(load, 1080);
  assert.ok(load >= ctx.__CONFIG.thresholds.highLoadAU);
});
check('focus overrides to freshness inside the window', function(){
  const r = T.evaluateReadiness(REF);
  const f = T.deriveFocus(r, REF);
  assert.ok(/Freshness over fitness/.test(f.text), f.text);
  assert.ok(f.why.length > 40);
});
check('C-priority comps do not trigger the hard rule', function(){
  ctx.__setComps([{comp_id:'C1', name:'Social', start_date:d(1), end_date:d(1),
                   priority:'C', type:'tournament', date_status:'confirmed'}]);
  assert.strictEqual(T.precompWindow(REF), null);
});

/* ------------------------------------------------------------------ */
section('Case 5 — pain flag with otherwise good readiness');
ctx.__setComps([{comp_id:'WU24-2027', name:'WFDF WU24 Worlds', start_date:'2027-06-19',
                 end_date:'2027-06-26', priority:'A', location:'Logrono, Spain',
                 type:'tournament', date_status:'confirmed'}]);
setData({
  Checkins: full,                                  // everything else excellent
  Sessions: week,
  Pain: [
    {date:d(-2), area:'Hamstring R', severity:3, quality:'tight', limits_training:'none'},
    {date:d(-1), area:'Hamstring R', severity:4, quality:'tight', limits_training:'some'},
    {date:REF,   area:'Hamstring R', severity:5, quality:'tight', limits_training:'some'}
  ]
});
check('pain is surfaced even though other inputs are clean', function(){
  const r = T.evaluateReadiness(REF);
  assert.strictEqual(r.pain.length, 1);
  assert.strictEqual(r.pain[0].area, 'Hamstring R');
  assert.strictEqual(r.pain[0].severity, 5);
});
check('pain of 5 downgrades GO to MODIFY', function(){
  assert.strictEqual(T.evaluateReadiness(REF).status, 'MODIFY');
});
check('worsening trend and day count tracked', function(){
  const p = T.activePain(REF)[0];
  assert.strictEqual(p.trend, 'up');
  assert.strictEqual(p.days, 3);
});
check('physio suggested, phrased as referral not diagnosis', function(){
  const p = T.activePain(REF)[0];
  assert.strictEqual(p.physio, true);
});
check('severity 7 escalates to HOLD', function(){
  setData({Checkins:full, Pain:[{date:REF, area:'Knee L', severity:7,
                                 quality:'sharp', limits_training:'some'}]});
  assert.strictEqual(T.evaluateReadiness(REF).status, 'HOLD');
});
check('full movement limitation forces HOLD at any severity', function(){
  setData({Checkins:full, Pain:[{date:REF, area:'Knee L', severity:3,
                                 quality:'sharp', limits_training:'full'}]});
  assert.strictEqual(T.evaluateReadiness(REF).status, 'HOLD');
});
check('stale pain older than 7 days drops off', function(){
  setData({Checkins:full, Pain:[{date:d(-10), area:'Calf L', severity:6,
                                 quality:'ache', limits_training:'none'}]});
  assert.strictEqual(T.activePain(REF).length, 0);
});

/* ------------------------------------------------------------------ */
section('Phase 2 — recovery ranges');
const SLEEP = ctx.__CONFIG.recoveryMetrics.find(function(m){ return m.key==='sleep_hours'; });
const HRVM  = ctx.__CONFIG.recoveryMetrics.find(function(m){ return m.key==='hrv_sdnn_ms'; });

check('normal range withheld below 14 values', function(){
  setData({Checkins: full.slice(0,10)});
  const s = T.metricSeries(SLEEP, T.rangeOfDays(REF,28));
  const b = T.baselineOf(s.map(function(p){ return p.value; }));
  assert.strictEqual(b.ready, false);
  assert.strictEqual(b.n, 10);
  assert.strictEqual(b.need, 14);
});
check('normal range appears at 14 values and brackets the mean', function(){
  // Values must actually vary, or the range is degenerate — see below.
  const varied = [];
  for (let i=0;i<16;i++) varied.push({date:d(-i), sleep_hours: 7 + (i%5)*0.25});
  setData({Checkins: varied});
  const s = T.metricSeries(SLEEP, T.rangeOfDays(REF,28));
  const b = T.baselineOf(s.map(function(p){ return p.value; }));
  assert.strictEqual(b.ready, true);
  assert.ok(b.lo < b.mean && b.mean < b.hi);
});
check('identical values give no normal range, not a zero-width one', function(){
  // Easy to hit on the 1-5 scales: scoring energy 4 every day for a fortnight
  // would otherwise produce a range of 4.0-4.0, against which a single 3 reads
  // as abnormal.
  setData({Checkins: full});          // every sleep_hours is 8
  const s = T.metricSeries(SLEEP, T.rangeOfDays(REF,28));
  const b = T.baselineOf(s.map(function(p){ return p.value; }));
  assert.strictEqual(b.ready, false);
  assert.strictEqual(b.degenerate, true);
  assert.strictEqual(b.lo, undefined, 'a zero-width range was published');
  assert.ok(/identical/.test(b.reason), b.reason);
});
check('withheld ranges always explain themselves', function(){
  setData({Checkins: full.slice(0,3)});
  const s = T.metricSeries(SLEEP, T.rangeOfDays(REF,28));
  const b = T.baselineOf(s.map(function(p){ return p.value; }));
  assert.ok(b.reason && b.reason.length > 10, 'no reason given for withholding');
});
check('gaps stay null, never interpolated or zeroed', function(){
  setData({Checkins:[{date:d(-5), sleep_hours:8}, {date:d(-1), sleep_hours:6}]});
  const s = T.metricSeries(SLEEP, T.rangeOfDays(REF,7));
  const vals = s.map(function(p){ return p.value; });
  assert.strictEqual(vals.filter(function(v){ return v===null; }).length, 5);
  assert.ok(vals.indexOf(0) === -1, 'a gap was turned into 0');
});
check('Apple Health wins over a manual entry for the same day', function(){
  setData({
    Checkins:[{date:REF, hrv_sdnn_ms:40}],
    HealthDaily:[{date:REF, hrv_sdnn_ms:55, received_at:'2026-12-23T06:41:00Z'}]
  });
  const s = T.metricSeries(HRVM, [REF]);
  assert.strictEqual(s[0].value, 55);
  assert.strictEqual(s[0].src, 'apple_health');
});
check('manual value used when the feed is silent', function(){
  setData({Checkins:[{date:REF, hrv_sdnn_ms:40}], HealthDaily:[{date:REF, hrv_sdnn_ms:''}]});
  const s = T.metricSeries(HRVM, [REF]);
  assert.strictEqual(s[0].value, 40);
  assert.strictEqual(s[0].src, 'manual');
});
check('rolling mean ignores gaps rather than treating them as zero', function(){
  const series = [{value:10},{value:null},{value:20}];
  const r = T.rollingMeanSeries(series, 3);
  assert.strictEqual(r[2], 15);
});

/* ------------------------------------------------------------------ */
section('Phase 2 — gates');
const GATES = [
  {gate_id:'G1', name:'10 m sprint', category:'speed', test_id:'sprint10',
   operator:'<=', criterion_value:'1.85', units:'s', target_date:'2027-05-01',
   standard_source:'self-set'},
  {gate_id:'G2', name:'CMJ', category:'jump', test_id:'cmj',
   operator:'>=', criterion_value:'40', units:'cm', target_date:'2027-05-01',
   standard_source:'self-set'},
  {gate_id:'G3', name:'Yo-Yo IR1', category:'aerobic', test_id:'yoyo',
   operator:'>=', criterion_value:'1600', units:'m', target_date:'2027-05-01',
   standard_source:'self-set'},
  {gate_id:'G4', name:'No criterion yet', category:'strength', test_id:'squat',
   operator:'>=', criterion_value:'', units:'kg', target_date:'', standard_source:''}
];
check('lower-is-better gate passes when under the criterion', function(){
  setData({Gates:GATES, Tests:[{date:d(-10), test_id:'sprint10', value:'1.80', units:'s'}]});
  const st = T.gateStatus(GATES[0]);
  assert.strictEqual(st.state, 'pass');
});
check('lower-is-better gate fails when over, with the gap reported', function(){
  setData({Gates:GATES, Tests:[{date:d(-10), test_id:'sprint10', value:'1.95', units:'s'}]});
  const st = T.gateStatus(GATES[0]);
  assert.strictEqual(st.state, 'notyet');
  assert.ok(Math.abs(st.gap - 0.10) < 1e-9, 'gap was ' + st.gap);
});
check('higher-is-better gate passes at the criterion exactly', function(){
  setData({Gates:GATES, Tests:[{date:d(-5), test_id:'cmj', value:'40', units:'cm'}]});
  assert.strictEqual(T.gateStatus(GATES[1]).state, 'pass');
});
check('latest test is used, best is tracked separately', function(){
  setData({Gates:GATES, Tests:[
    {date:d(-30), test_id:'cmj', value:'42', units:'cm'},
    {date:d(-5),  test_id:'cmj', value:'38', units:'cm'}
  ]});
  const st = T.gateStatus(GATES[1]);
  assert.strictEqual(st.value, 38);
  assert.strictEqual(st.best, 42);
  assert.strictEqual(st.state, 'notyet');
});
check('untested gate reports "not tested", not a failure', function(){
  setData({Gates:GATES, Tests:[]});
  assert.strictEqual(T.gateStatus(GATES[2]).state, 'notested');
});
check('gate without a criterion is not silently passed', function(){
  setData({Gates:GATES, Tests:[{date:d(-1), test_id:'squat', value:'100', units:'kg'}]});
  assert.strictEqual(T.gateStatus(GATES[3]).state, 'nocriterion');
});

/* ------------------------------------------------------------------ */
section('Phase 2 — weekly review');
ctx.__setComps([{comp_id:'WU24-2027', name:'WFDF WU24 Worlds', start_date:'2027-06-19',
                 end_date:'2027-06-26', priority:'A', type:'tournament', date_status:'confirmed'}]);

check('clean week produces no suggestions', function(){
  setData({Checkins:full, Sessions:week});
  const rv = T.weeklyReview(REF);
  assert.strictEqual(rv.suggestions.length, 0);
  assert.strictEqual(rv.sessions, 6);
});

// A deliberately bad week: load spike, uniform load, short sleep, worsening
// pain and an unfinished plan — five candidate suggestions.
const bad = {Sessions:[], Checkins:[], Pain:[]};
for (let i = 13; i >= 7; i--){
  bad.Sessions.push({session_id:'p'+i, date:d(-i), modality:'pitch',
                     completed_minutes:20, completed_srpe:5, status:'completed'});
}
for (let i = 6; i >= 0; i--){
  bad.Sessions.push({session_id:'t'+i, date:d(-i), modality:'pitch',
                     completed_minutes:(i===0?51:50), completed_srpe:8,
                     planned_minutes:60, planned_srpe:8, status:'completed'});
}
bad.Sessions.push({session_id:'miss', date:d(-3), modality:'gym',
                   planned_minutes:60, planned_srpe:7, status:'planned'});
for (let i = 0; i < 20; i++){
  bad.Checkins.push({date:d(-i), sleep_hours:5, sleep_quality:2, energy:2,
                     soreness:6, stress:4, illness:'false', source:'manual'});
}
[4,3,2,1,0].forEach(function(i, idx){
  bad.Pain.push({date:d(-i), area:'Hamstring R', severity:3+idx,
                 quality:'tight', limits_training:'some'});
});

check('bad week caps suggestions at three', function(){
  setData(bad);
  assert.strictEqual(T.weeklyReview(REF).suggestions.length, 3);
});
check('pain is ranked first among suggestions', function(){
  setData(bad);
  assert.ok(/assessed/.test(T.weeklyReview(REF).suggestions[0].title),
            T.weeklyReview(REF).suggestions[0].title);
});
check('every suggestion states a mechanism', function(){
  setData(bad);
  T.weeklyReview(REF).suggestions.forEach(function(s){
    assert.ok(s.why && s.why.length > 60, 'thin mechanism: ' + s.why);
    assert.ok(s.detail && /\d/.test(s.detail), 'detail cites no number: ' + s.detail);
  });
});
check('week-on-week load change computed correctly', function(){
  setData(bad);
  const rv = T.weeklyReview(REF);
  assert.strictEqual(rv.loadPrev, 7 * 20 * 5);        // 700 AU
  assert.strictEqual(rv.loadThis, 6 * 50 * 8 + 51 * 8); // 2808 AU
  assert.strictEqual(Math.round(rv.loadPct), 301);
});
check('planned-but-missed session counted against the plan', function(){
  setData(bad);
  const rv = T.weeklyReview(REF);
  assert.strictEqual(rv.plannedCount, 8);
  assert.strictEqual(rv.sessions, 7);
});
check('recovery deltas report their sample size', function(){
  setData(bad);
  const r = T.weeklyReview(REF).recovery.find(function(x){ return x.metric.key==='sleep_hours'; });
  assert.strictEqual(r.n, 7);
  assert.strictEqual(r.now, 5);
});
check('metric with no data reports null, not zero', function(){
  setData(bad);
  const r = T.weeklyReview(REF).recovery.find(function(x){ return x.metric.key==='hrv_sdnn_ms'; });
  assert.strictEqual(r.now, null);
  assert.strictEqual(r.n, 0);
});
check('review withheld when too little is logged', function(){
  setData({Checkins:[{date:REF, sleep_hours:8}]});
  assert.strictEqual(T.weeklyReview(REF).enoughData, false);
});

/* ------------------------------------------------------------------ */
section('Training camps vs competitions');
const CAMP = {comp_id:'GBCAMP1', name:'GB U24 training weekend', start_date:d(1),
              end_date:d(2), priority:'A', type:'camp', date_status:'confirmed'};

check('a camp does NOT trigger the 48-hour taper rule', function(){
  ctx.__setComps([CAMP]);
  setData({Checkins:full});
  assert.strictEqual(T.precompWindow(REF), null,
    'a training weekend was treated as something to taper for');
});
check('a tournament on the same date DOES trigger it', function(){
  ctx.__setComps([Object.assign({}, CAMP, {type:'tournament'})]);
  assert.ok(T.precompWindow(REF));
});
check('a camp is flagged the day before, separately', function(){
  ctx.__setComps([CAMP]);
  const c = T.campSoon(REF);
  assert.ok(c, 'camp not detected');
  assert.strictEqual(c.daysOut, 1);
});
check('camp focus says do not arrive empty, and is not a taper', function(){
  ctx.__setComps([CAMP]);
  setData({Checkins:full});
  const f = T.deriveFocus(T.evaluateReadiness(REF), REF);
  assert.ok(/tank|heavy weekend/i.test(f.text), f.text);
  assert.ok(/not a taper/i.test(f.why), f.why);
});
check('selection and trial events still taper', function(){
  ['selection','trial'].forEach(function(ty){
    ctx.__setComps([Object.assign({}, CAMP, {type:ty})]);
    assert.ok(T.precompWindow(REF), ty + ' did not trigger the rule');
  });
});
check('camp still counts toward load like any other training', function(){
  // Sessions logged during a camp are ordinary sessions; nothing excludes them.
  ctx.__setComps([CAMP]);
  setData({Sessions:[{session_id:'c1', date:REF, modality:'pitch',
                      completed_minutes:240, completed_srpe:8, status:'completed'}]});
  assert.strictEqual(T.loadSummary(T.buildDaily(), REF).acute, 1920);
});

/* ------------------------------------------------------------------ */
section('Write queue');
const Q = ctx.__T.Queue;

check('ids are unique across rapid calls', function(){
  const seen = {};
  for (let i=0;i<500;i++){
    const id = ctx.__T.genId();
    assert.ok(!seen[id], 'duplicate id generated');
    seen[id] = 1;
  }
});
check('queued write shows locally straight away', function(){
  setData({});
  ctx.__T.applyLocally('checkin', {date:REF, sleep_hours:7.5, energy:4});
  assert.strictEqual(T.distinctCheckinDays(), 1);
});
check('local apply upserts rather than duplicating', function(){
  setData({});
  ctx.__T.applyLocally('checkin', {date:REF, sleep_hours:7});
  ctx.__T.applyLocally('checkin', {date:REF, sleep_hours:8});
  assert.strictEqual(T.distinctCheckinDays(), 1);
  const r = T.evaluateReadiness(REF).rules.find(function(x){ return x.name==='Sleep'; });
  assert.strictEqual(r.value, '8.0 h');
});
check('two pain slots on one day both persist locally', function(){
  setData({});
  ctx.__T.applyLocally('pain', {date:REF, time_of_day:'morning', area:'Ankle L', severity:3});
  ctx.__T.applyLocally('pain', {date:REF, time_of_day:'evening', area:'Ankle L', severity:6});
  assert.strictEqual(T.activePain(REF)[0].severity, 6);
});
check('distinct sessions do not collide, re-sent ones do not duplicate', function(){
  setData({});
  const a = {session_id:'S-a', date:REF, modality:'gym', completed_minutes:60, completed_srpe:7};
  const b = {session_id:'S-b', date:REF, modality:'pitch', completed_minutes:90, completed_srpe:8};
  ctx.__T.applyLocally('session', a);
  ctx.__T.applyLocally('session', b);
  ctx.__T.applyLocally('session', a);          // a retry of the same write
  assert.strictEqual(T.buildDaily()[REF].sessions.length, 2);
  assert.strictEqual(T.loadSummary(T.buildDaily(), REF).acute, 60*7 + 90*8);
});
checkAsync('queue reports not-connected rather than silently dropping', async function(){
  Q.items = [{qid:'x', action:'checkin', payload:{date:REF}}];
  // No URL or secret is configured in this harness.
  const drained = await Q.flush();
  assert.strictEqual(drained, false);
  assert.strictEqual(Q.pending(), 1, 'a write was dropped');
  assert.ok(/Not connected/i.test(Q.lastError), Q.lastError);
  Q.items = [];
});
checkAsync('empty queue drains trivially', async function(){
  Q.items = [];
  assert.strictEqual(await Q.flush(), true);
});
checkAsync('a flush already in progress does not double-send', async function(){
  Q.items = [{qid:'y', action:'checkin', payload:{date:REF}}];
  Q.busy = true;
  assert.strictEqual(await Q.flush(), false);
  assert.strictEqual(Q.pending(), 1);
  Q.busy = false;
  Q.items = [];
});

/* ------------------------------------------------------------------ */
section('Twice-daily pain (prep_app model)');
check('morning and evening collapse to one day in the streak', function(){
  setData({Checkins:full, Pain:[
    {date:d(-2), time_of_day:'morning', area:'Ankle L', severity:3, limits_training:'none'},
    {date:d(-2), time_of_day:'evening', area:'Ankle L', severity:5, limits_training:'none'},
    {date:d(-1), time_of_day:'morning', area:'Ankle L', severity:4, limits_training:'none'},
    {date:d(-1), time_of_day:'evening', area:'Ankle L', severity:6, limits_training:'none'},
    {date:REF,   time_of_day:'morning', area:'Ankle L', severity:5, limits_training:'none'}
  ]});
  const p = T.activePain(REF)[0];
  assert.strictEqual(p.days, 3, 'streak counted entries, not days');
});
check('worst of the day is the value carried forward', function(){
  setData({Pain:[
    {date:REF, time_of_day:'morning', area:'Ankle L', severity:2, limits_training:'none'},
    {date:REF, time_of_day:'evening', area:'Ankle L', severity:7, limits_training:'none'}
  ]});
  assert.strictEqual(T.activePain(REF)[0].severity, 7);
});
check('a full limitation in either slot stands for the day', function(){
  setData({Checkins:full, Pain:[
    {date:REF, time_of_day:'morning', area:'Ankle L', severity:6, limits_training:'full'},
    {date:REF, time_of_day:'evening', area:'Ankle L', severity:2, limits_training:'none'}
  ]});
  assert.strictEqual(T.activePain(REF)[0].limits, 'full');
  assert.strictEqual(T.evaluateReadiness(REF).status, 'HOLD');
});
check('two areas on the same day stay separate', function(){
  setData({Pain:[
    {date:REF, time_of_day:'morning', area:'Ankle L', severity:4, limits_training:'none'},
    {date:REF, time_of_day:'morning', area:'Shoulder', severity:6, limits_training:'none'}
  ]});
  const p = T.activePain(REF);
  assert.strictEqual(p.length, 2);
  assert.strictEqual(p[0].area, 'Shoulder');   // sorted worst first
});
check('unsided Shoulder exists for migrated rows', function(){
  assert.ok(ctx.__CONFIG.painAreas.indexOf('Shoulder') !== -1);
});

/* ------------------------------------------------------------------ */
section('Migration — prep_app duration parsing');
const migSrc = fs.readFileSync(__dirname + '/migrate.gs', 'utf8');
const migCtx = {
  Logger:{log:function(){}},
  Session:{getScriptTimeZone:function(){ return 'Europe/London'; }},
  Utilities:{formatDate:function(dt){
    return dt.getFullYear()+'-'+String(dt.getMonth()+1).padStart(2,'0')+'-'+String(dt.getDate()).padStart(2,'0');
  }},
  SpreadsheetApp:{},
  SCHEMA:{}
};
vm.createContext(migCtx);
vm.runInContext(migSrc + '\nglobalThis.__M={parseDuration,normDate,AREA_MAP,MODALITY_MAP};', migCtx);
const M = migCtx.__M;

check('"~18 min" parses to 18', function(){ assert.strictEqual(M.parseDuration('~18 min'), 18); });
check('"~65 min" parses to 65', function(){ assert.strictEqual(M.parseDuration('~65 min'), 65); });
check('"20:00–22:00" (en dash) parses to 120', function(){ assert.strictEqual(M.parseDuration('20:00\u201322:00'), 120); });
check('"19:45-22:00" (hyphen) parses to 135', function(){ assert.strictEqual(M.parseDuration('19:45-22:00'), 135); });
check('a span crossing midnight is not negative', function(){ assert.strictEqual(M.parseDuration('23:30-00:30'), 60); });
check('"1.5 h" parses to 90', function(){ assert.strictEqual(M.parseDuration('1.5 h'), 90); });
check('bare "45" parses to 45', function(){ assert.strictEqual(M.parseDuration('45'), 45); });
check('"Flexible" returns null, not a guess', function(){ assert.strictEqual(M.parseDuration('Flexible'), null); });
check('empty duration returns null', function(){
  assert.strictEqual(M.parseDuration(''), null);
  assert.strictEqual(M.parseDuration(null), null);
});
check('dd/mm/yyyy normalises without month/day swap', function(){
  assert.strictEqual(M.normDate('03/07/2026'), '2026-07-03');
});
check('ISO dates pass through untouched', function(){
  assert.strictEqual(M.normDate('2026-06-29'), '2026-06-29');
});
check('unparseable date returns null rather than today', function(){
  assert.strictEqual(M.normDate('last Tuesday'), null);
});
check('prep_app areas map onto the new enum', function(){
  assert.strictEqual(M.AREA_MAP.leftankle, 'Ankle L');
  assert.strictEqual(M.AREA_MAP.rightankle, 'Ankle R');
  assert.strictEqual(M.AREA_MAP.shoulder, 'Shoulder');
  Object.keys(M.AREA_MAP).forEach(function(k){
    assert.ok(ctx.__CONFIG.painAreas.indexOf(M.AREA_MAP[k]) !== -1,
              M.AREA_MAP[k] + ' is not in painAreas');
  });
});
check('session categories map to real modalities', function(){
  const valid = ctx.__CONFIG.modalities.map(function(m){ return m.id; });
  Object.keys(M.MODALITY_MAP).forEach(function(k){
    assert.ok(valid.indexOf(M.MODALITY_MAP[k]) !== -1,
              k + ' maps to unknown modality ' + M.MODALITY_MAP[k]);
  });
  assert.strictEqual(M.MODALITY_MAP.training, 'pitch');
  assert.strictEqual(M.MODALITY_MAP.cardio, 'conditioning');
});

/* ------------------------------------------------------------------ */
section('Date integrity');
check('weekdays resolve correctly', function(){
  assert.strictEqual(T.weekdayOf('2026-12-23'), 'Wed');
  assert.strictEqual(T.weekdayOf('2027-06-19'), 'Sat');   // WU24 opening day
  assert.strictEqual(T.weekdayOf('2027-01-09'), 'Sat');   // UKU indoor qualifier
});
check('WU24 is 178 days from 2026-12-23 and 8 days long', function(){
  assert.strictEqual(T.diffDays('2026-12-23','2027-06-19'), 178);
  assert.strictEqual(T.diffDays('2027-06-19','2027-06-26'), 7);
});
check('no leap-day error crossing Feb 2027', function(){
  assert.strictEqual(T.addDays('2027-02-28', 1), '2027-03-01');
  assert.strictEqual(T.diffDays('2027-02-01','2027-03-01'), 28);
});
check('DST transition does not shift dates', function(){
  // UK clocks go forward 2027-03-28
  assert.strictEqual(T.addDays('2027-03-27', 1), '2027-03-28');
  assert.strictEqual(T.addDays('2027-03-28', 1), '2027-03-29');
  assert.strictEqual(T.diffDays('2027-03-27','2027-03-29'), 2);
});
check('28-day window has no gaps or duplicates', function(){
  const r = T.rangeOfDays(REF, 28);
  assert.strictEqual(r.length, 28);
  assert.strictEqual(new Set(r).size, 28);
  assert.strictEqual(r[27], REF);
  for (let i = 1; i < r.length; i++){
    assert.strictEqual(T.diffDays(r[i-1], r[i]), 1, 'gap before ' + r[i]);
  }
});
check('ISO week keys are stable across a year boundary', function(){
  assert.strictEqual(T.isoWeekKey('2026-12-28'), T.isoWeekKey('2027-01-03'));
});
check('malformed dates rejected, not coerced', function(){
  assert.strictEqual(T.parseISO('not-a-date'), null);
  assert.strictEqual(T.parseISO(''), null);
  assert.strictEqual(T.parseISO('2027-13'), null);
});

/* ------------------------------------------------------------------ */
runAsyncChecks().then(function(){
  console.log('\n' + '='.repeat(60));
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
});
