/** Named one-shot timers for one session or laptop; re-arming a name replaces its timer. */
export class NamedTimers<Name extends string> {
  private readonly timers = new Map<Name, ReturnType<typeof setTimeout>>();

  arm(name: Name, fn: () => void, ms: number): void {
    this.clear(name);
    this.timers.set(name, setTimeout(() => {
      this.timers.delete(name);
      fn();
    }, ms));
  }

  clear(name: Name): void {
    const handle = this.timers.get(name);
    if (handle === undefined) return;
    clearTimeout(handle);
    this.timers.delete(name);
  }

  has(name: Name): boolean {
    return this.timers.has(name);
  }

  dispose(): void {
    for (const handle of this.timers.values()) clearTimeout(handle);
    this.timers.clear();
  }
}
