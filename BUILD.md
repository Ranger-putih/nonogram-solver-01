# BUILD — nonogram-solver-01

Entry for make.fun bounty `nonogram-solver-01-run-20261202` ($150, metric
judge, 10 puzzles, 1,000,000 max). Built in one fresh session on 2 Dec 2026
from the research in `../riset.md`. The solver is original code written in
this session; the kit baseline (`kit/baselines/line-guess/nonogram.mjs`) was
used only as an algorithm reference — no kit file was copied into the repo.

## Design

- **Line solving (exact).** Forward/backward DP over each row/column,
  iterated to a fixed point. A line's forced cells are the cells every
  placement of its blocks agrees on. Scratch tables are allocated once and
  reused; the DP's boundary cells are re-zeroed on every call (a stale-1
  bug from reused scratch was found and fixed during testing — it made the
  backward table over-permissive and placement enumeration explode).
- **Probing.** At the root and at every search node, each unknown cell is
  tried both ways with line solving; a contradicting value is ruled out and
  cells both trials agree on are kept. One pass per node, capped at 8,000
  work units per node. Probing during search (not just at the root) is what
  cracks the medium puzzles — i005 fails with root-only probing.
- **Search.** Depth-first, explicit stack, branching on a whole line at a
  time: among the three lines with the fewest unknown cells, the one with
  the fewest placements (cap 33) is branched over, placement by placement.
  When every candidate line has ≥33 placements, it falls back to branching
  on a single cell (filled first).
- **Budgets (work units, never wall clock).** Small (≤30 a side) 200,000;
  medium (40–50) 300,000; large (60–70) 150,000. Puzzles are solved
  smallest first. A puzzle that exhausts its budget still gets a
  valid-format grid (unknown cells as `.`), so the entry always passes the
  format gate on all 10 instances.

## Grade-local results (official, practice set)

Command: `node kit/cli/makefun.mjs grade-local --kit kit --bot build
--driver process`

| Puzzle | Size | Result |
|---|---|---|
| i001 | 22×17 | solved (1,000,000) |
| i002 | 23×20 | solved (1,000,000) |
| i003 | 30×24 | solved (1,000,000) |
| i004 | 26×21 | solved (1,000,000) |
| i005 | 44×43 | solved (1,000,000) |
| i006 | 49×40 | solved (1,000,000) |
| i007 | 61×66 | unsolved (0) |
| i008 | 60×67 | unsolved (0) |
| i009 | 65×69 | unsolved (0) |
| i010 | 65×68 | unsolved (0) |

- **Score: 600,000 (6/10)** — above the house baseline line-guess 1.0.0
  (200,000), so the entry qualifies for a prize place.
- **answered 10, passed 1** (every instance answered in valid format).
- **Wall: execution 1 18.2 s, execution 2 18.2 s** of the 60 s budget.
- **Determinism: "L1 regrade reproduced byte for byte"**; a manual
  double run also diffed identical on all 10 `solution.txt` files.
- **Size: 29,200 bytes over 3 files** (grader count; `du` 29,177) — well
  under the 1 MiB cap.
- **Eligible: ranked yes, prize yes.**

## Stop-gate

Practice ≥600,000 ✓ (600,000) · wall <30 s ✓ (18.2 s) · deterministic ✓ —
**PASSED.**

## What was tried and did not help the large puzzles

- Probing only at the root: i005 fails (300k budget burned in DFS).
- Probing capped to depth ≤1 or ≤2 instead of every node: i005 regresses
  (depth ≤1) or also fails (depth ≤2) — the medium puzzles need probing
  at every node.
- Stronger node probing (2 passes, 20,000-unit cap) with a 500k budget on
  i007: still unsolved in 13.5 s. The kit's own reference search also fails
  i007/i008 at 2M work units, so the 60–70 puzzles are out of reach of this
  search family inside the 60 s wall.

## Most promising next tuning idea

Make the line solver itself 3–4× faster (e.g. a bitset placement-counting
implementation instead of per-cell DP tables) so the same wall budget buys
several million work units instead of ~1M — that is the only change that
could plausibly move a 60–70 puzzle from "budget exhausted" to "solved",
since stronger probing and deeper budgets were both measured and failed.
Alternatively, try a second DFS pass on the large puzzles with the branch
order reversed, in case a solution sits early in the reversed order.

## Files

- `main.ts` — the solver (Node 22 erasable TS, stdlib only).
- `README.md` — what it is, how it solves, how to run.
- `LICENSE` — MIT, SPDX identifier on the first line.
