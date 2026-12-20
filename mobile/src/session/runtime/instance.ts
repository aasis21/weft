import { createSessionRuntime } from './sessionRuntime';

/**
 * The app-wide runtime: one store and one Station channel per paired laptop. Tests never import
 * this; they build isolated runtimes with `createSessionRuntime()`.
 */
export const sessionRuntime = createSessionRuntime();
