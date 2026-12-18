import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'

import { githubScript, standInCore } from './workflow-script.mjs'

// _dependabot-auto-merge.yaml acts on a pull request Dependabot opened, which
// no pull request here can arrange, and it used to run on gh, which the
// self-hosted runner private repositories move to does not carry. These run
// its script against a stand-in github.
const script = githubScript('_dependabot-auto-merge.yaml', 'Enable auto-merge')

const originalEnv = { ...process.env }
afterEach(() => {
  process.env = { ...originalEnv }
})

const run = async ({ graphqlError } = {}) => {
  process.env = {
    ...process.env,
    PULL_REQUEST_ID: 'PR_node',
    PULL_REQUEST_NUMBER: '12',
    PULL_REQUEST_SHA: 'abc123',
  }
  const calls = []
  const github = {
    graphql: async (query, variables) => {
      calls.push(['graphql', { query, variables }])
      if (graphqlError) throw new Error(graphqlError)
    },
    rest: {
      pulls: { merge: async (params) => calls.push(['merge', params]) },
    },
  }
  const context = { repo: { owner: 'example-org', repo: 'app' } }
  const { core } = standInCore()
  await script(github, context, core)
  return calls
}

describe('_dependabot-auto-merge.yaml', () => {
  it('turns on squash auto-merge for the pull request', async () => {
    const calls = await run()
    assert.equal(calls.length, 1)
    const [[kind, { query, variables }]] = calls
    assert.equal(kind, 'graphql')
    assert.match(query, /enablePullRequestAutoMerge/)
    assert.match(query, /mergeMethod: SQUASH/)
    assert.deepEqual(variables, { id: 'PR_node' })
  })

  it('merges at once a pull request that could merge already', async () => {
    for (const status of ['clean', 'unstable', 'has_hooks']) {
      const calls = await run({
        graphqlError: `Pull request Pull request is in ${status} status`,
      })
      assert.deepEqual(calls[1], [
        'merge',
        {
          merge_method: 'squash',
          owner: 'example-org',
          pull_number: 12,
          repo: 'app',
          sha: 'abc123',
        },
      ])
    }
  })

  it('fails on any other refusal', async () => {
    await assert.rejects(
      run({ graphqlError: 'Auto merge is not allowed for this repository' }),
      /Auto merge is not allowed/,
    )
  })
})
