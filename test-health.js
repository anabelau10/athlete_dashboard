/* Apple Health importer tests. Run: TZ=UTC node test-health.js
 *
 * Extracts the script from health-import.html and drives the real streaming
 * parser over a synthetic export.xml, so the line reader and the aggregation
 * rules are both exercised.
 */
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const html = fs.readFileSync(__dirname + '/health-import.html', 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>/);
if (!m) { console.error('no script block'); process.exit(1); }

const ctx = { console, TextDecoderStream, ReadableStream, Date, RegExp, parseFloat, isNaN, Math, Object, String, JSON };
vm.createContext(ctx);
vm.runInContext(m[1] + '\nglobalThis.__H={makeAccumulator,appleDate,localDay,attr,streamLines};', ctx);
const H = ctx.__H;

let pass = 0, fail = 0;
function check(name, fn){
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e){ console.log('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}
function section(s){ console.log('\n' + s); }

/* ------------------------------------------------------------------ */
section('Apple timestamp parsing');
check('parses the "+0000" offset format Safari rejects', function(){
  const d = H.appleDate('2026-12-01 07:23:11 +0000');
  assert.ok(d, 'returned null');
  assert.strictEqual(d.toISOString(), '2026-12-01T07:23:11.000Z');
});
check('honours a non-UTC offset', function(){
  const d = H.appleDate('2026-07-01 12:00:00 +0100');
  assert.strictEqual(d.toISOString(), '2026-07-01T11:00:00.000Z');
});
check('rejects malformed timestamps rather than guessing', function(){
  assert.strictEqual(H.appleDate('yesterday'), null);
  assert.strictEqual(H.appleDate(''), null);
  assert.strictEqual(H.appleDate(null), null);
});
check('extracts attributes without a full XML parse', function(){
  const line = '<Record type="HKQuantityTypeIdentifierStepCount" unit="count" value="1234"/>';
  assert.strictEqual(H.attr(line, 'type'), 'HKQuantityTypeIdentifierStepCount');
  assert.strictEqual(H.attr(line, 'value'), '1234');
  assert.strictEqual(H.attr(line, 'missing'), null);
});

/* ------------------------------------------------------------------ */
section('Aggregation');

function rec(type, start, end, value){
  return '<Record type="' + type + '" sourceName="Watch" startDate="' + start +
         '" endDate="' + (end || start) + '" value="' + value + '"/>';
}
const SDNN = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN';
const RHR  = 'HKQuantityTypeIdentifierRestingHeartRate';
const SLEEP= 'HKCategoryTypeIdentifierSleepAnalysis';
const STEP = 'HKQuantityTypeIdentifierStepCount';
const EXER = 'HKQuantityTypeIdentifierAppleExerciseTime';

function run(lines){
  const acc = H.makeAccumulator();
  lines.forEach(function(l){ acc.record(l); });
  const out = {};
  acc.rows().forEach(function(r){ out[r.date] = r; });
  return out;
}

check('SDNN is averaged across the day, to one decimal', function(){
  const r = run([
    rec(SDNN, '2026-12-01 02:00:00 +0000', null, '40'),
    rec(SDNN, '2026-12-01 03:00:00 +0000', null, '50'),
    rec(SDNN, '2026-12-01 04:00:00 +0000', null, '45')
  ]);
  assert.strictEqual(r['2026-12-01'].hrv_sdnn_ms, 45);
});

check('asleep stages are summed and inBed is kept separate', function(){
  const r = run([
    rec(SLEEP, '2026-12-01 23:00:00 +0000', '2026-12-02 07:00:00 +0000', 'HKCategoryValueSleepAnalysisInBed'),
    rec(SLEEP, '2026-12-01 23:20:00 +0000', '2026-12-02 01:20:00 +0000', 'HKCategoryValueSleepAnalysisAsleepCore'),
    rec(SLEEP, '2026-12-02 01:20:00 +0000', '2026-12-02 02:50:00 +0000', 'HKCategoryValueSleepAnalysisAsleepDeep'),
    rec(SLEEP, '2026-12-02 02:50:00 +0000', '2026-12-02 06:20:00 +0000', 'HKCategoryValueSleepAnalysisAsleepREM')
  ]);
  const d = r['2026-12-02'];
  // 120 + 90 + 210 = 420 minutes asleep; 480 in bed.
  assert.strictEqual(d.sleep_asleep_minutes, 420, 'asleep total wrong');
  assert.strictEqual(d.sleep_inbed_minutes, 480, 'inBed total wrong');
});

check('inBed is NOT counted as sleep', function(){
  const r = run([
    rec(SLEEP, '2026-12-01 22:00:00 +0000', '2026-12-02 06:00:00 +0000', 'HKCategoryValueSleepAnalysisInBed')
  ]);
  assert.strictEqual(r['2026-12-02'].sleep_asleep_minutes, '',
    'in-bed time was counted as sleep, inflating it by hours');
  assert.strictEqual(r['2026-12-02'].sleep_inbed_minutes, 480);
});

check('a night crossing midnight is credited to the waking day', function(){
  const r = run([
    rec(SLEEP, '2026-12-01 23:40:00 +0000', '2026-12-02 07:10:00 +0000', 'HKCategoryValueSleepAnalysisAsleepCore')
  ]);
  assert.ok(!r['2026-12-01'], 'sleep was credited to the evening before');
  assert.strictEqual(r['2026-12-02'].sleep_asleep_minutes, 450);
});

check('awake segments inside the night are excluded', function(){
  const r = run([
    rec(SLEEP, '2026-12-02 01:00:00 +0000', '2026-12-02 03:00:00 +0000', 'HKCategoryValueSleepAnalysisAsleepCore'),
    rec(SLEEP, '2026-12-02 03:00:00 +0000', '2026-12-02 03:30:00 +0000', 'HKCategoryValueSleepAnalysisAwake')
  ]);
  assert.strictEqual(r['2026-12-02'].sleep_asleep_minutes, 120);
});

check('steps and exercise minutes are summed', function(){
  const r = run([
    rec(STEP, '2026-12-01 09:00:00 +0000', null, '1200'),
    rec(STEP, '2026-12-01 18:00:00 +0000', null, '3400'),
    rec(EXER, '2026-12-01 19:00:00 +0000', null, '25'),
    rec(EXER, '2026-12-01 20:00:00 +0000', null, '15')
  ]);
  assert.strictEqual(r['2026-12-01'].steps, 4600);
  assert.strictEqual(r['2026-12-01'].workout_minutes, 40);
});

check('absent metrics are blank, never zero', function(){
  const r = run([rec(STEP, '2026-12-01 09:00:00 +0000', null, '500')]);
  const d = r['2026-12-01'];
  assert.strictEqual(d.hrv_sdnn_ms, '', 'a missing HRV night became a number');
  assert.strictEqual(d.resting_hr_bpm, '');
  assert.strictEqual(d.sleep_asleep_minutes, '');
  assert.strictEqual(d.steps, 500);
});

check('zero-length and reversed sleep segments are ignored', function(){
  const r = run([
    rec(SLEEP, '2026-12-02 01:00:00 +0000', '2026-12-02 01:00:00 +0000', 'HKCategoryValueSleepAnalysisAsleepCore'),
    rec(SLEEP, '2026-12-02 05:00:00 +0000', '2026-12-02 04:00:00 +0000', 'HKCategoryValueSleepAnalysisAsleepCore')
  ]);
  assert.ok(!r['2026-12-02'] || r['2026-12-02'].sleep_asleep_minutes === '');
});

check('the SDNN label is carried through, rMSSD never appears', function(){
  const r = run([rec(SDNN, '2026-12-01 02:00:00 +0000', null, '42')]);
  assert.ok(/SDNN/.test(r['2026-12-01'].hk_types));
  assert.ok(!/rMSSD/i.test(JSON.stringify(r)));
  assert.strictEqual(r['2026-12-01'].source, 'apple_health_export');
});

check('resting heart rate is averaged', function(){
  const r = run([
    rec(RHR, '2026-12-01 06:00:00 +0000', null, '50'),
    rec(RHR, '2026-12-01 22:00:00 +0000', null, '54')
  ]);
  assert.strictEqual(r['2026-12-01'].resting_hr_bpm, 52);
});

/* ------------------------------------------------------------------ */
section('Streaming over a synthetic export.xml');

const xml = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE HealthData [',
  ']>',
  '<HealthData locale="en_GB">',
  ' <ExportDate value="2026-12-26 12:00:00 +0000"/>',
  ' <Me HKCharacteristicTypeIdentifierBiologicalSex="HKBiologicalSexFemale"/>',
  ' ' + rec(SDNN, '2026-12-20 03:12:00 +0000', null, '38.5'),
  ' ' + rec(SDNN, '2026-12-20 04:40:00 +0000', null, '41.5'),
  ' ' + rec(RHR,  '2026-12-20 06:00:00 +0000', null, '51'),
  ' ' + rec(SLEEP,'2026-12-19 23:05:00 +0000', '2026-12-20 06:35:00 +0000', 'HKCategoryValueSleepAnalysisAsleepCore'),
  ' ' + rec(STEP, '2026-12-20 10:00:00 +0000', null, '8000'),
  ' <Workout workoutActivityType="HKWorkoutActivityTypeOther" duration="60"/>',
  '</HealthData>'
].join('\n');

(async function(){
  const acc = H.makeAccumulator();
  let seen = 0;
  const stream = new ReadableStream({
    start(c){
      // Deliberately split mid-line to prove the buffering is correct.
      const mid = Math.floor(xml.length / 2);
      c.enqueue(new TextEncoder().encode(xml.slice(0, mid)));
      c.enqueue(new TextEncoder().encode(xml.slice(mid)));
      c.close();
    }
  });
  await H.streamLines(stream, function(line){
    if (line.indexOf('<Record ') === -1) return;
    seen++;
    acc.record(line);
  });

  const rows = acc.rows();
  const byDate = {};
  rows.forEach(function(r){ byDate[r.date] = r; });

  check('every Record is seen despite a chunk boundary mid-line', function(){
    assert.strictEqual(seen, 5, 'saw ' + seen + ' records');
  });
  check('non-Record elements are ignored', function(){
    assert.ok(!byDate['2026-12-26'], 'ExportDate was treated as data');
  });
  check('the day aggregates correctly end to end', function(){
    const d = byDate['2026-12-20'];
    assert.ok(d, 'no row for 2026-12-20');
    assert.strictEqual(d.hrv_sdnn_ms, 40);        // mean of 38.5 and 41.5
    assert.strictEqual(d.resting_hr_bpm, 51);
    assert.strictEqual(d.sleep_asleep_minutes, 450);
    assert.strictEqual(d.steps, 8000);
    assert.strictEqual(d.workout_minutes, '');
  });

  console.log('\n' + '='.repeat(60));
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
