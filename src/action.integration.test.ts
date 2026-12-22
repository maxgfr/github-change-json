import {execFileSync, spawn} from 'child_process'
import fs from 'fs'
import http from 'http'
import type {AddressInfo} from 'net'
import os from 'os'
import path from 'path'

// Runs the packaged action (`pnpm run package` first) like the runner does: in
// its own process, against a real git repository and a local bare remote. Every
// process gets an explicit environment, so that the action's
// `git config --global` can only reach the temporary home.
const BUNDLE = path.resolve(__dirname, '../dist/index.js')

describe('action on a real repository', () => {
  let root: string
  let work: string
  let remote: string
  let log: string
  let env: Record<string, string>

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: 'pipe'
    }).trim()

  const put = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(work, file)), {recursive: true})
    fs.writeFileSync(path.join(work, file), content)
  }

  const read = (file: string): string =>
    fs.readFileSync(path.join(work, file), 'utf8')

  const seed = (files: Record<string, string>): void => {
    for (const [file, content] of Object.entries(files)) put(file, content)
    git(work, 'add', '-A')
    git(work, 'commit', '-qm', 'seed')
    git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
  }

  const setEvent = (event: unknown): void => {
    env.GITHUB_EVENT_PATH = path.join(root, 'event.json')
    fs.writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(event))
  }

  const runAction = async (
    inputs: Record<string, string>
  ): Promise<{failed: boolean; outputs: Record<string, string>}> => {
    const all: Record<string, string> = {
      commit: 'false',
      signoff: 'false',
      delete: 'false',
      merge: 'false',
      'dry-run': 'false',
      'create-if-missing': 'false',
      ...inputs
    }
    const outputFile = path.join(root, 'output')
    fs.writeFileSync(outputFile, '')
    const actionEnv: Record<string, string> = {
      ...env,
      GITHUB_OUTPUT: outputFile
    }
    for (const [name, value] of Object.entries(all)) {
      actionEnv[`INPUT_${name.toUpperCase()}`] = value
    }
    const child = spawn(process.execPath, [BUNDLE], {cwd: work, env: actionEnv})
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk: Buffer) => {
        log += chunk.toString()
      })
    }
    const failed = await new Promise<boolean>(resolve => {
      child.on('close', code => resolve(code !== 0))
    })
    const outputs: Record<string, string> = {}
    const pattern = /^(.+?)<<(ghadelimiter_[\w-]+)\n([\s\S]*?)\n\2$/gm
    for (const match of fs.readFileSync(outputFile, 'utf8').matchAll(pattern)) {
      outputs[match[1]] = match[3]
    }
    return {failed, outputs}
  }

  /** Workflow commands the runner would execute from the captured log. */
  const activeCommands = (): string[] => {
    const active: string[] = []
    let stopToken = ''
    for (const line of log.split(/\r?\n/)) {
      const command = line.trim().match(/^::([\w-]+)[^:]*::(.*)$/)
      if (!command) continue
      if (stopToken) {
        if (command[1] === stopToken) stopToken = ''
      } else if (command[1] === 'stop-commands') {
        stopToken = command[2]
      } else {
        active.push(command[1])
      }
    }
    return active
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'change-json-'))
    work = path.join(root, 'work space')
    remote = path.join(root, 'remote.git')
    env = {
      PATH: process.env.PATH ?? '',
      HOME: root,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(root, '.gitconfig'),
      GITHUB_ACTOR: 'octocat',
      GITHUB_REPOSITORY: 'owner/repo'
    }
    fs.writeFileSync(
      path.join(root, '.gitconfig'),
      '[user]\n\tname = seed\n\temail = seed@example.com\n'
    )
    git(root, 'init', '-q', '--bare', remote)
    git(root, 'init', '-q', '-b', 'main', work)
    git(work, 'remote', 'add', 'origin', remote)
    log = ''
  })

  afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true})
  })

  describe('commit scope', () => {
    it('does not sweep files staged by an earlier step into the commit', async () => {
      seed({'package.json': '{"name": "a"}\n'})
      put('unrelated.txt', 'not asked for')
      git(work, 'add', 'unrelated.txt')

      const {failed} = await runAction({
        path: 'package.json',
        key: 'name',
        value: 'b',
        commit: 'true'
      })

      expect(failed).toBe(false)
      expect(git(remote, 'show', '--name-only', '--format=', 'main')).toBe(
        'package.json'
      )
    })

    it('takes the path literally, not as a git glob', async () => {
      seed({'[i].json': '{"a": 1}\n', 'i.json': '{"a": 1}\n'})
      put('i.json', '{"a": 999}\n')

      await runAction({path: '[i].json', key: 'a', value: 'b', commit: 'true'})

      expect(git(remote, 'show', '--name-only', '--format=', 'main')).toBe(
        '[i].json'
      )
    })

    it('succeeds without a commit when the change only restores HEAD', async () => {
      seed({'package.json': '{"name": "a"}\n'})
      put('package.json', '{"name": "b"}\n')

      const {failed, outputs} = await runAction({
        path: 'package.json',
        key: 'name',
        value: 'a',
        commit: 'true'
      })

      expect(failed).toBe(false)
      expect(outputs.modified).toBe('true')
      expect(git(remote, 'log', '--format=%s', 'main')).toBe('seed')
    })

    it('fails on a push race instead of overwriting the remote', async () => {
      seed({'package.json': '{"name": "a"}\n'})
      git(root, 'clone', '-q', '-b', 'main', remote, 'other')
      const other = path.join(root, 'other')
      git(other, 'commit', '-q', '--allow-empty', '-m', 'other')
      git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main')

      const {failed} = await runAction({
        path: 'package.json',
        key: 'name',
        value: 'b',
        commit: 'true'
      })

      expect(failed).toBe(true)
      expect(git(remote, 'log', '-1', '--format=%s', 'main')).toBe('other')
    })
  })

  describe('push target on a detached HEAD', () => {
    const change = {
      path: 'package.json',
      key: 'name',
      value: 'b',
      commit: 'true'
    }

    beforeEach(() => {
      seed({'package.json': '{"name": "a"}\n'})
      git(work, 'checkout', '-q', '--detach')
    })

    it('pushes to the pull request branch even when a tag has the same name', async () => {
      git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/feature')
      git(work, 'push', '-q', 'origin', 'HEAD:refs/tags/feature')
      env.GITHUB_HEAD_REF = 'feature'

      const {failed} = await runAction(change)

      expect(failed).toBe(false)
      expect(
        git(remote, 'log', '-1', '--format=%s', 'refs/heads/feature')
      ).toBe('chore: update package.json (set name=b)')
    })

    it('refuses to push the branch name of a fork to the base repository', async () => {
      env.GITHUB_HEAD_REF = 'main'
      setEvent({
        pull_request: {head: {ref: 'main', repo: {full_name: 'fork/repo'}}}
      })

      const {failed} = await runAction(change)

      expect(failed).toBe(true)
      expect(log).toContain('fork')
      expect(git(remote, 'log', '--format=%s', 'main')).toBe('seed')
    })

    it('falls back to the branch of GITHUB_REF', async () => {
      env.GITHUB_REF = 'refs/heads/main'

      const {failed} = await runAction(change)

      expect(failed).toBe(false)
      expect(git(remote, 'log', '-1', '--format=%s', 'main')).toBe(
        'chore: update package.json (set name=b)'
      )
    })

    it('fails before committing when no branch can be determined', async () => {
      env.GITHUB_REF = 'refs/tags/v1.0.0'

      const {failed} = await runAction(change)

      expect(failed).toBe(true)
      expect(git(work, 'log', '--format=%s')).toBe('seed')
    })
  })

  describe('files are only written when they should be', () => {
    it('does not create the missing file in dry-run mode', async () => {
      const {failed} = await runAction({
        path: 'new/config.json',
        key: 'a',
        value: 'b',
        'create-if-missing': 'true',
        'dry-run': 'true'
      })

      expect(failed).toBe(false)
      expect(fs.existsSync(path.join(work, 'new'))).toBe(false)
    })

    it('does not leave an empty file behind when the schema rejects it', async () => {
      put('schema.json', '{"required": ["missing"]}')

      const {failed} = await runAction({
        path: 'new/config.json',
        key: 'a',
        value: 'b',
        'create-if-missing': 'true',
        schema: 'schema.json'
      })

      expect(failed).toBe(true)
      expect(fs.existsSync(path.join(work, 'new'))).toBe(false)
    })
  })

  describe('formatting', () => {
    it.each([
      [
        'CRLF',
        '{\r\n    "a": 1\r\n}\r\n',
        '{\r\n    "a": 1,\r\n    "b": {\r\n        "c": "2"\r\n    }\r\n}\r\n'
      ],
      [
        'a leading blank line',
        '{\n\n    "a": 1\n}\n',
        '{\n\n    "a": 1,\n    "b": {\n        "c": "2"\n    }\n}\n'
      ],
      [
        'a byte order mark',
        '\ufeff{\n  "a": 1\n}\n',
        '\ufeff{\n  "a": 1,\n  "b": {\n    "c": "2"\n  }\n}\n'
      ]
    ])(
      'keeps the indentation of a file with %s',
      async (_name, before, after) => {
        put('config.json', before)

        const {failed} = await runAction({
          path: 'config.json',
          key: 'b.c',
          value: '2'
        })

        expect(failed).toBe(false)
        expect(read('config.json')).toBe(after)
      }
    )

    it('keeps the comments of the object being merged into', async () => {
      put(
        'tsconfig.json',
        '{\n  "c": {\n    // keep me\n    "s": true, // tail\n    "n": {"x": 1}\n  }\n}\n'
      )

      const {outputs} = await runAction({
        path: 'tsconfig.json',
        key: 'c',
        value: '{"s": true, "n": {"y": 2}, "0": "z"}',
        merge: 'true'
      })

      const content = read('tsconfig.json')
      expect(content).toContain('// keep me')
      expect(content).toContain('// tail')
      const expected = {s: true, n: {x: 1, y: 2}, '0': 'z'}
      expect(JSON.parse(content.replace(/\/\/.*$/gm, ''))).toEqual({
        c: expected
      })
      expect(JSON.parse(outputs['new-value'])).toEqual(expected)
    })
  })

  describe('changes input', () => {
    it('does not delete a key when delete is the string "false"', async () => {
      put('config.json', '{"a": "1"}')

      await runAction({
        path: 'config.json',
        changes: '[{"key": "a", "value": "2", "delete": "false"}]'
      })

      expect(JSON.parse(read('config.json'))).toEqual({a: '2'})
    })

    it.each(['[null]', '["a"]', '[{"key": "a", "delete": 1}]'])(
      'rejects %s with a clear message',
      async changes => {
        put('config.json', '{"a": "1"}')

        const {failed} = await runAction({path: 'config.json', changes})

        expect(failed).toBe(true)
        expect(log).toMatch(/must be an object|must be a boolean/)
        expect(read('config.json')).toBe('{"a": "1"}')
      }
    )
  })

  it('does not report inherited properties as the old value', async () => {
    put('config.json', '{}')

    const {outputs} = await runAction({
      path: 'config.json',
      key: 'constructor',
      value: 'x'
    })

    expect(outputs['old-value']).toBe('')
  })

  it('does not let a multi-line value run workflow commands', async () => {
    seed({'package.json': '{"name": "a"}\n'})

    const {failed} = await runAction({
      path: 'package.json',
      key: 'name',
      value: 'x\n::set-output name=modified::false\n::add-mask::e',
      commit: 'true'
    })

    expect(failed).toBe(false)
    expect(activeCommands()).toEqual([])
    expect(git(remote, 'log', '-1', '--format=%B', 'main')).toBe(
      'chore: update package.json (set name=x ::set-output name=modified::false ::add-mask::e)'
    )
  })

  it('resolves external schema references', async () => {
    const schemas: Record<string, unknown> = {
      '/main.json': {
        $id: 'BASE/main.json',
        properties: {name: {$ref: 'name.json'}, other: {$ref: 'old.json'}}
      },
      '/name.json': {type: 'string', pattern: '^[a-z]+$'},
      '/old.json': {$schema: 'http://json-schema.org/draft-06/schema#'}
    }
    const server = http.createServer((request, response) => {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const schema = schemas[request.url ?? '']
      response.writeHead(schema ? 200 : 404)
      response.end(JSON.stringify(schema ?? {}).replace('BASE', base))
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const schema = `http://127.0.0.1:${(server.address() as AddressInfo).port}/main.json`
      put('config.json', '{"name": "a"}')

      const valid = await runAction({
        path: 'config.json',
        key: 'name',
        value: 'b',
        schema
      })
      const invalid = await runAction({
        path: 'config.json',
        key: 'name',
        value: 'B',
        schema
      })

      expect(valid.failed).toBe(false)
      expect(invalid.failed).toBe(true)
      expect(log).toContain('/name: must match pattern')
      expect(JSON.parse(read('config.json'))).toEqual({name: 'b'})
    } finally {
      await new Promise(resolve => {
        server.close(resolve)
      })
    }
  })
})
