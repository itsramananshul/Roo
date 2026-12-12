export interface SearchableModel {
  id: string
  name?: string
  description?: string
}

/**
 * Models whose name, id or description contains every word of the query,
 * ignoring case. "gpt 5 mini" finds "openai/gpt-5-mini".
 */
export function filterModels<T extends SearchableModel>(
  models: readonly T[],
  query: string,
): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return [...models]
  return models.filter((model) => {
    const haystack = [model.name, model.id, model.description]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return words.every((word) => haystack.includes(word))
  })
}
