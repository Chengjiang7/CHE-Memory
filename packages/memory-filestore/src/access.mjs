import { evaluateRecall } from './recall/recall.mjs';
import { authorizedScopes, assertPurpose } from './recall/read-view.mjs';
export { openFromLedger } from './recall/open.mjs';

/** Keep the public MemoryView shape while retaining ReadBasis privately. */
export async function recallFromLedger(store, need, execution) {
  const deadline = performance.now() + need.budget.deadlineMs;
  let vectors = [];
  let vectorStamps = [];
  if (store.vectors && need.intent !== 'exact' && need.rawQuestion.trim()) {
    const privilege = store.checked(execution, need.scope, 'recall');
    assertPurpose(execution, need.scope, privilege);
    const { checked } = authorizedScopes(store, need, execution, privilege);
    try {
      ({ keys: vectors, stamps: vectorStamps } = await store.vectors.search(store, execution.subjectId, checked,
        [need.rawQuestion, ...need.softClues].join(' '), deadline));
      store.vectorError = undefined;
    } catch (error) {
      // Embeddings are optional derived input, with deterministic BM25 as fallback.
      store.vectorError = { code: error.code ?? error.name };
    }
  }
  const result = evaluateRecall(store, need, execution, { vectors, vectorStamps, deadline });
  store.rememberPrepared(result);
  return result.view;
}
