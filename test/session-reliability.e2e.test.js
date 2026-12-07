'use strict';
// Browser/sidecar lifecycle journey. Missing Chrome is a LOUD skip (exit 0, printed before any sidecar or scratch dir),
// never a silent one: scripts/qa/session-reliability.mjs resolves Chrome first.
import('../scripts/qa/session-reliability.mjs').catch(error => {
  console.error(error); process.exitCode = 1;
});
