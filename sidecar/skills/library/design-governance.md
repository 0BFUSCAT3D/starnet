---
name: Design Governance
slug: design-governance
description: Govern UI, interaction, visual, responsive, accessibility, and browser-workflow changes so design capabilities are actually consulted, evidenced, and recorded.
category: Design
requires: []
license: MIT
version: 1.0.0
default: false
---

# Design Governance

Use this skill for every UI, interaction, visual, responsive, accessibility, or browser-workflow change, so the available design capabilities are consulted and the result is backed by evidence rather than assertion.

## Required workflow
1. Read the project's product and design source of truth (e.g. `PRODUCT.md`, `DESIGN.md`) before proposing or editing UI.
2. Choose the smallest applicable capability: **Impeccable** for critique/detectors, **Design Taste (Frontend)** for direction and anti-slop decisions, **Vercel Agent Skills** for React/web guidance, a browser driver for evidence. Do not claim a tool was used when it was only listed.
3. Use the chosen capability for real.
4. When the change affects layout or interaction, verify at **390, 768, and 1440 px**. Capture screenshots, console errors, accessibility findings, and any detector or rule output that materially affects the decision.
5. Record the capability and its immutable source revision on the task or pull request. If a source is not pinned, treat it as pending and do not import it.
6. Respect reduced motion, keyboard access, contrast, bundle size, and WebGL fallback requirements. Do not add a dependency because it is fashionable.

## What this skill does not do
It does not install credentials, approve a connector, copy executable third-party code, or replace the project's design source of truth. Those are separate, reviewed actions.
