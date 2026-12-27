/** Waits until the condition holds, looking every few milliseconds; fails after `ms`. For work a loop does in the background. */
export async function eventually(condition: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("the condition did not come true in time");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
