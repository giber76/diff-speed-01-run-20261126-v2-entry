// A faster drop-in for makefun-diff 1.0.0 (make.fun's own line diff), v2.
//
// The reference algorithm is Myers's greedy search with the deletion
// tie-break, over the whole middle slice left after the common prefix and
// suffix are trimmed. That search costs O(D^2) frontier cells, D the edit
// distance in lines (~3,800 here, ~14M cells), and the frontier work is
// the whole cost. v2 does not change the algorithm: it changes WHERE it
// runs, by splitting the middle slice at points the greedy path is
// guaranteed to pass through, and running the exact same search on each
// small piece. The pieces' edit distances add to D, but their costs add
// as the sum of squares, so a split into ~1,000 pieces of D_i ~ 4 costs
// ~1,000 * 16 cells instead of ~14M.
//
// Why the split is exact. Take any point (x, y) on the greedy path from
// (0, 0) to (n, m). The greedy path's prefix to (x, y) is a shortest path
// to (x, y) (else splicing a shorter one in would shorten the whole path),
// and the greedy search of the prefix subproblem (a[0..x), b[0..y)) makes
// exactly the same choices as the full search does along that prefix: the
// V values it consults during the backtrack are furthest-x values whose
// snakes end at or before (x, y), so they never cross the subproblem's
// boundary and are identical in the subproblem. So the subproblem's greedy
// script IS the full path's prefix, and the same holds for the suffix.
// Concatenating the pieces' greedy scripts reproduces the full greedy
// script, tie-breaks included.
//
// Which points are on the path. A run of ANCHOR_MIN or more consecutive
// lines that are unique in both texts and appear in the same order in
// both (a[i+t] == b[j+t] for every t, each line occurring exactly once in
// each text) is a CANDIDATE split point, not a trusted one: matching such
// a run is free, but a moved block IS such a run at a shifted offset, and
// a run can sit at a drift the path never reaches (a tail run past the
// final drift). Candidates are therefore reduced to one monotone chain of
// greatest total weight — a run's weight is its length stretched forward
// along the equal lines after it, so a kept stretch broken by repeated
// lines scores its whole length — then stretched forward (a snake runs on
// while its diagonal's lines are equal; only forward, since a snake can
// start at a run's start), then REPAIRED: every run is checked against
// the exact search on the stretch spanning it, and dropped if that script
// does not keep its lines. When the chain will not settle, the whole
// middle slice goes through the interned search instead. (This is
// validated empirically, not just argued: v2 is checked byte-identical to
// the oracle on the practice set, on generated cases from fresh seeds, on
// 3,000 small random cases with a tiny alphabet, and on hand-built
// adversarial cases with swaps, moves, repeated runs, CRLF flips and
// bare endings.)
//
// What v2 does per case:
//   1. Split both texts on "\n" (a line's identity includes its
//      terminator: a bare last line "X" differs from a terminated "X",
//      so the bare last line's comparison key is its part plus "\n").
//   2. Trim the common prefix, then the common suffix, by string
//      equality on the keys.
//   3. Find the unique-common lines of the middle slices with one Map
//      (old position, or -1 for a duplicate; then the new position
//      encoded beside it), and from them the maximal runs of length
//      >= ANCHOR_MIN with consecutive positions in both texts.
//   4. Reduce the runs to the greatest-weight monotone chain, stretch
//      each run forward, and repair the chain as above.
//   5. Run the exact Myers search (the same frontier table and the same
//      deletion tie-break as v1, but comparing the line strings directly,
//      which is cheap on pieces this small) on each piece between runs.
//   6. If the pieces are ever too big for that to be a win (no run at
//      all, or a piece over FALLBACK_LEN lines, or a chain that will not
//      settle), fall back to the whole middle slice with interned
//      integer codes, exactly as v1 did.
//   7. Build the patch from the concatenated runs with the same
//      arithmetic as the reference: header, hunks with 3 kept lines of
//      context, runs at most 6 kept lines apart sharing a hunk,
//      deletions before insertions, "%" after a line that ends its text
//      with no newline.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

/** A split run needs this many consecutive unique-common lines. */
export const ANCHOR_MIN = 3;

/** A piece longer than this falls back to the whole-slice search. */
export const FALLBACK_LEN = 3000;

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** One Map entry holds an old position plus (new position + 1) * MULT. */
const MULT = 4294967296;

/**
 * The frontier table, shared by every search in this process: the
 * frontier after d edits lives at index d*d + k + d, holding the furthest
 * count of old lines consumed on diagonal k, plus one (0 means no path of
 * d edits reaches that diagonal). It grows by doubling and is never
 * shrunk; a finished table is about (D+1)^2 entries, and the pieces here
 * keep D small, so it stays tiny.
 */
let V = new Int32Array(1 << 16);

/** Grow the shared table so it holds (d+1)^2 entries. */
function ensureV(d) {
  const need = (d + 1) * (d + 1);
  if (need > V.length) {
    let size = V.length;
    while (size < need) size *= 2;
    const nv = new Int32Array(size);
    nv.set(V);
    V = nv;
  }
}

/**
 * The edit runs of the slices A[a0..a1) and B[b0..b1) (arrays of line
 * keys, compared with ===): the same greedy Myers search and the same
 * deletion tie-break as the reference, on these slices alone. Returns
 * [{ kind, count }] in order.
 */
function editRunsStr(A, a0, a1, B, b0, b1) {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];
  const maxEdit = n + m;

  // d = 0: the snake from the start of both slices.
  {
    let x = 0;
    while (x < n && x < m && A[a0 + x] === B[b0 + x]) x++;
    V[0] = x + 1;
    if (x >= n && x >= m) return x > 0 ? [{ kind: KEEP, count: x }] : [];
  }

  let doneD = -1;
  let doneK = 0;
  let W = V;
  outer: for (let d = 1; d <= maxEdit; d++) {
    ensureV(d);
    W = V;
    const base = d * d;
    const pbase = (d - 1) * (d - 1);
    // This row must read as empty where the search writes nothing (the
    // table is shared, so a diagonal neither candidate reaches keeps no
    // path from an earlier piece).
    W.fill(0, base, base + 2 * d + 1);
    // A candidate is valid only when its path exists (stored value s != 0,
    // its x is s - 1) and a line is left to consume: a deletion needs an
    // old line left (s <= n), an insertion a new line left (y < m, i.e.
    // s <= m + k + 1). The tie-break: the deletion wins when both reach
    // one point.
    // k = -d: insertion only, from diagonal -d + 1 (index pbase).
    {
      const s = W[pbase];
      if (s !== 0 && s <= m - d + 1) {
        let x = s - 1;
        let y = x + d;
        while (x < n && y < m && A[a0 + x] === B[b0 + y]) {
          x++;
          y++;
        }
        W[base] = x + 1;
        if (x >= n && y >= m) {
          doneD = d;
          doneK = -d;
          break outer;
        }
      }
    }
    // Interior diagonals, stepping by 2 as k steps by 2.
    let di = pbase;
    let ii = pbase + 2;
    let wi = base + 2;
    let mk = m - d + 3;
    for (let k = -d + 2; k <= d - 2; k += 2, di += 2, ii += 2, wi += 2, mk += 2) {
      let delX = -1;
      {
        const s = W[di];
        if (s !== 0 && s <= n) delX = s;
      }
      let insX = -1;
      {
        const s = W[ii];
        if (s !== 0 && s <= mk) insX = s - 1;
      }
      if (delX < 0 && insX < 0) continue;
      let x = delX >= insX ? delX : insX;
      let y = x - k;
      while (x < n && y < m && A[a0 + x] === B[b0 + y]) {
        x++;
        y++;
      }
      W[wi] = x + 1;
      if (x >= n && y >= m) {
        doneD = d;
        doneK = k;
        break outer;
      }
    }
    // k = d: deletion only, from diagonal d - 1 (index pbase + 2d - 2).
    {
      const s = W[pbase + 2 * d - 2];
      if (s !== 0 && s <= n) {
        let x = s;
        let y = x - d;
        while (x < n && y < m && A[a0 + x] === B[b0 + y]) {
          x++;
          y++;
        }
        W[base + 2 * d] = x + 1;
        if (x >= n && y >= m) {
          doneD = d;
          doneK = d;
          break outer;
        }
      }
    }
  }
  if (doneD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Rebuild the script backwards from (doneD, doneK): at each step the
  // same validity and tie-break rules say whether the last edit was a
  // deletion (from k - 1) or an insertion (from k + 1); the gap between
  // the frontier point and the point after that edit is the snake of kept
  // lines that followed it.
  const rev = [];
  let k = doneK;
  for (let d = doneD; d >= 1; d--) {
    const pbase = (d - 1) * (d - 1);
    let delX = -1;
    if (k > -d) {
      const s = V[pbase + (k - 1) + (d - 1)];
      if (s !== 0 && s <= n) delX = s;
    }
    let insX = -1;
    if (k < d) {
      const s = V[pbase + (k + 1) + (d - 1)];
      if (s !== 0 && s <= m + k + 1) insX = s - 1;
    }
    const isDel = delX >= insX;
    const afterMove = isDel ? delX : insX;
    const snake = V[d * d + k + d] - 1 - afterMove;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    k = isDel ? k - 1 : k + 1;
  }
  const head = V[0] - 1;
  if (head > 0) rev.push({ kind: KEEP, count: head });
  rev.reverse();
  // Merge adjacent runs of one kind (consecutive single-line edits).
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/**
 * The edit runs of the slices A[a0..a1) and B[b0..b1) with the lines
 * interned to small integers first (v1's whole-slice search, kept as the
 * fallback for pieces too big to split profitably). `ids` is a fresh Map.
 */
function editRunsInt(A, a0, a1, B, b0, b1, ids) {
  const n = a1 - a0;
  const m = b1 - b0;
  const ac = new Int32Array(n);
  const bc = new Int32Array(m);
  for (let i = 0; i < n; i++) {
    const key = A[a0 + i];
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    ac[i] = id;
  }
  for (let j = 0; j < m; j++) {
    const key = B[b0 + j];
    let id = ids.get(key);
    if (id === undefined) {
      id = ids.size;
      ids.set(key, id);
    }
    bc[j] = id;
  }
  return editRunsIntCodes(ac, bc);
}

/** The same search as editRunsStr, over interned integer code arrays. */
function editRunsIntCodes(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m === 0 ? [] : [{ kind: INSERT, count: m }];
  if (m === 0) return [{ kind: DELETE, count: n }];
  const maxEdit = n + m;
  {
    let x = 0;
    while (x < n && x < m && a[x] === b[x]) x++;
    V[0] = x + 1;
    if (x >= n && x >= m) return x > 0 ? [{ kind: KEEP, count: x }] : [];
  }
  let doneD = -1;
  let doneK = 0;
  let W = V;
  outer: for (let d = 1; d <= maxEdit; d++) {
    ensureV(d);
    W = V;
    const base = d * d;
    const pbase = (d - 1) * (d - 1);
    W.fill(0, base, base + 2 * d + 1);
    {
      const s = W[pbase];
      if (s !== 0 && s <= m - d + 1) {
        let x = s - 1;
        let y = x + d;
        while (x < n && y < m && a[x] === b[y]) {
          x++;
          y++;
        }
        W[base] = x + 1;
        if (x >= n && y >= m) {
          doneD = d;
          doneK = -d;
          break outer;
        }
      }
    }
    let di = pbase;
    let ii = pbase + 2;
    let wi = base + 2;
    let mk = m - d + 3;
    for (let k = -d + 2; k <= d - 2; k += 2, di += 2, ii += 2, wi += 2, mk += 2) {
      let delX = -1;
      {
        const s = W[di];
        if (s !== 0 && s <= n) delX = s;
      }
      let insX = -1;
      {
        const s = W[ii];
        if (s !== 0 && s <= mk) insX = s - 1;
      }
      if (delX < 0 && insX < 0) continue;
      let x = delX >= insX ? delX : insX;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      W[wi] = x + 1;
      if (x >= n && y >= m) {
        doneD = d;
        doneK = k;
        break outer;
      }
    }
    {
      const s = W[pbase + 2 * d - 2];
      if (s !== 0 && s <= n) {
        let x = s;
        let y = x - d;
        while (x < n && y < m && a[x] === b[y]) {
          x++;
          y++;
        }
        W[base + 2 * d] = x + 1;
        if (x >= n && y >= m) {
          doneD = d;
          doneK = d;
          break outer;
        }
      }
    }
  }
  if (doneD < 0) throw new Error('makefun-diff: the search ended without reaching both ends');
  const rev = [];
  let k = doneK;
  for (let d = doneD; d >= 1; d--) {
    const pbase = (d - 1) * (d - 1);
    let delX = -1;
    if (k > -d) {
      const s = V[pbase + (k - 1) + (d - 1)];
      if (s !== 0 && s <= n) delX = s;
    }
    let insX = -1;
    if (k < d) {
      const s = V[pbase + (k + 1) + (d - 1)];
      if (s !== 0 && s <= m + k + 1) insX = s - 1;
    }
    const isDel = delX >= insX;
    const afterMove = isDel ? delX : insX;
    const snake = V[d * d + k + d] - 1 - afterMove;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    k = isDel ? k - 1 : k + 1;
  }
  const head = V[0] - 1;
  if (head > 0) rev.push({ kind: KEEP, count: head });
  rev.reverse();
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/**
 * The split runs of the middle slices A[a0..a1) and B[b0..b1): the maximal
 * runs of ANCHOR_MIN or more consecutive lines that are unique in both
 * slices and appear in the same order in both, reduced to one monotone
 * chain — the chain of greatest total length. Each is { a, b, len } in
 * absolute indices. Empty when there is nothing to split on.
 *
 * One chain only: a run is a set of lines the greedy path could match,
 * but two runs that cross (one's old lines come first, the other's new
 * lines do) cannot both be on the one monotone greedy path. The generator
 * moves blocks of lines, and a moved block IS such a run at a shifted
 * offset; the stationary runs it crosses outweigh it by far, so the
 * greatest-length chain keeps the stationary runs and drops the moved
 * blocks, which the exact search then deletes and inserts inside a
 * piece, exactly as the full search would. The chain is found by a
 * weighted longest increasing subsequence over the new positions, with a
 * Fenwick tree for the prefix maxima.
 */
function anchorRuns(A, a0, a1, B, b0, b1) {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 || m === 0) return [];
  // One Map: a line's old position, or -1 when it repeats in the old
  // slice; a line seen once in the new slice gains (new position + 1) *
  // MULT beside its old position, and a second new sighting marks it -1.
  // The new position is recorded in newPos as it is found, so there is
  // no third pass over the old slice.
  const map = new Map();
  const newPos = new Int32Array(n).fill(-1);
  for (let i = a0; i < a1; i++) {
    const key = A[i];
    const v = map.get(key);
    if (v === undefined) map.set(key, i);
    else if (v !== -1) map.set(key, -1);
  }
  for (let j = b0; j < b1; j++) {
    const key = B[j];
    const v = map.get(key);
    if (v === undefined || v === -1) continue;
    if (v >= MULT) {
      newPos[(v % MULT) - a0] = -1;
      map.set(key, -1);
      continue;
    }
    newPos[v - a0] = j - b0;
    map.set(key, v + (j + 1) * MULT);
  }
  // Maximal runs where both positions step by 1.
  const cands = [];
  let start = -1;
  let startNew = 0;
  for (let i = 0; i < n; i++) {
    const j = newPos[i];
    if (j >= 0 && start >= 0 && j === startNew + (i - start)) continue;
    if (start >= 0 && i - start >= ANCHOR_MIN) cands.push({ a: a0 + start, b: b0 + startNew, len: i - start });
    if (j >= 0) {
      start = i;
      startNew = j;
    } else start = -1;
  }
  if (start >= 0 && n - start >= ANCHOR_MIN) cands.push({ a: a0 + start, b: b0 + startNew, len: n - start });
  if (cands.length === 0) return [];
  // A run's weight for the chain is its length stretched forward along
  // the equal lines after it, up to the next candidate: the chain must
  // weigh what the path would actually match, and a stretch of kept
  // lines broken by repeated lines (blank, "}", ...) scores its whole
  // length, not just its unique pieces. Without this, a moved block of
  // 26 unique lines outscores a kept stretch of 36 lines of which 9 are
  // repeated, and the chain takes the block the path deletes instead of
  // the stretch the path keeps. The stretch is for weighing only — the
  // chain still splits on the run itself, stretched forward the safe way
  // below.
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const nextA = i + 1 < cands.length ? cands[i + 1].a : a1;
    const nextB = i + 1 < cands.length ? cands[i + 1].b : b1;
    let ext = 0;
    while (c.a + c.len + ext < nextA && c.b + c.len + ext < nextB && A[c.a + c.len + ext] === B[c.b + c.len + ext]) ext++;
    c.weight = c.len + ext;
  }
  // Weighted LIS over the new positions (cands are already in increasing
  // old order, and disjoint in both coordinates): a Fenwick tree over the
  // compressed new positions holds, at each prefix, the best chain ending
  // there and its last run, so each run chains onto the best earlier run
  // that ends before it starts.
  const coords = [];
  for (const c of cands) {
    coords.push(c.b);
    coords.push(c.b + c.len);
  }
  coords.sort((x, y) => x - y);
  const uniq = [];
  for (const x of coords) if (uniq.length === 0 || uniq[uniq.length - 1] !== x) uniq.push(x);
  const indexOf = (x) => {
    let lo = 0;
    let hi = uniq.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (uniq[mid] === x) return mid + 1;
      if (uniq[mid] < x) lo = mid + 1;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const size = uniq.length + 2;
  const bestW = new Float64Array(size);
  const bestR = new Int32Array(size).fill(-1);
  const pred = new Int32Array(cands.length).fill(-1);
  const weight = new Float64Array(cands.length);
  const bitQuery = (idx) => {
    let w = 0;
    let r = -1;
    while (idx > 0) {
      if (bestW[idx] > w) {
        w = bestW[idx];
        r = bestR[idx];
      }
      idx -= idx & -idx;
    }
    return { w, r };
  };
  const bitUpdate = (idx, w, r) => {
    while (idx < size) {
      if (w > bestW[idx]) {
        bestW[idx] = w;
        bestR[idx] = r;
      }
      idx += idx & -idx;
    }
  };
  let bestEnd = -1;
  let bestTotal = 0;
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    // A chain may only use runs ending at or before this one starts;
    // the prefix below c.b holds exactly those (runs are disjoint in
    // the new text, so an earlier run's end <= this start iff its end
    // coordinate is < c.b... a run ending exactly at c.b is fine too,
    // and indexOf(c.b) counts coordinates < c.b plus c.b itself; use
    // the index of c.b so ends at c.b are included).
    const q = bitQuery(indexOf(c.b));
    pred[i] = q.r;
    weight[i] = q.w + c.weight;
    if (weight[i] > bestTotal) {
      bestTotal = weight[i];
      bestEnd = i;
    }
    bitUpdate(indexOf(c.b + c.len), weight[i], i);
  }
  // Walk the chain back from its best end.
  const chain = [];
  for (let i = bestEnd; i >= 0; i = pred[i]) chain.push(cands[i]);
  chain.reverse();
  // Stretch every run FORWARD along the equal lines after it, up to the
  // next run: a run's lines are matched, and the snake holding them runs
  // on while the lines on its diagonal are equal — the forward pass
  // extends every snake as far as it goes — so the whole stretch is on
  // the greedy path and every stretch of kept lines between two runs
  // shrinks to the edit region alone. (Only forward: a snake can START
  // at a run's start, an edit landing exactly there, even when the lines
  // just before it match, so stretching backward would force a split
  // the greedy path does not take.) A run never crosses its neighbour:
  // the stretch stops at the next run's start.
  for (let i = 0; i < chain.length; i++) {
    const r = chain[i];
    const nextA = i + 1 < chain.length ? chain[i + 1].a : a1;
    const nextB = i + 1 < chain.length ? chain[i + 1].b : b1;
    while (r.a + r.len < nextA && r.b + r.len < nextB && A[r.a + r.len] === B[r.b + r.len]) r.len++;
  }
  return chain;
}

/**
 * Repair a chain of split runs: the longest chain can hold a run the
 * greedy path does not take — a run of unique lines at a drift the path
 * never reaches (a tail run past the final drift, say), which no
 * shortest path goes through. Such a run forces a detour: the pieces
 * either side add to more than the whole. So every run is checked
 * against the exact search on the stretch spanning it: if that script
 * does not keep the run's lines, the run is not on the greedy path and
 * is dropped, and the check restarts, since dropping a run moves its
 * neighbours' stretches. A dropped run costs speed only, never the
 * answer: the stretch's own script is the greedy script for it. When
 * the chain will not settle, null asks the caller to fall back to the
 * whole-slice search.
 *
 * The stretch is NOT bounded by the run's immediate neighbours: a moved
 * block is a rigid shift, so its runs share one drift and sit adjacent
 * in the chain, and a stretch bounded by another of the block's runs
 * takes the block's own alignment and clears them all. Instead the
 * stretch spans the run's whole drift plateau — the maximal run of
 * consecutive chain runs at exactly its drift — out to the nearest runs
 * past it on both sides (or the slice ends, which the trim puts on the
 * path), so a whole block is judged against the good runs around it.
 */
function repairChain(A, a0, a1, B, b0, b1, chain) {
  let cur = chain;
  for (let pass = 0; pass < 8; pass++) {
    let dropped = false;
    // Plateaus are maximal runs of consecutive chain runs at exactly
    // one drift. One exact search spans each plateau, out to the nearest
    // runs past it (or the slice ends), and every run in the plateau is
    // judged against that one script: a plateau the path does not take
    // is dropped whole, and a plateau the path takes is kept whole.
    let i = 0;
    while (i < cur.length) {
      const drift = cur[i].b - cur[i].a;
      let j = i;
      while (j + 1 < cur.length && cur[j + 1].b - cur[j + 1].a === drift) j++;
      const pA = i > 0 ? cur[i - 1].a + cur[i - 1].len : a0;
      const pB = i > 0 ? cur[i - 1].b + cur[i - 1].len : b0;
      const nA = j + 1 < cur.length ? cur[j + 1].a : a1;
      const nB = j + 1 < cur.length ? cur[j + 1].b : b1;
      const merged = editRunsStr(A, pA, nA, B, pB, nB);
      // Which runs of this plateau does the stretch's script keep?
      // Walk the script once, marking each plateau run it covers on
      // its diagonal; a run it does not cover is not on the path.
      const keep = new Array(j - i + 1).fill(false);
      let x = pA;
      let y = pB;
      for (const run of merged) {
        if (run.kind === KEEP) {
          for (let k = i; k <= j; k++) {
            const r = cur[k];
            if (!keep[k - i] && x <= r.a && r.a + r.len <= x + run.count && y - x === r.b - r.a) keep[k - i] = true;
          }
          x += run.count;
          y += run.count;
        } else if (run.kind === DELETE) x += run.count;
        else y += run.count;
      }
      let bad = -1;
      for (let k = i; k <= j; k++) if (!keep[k - i]) { bad = k; break; }
      if (bad >= 0) {
        cur = cur.slice(0, bad).concat(cur.slice(bad + 1));
        dropped = true;
        break;
      }
      i = j + 1;
    }
    if (!dropped) return cur;
  }
  return null;
}

/** A line as the patch writes it: its op, the line's text, a newline, and "%" on a line of its own when the line ends its text with no newline. */
function written(op, part, isBare) {
  return isBare ? `${op}${part}\n%\n` : `${op}${part}\n`;
}

/** make.fun's own patch of input.old into input.new, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  // Split on "\n" (the only separator; "\r" stays part of its line).
  // A line's comparison key is its part, except a bare last line, whose
  // key is its part plus "\n" (no part holds a "\n", so a bare "X" and a
  // terminated "X" never collide); the parts stay untouched for output.
  const aParts = input.old.split('\n');
  const bParts = input.new.split('\n');
  const aLast = aParts.length - 1;
  const bLast = bParts.length - 1;
  const aBare = aParts[aLast] !== '';
  const bBare = bParts[bLast] !== '';
  const n = aLast + (aBare ? 1 : 0);
  const m = bLast + (bBare ? 1 : 0);
  const A = aParts.slice();
  const B = bParts.slice();
  if (aBare) A[aLast] = aParts[aLast] + '\n';
  if (bBare) B[bLast] = bParts[bLast] + '\n';

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const a0 = prefix;
  const a1 = n - suffix;
  const b0 = prefix;
  const b1 = m - suffix;

  // The edit runs of the middle slices.
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  let anchors = anchorRuns(A, a0, a1, B, b0, b1);
  // A piece is the stretch between two runs (or an end and a run). When
  // a piece is ever too long, the split buys nothing there, so the whole
  // middle slice goes through the interned search instead. A chain that
  // will not settle under repair does the same.
  let useFallback = anchors.length === 0;
  if (!useFallback) {
    const repaired = repairChain(A, a0, a1, B, b0, b1, anchors);
    if (repaired === null) useFallback = true;
    else anchors = repaired;
  }
  if (!useFallback) {
    let curA = a0;
    let curB = b0;
    for (const r of anchors) {
      if (r.a - curA + (r.b - curB) > FALLBACK_LEN) {
        useFallback = true;
        break;
      }
      curA = r.a + r.len;
      curB = r.b + r.len;
    }
    if (!useFallback && a1 - curA + (b1 - curB) > FALLBACK_LEN) useFallback = true;
  }
  if (useFallback) {
    runs.push(...editRunsInt(A, a0, a1, B, b0, b1, new Map()));
  } else {
    let curA = a0;
    let curB = b0;
    for (const r of anchors) {
      if (r.a > curA || r.b > curB) runs.push(...editRunsStr(A, curA, r.a, B, curB, r.b));
      runs.push({ kind: KEEP, count: r.len });
      curA = r.a + r.len;
      curB = r.b + r.len;
    }
    if (curA < a1 || curB < b1) runs.push(...editRunsStr(A, curA, a1, B, curB, b1));
  }
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // Merge adjacent runs of one kind (a piece's edge keep meets a run's).
  const merged = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else merged.push({ kind: r.kind, count: r.count });
  }

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of merged) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const lastOld = n - 1;
  const lastNew = m - 1;
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, aParts[at], aBare && at === lastOld));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, aParts[c.o + i], aBare && c.o + i === lastOld));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, bParts[c.p + i], bBare && c.p + i === lastNew));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, aParts[at], aBare && at === lastOld));
  }
  return out.join('');
}
