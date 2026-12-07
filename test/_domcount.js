'use strict';
/* test/_domcount.js — a tiny fake DOM that COUNTS WRITES, for the perf/style-recalc tests (2026-12-06).

   Every write a real engine treats as a mutation (and so as a reason to re-run style on that element) bumps
   `counter.writes`: textContent / className / hidden / disabled / setAttribute / dataset / style. The classList
   follows the DOM spec exactly where it matters for these tests: add() and remove() always run the "update steps"
   (they re-set the class attribute even when nothing changes), while toggle(name, force) is a no-op when the
   token is already in the forced state. Reads never count. This is a test double, not a DOM. */

function makeCounter() { return { writes: 0, log: [] }; }

function fakeEl(counter, opts) {
  const o = opts || {};
  const note = what => { counter.writes++; counter.log.push((o.name || 'el') + ':' + what); };
  let text = o.text || '', hidden = !!o.hidden, disabled = !!o.disabled;
  const attrs = new Map(Object.entries(o.attrs || {}));
  const classes = new Set(String(o.className || '').split(/\s+/).filter(Boolean));
  const kids = o.kids || {};           // selector -> fakeEl
  const lists = o.lists || {};         // selector -> [fakeEl]
  const node = {
    isConnected: o.isConnected !== false,
    get textContent() { return text; },
    set textContent(v) { text = String(v); note('text'); },
    get firstChild() { return text ? {} : null; },
    get className() { return Array.from(classes).join(' '); },
    set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach(c => classes.add(c)); note('className'); },
    get hidden() { return hidden; },
    set hidden(v) { hidden = !!v; note('hidden'); },
    get disabled() { return disabled; },
    set disabled(v) { disabled = !!v; note('disabled'); },
    classList: {
      contains: c => classes.has(c),
      add: (...cs) => { cs.forEach(c => classes.add(c)); note('class+' + cs.join(',')); },
      remove: (...cs) => { cs.forEach(c => classes.delete(c)); note('class-' + cs.join(',')); },
      toggle: (c, force) => {
        const want = force === undefined ? !classes.has(c) : !!force;
        if (want === classes.has(c)) return want;
        if (want) classes.add(c); else classes.delete(c);
        note('toggle ' + c);
        return want;
      },
    },
    getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
    hasAttribute: k => attrs.has(k),
    setAttribute: (k, v) => { attrs.set(k, String(v)); note('attr ' + k); },
    removeAttribute: k => { attrs.delete(k); note('attr-' + k); },
    querySelector: s => kids[s] || null,
    querySelectorAll: s => {
      const l = lists[s] || [];
      // NodeList-alike: forEach + iteration + length
      const out = l.slice(); out.item = i => l[i]; return out;
    },
    appendChild: c => { note('append'); return c; },
  };
  const ds = Object.assign({}, o.dataset || {});
  node.dataset = new Proxy(ds, { set(t, k, v) { t[k] = String(v); note('data-' + String(k)); return true; } });
  const st = Object.assign({}, o.style || {});
  const props = new Map();
  node.style = new Proxy(st, {
    set(t, k, v) { t[k] = v; note('style.' + String(k)); return true; },
    get(t, k) {
      if (k === 'setProperty') return (p, v) => { props.set(p, String(v)); note('style ' + p); };
      if (k === 'getPropertyValue') return p => (props.has(p) ? props.get(p) : '');
      if (k === 'removeProperty') return p => { props.delete(p); note('style-' + p); };
      return k in t ? t[k] : '';
    },
  });
  return node;
}

/* a manual clock: setTimeout/setInterval/clearX that only fire when advance() moves time past them */
function fakeClock(start) {
  const c = { t: start || 0, seq: 1, timers: new Map(), wakes: 0, minDelay: Infinity };
  c.setTimeout = (fn, ms) => { const id = c.seq++; const d = Math.max(0, +ms || 0); c.minDelay = Math.min(c.minDelay, d); c.timers.set(id, { fn, at: c.t + d, every: 0 }); return id; };
  c.setInterval = (fn, ms) => { const id = c.seq++; const d = Math.max(1, +ms || 0); c.minDelay = Math.min(c.minDelay, d); c.timers.set(id, { fn, at: c.t + d, every: d }); return id; };
  c.clearTimeout = c.clearInterval = id => { c.timers.delete(id); };
  c.advance = ms => {
    const end = c.t + ms;
    for (;;) {
      let next = null, nid = 0;
      for (const [id, tm] of c.timers) if (tm.at <= end && (!next || tm.at < next.at)) { next = tm; nid = id; }
      if (!next) break;
      c.t = next.at;
      if (next.every) next.at += next.every; else c.timers.delete(nid);
      c.wakes++;
      next.fn();
    }
    c.t = end;
  };
  return c;
}

module.exports = { makeCounter, fakeEl, fakeClock };
