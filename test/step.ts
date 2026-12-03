// Named check inside one test. Vitest has no dynamic subtest, so a failing
// check is rethrown with its own name prefixed: the report still says which
// viewport or interaction broke, without turning one browser session into
// several tests that each pay the launch cost.
export async function step(name: string, check: () => unknown | Promise<unknown>): Promise<void> {
  try {
    await check();
  } catch (error) {
    if (error instanceof Error && !error.message.startsWith(`${name}: `)) error.message = `${name}: ${error.message}`;
    throw error;
  }
}
