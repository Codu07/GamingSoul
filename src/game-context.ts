/** Future Search / knowledge base adapter. Phase one does not register a search tool. */
export interface GameContext {
  search(query: string, game?: string): Promise<Array<{ text: string; source?: string }>>;
}
