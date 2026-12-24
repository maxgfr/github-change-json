import * as core from '@actions/core'
import * as exec from '@actions/exec'
import {randomUUID} from 'crypto'
import fs from 'fs'
import {modifyJsonFile, type ModifyProperty} from './utils'

function truncateValue(value: string, max: number): string {
  if (value.length <= max) return value
  return value.substring(0, max) + '...'
}

function serializeOutput(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'object' && value !== null) return JSON.stringify(value)
  return String(value)
}

/**
 * Runs fn with workflow commands disabled: values and git output are logged
 * as is, and a line such as "::set-output ...::" must stay plain text.
 */
async function withoutWorkflowCommands<T>(fn: () => Promise<T>): Promise<T> {
  const token = randomUUID()
  core.info(`::stop-commands::${token}`)
  try {
    return await fn()
  } finally {
    core.info(`::${token}::`)
  }
}

/**
 * Reads a flag of a `changes` item. The strings "true" and "false" are
 * accepted as well: "false" must not count as set.
 */
function readFlag(change: ModifyProperty, name: 'delete' | 'merge'): boolean {
  const flag: unknown = change[name]
  if (flag === undefined || flag === null) return false
  if (typeof flag === 'boolean') return flag
  if (flag === 'true' || flag === 'false') return flag === 'true'
  throw new Error(`Change for key '${change.key}': '${name}' must be a boolean`)
}

/**
 * Refuses to push when the branch of the pull request lives in another
 * repository: its name means nothing in this one. Also refuses when the event
 * file does not say where it lives.
 */
function refuseForkPullRequest(branch: string): void {
  let head: {repo?: {full_name?: string} | null} | undefined
  try {
    head = JSON.parse(
      fs.readFileSync(process.env.GITHUB_EVENT_PATH || '', 'utf8')
    )?.pull_request?.head
  } catch {
    // Same as an event that is not about a pull request
  }
  if (!head) {
    throw new Error(
      `Cannot push: the event file does not say whether '${branch}' is a branch of a fork`
    )
  }
  if (head.repo?.full_name !== process.env.GITHUB_REPOSITORY) {
    throw new Error(
      `Cannot push: '${branch}' is a branch of a fork, not of ${process.env.GITHUB_REPOSITORY}`
    )
  }
}

/**
 * Resolves the full ref to push to: the checked-out branch, otherwise the
 * pull request branch, otherwise the branch the workflow runs on.
 */
async function resolvePushRef(): Promise<string> {
  let currentBranch = ''
  await exec.exec('git', ['branch', '--show-current'], {
    listeners: {
      stdout: (data: Buffer) => {
        currentBranch += data.toString()
      }
    }
  })
  currentBranch = currentBranch.trim()
  if (currentBranch) return `refs/heads/${currentBranch}`

  if (process.env.GITHUB_HEAD_REF) {
    refuseForkPullRequest(process.env.GITHUB_HEAD_REF)
    return `refs/heads/${process.env.GITHUB_HEAD_REF}`
  }
  if (process.env.GITHUB_REF?.startsWith('refs/heads/')) {
    return process.env.GITHUB_REF
  }
  throw new Error('Unable to determine the branch to push to')
}

async function commitAndPush(
  filePath: string,
  properties: ModifyProperty[],
  isSignoff: boolean
): Promise<void> {
  core.info('Committing file changes')
  // The path is a file name, never a git glob
  process.env.GIT_LITERAL_PATHSPECS = '1'

  await exec.exec('git', [
    'config',
    '--global',
    'user.name',
    process.env.GITHUB_ACTOR ?? 'github-actions[bot]'
  ])
  await exec.exec('git', [
    'config',
    '--global',
    'user.email',
    `${process.env.GITHUB_ACTOR ?? 'github-actions'}@users.noreply.github.com`
  ])

  let commitMessage: string
  if (properties.length === 1) {
    const p = properties[0]
    const action = p.delete ? 'delete' : p.merge ? 'merge' : 'set'
    const valuePart =
      p.value !== undefined ? `=${truncateValue(p.value, 50)}` : ''
    commitMessage = `chore: update ${filePath} (${action} ${p.key}${valuePart})`
  } else {
    commitMessage = `chore: update ${filePath} with ${properties.length} changes`
  }
  commitMessage = commitMessage.replace(/[\r\n]+/g, ' ')

  // The change is in the file that a link leads to, not in the link. Git
  // refuses a path that goes through a linked directory too.
  const target = fs.existsSync(filePath) ? fs.realpathSync(filePath) : filePath

  await exec.exec('git', ['add', '--', target])
  const staged = await exec.exec(
    'git',
    ['diff', '--cached', '--quiet', '--', target],
    {ignoreReturnCode: true}
  )
  if (staged === 0) {
    core.info('The file is identical to the last commit, skipping commit')
    return
  }
  if (staged !== 1) {
    throw new Error(`git diff failed with exit code ${staged}`)
  }
  // Before the commit: failing later would leave an unpushed commit behind
  const pushRef = await resolvePushRef()

  const commitArgs = ['commit', '-m', commitMessage, '--no-verify']
  if (isSignoff) {
    commitArgs.push('--signoff')
  }
  // Commit this path only, whatever an earlier step left in the index
  await exec.exec('git', [...commitArgs, '--', target])
  await exec.exec('git', ['push', '-u', 'origin', `HEAD:${pushRef}`])
  core.info('File has been successfully committed and pushed')
}

export const run = async (): Promise<void> => {
  try {
    core.info('Setting input and environment variables')
    const isCommit = core.getBooleanInput('commit', {required: false})
    const isSignoff = core.getBooleanInput('signoff', {required: false})
    const isDryRun = core.getBooleanInput('dry-run', {required: false})
    const createIfMissing = core.getBooleanInput('create-if-missing', {
      required: false
    })
    const filePath = core.getInput('path', {required: true})
    const changesInput = core.getInput('changes', {required: false})
    const schema = core.getInput('schema', {required: false}) || undefined

    let properties: ModifyProperty[]

    if (changesInput) {
      try {
        properties = JSON.parse(changesInput)
      } catch (e) {
        throw new Error(
          `Failed to parse 'changes' input: ${e instanceof Error ? e.message : String(e)}`
        )
      }
      if (!Array.isArray(properties)) {
        throw new Error("'changes' input must be a JSON array")
      }
      for (const change of properties) {
        if (typeof change !== 'object' || change === null) {
          throw new Error("Each item of 'changes' must be an object")
        }
        if (!change.key || typeof change.key !== 'string') {
          throw new Error("Each change must have a 'key' property (string)")
        }
        change.delete = readFlag(change, 'delete')
        change.merge = readFlag(change, 'merge')
        // Not used, and would be written in the commit message
        if (change.delete) change.value = undefined
        if (change.delete && change.merge) {
          throw new Error(
            `Change for key '${change.key}': 'delete' and 'merge' cannot both be true`
          )
        }
        if (
          change.value !== undefined &&
          change.value !== null &&
          typeof change.value !== 'string'
        ) {
          throw new Error(
            `Change for key '${change.key}': 'value' must be a string, got ${typeof change.value}`
          )
        }
        if (change.merge && !change.value) {
          throw new Error(
            `Change for key '${change.key}' with merge requires a 'value'`
          )
        }
        if (
          !change.delete &&
          !change.merge &&
          (change.value === undefined || change.value === null)
        ) {
          throw new Error(
            `Change for key '${change.key}' must have a 'value', 'delete: true', or 'merge: true'`
          )
        }
      }
    } else {
      const key = core.getInput('key', {required: false})
      const value = core.getInput('value', {required: false})
      const type = core.getInput('type', {required: false}) || undefined
      const isDelete = core.getBooleanInput('delete', {required: false})
      const isMerge = core.getBooleanInput('merge', {required: false})

      if (!key) {
        throw new Error("Either 'key' or 'changes' input is required")
      }
      if (isDelete && isMerge) {
        throw new Error("'delete' and 'merge' cannot both be true")
      }
      if (!isDelete && !isMerge && !value) {
        throw new Error(
          "'value' input is required when not deleting or merging"
        )
      }
      if (isMerge && !value) {
        throw new Error("'value' input is required for merge")
      }

      properties = [
        {
          key,
          value: isDelete ? undefined : value,
          type: type as ModifyProperty['type'],
          delete: isDelete || undefined,
          merge: isMerge || undefined
        }
      ]
    }

    const {results, modified} = await withoutWorkflowCommands(async () =>
      modifyJsonFile(filePath, properties, {
        dryRun: isDryRun,
        schema,
        createIfMissing
      })
    )

    core.setOutput('modified', String(modified))

    if (results.length === 1) {
      core.setOutput('old-value', serializeOutput(results[0].oldValue))
      core.setOutput('new-value', serializeOutput(results[0].newValue))
    } else if (results.length > 1) {
      const oldValues: Record<string, unknown> = {}
      const newValues: Record<string, unknown> = {}
      for (const r of results) {
        oldValues[r.key] = r.oldValue
        newValues[r.key] = r.newValue
      }
      core.setOutput('old-value', JSON.stringify(oldValues))
      core.setOutput('new-value', JSON.stringify(newValues))
    }

    if (isCommit && !isDryRun && !modified) {
      core.info('No changes detected, skipping commit')
    } else if (isCommit && !isDryRun) {
      await withoutWorkflowCommands(async () =>
        commitAndPush(filePath, properties, isSignoff)
      )
    } else if (!isCommit) {
      core.info('Skipping commit files')
    }
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e)
    core.setFailed(message)
  }
}
