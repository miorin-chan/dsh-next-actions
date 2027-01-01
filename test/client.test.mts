import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import {
  assertEightLocaleParity,
  createObservableSource,
  createTestContext,
  installDomEnvironment,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'

const TOOL = 'suggest_next_actions'
const CLIENT_BUNDLE_URL = new URL('../client.js', import.meta.url)

function loadBundle() {
  return loadClientBundle(CLIENT_BUNDLE_URL, { expectedId: '@miorin/dsh-next-actions' })
}

const loaded = loadBundle()
const plugin = loaded.plugin
const { cardDefinition, sentDefinition, modelOf, fillMode, separatorFor, joinsWithoutSpace, rowState, usageOf, nextSent, tailOrder, styles } = plugin.__test
const rule = (selector) => new RegExp(`${selector.replace('.', '\\.')} \\{([^}]*)\\}`).exec(styles)?.[1] ?? ''

const args = {
  context: '修复已完成。',
  suggestions: [
    { label: '跑测试', prompt: '跑一下测试。' },
    { label: '推送', prompt: 'git push --force', danger: true },
  ],
}
const meta = { shown: true, context: '修复已完成。', suggestions: [{ label: '跑测试', prompt: '跑一下测试。' }] }
const model = { context: meta.context, suggestions: meta.suggestions }

/**
 * Minimal stand-in for the DSH ConversationNodeAssembler: Location comes from
 * the event's position in its own session window (like the Engine's index),
 * Contexts are keyed by kind + id, `reader.previous` sees the nearest earlier
 * started Context of a kind, and a turn's Location key may have one owner.
 */
const definitions = [cardDefinition, sentDefinition]

function locate(events) {
  const locations = new Map()
  let current
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.type === 'turn/start') current = event.data.turn
    const turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : current
    locations.set(event.seq, turn === undefined ? { kind: 'session' } : { kind: 'turn', turn: { turn } })
    if (event.type === 'turn/end' && current === event.data.turn) current = undefined
  }
  return locations
}

/** Run `match` over events in the given order (a prepend matches older pages later). */
function collect(events) {
  const records = []
  for (const event of events) {
    for (const definition of definitions) {
      const result = definition.match(event)
      if (result !== null) records.push({ definition, ...result, event })
    }
  }
  return records
}

/** Fold collected matches over the session window the way the Engine settles them; returns turn → key → value. */
function build(records, window) {
  const locations = locate(window)
  const contexts = new Map()
  for (const record of [...records].sort((a, b) => a.event.seq - b.event.seq)) {
    const key = `${record.definition.kind}:${record.id}`
    if (!contexts.has(key)) contexts.set(key, { definition: record.definition, matches: [] })
    contexts.get(key).matches.push({ event: record.event, role: record.role, location: locations.get(record.event.seq) })
  }
  const started = [...contexts.values()]
    .filter((context) => context.matches[0].role === 'start')
    .sort((a, b) => a.matches[0].event.seq - b.matches[0].event.seq)
  const done = []
  for (const context of started) {
    const [first, ...rest] = context.matches
    const kind = context.definition.kind
    const reader = { previous: (wanted) => {
      const previous = done.filter((other) => other.definition.kind === wanted).at(-1)
      return previous === undefined ? undefined : { state: previous.state }
    } }
    context.state = context.definition.start({}, first, reader)
    for (const match of rest) context.state = context.definition.update({ state: context.state }, match)
    done.push(context)
    assert.equal(kind, context.definition.kind)
  }
  const turns = new Map()
  for (const context of done) {
    const data = context.definition.buildLocationData({ state: context.state }, 'turn', null)
    if (data === null) continue
    assert.equal(data.key, context.definition.kind, 'Location data key must be the Definition kind')
    const values = turns.get(data.turn) ?? new Map()
    assert.equal(values.has(data.key), false, `turn ${data.turn} already has ${data.key}`)
    values.set(data.key, data.value)
    turns.set(data.turn, values)
  }
  return turns
}

const assemble = (events) => build(collect(events), events)
const dataOf = (turns, turn, key) => turns.get(turn)?.get(key)

let seq = 0
const at = (event) => ({ seq: ++seq, ...event })
const turnStart = (turn) => at({ type: 'turn/start', data: { turn } })
const turnEnd = (turn) => at({ type: 'turn/end', data: { turn, reason: 'completed' } })
const call = (turn, callId = 'c1') => at({ type: 'tool/call', data: { turn, step: 1, callId, name: TOOL, arguments: JSON.stringify(args) } })
const result = (turn, callId = 'c1', extra = {}) => at({
  type: 'tool/result',
  surfaceOp: 'append',
  data: { turn, step: 1, message: { isError: false, source: { callId } }, ...extra },
})
const user = (text, { id = text, kind = 'user', surfaceOp = 'append' } = {}) =>
  at({ type: 'user/message', surfaceOp, data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind } } })

test('native call + result publishes the persisted meta as the turn card', () => {
  const turns = assemble([turnStart(1), call(1), result(1, 'c1', { meta })])
  assert.deepEqual(dataOf(turns, 1, 'next-actions'), { model })
  const state = { turn: 1, model, taken: false }
  const location = cardDefinition.buildLocationData({ state }, 'turn', null)
  assert.deepEqual(location, { kind: 'turn', turn: 1, key: 'next-actions', value: { model } })
  assert.equal(cardDefinition.buildLocationData({ state }, 'turn', location), location)
  assert.equal(cardDefinition.buildLocationData({ state }, 'step', null), null)
})

test('a missing, not-shown or malformed meta publishes no card', () => {
  assert.equal(assemble([turnStart(1), call(1), result(1)]).size, 0)
  assert.equal(assemble([turnStart(1), call(1), result(1, 'c1', { meta: { shown: false, note: 'x' } })]).size, 0)
  assert.equal(modelOf({ shown: true, context: 'c', suggestions: [] }), null)
  assert.equal(modelOf({ shown: true, suggestions: meta.suggestions }), null)
  assert.equal(modelOf({ shown: true, context: 'c', suggestions: [{ label: 'x' }, null] }), null)
})

test('older metas keep at most three suggestions with their marks', () => {
  const suggestions = [1, 2, 3, 4, 5].map((n) => ({ id: `s${n}`, label: `L${n}`, prompt: `P${n}`, stance: 'continue' }))
  suggestions[0].recommended = true
  const kept = modelOf({ shown: true, context: 'c', suggestions }).suggestions
  assert.deepEqual(kept.map((item) => item.label), ['L1', 'L2', 'L3'])
  assert.equal(kept[0].recommended, true)
})

test('errors, replacement results and other calls never publish a card', () => {
  const error = at({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, meta, message: { isError: true, source: { callId: 'c1' } } } })
  assert.equal(assemble([turnStart(1), call(1), error]).size, 0)
  assert.equal(assemble([turnStart(1), result(1, 'c1', { meta })]).size, 0, 'a result without our call has no started Context')
  assert.equal(assemble([turnStart(1), call(1), result(1, 'other', { meta })]).size, 0)
  assert.equal(cardDefinition.match({ ...result(1), surfaceOp: 'replace' }), null)
  assert.equal(cardDefinition.match({ type: 'tool/call', data: { turn: 1, callId: 'c9', name: 'other' } }), null)
  assert.equal(cardDefinition.match({ type: 'tool/call', data: { turn: 1, name: TOOL } }), null)
})

const ptc = (type, extra = {}) => at({ type, data: { rootCallId: 'run-1', subCallId: 'run-1:1', name: TOOL, arguments: args, ...extra } })

test('PTC dispatch is keyed by its root call and placed by its resolved location', () => {
  assert.deepEqual(cardDefinition.match(ptc('tool/ptc-dispatch-start')), { id: 'ptc:run-1', role: 'start' })
  assert.deepEqual(cardDefinition.match(ptc('tool/ptc-dispatch', { meta })), { id: 'ptc:run-1', role: 'update' })
  assert.equal(cardDefinition.match(ptc('tool/ptc-dispatch', { rootCallId: undefined })), null)

  const runCode = at({ type: 'tool/call', data: { turn: 4, step: 1, callId: 'run-1', name: 'run_code', arguments: '{}' } })
  assert.equal(cardDefinition.match(runCode), null)
  const turns = assemble([turnStart(4), runCode, ptc('tool/ptc-dispatch-start'), ptc('tool/ptc-dispatch', { meta })])
  assert.deepEqual(dataOf(turns, 4, 'next-actions'), { model })
  assert.equal(assemble([turnStart(4), ptc('tool/ptc-dispatch-start'), ptc('tool/ptc-dispatch', { isError: true, meta })]).size, 0)
  assert.equal(assemble([ptc('tool/ptc-dispatch-start'), ptc('tool/ptc-dispatch', { meta })]).size, 0, 'no turn, no card')
})

test('one card per turn: the first call that produced a card owns it', () => {
  const second = { ...meta, context: '第二次。' }
  const both = assemble([turnStart(1), call(1, 'a'), result(1, 'a', { meta }), call(1, 'b'), result(1, 'b', { meta: second })])
  assert.deepEqual(dataOf(both, 1, 'next-actions'), { model })

  const failedFirst = assemble([turnStart(1), call(1, 'a'), result(1, 'a'), call(1, 'b'), result(1, 'b', { meta: second })])
  assert.equal(dataOf(failedFirst, 1, 'next-actions').model.context, '第二次。')

  const errorFirst = assemble([
    turnStart(1),
    call(1, 'a'),
    at({ type: 'tool/result', surfaceOp: 'append', data: { turn: 1, message: { isError: true, source: { callId: 'a' } } } }),
    call(1, 'b'),
    result(1, 'b', { meta: second }),
  ])
  assert.equal(dataOf(errorFirst, 1, 'next-actions').model.context, '第二次。', 'a rejected label leaves the card to the retry')

  const parallel = assemble([turnStart(1), call(1, 'a'), call(1, 'b'), result(1, 'b', { meta: second }), result(1, 'a', { meta })])
  assert.deepEqual(dataOf(parallel, 1, 'next-actions'), { model })

  const mixed = assemble([turnStart(1), call(1, 'a'), result(1, 'a', { meta }), ptc('tool/ptc-dispatch-start'), ptc('tool/ptc-dispatch', { meta: second })])
  assert.deepEqual(dataOf(mixed, 1, 'next-actions'), { model })
})

test('the first human message of a turn is its sent text', () => {
  assert.deepEqual(sentDefinition.match(user('a')), { id: 'a', role: 'start' })
  assert.equal(sentDefinition.match(user('a', { kind: 'inject' })), null)
  assert.equal(sentDefinition.match(user('a', { surfaceOp: 'replace' })), null)
  assert.equal(sentDefinition.match(user('a', { id: null })), null)

  const turns = assemble([turnStart(2), user('跑一下测试。'), user('另外看下日志'), turnEnd(2), turnStart(3), user('', { id: 'empty' }), user('后来的')])
  assert.deepEqual(dataOf(turns, 2, 'next-actions-sent'), { text: '跑一下测试。' })
  assert.deepEqual(dataOf(turns, 3, 'next-actions-sent'), { text: '' }, 'a textless opening message still owns the turn')
  assert.equal(assemble([user('before any turn')]).size, 0)
})

test('regression: a prepended older page does not move live messages to an older turn', () => {
  const older = [turnStart(4), user('第四轮'), call(4), result(4, 'c1', { meta }), turnEnd(4)]
  const tail = [turnStart(5)]
  const live = user('跑一下测试。')
  const inOrder = assemble([...older, ...tail, live])
  // Open the tail, then load the older page (matched after the tail), then the live message arrives.
  const prepended = build([...collect(tail), ...collect(older), ...collect([live])], [...older, ...tail, live])
  assert.deepEqual(prepended, inOrder)
  assert.deepEqual(dataOf(prepended, 5, 'next-actions-sent'), { text: '跑一下测试。' })
  assert.deepEqual(dataOf(prepended, 4, 'next-actions-sent'), { text: '第四轮' })
})

test('regression: interleaved feeds of two sessions keep their own turns', () => {
  const sessionA = [turnStart(4), call(4), result(4, 'c1', { meta }), turnEnd(4), turnStart(5), user('跑一下测试。', { id: 'a5' })]
  const sessionB = [turnStart(6), turnEnd(6), turnStart(7), user('别的会话', { id: 'b7' })]
  const records = { a: [], b: [] }
  for (let index = 0; index < Math.max(sessionA.length, sessionB.length); index += 1) {
    if (sessionB[index]) records.b.push(...collect([sessionB[index]]))
    if (sessionA[index]) records.a.push(...collect([sessionA[index]]))
  }
  const a = build(records.a, sessionA)
  const b = build(records.b, sessionB)
  assert.deepEqual(dataOf(a, 5, 'next-actions-sent'), { text: '跑一下测试。' })
  assert.equal(dataOf(a, 7, 'next-actions-sent'), undefined)
  assert.deepEqual(dataOf(b, 7, 'next-actions-sent'), { text: '别的会话' })
  assert.deepEqual(a, assemble(sessionA))
})

test('fillMode replaces only empty or exactly card-owned drafts', () => {
  assert.equal(fillMode('', null), 'replace')
  assert.equal(fillMode('  \n', null), 'replace')
  assert.equal(fillMode('跑一下测试。', '跑一下测试。'), 'replace')
  assert.equal(fillMode('跑一下测试。\n', '跑一下测试。'), 'insert')
  assert.equal(fillMode('跑一下测试。  ', '跑一下测试。'), 'insert')
  assert.equal(fillMode('我自己写的', null), 'insert')
  assert.equal(fillMode('跑一下测试。 改过', '跑一下测试。'), 'insert')
})

test('joinsWithoutSpace only joins CJK to CJK, keeping a space across scripts', () => {
  assert.equal(joinsWithoutSpace('先看日志。', '跑一下测试。'), true)
  assert.equal(joinsWithoutSpace('先看日志', '跑一下测试。'), true)
  assert.equal(joinsWithoutSpace('次はログ。', 'テストする。'), true)
  assert.equal(joinsWithoutSpace('Check the logs.', 'Run the tests.'), false)
  assert.equal(joinsWithoutSpace('先看日志。', 'Run the tests.'), false)
  assert.equal(joinsWithoutSpace('Check the logs.', '跑一下测试。'), false)
  assert.equal(joinsWithoutSpace('看日志。', '，再看'), true)
  assert.equal(joinsWithoutSpace('안녕하세요', '반갑습니다'), false)
})

test('separatorFor never adds newlines beyond the trailing run', () => {
  assert.equal(separatorFor('我的草稿'), '\n\n')
  assert.equal(separatorFor('我的草稿 '), '\n\n')
  assert.equal(separatorFor('我的草稿\t'), '\n\n')
  assert.equal(separatorFor('我的草稿\n'), '\n')
  assert.equal(separatorFor('我的草稿\n\n'), '')
  assert.equal(separatorFor('我的草稿\n\n\n'), '')
  assert.equal(separatorFor('我的草稿 \n'), '\n')
  assert.equal(separatorFor('我的草稿\n  '), '\n')
})

function actions({ insert = true, insertion = { start: 3, end: 3, draftRev: 7 } } = {}) {
  const calls = []
  return {
    calls,
    setDraft(text) {
      calls.push(['setDraft', text])
      this.state.set({ ...this.state.getSnapshot(), draft: text })
    },
    captureInsertion: () => insertion,
    insertText: (text, span) => {
      calls.push(['insertText', text, span])
      return insert
    },
  }
}

// The slot and conversation service must point to the same editor and draft.
function composer(draft = '', occurrences = []) {
  const state = createObservableSource({ phase: 'plain', draft, occurrences })
  const shell = { state, focus() {} }
  let binding = { sessionId: 's' }
  const services = {
    sessions: { binding: id => id === binding.sessionId ? binding : undefined },
    conversation: { input: { shell: id => id === binding.sessionId ? shell : undefined } },
  }
  const bind = (input, sessionId = 's') => {
    if (binding.sessionId !== sessionId) binding = { sessionId }
    shell.actions = input
    if (input) input.state = state
    return input
  }
  return { services, state, bind, shell }
}

function testFill(name, run) {
  test(name, t => {
    const editor = composer()
    applyPlugin(t, { services: editor.services })
    run((input, draft, ...args) => {
      editor.state.set({ phase: 'plain', draft, occurrences: [] })
      return plugin.__test.fill(editor.bind(input), draft, ...args)
    })
  })
}

testFill('fill replaces with setDraft and owns the text', fill => {
  const input = actions()
  assert.deepEqual(fill(input, '', null, '跑一下测试。', 's'), { kind: 'replaced', draft: '跑一下测试。' })
  assert.deepEqual(input.calls, [['setDraft', '跑一下测试。']])
})

testFill('fill inserts at the caret as one editor edit, keeping the user draft', fill => {
  const input = actions()
  assert.deepEqual(fill(input, '我的草稿', null, '跑一下测试。', 's'), { kind: 'edited' })
  assert.deepEqual(input.calls, [['insertText', '\n\n跑一下测试。', { start: 3, end: 3, draftRev: 7 }]])
})

testFill('fill applies the newline rule to any draft, without adding beyond it', fill => {
  const blank = actions({ insertion: { start: 5, end: 5, draftRev: 7 } })
  fill(blank, '我的草稿\n', null, '跑一下测试。', 's')
  assert.deepEqual(blank.calls, [['insertText', '\n跑一下测试。', { start: 5, end: 5, draftRev: 7 }]])

  const existing = actions({ insertion: { start: 6, end: 6, draftRev: 7 } })
  fill(existing, '我的草稿\n\n', null, '跑一下测试。', 's')
  assert.deepEqual(existing.calls, [['insertText', '跑一下测试。', { start: 6, end: 6, draftRev: 7 }]])
})

testFill('fill keeps the blank-line separator when the caret is before the end', fill => {
  const input = actions({ insertion: { start: 3, end: 3, draftRev: 7 } })
  fill(input, '我的草稿 ', null, '跑一下测试。', 's')
  assert.deepEqual(input.calls, [['insertText', '\n\n跑一下测试。', { start: 3, end: 3, draftRev: 7 }]])
})

testFill('fill locates the end of a referenced draft for the newline rule', fill => {
  const input = actions({ insertion: { start: 2, end: 2, draftRev: 7 } })
  fill(input, '@a.txt\n', null, '跑一下测试。', 's', [{ offset: 0, length: 6 }])
  assert.deepEqual(input.calls, [['insertText', '\n跑一下测试。', { start: 2, end: 2, draftRev: 7 }]])
})

testFill('fill consumes a trailing space as a same-paragraph signal', fill => {
  const chinese = actions({ insertion: { start: 6, end: 6, draftRev: 7 } })
  assert.deepEqual(fill(chinese, '先看日志。 ', '先看日志。', '跑一下测试。', 's'), { kind: 'edited' })
  assert.deepEqual(chinese.calls, [['setDraft', '先看日志。跑一下测试。']])

  const english = actions({ insertion: { start: 12, end: 12, draftRev: 7 } })
  fill(english, 'Check logs. ', 'Check logs.', 'Run tests.', 's')
  assert.deepEqual(english.calls, [['setDraft', 'Check logs. Run tests.']])

  const mixed = actions({ insertion: { start: 6, end: 6, draftRev: 7 } })
  fill(mixed, '先看日志。 ', '先看日志。', 'Run tests.', 's')
  assert.deepEqual(mixed.calls, [['setDraft', '先看日志。 Run tests.']])
})

testFill('fill consumes a newline signal without adding beyond the user blank lines', fill => {
  const one = actions({ insertion: { start: 6, end: 6, draftRev: 7 } })
  fill(one, '先看日志。\n', '先看日志。', '跑一下测试。', 's')
  assert.deepEqual(one.calls, [['setDraft', '先看日志。\n\n跑一下测试。']])

  const two = actions({ insertion: { start: 7, end: 7, draftRev: 7 } })
  fill(two, '先看日志。\n\n', '先看日志。', '跑一下测试。', 's')
  assert.deepEqual(two.calls, [['setDraft', '先看日志。\n\n跑一下测试。']])

  const three = actions({ insertion: { start: 8, end: 8, draftRev: 7 } })
  fill(three, '先看日志。\n\n\n', '先看日志。', '跑一下测试。', 's')
  assert.deepEqual(three.calls, [['setDraft', '先看日志。\n\n\n跑一下测试。']])

  const spaced = actions({ insertion: { start: 8, end: 8, draftRev: 7 } })
  fill(spaced, '先看日志。\n  ', '先看日志。', '跑一下测试。', 's')
  assert.deepEqual(spaced.calls, [['setDraft', '先看日志。\n\n跑一下测试。']])
})

testFill('fill ignores trailing whitespace that is not a card-owned signal', fill => {
  const notOwned = actions({ insertion: { start: 6, end: 6, draftRev: 7 } })
  fill(notOwned, '我的草稿 ', null, '跑一下测试。', 's')
  assert.deepEqual(notOwned.calls, [['insertText', '\n\n跑一下测试。', { start: 6, end: 6, draftRev: 7 }]])

  const edited = actions({ insertion: { start: 10, end: 10, draftRev: 7 } })
  fill(edited, '先看日志。 再看 ', '先看日志。', '跑一下测试。', 's')
  assert.deepEqual(edited.calls, [['insertText', '\n\n跑一下测试。', { start: 10, end: 10, draftRev: 7 }]])

  const mid = actions({ insertion: { start: 3, end: 3, draftRev: 7 } })
  fill(mid, '先看日志。 ', '先看日志。', '跑一下测试。', 's')
  assert.deepEqual(mid.calls, [['insertText', '\n\n跑一下测试。', { start: 3, end: 3, draftRev: 7 }]])
})

testFill('after a signal the composed draft is content and the next action gets a blank line', fill => {
  const input = actions({ insertion: { start: 22, end: 22, draftRev: 7 } })
  fill(input, 'Check logs. Run tests.', null, 'Ship it.', 's')
  assert.deepEqual(input.calls, [['insertText', '\n\nShip it.', { start: 22, end: 22, draftRev: 7 }]])
})

function warningsFrom(run) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => { warnings.push(args) }
  try {
    run()
  } finally {
    console.warn = original
  }
  return warnings
}

testFill('without a safe append path a missing or broken editor never flattens the draft', fill => {
  const input = actions()
  for (const insertText of [undefined, () => { throw new Error('editor gone') }]) {
    warningsFrom(() => fill({ ...input, insertText }, '我的草稿', null, '跑一下测试。', 's'))
    assert.deepEqual(input.calls, [])
  }
})

function buildModel() {
  return modelOf({ shown: true, ...args })
}

function makeTimelineSnapshot(sent) {
  const later = sent === null || sent === undefined
    ? []
    : [[2, { data: new Map([['next-actions-sent', { text: sent }]]) }]]
  return {
    timeline: { turnOrder: [1, ...later.map(([turn]) => turn)], turns: new Map(later) },
  }
}

const testEnvs = new WeakMap()

function useTestEnv(t) {
  let env = testEnvs.get(t)
  if (env === undefined) {
    const dom = installDomEnvironment({ fromUrl: import.meta.url })
    const cleanups = []
    env = { dom, cleanups }
    testEnvs.set(t, env)
    t.after(() => {
      try {
        for (const cleanup of cleanups.splice(0).reverse()) cleanup()
      } finally {
        testEnvs.delete(t)
        dom.restore()
      }
    })
  }
  return env
}

function applyPlugin(t, { lang = 'zh', services } = {}) {
  const { dom, cleanups } = useTestEnv(t)
  const ctx = createTestContext({
    activeLocale: lang,
    services: {
      uiConversation: { events: { register: () => () => {} } },
      ...services,
    },
  })
  plugin.apply(ctx)
  const tail = ctx.slots.require('conversation.chat.turnTail')
  const locales = ctx.locale.getNamespace('nextActions')
  cleanups.push(() => {
    ctx.disposeSync()
    ctx.assertClean()
  })
  return { dom, ctx, tail, locales }
}

function mountCard(t, initial = {}) {
  const { dom, cleanups } = useTestEnv(t)
  const editor = composer(initial.draft, initial.occurrences)
  const ctx = createTestContext({
    activeLocale: initial.lang ?? 'zh',
    services: { uiConversation: { events: { register: () => () => {} } }, ...editor.services },
  })
  plugin.apply(ctx)
  const entry = ctx.slots.require('conversation.chat.turnTail')
  const locales = ctx.locale.getNamespace('nextActions')
  const roots = loaded.createRootManager()
  const react = loaded.react
  const inputSource = editor.state
  const chatSource = createObservableSource(makeTimelineSnapshot(initial.sent ?? null))
  const sessionSource = createObservableSource({ subagent: initial.subagent ?? false })
  const useInput = (select) => react.useSyncExternalStore(inputSource.subscribe, () => select(inputSource.getSnapshot()))
  const useChat = (select) => react.useSyncExternalStore(chatSource.subscribe, () => select(chatSource.getSnapshot()))
  const useSession = (select) => react.useSyncExternalStore(sessionSource.subscribe, () => select(sessionSource.getSnapshot()))

  const buildOwnerProps = (opts) => {
    const model = opts.model === undefined ? buildModel() : opts.model
    const closing = opts.closing ?? true
    const end = opts.end ?? true
    const endInfo = typeof end === 'number' ? { time: end } : end ? {} : undefined
    const data = new Map([['next-actions', { model }], ['turn-tail', { closing: closing ? {} : undefined }]])
    return {
      turn: { turn: 1, end: endInfo, data },
      inputActions: editor.bind(opts.inputActions === undefined ? actions() : opts.inputActions, opts.sessionId),
      useInput,
      useChat,
      useSession,
      sessionId: opts.sessionId ?? 's',
    }
  }

  let current = { ...initial }
  const ownerSource = createObservableSource(buildOwnerProps(current))
  function CardHost() {
    const ownerProps = react.useSyncExternalStore(ownerSource.subscribe, ownerSource.getSnapshot)
    const localeSnapshot = react.useSyncExternalStore(ctx.locale.subscribe, ctx.locale.getSnapshot)
    void localeSnapshot.revision
    return react.createElement(entry.component, { ...ownerProps, t: ctx.locale.bind('nextActions') })
  }
  const mounted = roots.mount(react.createElement(CardHost))
  cleanups.push(() => {
    roots.unmountAll()
    ctx.disposeSync()
    ctx.assertClean()
  })

  const update = (next = {}) => {
    current = { ...current, ...next }
    roots.act(() => {
      if ('lang' in next && next.lang !== undefined) ctx.locale.setLocale(next.lang)
      if ('draft' in next || 'occurrences' in next) {
        inputSource.set({ phase: 'plain', draft: current.draft ?? '', occurrences: current.occurrences ?? [] })
      }
      if ('sent' in next) chatSource.set(makeTimelineSnapshot(current.sent ?? null))
      if ('subagent' in next) sessionSource.set({ subagent: current.subagent ?? false })
      if ('model' in next || 'end' in next || 'closing' in next || 'inputActions' in next || 'sessionId' in next) {
        ownerSource.set(buildOwnerProps(current))
      }
    })
  }

  const open = () => {
    const summary = summaryOf(mounted.container)
    assert.ok(summary)
    roots.act(() => { summary.click() })
  }

  return { dom, ctx, locales, container: mounted.container, act: roots.act, update, open, editor }
}

const rootOf = (container) => container.firstElementChild
const chipsOf = (container) => [...container.querySelectorAll('.dshna-chip')]
const cardOf = (container) => container.querySelector('.dshna-card')
const summaryOf = (container) => container.querySelector('.dshna-summary')
const toggleOf = (container) => container.querySelector('.dshna-toggle')
const headOf = (container) => container.querySelector('.dshna-head')
const foldedOf = (container) => rootOf(container)?.hasAttribute('data-folded') === true
const textOf = (node) => node?.textContent ?? ''
const iconKindOf = (node) => {
  const svg = node?.querySelector('svg')
  if (!svg) return null
  const cls = svg.getAttribute('class')
  if (cls === 'dshna-spark') return 'spark'
  if (cls === 'dshna-warn') return 'warn'
  if (cls === 'dshna-used') {
    const d = svg.querySelector('path')?.getAttribute('d') ?? ''
    if (d.startsWith('M3.5 8.5')) return 'check'
    if (d.startsWith('M10.5 3')) return 'edited'
  }
  return cls
}

test('tail card registers after shipped and common content cards', (t) => {
  const { tail } = applyPlugin(t)
  assert.equal(tail.options.order, tailOrder)
  // File-change and plan cards use 0, schedule uses 20, visualize uses 100;
  // the message action row sits outside this slot and always follows it.
  assert.ok(tailOrder > 100, `tail order ${tailOrder} must exceed every content card`)
})

test('card renders context and one chip per suggestion on an ended turn', (t) => {
  const { container } = mountCard(t)
  assert.equal(foldedOf(container), false)
  assert.equal(cardOf(container)?.getAttribute('aria-label'), '下一步建议')
  const chips = chipsOf(container)
  assert.equal(chips.length, 2)
  assert.equal(chips[0].getAttribute('title'), '跑一下测试。')
  assert.equal(chips[0].getAttribute('aria-label'), '跑测试：跑一下测试。')
  assert.equal(chips[1].getAttribute('aria-label'), '推送（需确认）：git push --force')
  assert.equal(chips[0].disabled, false)
})

test('card is hidden for unfinished turns, subagents and missing models', (t) => {
  assert.ok(!rootOf(mountCard(t, { end: false }).container))
  assert.ok(!rootOf(mountCard(t, { closing: false }).container))
  assert.ok(!rootOf(mountCard(t, { subagent: true }).container))
  assert.ok(!rootOf(mountCard(t, { model: null }).container))
})

test('chips are disabled without input actions and a click fills the draft', (t) => {
  const disabled = chipsOf(mountCard(t, { inputActions: null }).container)
  assert.equal(disabled[0].disabled, true)
  assert.equal(disabled[0].hasAttribute('data-dsh-composer-edit'), false)
  const input = actions()
  const card = mountCard(t, { inputActions: input })
  assert.equal(card.container.querySelectorAll('[data-dsh-composer-edit]').length, 2)
  assert.ok(chipsOf(card.container).every(button => button.hasAttribute('data-dsh-composer-edit')))
  card.act(() => { chipsOf(card.container)[0].click() })
  assert.deepEqual(input.calls, [['setDraft', '跑一下测试。']])
})

test('a card loaded by Cordis rechecks the composer and session after conversation restarts', async (t) => {
  const dom = installDomEnvironment({ fromUrl: import.meta.url })
  const ctx = createTestContext({ activeLocale: 'zh' })
  const root = new Context()
  const roots = loaded.createRootManager()
  t.after(async () => {
    roots.unmountAll()
    await root.fiber.dispose()
    ctx.disposeSync()
    ctx.assertClean()
  })
  t.after(() => dom.restore())
  const state = createObservableSource({ phase: 'plain', draft: '', occurrences: [] })
  const inputActions = {
    setDraft: t.mock.fn(draft => state.set({ ...state.getSnapshot(), draft })),
    captureInsertion: t.mock.fn(() => {
      const end = state.getSnapshot().draft.length
      return { start: end, end }
    }),
    insertText: t.mock.fn(text => {
      const before = state.getSnapshot()
      state.set({ ...before, draft: before.draft + text })
      return true
    }),
  }
  const shell = { state, actions: inputActions, focus: t.mock.fn() }
  let binding
  // Sibling providers enforce inject. Services on the root or a plain test context do not.
  const services = {
    slots: ctx.slots,
    locale: ctx.locale,
    uiConversation: { events: { register: () => () => {} } },
    sessions: { binding: id => id === 's' ? binding : undefined },
  }
  await root.use({
    apply(owner) {
      for (const [name, service] of Object.entries(services)) owner.provide(name, service)
    },
  })
  const provideConversation = () => root.use({
    apply(owner) {
      owner.provide('conversation', { input: { shell: id => id === 's' ? shell : undefined } })
    },
  })
  const provider = provideConversation()
  await provider
  await root.use(plugin)
  const data = new Map([['next-actions', { model: buildModel() }], ['turn-tail', { closing: {} }]])
  const { container } = roots.mountSlot(ctx.slots.require('conversation.chat.turnTail'), {
    locale: ctx.locale,
    ownerProps: {
      sessionId: 's', turn: { turn: 1, end: {}, data }, inputActions,
      useInput: select => loaded.react.useSyncExternalStore(state.subscribe, () => select(state.getSnapshot())),
    },
  })
  const click = () => roots.act(() => { chipsOf(container)[0].click() })
  const update = patch => roots.act(() => state.set({ ...state.getSnapshot(), ...patch }))
  const status = () => textOf(container.querySelector('[role=status]'))
  const blocked = () => {
    const before = state.getSnapshot()
    click()
    assert.equal(state.getSnapshot(), before)
    assert.equal(inputActions.setDraft.mock.callCount(), 0)
    assert.equal(shell.focus.mock.callCount(), 0)
    assert.equal(inputActions.captureInsertion.mock.callCount(), 0)
    assert.equal(inputActions.insertText.mock.callCount(), 0)
    assert.equal(status(), '未能填入建议，请重试')
  }
  blocked() // No session binding.
  binding = { sessionId: 's' }

  // Keep the card and its actions mounted while only the input provider goes away.
  await provider.dispose()
  assert.equal(root.get('conversation'), undefined)
  update({ phase: 'sending' })
  blocked()
  update({ phase: 'plain', draft: '保留原文' })
  blocked()

  await provideConversation()
  update({ phase: 'sending' })
  blocked()
  update({ phase: 'plain' })
  binding = undefined
  blocked()
  binding = { sessionId: 's' }
  click()
  assert.equal(state.getSnapshot().draft, '保留原文\n\n跑一下测试。')
  assert.equal(inputActions.setDraft.mock.callCount(), 0)
  assert.equal(inputActions.insertText.mock.callCount(), 1)
  assert.equal(shell.focus.mock.callCount(), 1)
  assert.equal(status(), '')
})

function mountDeclined(t, draft = '我的草稿 \n') {
  const input = actions({ insert: false })
  const card = mountCard(t, { draft, inputActions: input })
  const { shell, services: { sessions, conversation } } = card.editor
  const binding = sessions.binding('s')
  shell.focus = t.mock.fn()
  const append = t.mock.fn((target, options) => {
    assert.equal(target, binding)
    assert.equal(options.whenDraftExists, 'append')
    const current = shell.state.getSnapshot()
    shell.state.set({ ...current, draft: current.draft + '\n' + options.prompt })
    return 'applied'
  })
  conversation.input.requestDraftInitialization = append
  const status = () => textOf(card.container.querySelector('[role=status]'))
  const click = () => warningsFrom(() => card.act(() => { chipsOf(card.container)[0].click() }))
  return { card, input, shell, sessions, append, status, click }
}

test('a declined insertion announces the confirmed append briefly and keeps the draft editable', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { card, input, shell, status, click } = mountDeclined(t)
  click()
  assert.equal(shell.state.getSnapshot().draft, '我的草稿 \n\n跑一下测试。')
  assert.equal(status(), '已追加到草稿末尾')
  assert.equal(shell.focus.mock.callCount(), 1)
  assert.deepEqual(input.calls.map(([name]) => name), ['insertText'])
  card.update({ lang: 'en' })
  assert.equal(status(), 'Added to the end of the draft')
  card.act(() => t.mock.timers.tick(4000))
  assert.equal(status(), '')
  click()
  assert.equal(shell.state.getSnapshot().draft, '我的草稿 \n\n跑一下测试。\n\n跑一下测试。')
  assert.ok(status())
  card.update({ sessionId: 'other', inputActions: actions() })
  assert.equal(status(), '')
  card.update({ sessionId: 's', inputActions: input })
  assert.equal(status(), '')
})

test('an existing blank line uses an end span at the captured revision without replacing reference chips', (t) => {
  const { card, shell, input, click, status, append } = mountDeclined(t, '@file\n\n')
  const occurrences = [{ length: 5 }]
  const attachmentIds = ['attachment']
  const initial = { draft: '@file\n\n', phase: 'plain', draftRev: 7, occurrences, attachmentIds }
  const selection = { start: 0, end: 1, draftRev: 7 }
  input.captureInsertion = () => selection
  const attempts = []
  input.insertText = (text, span) => {
    attempts.push([text, span])
    if (span === selection) return false
    shell.state.set({ ...initial, draft: initial.draft + text, draftRev: 8 })
    return true
  }
  card.act(() => shell.state.set(initial))
  click()
  assert.deepEqual(attempts, [['\n\n跑一下测试。', selection], ['跑一下测试。', { start: 3, end: 3, draftRev: 7 }]])
  assert.equal(status(), '已追加到草稿末尾')
  assert.equal(append.mock.callCount(), 0)
  assert.deepEqual(input.calls, [])
})

test('a locked composer refuses replacement and cannot transfer ownership after it unlocks', (t) => {
  const { card, shell, input, status, click } = mountDeclined(t, '')
  card.act(() => shell.state.set({ draft: '', occurrences: [], phase: 'sending' }))
  click()
  assert.deepEqual(input.calls, [])
  assert.equal(status(), '未能填入建议，请重试')
  card.update({ draft: '跑一下测试。' })
  click()
  assert.equal(input.calls[0][0], 'insertText')
})

test('blocked, silent and throwing appends never announce success, even if the same draft is later typed', (t) => {
  const { card, shell, append, status, click } = mountDeclined(t, '原文')
  for (const attempt of [() => 'blocked', () => 'applied', () => { throw new Error('locked') }]) {
    append.mock.mockImplementation(attempt)
    click()
    assert.equal(status(), '未能填入建议，请重试')
    assert.equal(shell.state.getSnapshot().draft, '原文')
    assert.equal(shell.focus.mock.callCount(), 0)
  }
  card.update({ draft: '原文\n\n跑一下测试。' })
  assert.equal(status(), '')
})

test('a newer edit or a replaced session invalidates the append before it can overwrite a draft', (t) => {
  const { shell, input, sessions, append, click, status } = mountDeclined(t)
  input.insertText = () => {
    shell.state.set({ ...shell.state.getSnapshot(), draft: '新内容' })
    return false
  }
  click()
  assert.equal(append.mock.callCount(), 0)
  assert.equal(shell.state.getSnapshot().draft, '新内容')
  assert.deepEqual(input.calls, [])
  input.insertText = () => false
  sessions.binding = () => undefined
  click()
  assert.equal(append.mock.callCount(), 0)
  assert.notEqual(status(), '已追加到草稿末尾')
})

test('a provider change during a declined insertion cancels the fallback append', (t) => {
  const { card, input, shell, append, status, click } = mountDeclined(t, '保留原文')
  input.insertText = () => {
    card.editor.services.conversation.input = undefined
    return false
  }
  click()
  assert.equal(append.mock.callCount(), 0)
  assert.equal(shell.state.getSnapshot().draft, '保留原文')
  assert.equal(shell.focus.mock.callCount(), 0)
  assert.equal(status(), '未能填入建议，请重试')
})

test('a change of session generation during append suppresses stale success and focus', (t) => {
  const { sessions, shell, status, click, append } = mountDeclined(t)
  append.mock.mockImplementation(() => {
    sessions.binding = () => undefined
    shell.state.set({ draft: '我的草稿 \n\n跑一下测试。', occurrences: [] })
    return 'applied'
  })
  click()
  assert.notEqual(status(), '已追加到草稿末尾')
  assert.equal(shell.focus.mock.callCount(), 0)
})

test('ordinary insertion and replacement stay quiet, and draft ownership never transfers between sessions', (t) => {
  const first = actions()
  const card = mountCard(t, { inputActions: first })
  const click = (index) => card.act(() => { chipsOf(card.container)[index].click() })
  click(0)
  assert.equal(textOf(card.container.querySelector('[role=status]')), '')
  const other = actions()
  card.update({ sessionId: 'other', draft: '跑一下测试。', inputActions: other })
  click(1)
  assert.equal(other.calls[0][0], 'insertText')
  assert.equal(textOf(card.container.querySelector('[role=status]')), '')
})

test('a click after a space joins the same paragraph through the card', (t) => {
  const model = modelOf({ shown: true, context: 'c', suggestions: [
    { label: '看日志', prompt: '先看日志。' },
    { label: '跑测试', prompt: '跑一下测试。' },
  ] })
  const input = actions({ insertion: { start: 6, end: 6, draftRev: 7 } })
  const card = mountCard(t, { inputActions: input, model })
  card.act(() => { chipsOf(card.container)[0].click() })
  card.update({ draft: '先看日志。 ' })
  card.act(() => { chipsOf(card.container)[1].click() })
  assert.deepEqual(input.calls, [
    ['setDraft', '先看日志。'],
    ['setDraft', '先看日志。跑一下测试。'],
  ])
})

test('after the signal a click without whitespace appends with a blank line', (t) => {
  const model = modelOf({ shown: true, context: 'c', suggestions: [
    { label: '看日志', prompt: '先看日志。' },
    { label: '跑测试', prompt: '跑一下测试。' },
  ] })
  const input = actions({ insertion: { start: 6, end: 6, draftRev: 7 } })
  const card = mountCard(t, { inputActions: input, model })
  card.act(() => { chipsOf(card.container)[0].click() })
  card.update({ draft: '先看日志。 ' })
  card.act(() => { chipsOf(card.container)[1].click() })
  const after = actions({ insertion: { start: 11, end: 11, draftRev: 7 } })
  card.update({ inputActions: after, draft: '先看日志。跑一下测试。' })
  card.act(() => { chipsOf(card.container)[0].click() })
  assert.deepEqual(after.calls, [['insertText', '\n\n先看日志。', { start: 11, end: 11, draftRev: 7 }]])
})

test('a recommended chip is marked (the Host already put it first)', (t) => {
  const model = modelOf({ shown: true, context: 'c', suggestions: [{ label: 'B', prompt: 'b', recommended: true }, { label: 'A', prompt: 'a' }] })
  const chips = chipsOf(mountCard(t, { model }).container)
  assert.equal(chips[0].getAttribute('data-recommended'), '')
  assert.equal(chips[0].getAttribute('aria-label'), 'B（推荐）：b')
  assert.equal(chips[1].hasAttribute('data-recommended'), false)
})

test('a long label is rendered whole rather than truncated', (t) => {
  const label = '长'.repeat(40)
  const model = modelOf({ shown: true, context: 'c', suggestions: [{ label, prompt: 'p' }] })
  assert.equal(textOf(chipsOf(mountCard(t, { model }).container)[0]), label)
})

test('chip CSS lets a whole label wrap instead of cutting it off', () => {
  const chip = rule('.dshna-chip')
  const label = rule('.dshna-chip-label')
  assert.match(chip, /min-height: 32px/)
  assert.doesNotMatch(chip, /(^|\s)height:/, 'a fixed height would clip the second line')
  assert.match(label, /overflow-wrap: anywhere/)
  assert.doesNotMatch(label, /nowrap|text-overflow/)
})

test('card spacing stays on the turn-tail scale, not the action-card frame', () => {
  // The turn tail's 16px gap and the response's 12px flow gap already separate
  // the card; the action card's 16px margin would stack to 28px/36px of air.
  assert.match(rule('.dshna-card'), /\bmargin: 4px 0;/)
  assert.match(rule('.dshna-summary'), /\bmargin: 4px 0;/)
})

const timeline = (entries) => ({
  timeline: {
    turnOrder: entries.map(([turn]) => turn),
    turns: new Map(entries.map(([turn, data]) => [turn, { data: new Map(Object.entries(data)) }])),
  },
})

test('nextSent reads the next turn opened by a human message', () => {
  const snapshot = timeline([[3, {}], [5, { 'next-actions-sent': { text: 'hi' } }]])
  assert.equal(nextSent(snapshot, 3), 'hi')
  assert.equal(nextSent(snapshot, 5), null, 'the last card awaits its reply')
  assert.equal(nextSent(snapshot, 4), null)
  assert.equal(nextSent(undefined, 3), null)
  assert.equal(nextSent(timeline([[3, {}], [4, {}]]), 3), null, 'turns without a human message do not answer the card')
})

test('regression: turns without a human message are skipped, unless they show their own card', () => {
  const skipped = timeline([[3, {}], [4, {}], [5, { 'next-actions-sent': { text: 'hi' } }]])
  assert.equal(nextSent(skipped, 3), 'hi')
  const textless = timeline([[3, {}], [4, { 'next-actions-sent': { text: '' } }], [5, { 'next-actions-sent': { text: 'hi' } }]])
  assert.equal(nextSent(textless, 3), '', 'an image-only reply stops the search instead of borrowing a later message')
  const ownCard = timeline([[3, {}], [4, { 'next-actions': { model } }], [5, { 'next-actions-sent': { text: 'hi' } }]])
  assert.equal(nextSent(ownCard, 3), '', 'the message answers the newer card of turn 4')
  assert.equal(nextSent(ownCard, 4), 'hi')
  const answeredWithCard = timeline([[3, {}], [4, { 'next-actions-sent': { text: 'hi' }, 'next-actions': { model } }]])
  assert.equal(nextSent(answeredWithCard, 3), 'hi', 'a turn opened by the human answers the card before it')
})

test('usageOf tells sent as-is, sent with edits, and unrelated apart', () => {
  const prompt = '跑一下测试，只跑 src/api 相关用例。'
  assert.equal(usageOf(prompt, `先说一句\n\n${prompt}`), 'full')
  assert.equal(usageOf(prompt, `先说一句\n${prompt}\n最后一句`), 'full')
  assert.equal(usageOf(prompt, '跑一下测试，只跑src/api相关用例。'), 'full')
  assert.equal(usageOf('第一行\n第二行', '前言\n第一行\n第二行'), 'full')
  assert.equal(usageOf(prompt, '跑一下测试，只跑 src/api 和 src/db 的相关用例'), 'partial')
  assert.equal(usageOf('跑一下测试', '跑一下单元测试'), 'partial')
  assert.equal(usageOf(prompt, '帮我写一份发布说明'), null)
  assert.equal(usageOf(prompt, ''), null)
  assert.equal(usageOf('', 'anything'), null)
})

test('edited usage compares one paragraph at a time and includes the 0.6 boundary', () => {
  assert.equal(usageOf('ABCDE', 'a b\ncxy'), 'partial', 'three common characters out of five')
  assert.equal(usageOf('ABCDE', 'a b\ncxyz'), null, '6/11 falls below the threshold')
  assert.equal(usageOf('ABCDE', 'a b\n\ncxy'), null, 'separate paragraphs cannot pool partial matches')
  assert.equal(usageOf('📌 A B', '📌ab!'), null, 'three code points only count as-is')
  assert.equal(usageOf('📌 A B', '📌\nab'), 'full')
})

test('regression: a prompt inside a longer line is not "sent as-is"', () => {
  assert.equal(usageOf('ok', 'Look okay?'), null)
  assert.equal(usageOf('ok', 'ok then'), null)
  assert.equal(usageOf('ok', 'ok'), 'full')
  assert.equal(usageOf('好', '好的，不过先别动'), null)
  assert.equal(usageOf('好', '好'), 'full')
  // Negation is still an edit of the text; the pencil says "sent with edits", never the check.
  assert.equal(usageOf('git push --force', '不要 git push --force'), 'partial')
})

test('regression: "sent with edits" keeps the prompt in order and is not diluted', () => {
  assert.equal(usageOf('跑一下测试', '测试一下跑'), null)
  assert.equal(usageOf('okay', 'kay'), 'partial', 'deleting a character is an edit')
  assert.equal(usageOf('跑测试', '跑测试吧'), null, 'prompts under four characters only count as-is')
  const scattered = '我们讨论一下测试策略：先跑一下所有的单元测试，然后只看 src/api 目录下相关的用例结果，再决定下一步。'
  assert.equal(usageOf('跑一下测试，只跑 src/api 相关用例。', scattered), null)
})

test('each chip is judged on its own: one message can fully use one and partly use another', (t) => {
  const card = mountCard(t, { sent: '跑一下测试。\ngit push origin' })
  card.open()
  assert.deepEqual(chipsOf(card.container).map((chip) => chip.getAttribute('data-used')), ['full', 'partial'])
})

test('card reuses usage on draft edits and recomputes for new sent text or suggestions', (t) => {
  const spy = t.mock.method(String.prototype, 'toLowerCase')
  const countUsageCalls = () => spy.mock.calls.filter((call) => typeof call.this === 'string' && call.this.includes('跑一下')).length
  const model = buildModel()
  const card = mountCard(t, { model, sent: '跑一下测试。' })
  card.open()
  assert.equal(chipsOf(card.container)[0].getAttribute('data-used'), 'full')
  const afterInitial = countUsageCalls()
  assert.ok(afterInitial > 0)

  card.update({ draft: '我的草稿' })
  assert.equal(chipsOf(card.container)[0].getAttribute('data-used'), 'full')
  assert.equal(countUsageCalls(), afterInitial, 'draft edits reuse memoized usage')

  const updatedSent = '跑一下单元测试'
  card.update({ sent: updatedSent })
  assert.equal(chipsOf(card.container)[0].getAttribute('data-used'), 'partial')
  const afterSent = countUsageCalls()
  assert.ok(afterSent > afterInitial, 'new sent text recomputes usage')

  const replacement = { ...model, suggestions: [{ label: '跑测试', prompt: updatedSent }] }
  card.update({ model: replacement })
  assert.equal(chipsOf(card.container)[0].getAttribute('data-used'), 'full')
  assert.ok(countUsageCalls() > afterSent, 'new suggestions recompute usage')
})

test('chips show a check for sent and a pencil for edited', (t) => {
  const fullCard = mountCard(t, { sent: '跑一下测试。' })
  fullCard.open()
  const full = chipsOf(fullCard.container)
  assert.equal(full[0].getAttribute('data-used'), 'full')
  assert.equal(full[0].getAttribute('aria-label'), '跑测试（已发送）：跑一下测试。')
  assert.equal(iconKindOf(full[0]), 'check')
  assert.equal(full[1].hasAttribute('data-used'), false)

  const editedCard = mountCard(t, { sent: 'git push origin' })
  editedCard.open()
  const edited = chipsOf(editedCard.container)
  assert.equal(edited[1].getAttribute('data-used'), 'partial')
  assert.equal(edited[1].getAttribute('aria-label'), '推送（需确认，改后发送）：git push --force')
  assert.equal(iconKindOf(edited[1]), 'edited')
  assert.equal(chipsOf(mountCard(t).container)[0].hasAttribute('data-used'), false)
})

test('chip accessible names follow the locale, punctuation included', (t) => {
  const plain = chipsOf(mountCard(t, { lang: 'en' }).container)
  assert.equal(plain[0].getAttribute('aria-label'), '跑测试: 跑一下测试。')
  assert.equal(plain[1].getAttribute('aria-label'), '推送 (Needs confirmation): git push --force')

  const editedCard = mountCard(t, { lang: 'en', sent: 'git push origin' })
  editedCard.open()
  const edited = chipsOf(editedCard.container)
  assert.equal(edited[1].getAttribute('aria-label'), '推送 (Needs confirmation, Sent with edits): git push --force')
})

test('non-English locales keep their own punctuation', (t) => {
  const ja = chipsOf(mountCard(t, { lang: 'ja' }).container)
  assert.equal(ja[0].getAttribute('aria-label'), '跑测试：跑一下测试。')
  assert.equal(ja[1].getAttribute('aria-label'), '推送（確認が必要）：git push --force')
})

test('the current card stays expanded without a collapse control', (t) => {
  const { container } = mountCard(t)
  assert.equal(foldedOf(container), false)
  assert.ok(!toggleOf(container))
  assert.equal(chipsOf(container).length, 2)
  assert.equal(summaryOf(container)?.getAttribute('aria-expanded'), 'true', 'the hidden summary row tracks the state too')
})

test('an answered card folds to one summary row of the suggestions it used', (t) => {
  const { container } = mountCard(t, { sent: '跑一下测试。\ngit push origin' })
  const row = summaryOf(container)
  assert.ok(row)
  assert.equal(foldedOf(container), true)
  assert.equal(row.tagName, 'BUTTON')
  assert.equal(row.getAttribute('aria-expanded'), 'false')
  assert.equal(row.getAttribute('title'), '修复已完成。', 'hovering shows the context')
  assert.equal(row.getAttribute('aria-label'), '下一步建议：跑测试（已发送），推送（改后发送）')
  assert.equal(textOf(row), '下一步建议·跑测试推送')
  const items = [...row.querySelectorAll('.dshna-summary-item')]
  assert.deepEqual(items.map(iconKindOf), ['check', 'edited'])
  assert.equal(chipsOf(container).length, 2, 'the card stays mounted so unfolding can animate')
  assert.equal(cardOf(container)?.getAttribute('aria-label'), '下一步建议')
})

test('a card answered without using any suggestion shows the count', (t) => {
  const zh = summaryOf(mountCard(t, { sent: '帮我写一份发布说明' }).container)
  assert.equal(textOf(zh), '下一步建议·2 条未使用')
  assert.equal(zh?.getAttribute('aria-label'), '下一步建议：2 条未使用')
  const en = summaryOf(mountCard(t, { sent: '', lang: 'en' }).container)
  assert.equal(textOf(en), 'Suggested next actions·2 unused', 'a textless reply answers the card too')
  assert.equal(en?.getAttribute('aria-label'), 'Suggested next actions: 2 unused')
})

test('the unused count stays grammatical for every locale and count', (t) => {
  const interpolate = (template, params) => template.replace(/\{(\w+)\}/g, (whole, name) => params[name] ?? whole)
  const card = mountCard(t, { sent: '帮我写一份发布说明' })
  for (const [lang, dict] of Object.entries(card.locales)) {
    for (const count of [1, 2, 3]) {
      const suggestions = Array.from({ length: count }, (_, index) => ({ label: `S${index}`, prompt: `prompt ${index}` }))
      const model = modelOf({ shown: true, context: 'c', suggestions })
      card.update({ lang, model })
      const row = summaryOf(card.container)
      const visible = interpolate(dict['summary.count'], { count })
      assert.equal(textOf(row), `${dict['card.title']}·${visible}`, `${lang} visible count ${count}`)
      const summary = interpolate(dict['summary.unused'], { count })
      assert.equal(
        row?.getAttribute('aria-label'),
        interpolate(dict['summary.aria'], { title: dict['card.title'], summary }),
        `${lang} accessible count ${count}`,
      )
    }
  }
})

test('the summary row and the collapse control toggle the card and keep focus on the toggle', (t) => {
  const card = mountCard(t, { sent: '跑一下测试。' })
  card.open()
  assert.equal(foldedOf(card.container), false)
  assert.equal(rootOf(card.container)?.hasAttribute('data-fresh'), false, 'the mounted rows animate; manual expanding does not replay the entrance')
  assert.equal(summaryOf(card.container)?.getAttribute('aria-expanded'), 'true')
  assert.equal(chipsOf(card.container)[0].getAttribute('data-used'), 'full')
  const toggle = toggleOf(card.container)
  assert.ok(toggle)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(toggle.getAttribute('aria-label'), '收起下一步建议')
  assert.equal(card.dom.document.activeElement?.className, 'dshna-toggle')

  card.act(() => { toggle.click() })
  assert.equal(foldedOf(card.container), true)
  assert.equal(card.dom.document.activeElement?.className, 'dshna-summary')
  card.update({ draft: '草稿' })
  assert.equal(foldedOf(card.container), true, 'other updates keep the choice')
})

/** Run `action` while `selected` names the element holding a text selection, if any. */
function withSelection(dom, head, selected, action) {
  const original = dom.document.getSelection
  dom.document.getSelection = () => (selected === null
    ? { isCollapsed: true, containsNode: () => false }
    : { isCollapsed: false, containsNode: (node, partial) => partial && (selected === 'head' ? node === head : node !== head) })
  try {
    action()
  } finally {
    dom.document.getSelection = original
  }
}

test('clicking the context row collapses an answered card', (t) => {
  const card = mountCard(t, { sent: '跑一下测试。' })
  card.open()
  const head = headOf(card.container)
  assert.equal(head?.getAttribute('data-collapsible'), '')
  withSelection(card.dom, head, null, () => { card.act(() => { head?.click() }) })
  assert.equal(foldedOf(card.container), true)
  assert.equal(card.dom.document.activeElement?.className, 'dshna-summary')

  card.open()
  const reopenedHead = headOf(card.container)
  withSelection(card.dom, reopenedHead, 'elsewhere', () => { card.act(() => { reopenedHead?.click() }) })
  assert.equal(foldedOf(card.container), true, 'a selection outside the row does not block the click')
})

test('selecting context text keeps the card open, and the collapse button still works', (t) => {
  const card = mountCard(t, { sent: '跑一下测试。' })
  card.open()
  const head = headOf(card.container)
  withSelection(card.dom, head, 'head', () => { card.act(() => { head?.click() }) })
  assert.equal(foldedOf(card.container), false, 'a drag selecting context text keeps the card open')

  // The button's click bubbles to the row, with or without a selection.
  for (const selected of ['head', null]) {
    const toggle = toggleOf(card.container)
    assert.ok(toggle)
    withSelection(card.dom, head, selected, () => { card.act(() => { toggle.click() }) })
    assert.equal(foldedOf(card.container), true)
    card.open()
  }
})

test('only the context row of an answered card is clickable', (t) => {
  const current = mountCard(t)
  assert.equal(headOf(current.container)?.hasAttribute('data-collapsible'), false)
  current.act(() => { headOf(current.container)?.click() })
  assert.equal(foldedOf(current.container), false, 'the current card never collapses by hand')

  const answered = mountCard(t, { sent: '跑一下测试。' })
  answered.open()
  answered.act(() => { cardOf(answered.container)?.click() })
  assert.equal(foldedOf(answered.container), false)
  answered.act(() => { answered.container.querySelector('.dshna-chips')?.click() })
  assert.equal(foldedOf(answered.container), false, 'a near miss between suggestions keeps the card open')
})

test('regression: the current card folds once its reply arrives, without moving focus', (t) => {
  const card = mountCard(t)
  assert.equal(foldedOf(card.container), false)
  assert.equal(summaryOf(card.container)?.getAttribute('aria-expanded'), 'true')
  card.update({ sent: '跑一下测试。' })
  assert.equal(foldedOf(card.container), true)
  assert.equal(summaryOf(card.container)?.getAttribute('aria-expanded'), 'false')
  assert.ok(card.dom.document.activeElement === card.dom.document.body)
})

test('only a card mounted right after its turn ended carries the entrance animation flag', (t) => {
  const now = Date.now()
  assert.equal(rootOf(mountCard(t, { end: now }).container)?.getAttribute('data-fresh'), '')
  assert.equal(rootOf(mountCard(t, { end: now - 6000 }).container)?.hasAttribute('data-fresh'), false)
  const fresh = mountCard(t, { end: now, sent: '跑一下测试。' })
  assert.equal(rootOf(fresh.container)?.getAttribute('data-fresh'), '', 'a folded card can still animate in when it mounts')
  assert.equal(foldedOf(fresh.container), true)
})

test('every registered locale defines the same keys', (t) => {
  const { locales } = applyPlugin(t)
  assertEightLocaleParity(locales)
})

test('process row maps call phases to running, ok and error', () => {
  assert.equal(rowState('start', undefined), 'running')
  assert.equal(rowState('result', { meta }), 'ok')
  assert.equal(rowState('result', { meta: { shown: false, note: 'x' } }), 'error')
  assert.equal(rowState('result', { isError: true }), 'error')
  assert.equal(rowState('result', { error: { code: 'interrupted' } }), 'error')
})

test('hover styles are guarded by @media (hover: hover)', () => {
  const hoverBlocks = []
  const withoutHoverMedia = styles.replace(/@media\s*\(hover:\s*hover\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g, (_match, body) => {
    hoverBlocks.push(body)
    return ''
  })
  assert.equal(hoverBlocks.length > 0, true, 'expected at least one @media (hover: hover) block')
  const guarded = hoverBlocks.join('\n')
  for (const selector of ['.dshna-head[data-collapsible]:hover .dshna-toggle', '.dshna-toggle:hover', '.dshna-summary:hover', '.dshna-chip:hover:not(:disabled)']) {
    assert.equal(guarded.includes(selector), true, `${selector} must be inside @media (hover: hover)`)
  }
  assert.equal(withoutHoverMedia.includes(':hover'), false, 'no :hover rule may appear outside @media (hover: hover)')
  assert.ok(
    styles.indexOf('.dshna-chip:hover:not(:disabled)') < styles.indexOf('.dshna-chip:active:not(:disabled)'),
    ':active rule must remain after :hover rule',
  )
})

test('regression: only the button itself fills on hover, not the row around it', () => {
  const rule = (selector) => styles.split('\n').find((line) => line.trim().startsWith(`${selector} {`))
  assert.match(rule('.dshna-toggle:hover'), /\bbackground: var\(--dsw-alias-interactive-bg-hover\)/)
  assert.doesNotMatch(rule('.dshna-head[data-collapsible]:hover .dshna-toggle'), /\bbackground\b/)
})

test('plugin ctx.effect teardown clears sharedCtx without clobbering a newer apply', (t) => {
  const dom = installDomEnvironment({ fromUrl: import.meta.url })
  t.after(() => { dom.restore() })
  const fresh = loadBundle().plugin

  const applyWithFocus = () => {
    const editor = composer()
    const input = editor.bind(actions())
    const focus = t.mock.fn()
    editor.shell.focus = focus
    const ctx = createTestContext({
      services: {
        uiConversation: { events: { register: () => () => {} } },
        ...editor.services,
      },
    })
    const get = t.mock.method(ctx, 'get')
    fresh.apply(ctx)
    return {
      fill: () => fresh.__test.fill(input, '', null, 'Run tests.', 's'),
      input, focus, get,
      dispose() {
        ctx.disposeSync()
        ctx.assertClean()
      },
    }
  }

  const first = applyWithFocus()
  assert.equal(first.fill().kind, 'replaced')
  assert.equal(first.focus.mock.callCount(), 1)
  first.dispose()
  assert.equal(first.fill().kind, 'failed')
  assert.deepEqual(first.input.calls, [['setDraft', 'Run tests.']])
  assert.equal(first.focus.mock.callCount(), 1)
  assert.deepEqual(first.get.mock.calls.map(call => call.arguments), [['conversation']])

  const older = applyWithFocus()
  const newer = applyWithFocus()
  assert.equal(older.fill().kind, 'failed')
  assert.deepEqual(older.input.calls, [])
  assert.equal(older.focus.mock.callCount(), 0)
  older.dispose()
  assert.equal(newer.fill().kind, 'replaced')
  assert.equal(newer.focus.mock.callCount(), 1)
  newer.dispose()
  assert.equal(newer.fill().kind, 'failed')
  assert.equal(newer.focus.mock.callCount(), 1)
})
