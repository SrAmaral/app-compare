'use strict';

const LIMITER_STOPPED = Symbol('limiter-stopped');

// Fila com limite de concorrencia. stop() descarta o que ainda esta na fila
// (resolvendo com LIMITER_STOPPED) e deixa as tarefas ativas terminarem.
function createConcurrencyLimiter(maxConcurrent) {
  let activeCount = 0;
  const queue = [];
  let stopped = false;

  function runNext() {
    if (stopped || activeCount >= maxConcurrent || queue.length === 0) {
      return;
    }

    const { task, resolve, reject } = queue.shift();
    activeCount += 1;

    Promise.resolve()
      .then(task)
      .then(resolve, reject)
      .finally(() => {
        activeCount -= 1;
        runNext();
      });
  }

  return {
    run(task) {
      if (stopped) {
        return Promise.resolve(LIMITER_STOPPED);
      }

      return new Promise((resolve, reject) => {
        queue.push({ task, resolve, reject });
        runNext();
      });
    },
    stop() {
      stopped = true;
      while (queue.length > 0) {
        queue.shift().resolve(LIMITER_STOPPED);
      }
    },
    get stopped() {
      return stopped;
    },
    getStats() {
      return { activeCount, queuedCount: queue.length };
    }
  };
}

module.exports = { createConcurrencyLimiter, LIMITER_STOPPED };
