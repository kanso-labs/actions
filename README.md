# github-actions

Shared GitHub Actions workflows and composite actions for the `kanso-labs`
organization.

Every repository here is public, so nothing needs to be configured for one of
them to consume these. A private consumer would need
`Settings → Actions → General → Access` opened up first.

## What is here

| Thing                                                                          | Kind              | Solves                                                                           |
| ------------------------------------------------------------------------------ | ----------------- | -------------------------------------------------------------------------------- |
| [`lint-workflows`](lint-workflows)                                             | Composite action  | Running actionlint, pinned, in every repository that has workflows               |
| [`setup-node`](setup-node)                                                     | Composite action  | The Node setup preamble repeated in every Node CI job                            |
| [`upstream-changelog`](upstream-changelog)                                     | Composite action  | Getting an updated dependency's own release notes into a consumer's changelog    |
| [`_publish-npm.yaml`](.github/workflows/_publish-npm.yaml)                     | Reusable workflow | Publishing a released version to npm and to GitHub Packages, from its tag        |
| [`_check-published.yaml`](.github/workflows/_check-published.yaml)             | Reusable workflow | Opening an issue when a tagged release is missing from a registry                |
| [`_release-please.yaml`](.github/workflows/_release-please.yaml)               | Reusable workflow | Proposing releases, with a token whose pull requests run CI                      |
| [`_renovate-command.yaml`](.github/workflows/_renovate-command.yaml)           | Reusable workflow | Answering `@renovate rebase` on a pull request, the way Dependabot does          |
| [`_dependabot-auto-merge.yaml`](.github/workflows/_dependabot-auto-merge.yaml) | Reusable workflow | Merging Dependabot's minor and patch fixes once checks pass, as Renovate's do    |
| [`_add-to-project.yaml`](.github/workflows/_add-to-project.yaml)               | Reusable workflow | Putting every new issue on its project, from every repository the project covers |
| [`_sync-labels.yaml`](.github/workflows/_sync-labels.yaml)                     | Reusable workflow | Keeping a repository's labels to the organization's `labels.yaml`                |
| [`ci-runner-selector.yaml`](.github/workflows/ci-runner-selector.yaml)         | Scheduled here    | Moving private CI to the self-hosted runner before the included minutes run out  |

## Consuming them

Pin an exact version. Renovate opens the bump pull requests, the same way it
does for every other action these repositories pin.

```yaml
- name: Set up Node
  uses: kanso-labs/actions/setup-node@v4.0.0
```

```yaml
concurrency:
  cancel-in-progress: false
  group: release-please

jobs:
  release-please:
    name: Propose releases
    uses: kanso-labs/actions/.github/workflows/_release-please.yaml@v4.0.0
    secrets:
      client-id: ${{ secrets.RELEASE_PLEASE_CLIENT_ID }}
      private-key: ${{ secrets.RELEASE_PLEASE_PRIVATE_KEY }}
```

That `concurrency` block is not optional — see below.

Tracking `@main` instead would mean a mistake here breaks CI in every consuming
repository at once, with no way to hold one back. That is the whole reason for
the tags.

## `setup-node`

Reads the Node version from `.tool-versions`, restores the npm cache, and runs
`npm ci`. Full inputs are in [its README](setup-node/README.md).

The npm cache comes from `actions/setup-node`'s own `cache: npm`, which is why
consumers do not need a separate `actions/cache` step for `~/.npm`. Any such
step left behind is doing nothing.

## `lint-workflows`

Runs actionlint over `.github/workflows`, at a pinned version. Full inputs are
in [its README](lint-workflows/README.md).

Put it in the job a ruleset already requires rather than in a job of its own. A
new job means a new check name, and a check name nothing requires can fail
without stopping anything — so a workflow linter added that way reports problems
to no one.

A repository silences a rule by committing `.github/actionlint.yaml`, which
actionlint discovers by itself.

One stale-list case is already handled here and needs nothing from consumers.
actionlint carries its own copy of the valid permission scopes, so a scope
GitHub has added since the pinned release reads as an error on a workflow that
is perfectly correct — `code-quality`, which `actions/upload-code-coverage`
requires. The action passes an `-ignore` for exactly that message, and retires
it when the pin moves.

## `upstream-changelog`

Rewrites a Renovate pull request body so that the release notes of the
dependency it updates reach the changelog release-please writes at merge time —
turning a release that says `update dependency nzbgetcom/nzbget to v26.3` into
one that lists what nzbget actually changed. Full inputs and the mechanism are
in [its README](upstream-changelog/README.md).

It is worth having wherever the dependency _is_ the product: a repository
packaging somebody else's application, where "what changed" means what changed
upstream. In a library it is noise, because a changelog full of Storybook's
release notes buries the library's own.

Two things a consumer has to do beyond calling it: give the `commit-type` a
section in `release-please-config.json`, and trigger on `edited` as well as
`opened` and `synchronize`, so that a Renovate rewrite of the body is followed
by a rewrite of ours.

## `_publish-npm.yaml`

Publishes a released version from its tag — to npmjs.com over trusted
publishing, then to GitHub Packages. One call does both, and a version a
registry already carries is left alone, so running it twice on the same tag
publishes once.

Call it from the caller's own `release-please.yaml`, on the tag rather than
after the run that cut the release:

```yaml
on:
  push:
    branches:
      - main
  release:
    types:
      - published
  schedule:
    - cron: '15 12 * * *'
  workflow_dispatch:

concurrency:
  cancel-in-progress: false
  group:
    ${{ github.ref_type == 'tag' && format('publish-{0}', github.ref_name) ||
    'release-please' }}

jobs:
  release-please:
    name: Propose releases
    if: github.ref_type != 'tag'
    uses: kanso-labs/actions/.github/workflows/_release-please.yaml@v4.8.0
    # with and secrets as under _release-please.yaml below

  publish:
    name: Publish to npm
    if: github.ref_type == 'tag'
    permissions:
      contents: read
      id-token: write
      packages: write
    uses: kanso-labs/actions/.github/workflows/_publish-npm.yaml@v4.8.0
    with:
      # Create the environment first, or this creates it unprotected; see Who
      # can publish below.
      environment: release
```

That shape is the fix for
[kanso-labs/actions#123](https://github.com/kanso-labs/actions/issues/123), and
each part of it is load-bearing:

- **It runs on the tag, not after the release.** release-please tags the release
  pull request's merge commit whichever run cuts the release, but that run's own
  checkout is whatever commit started it. When a push lands between the release
  pull request's merge and its run starting — a busy runner, Renovate merging
  something — the concurrency group drops the merge commit's pending run, and a
  later run cuts the release from a later checkout. Publishing from that run
  ships the wrong code under the tagged version; refusing, which is what the old
  shape did, leaves the version tagged and never published. That happened to
  daily-core 0.14.0 and 0.18.1. On `release: published` the run's checkout and
  its `GITHUB_SHA` are the tag's commit, however the release was cut, so npm's
  provenance attestation names the commit the tarball was built from.
- **The release fires the event because the application token cuts it.** A
  release created with `GITHUB_TOKEN` starts no workflow run, so a publishing
  caller has to pass `client-id` and `private-key` to `_release-please.yaml`,
  whose releases are then created as the application and do. A caller falling
  back to `GITHUB_TOKEN` gets no publish at all, and `_check-published.yaml`
  below is what says so.
- **It stays in `release-please.yaml`.** npm's trusted publisher names the
  workflow file allowed to publish, and a package registered against
  `release-please.yaml` refuses any other. A separate `publish.yaml` would be
  refused by npm until someone with access to the package re-registered it.
- **The tag run gets a concurrency group of its own.** In the shared
  `release-please` group, the tag's run would be one more pending run a push
  could replace — the same bug again, one step later. Keyed on the tag, two runs
  for the same version queue behind each other and the second finds it
  published.
- **Each job is gated on `github.ref_type`.** A release event and a dispatch on
  a tag publish, and propose nothing; a push, the schedule and a dispatch on
  `main` propose, and publish nothing.

Do not keep the old `needs: release-please` publish job beside it. Two ways to
publish the same version race each other, and the one gated on `release_created`
is exactly the one that misses.

**Recovering a version that did not publish** is one dispatch: Actions, Release
Please, Run workflow, and pick the tag under "Use workflow from" — or
`gh workflow run release-please.yaml --ref v1.2.3`. That run is on the tag like
the release event's, so it publishes whatever a registry is missing and nothing
else. A tag cut before its repository adopted this shape carries the older
workflow file, which cannot publish from a tag; publish it by hand, or release a
new version instead.

**A version older than `latest` does not take `latest`.** `npm publish` moves
the `latest` dist-tag by default, so recovering an old tag after newer releases
would point installs back at it. Each job reads the registry's `latest` first: a
version below it is published under `backport`, a prerelease under `next`, and
anything else under `latest`. Each job reads its own registry, so a recovery
that fills in one registry decides from that one alone.

`tag-name` is read from the run's ref when the run is on a tag. Both jobs refuse
a tag whose commit is not the checkout's, whose version is not `package.json`'s,
or whose commit is not on the default branch. A run with no tag at all, which is
a caller still on the older shape that passes no `tag-name`, is checked against
`v` plus `package.json`'s version, with a warning saying to move to this shape;
only a dry run goes unchecked.

The default-branch check catches a release made by hand on another branch, which
fires the same event as release-please's. It does not stop someone with write
access who means to publish: npm's trusted publisher trusts the workflow file,
and a branch can change it. Two settings outside this workflow are the guard for
that, and the next section is about them.

### Who can publish

[kanso-labs/actions#126](https://github.com/kanso-labs/actions/issues/126) put
two guards in front of a release, one on the tag and one on the publish. Neither
needs a person to approve anything.

**Only the Kanso Labs application can make a release tag.** The tag ruleset
`kanso-labs-release-tags` covers `refs/tags/v*` and `refs/tags/*-v*` in every
repository that tags a release, and refuses creating, moving or deleting such a
tag to anyone but the application release-please authenticates as. A person's
push of `v1.2.3` is rejected, and a release drafted in the UI on a new tag
cannot create it. That also means a `kanso-labs` caller of
`_release-please.yaml` cannot release on the `GITHUB_TOKEN` fallback: the token
is GitHub Actions, not the application, and the ruleset refuses its tag. Do not
add GitHub Actions as a bypass actor to fix that — anyone who can push a
workflow could then tag. Install the application instead.

**Only a run on a release tag can publish.** Each publishing repository has an
environment named `release` whose deployment tags are limited to its release
tags, `v*`, or `<component>-v*` for a repository that tags per component.
Passing `environment: release` runs both jobs in it, so a run on a branch, or a
dispatch on anything but such a tag, is refused before it checks anything out.
It has no required reviewer, deliberately: that would put a person back in the
path of every release, and a private repository on GitHub Team cannot have one
anyway.

A job in the environment gets an OIDC token naming it, and a trusted publisher
bound to `release` on npmjs.com refuses a token without it, so a branch that
rewrites the workflow to publish from somewhere else is refused by the registry,
not just by this workflow. Binding it is done on the package's page, under
Settings, Trusted publishing, by an owner of the package.

GitHub Packages has no such check. Its job runs in the environment only because
the caller's workflow names it, and `GITHUB_TOKEN` with `packages: write` is all
it needs, so a branch that rewrites the workflow to drop `environment:` can
still publish there. Against that, only npmjs.com is guarded.

The two guards only hold together. The environment checks a tag's name and
nothing else, so on its own anyone who could push `v9.9.9` at a commit of their
choosing could publish it; the ruleset is what makes a release tag one only the
application made.

`environment` defaults to empty, which runs both jobs in no environment, so a
caller without one keeps working. Turn it on in this order, because a publisher
bound to an environment refuses every run outside it:

1. Create the `release` environment in the repository, with its deployment tags.
   Do this first: a job naming an environment that does not exist creates it,
   with no deployment policy at all, and nothing fails to say so.
2. Pass `environment: release` on the tag run, and let a release go through.
   Check that the run shows the `release` environment and that its deployment
   tags are still limited.
3. Bind the trusted publisher to `release`.

Pass it on the tag run only. A dry run on a pull request, or a dispatch on a
branch with an explicit `tag-name`, is on a branch, and the environment's tag
policy refuses it.

Neither checkout keeps its token. `persist-credentials: false` leaves
`GITHUB_TOKEN` out of `.git/config`, where `npm ci`'s install scripts and the
build could read it, and only the tag check, which asks `origin` for the tag and
fetches the default branch, carries it, for as long as that step's shell lasts.
A build that runs `git` against `origin` itself would now go without it.

Pass `npm: false` for a package GitHub Packages alone carries, whose
`publishConfig.registry` points there. The npm job is skipped and the GitHub
Packages job runs on its own, on whatever `runs-on` names; the npm job always
runs on `ubuntu-latest`, because npm's trusted publishing and provenance refuse
a self-hosted runner. Grant the same three scopes anyway: the skipped job still
declares `id-token: write`, and granting it costs nothing while finding out
whether GitHub checks a skipped job's scopes would cost a failed publish.

### Two registries, two jobs, one order

`Publish to npm` runs first and `Publish to GitHub Packages` `needs:` it.

npmjs.com is the source of truth for what a version of a package is; GitHub
Packages carries a copy. The edge between the jobs is what keeps the copy from
getting ahead of the original: if the public publish fails, both registries stay
a version behind, and the next release — or a re-run of the failed job on its
own — catches them up together. Drop the edge and a failed `npm publish` leaves
GitHub Packages serving a version npmjs.com has never heard of, which is the one
state a version number cannot be reasoned about from.

The second job repeats the checkout, install and build rather than sharing the
first job's. The two differ in the single thing a job cannot parameterise — its
permissions — and the next section is why that difference has to be kept.

### The two halves authenticate differently

npmjs.com goes over trusted publishing, so no secret is passed for it at all.
`id-token: write` is what npm exchanges for a short-lived credential, and what
mints the provenance attestation alongside it.

GitHub Packages has no trusted publishing. It takes `GITHUB_TOKEN` with
`packages: write`, set as `NODE_AUTH_TOKEN` on the publish step alone rather
than on the job. Nothing attested comes out of that half: provenance is minted
during the OIDC exchange, so the tarball is attested at npmjs.com and only
mirrored here.

Each job declares its own scope and neither holds the other's, which is
load-bearing rather than tidy. npm decides whether to attempt an OIDC exchange
by looking for the variables `id-token: write` injects, and GitHub Packages has
no trusted publisher to exchange against — so a file-level block granting both
scopes would invite npm to try something that registry cannot answer, in the
publish half of a release that has already been tagged.

The caller grants all three together. It is checked against each job separately,
so a scope left out still fails the run at once with that scope named, rather
than being refused by a registry for a reason that reads as a registry problem.

**The first publish of a package to npmjs.com cannot use this.** npm configures
a trusted publisher on the package page, and the package has to exist before
there is a page to configure, so a new package is pushed by hand once and this
takes over afterwards. Both packages in this organization were bootstrapped that
way. GitHub Packages needs no equivalent: `GITHUB_TOKEN` creates the package on
first publish, and it arrives public.

### A new package on GitHub Packages arrives public, with nothing to flip

Worth stating because the opposite is widely reported, and this section said it
too until the first two releases proved otherwise.

Both packages were created by their first release through this workflow and both
came out `visibility=public` immediately, with no manual step:

```
$ gh api "/orgs/kanso-labs/packages?package_type=npm"
  <package>  visibility=public
  <package>  visibility=public
```

What makes that so is not isolated here, so do not over-generalize it. These are
public repositories, the packages are scoped to the organization that owns them,
and `publishConfig.access` is `public` in both manifests — which is what npm's
`--access` reads. A private repository, or a manifest without that key, is a
case this organization has no evidence about.

The check is still worth a glance after the first release that creates a package
somewhere new, because visibility is a package-level setting and nothing in the
run reports it. It is under the organization's **Packages** tab. Making a
package public is one-way if it ever does come out private — a public package
cannot be made private again.

### The GitHub Packages job installs from npmjs.com, deliberately

`Set up Node` in `Publish to GitHub Packages` names `registry-url` as the
_public_ registry, which reads like a copy-paste slip. It is not one.

Handed a GitHub Packages URL, `actions/setup-node` writes a **scoped** registry
line — `@kanso-labs:registry=https://npm.pkg.github.com/` — because that
registry serves exactly one scope. That line governs installs as much as
publishes. A consumer that devDepends on another `@kanso-labs` package, pinned
to a version that predates this job, would therefore run an `npm ci` that goes
looking for that version on a registry that will never carry it, 404, and
half-land the release: tagged, on npm, missing from the mirror.

So that job installs and builds against the public registry, then calls
`actions/setup-node` a second time to repoint npm once nothing is left to
resolve. The second call appends rather than replaces — the action drops only
lines beginning with the registry key it is about to write, and a scoped key
does not match the unscoped `registry=` line already in the file.

Writing that `.npmrc` line by hand instead would mean finding the file through
`NPM_CONFIG_USERCONFIG`, which is an internal of the action. Calling the action
twice asks the thing that owns the file to rewrite it.

### Adopting the GitHub Packages half takes two merges, not one

A caller granting fewer scopes than a called job requests fails the run
outright. So `packages: write` has to be on the caller **before** its pin moves
to a version of this repository that has the second job, not in the same change:

1. Merge `packages: write` into the consumer's publish job. Harmless while the
   pin is still on `v2.x` — a caller may grant more than a called workflow asks
   for, and the unused scope goes nowhere.
2. Let Renovate bump the pin. That merge is what turns the second job on.

Doing it the other way round breaks the publish half of whatever release lands
first.

### `ignore-scripts` defaults to true here

The composite action defaults it to `false` and this defaults it to `true`,
which is worth explaining rather than lining up.

`npm` runs `prepare` on publish as well as on install. A repository whose
`prepare` downloads Playwright's browsers therefore pays for that download twice
in each job — once installing, once as a step of the publish itself, where
failing to fetch a browser aborts a release that has already been tagged.
Nothing either package ships is produced by a lifecycle script; the build step
is the whole of it.

Set it to `false` only for a package with a native dependency to compile.

### Inputs

| Input                 | Default                      | Description                                          |
| --------------------- | ---------------------------- | ---------------------------------------------------- |
| `build-script`        | `build`                      | npm script producing what is published               |
| `dry-run`             | `false`                      | Publish with `--dry-run`, uploading nothing          |
| `environment`         | empty                        | Environment both jobs run in; empty runs in none     |
| `github-registry-url` | `https://npm.pkg.github.com` | GitHub Packages registry the second job publishes to |
| `ignore-scripts`      | `true`                       | Pass `--ignore-scripts` to `npm ci` and publish      |
| `node-version-file`   | `.tool-versions`             | File the Node version is read from                   |
| `npm`                 | `true`                       | Publish to the public registry; false skips that job |
| `registry-url`        | `https://registry.npmjs.org` | Public registry to publish to, and to install from   |
| `runs-on`             | `"ubuntu-latest"`            | What the GitHub Packages job runs on, as JSON        |
| `tag-name`            | the run's tag                | Tag to publish; read from the ref on a tag run       |

Pass `build-script: ''` for a package with nothing to build; the step is then
skipped rather than running `npm run` with an empty argument.

There is no input for the GitHub Packages **scope**. That registry accepts only
the owning organization's, so it is always `github.repository_owner` — which,
inside a called workflow, is the caller's owner and not this repository's.

### It inlines the Node setup rather than calling `setup-node`

Deliberately, and it is the one duplication here that should stay.

A `./` reference inside a reusable workflow resolves against the checkout in the
workspace, and that checkout belongs to the caller — so it would look for the
composite in the consuming repository and not find it. GitHub documents `./` for
referencing a workflow in the same repository and says nothing either way about
an action referenced from inside a called workflow, which is not a thing to rest
on when every consumer publishes through here.

Naming the composite by tag would work and introduces a worse problem: it pins
this repository to a version of itself that does not exist until the release
carrying the change is cut.

What inlining gives up is the cache handling, and both jobs turn that off
regardless — each installs once and throws the runner away, so restoring the
cache costs more than the single install it would save.

### Verifying a change to it

`dry-run` runs everything including `npm publish --dry-run`, in both jobs, which
resolves the manifest and prints the file list without uploading. The check for
a version already on the registry runs and logs its answer, but a dry run skips
nothing on it, since exercising those steps is the point. It cannot be exercised
in this repository: `package.json` here is `private: true`, and npm refuses to
publish — even a dry run — for a private package.

Canary it in a consumer instead, following the recipe in
[`AGENTS.md`](AGENTS.md). Pick carefully: a consumer with no `@kanso-labs`
dependency of its own will not exercise the scoped-registry trap above, and only
one that installs another `kanso-labs` package can.

## `_release-please.yaml`

Wraps `googleapis/release-please-action` with the things that were only ever
configured in one repository:

**An application token, when the caller supplies one.** Pull requests opened
with the default `GITHUB_TOKEN` do not start workflow runs. Their checks sit at
`action_required` until somebody approves them by hand, so a release stalls
there — and if the repository requires status checks to merge, auto-merge can
never fire, because the checks it is waiting for never report. Requests made
with a GitHub App token trigger checks like any other.

Both `client-id` and `private-key` are optional. Without them the run falls back
to `GITHUB_TOKEN`, warns in the job log, and still opens a correct release pull
request — it just has to be merged by a person. Outside `kanso-labs`, that
fallback is what lets a repository adopt this workflow before its secrets are in
place.

Inside `kanso-labs` the fallback opens the pull request but cannot cut the
release: the release-tag ruleset lets only the application create a `v*` or
`*-v*` tag, so creating the tag is refused, on that run and every later one,
until the application is installed and the caller passes `client-id` and
`private-key`. See [Who can publish](#who-can-publish).

**There is no `app-id` input.** Both workflows took one as a deprecated alias
through v1.x and dropped it in v2.0.0, which is what makes v2 a major. A caller
bumping to v2 has to rename the secret it passes; the value need not change,
since a GitHub App id and a client id are interchangeable where it lands — each
is accepted as the JWT issuer. Passing an app id under the `client-id` name
still works, so the rename can be done before the secret is.

**In fallback mode, nothing is merged no matter what `auto-merge` is set to.**
Merging the release pull request is only half of a release: that merge pushes
the default branch, and the run it starts is what cuts the tag and the GitHub
release. A push made with `GITHUB_TOKEN` starts no run, so merging as it leaves
the release half-applied: the version is bumped and the changelog written, but
nothing is tagged. The next push to the default branch, whenever that happens
and whatever it is for, cuts the tag late — so on a quiet repository the
released version spends an unbounded stretch being one that nobody can pin. A
person's merge starts the run immediately, so the fallback leaves the merge to
them. Inside `kanso-labs` even that run cannot tag, as above.

A repository whose ruleset requires status checks cannot really use the fallback
at all: the release pull request never starts the checks it is required to pass,
so nobody without bypass can merge it. That is the real reason such a consumer
needs the application installed, rather than a stylistic one.

**Merging the release pull requests.** On by default; pass `auto-merge: false`
to turn it off. The input keeps its name, but the step merges directly rather
than arming GitHub's auto-merge. It waits for the pull request's checks to
finish, then lists the commits on the base branch since release-please computed
the pull request. If any of them is one the changelog would list, the merge is
left for the next run, by when that commit's own run has rewritten the pull
request. Otherwise it merges, pinned to the head it read straight after
release-please ran, and GitHub decides whether the required checks passed.

"Would list" is release-please's own rule: a type the changelog shows, or a
breaking change of a type it hides, read from the `changelog-sections` in your
`release-please-config.json`, or release-please's defaults if it names none.

An armed auto-merge could not refuse that way. It fires when the checks pass,
whatever has landed since, so a user-facing commit could ship inside the tag
with no changelog entry, and release-please would then count it as released.
That happened in `kanso-labs/home-assistant-applications` on 2026-09-18.
Requiring the pull request to be up to date with the branch would not help
either: release-please leaves it behind whenever only hidden types land, and
nothing would ever update it.

The step finds those pull requests by their `autorelease: pending` label rather
than by reading the action's `prs` output, and that difference is what lets a
caller batch its releases. `prs` carries only what the run created or updated:
when the release release-please computes has not changed, it logs
`remained the same`, drops that pull request, and then sets no `prs` output at
all rather than an empty array. A run that merely re-confirms a release pull
request already open therefore finds nothing there to merge, while the label is
on it either way.

**Setting released issues back to Done.** A release pull request's changelog
repeats each commit's `Closes #N` footer as "closes #N", and GitHub reads that
as the pull request closing those issues, though their own pull requests closed
them already. The link fires the project workflow "Pull request linked to
issue", which the organization's project standard points at In review, and
nothing moves a closed issue on from there. So every issue a release shipped
used to sit closed at In review on its project.

Every run with an application token now reads the five release pull requests
merged most recently under each of `autorelease: pending` and
`autorelease: tagged`, and sets each closed issue they name to Done on every
project it is on, wherever its Status is something else and that project's
Status has a Done option. Open issues and archived items are left alone. It runs
on every run, not only after this one merges, so a release pull request a person
merged is covered by the run that merge starts.

It mints a token of its own for this, with **Organization projects: Read and
write** and read access to the repository's issues and pull requests. An app
without that permission makes the run warn and skip this, never fail, since the
release is done either way. Dry runs skip it, as does the `GITHUB_TOKEN`
fallback, which cannot write to an organization project under any permissions.
It runs through `actions/github-script`, so unlike the merge it needs neither
`gh` nor `jq` on a self-hosted runner.

### Permissions

The workflow deliberately declares no `permissions` block, because what the
caller needs depends on which token it uses:

| Caller supplies               | Needs at workflow level                                    |
| ----------------------------- | ---------------------------------------------------------- |
| `client-id` and `private-key` | `contents: read` — the app token does the writing          |
| Neither                       | `contents: write`, `issues: write`, `pull-requests: write` |

A called workflow cannot request more than its caller granted, so declaring
write here would force the first kind to widen its `GITHUB_TOKEN` for no reason.

### The caller owns the concurrency group

Overlapping release-please runs race each other. Every release merge pushes the
default branch, every push starts a run, and two runs landing together try to
cut the same tags and strip the same labels — one then dies on the other's
half-finished work. `cancel-in-progress` stays off, because the last push must
still get a run or the release it carries is never proposed.

The guard is required, and it goes in the caller. GitHub documents `concurrency`
at the caller and says nothing either way about a group declared inside a called
workflow, and a guard that only matters during a rare race is the worst thing to
rest on undocumented behaviour: if it quietly did nothing, every consumer would
lose it at once and nobody would learn that until the race happened. In the
caller it is supported, it is visible in review, and forgetting it costs one
repository instead of all of them.

### Releasing once a day instead of once a merge

By default every merge to the default branch ends up releasing: the push run
opens or updates the release pull request and merges it once its checks pass,
and the next merge opens another one. To batch a day of merges into one release,
keep the push trigger — it is what keeps the release pull request's changelog
and version current, and what makes pending work visible all day — and merge
only from a scheduled run:

```yaml
on:
  push:
    branches:
      - main
  schedule:
    - cron: '15 12 * * *'
  workflow_dispatch:

jobs:
  release-please:
    name: Propose releases
    uses: kanso-labs/actions/.github/workflows/_release-please.yaml@v4.0.0
    with:
      auto-merge: ${{ github.event_name == 'schedule' }}
    secrets:
      client-id: ${{ secrets.RELEASE_PLEASE_CLIENT_ID }}
      private-key: ${{ secrets.RELEASE_PLEASE_PRIVATE_KEY }}
```

Evaluate `github.event_name` in the caller rather than asking this workflow to
infer it. The caller is where the event is unambiguous, and it leaves
`auto-merge` a mechanical input that does what its name says instead of a
release policy the shared workflow imposes on every consumer at once.

`workflow_dispatch` proposes without merging under that expression, which is
usually what you want: it is the lever for re-proposing a stuck release pull
request, not a release-now button. To release before the next scheduled run,
enable auto-merge on the pull request by hand.

Two things about scheduled workflows are worth knowing before relying on one.

**A scheduled run starts hours after its cron, not minutes.** Across the 171
scheduled release runs in this organization from 2026-08-28 to 2026-10-07, all
on `0 9 * * *`, the earliest started 3h11m after the cron, the median 5h03m and
the latest 11h41m. So the day's release merges hours after its cron, while
people are merging, rather than before anyone is at work. GitHub suggests moving
a cron off the top of the hour to spread its load, and nothing measured here
says that shortens a delay of hours. Re-measure before relying on these numbers:

```bash
gh run list --workflow release-please.yaml --event schedule --limit 100 --json createdAt
```

**GitHub disables a schedule after 60 days without repository activity.** A
silent stop to releasing is the shape that failure takes.

This needs v3.2.0 or later. Before it, auto-merge read the `prs` output above,
and a scheduled run that re-confirmed an unchanged release pull request merged
nothing.

### `runs-on`

What the job runs on, as JSON for `fromJSON()`: `"ubuntu-latest"` unless the
caller says otherwise. A private repository spends the organization's included
minutes on GitHub's runners, and once those are gone a job naming one fails
before it starts, so no release is ever proposed. Such a caller picks a runner
first and hands its answer on, as it does for its own jobs:

```yaml
jobs:
  runner:
    name: Pick a runner
    uses: ./.github/workflows/_pick-runner.yaml
    secrets:
      token: ${{ secrets.RUNNER_STATUS_TOKEN }}

  release-please:
    name: Propose releases
    needs: runner
    if: ${{ !cancelled() }}
    uses: kanso-labs/actions/.github/workflows/_release-please.yaml@v4.3.0
    with:
      runs-on: ${{ needs.runner.outputs.runs-on || '["self-hosted","Linux"]' }}
```

The merge step needs `gh` and `jq`, which GitHub's runners carry and a
self-hosted one may not. Without either it warns and leaves the release pull
request open for a person to merge, which still releases.

### `dry-run`

Runs release-please without opening a pull request or cutting a release. It
exists so this workflow can be tested on a pull request, and
`Dry run release-please` in `test.yaml` is its only caller. A repository
releasing for real has no reason to set it.

### Outputs

`release_created`, `releases_created`, `paths_released`, `prs`, `tag_name` and
`version`, passed straight through from the action. `prs` is empty on any run
that wrote no release pull request, a run that found one already correct
included — read the auto-merge note above before building on it.

Do not publish from them. A run's `release_created` is true only in the run that
cut the release, and that run's checkout need not be the tagged commit, which is
[kanso-labs/actions#123](https://github.com/kanso-labs/actions/issues/123).
Publish on the tag instead, as `_publish-npm.yaml` above describes.

## `_check-published.yaml`

The alarm for the failure `_publish-npm.yaml` is built against. A version that
is tagged and never published says nothing on its own: the tag and the GitHub
release exist, and only the registry is behind. This compares the latest
releases with the registries once a day, and fails — with an issue in the
calling repository — when one is missing.

```yaml
name: Check published

on:
  schedule:
    - cron: '45 13 * * *'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  check:
    name: Check every release is published
    permissions:
      contents: read
      issues: write
      packages: read
    uses: kanso-labs/actions/.github/workflows/_check-published.yaml@v4.6.0
```

For each of the latest `releases` releases older than `grace-hours`, it reads
`package.json` at the tag and asks each registry for that name and version. One
issue, titled "Tagged releases are missing from the registry", holds the list:
opened the first time something is missing, rewritten while anything still is,
and closed once nothing is. Its body carries the `gh workflow run` command that
publishes each missing tag, which is the recovery `_publish-npm.yaml` describes.
The title, on an issue `github-actions` opened, is how the next run finds it, so
leave the title as it is; an issue someone else opens with the same title is
ignored. A tag that carries no version or a private `package.json` is skipped,
and a tag whose `package.json` cannot be read is listed in the issue rather than
stopping the check.

The grace period exists because a release cut on a busy self-hosted runner can
wait hours for its publish. A missing version younger than that is logged and
not reported.

It needs no `gh` or `jq`, so it can run on the self-hosted runner too. The issue
is written with `GITHUB_TOKEN`, so it starts no workflow of its own.

| Input                 | Default                      | Description                                      |
| --------------------- | ---------------------------- | ------------------------------------------------ |
| `github-packages`     | `true`                       | Every release has to be on GitHub Packages       |
| `github-registry-url` | `https://npm.pkg.github.com` | GitHub Packages registry to look in              |
| `grace-hours`         | `12`                         | How old a release has to be before it is checked |
| `npm`                 | `true`                       | Every release has to be on the public registry   |
| `registry-url`        | `https://registry.npmjs.org` | Public registry to look in                       |
| `releases`            | `5`                          | How many of the latest releases to check         |
| `runs-on`             | `"ubuntu-latest"`            | What the job runs on, as JSON for `fromJSON()`   |
| `workflow`            | `release-please.yaml`        | The caller's workflow the recovery command runs  |

It reads the root `package.json` only. A repository releasing several packages
from one tag stream would need it to read each package's path from
`release-please-config.json`.

## `_renovate-command.yaml`

Renovate has no comment commands. Asking it to redo a pull request means ticking
a checkbox in the body and then waiting for its next scheduled run, which in
this organization is up to three hours away. This workflow closes both halves of
that gap, so `@renovate rebase` behaves the way `@dependabot rebase` does.

```yaml
on:
  issue_comment:
    types:
      - created

concurrency:
  cancel-in-progress: false
  group: renovate-command-${{ github.event.issue.number }}

permissions: {}

jobs:
  renovate-command:
    name: Run the command
    uses: kanso-labs/actions/.github/workflows/_renovate-command.yaml@v4.0.0
    secrets:
      client-id: ${{ secrets.RENOVATE_CLIENT_ID }}
      private-key: ${{ secrets.RENOVATE_PRIVATE_KEY }}
```

| Comment                                                     | Effect                                                                                  |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `@renovate rebase`, `@renovate retry`, `@renovate recreate` | Ticks the pull request's rebase checkbox, then dispatches the runner on this repository |
| `@renovate run`                                             | Dispatches the runner on this repository without touching the pull request              |

The three pull request commands are one command under three names, because which
name is right depends on what Renovate decides to do with the branch, and nobody
asking for it knows that yet. Renovate's own checkbox says "rebase/retry", and
it recreates the branch when the rebase is not enough.

The bot reacts as it goes: 👀 accepted, 🚀 dispatched, 😕 refused. A comment
that holds no command, or one from somebody without write access, is ignored
without failing the run, so a stranger's typo does not put a red X on the pull
request. A command from somebody with access that cannot be carried out — an
unknown name, a pull request Renovate did not open, a dispatch GitHub refuses —
does fail it, alongside the 😕.

### It ticks the box rather than replacing it

There is no API for "rebase this Renovate branch", and the workflow does not try
to rebase anything itself. It edits the pull request body, turning
`- [ ] <!-- rebase-check -->` into `- [x] <!-- rebase-check -->` — byte for byte
what GitHub records when a person clicks that checkbox — and then dispatches the
runner so Renovate reads it now instead of in three hours.

The dispatch carries the calling repository as the runner workflow's
`repository` input, so Renovate runs on that repository alone rather than on
every one it manages. The runner workflow therefore has to declare that input:
GitHub refuses a dispatch carrying one it does not, and the command fails with
😕 and the runner never started. `kanso-labs/renovate`'s `renovate.yaml`
declares it, accepts only a repository listed in its `config.js`, and fails the
run on any other name — so a calling repository has to be listed there, or the
command earns its 🚀 and the run it started stops at once.

That run shares the runner's one concurrency group with the scheduled run, so
the two never race on the same branches. GitHub keeps a single waiting run per
group, though, so a command queued behind a running one replaces a scheduled run
already waiting, and the full run comes at the next schedule. Two commands from
different repositories queued together do the same to each other: the first has
its 🚀 but its run never starts, and its ticked box waits for the schedule. The
runner's [README](https://github.com/kanso-labs/renovate#running-it-manually)
has the detail.

Everything that decides what "rebase" means stays inside Renovate. That is the
point: the workflow adds a way to ask, not a second implementation of the
answer.

It follows that the commands only work on pull requests Renovate opened. On
anything else the marker is absent and the run fails loudly, which is the honest
outcome — the alternative is a 👍 on a request nothing will ever act on.

### Both secrets are required

Unlike `_release-please.yaml`, there is no `GITHUB_TOKEN` fallback, because
`GITHUB_TOKEN` cannot dispatch a workflow in another repository under any
permissions. The app must be installed on the calling repository and on the
runner, and needs `actions: write` there — the permission nothing else in this
organization uses.

The caller grants no permissions at all. Every write goes through the app token,
so this workflow can and does declare `permissions: {}`, which is the opposite
of `_release-please.yaml` above and for a reason worth keeping straight: a
called workflow may always request _less_ than its caller granted. It is
requesting more that fails the run.

### Adopting it takes two merges, not one

`issue_comment` is a repository-level event. GitHub runs the copy of the
workflow that is on the default branch and ignores every other copy, so a caller
sitting on a branch does nothing no matter how many comments it gets — and
neither does a change to one.

A repository adopting this therefore merges the caller first and finds out
whether it works second. Point the `uses:` ref at a branch of this repository
for that first merge if the workflow itself is what is being tried out, then
move it to a tag.

### Who may run a command

The comment author must have `write` or `admin` on the repository the comment is
in. The check asks GitHub for the permission level rather than reading
`author_association`, which is free but reports `NONE` for a member whose
organization membership is private — silently ignoring the person most likely to
be using this.

The mention must also open a line. GitHub prefixes a quoted reply with `> `, so
quoting a command repeats it without running it.

### `runs-on`

What the job runs on, as JSON for `fromJSON()`: `"ubuntu-latest"` unless the
caller says otherwise. A private repository spends the organization's included
minutes on GitHub's runners, so it hands on the runner the organization variable
`CI_RUNNER` names, as its own jobs do:

```yaml
with:
  runs-on: ${{ vars.CI_RUNNER || '["self-hosted","Linux","X64"]' }}
```

A public caller must not pass `runs-on`: `CI_RUNNER` is not visible to it, so
the fallback would put it on the self-hosted runner. Left out, the job stays on
`ubuntu-latest`, whose minutes are free for a public repository. Every call goes
through `actions/github-script` rather than `gh` and `jq`, so it needs nothing a
self-hosted runner lacks.

## `_dependabot-auto-merge.yaml`

Renovate's minor and patch updates merge themselves: the shared preset turns
GitHub's auto-merge on, and the pull request squash-merges once the required
checks pass. Dependabot has no such setting. Nothing in this organization
configures version updates for it, so what it opens are security fixes — often
for a dependency Renovate cannot reach, one that only appears in a lock file —
and those were the pull requests left waiting for a person. This workflow turns
auto-merge on for them, under the same rule.

```yaml
name: Dependabot auto-merge

on:
  pull_request:

permissions: {}

jobs:
  dependabot-auto-merge:
    name: Enable auto-merge
    if: github.actor == 'dependabot[bot]'
    permissions:
      contents: write
      pull-requests: write
    uses: kanso-labs/actions/.github/workflows/_dependabot-auto-merge.yaml@v4.1.0
```

The `if:` on the caller only spares every other pull request a skipped job. The
workflow checks the same thing itself, and it is the check that counts.

### Minor and patch only

`dependabot/fetch-metadata` reads the update off the pull request's own commits,
and only a `version-update:semver-minor` or `version-update:semver-patch` turns
auto-merge on — the rule the shared Renovate preset applies to Renovate's. For a
group, the update type is the largest change in it, so one major anywhere holds
the whole group. A run that schedules nothing says so in a notice, so a green
check is never read as a merge on its way.

There is no waiting period. These are security fixes, and holding one back for
days defeats the point of it.

Auto-merge waits for the required checks, so it can only ever merge what would
have passed anyway. A consumer whose `Lint` checks the pull request title with
commitlint has to give Dependabot a title that passes, through the
`commit-message` settings in its own `.github/dependabot.yml` — otherwise the
pull request waits for ever on a check that only a person can fix.

### It merges with `GITHUB_TOKEN`, and the merge starts no workflow

A Dependabot-triggered run gets a read-only `GITHUB_TOKEN` and the caller's
`permissions` raise it, but it can read Dependabot secrets only — not the
organization's Actions secrets, where the application keys live. Rather than
copying a private key with write access into a second store, the workflow uses
`GITHUB_TOKEN`, and that has one consequence worth knowing: a push made with it
starts no workflow run. So the merge commit runs no CI on the default branch,
and does not refresh the release pull request, until something else pushes. A
caller releasing on the daily schedule `_release-please.yaml` documents loses
nothing by it — that run reads the default branch whatever pushed it, and the
release pull request runs its own checks before anything ships.

It also rules out a merge queue, which `GITHUB_TOKEN` cannot add a pull request
to. The consumer needs `Settings → General → Allow auto-merge` turned on, and
squash merging allowed.

### Adopting it takes two merges, not one

A Dependabot pull request runs the workflows its merge ref holds, and since
Dependabot never edits a workflow here, those are the default branch's copies. A
caller sitting on a branch does nothing for Dependabot, so a repository adopting
this merges the caller first and finds out whether it works second. Point the
`uses:` ref at a branch of this repository for that first merge if the workflow
itself is what is being tried out, then move it to a tag.

A pull request Dependabot opened before the caller merged runs it on its next
event: commenting `@dependabot rebase` is the one that is both Dependabot's own
and in your hands.

### `runs-on`

What the job runs on, as JSON for `fromJSON()`: `"ubuntu-latest"` unless the
caller says otherwise. A private repository spends the organization's included
minutes on GitHub's runners, so it hands on the runner the organization variable
`CI_RUNNER` names, as its own jobs do:

```yaml
with:
  runs-on: ${{ vars.CI_RUNNER || '["self-hosted","Linux","X64"]' }}
```

A public caller must not pass `runs-on`: `CI_RUNNER` is not visible to it, so
the fallback would put it on the self-hosted runner. Left out, the job stays on
`ubuntu-latest`, whose minutes are free for a public repository. The merge goes
through `actions/github-script` rather than `gh`, so it needs nothing a
self-hosted runner lacks.

## `_add-to-project.yaml`

The organization's
[project standard](https://github.com/kanso-labs/.github/blob/main/PROJECTS.md)
puts every issue in a project's repositories on that project. GitHub's built-in
auto-add workflow covers one repository per project on GitHub Free, so a project
spanning several, a web app with its native app and the package they share, left
the others to be added by hand, and they were not. Each repository that calls
this workflow adds its own issues.

```yaml
name: Add to project

on:
  issues:
    types:
      - opened
      - reopened

permissions: {}

jobs:
  add-to-project:
    name: Add the issue to its project
    uses: kanso-labs/actions/.github/workflows/_add-to-project.yaml@v4.4.0
    with:
      project-url: https://github.com/orgs/kanso-labs/projects/6
    secrets:
      client-id: ${{ secrets.RENOVATE_CLIENT_ID }}
      private-key: ${{ secrets.RENOVATE_PRIVATE_KEY }}
```

Adding an issue that is already on the project changes nothing, so a reopened
issue, or one somebody added by hand first, is safe.

### The app needs Organization projects

`GITHUB_TOKEN` cannot write to an organization project under any permissions, so
both secrets are required and there is no fallback. The app behind them needs
**Organization projects: Read and write** among its organization permissions,
and the organization has to accept that change before the first run.

The token is minted with that permission and nothing beyond reading the calling
repository's issues. An app that lacks it fails at that step with a message
naming the permission, rather than reaching the next one and adding nothing.

### Issues a bot opens stay off

The standard keeps bot-filed issues such as Renovate's Dependency Dashboard off
every project, so `skip-bots` defaults to true and an issue whose author is a
bot account is skipped before a runner starts. A repository whose bot files real
work items passes `skip-bots: false`.

### Adopting it takes two merges, not one

`issues` is a repository-level event, so GitHub runs the copy of the caller on
the default branch and ignores every other copy. A repository adopting this
merges the caller first and finds out whether it works when the next issue is
opened. Point the `uses:` ref at a branch of this repository for that first
merge if the workflow itself is what is being tried out, then move it to a tag.

### `runs-on`

What the job runs on, as JSON for `fromJSON()`: `"ubuntu-latest"` unless the
caller says otherwise. A private repository spends the organization's included
minutes on GitHub's runners, so it hands on the runner the organization variable
`CI_RUNNER` names, as its own jobs do:

```yaml
with:
  runs-on: ${{ vars.CI_RUNNER || '["self-hosted","Linux","X64"]' }}
```

A public caller must not pass `runs-on`: `CI_RUNNER` is not visible to it, so
the fallback would put it on the self-hosted runner. Left out, the job stays on
`ubuntu-latest`, whose minutes are free for a public repository. Both of its
steps are JavaScript actions, so it needs nothing a self-hosted runner lacks.

## `_sync-labels.yaml`

The organization keeps one list of labels, `labels.yaml` in
[`kanso-labs/.github`](https://github.com/kanso-labs/.github): the few every
repository carries, and the ones it no longer does. This workflow brings the
calling repository in line with it.

```yaml
name: Sync labels

on:
  schedule:
    - cron: '23 5 * * 1'
  workflow_dispatch:

permissions:
  issues: write

jobs:
  sync-labels:
    name: Sync the labels
    uses: kanso-labs/actions/.github/workflows/_sync-labels.yaml@v4.4.0
```

| Label                        | Effect                                                                |
| ---------------------------- | --------------------------------------------------------------------- |
| Listed under `labels`        | Created if missing, edited if its name case, colour or wording differ |
| Matching a `retired` pattern | Deleted with `delete-retired: true`, named in a notice otherwise      |
| In neither list              | Left alone                                                            |

A retired pattern matches a name exactly, or every name with its prefix when it
ends in `*`. A label the kept list names is never retired, whatever pattern
matches it.

Labels in neither list are left alone on purpose. Dependabot creates ecosystem
labels such as `javascript` for itself, and deleting them would only make it
create them again on its next pull request.

### `delete-retired` is off by default

The retired list includes `kind:*`, `area:*` and `platform:*`, which a project
that has not yet moved to the standard still reads. Deleting them strips them
from every issue that carries them, so a repository turns deletion on only once
its project has migrated. Until then each run names what it would delete.

### It reads `labels.yaml` from `main`

The file is read over the public raw URL, with no token and no checkout, so a
change to it reaches every caller on its next run, with nothing to pin. A colour
has to be quoted there: YAML reads an unquoted `008672` as the number 8672, so
the run stops before any write when a colour is not six hex digits in a string.

## `ci-runner-selector.yaml`

Not something to call: a scheduled workflow that runs here, for the whole
organization. Every 15 minutes it reads how much of the month's included Actions
compute the private repositories have used, and writes where their CI should run
to the organization variable `CI_RUNNER`, which their jobs read:

```yaml
runs-on: ${{ fromJSON(vars.CI_RUNNER || '["self-hosted","Linux","X64"]') }}
```

| Included minutes left                 | `CI_RUNNER`                     |
| ------------------------------------- | ------------------------------- |
| at least `THRESHOLD_MINUTES`          | `["ubuntu-latest"]`             |
| fewer, or the usage could not be read | `["self-hosted","Linux","X64"]` |

`INCLUDED_MINUTES` (3,000) and `THRESHOLD_MINUTES` (240) are plain values in the
workflow's `env`; change them in a pull request. It runs here because this
repository is public, so its own runs cost nothing.

- **The period is the calendar month in UTC.** GitHub resets the included amount
  at 00:00 UTC on the first of each month, whatever the payment date.
- **Minutes are counted in standard Linux minutes.** Team's included compute is
  a monetary amount, $18, so every runner draws on it at its own price: a
  Windows minute counts as about 1.67, an arm64 Linux minute as about 0.83.
- **Only GitHub-hosted runner minutes count, larger runners included.** Those
  are what draw on Team's included amount; self-hosted runner minutes never do,
  and a SKU whose name says self-hosted is skipped. A zero or missing price
  counts as nothing. A SKU the script does not recognise is still counted, at
  its price, and named in a warning on the run.
- **Only usage from a public repository is left out.** Usage from a repository
  deleted since still drew on the same amount, so it counts.
- **The 240-minute reserve also covers stale data.** GitHub's billing data lags
  the runs it records, by about 3 hours in practice, and a scheduled run can
  start late, so the remainder a run sees can already have been spent. The
  summary shows how old the newest Actions minutes record was. A response with
  no usage records at all, rather than an empty list, counts as a failed read.
- **Its log is public.** It prints totals only, never a repository name or a
  per-repository figure; keep it that way.
- **It needs the `kanso-labs-ci-runner-selector` application**, with
  organization Administration (read) for the billing usage and organization
  Variables (write), installed on `kanso-labs/actions` alone: the script lists
  only the public repositories, which needs no access to a private one. The
  `ci-runner-selector` environment, which deploys from `main` only, holds the
  variable `CI_RUNNER_SELECTOR_CLIENT_ID` and the secret
  `CI_RUNNER_SELECTOR_PRIVATE_KEY`.
- **Try a change with a dry run:** Actions → CI runner selector → Run workflow,
  with `dry-run` ticked, computes and reports without writing.

## Releasing this repository

release-please owns `version.txt` and `.release-please-manifest.json`. Nobody
edits either by hand.

The type of the pull request title decides what happens, and because pull
requests are squash-merged, that title is the only commit that reaches `main`:

| Title type    | Effect        |
| ------------- | ------------- |
| `feat`        | Minor release |
| `fix`         | Patch release |
| `deps`        | Patch release |
| `ci`          | Patch release |
| anything else | No release    |

`deps` is not a Conventional Commits type. It exists because Renovate's default
type is `chore(deps)`, and `chore` is hidden in release-please's defaults —
release-please decides there are no user-facing commits and opens no release
pull request at all. So a run of nothing but dependency upgrades released
nothing, and an upgrade shipped only when a feature happened to land beside it.

Consumers pin exact tags, so an upgrade that cuts no release is one nobody can
pin. The organization's shared Renovate preset therefore sets
`semanticCommitType: deps`, and `release-please-config.json` gives that type a
visible **Dependencies** section. The section list there replaces
release-please's defaults wholesale rather than extending them, so dropping
`feat` or `fix` from it would silently stop those releases too.

Everywhere else the preset types an update from Renovate's `github-actions`
manager `ci` instead, because there a bumped action touches only workflows that
ship nothing, and `ci` is hidden. Here the workflows and composite actions are
what consumers pin, so `.github/renovate.json` restates `deps` for that manager:
an action bump still cuts a release, listed under **Dependencies**.

`ci` is a Conventional Commits type, and it is visible here for the same reason
`deps` is. The workflows and composite actions in this repository are the thing
consumers pin, so a `ci:` commit is usually a change to the product rather than
to the scaffolding around it — and hidden, it shipped only when something else
happened to release beside it.

The type is coarser than the distinction it is standing in for. This
repository's own `lint.yaml`, `test.yaml` and `release-please.yaml` are consumed
by nobody, so a `ci:` change to one of them now cuts a release that says nothing
to any consumer. release-please keys on the commit type and not the path, so
that is the cost of the type being visible at all. Reach for `chore:` when a
change genuinely touches only this repository's own scaffolding.

A plain `chore:` still publishes nothing, which is the point: housekeeping
should not cut a release.

A release that changes how a consumer must call something is a breaking change,
and it needs `!` so the major moves. Consumers pin exact versions, so nothing
breaks the moment it is released — but a Renovate bump landing on a repository
that never read the changelog is the same failure a day later.

This repository's own `release-please.yaml` references `./` rather than pinning
a tag, which is the one place the advice above is inverted. A pin makes the
repository a consumer of itself: Renovate bumps it, the bump cuts a patch
release as any `deps` change does, the release moves the tag, and the next
Renovate run bumps it again — forever. Consumers have no such cycle, because a
release of this repository does not move any tag they pin.
