import { promises as fs } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const workflowPath = new URL('../.github/workflows/auto-release.yaml', import.meta.url)
const releaseWorkflowPath = new URL('../.github/workflows/release.yaml', import.meta.url)
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (context: unknown, github: unknown, core: unknown) => Promise<void>

async function loadAutoReleaseScript() {
  const workflow = await fs.readFile(workflowPath, 'utf8')
  const match = workflow.match(/\n {10}script: \|\n([\s\S]*)$/)
  if (!match) throw new Error('Auto-release script not found')
  const script = match[1]
    .split('\n')
    .map((line) => (line.startsWith(' '.repeat(10)) ? line.slice(10) : line))
    .join('\n')
  return new AsyncFunction('context', 'github', 'core', script)
}

type RunOptions = {
  action?: string
  merged?: boolean
  labels?: string[]
  comments?: Array<{ id: number; user?: { login: string }; body?: string }>
  tags?: string[]
  createRefError?: { status: number; response?: { data?: { errors?: unknown[] } } }
}

async function runAutoRelease(options: RunOptions = {}, observeRest?: (rest: any) => void) {
  const rest = {
    issues: {
      listComments: vi.fn(),
      updateComment: vi.fn(),
      createComment: vi.fn(),
    },
    repos: {
      listTags: vi.fn(),
    },
    git: {
      createRef: vi.fn(async () => {
        if (options.createRefError) throw options.createRefError
      }),
    },
    actions: {
      createWorkflowDispatch: vi.fn(),
    },
  }
  const github = {
    rest,
    paginate: vi.fn(async (endpoint: unknown) => {
      if (endpoint === rest.issues.listComments) return options.comments ?? []
      if (endpoint === rest.repos.listTags) return (options.tags ?? []).map((name) => ({ name }))
      throw new Error('Unexpected pagination endpoint')
    }),
  }
  const context = {
    eventName: 'pull_request',
    serverUrl: 'https://github.com',
    repo: { owner: 'BacLuc', repo: 'opencode-completion-check-command' },
    payload: {
      action: options.action ?? 'synchronize',
      pull_request:
        options.labels === undefined && options.merged === undefined
          ? {
              number: 167,
              merged: false,
              merge_commit_sha: 'abc123',
              labels: [{ name: 'bump:patch' }],
            }
          : {
              number: 167,
              merged: options.merged ?? false,
              merge_commit_sha: 'abc123',
              labels: (options.labels ?? []).map((name) => ({ name })),
            },
    },
  }
  const core = { setFailed: vi.fn(), warning: vi.fn() }
  observeRest?.(rest)

  await (
    await loadAutoReleaseScript()
  )(context, github, core)
  return { rest, core }
}

describe('auto-release inline script', () => {
  it('parses the Release workflow as dispatch-only', async () => {
    const workflow = await fs.readFile(releaseWorkflowPath, 'utf8')
    const triggers = workflow
      .split('\njobs:', 1)[0]
      .split('\n')
      .map((line) => line.match(/^  ([a-z_]+):$/)?.[1])
      .filter((trigger): trigger is string => trigger !== undefined)

    expect(triggers).toEqual(['workflow_dispatch'])
  })

  it('fails when the pull request payload is missing', async () => {
    const workflow = await fs.readFile(workflowPath, 'utf8')
    const script = workflow.match(/\n {10}script: \|\n([\s\S]*)$/)?.[1]
    expect(script).toBeDefined()

    const github = { paginate: vi.fn(), rest: {} }
    const core = { setFailed: vi.fn(), warning: vi.fn() }
    const context = {
      eventName: 'workflow_dispatch',
      payload: {},
      repo: { owner: 'BacLuc', repo: 'opencode-completion-check-command' },
      serverUrl: 'https://github.com',
    }

    const normalized = script!
      .split('\n')
      .map((line) => (line.startsWith(' '.repeat(10)) ? line.slice(10) : line))
      .join('\n')
    await new AsyncFunction('context', 'github', 'core', normalized)(context, github, core)

    expect(core.setFailed).toHaveBeenCalledWith(expect.stringContaining('workflow_dispatch'))
  })

  it('selects a single bump label and comments the next version', async () => {
    const { rest } = await runAutoRelease({ labels: ['bump:minor'], tags: ['v1.4.2', 'v1.9.0'] })

    expect(rest.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('v1.10.0'),
      }),
    )
    expect(rest.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('bump:minor') }),
    )
  })

  it('disables tagging when multiple bump labels are present', async () => {
    const { rest } = await runAutoRelease({ labels: ['bump:patch', 'bump:major'] })

    expect(rest.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('Found 2 bump labels'),
      }),
    )
    expect(rest.repos.listTags).not.toHaveBeenCalled()
  })

  it('updates an existing bot comment instead of creating another', async () => {
    const { rest } = await runAutoRelease({
      labels: ['bump:patch'],
      comments: [{ id: 42, user: { login: 'github-actions[bot]' }, body: '🛠️ _Auto tagging enabled_' }],
    })

    expect(rest.issues.updateComment).toHaveBeenCalledWith(
      expect.objectContaining({ comment_id: 42, body: expect.stringContaining('v0.0.1') }),
    )
    expect(rest.issues.createComment).not.toHaveBeenCalled()
  })

  it('ignores non-semver tags and handles versions beyond safe integers', async () => {
    const { rest } = await runAutoRelease({
      labels: ['bump:patch'],
      tags: ['v999999999999999999999999.0.9', 'v01.2.3', 'not-a-version'],
    })

    expect(rest.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.stringContaining('v999999999999999999999999.0.10'),
      }),
    )
  })

  it('keeps the oldest canonical comment when duplicates already exist', async () => {
    const { rest, core } = await runAutoRelease({
      labels: ['bump:patch'],
      comments: [
        { id: 42, user: { login: 'github-actions[bot]' }, body: '🛠️ _Auto tagging disabled_' },
        { id: 43, user: { login: 'github-actions[bot]' }, body: '🛠️ _Auto tagging enabled_' },
      ],
    })

    expect(rest.issues.updateComment).toHaveBeenCalledWith(expect.objectContaining({ comment_id: 42 }))
    expect(rest.issues.updateComment).toHaveBeenCalledTimes(1)
    expect(rest.issues.createComment).not.toHaveBeenCalled()
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('editing oldest'))
  })

  it('tags a merged closed pull request and comments', async () => {
    const { rest } = await runAutoRelease({
      action: 'closed',
      merged: true,
      labels: ['bump:patch'],
      tags: ['v2.0.0'],
    })

    expect(rest.git.createRef).toHaveBeenCalledWith(expect.objectContaining({ ref: 'refs/tags/v2.0.1', sha: 'abc123' }))
    expect(rest.actions.createWorkflowDispatch).toHaveBeenCalledWith({
      owner: 'BacLuc',
      repo: 'opencode-completion-check-command',
      workflow_id: 'release.yaml',
      ref: 'refs/tags/v2.0.1',
    })
    expect(rest.actions.createWorkflowDispatch).toHaveBeenCalledTimes(1)
    expect(rest.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('has been released as') }),
    )
  })

  it('dispatches Release when the version tag already exists', async () => {
    const { rest } = await runAutoRelease({
      action: 'closed',
      merged: true,
      labels: ['bump:patch'],
      tags: ['v2.0.0'],
      createRefError: {
        status: 422,
        response: { data: { errors: [{ resource: 'Reference', code: 'already_exists', field: 'ref' }] } },
      },
    })

    expect(rest.actions.createWorkflowDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ ref: 'refs/tags/v2.0.1' }),
    )
    expect(rest.actions.createWorkflowDispatch).toHaveBeenCalledTimes(1)
  })

  it('rethrows an unexpected tag creation error before dispatching or commenting', async () => {
    const error = {
      status: 422,
      response: { data: { errors: [{ resource: 'Tag', code: 'already_exists', field: 'name' }] } },
    }
    let rest: any
    await expect(
      runAutoRelease(
        {
          action: 'closed',
          merged: true,
          labels: ['bump:patch'],
          tags: ['v2.0.0'],
          createRefError: error,
        },
        (observedRest) => {
          rest = observedRest
        },
      ),
    ).rejects.toEqual(error)
    expect(rest.actions.createWorkflowDispatch).not.toHaveBeenCalled()
    expect(rest.issues.createComment).not.toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('has been released as') }),
    )
  })

  it('comments without tagging an unmerged closed pull request', async () => {
    const { rest } = await runAutoRelease({ action: 'closed', labels: ['bump:patch'] })

    expect(rest.git.createRef).not.toHaveBeenCalled()
    expect(rest.actions.createWorkflowDispatch).not.toHaveBeenCalled()
    expect(rest.issues.createComment).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('closed unmerged') }),
    )
  })
})
