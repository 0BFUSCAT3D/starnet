/* node test/perf-style-recalc-needsyou.test.js — NEEDS YOU's fold stops re-running itself every second (perf/style-recalc, 2026-12-06).

   fitRows rides the 1 s rail heartbeat (app.js updateRailLive -> NeedsYou.render). It used to un-hide EVERY row, read
   scrollHeight (a forced style + layout), then re-hide rows one by one (another forced style + layout each) and re-set
   the "N more" key's hidden flag, every second while anything waited, even when the fold had not moved. The real
   fitRows (sliced with A.fnBody) now runs against a host whose scrollHeight follows its visible rows, and must:
   1. settle the same fold as before; 2. cost ZERO writes on a heartbeat that changes nothing; 3. still re-fit when the
   room, the rows or the row height change; 4. cost zero writes when every row fits. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../frontend/app/needsyou.js'), 'utf8');
const body = A.fnBody(src, 'function fitRows(host)');
A.ok(body.length > 0 && body.length < 4000, 'fitRows slices to its own body (' + body.length + ' chars)');
// eslint-disable-next-line no-new-func
const fitRows = new Function('const expanded = false; const fitMemo = typeof WeakMap === "function" ? new WeakMap() : null;\n' + body + '\nreturn fitRows;')();

let writes = 0, scrollReads = 0;
function row(key, h) {
  let hidden = false;
  return { dataset: { nyKey: key, nyN: '1' }, h, get offsetHeight() { return hidden ? 0 : this.h; },
    get hidden() { return hidden; }, set hidden(v) { writes++; hidden = !!v; } };
}
function host(rows, room) {
  let moreHidden = true, moreText = '0 more';
  const more = { dataset: { nyWaits: String(rows.length) },
    get hidden() { return moreHidden; }, set hidden(v) { writes++; moreHidden = !!v; },
    get textContent() { return moreText; }, set textContent(v) { writes++; moreText = String(v); } };
  let secHidden = false;
  const sec = { querySelectorAll: () => h.rows, get hidden() { return secHidden; }, set hidden(v) { writes++; secHidden = !!v; } };
  const h = {
    rows, room, more,
    clientWidth: 240,
    get clientHeight() { return this.room; },
    get scrollHeight() { scrollReads++; return 20 + this.rows.reduce((s, r) => s + (r.hidden ? 0 : r.h), 0); },   // 20 = the "N more" line
    querySelector: s => (s === '.ny-more' ? more : null),
    querySelectorAll: s => (s === 'li.ny-item[data-ny-key]' ? h.rows : s === '.ny-sec' ? [sec] : []),
  };
  return h;
}
const shownKeys = h => h.rows.filter(r => !r.hidden).map(r => r.dataset.nyKey).join(',');

/* 1. the fold settles as it always did: 3 rows of 40 in a 105 px room -> two show, "1 more" */
const H = host([row('a', 40), row('b', 40), row('c', 40)], 105);
fitRows(H);
A.eq(shownKeys(H), 'a,b', 'a room for two shows the first two rows whole');
A.eq(H.more.textContent, '1 more', 'the folded wait is counted');

/* 2. the heartbeat with nothing changed: zero writes, zero forced layouts */
writes = 0; scrollReads = 0;
for (let i = 0; i < 10; i++) fitRows(H);
A.eq(writes, 0, '10 unchanged heartbeats write nothing (was: un-hide every row, re-hide, re-set the key, every second)');
A.ok(scrollReads <= 10, 'an unchanged heartbeat costs at most one overflow read, not a measure per row (' + scrollReads + ' in 10)');
A.eq(shownKeys(H), 'a,b', 'and the fold stays exactly where it was');

/* 3a. the room grows: the fold re-fits and every row shows */
H.room = 200; fitRows(H);
A.eq(shownKeys(H), 'a,b,c', 'a larger room shows every row');
A.eq(H.more.hidden, true, 'and the "N more" key goes away');

/* 3b. the room shrinks again: re-fits back down */
H.room = 105; fitRows(H);
A.eq(shownKeys(H), 'a,b', 'a smaller room folds again');

/* 3c. a rebuild with the SAME keys (innerHTML rewrites every row visible) must re-fit, not trust the memo */
H.rows = [row('a', 40), row('b', 40), row('c', 40)]; fitRows(H);
A.eq(shownKeys(H), 'a,b', 'fresh rows after a rebuild are folded again');

/* 3d. TEXT SIZE: the room stays, the rows get shorter -> more of them fit */
H.rows.forEach(r => { r.h = 25; }); fitRows(H);
A.eq(shownKeys(H), 'a,b,c', 'shorter rows (smaller TEXT SIZE) in the same room show every row');

/* 4. everything fits: heartbeats are reads only */
writes = 0;
for (let i = 0; i < 10; i++) fitRows(H);
A.eq(writes, 0, 'with every row fitting, 10 heartbeats write nothing');

A.report('perf-style-recalc-needsyou');
