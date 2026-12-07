// Side-effect module for Node scripts: src code uses window timers (Obsidian
// popout rule) and Node has no window. Import it first: esbuild hoists
// imports, so a top-level assignment in the importing script runs too late.
(globalThis as { window?: unknown }).window ??= globalThis;
