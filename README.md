# nonogram-solver-01

A nonogram solver for the make.fun bounty
[nonogram-solver-01-run-20261202](https://make.fun/bounty/nonogram-solver-01-run-20261202):
one program answers 10 nonogram puzzles in a single run.

## How it solves

1. **Exact line solving** — forward/backward dynamic programming over each
   row and column, iterated to a fixed point (propagation). A line is solved
   by weighing every placement of its blocks that fits the known cells and
   keeping the cells all placements agree on.
2. **Probing** — at the root, and at every search node, each still-unknown
   cell is tried both ways with line solving: a value that contradicts is
   ruled out, and cells both trials agree on are kept. Each probe is capped
   in work units and runs one pass.
3. **Depth-first search** — branching on a whole line at a time: among the
   most constrained lines it picks the one with the fewest placements and
   tries each placement in turn. When every line still has many placements
   it falls back to branching on a single cell.

## Determinism and budgets

Every budget is counted in **work units** (line solves and enumerated
placements), never in wall-clock time. The program reads no clock, no
environment variable other than the two input/output directory overrides
the harness documents, and no file outside the input directory — so two
runs write byte-identical outputs.

Puzzles are solved smallest first, each with its own work budget
(small 200,000, medium 300,000, large 150,000). A puzzle that is not solved
inside its budget still gets a valid-format grid (unknown cells as `.`), so
the entry always passes the format gate on every instance.

## Run locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=kit/practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` is plain TypeScript with erasable syntax only (Node 22 runs it
directly), standard library only, no dependencies.

## Practice results

Practice set, graded with the kit's official local grader
(`grade-local --kit kit --bot <this directory> --driver process`):

- **Score 600,000 (6 of 10 solved)** — i001, i002, i003, i004, i005, i006.
- The four 60–70-a-side puzzles stay unsolved inside the wall budget; the
  kit's own reference search fails them too at 2M work units.
- Total wall time ≈ 18 s (limit 60 s); two runs byte-identical.

See `BUILD.md` for the design decisions and the full numbers.
