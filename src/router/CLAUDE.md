# Router

[Renderer](../CLAUDE.md) · [Views](../views/CLAUDE.md)

[index.ts](index.ts) uses `createWebHashHistory` for packaged `file://` loads.
`/` redirects to `/library`. The library is statically imported and the
other views load on demand.

| Route | View |
|---|---|
| `/library` | `LibraryView` |
| `/library/:documentId` | `DocumentReaderView` for PDF, DOCX and Markdown |
| `/reading-map` | `ReadingMapView` |
| `/web-preview` | `WebPreviewView` for live pages |
| `/chat` | `ChatView` |
| `/settings` | `SettingsView` |

When changing routes, check [navigation](../App.vue), [reading-map targets](../utils/readingMap.ts)
and [citation links](../utils/sourceRef.ts) together.
