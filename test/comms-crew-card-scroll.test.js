/* node test/comms-crew-card-scroll.test.js — a live row redrawn in place never moves the COMMS reader.

   THE BUG (the Commander, 2026-12-05: "I can't scroll down to the bottom of your chat. It's flickering up. Whenever I try to
   scroll down to see the bottom of your message, it automatically scrolls up periodically."). While the crew works, the lead's
   DELEGATED card (frontend/app/delegated.js) is redrawn in the transcript on every worker step: each step rewrites its line,
   and a long step wraps to two lines and back, so the card grew and shrank every few seconds. Under a reader at the bottom
   each shrink made the browser clamp the view UP (probe 12-05, headless, scroll anchoring off as in WebKit: 78 px every
   ~4.6 s); above a reader each change slid what they were reading (WebKit has no scroll anchoring).

   1. a scroll box that clamps like a browser and anchors nothing (WebKit): the old path reproduces the snap, reshape holds
   still · 2. alternating steps never pile up held room · 3. a change above the reader · 4. the wiring. */
'use strict';
const A = require('./_assert.js');
const fs = require('fs');
const path = require('path');
const SteadyView = require('../frontend/app/steadyview.js');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

// rows stacked in a column; scrollTop clamps to [0, scrollHeight - clientHeight]; EVERY layout read clamps (as a browser
// lays out first); style reads do not. No scroll anchoring. (The same model as test/steady-view.test.js.)
function box(heights, viewH) {
  const kids = [];
  const margin = c => (c.style.marginBottom ? parseFloat(c.style.marginBottom) : 0);
  const room = c => c.h + margin(c);
  const yOf = c => { let y = 0; for (const o of kids) { if (o === c) break; y += room(o); } return y; };
  const height = () => Math.max(viewH, kids.reduce((s, c) => s + room(c), 0));
  const layout = () => { log._st = Math.max(0, Math.min(log._st, height() - viewH)); };
  const log = {
    clientHeight: viewH, offsetHeight: viewH, _st: 0,
    get scrollHeight() { layout(); return height(); },
    get scrollTop() { layout(); return this._st; },
    set scrollTop(v) { this._st = Math.max(0, Math.min(Number(v) || 0, height() - this.clientHeight)); },
    get children() { return kids.slice(); },
    get lastElementChild() { return kids[kids.length - 1] || null; },
    contains(n) { return kids.includes(n); },
    getBoundingClientRect() { layout(); return { top: 50, height: viewH, bottom: 50 + viewH }; }
  };
  heights.forEach(h => {
    const c = { id: 'r' + kids.length, h, style: { marginBottom: '' } };
    Object.defineProperty(c, 'isConnected', { get: () => kids.includes(c) });
    Object.defineProperty(c, 'previousElementSibling', { get: () => { const i = kids.indexOf(c); return i > 0 ? kids[i - 1] : null; } });
    c.getClientRects = () => { layout(); return c.h ? [1] : []; };
    c.getBoundingClientRect = () => { layout(); const top = 50 + yOf(c) - log._st; return { top, bottom: top + c.h, height: c.h }; };
    kids.push(c);
  });
  const style = n => ({ marginTop: '0px', marginBottom: margin(n) + 'px' });
  const onScreen = () => {
    const out = new Map();
    for (const c of kids) { const r = c.getBoundingClientRect(); if (r.bottom > 50 && r.top < 50 + viewH) out.set(c.id, r.top); }
    return out;
  };
  const moved = (a, b) => { let m = 0; for (const [id, t] of a) if (b.has(id)) m = Math.max(m, Math.abs(b.get(id) - t)); return m; };
  const gap = () => log.scrollHeight - log.scrollTop - log.clientHeight;
  return { log, kids, onScreen, moved, gap, resolver: () => SteadyView.create(log, { style, frame: null }) };
}
// the transcript at the Commander's moment: history, the lead's long final reply (taller than the view), then the crew card
const LONG = 1800, CARD = 469, STEP = 78;
const scene = () => { const b = box([300, 300, LONG, CARD], 600); b.log.scrollTop = b.log.scrollHeight; return b; };

/* ---------- 1. the snap, and the hold ---------- */
{
  const b = scene(), card = b.kids[3];
  const before = b.onScreen(), top = b.log.scrollTop;
  card.h -= STEP;   // the old path: the card is redrawn with one worker's step back on one line
  A.eq(b.log.scrollTop, top - STEP, 'the old path: the clamp pulled the bottom reader ' + STEP + ' px UP (the reported snap)');
  A.eq(b.moved(before, b.onScreen()), STEP, '…so every row they could see slid ' + STEP + ' px');
}
{
  const b = scene(), sv = b.resolver(), card = b.kids[3];
  A.eq(typeof sv.reshape, 'function', 'SteadyView has reshape: a live row redrawn in place');
  const before = b.onScreen(), top = b.log.scrollTop;
  const held = sv.reshape(card, () => { card.h -= STEP; });
  A.eq(card.h, CARD - STEP, 'reshape applies the redraw at once (a live status cannot wait)');
  A.eq(b.log.scrollTop, top, 'reshape: the bottom reader\'s scroll offset did not move');
  A.eq(b.moved(before, b.onScreen()), 0, 'reshape: no row on screen moved');
  A.eq(b.gap(), 0, 'reshape: the reader is still at the bottom');
  A.eq(held, STEP, 'the shrink the room under the view could not take is held (' + held + ' px)');
}

/* ---------- 2. alternating steps never pile up held room ---------- */
{
  const b = scene(), sv = b.resolver(), card = b.kids[3];
  const h0 = b.log.scrollHeight, top = b.log.scrollTop, before = b.onScreen();
  let worst = 0, most = 0;
  for (let i = 0; i < 12; i++) {
    sv.reshape(card, () => { card.h += (i % 2 ? STEP : -STEP); });
    worst = Math.max(worst, b.moved(before, b.onScreen()), Math.abs(b.log.scrollTop - top));
    most = Math.max(most, sv.readout().held);
  }
  A.eq(worst, 0, 'twelve alternating steps: nothing the bottom reader sees ever moved');
  A.ok(most <= STEP, 'held room never exceeds one step (' + most + ' px): no growing blank strip');
  A.eq(sv.readout().held, 0, 'after an even number of steps the card is its old size and holds nothing');
  A.eq(b.log.scrollHeight, h0, '…and the transcript is exactly its old height');
}
{
  // a reader part-way down with room under the view: a shrink that room can take holds nothing, and moves nothing
  const b = scene(), sv = b.resolver(), card = b.kids[3];
  b.log.scrollTop = 1000;
  const before = b.onScreen();
  const held = sv.reshape(card, () => { card.h -= STEP; });
  A.eq(held, 0, 'room under the view takes the shrink: nothing is held');
  A.eq(b.log.scrollTop, 1000, '…and the reader stays where they put it');
  A.eq(b.moved(before, b.onScreen()), 0, '…with nothing on screen moving');
}

/* ---------- 3. a card ABOVE the reader (filed under an earlier lead row) ---------- */
{
  const b = box([300, CARD, LONG, 200], 600), sv = b.resolver(), card = b.kids[1];
  b.log.scrollTop = 1400;   // reading the long reply below the card
  const before = b.onScreen();
  card.h += STEP;   // the old path: WebKit keeps the offset, so the reply slid down under the reader
  A.eq(b.moved(before, b.onScreen()), STEP, 'the old path: growth above slid the text being read ' + STEP + ' px');
  card.h -= STEP; b.log.scrollTop = 1400;
  const again = b.onScreen();
  sv.reshape(card, () => { card.h += STEP; });
  A.eq(b.moved(again, b.onScreen()), 0, 'reshape: growth above the reader moves nothing they see');
  const third = b.onScreen();
  sv.reshape(card, () => { card.h -= STEP; });
  A.eq(b.moved(third, b.onScreen()), 0, 'reshape: a shrink above the reader moves nothing they see');
}
{
  // COMMS has no layout (behind CREW): the redraw just happens
  const b = box([100, 100], 600); b.log.clientHeight = 0;
  const sv = b.resolver(); let ran = 0;
  A.eq(sv.reshape(b.kids[1], () => { ran++; }), 0, 'no layout: reshape holds nothing');
  A.eq(ran, 1, '…and still applies the redraw');
}

/* ---------- 4. the wiring ---------- */
{
  const chat = read('frontend/app/chat.js'), dg = read('frontend/app/delegated.js');
  A.ok(/function reshapeRow\(node, apply\) \{[\s\S]{0,400}steady\.reshape\(node, apply\)/.test(chat), 'chat.js reshapeRow routes a live row\'s redraw through SteadyView.reshape');
  A.ok(/const following = stick && nearBottom\(\);[\s\S]{0,300}if \(following && [^\n]*log\.scrollTop = log\.scrollHeight/.test(chat), '…and a follower at the bottom (judged as autoscroll judges one) stays on the newest line');
  A.ok(/return \{ init, load, paintTitle, deliverTurns, reshapeRow,/.test(chat), 'Chat exports reshapeRow');
  const repaint = A.fnBody(dg, 'function repaint() {');
  A.ok(/Chat\.reshapeRow\(card, settle\)/.test(repaint), 'Delegated.repaint redraws a card already in the transcript through Chat.reshapeRow');
  A.ok(/const settle = \(\) => \{[\s\S]*card\.innerHTML = html[\s\S]*hydrate\(card\)[\s\S]*clockNode\.textContent = text/.test(repaint), '…the whole redraw (html, answers, clocks) runs inside it');
}

A.report('comms-crew-card-scroll.test');
