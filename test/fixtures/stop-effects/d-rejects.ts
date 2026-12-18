export const name = "d-rejects";

class FixtureError extends Error {
  readonly code = "EFIXTURE";

  constructor() {
    super("fixture effect rejects");
    this.name = "FixtureError";
  }
}

export function run(): Promise<void> {
  return Promise.reject(new FixtureError());
}
