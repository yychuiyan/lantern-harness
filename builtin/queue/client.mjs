import { openQueueStore } from './store.mjs';

function withStore(root, action) {
  const store = openQueueStore(root);
  try {
    return action(store);
  } finally {
    store.close();
  }
}

export function enqueueQueueTask(root, input) {
  return withStore(root, (store) => store.enqueueTask(input));
}

export function getQueueTask(root, taskId) {
  if (!taskId) return null;
  return withStore(root, (store) => store.getTask(taskId));
}

export function requestQueueCancel(root, taskId, reason = 'cancelled') {
  if (!taskId) return null;
  return withStore(root, (store) => store.requestCancel(taskId, { reason }));
}
