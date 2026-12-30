import { appContext } from 'rapp'
import { GlassesReaderScene } from './GlassesReaderScene'
import { orcaStore } from './orcaStore'
import { PhoneCompanionScene } from './PhoneCompanionScene'
import { readerStore } from './readerStore'

export async function main(_argv: string[]): Promise<void> {
  // Launch both scenes immediately in parallel so the host displays frame 0
  // without waiting on storage or file I/O.
  const glassesTask = appContext.runScene(GlassesReaderScene, { on: 'glasses' })
  const phoneTask = appContext.runScene(PhoneCompanionScene, { on: 'phone' }).catch(() => {
    // Phone scene is declared "flexible"; keep glasses reader running if phone UI is unavailable.
  })

  // Hydrate persisted bookshelf, preferences, last book, and Orca settings asynchronously.
  void readerStore.init()
  void orcaStore.init()

  await Promise.all([glassesTask, phoneTask])
}
