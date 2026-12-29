import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, SidechatService } from '../lib/index.js'

const MESSAGES = [
  { role: 'user', content: [{ type: 'text', text: '主对话问题' }] },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: '我来看看' },
      { type: 'tool-call', name: 'read_file', arguments: '{"path":"src/a.ts"}' },
    ],
  },
  { role: 'tool', isError: true, content: [{ type: 'text', text: 'not found' }] },
]

function createHarness(options = {}) {
  const provided = new Map()
  const disposers = []
  const calls = { stream: [], provides: [], effects: [] }
  const session = options.session === undefined
    ? {
        header: { cwd: '/repo' },
        deriveMessages: () => MESSAGES,
      }
    : options.session
  const selection = Object.hasOwn(options, 'selection')
    ? options.selection
    : { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' }
  const streamImpl = options.stream ?? (async function* () {
    yield { type: 'reasoning-delta', index: 0, text: '先思考' }
    yield { type: 'text-delta', index: 0, text: '你好，世界' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const fs = {
    async resolve(file, resolveOptions) {
      return { path: file, cwd: resolveOptions?.cwd }
    },
    async readText(target) {
      if (target.path === '.git/HEAD') return 'ref: refs/heads/main\n'
      if (target.path === 'AGENTS.md') return 'Use tabs.\n'
      throw new Error('ENOENT')
    },
  }
  const services = {
    sessions: { get: id => (session !== null && id === 's1' ? session : undefined) },
    sessionTitle: { get: () => ({ title: '测试会话' }) },
    fs,
    agentDefaultModel: { currentSelection: () => selection },
    llm: {
      listProviders: () => [
        { id: 'deepseek', name: 'DeepSeek' },
        { id: 'other', name: 'Other' },
      ],
      listModels: async providerId => (
        providerId === 'deepseek'
          ? [{ id: 'deepseek-v4', name: 'DeepSeek V4' }]
          : [{ id: 'other-model', name: 'Other Model' }]
      ),
      resolveModelInfo: async (providerId, modelId) => {
        if (providerId === 'other') throw new Error('metadata unavailable')
        return {
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: modelId === 'deepseek-v4' ? 'high' : undefined,
          },
        }
      },
      stream: generateOptions => {
        calls.stream.push(generateOptions)
        return streamImpl(generateOptions, calls.stream.length)
      },
    },
  }
  if (options.beforeStream !== undefined) options.beforeStream(services)
  const ctx = {
    reflect: {
      provide(name, value) {
        provided.set(name, value)
        calls.provides.push(name)
      },
    },
    effect(factory, label) {
      calls.effects.push(label)
      disposers.push(factory())
      return () => {}
    },
    get(name) {
      return services[name]
    },
  }
  apply(ctx)
  const service = provided.get('sidechat')
  assert.ok(service instanceof SidechatService, 'apply registers SidechatService')
  return { service, ctx, provided, disposers, calls, services }
}

async function waitForJob(service, jobId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const result = service.poll({ jobId })
    if (result.done) return result
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`job ${jobId} did not finish`)
}

test('apply registers the service with the Gateway binding and disposal hook', () => {
  const { service, provided, calls, disposers } = createHarness()
  assert.equal(provided.get('sidechat'), service)
  assert.deepEqual(calls.provides, ['sidechat'])
  assert.equal(calls.effects.length, 1)
  assert.equal(service.typertRemote.service, service)
  assert.equal(service.typertRemote.serviceKey, 'sidechat')
  assert.equal(service.typertRemote.namespace, 'sidechat')
  assert.equal(Object.isFrozen(service.typertRemote), true)
  assert.equal(typeof disposers[0], 'function')
  disposers[0]()
})

test('getContext projects project, git branch, title and recent conversation', async () => {
  const { service } = createHarness()
  const context = await service.getContext({ sessionId: 's1' })
  assert.equal(context.root, '/repo')
  assert.equal(context.branch, 'main')
  assert.equal(context.conversation.title, '测试会话')
  assert.deepEqual(context.conversation.messages, [
    { role: 'user', text: '主对话问题' },
    { role: 'assistant', text: '我来看看\n[调用工具 read_file {"path":"src/a.ts"}]' },
    { role: 'tool', text: '[工具结果（失败）] not found' },
  ])
})

test('getContext degrades to empty context for an unknown session', async () => {
  const { service } = createHarness({ session: null })
  const context = await service.getContext({ sessionId: 'missing' })
  assert.deepEqual(context, {
    root: null,
    branch: null,
    conversation: { title: null, messages: [] },
  })
})

test('models exposes grouped providers, reasoning efforts and the current route', async () => {
  const { service } = createHarness()
  const catalog = await service.models()
  assert.deepEqual(catalog.current, { provider: 'deepseek', model: 'deepseek-v4' })
  assert.deepEqual(catalog.groups, [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [{
        id: 'deepseek-v4',
        name: 'DeepSeek V4',
        reasoning: {
          efforts: [
            { id: 'low', name: 'Low' },
            { id: 'high', name: 'High' },
          ],
          defaultEffort: 'high',
        },
      }],
    },
    {
      id: 'other',
      name: 'Other',
      models: [{ id: 'other-model', name: 'Other Model' }],
    },
  ])
})

test('start streams reasoning and text, then poll reports completion', async () => {
  const { service, calls } = createHarness()
  const { jobId } = await service.start({
    sessionId: 's1',
    messages: [{ role: 'user', content: '解释一下' }],
    provider: 'deepseek',
    model: 'deepseek-v4',
    reasoningEffort: 'high',
  })
  const result = await waitForJob(service, jobId)
  assert.deepEqual(result, {
    done: true,
    text: '你好，世界',
    reasoning: '先思考',
    error: null,
  })
  assert.equal(calls.stream.length, 1)
  const request = calls.stream[0]
  assert.equal(request.provider, 'deepseek')
  assert.equal(request.model, 'deepseek-v4')
  assert.equal(request.reasoningEffort, 'high')
  assert.equal(request.temperature, undefined, 'route defaults stay untouched')
  assert.equal(request.maxTokens, undefined, 'route defaults stay untouched')
  assert.match(request.system, /Working directory: \/repo/)
  assert.match(request.system, /Git branch: main/)
  assert.match(request.system, /Session title: 测试会话/)
  assert.match(request.system, /Use tabs\./)
  assert.match(request.system, /## Main conversation context/)
  assert.match(request.system, /\[tool\]\n\[工具结果（失败）\] not found/)
  assert.equal(request.messages.length, 1)
  assert.deepEqual(request.messages[0].content, [{ type: 'text', text: '解释一下' }])
})

test('start retries once with a hard no-tools constraint after a tool-only reply', async () => {
  const stream = async function* (_options, attempt) {
    if (attempt === 1) {
      yield { type: 'text-delta', index: 0, text: '<|DSML|function_calls>' }
    } else {
      yield { type: 'text-delta', index: 0, text: '正常回答' }
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const { service, calls } = createHarness({ stream })
  const { jobId } = await service.start({
    sessionId: 's1',
    messages: [{ role: 'user', content: '查一下文件' }],
  })
  const result = await waitForJob(service, jobId)
  assert.equal(result.text, '正常回答')
  assert.equal(result.error, null)
  assert.equal(calls.stream.length, 2)
  assert.doesNotMatch(calls.stream[0].system, /## Hard constraint/)
  assert.match(calls.stream[1].system, /## Hard constraint/)
  assert.match(calls.stream[1].system, /Tools are unavailable in this panel/)
})

test('start retries an empty reply once, then shows a readable fallback', async () => {
  const stream = async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const { service, calls } = createHarness({ stream })
  const { jobId } = await service.start({
    sessionId: 's1',
    messages: [{ role: 'user', content: '你好' }],
  })
  const result = await waitForJob(service, jobId)
  assert.equal(calls.stream.length, 2)
  assert.match(result.text, /^（这次没有生成可显示的正文/)
  assert.equal(result.error, null)
})

test('a terminal error chunk surfaces as the job error', async () => {
  const stream = async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream failed' } } }
  }
  const { service, calls } = createHarness({ stream })
  const { jobId } = await service.start({
    sessionId: 's1',
    messages: [{ role: 'user', content: '你好' }],
  })
  const result = await waitForJob(service, jobId)
  assert.equal(result.done, true)
  assert.equal(result.error, 'upstream failed')
  assert.equal(calls.stream.length, 1)
})

test('a thrown stream failure surfaces as the job error', async () => {
  const stream = async function* () {
    throw new Error('network down')
  }
  const { service } = createHarness({ stream })
  const { jobId } = await service.start({
    sessionId: 's1',
    messages: [{ role: 'user', content: '你好' }],
  })
  const result = await waitForJob(service, jobId)
  assert.equal(result.done, true)
  assert.equal(result.error, 'network down')
})

test('start rejects unusable input and missing model routes', async () => {
  const { service } = createHarness()
  await assert.rejects(
    service.start({ sessionId: 's1', messages: [] }),
    /no messages to send/,
  )
  const unavailable = createHarness({ selection: undefined })
  await assert.rejects(
    unavailable.service.start({ sessionId: 's1', messages: [{ role: 'user', content: '你好' }] }),
    /no model route is available/,
  )
  await assert.rejects(
    service.start({ sessionId: 's1', messages: undefined }),
    /no messages to send/,
  )
})

test('poll and stop report unknown jobs and remove stopped jobs', async () => {
  const { service } = createHarness()
  assert.deepEqual(service.poll({ jobId: 'missing' }), {
    done: true,
    text: '',
    reasoning: '',
    error: 'side chat: job not found',
  })
  assert.deepEqual(service.stop({ jobId: 'missing' }), { stopped: true })
  const { jobId } = await service.start({
    sessionId: 's1',
    messages: [{ role: 'user', content: '你好' }],
  })
  assert.deepEqual(service.stop({ jobId }), { stopped: true })
  const polled = service.poll({ jobId })
  assert.equal(polled.done, true)
  assert.equal(polled.error, 'side chat: job not found')
})
