// The logic behind ci-runner-selector.yaml: read how much of the month's
// included Actions usage the organization's private repositories have used,
// decide where their CI runs, and write that to the CI_RUNNER organization
// variable their jobs read.
//
// It lives in a module rather than inline in the workflow so that the parsing
// and the decision have unit tests, in tests/ci-runner-selector.test.mjs: a
// live run needs the application's installation and real billing data, which
// no pull request here can arrange.
//
// This repository is public, so the run's log and summary are too. Nothing
// here prints a repository name or a per-repository figure: totals only.

export const GITHUB_HOSTED = '["ubuntu-latest"]'
export const SELF_HOSTED = '["self-hosted","Linux","X64"]'

// The SKU whose minutes the included amount is quoted in. Team's included
// compute is a monetary amount, $18, which is 3,000 minutes at this SKU's
// price, so every other runner draws on it at its price relative to this one.
const BASE_SKU = 'Actions Linux'

// What each Actions minutes SKU does to the included amount, by its name.
//
// Every GitHub-hosted runner in a private repository draws on it, larger
// runners included on GitHub Team, at its own price; self-hosted runners never
// do (docs.github.com/en/billing/concepts/product-billing/github-actions). The
// billing usage API names its SKUs for display, "Actions Linux" or "Actions
// Linux ARM", while the pricing reference names them "actions_linux" or
// "linux_4_core", so both spellings are recognised.
//
// A self-hosted SKU is skipped by name before anything else: GitHub has
// announced a platform charge for self-hosted runners, and should it arrive as
// an actions Minutes SKU, RDesktop's own minutes must not count against the
// amount that decides whether to use RDesktop.
//
// Anything else is unrecognised. It is counted, at its price, and named in a
// warning: counting a SKU that turns out free only moves CI to RDesktop early,
// while leaving out one that draws on the amount runs CI into the overage,
// where the $0 budget fails every job.
const SELF_HOSTED_SKU = /self[\s_-]*hosted/i
const HOSTED_SKU = /^(actions[\s_]+)?(linux|windows|macos)([\s_-]|$)/i

export const classifySku = (sku = '') => {
  if (SELF_HOSTED_SKU.test(sku)) return 'self-hosted'
  if (HOSTED_SKU.test(sku)) return 'hosted'
  return 'unrecognised'
}

const isActionsMinutes = (item) =>
  item.product === 'actions' && item.unitType === 'Minutes'

// Turns one month of GET /organizations/{org}/settings/billing/usage into the
// included minutes private repositories used, in minutes of BASE_SKU.
//
// Only usage from a repository known to be public is left out, rather than
// only usage from one known to be private counted: a repository deleted since
// still drew on the same included amount, and guessing low here is what would
// run CI into the paid overage.
//
// `latest` is the newest Actions minutes record, of any repository, which is
// how far the billing data has caught up; other products report on their own
// schedule and say nothing about it.
export const usedMinutes = ({ basePrice, publicRepositories, usageItems }) => {
  const isPublic = new Set(publicRepositories)
  const observedBase = usageItems.find(
    (item) => item.sku === BASE_SKU && item.pricePerUnit > 0,
  )?.pricePerUnit
  const base = observedBase ?? basePrice

  let minutes = 0
  let latest = null
  const unrecognised = new Set()
  for (const item of usageItems) {
    if (!isActionsMinutes(item)) continue
    if (item.date && (latest === null || item.date > latest)) latest = item.date
    const kind = classifySku(item.sku)
    if (kind === 'self-hosted') continue
    if (kind === 'unrecognised') unrecognised.add(item.sku ?? '(no SKU)')
    if (item.repositoryName && isPublic.has(item.repositoryName)) continue
    const quantity = Number(item.quantity) || 0
    // A zero or missing price draws nothing from a monetary amount.
    const weight = item.pricePerUnit > 0 ? item.pricePerUnit / base : 0
    minutes += quantity * weight
  }
  return { latest, minutes, unrecognised: [...unrecognised].sort() }
}

// remaining >= threshold keeps CI on GitHub-hosted runners. Exactly at the
// threshold still counts as enough.
export const decide = ({ included, threshold, used }) => {
  const remaining = included - used
  return {
    remaining,
    runner: remaining >= threshold ? GITHUB_HOSTED : SELF_HOSTED,
  }
}

const number = (env, name) => {
  const value = Number(env[name])
  if (env[name] === undefined || env[name] === '' || !Number.isFinite(value))
    throw new Error(`${name} must be a number, got "${env[name] ?? ''}".`)
  return value
}

// An error's message from Octokit names the endpoint and GitHub's own
// message, never the data, so it is safe to print in a public log.
const describe = (error) =>
  error?.status ? `HTTP ${error.status}: ${error.message}` : `${error}`

const readUsage = async ({ github, organization, now }) => {
  const repositories = await github.paginate(github.rest.repos.listForOrg, {
    org: organization,
    per_page: 100,
    // Only the public names are used, and listing them needs no access to
    // any private repository, so the application is installed on this one
    // alone.
    type: 'public',
  })
  const publicRepositories = repositories
    .filter((repository) => !repository.private)
    .map((repository) => repository.name)

  // The included amount resets at 00:00 UTC on the first of each month, so
  // the period is the current calendar month in UTC.
  const response = await github.request(
    'GET /organizations/{org}/settings/billing/usage',
    {
      month: now.getUTCMonth() + 1,
      org: organization,
      year: now.getUTCFullYear(),
    },
  )
  // A body without the array is a changed or broken response, not a month
  // with no usage: reading it as zero would pick GitHub-hosted runners after
  // the quota had gone.
  if (!Array.isArray(response.data?.usageItems))
    throw new Error('The usage response has no usageItems array.')
  return { publicRepositories, usageItems: response.data.usageItems }
}

const readVariable = async ({ github, name, organization }) => {
  try {
    const response = await github.request(
      'GET /orgs/{org}/actions/variables/{name}',
      { name, org: organization },
    )
    return response.data
  } catch (error) {
    if (error?.status === 404) return null
    throw error
  }
}

const writeVariable = async ({
  current,
  github,
  name,
  organization,
  value,
}) => {
  if (current === null) {
    await github.request('POST /orgs/{org}/actions/variables', {
      name,
      org: organization,
      value,
      visibility: 'private',
    })
    return 'created'
  }
  if (current.value === value && current.visibility === 'private')
    return 'unchanged'
  await github.request('PATCH /orgs/{org}/actions/variables/{name}', {
    name,
    org: organization,
    value,
    visibility: 'private',
  })
  return 'updated'
}

const freshness = (latest, now) => {
  if (latest === null) return 'No usage reported this month yet'
  const hours = (now.getTime() - Date.parse(latest)) / 3_600_000
  return `Through ${latest} (${hours.toFixed(1)} hours before this run)`
}

const whole = (minutes) => Math.round(minutes).toLocaleString('en-US')

export const selectRunner = async ({
  core,
  env = process.env,
  github,
  now = new Date(),
}) => {
  const organization = env.ORGANIZATION
  const name = env.VARIABLE_NAME
  const dryRun = env.DRY_RUN === 'true'
  const included = number(env, 'INCLUDED_MINUTES')
  const threshold = number(env, 'THRESHOLD_MINUTES')
  const basePrice = number(env, 'LINUX_MINUTE_PRICE')

  let used = null
  let remaining = null
  let latest = null
  let runner
  let reason
  try {
    const usage = await readUsage({ github, now, organization })
    let unrecognised
    ;({
      latest,
      minutes: used,
      unrecognised,
    } = usedMinutes({ basePrice, ...usage }))
    // SKU names are GitHub's own, not anything about a repository, so they
    // are safe to print.
    if (unrecognised.length > 0)
      core.warning(
        `Counted Actions minutes SKUs this script does not recognise: ${unrecognised.join(', ')}. Check whether they draw on the included amount, and teach classifySku in .github/scripts/ci-runner-selector.mjs.`,
      )
    ;({ remaining, runner } = decide({ included, threshold, used }))
    reason =
      runner === GITHUB_HOSTED
        ? 'Enough included minutes remain'
        : 'Too few included minutes remain'
  } catch (error) {
    core.warning(
      `Could not read this month's usage, so CI goes to the self-hosted runner. ${describe(error)}`,
    )
    runner = SELF_HOSTED
    reason = 'The usage could not be read'
  }

  let outcome
  if (dryRun) {
    try {
      const current = await readVariable({ github, name, organization })
      outcome =
        current === null
          ? 'would be created'
          : current.value === runner && current.visibility === 'private'
            ? 'would stay unchanged'
            : 'would be updated'
    } catch (error) {
      core.warning(`Could not read ${name}. ${describe(error)}`)
      outcome = 'unknown, as it could not be read'
    }
  } else {
    // Any error here fails the job, so that a selector that cannot write shows
    // as a red run rather than leaving a stale value in place unnoticed.
    const current = await readVariable({ github, name, organization })
    outcome = await writeVariable({
      current,
      github,
      name,
      organization,
      value: runner,
    })
  }

  const row = (label, value) => [label, `${value}`]
  await core.summary
    .addHeading(dryRun ? 'CI runner (dry run)' : 'CI runner', 2)
    .addTable([
      [
        { data: 'What', header: true },
        { data: 'Value', header: true },
      ],
      row('Included minutes', whole(included)),
      row(
        'Used by private repositories',
        used === null ? 'unknown' : whole(used),
      ),
      row('Remaining', remaining === null ? 'unknown' : whole(remaining)),
      row('Threshold', whole(threshold)),
      row('Decision', `${runner} (${reason.toLowerCase()})`),
      row(name, outcome),
      row('Usage data', freshness(latest, now)),
    ])
    .write()

  core.info(
    `${reason}: ${name} = ${runner}, ${outcome}${dryRun ? ' (dry run)' : ''}.`,
  )
  core.setOutput('runner', runner)
  core.setOutput('outcome', outcome)
  return { latest, outcome, remaining, runner, used }
}
