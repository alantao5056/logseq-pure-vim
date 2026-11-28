import '@logseq/libs'
import type { SettingSchemaDesc } from '@logseq/libs/dist/LSPlugin'
import { clearCache } from './blocks'
import { Controller } from './controller'

const settings: SettingSchemaDesc[] = [
  {
    key: 'enabled',
    type: 'boolean',
    default: true,
    title: 'Enable vim mode',
    description:
      'Treat each page as one vim buffer while editing blocks (normal / insert / visual modes). ' +
      'Tab, Shift+Tab and Ctrl/Alt/Cmd shortcuts keep working as usual.',
  },
]

let controller: Controller | null = null

function sync() {
  const enabled = logseq.settings?.enabled !== false
  if (enabled && !controller) {
    controller = new Controller()
  } else if (!enabled && controller) {
    controller.destroy()
    controller = null
    clearCache()
  }
}

async function main() {
  logseq.useSettingsSchema(settings)
  sync()
  logseq.onSettingsChanged(() => sync())
  logseq.beforeunload(async () => {
    controller?.destroy()
    controller = null
  })
}

logseq.ready(main).catch(console.error)
