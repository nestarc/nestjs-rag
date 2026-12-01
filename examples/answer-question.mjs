// The host supplies its authenticated read scope and its choice of model SDK.
export async function answerQuestion(rag, scope, query, generate) {
  const evidence = await rag.retrieve({ scope, query, topK: 5 })
  const answer = await generate({ query, context: evidence.map(hit => hit.text) })
  const sources = evidence.map(({ documentId, sourceId, revision, location }) => ({
    documentId, sourceId, revision, location,
  }))
  return { answer, sources }
}
