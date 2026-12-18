// A rendezvous for two fixture effects: `a-waits` finishes only after
// `b-releases` ran, which can happen only when both were started together.

let gate = Promise.withResolvers<void>();

export function open(): void {
  gate.resolve();
}

export async function passed(): Promise<void> {
  await gate.promise;
  gate = Promise.withResolvers<void>();
}
