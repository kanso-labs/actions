import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'

import {
  GITHUB_HOSTED,
  SELF_HOSTED,
  classifySku,
  decide,
  selectRunner,
  usedMinutes,
} from '../.github/scripts/ci-runner-selector.mjs'

// ci-runner-selector.yaml needs the application's installation and the
// organization's real billing data, neither of which a pull request here can
// arrange, so these run its module against a stand-in github and core.

const fixture = JSON.parse(
  fs.readFileSync(
    new URL('./fixtures/billing-usage.json', import.meta.url),
    'utf8',
  ),
)

const repositories = [
  { name: 'private-app', private: true },
  { name: 'private-lib', private: true },
  { name: 'public-site', private: false },
]
const publicRepositories = ['public-site']

const now = new Date('2026-12-18T16:30:00Z')

const linux = (quantity, extra = {}) => ({
  date: '2026-12-10T00:00:00Z',
  pricePerUnit: 0.006,
  product: 'actions',
  quantity,
  repositoryName: 'private-app',
  sku: 'Actions Linux',
  unitType: 'Minutes',
  ...extra,
})

const httpError = (status, message = 'Error') =>
  Object.assign(new Error(message), { status })

// Answers the four requests the module makes, from canned data, and records
// every call. `usage` and `variable` may be an Error to throw instead.
const standIn = ({
  repos = repositories,
  reposError,
  usage = fixture,
  variable = { name: 'CI_RUNNER', value: GITHUB_HOSTED, visibility: 'private' },
  writeError,
} = {}) => {
  const calls = []
  const listForOrg = () => {}
  const github = {
    paginate: async (method, params) => {
      calls.push({ params, route: 'paginate' })
      assert.equal(method, listForOrg)
      if (reposError) throw reposError
      return repos
    },
    request: async (route, params) => {
      calls.push({ params, route })
      if (route === 'GET /organizations/{org}/settings/billing/usage') {
        if (usage instanceof Error) throw usage
        return { data: usage }
      }
      if (route === 'GET /orgs/{org}/actions/variables/{name}') {
        if (variable instanceof Error) throw variable
        if (variable === null) throw httpError(404, 'Not Found')
        return { data: variable }
      }
      if (
        route === 'POST /orgs/{org}/actions/variables' ||
        route === 'PATCH /orgs/{org}/actions/variables/{name}'
      ) {
        if (writeError) throw writeError
        return { data: {} }
      }
      throw new Error(`unexpected request ${route}`)
    },
    rest: { repos: { listForOrg } },
  }

  const logged = []
  const summary = { rows: null, text: '' }
  const core = {
    info: (message) => logged.push(message),
    setOutput: () => {},
    summary: {
      addHeading(text) {
        summary.text += `${text}\n`
        return this
      },
      addTable(rows) {
        summary.rows = rows
        summary.text += rows
          .flat()
          .map((cell) => cell.data ?? cell)
          .join('\n')
        return this
      },
      write: async () => {},
    },
    warning: (message) => logged.push(message),
  }
  return { calls, core, github, logged, summary }
}

const env = (extra = {}) => ({
  DRY_RUN: 'false',
  INCLUDED_MINUTES: '3000',
  LINUX_MINUTE_PRICE: '0.006',
  ORGANIZATION: 'example-org',
  THRESHOLD_MINUTES: '240',
  VARIABLE_NAME: 'CI_RUNNER',
  ...extra,
})

const writes = (calls) =>
  calls.filter(({ route }) => /^(POST|PATCH) /.test(route))

describe('usedMinutes', () => {
  it('counts the private repositories and ignores the public ones', () => {
    const { latest, minutes } = usedMinutes({
      basePrice: 0.006,
      publicRepositories,
      usageItems: fixture.usageItems,
    })
    assert.equal(minutes, 150)
    // The packages and storage records are newer, but say nothing about how
    // far the Actions minutes have caught up.
    assert.equal(latest, '2026-12-03T09:00:00Z')
  })

  it('counts nothing for a month with no usage', () => {
    assert.deepEqual(
      usedMinutes({ basePrice: 0.006, publicRepositories, usageItems: [] }),
      { latest: null, minutes: 0, unrecognised: [] },
    )
  })

  it('weighs non-Linux minutes by their price relative to Linux', () => {
    const { minutes } = usedMinutes({
      basePrice: 0.006,
      publicRepositories,
      usageItems: [
        linux(100),
        linux(30, { pricePerUnit: 0.01, sku: 'Actions Windows' }),
        linux(10, { pricePerUnit: 0.062, sku: 'Actions macOS' }),
        linux(60, { pricePerUnit: 0.005, sku: 'Actions Linux ARM' }),
      ],
    })
    // 100 + 30 * 0.01 / 0.006 + 10 * 0.062 / 0.006 + 60 * 0.005 / 0.006
    assert.ok(Math.abs(minutes - (100 + 50 + 103.3333 + 50)) < 0.001)
  })

  it("takes Linux's price from the usage over the configured one", () => {
    const { minutes } = usedMinutes({
      basePrice: 0.006,
      publicRepositories,
      usageItems: [
        linux(10, { pricePerUnit: 0.008 }),
        linux(10, { pricePerUnit: 0.016, sku: 'Actions Windows' }),
      ],
    })
    assert.equal(minutes, 30)
  })

  it('counts usage from a repository it cannot place', () => {
    const { minutes } = usedMinutes({
      basePrice: 0.006,
      publicRepositories,
      usageItems: [
        linux(5, { repositoryName: 'deleted-repository' }),
        linux(7, { repositoryName: undefined }),
      ],
    })
    assert.equal(minutes, 12)
  })

  it('weighs a zero or missing price as nothing', () => {
    const { minutes } = usedMinutes({
      basePrice: 0.006,
      publicRepositories,
      usageItems: [
        linux(10),
        linux(3, { pricePerUnit: undefined }),
        linux(4, { pricePerUnit: 0 }),
      ],
    })
    assert.equal(minutes, 10)
  })

  it('counts larger runners at their price', () => {
    const { minutes, unrecognised } = usedMinutes({
      basePrice: 0.006,
      publicRepositories,
      usageItems: [
        linux(10, { pricePerUnit: 0.012, sku: 'linux_4_core' }),
        linux(10, { pricePerUnit: 0.077, sku: 'macos_l' }),
      ],
    })
    assert.ok(Math.abs(minutes - (20 + 10 * (0.077 / 0.006))) < 0.001)
    assert.deepEqual(unrecognised, [])
  })

  it('skips self-hosted runner minutes, whatever their price', () => {
    const { minutes, unrecognised } = usedMinutes({
      basePrice: 0.006,
      publicRepositories,
      usageItems: [
        linux(10),
        linux(500, { pricePerUnit: 0, sku: 'Actions Self-Hosted' }),
        linux(500, { pricePerUnit: 0.002, sku: 'actions_self_hosted_linux' }),
      ],
    })
    assert.equal(minutes, 10)
    assert.deepEqual(unrecognised, [])
  })

  it('counts and names a SKU it does not recognise', () => {
    const { minutes, unrecognised } = usedMinutes({
      basePrice: 0.006,
      publicRepositories,
      usageItems: [
        linux(10, { pricePerUnit: 0.012, sku: 'Actions Cloud Sandbox' }),
        linux(10, { pricePerUnit: 0.012, sku: 'Actions Cloud Sandbox' }),
        linux(5, {
          pricePerUnit: 0.006,
          repositoryName: 'public-site',
          sku: 'Actions Something New',
        }),
      ],
    })
    assert.equal(minutes, 40)
    assert.deepEqual(unrecognised, [
      'Actions Cloud Sandbox',
      'Actions Something New',
    ])
  })
})

describe('classifySku', () => {
  it('recognises the hosted runners in both spellings', () => {
    for (const sku of [
      'Actions Linux',
      'Actions Linux ARM',
      'Actions Windows',
      'Actions macOS',
      'actions_linux_slim',
      'actions_windows_arm',
      'linux_4_core',
      'linux_4_core_gpu',
      'windows_64_core_arm',
      'macos_l',
      'macos_xl',
    ])
      assert.equal(classifySku(sku), 'hosted', sku)
  })

  it('recognises self-hosted SKUs before anything else', () => {
    for (const sku of [
      'Actions Self-Hosted',
      'Actions self hosted Linux',
      'actions_self_hosted',
      'Linux self-hosted',
    ])
      assert.equal(classifySku(sku), 'self-hosted', sku)
  })

  it('recognises nothing else', () => {
    for (const sku of [
      'Actions storage',
      'Actions Cloud Sandbox',
      '',
      undefined,
    ])
      assert.equal(classifySku(sku), 'unrecognised', `${sku}`)
  })
})

describe('decide', () => {
  it('stays on GitHub-hosted runners exactly at the threshold', () => {
    assert.deepEqual(decide({ included: 3000, threshold: 240, used: 2760 }), {
      remaining: 240,
      runner: GITHUB_HOSTED,
    })
  })

  it('moves to the self-hosted runner just below the threshold', () => {
    assert.equal(
      decide({ included: 3000, threshold: 240, used: 2760.5 }).runner,
      SELF_HOSTED,
    )
    assert.equal(
      decide({ included: 3000, threshold: 240, used: 2761 }).runner,
      SELF_HOSTED,
    )
  })

  it('moves to the self-hosted runner once the quota is overdrawn', () => {
    assert.deepEqual(decide({ included: 3000, threshold: 240, used: 3100 }), {
      remaining: -100,
      runner: SELF_HOSTED,
    })
  })

  it('stays on GitHub-hosted runners in a month with no usage', () => {
    assert.equal(
      decide({ included: 3000, threshold: 240, used: 0 }).runner,
      GITHUB_HOSTED,
    )
  })

  it('writes compact JSON with no spaces', () => {
    assert.equal(GITHUB_HOSTED, '["ubuntu-latest"]')
    assert.equal(SELF_HOSTED, '["self-hosted","Linux","X64"]')
  })
})

describe('selectRunner', () => {
  it('reads the current UTC month', async () => {
    const { calls, core, github } = standIn()
    await selectRunner({
      core,
      env: env(),
      github,
      now: new Date('2027-01-01T00:05:00Z'),
    })
    const usage = calls.find(({ route }) => route.includes('billing/usage'))
    assert.equal(usage.params.org, 'example-org')
    assert.equal(usage.params.year, 2027)
    assert.equal(usage.params.month, 1)
    const list = calls.find(({ route }) => route === 'paginate')
    assert.deepEqual(list.params, {
      org: 'example-org',
      per_page: 100,
      type: 'public',
    })
  })

  it('leaves an unchanged variable alone', async () => {
    const { calls, core, github } = standIn()
    const result = await selectRunner({ core, env: env(), github, now })
    assert.equal(result.runner, GITHUB_HOSTED)
    assert.equal(result.outcome, 'unchanged')
    assert.equal(result.used, 150)
    assert.equal(result.remaining, 2850)
    assert.deepEqual(writes(calls), [])
  })

  it('updates the variable when the decision changes', async () => {
    const { calls, core, github } = standIn({
      usage: { usageItems: [linux(2900)] },
    })
    const result = await selectRunner({ core, env: env(), github, now })
    assert.equal(result.runner, SELF_HOSTED)
    assert.equal(result.outcome, 'updated')
    assert.deepEqual(writes(calls), [
      {
        params: {
          name: 'CI_RUNNER',
          org: 'example-org',
          value: SELF_HOSTED,
          visibility: 'private',
        },
        route: 'PATCH /orgs/{org}/actions/variables/{name}',
      },
    ])
  })

  it('puts the visibility back to private', async () => {
    const { calls, core, github } = standIn({
      variable: { name: 'CI_RUNNER', value: GITHUB_HOSTED, visibility: 'all' },
    })
    const result = await selectRunner({ core, env: env(), github, now })
    assert.equal(result.outcome, 'updated')
    assert.equal(writes(calls)[0].params.visibility, 'private')
  })

  it('creates the variable when it is missing', async () => {
    const { calls, core, github } = standIn({ variable: null })
    const result = await selectRunner({ core, env: env(), github, now })
    assert.equal(result.outcome, 'created')
    assert.deepEqual(writes(calls), [
      {
        params: {
          name: 'CI_RUNNER',
          org: 'example-org',
          value: GITHUB_HOSTED,
          visibility: 'private',
        },
        route: 'POST /orgs/{org}/actions/variables',
      },
    ])
  })

  it('picks the self-hosted runner when the usage cannot be read', async () => {
    const { calls, core, github, logged } = standIn({
      usage: httpError(403, 'Resource not accessible by integration'),
    })
    const result = await selectRunner({ core, env: env(), github, now })
    assert.equal(result.runner, SELF_HOSTED)
    assert.equal(result.used, null)
    assert.equal(result.outcome, 'updated')
    assert.equal(writes(calls)[0].params.value, SELF_HOSTED)
    assert.ok(logged.some((line) => line.includes('HTTP 403')))
  })

  it('picks the self-hosted runner when the response has no usageItems', async () => {
    for (const usage of [{}, null, { usage_items: [] }, { usageItems: {} }]) {
      const { calls, core, github, logged } = standIn({ usage })
      const result = await selectRunner({ core, env: env(), github, now })
      assert.equal(result.runner, SELF_HOSTED, JSON.stringify(usage))
      assert.equal(result.used, null)
      assert.equal(writes(calls)[0].params.value, SELF_HOSTED)
      assert.ok(logged.some((line) => line.includes('no usageItems array')))
    }
  })

  it('names no repository in the warning on a failed usage read', async () => {
    const { core, github, logged, summary } = standIn({
      usage: httpError(403, 'Resource not accessible by integration'),
    })
    await selectRunner({ core, env: env(), github, now })
    const warning = logged.find((line) => line.startsWith('Could not read'))
    assert.ok(warning)
    const everything = summary.text + logged.join('\n')
    for (const { name } of repositories)
      assert.ok(!everything.includes(name), `${name} was printed`)
  })

  it('warns about a SKU it does not recognise', async () => {
    const { core, github, logged } = standIn({
      usage: {
        usageItems: [
          linux(10, { pricePerUnit: 0.012, sku: 'Actions Mystery' }),
        ],
      },
    })
    const result = await selectRunner({ core, env: env(), github, now })
    assert.equal(result.used, 20)
    assert.ok(
      logged.some(
        (line) =>
          line.includes('does not recognise') &&
          line.includes('Actions Mystery'),
      ),
    )
  })

  it('picks the self-hosted runner when the repositories cannot be listed', async () => {
    const { calls, core, github } = standIn({
      reposError: httpError(500, 'Server Error'),
    })
    const result = await selectRunner({ core, env: env(), github, now })
    assert.equal(result.runner, SELF_HOSTED)
    assert.equal(writes(calls)[0].params.value, SELF_HOSTED)
    assert.ok(!calls.some(({ route }) => route.includes('billing/usage')))
  })

  it('fails when the variable cannot be written', async () => {
    const { core, github } = standIn({
      usage: { usageItems: [linux(2900)] },
      writeError: httpError(403, 'Resource not accessible by integration'),
    })
    await assert.rejects(
      selectRunner({ core, env: env(), github, now }),
      /Resource not accessible/,
    )
  })

  it('fails when the variable cannot be read before writing', async () => {
    const { core, github } = standIn({
      variable: httpError(502, 'Bad Gateway'),
    })
    await assert.rejects(
      selectRunner({ core, env: env(), github, now }),
      /Bad Gateway/,
    )
  })

  it('writes nothing in a dry run', async () => {
    const { calls, core, github, summary } = standIn({
      usage: { usageItems: [linux(2900)] },
    })
    const result = await selectRunner({
      core,
      env: env({ DRY_RUN: 'true' }),
      github,
      now,
    })
    assert.equal(result.runner, SELF_HOSTED)
    assert.equal(result.outcome, 'would be updated')
    assert.deepEqual(writes(calls), [])
    assert.match(summary.text, /dry run/)
  })

  it('does not fail a dry run that cannot read the variable', async () => {
    const { core, github } = standIn({ variable: httpError(403, 'Forbidden') })
    const result = await selectRunner({
      core,
      env: env({ DRY_RUN: 'true' }),
      github,
      now,
    })
    assert.equal(result.outcome, 'unknown, as it could not be read')
  })

  it('summarizes totals and no repository names', async () => {
    const { core, github, logged, summary } = standIn()
    await selectRunner({ core, env: env(), github, now })
    const values = Object.fromEntries(
      summary.rows.slice(1).map(([label, value]) => [label, value]),
    )
    assert.equal(values['Included minutes'], '3,000')
    assert.equal(values['Used by private repositories'], '150')
    assert.equal(values.Remaining, '2,850')
    assert.equal(values.Threshold, '240')
    assert.match(values.Decision, /^\["ubuntu-latest"\]/)
    assert.equal(values.CI_RUNNER, 'unchanged')
    assert.match(values['Usage data'], /2026-12-03T09:00:00Z/)
    const everything = summary.text + logged.join('\n')
    for (const { name } of repositories)
      assert.ok(!everything.includes(name), `${name} was printed`)
  })

  it('refuses a value that is not a number', async () => {
    const { core, github } = standIn()
    await assert.rejects(
      selectRunner({
        core,
        env: env({ THRESHOLD_MINUTES: 'four hours' }),
        github,
        now,
      }),
      /THRESHOLD_MINUTES must be a number/,
    )
  })
})
