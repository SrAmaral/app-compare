'use strict';

const TASKS = [
  require('./copy-assets'),
  require('./list-assets'),
  require('./compare-environments'),
  require('./upload-local-folder'),
  require('./fund-documents'),
  require('./compare-assets'),
  require('./audit-assets'),
  require('./orphan-assets'),
  require('./delete-orphans'),
  require('./duplicate-assets'),
  require('./delete-duplicates'),
  require('./upload-missing'),
  require('./publish-assets'),
  require('./upload-distribuidores-cf'),
  require('./cf-validate'),
  require('./cf-model-fields'),
  require('./cf-create'),
  require('./cf-update'),
  require('./cf-duplicates'),
  require('./cf-fundos-cnpj'),
  require('./site-antigo-cfs'),
  require('./cf-delete-orphans'),
  require('./delete-folder')
];

const byId = new Map(TASKS.map((task) => [task.id, task]));

function getTask(id) {
  return byId.get(id) || null;
}

// Somente dados serializaveis (vao para a interface via IPC)
function describeTasks() {
  return TASKS.map((task) => ({
    id: task.id,
    name: task.name,
    category: task.category,
    description: task.description,
    legacy: task.legacy || null,
    danger: Boolean(task.danger),
    confirm: task.confirm || null,
    canRetry: typeof task.buildRetry === 'function',
    params: task.params
  }));
}

module.exports = { TASKS, getTask, describeTasks };
