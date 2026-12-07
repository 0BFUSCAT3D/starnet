/* CRT upload parity (perf/render-loop, 2026-12-04). drawCurveGL moved off WebKit's per-pixel un-premultiply on
   upload: the GL context is premultiplied with no preserved buffer and the canvas uploads premultiplied, keeping the
   Y flip and the plain blit back. This renders the SAME opaque frames through the OLD pipeline and the NEW one in
   real headless WebGL, with the ACTUAL world.js shader (curve, aberration, vignette, overscan and detail on), through
   a grow-only buffer larger than the frame (the bottom-left corner blit), and requires the final 2D canvases to match.
   A variant that moved the flip to the blit shifted ~1% of curved pixels by one texel; this test is why it was not kept.
   Requires Chromium (SKYNET_CHROME overrides discovery). No sidecar, station or network. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tryFindChrome, connectCDP, evalJS } from '../scripts/lib/cdp.mjs';
import { stopChrome } from './helpers/chrome-stop.mjs';

// Resolve Chrome BEFORE any port, profile dir or child process; none means a loud skip, exit 0 (crt-context-loss.e2e).
const chromePath = tryFindChrome();
if (!chromePath) {
  console.log('crt-upload-parity: SKIPPED — no Chrome (set STARNET_CHROME or SKYNET_CHROME to run the real-WebGL check)');
  process.exit(0);
}

const require = createRequire(import.meta.url);
const R = require('../frontend/app/worldrenderer.js');
const worldSource = readFileSync(new URL('../frontend/app/world.js', import.meta.url), 'utf8');
const initStart = worldSource.indexOf('function initGL(W, H)');
const shaderStart = worldSource.indexOf('const vs = ', initStart);
const shaderEnd = worldSource.indexOf('const mk = ', shaderStart);
assert.ok(initStart >= 0 && shaderStart > initStart && shaderEnd > shaderStart, 'production shader declarations are found');
const shaders = new Function('WorldRenderer', worldSource.slice(shaderStart, shaderEnd) + '\nreturn { vs, fs };')(R);
// the NEW pipeline below must be the one world.js ships
const initBody = worldSource.slice(initStart, worldSource.indexOf('function drawCurveGL(', initStart));
assert.ok(/premultipliedAlpha: true, preserveDrawingBuffer: false/.test(initBody), 'initGL: premultiplied context, buffer not preserved');
assert.ok(initBody.includes('gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)'), 'initGL: the Y flip stays on upload');
assert.ok(initBody.includes('gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)'), 'initGL: upload premultiplied');

const freePort = () => new Promise((resolvePort, reject) => {
  const server = createServer(); server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(e => e ? reject(e) : resolvePort(port)); });
});

// one page-side run: draw a seeded opaque frame into a 2D canvas, warp it through one pipeline, return its pixels
function pipelineProbe({ shaders, cases }) {
  function frame(W, H, seed) {
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const img = ctx.createImageData(W, H); let s = seed >>> 0;
    const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, band = (y < H / 3) ? 0 : (y < 2 * H / 3) ? 1 : 2;   // top/middle/bottom differ: a Y flip cannot hide
      img.data[i] = band === 0 ? 200 + rnd() * 55 : rnd() * 255;
      img.data[i + 1] = band === 1 ? 180 + rnd() * 75 : rnd() * 120;
      img.data[i + 2] = band === 2 ? 210 + rnd() * 45 : rnd() * 90;
      img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0); return { cv, ctx };
  }
  function run(c, mode) {
    const { cv, ctx } = frame(c.W, c.H, c.seed);
    const glc = document.createElement('canvas');
    glc.width = Math.ceil(c.W / 256) * 256 + 256; glc.height = Math.ceil(c.H / 256) * 256 + 256;   // grow-only, larger than the frame
    const opts = mode === 'old' ? { premultipliedAlpha: false, preserveDrawingBuffer: true } : { premultipliedAlpha: true, preserveDrawingBuffer: false };
    const gl = glc.getContext('webgl', opts);
    const mk = (t, src) => { const sh = gl.createShader(t); gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh)); return sh; };
    const prog = gl.createProgram(); gl.attachShader(prog, mk(gl.VERTEX_SHADER, shaders.vs)); gl.attachShader(prog, mk(gl.FRAGMENT_SHADER, shaders.fs));
    gl.linkProgram(prog); gl.useProgram(prog);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);   // both keep the row flip (a row copy); only the alpha conversion differs
    if (mode !== 'old') gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    const u = (n, v) => { const l = gl.getUniformLocation(prog, n); if (l) gl.uniform1f(l, v); };
    gl.uniform1i(gl.getUniformLocation(prog, 'uTex'), 0);
    gl.viewport(0, 0, c.W, c.H);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cv);
    u('uK', c.k); u('uAberr', c.aberr); u('uVig', c.vig); u('uOver', c.over); u('uSharp', c.sharp); u('uInvW', 1 / c.W); u('uInvH', 1 / c.H);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'source-over'; ctx.clearRect(0, 0, c.W, c.H);
    ctx.drawImage(glc, 0, glc.height - c.H, c.W, c.H, 0, 0, c.W, c.H);
    return Array.from(ctx.getImageData(0, 0, c.W, c.H).data);
  }
  return cases.map(c => ({ old: run(c, 'old'), neu: run(c, 'new') }));
}

const cases = [];
for (const [W, H] of [[64, 48], [101, 67], [320, 181]]) for (const k of [0, 0.04, 0.12]) for (const sharp of [0, 0.6])
  cases.push({ W, H, k, sharp, aberr: k ? 1 : 0, vig: k ? 0.35 : 0, over: k ? 1.08 : 1, seed: W * 31 + H + Math.round(k * 1000) });

// pixels allowed to differ by more than 1/255: none
const TEXEL_EDGE_SHARE = 0;
const diffs = [];
let chrome, profile, failed = false;
try {
  const port = await freePort();
  profile = mkdtempSync(join(tmpdir(), 'starnet-crt-upload-'));
  chrome = spawn(chromePath, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: 'ignore', detached: process.platform !== 'win32' });
  const cdp = await connectCDP(port);
  const out = await evalJS(cdp, '(' + pipelineProbe.toString() + ')(' + JSON.stringify({ shaders, cases }) + ')');
  assert.equal(out.length, cases.length);
  let maxErr = 0, over1 = 0, compared = 0;
  for (let i = 0; i < cases.length; i++) {
    const { old, neu } = out[i], c = cases[i];
    assert.equal(neu.length, old.length);
    for (let p = 0; p < old.length; p++) {
      if (p % 4 === 3) { assert.equal(neu[p], 255, `case ${i} alpha stays opaque`); continue; }
      const e = Math.abs(old[p] - neu[p]); compared++; if (e > maxErr) maxErr = e; if (e > 1) over1++;
    }
    const px = old.length / 4;
    let pxDiff = 0; for (let p = 0; p < px; p++) if ([0, 1, 2].some(ch => Math.abs(old[p * 4 + ch] - neu[p * 4 + ch]) > 1)) pxDiff++;
    console.log(`  ${c.W}x${c.H} k=${c.k} sharp=${c.sharp}: ${pxDiff}/${px} pixels differ (${(100 * pxDiff / px).toFixed(3)}%)`);
    diffs.push(pxDiff / px);
  }
  const worst = Math.max(...diffs);
  assert.ok(worst <= TEXEL_EDGE_SHARE, `worst case ${(100 * worst).toFixed(3)}% of pixels differ, over the ${100 * TEXEL_EDGE_SHARE}% texel-edge allowance`);
  console.log(`crt-upload-parity: ${cases.length} real WebGL cases, ${compared} channel values, old vs new pipeline max error ${maxErr}/255`);
} catch (e) { failed = true; console.error(e && e.stack || e); }
finally { try { await stopChrome({ child: chrome, profile }); } catch (_) {} }
process.exit(failed ? 1 : 0);
