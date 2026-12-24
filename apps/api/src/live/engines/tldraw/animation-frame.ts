const scope = globalThis as {
  requestAnimationFrame?: (callback: (time: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
};

// tldraw schedules presence with requestAnimationFrame unless NODE_ENV is "test".
scope.requestAnimationFrame ??= (callback) =>
  Number(setTimeout(() => callback(performance.now()), 1_000 / 60));
scope.cancelAnimationFrame ??= (id) => clearTimeout(id);
