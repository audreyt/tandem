// The error a promise rejects with. Awaiting the promise directly matters:
// `expect(promise).rejects` on a promise that is still pending does not see
// a rejection caused by socket I/O until some timer wakes the loop.
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected the promise to reject, but it resolved");
}
