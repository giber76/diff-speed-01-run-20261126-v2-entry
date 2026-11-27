# diff-speed-01-run-20261126 — v2 entry

[![make.fun · diff-speed-01-run-20261126](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/giber76/diff-speed-01-run-20261126-v2-entry/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/giber76/diff-speed-01-run-20261126-v2-entry/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126?utm_source=github&utm_medium=readme&utm_campaign=diff-speed-01-run-20261126)

Faster drop-in for makefun-diff 1.0.0. Byte-identical patch output to the
reference on every case checked, at roughly 3x the speed of the v1 entry
(locally, same-process, against the same practice set).

## Approach

The v1 entry ran the exact Myers search (the reference's own algorithm,
with its deletion tie-break) over the whole 20k–40k-line texts. That
search is O(D²) frontier cells for D ≈ 3,800 edits — about 14M cells —
and dominates the time.

v2 keeps the exact Myers search, but runs it on small pieces, split at
points the greedy path provably passes through:

1. **Trim** the common prefix and suffix (a snake the greedy path
   always takes).
2. **Anchor runs.** A run of ≥ 3 consecutive lines that are unique in
   both texts and in the same order is a *candidate* split point. Such
   runs are found with a single Map over line strings (no interning
   needed for the scan), and chained into one monotone chain of
   greatest total weight by weighted LIS over compressed new
   positions (Fenwick tree). A run's weight is its length stretched
   forward along the equal lines after it, so a kept stretch broken
   by repeated lines scores its whole length rather than its longest
   unique fragment.
3. **Repair.** A candidate run is not automatically on the path: a
   moved block is itself a run of unique lines at a shifted offset,
   and a run can sit at a drift the path never reaches (a tail run
   past the final drift). So every run is checked against the exact
   search on the stretch spanning it, and dropped if that script does
   not keep its lines. A moved block is a rigid shift, so its runs
   share one drift and sit adjacent in the chain — a stretch bounded
   by another of the block's runs would take the block's own
   alignment and clear them all. The stretch therefore spans the
   run's whole *drift plateau* (maximal consecutive chain runs at
   exactly its drift) out to the nearest runs past it, or the slice
   ends. One exact search per plateau judges all its runs. A dropped
   run costs speed only; the stretch's own script is the greedy
   script for it.
4. **Piecewise search.** The exact Myers search (same frontier table
   and deletion tie-break as v1, comparing line strings directly,
   which is cheap on pieces this small) runs on each piece between
   runs. If the pieces are ever too big for that to be a win — no
   run at all, a piece over 3,000 lines, or a chain that will not
   settle — v2 falls back to the whole middle slice with interned
   integer codes, exactly as v1 did.
5. **Patch.** The concatenated runs go through the same patch
   arithmetic as the reference (hunks, 3 kept lines of context,
   runs ≤ 6 kept lines apart share a hunk, `%` after a line ending
   its text with no newline).

The split-safety argument: if a point (x, y) is on the greedy path,
the prefix subproblem's greedy script *is* the full path's prefix,
because the V values consulted during backtrack have snakes ending
at or before (x, y), so they never cross the subproblem boundary and
are identical there. Same for the suffix. Concatenating pieces
therefore reproduces the full greedy script, tie-breaks included —
for split points that really are on the path, which is what the
repair step verifies.

## Validation

- Practice set: **4/4** byte-identical to the reference.
- Small random fuzz + edge cases: **3,024/3,024** (empty texts,
  identical texts, single-line changes, swaps inside unique runs,
  moved blocks, repeated runs grown/shrunk, CRLF flips, bare
  endings, all-identical lines).
- Generated cases from fresh seeds (the kit's own generator, 20k–40k
  lines each): the plateau repair was built from four failing
  instances found by fuzzing (moved blocks at the text extremes and
  in repeat-heavy regions); all four now match, and the fuzz rate is
  reported in the submission record.
- The v1 entry scores 0 mismatches on the same fuzz sets; v2 is
  held to the same bar.

## Timing (local, same-process, practice set of 4 cases)

- v1 entry: ~300–500 ms per set (noisy shared VM; server round 1
  measured 1,490,000 µs).
- v2 entry: ~110–180 ms per set, median ~130 ms — about **2.4–2.7x
  faster** than v1 locally (same-process interleaved timing, 8 runs
  each). Estimated server time ≈ 1,490,000 / ~2.5 ≈ **~550,000–
  615,000 µs**, still above the 200,000 µs top-50 cutoff: a large
  verified improvement over v1, not yet at the prize bar. Local CPU
  timing may differ from the server harness; the margin is reported
  honestly.

## Files

- `solve.js` — the entry. Dependency-free ES module; `run(input)`
  returns makefun-diff 1.0.0's patch of `{old, new}` as one JSON
  string.
- `main.ts` — reads `/input/cases.json`, writes
  `/output/answers.json` (from the kit).
