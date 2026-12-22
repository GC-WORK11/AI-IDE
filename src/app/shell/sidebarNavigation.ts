/** The project a `Project: Previous` / `Project: Next` step is heading to. */
let projectStep: { to: string; direction: 1 | -1 } | null = null;

/**
 * Notes which way a project step runs, so a step that wraps past the last
 * project to the first (or back) still slides on in that direction.
 */
export function noteProjectStep(to: string, delta: number) {
  projectStep = { to, direction: delta < 0 ? -1 : 1 };
}

export function takeProjectStep() {
  const step = projectStep;
  projectStep = null;
  return step;
}
