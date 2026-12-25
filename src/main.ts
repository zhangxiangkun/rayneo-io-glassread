import { appContext } from 'rapp'
import { GlassesReaderScene } from './GlassesReaderScene'
import { PhoneCompanionScene } from './PhoneCompanionScene'
import { readerStore } from './readerStore'

export async function main(_argv: string[]): Promise<void> {
  await readerStore.init()
  await appContext.runScene(GlassesReaderScene, { on: 'glasses' })
  try {
    await appContext.runScene(PhoneCompanionScene, { on: 'phone' })
  } catch {
    // Phone scene is declared "flexible"; keep glasses reader running if phone UI is unavailable.
  }
}
