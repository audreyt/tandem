import { passed } from "./_gate.ts";

export const name = "a-waits";

export async function run(): Promise<void> {
  await passed();
}
