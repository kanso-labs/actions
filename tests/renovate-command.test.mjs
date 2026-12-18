import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { githubScript, httpError, standInCore } from './workflow-script.mjs'

// _renovate-command.yaml answers a comment on a pull request, which no pull
// request here can arrange, and it used to run on gh, which the self-hosted
// runner private repositories move to does not carry. These run its script
// against a stand-in github.
const script = githubScript('_renovate-command.yaml', 'Run the command')

const marker = '<!-- rebase-check -->'
const renovateBody = `Updates foo.\n\n---\n\n - [ ] ${marker} If you want to rebase/retry this PR, check this box\n`

const originalEnv = { ...process.env }
afterEach(() => {
  process.env = { ...originalEnv }
})

const run = async ({
  body = '@renovate rebase',
  dispatchError,
  isPullRequest = 'true',
  permission = 'write',
  pullBody = renovateBody,
} = {}) => {
  process.env = {
    ...process.env,
    COMMENT_AUTHOR: 'someone',
    COMMENT_BODY: body,
    COMMENT_ID: '42',
    IS_PULL_REQUEST: isPullRequest,
    ISSUE_NUMBER: '7',
    RUNNER_REPOSITORY: 'renovate',
    RUNNER_WORKFLOW: 'renovate.yaml',
  }
  const calls = []
  const reactions = []
  const github = {
    rest: {
      actions: {
        createWorkflowDispatch: async (params) => {
          calls.push(['dispatch', params])
          if (dispatchError) throw dispatchError
        },
      },
      pulls: {
        get: async (params) => {
          calls.push(['get', params])
          return { data: { body: pullBody } }
        },
        update: async (params) => calls.push(['update', params]),
      },
      reactions: {
        createForIssueComment: async ({ comment_id, content }) => {
          assert.equal(comment_id, 42)
          reactions.push(content)
        },
      },
      repos: {
        get: async (params) => {
          calls.push(['repo', params])
          return { data: { default_branch: 'main' } }
        },
        getCollaboratorPermissionLevel: async (params) => {
          calls.push(['permission', params])
          return { data: { permission } }
        },
      },
    },
  }
  const context = { repo: { owner: 'example-org', repo: 'app' } }
  const { core, log } = standInCore()
  await script(github, context, core)
  return { calls, core, log, reactions }
}

const named = (calls, name) =>
  calls.filter(([call]) => call === name).map(([, params]) => params)

describe('_renovate-command.yaml', () => {
  it('ticks the rebase box and dispatches the runner on this repository', async () => {
    const { calls, core, reactions } = await run()
    assert.equal(core.failed, null)
    assert.deepEqual(reactions, ['eyes', 'rocket'])
    const [update] = named(calls, 'update')
    assert.equal(update.pull_number, 7)
    assert.ok(update.body.includes(`- [x] ${marker}`))
    assert.ok(!update.body.includes(`- [ ] ${marker}`))
    assert.deepEqual(named(calls, 'repo'), [
      { owner: 'example-org', repo: 'renovate' },
    ])
    assert.deepEqual(named(calls, 'dispatch'), [
      {
        inputs: { repository: 'example-org/app' },
        owner: 'example-org',
        ref: 'main',
        repo: 'renovate',
        workflow_id: 'renovate.yaml',
      },
    ])
  })

  it('dispatches without touching the body for run', async () => {
    const { calls, reactions } = await run({ body: '@renovate run' })
    assert.deepEqual(named(calls, 'update'), [])
    assert.equal(named(calls, 'dispatch').length, 1)
    assert.deepEqual(reactions, ['eyes', 'rocket'])
  })

  it('reads a command at the start of any line, after spaces', async () => {
    const { calls } = await run({ body: 'Thanks.\n  @renovate   retry\n' })
    assert.equal(named(calls, 'update').length, 1)
  })

  it('ignores a quoted command and a mention inside a sentence', async () => {
    for (const body of ['> @renovate rebase', 'please @renovate rebase']) {
      const { calls, core, reactions } = await run({ body })
      assert.deepEqual(calls, [])
      assert.deepEqual(reactions, [])
      assert.equal(core.failed, null)
    }
  })

  it('does not reach across lines for the command', async () => {
    const { calls } = await run({ body: '@renovate\nrebase' })
    assert.deepEqual(calls, [])
  })

  it('ignores somebody without write access, without failing', async () => {
    const { calls, core, log, reactions } = await run({ permission: 'read' })
    assert.deepEqual(reactions, ['confused'])
    assert.equal(core.failed, null)
    assert.deepEqual(named(calls, 'dispatch'), [])
    assert.ok(
      log.some(([kind, message]) => kind === 'notice' && /read/.test(message)),
    )
  })

  it('refuses an unknown command', async () => {
    const { calls, core, reactions } = await run({ body: '@renovate dance' })
    assert.match(core.failed, /Unknown command "dance"/)
    assert.deepEqual(reactions, ['eyes', 'confused'])
    assert.deepEqual(named(calls, 'dispatch'), [])
  })

  it('refuses a rebase on an issue', async () => {
    const { core, reactions } = await run({ isPullRequest: 'false' })
    assert.match(core.failed, /needs a pull request/)
    assert.deepEqual(reactions, ['eyes', 'confused'])
  })

  it('refuses a pull request with no rebase box', async () => {
    for (const pullBody of ['A person wrote this.', null]) {
      const { calls, core } = await run({ pullBody })
      assert.match(core.failed, /no Renovate rebase checkbox/)
      assert.deepEqual(named(calls, 'update'), [])
      assert.deepEqual(named(calls, 'dispatch'), [])
    }
  })

  it('leaves a ticked box ticked and still dispatches', async () => {
    const { calls } = await run({
      pullBody: renovateBody.replace('- [ ]', '- [x]'),
    })
    assert.ok(named(calls, 'update')[0].body.includes(`- [x] ${marker}`))
    assert.equal(named(calls, 'dispatch').length, 1)
  })

  it('reacts and fails when the dispatch is refused', async () => {
    const { core, reactions } = await run({
      dispatchError: httpError(422, 'Unexpected inputs provided'),
    })
    assert.match(
      core.failed,
      /Could not dispatch renovate.yaml in example-org\/renovate: Unexpected inputs/,
    )
    assert.deepEqual(reactions, ['eyes', 'confused'])
  })
})
