// Nonogram solver for make.fun bounty nonogram-solver-01-run-20261202.
//
// Own implementation, written fresh for this entry. Strategy, in order:
//   1. Exact line solving: forward/backward dynamic programming over each
//      row and column, iterated to a fixed point (propagation).
//   2. Probing at the root: every still-unknown cell is tried both ways
//      with line solving; a value that contradicts is ruled out, and cells
//      both trials agree on are kept.
//   3. Depth-first search that branches on a whole line at a time: among
//      the most constrained lines it picks the one with the fewest
//      placements and tries each placement in turn. When every line still
//      has many placements it falls back to branching on a single cell.
//      Branching on a line is much stronger than branching on a cell,
//      because one placement settles the entire line at once.
//
// Determinism: every budget is counted in work units (line solves and
// enumerated placements), never in wall-clock time. The program reads no
// clock, no environment variable other than the two input/output directory
// overrides the harness documents, and no file outside the input directory.
// Two runs therefore write byte-identical outputs.
//
// If a puzzle is not solved inside its work budget, a valid-format grid is
// still written for it (unknown cells as '.'), so the entry always passes
// the format gate on every instance.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Clue = number[];

interface Puzzle {
  width: number;
  height: number;
  rows: Clue[];
  cols: Clue[];
}

type SolveStatus = 'solved' | 'stuck' | 'contradiction';

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const parts = lines[0]!.trim().split(/\s+/);
  const width = Number(parts[0]);
  const height = Number(parts[1]);
  const clue = (line: string): Clue =>
    line.trim() === '0' ? [] : line.trim().split(/\s+/).map(Number);
  const rows: Clue[] = [];
  const cols: Clue[] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]!));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]!));
  return { width, height, rows, cols };
}

function gridText(p: Puzzle, grid: Int8Array): string {
  const out: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let row = '';
    for (let x = 0; x < p.width; x++) row += grid[y * p.width + x] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

// Work budget (in line solves) per puzzle, by area. Puzzles are solved
// smallest first so a big puzzle can never starve the small ones. The big
// puzzles (60-70 a side) do not solve inside any budget the 60-second wall
// allows — the kit's own reference search fails them at 2M work too — so
// their budget is deliberately small: enough for the search to try, small
// enough that four failed big puzzles cannot eat the run's wall budget.
function budgetFor(p: Puzzle): number {
  const area = p.width * p.height;
  if (area <= 900) return 200000;
  if (area <= 2500) return 300000;
  return 150000;
}

class Solver {
  p: Puzzle;
  work = 0;
  budget: number;
  // Effective cap for the current phase (probe runs under a tighter cap
  // than the puzzle budget; only passing the real budget exhausts the run).
  cap: number;
  exhausted = false;

  // Scratch, allocated once and reused by every line solve so the hot loop
  // never allocates. Sized for the longest line / longest clue list.
  maxL: number;
  maxK: number;
  fwd: Uint8Array;
  bwd: Uint8Array;
  prefE: Int32Array;
  prefF: Int32Array;
  canEmpty: Uint8Array;
  fillMark: Int32Array;
  rowLine: Int8Array;
  rowOut: Int8Array;
  colLine: Int8Array;
  colOut: Int8Array;
  placeBuf: Int8Array;
  changed: number[] = [];
  stamp: Int32Array;
  stampMark = 0;

  constructor(p: Puzzle, budget: number) {
    this.p = p;
    this.budget = budget;
    this.cap = budget;
    this.maxL = Math.max(p.width, p.height);
    let maxK = 0;
    for (const c of p.rows) maxK = Math.max(maxK, c.length);
    for (const c of p.cols) maxK = Math.max(maxK, c.length);
    this.maxK = maxK;
    this.fwd = new Uint8Array((maxK + 1) * (this.maxL + 1));
    this.bwd = new Uint8Array((maxK + 1) * (this.maxL + 2));
    this.prefE = new Int32Array(this.maxL + 1);
    this.prefF = new Int32Array(this.maxL + 1);
    this.canEmpty = new Uint8Array(this.maxL);
    this.fillMark = new Int32Array(this.maxL + 1);
    this.rowLine = new Int8Array(this.maxL);
    this.rowOut = new Int8Array(this.maxL);
    this.colLine = new Int8Array(this.maxL);
    this.colOut = new Int8Array(this.maxL);
    this.placeBuf = new Int8Array(this.maxL);
    this.stamp = new Int32Array(p.width * p.height);
  }

  // Fill prefix counts and the forward/backward reachability tables for one
  // line. fwd[j][i]: the first j blocks fit inside cells [0, i).
  // bwd[j][i]: blocks j..k-1 fit inside cells [i, L). Returns false when no
  // arrangement of the clue fits the line's known cells at all.
  computeReach(line: Int8Array, clue: Clue): boolean {
    const L = line.length;
    const k = clue.length;
    const S = L + 1;
    const T = L + 2;
    const { prefE, prefF, fwd, bwd } = this;
    prefE[0] = 0;
    prefF[0] = 0;
    for (let i = 0; i < L; i++) {
      prefE[i + 1] = prefE[i] + (line[i] === EMPTY ? 1 : 0);
      prefF[i + 1] = prefF[i] + (line[i] === FILLED ? 1 : 0);
    }
    const noEmpty = (a: number, b: number): boolean => prefE[b] - prefE[a] === 0;
    const noFilled = (a: number, b: number): boolean => prefF[b] - prefF[a] === 0;
    for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
    // Boundary cells the loops below never write: no block fits in zero
    // cells, and blocks remain after the line ends. They MUST be zeroed
    // every call: these tables are reused scratch, and a stale 1 from a
    // previous line of a different length would make the tables claim
    // arrangements that do not exist.
    for (let j = 1; j <= k; j++) fwd[j * S] = 0;
    for (let j = 0; j <= k; j++) bwd[j * T + L] = 0;
    for (let j = 0; j <= k; j++) bwd[j * T + L + 1] = 0;
    for (let j = 1; j <= k; j++) {
      const len = clue[j - 1]!;
      const base = j * S;
      const prev = (j - 1) * S;
      for (let i = 1; i <= L; i++) {
        let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
        if (!ok) {
          const s = i - len;
          if (s >= 0 && noEmpty(s, i)) {
            if (j === 1) ok = fwd[s] === 1;
            else ok = s >= 1 && line[s - 1] !== FILLED && fwd[prev + s - 1] === 1;
          }
        }
        fwd[base + i] = ok ? 1 : 0;
      }
    }
    if (fwd[k * S + L] !== 1) return false;
    for (let i = 0; i <= L; i++) bwd[k * T + i] = noFilled(i, L) ? 1 : 0;
    for (let j = k - 1; j >= 0; j--) {
      const len = clue[j]!;
      const base = j * T;
      const next = (j + 1) * T;
      for (let i = L - 1; i >= 0; i--) {
        let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
        if (!ok) {
          const e = i + len;
          if (e <= L && noEmpty(i, e)) {
            if (j === k - 1) ok = bwd[k * T + e] === 1;
            else ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
          }
        }
        bwd[base + i] = ok ? 1 : 0;
      }
    }
    return true;
  }

  // Solve one line exactly: write every cell all arrangements agree on into
  // `out` (FILLED / EMPTY / UNKNOWN). Returns false on contradiction.
  solveLine(line: Int8Array, clue: Clue, out: Int8Array): boolean {
    const L = line.length;
    const k = clue.length;
    const S = L + 1;
    const T = L + 2;
    if (!this.computeReach(line, clue)) return false;
    const { prefE, prefF, fwd, bwd, canEmpty, fillMark } = this;
    const noEmpty = (a: number, b: number): boolean => prefE[b] - prefE[a] === 0;
    for (let c = 0; c < L; c++) canEmpty[c] = 0;
    for (let c = 0; c < L; c++) {
      if (line[c] === FILLED) continue;
      for (let j = 0; j <= k; j++) {
        if (fwd[j * S + c] === 1 && bwd[j * T + c + 1] === 1) {
          canEmpty[c] = 1;
          break;
        }
      }
    }
    for (let i = 0; i <= L; i++) fillMark[i] = 0;
    for (let j = 0; j < k; j++) {
      const len = clue[j]!;
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        const left =
          j === 0
            ? fwd[s] === 1
            : s >= 1 && line[s - 1] !== FILLED && fwd[j * S + s - 1] === 1;
        if (!left) continue;
        const e = s + len;
        const right =
          j === k - 1
            ? bwd[k * T + e] === 1
            : e < L && line[e] !== FILLED && bwd[(j + 1) * T + e + 1] === 1;
        if (!right) continue;
        fillMark[s]++;
        fillMark[e]--;
      }
    }
    let run = 0;
    for (let c = 0; c < L; c++) {
      run += fillMark[c];
      const f = run > 0;
      const e = canEmpty[c] === 1;
      if (line[c] === FILLED && !f) return false;
      if (line[c] === EMPTY && !e) return false;
      if (!f && !e) return false;
      out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
    }
    return true;
  }

  // Does a fully known line match its clue? Cheap O(L) check used to catch
  // a wrong full line early, without paying for a full DP solve.
  lineMatches(line: Int8Array, clue: Clue): boolean {
    let j = 0;
    let run = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === FILLED) {
        run++;
      } else if (run > 0) {
        if (j >= clue.length || clue[j] !== run) return false;
        j++;
        run = 0;
      }
    }
    if (run > 0) {
      if (j >= clue.length || clue[j] !== run) return false;
      j++;
    }
    return j === clue.length;
  }

  verify(grid: Int8Array): boolean {
    const { width: W, height: H, rows, cols } = this.p;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) this.rowLine[x] = grid[y * W + x];
      if (!this.lineMatches(this.rowLine.subarray(0, W), rows[y]!)) return false;
    }
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) this.colLine[y] = grid[y * W + x];
      if (!this.lineMatches(this.colLine.subarray(0, H), cols[x]!)) return false;
    }
    return true;
  }

  // Propagate line solving to a fixed point, in place. Only lines flagged
  // dirty are solved; a changed cell dirties the perpendicular line. The
  // indices of changed cells are left in `this.changed`.
  lineSolve(
    grid: Int8Array,
    dirtyRows: Uint8Array | null,
    dirtyCols: Uint8Array | null,
  ): SolveStatus {
    const { width: W, height: H, rows, cols } = this.p;
    const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
    const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
    this.changed.length = 0;
    for (let more = true; more; ) {
      more = false;
      for (let y = 0; y < H; y++) {
        if (!rowDirty[y]) continue;
        rowDirty[y] = 0;
        let unknown = 0;
        for (let x = 0; x < W; x++) {
          this.rowLine[x] = grid[y * W + x];
          if (this.rowLine[x] === UNKNOWN) unknown++;
        }
        if (unknown === 0) {
          if (!this.lineMatches(this.rowLine.subarray(0, W), rows[y]!)) {
            return 'contradiction';
          }
          continue;
        }
        if (++this.work > this.cap) {
          if (this.work > this.budget) this.exhausted = true;
          return 'stuck';
        }
        if (!this.solveLine(this.rowLine.subarray(0, W), rows[y]!, this.rowOut)) {
          return 'contradiction';
        }
        for (let x = 0; x < W; x++) {
          if (this.rowOut[x] !== this.rowLine[x]) {
            grid[y * W + x] = this.rowOut[x];
            colDirty[x] = 1;
            this.changed.push(y * W + x);
            more = true;
          }
        }
      }
      for (let x = 0; x < W; x++) {
        if (!colDirty[x]) continue;
        colDirty[x] = 0;
        let unknown = 0;
        for (let y = 0; y < H; y++) {
          this.colLine[y] = grid[y * W + x];
          if (this.colLine[y] === UNKNOWN) unknown++;
        }
        if (unknown === 0) {
          if (!this.lineMatches(this.colLine.subarray(0, H), cols[x]!)) {
            return 'contradiction';
          }
          continue;
        }
        if (++this.work > this.cap) {
          if (this.work > this.budget) this.exhausted = true;
          return 'stuck';
        }
        if (!this.solveLine(this.colLine.subarray(0, H), cols[x]!, this.colOut)) {
          return 'contradiction';
        }
        for (let y = 0; y < H; y++) {
          if (this.colOut[y] !== this.colLine[y]) {
            grid[y * W + x] = this.colOut[y];
            rowDirty[y] = 1;
            this.changed.push(y * W + x);
            more = true;
          }
        }
      }
    }
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
    return this.verify(grid) ? 'solved' : 'contradiction';
  }

  // All placements of a line's clue consistent with its known cells, at most
  // `cap` of them. A returned array of length `cap` means "cap or more".
  // Each placement is a full line: FILLED where a block sits, EMPTY elsewhere.
  enumeratePlacements(line: Int8Array, clue: Clue, cap: number): Int8Array[] {
    const L = line.length;
    const k = clue.length;
    const T = L + 2;
    if (!this.computeReach(line, clue)) return [];
    const { prefF, bwd, placeBuf } = this;
    const noFilled = (a: number, b: number): boolean => prefF[b] - prefF[a] === 0;
    const noEmpty = (a: number, b: number): boolean =>
      this.prefE[b] - this.prefE[a] === 0;
    const out: Int8Array[] = [];
    for (let i = 0; i < L; i++) placeBuf[i] = EMPTY;
    const rec = (j: number, pos: number): void => {
      if (out.length >= cap) return;
      if (j === k) {
        if (noFilled(pos, L)) out.push(placeBuf.slice());
        return;
      }
      if (bwd[j * T + pos] !== 1) return;
      const len = clue[j]!;
      for (let s = pos; s + len <= L; s++) {
        if (!noFilled(pos, s)) break;
        if (!noEmpty(s, s + len)) continue;
        const e = s + len;
        for (let i = s; i < e; i++) placeBuf[i] = FILLED;
        if (j === k - 1) {
          // Last block: the tail after it must hold no filled cell.
          if (noFilled(e, L)) out.push(placeBuf.slice());
        } else {
          // More blocks follow: need a separator cell, then room for them.
          if (e < L && line[e] !== FILLED && bwd[(j + 1) * T + e + 1] === 1) {
            rec(j + 1, e + 1);
          }
        }
        for (let i = s; i < e; i++) placeBuf[i] = EMPTY;
        if (out.length >= cap) return;
      }
    };
    rec(0, 0);
    // Charge the DP table plus the emitted placements, so the work budget
    // tracks the real cost of this call.
    this.work += 2 + out.length;
    return out;
  }

  // Probing on `grid`, in place: try every unknown cell both ways with line
  // solving. A value that contradicts is ruled out; cells both trials agree
  // on are kept. Runs at most `maxPasses` passes over the unknown cells.
  // Returns 'solved' if probing finished the puzzle.
  probe(grid: Int8Array, maxPasses: number): SolveStatus {
    const { width: W, height: H } = this.p;
    for (let pass = 0; pass < maxPasses; pass++) {
      let moved = false;
      for (let cell = 0; cell < grid.length; cell++) {
        if (grid[cell] !== UNKNOWN) continue;
        if (this.exhausted || this.work >= this.cap) return 'stuck';
        const y = (cell / W) | 0;
        const x = cell % W;
        const dr = new Uint8Array(H);
        const dc = new Uint8Array(W);
        dr[y] = 1;
        dc[x] = 1;
        const gA = grid.slice();
        gA[cell] = FILLED;
        const sA = this.lineSolve(gA, dr, dc);
        const changedA = this.changed.slice();
        if (sA === 'solved') {
          grid.set(gA);
          return 'solved';
        }
        const gB = grid.slice();
        gB[cell] = EMPTY;
        const sB = this.lineSolve(gB, dr, dc);
        const changedB = this.changed.slice();
        if (sB === 'solved') {
          grid.set(gB);
          return 'solved';
        }
        if (this.exhausted || this.work >= this.cap) return 'stuck';
        if (sA === 'contradiction' && sB === 'contradiction') return 'contradiction';
        if (sA === 'contradiction') {
          grid.set(gB);
          moved = true;
          continue;
        }
        if (sB === 'contradiction') {
          grid.set(gA);
          moved = true;
          continue;
        }
        // Cells both trials settled the same way, that this grid has not.
        this.stampMark++;
        const mark = this.stampMark;
        for (const i of changedB) this.stamp[i] = mark;
        let any = false;
        for (const i of changedA) {
          if (this.stamp[i] !== mark) continue;
          if (gA[i] !== UNKNOWN && gA[i] === gB[i] && grid[i] === UNKNOWN) {
            grid[i] = gA[i];
            any = true;
          }
        }
        if (any) {
          moved = true;
          const s = this.lineSolve(grid, null, null);
          if (s !== 'stuck') return s;
          if (this.exhausted || this.work >= this.cap) return 'stuck';
        }
      }
      if (!moved) break;
    }
    return 'stuck';
  }

  // Pick the branch line: the lines with the fewest unknown cells are the
  // most constrained, so only the three best are priced by placement count
  // (pricing every line each node would cost more than the search itself).
  // Returns a line branch when the cheapest line's placement count is
  // exact, else a single-cell branch on the most constrained line's first
  // unknown cell.
  chooseBranch(grid: Int8Array): Branch {
    const { width: W, height: H, rows, cols } = this.p;
    const rowUnk = new Int32Array(H);
    const colUnk = new Int32Array(W);
    const rowFirst = new Int32Array(H).fill(-1);
    const colFirst = new Int32Array(W).fill(-1);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (grid[y * W + x] === UNKNOWN) {
          rowUnk[y]++;
          colUnk[x]++;
          if (rowFirst[y] < 0) rowFirst[y] = y * W + x;
          if (colFirst[x] < 0) colFirst[x] = y * W + x;
        }
      }
    }
    const cands: { isRow: boolean; idx: number; unk: number }[] = [];
    for (let y = 0; y < H; y++) if (rowUnk[y] > 0) cands.push({ isRow: true, idx: y, unk: rowUnk[y]! });
    for (let x = 0; x < W; x++) if (colUnk[x] > 0) cands.push({ isRow: false, idx: x, unk: colUnk[x]! });
    cands.sort((a, b) => a.unk - b.unk || (a.isRow === b.isRow ? 0 : a.isRow ? -1 : 1) || a.idx - b.idx);
    const CAP = 33;
    let best: { isRow: boolean; idx: number; unk: number; placements: Int8Array[] } | null = null;
    const take = Math.min(3, cands.length);
    for (let n = 0; n < take; n++) {
      const c = cands[n]!;
      const line = new Int8Array(c.isRow ? W : H);
      if (c.isRow) {
        for (let x = 0; x < W; x++) line[x] = grid[c.idx * W + x];
      } else {
        for (let y = 0; y < H; y++) line[y] = grid[y * W + c.idx];
      }
      const clue = c.isRow ? rows[c.idx]! : cols[c.idx]!;
      const placements = this.enumeratePlacements(line, clue, CAP);
      if (this.exhausted) break;
      const cand = { isRow: c.isRow, idx: c.idx, unk: c.unk, placements };
      if (
        best === null ||
        cand.placements.length < best.placements.length ||
        (cand.placements.length === best.placements.length && cand.unk < best.unk)
      ) {
        best = cand;
      }
      if (best.placements.length <= 2) break;
    }
    if (best !== null && best.placements.length < CAP) {
      return { type: 'line', isRow: best.isRow, idx: best.idx, placements: best.placements, cell: -1 };
    }
    const first = cands[0]!;
    const cell = first.isRow ? rowFirst[first.idx]! : colFirst[first.idx]!;
    return { type: 'cell', isRow: false, idx: -1, placements: [], cell };
  }

  // Depth-first search with an explicit stack (recursion depth can reach
  // thousands of branches on big puzzles). Each frame tries the next option
  // of its branch line or cell on a copy of the grid.
  search(grid: Int8Array): Int8Array | null {
    interface Frame {
      grid: Int8Array;
      branch: Branch | null;
      next: number;
    }
    const stack: Frame[] = [{ grid, branch: null, next: 0 }];
    const { width: W, height: H } = this.p;
    while (stack.length > 0) {
      if (this.exhausted) return null;
      const frame = stack[stack.length - 1]!;
      if (frame.branch === null) {
        // Probing at every search node: each node's grid is probed once
        // before branching. This is what cracks the medium puzzles (the
        // root probe alone does not: the first branch unlocks deductions
        // line solving cannot see). Each probe is capped at 8,000 work
        // units and runs one pass, so the cost stays proportional to the
        // search itself; the puzzle budget caps the total either way.
        if (stack.length > 1) {
          const savedCap = this.cap;
          this.cap = Math.min(this.budget, this.work + 8000);
          const pr = this.probe(frame.grid, 1);
          this.cap = savedCap;
          if (pr === 'solved') return frame.grid;
          if (pr === 'contradiction' || this.exhausted) {
            stack.pop();
            continue;
          }
        }
        let unknown = -1;
        for (let i = 0; i < frame.grid.length; i++) {
          if (frame.grid[i] === UNKNOWN) {
            unknown = i;
            break;
          }
        }
        if (unknown === -1) {
          if (this.verify(frame.grid)) return frame.grid;
          stack.pop();
          continue;
        }
        const branch = this.chooseBranch(frame.grid);
        if (this.exhausted) return null;
        if (branch.type === 'line' && branch.placements.length === 1) {
          // A line with a single placement is forced: apply and propagate
          // in place instead of branching.
          this.applyPlacement(frame.grid, branch, 0);
          const st = this.lineSolve(frame.grid, null, null);
          if (st === 'solved') return frame.grid;
          if (st === 'contradiction' || this.exhausted) {
            stack.pop();
            continue;
          }
          continue;
        }
        frame.branch = branch;
        frame.next = 0;
      }
      const branch = frame.branch!;
      const total = branch.type === 'line' ? branch.placements.length : 2;
      if (frame.next >= total) {
        stack.pop();
        continue;
      }
      const opt = frame.next++;
      const child = frame.grid.slice();
      const dr = new Uint8Array(H);
      const dc = new Uint8Array(W);
      if (branch.type === 'line') {
        this.applyPlacement(child, branch, opt);
        if (branch.isRow) {
          dr[branch.idx] = 1;
          dc.fill(1);
        } else {
          dc[branch.idx] = 1;
          dr.fill(1);
        }
      } else {
        child[branch.cell] = opt === 0 ? FILLED : EMPTY;
        dr[(branch.cell / W) | 0] = 1;
        dc[branch.cell % W] = 1;
      }
      const st = this.lineSolve(child, dr, dc);
      if (st === 'solved') return child;
      if (st === 'contradiction' || this.exhausted) continue;
      stack.push({ grid: child, branch: null, next: 0 });
    }
    return null;
  }

  applyPlacement(grid: Int8Array, branch: Branch, opt: number): void {
    const { width: W } = this.p;
    const pl = branch.placements[opt]!;
    if (branch.isRow) {
      for (let x = 0; x < W; x++) grid[branch.idx * W + x] = pl[x]!;
    } else {
      for (let y = 0; y < this.p.height; y++) grid[y * W + branch.idx] = pl[y]!;
    }
  }

  solve(): Int8Array {
    const { width: W, height: H } = this.p;
    const grid = new Int8Array(W * H);
    const first = this.lineSolve(grid, null, null);
    if (first === 'solved') return grid;
    if (first !== 'contradiction' && !this.exhausted) {
      // Root probing: one full pass is usually enough to settle the
      // medium puzzles; a second pass only if the first one moved cells.
      // The probe runs under its own tighter cap so it can never eat the
      // whole puzzle budget; the DFS phase below gets the rest.
      const probeCap = Math.min(this.budget, this.work + 150000);
      const savedCap = this.cap;
      this.cap = probeCap;
      const pr = this.probe(grid, 2);
      this.cap = savedCap;
      if (pr === 'solved') return grid;
      if (pr === 'contradiction') return grid;
    }
    if (this.exhausted) return grid;
    const found = this.search(grid);
    if (found !== null) return found;
    return grid;
  }
}

interface Branch {
  type: 'line' | 'cell';
  isRow: boolean;
  idx: number;
  placements: Int8Array[];
  cell: number;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ids = readdirSync(I).sort();
const puzzles: { id: string; puzzle: Puzzle }[] = [];
for (const id of ids) {
  const puzzle = parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  puzzles.push({ id, puzzle });
}
// Smallest first: a big puzzle can never eat the budget the small ones need.
puzzles.sort((a, b) => a.puzzle.width * a.puzzle.height - b.puzzle.width * b.puzzle.height);

for (const { id, puzzle } of puzzles) {
  let grid: Int8Array;
  try {
    const solver = new Solver(puzzle, budgetFor(puzzle));
    grid = solver.solve();
  } catch {
    grid = new Int8Array(puzzle.width * puzzle.height);
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}
