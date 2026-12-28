'use strict';

// Processo isolado (Electron utilityProcess) que executa UMA task.
// Protocolo com o processo principal:
//   main -> worker: start | stop | auth-resolved
//   worker -> main: batch | auth-required | done

const { createRuntime } = require('./runtime');
const { getTask } = require('../tasks');

const port = process.parentPort;
let ctx = null;

function send(message) {
  port.postMessage(message);
}

async function runTask(start) {
  ctx = createRuntime({ send, start });
  const task = getTask(start.taskId);

  try {
    if (!task) throw new Error(`Task desconhecida: ${start.taskId}`);
    const result = (await task.run(ctx, start.params)) || {};
    const outcome = ctx.stopping ? 'stopped' : (result.outcome || 'success');
    ctx.finish({ status: outcome, error: result.error || null });
  } catch (error) {
    ctx.log.section('Falha fatal');
    ctx.log.error(error.stack || error.message);
    ctx.finish({ status: ctx.stopping ? 'stopped' : 'failed', error: error.message });
  }

  // Quem encerra o processo e o principal, ao receber o "done". Sair logo depois do
  // postMessage perdia o ultimo lote quando o principal estava ocupado (run 84).
  setTimeout(() => process.exit(0), 30000);
}

port.on('message', (event) => {
  const message = event.data;
  if (!message || typeof message !== 'object') return;

  if (message.type === 'start' && !ctx) {
    runTask(message);
  } else if (message.type === 'stop' && ctx) {
    ctx.requestStop();
  } else if (message.type === 'auth-resolved' && ctx) {
    ctx.resolveAuth(message);
  }
});

process.on('unhandledRejection', (reason) => {
  if (ctx) ctx.log.error(`Promise rejeitada sem tratamento: ${reason?.stack || reason}`);
});
