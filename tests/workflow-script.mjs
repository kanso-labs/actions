import assert from 'node:assert/strict'
import fs from 'node:fs'

// Cuts an actions/github-script body out of a workflow by its step's name and
// returns it as a function of github, context and core, so a test runs what
// ships rather than a copy of it.
export const githubScript = (file, name) => {
  const workflow = fs.readFileSync(
    new URL(`../.github/workflows/${file}`, import.meta.url),
    'utf8',
  )
  const lines = workflow.split('\n')
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`)
  assert.notEqual(start, -1, `no step named ${name}`)
  const run = lines.findIndex(
    (line, i) => i > start && /^\s+script: \|$/.test(line),
  )
  const indent = lines[run + 1].search(/\S/)
  const body = []
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== '' && line.search(/\S/) < indent) break
    body.push(line.slice(indent))
  }
  const AsyncFunction = (async () => {}).constructor
  return new AsyncFunction('github', 'context', 'core', body.join('\n'))
}

export const httpError = (status, message) =>
  Object.assign(new Error(message), { status })

// A stand-in core that records what a script logs and whether it failed.
export const standInCore = () => {
  const log = []
  const core = {
    failed: null,
    info: (message) => log.push(['info', message]),
    notice: (message) => log.push(['notice', message]),
    setFailed: (message) => {
      core.failed = message
      log.push(['failed', message])
    },
    warning: (message) => log.push(['warning', message]),
  }
  return { core, log }
}
