import { defineStore } from 'pinia'
import { reactive } from 'vue'

interface WebDraft {
  input: string
}

export const useWebQaDraftStore = defineStore('webQaDrafts', () => {
  // The entry URL is stable across redirects and exists before the first page upsert.
  const pages = reactive(new Map<string, Map<string, WebDraft>>())

  function read(entryUrl: string, sessionId = '') {
    return pages.get(entryUrl)?.get(sessionId)?.input ?? ''
  }

  function setInput(entryUrl: string, sessionId: string, input: string) {
    if (!input) {
      pages.get(entryUrl)?.delete(sessionId)
      return
    }
    if (!pages.has(entryUrl)) pages.set(entryUrl, new Map())
    // Replace the object even when a later edit restores the same text.
    pages.get(entryUrl)!.set(sessionId, { input })
  }

  function capture(entryUrl: string, sessionId: string, question: string) {
    const slots = pages.get(entryUrl)
    const submitted = slots?.get(sessionId)
    if (!slots || !submitted || submitted.input.trim() !== question) return
    return {
      entryUrl,
      sessionId,
      // A new conversation gets its ID before the model answers. Carry the
      // original input into that conversation so even a failed first turn is editable.
      moveToSession(id: string) {
        if (sessionId || slots.get('') !== submitted || slots.has(id)) return
        slots.delete('')
        slots.set(id, submitted)
        sessionId = id
      },
      consume() {
        if (slots.get(sessionId) === submitted) slots.delete(sessionId)
      },
    }
  }

  function removePage(entryUrl: string) {
    pages.delete(entryUrl)
  }

  return { read, setInput, capture, removePage }
})
