import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseFiles } from '@renderer/features/session/composer/attachments'

// Node has no window.kettu bootstrap; the native host lookup is not part of browser picking.
vi.mock('@renderer/lib/platform', () => ({
  hostPlatform: () => 'darwin',
  platform: 'darwin',
  isWeb: true,
  isMac: true,
  isWindows: false,
}))

type Listener = () => void

interface FakeInput {
  type: string
  multiple: boolean
  style: Record<string, string>
  files: File[]
  attached: boolean
  clicked: boolean
  listeners: Map<string, Listener[]>
  addEventListener: (event: string, fn: Listener) => void
  remove: () => void
  click: () => void
  emit: (event: string) => void
}

function setupDom() {
  const inputs: FakeInput[] = []

  const makeInput = (): FakeInput => {
    const input: FakeInput = {
      type: '',
      multiple: false,
      style: {},
      files: [],
      attached: false,
      clicked: false,
      listeners: new Map(),
      addEventListener(event, fn) {
        const list = this.listeners.get(event) ?? []
        list.push(fn)
        this.listeners.set(event, list)
      },
      remove() {
        this.attached = false
      },
      click() {
        this.clicked = true
      },
      emit(event) {
        for (const fn of this.listeners.get(event) ?? []) fn()
      },
    }
    inputs.push(input)
    return input
  }

  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'input') throw new Error(`unexpected tag: ${tag}`)
      return makeInput()
    },
    body: {
      appendChild: (el: FakeInput) => {
        el.attached = true
        return el
      },
    },
  })

  return { inputs }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('chooseFiles', () => {
  it('mounts the input in document.body, resolves on change even after a delay, and cleans up', async () => {
    vi.useFakeTimers()
    const { inputs } = setupDom()
    const picked = new File(['hello'], 'note.txt', { type: 'text/plain' })

    const promise = chooseFiles()
    const input = inputs[0]!
    expect(input.type).toBe('file')
    expect(input.multiple).toBe(true)
    expect(input.attached).toBe(true)
    expect(input.clicked).toBe(true)

    await vi.advanceTimersByTimeAsync(2000)
    input.files = [picked]
    input.emit('change')

    await expect(promise).resolves.toEqual([picked])
    expect(input.attached).toBe(false)
  })

  it('resolves empty and cleans up on cancel', async () => {
    const { inputs } = setupDom()

    const promise = chooseFiles()
    const input = inputs[0]!
    input.emit('cancel')

    await expect(promise).resolves.toEqual([])
    expect(input.attached).toBe(false)
  })

  it('settles and removes a prior unsettled picker when opened again', async () => {
    const { inputs } = setupDom()
    const picked = new File(['img'], 'photo.png', { type: 'image/png' })

    const first = chooseFiles()
    const second = chooseFiles()
    expect(inputs).toHaveLength(2)
    expect(inputs[0]!.attached).toBe(false)
    expect(inputs[1]!.attached).toBe(true)

    await expect(first).resolves.toEqual([])

    inputs[1]!.files = [picked]
    inputs[1]!.emit('change')
    await expect(second).resolves.toEqual([picked])
    expect(inputs[1]!.attached).toBe(false)
  })
})
