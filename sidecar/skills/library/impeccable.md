---
name: Impeccable
slug: impeccable
description: Apply Impeccable's design critique and deterministic anti-slop detectors to a UI change, and attach the output as review evidence.
category: Design
requires: []
license: MIT
version: 1.0.0
default: false
---

# Impeccable

Upstream: https://github.com/pbakaus/impeccable

A design-critique and anti-slop review pass for any UI change. This is an integration pointer, not a copy of the upstream executable code — install the upstream skill from a pinned commit, never a mutable download.

## Method
1. Read the project's product and design source of truth (e.g. `PRODUCT.md`, `DESIGN.md`) before proposing or editing UI.
2. Run the relevant Impeccable critique or detector against the change.
3. Attach the output — findings and the fixes they imply — to the task or pull request as evidence.
4. If the upstream source is not pinned to an immutable commit, report the capability as pending rather than silently using an unpinned download.
