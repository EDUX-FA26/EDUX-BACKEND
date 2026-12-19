// Process-local bounded queue. The deployed AI gateway must also enforce its own limit.
let active = 0;
const waiting = [];
function drain() {
  while (waiting.length && active < waiting[0].limit) {
    const job = waiting.shift();
    clearTimeout(job.timer);
    active++;
    Promise.resolve().then(job.task).then(job.resolve, job.reject).finally(() => {
      active--;
      drain();
    });
  }
}

function enqueue(task, { limit, maxQueued, deadline }) {
  if (active >= limit && waiting.length >= maxQueued) return Promise.reject(new Error('OLLAMA_QUEUE_FULL'));
  return new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error('OLLAMA_TIMEOUT'));
    const job = { task, resolve, reject, limit };
    job.timer = setTimeout(() => {
      const index = waiting.indexOf(job);
      if (index >= 0) {
        waiting.splice(index, 1);
        reject(new Error('OLLAMA_QUEUE_TIMEOUT'));
      }
    }, remaining);
    waiting.push(job);
    drain();
  });
}

module.exports = { enqueue };
