import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestContext, installDomEnvironment, loadClientBundle } from '@miorin/dsh-plugin-test-kit'
import { buildMeta, LIMITS } from '../src/lib/normalize.ts'

function mountCard(t, meta) {
  const dom = installDomEnvironment({ fromUrl: import.meta.url })
  const loaded = loadClientBundle(new URL('../client.js', import.meta.url), {
    expectedId: '@miorin/dsh-next-actions',
  })
  const ctx = createTestContext({
    services: { uiConversation: { events: { register: () => () => {} } } },
  })
  loaded.plugin.apply(ctx)
  const roots = loaded.createRootManager()
  t.after(() => {
    roots.unmountAll()
    ctx.disposeSync()
    ctx.assertClean()
    dom.restore()
  })
  const data = new Map([['next-actions', { model: loaded.plugin.__test.modelOf(meta) }], ['turn-tail', { closing: {} }]])
  const entry = ctx.slots.require('conversation.chat.turnTail')
  return roots.mountSlot(entry, {
    locale: ctx.locale,
    ownerProps: { turn: { end: {}, data }, t: (key) => key },
  })
}

test('Host meta renders all three chips with their recommendation and danger marks', (t) => {
  const meta = buildMeta({
    context: '修复已完成。',
    suggestions: [
      { label: '强制推送', prompt: 'git push --force origin main' },
      { label: '查看日志', prompt: '查看错误日志' },
      { label: '看 diff', prompt: '查看完整 diff' },
      { label: '跑测试', prompt: '运行单元测试', recommended: true },
    ],
  })
  const { container } = mountCard(t, meta)
  assert.ok(container.firstElementChild, 'Host meta produces a card')
  const chips = [...container.querySelectorAll('.dshna-chips .dshna-chip')]
  assert.equal(chips.length, meta.suggestions.length, 'the client renders every suggestion from the Host')
  assert.deepEqual(
    chips.map((chip) => [chip.getAttribute('title'), chip.querySelector('svg')?.getAttribute('class') ?? null]),
    [
      ['运行单元测试', 'dshna-spark'],
      ['git push --force origin main', 'dshna-warn'],
      ['查看错误日志', null],
    ],
  )
})

test('Host keeps a label at the limit whole for the client to show', (t) => {
  const label = '长'.repeat(LIMITS.labelWidth / 2)
  const meta = buildMeta({ context: '修复已完成。', suggestions: [{ label, prompt: '继续处理。' }] })
  assert.equal(meta.suggestions[0].label, label)
  const { container } = mountCard(t, meta)
  const chip = container.querySelector('.dshna-chip')
  assert.ok(chip)
  assert.equal(chip.querySelector('.dshna-chip-label')?.textContent, label)
})
