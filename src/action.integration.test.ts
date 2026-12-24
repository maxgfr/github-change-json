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
      setEvent({pull_request: {head: {repo: {full_name: 'owner/repo'}}}})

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

    it.each([
      ['missing', undefined],
      ['not found', null],
      ['not JSON', '{"pull_request":'],
      ['without a pull request', '{}'],
      ['of a deleted fork', '{"pull_request": {"head": {"repo": null}}}']
    ])('refuses an event file that is %s', async (_name, content) => {
      env.GITHUB_HEAD_REF = 'main'
      if (content !== undefined) {
        env.GITHUB_EVENT_PATH = path.join(root, 'event.json')
      }
      if (content) fs.writeFileSync(env.GITHUB_EVENT_PATH, content)

      const {failed} = await runAction(change)

      expect(failed).toBe(true)
      expect(log).toContain('fork')
      expect(git(work, 'log', '--format=%s')).toBe('seed')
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

    it('refuses a file that is not UTF-8 and leaves its bytes alone', async () => {
      const latin1 = Buffer.from('{"name": "caf\u00e9", "a": "1"}\n', 'latin1')
      fs.writeFileSync(path.join(work, 'config.json'), latin1)

      const {failed} = await runAction({
        path: 'config.json',
        key: 'a',
        value: '2'
      })

      expect(fs.readFileSync(path.join(work, 'config.json'))).toEqual(latin1)
      expect(failed).toBe(true)
      expect(log).toContain('config.json is not encoded in UTF-8')
    })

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

  describe('delete', () => {
    it.each([
      ['{"a":[1,2]}', 'a.1', '{"a":[1]}'],
      ['{"a":["x","y","z"]}', 'a.2', '{"a":["x","y"]}'],
      ['{"a":[1,2,3]}', 'a.0', '{"a":[2,3]}'],
      ['{"a":[1,2,3]}', 'a.1', '{"a":[1,3]}'],
      ['{"a":[1]}', 'a.0', '{"a":[]}'],
      ['{"a":[1,]}', 'a.0', '{"a":[]}'],
      ['{"a":[1,2,]}', 'a.1', '{"a":[1,]}'],
      ['{"a":[1]}', 'a.4', '{"a":[1]}'],
      ['{"a":[]}', 'a.0', '{"a":[]}'],
      ['{"a":1,}', 'a', '{}'],
      ['{"a":1 /* , */ , }', 'a', '{}'],
      ['{"b":{"a":1,}, "c": 2,}', 'b.a', '{"b":{}, "c": 2,}'],
      [
        '{\n  "a": [\n    1,\n    {"x": 2}\n  ]\n}\n',
        'a.1',
        '{\n  "a": [\n    1\n  ]\n}\n'
      ],
      [
        '{\n  "a": [\n    1, // one\n    2 // two\n    // end\n  ]\n}\n',
        'a.0',
        '{\n  "a": [\n    2 // two\n    // end\n  ]\n}\n'
      ]
    ])('from %j, %s gives %j', async (before, key, after) => {
      put('config.json', before)
      put('schema.json', '{"type": "object"}')

      const {failed, outputs} = await runAction({
        path: 'config.json',
        key,
        delete: 'true',
        schema: 'schema.json'
      })

      expect(failed).toBe(false)
      expect(read('config.json')).toBe(after)
      expect(outputs.modified).toBe(String(before !== after))
    })
  })

  describe('an object where a key appears twice', () => {
    const document = '{"a": {"x": 1, "x": 2}, "b": 1}'

    it.each<Record<string, string>>([
      {key: 'a', value: '{"x": 3}', merge: 'true'},
      {key: 'a.x', value: '3'},
      {key: 'a.x', delete: 'true'}
    ])('is not changed by halves (%j)', async inputs => {
      put('config.json', document)

      const {failed} = await runAction({
        path: 'config.json',
        ...inputs
      })

      expect(failed).toBe(true)
      expect(log).toContain('appears twice')
      expect(read('config.json')).toBe(document)
    })

    it.each([
      {key: 'b', value: '2', type: 'number'},
      {key: 'a', value: '{"x": 3}', type: 'json'}
    ])('does not prevent another change (%j)', async inputs => {
      put('config.json', document)

      const {failed} = await runAction({path: 'config.json', ...inputs})

      expect(failed).toBe(false)
      expect(read('config.json')).not.toBe(document)
    })
  })

  it.each<Record<string, string>>([
    {value: '9007199254740993', type: 'number'},
    {value: '{"b": 1e400}', type: 'json'},
    {value: '{"b": [9007199254740993]}', merge: 'true'}
  ])('refuses a number that would change (%j)', async inputs => {
    put('config.json', '{"a": {}}')

    const {failed} = await runAction({
      path: 'config.json',
      key: 'a',
      ...inputs
    })

    expect(failed).toBe(true)
    expect(log).toContain('cannot be stored exactly')
    expect(read('config.json')).toBe('{"a": {}}')
  })

  describe('path', () => {
    const outside = (): string => path.join(root, 'outside')

    beforeEach(() => {
      fs.mkdirSync(outside())
      fs.writeFileSync(path.join(outside(), 'a.json'), '{"a": "1"}')
      put('real/a.json', '{"a": "1"}')
    })

    it.each([
      ['a link to a file', '../outside/a.json', 'link.json', 'link.json'],
      ['a link to a folder', '../outside', 'link', 'link/a.json'],
      ['a missing file in a link', '../outside', 'link', 'link/new/b.json'],
      ['a dangling link', '../outside/b.json', 'link.json', 'link.json'],
      ['a link to a link', 'second', 'link', 'link/a.json'],
      ['..', '', '', '../outside/a.json']
    ])(
      'does not leave the workspace through %s',
      async (_name, target, link, file) => {
        if (link) fs.symlinkSync(target, path.join(work, link))
        fs.symlinkSync('../outside', path.join(work, 'second'))

        const {failed} = await runAction({
          path: file,
          key: 'a',
          value: 'x',
          'create-if-missing': 'true'
        })

        expect(failed).toBe(true)
        expect(log).toContain('outside of the workspace')
        expect(fs.readdirSync(outside())).toEqual(['a.json'])
        expect(fs.readFileSync(path.join(outside(), 'a.json'), 'utf8')).toBe(
          '{"a": "1"}'
        )
      }
    )

    it('can be a link that stays inside', async () => {
      fs.symlinkSync('real/a.json', path.join(work, 'link.json'))

      const {failed} = await runAction({
        path: 'link.json',
        key: 'a',
        value: 'x'
      })

      expect(failed).toBe(false)
      expect(read('real/a.json')).toBe('{"a": "x"}')
      expect(fs.lstatSync(path.join(work, 'link.json')).isSymbolicLink()).toBe(
        true
      )
    })

    it('can be a link, and the file behind it is committed', async () => {
      seed({'real/config.json': '{"a":1}'})
      fs.symlinkSync('real/config.json', path.join(work, 'link.json'))
      git(work, 'add', '-A')
      git(work, 'commit', '-qm', 'link')

      const {failed} = await runAction({
        path: 'link.json',
        key: 'a',
        value: 'x',
        commit: 'true'
      })
      expect(failed).toBe(false)
      expect(git(remote, 'show', 'main:real/config.json')).toBe('{"a":"x"}')
      expect(git(remote, 'log', '-1', '--format=%s', 'main')).toBe(
        'chore: update link.json (set a=x)'
      )
    })

    it('can go through a linked directory, and the file is committed', async () => {
      seed({'real/config.json': '{"a":1}'})
      fs.symlinkSync('real', path.join(work, 'alias'))
      git(work, 'add', '-A')
      git(work, 'commit', '-qm', 'link')

      const {failed} = await runAction({
        path: 'alias/config.json',
        key: 'a',
        value: 'x',
        commit: 'true'
      })
      expect(failed).toBe(false)
      expect(git(remote, 'show', 'main:real/config.json')).toBe('{"a":"x"}')
    })

    it('can be absolute', async () => {
      const file = path.join(outside(), 'a.json')

      const {failed} = await runAction({path: file, key: 'a', value: 'x'})

      expect(failed).toBe(false)
      expect(fs.readFileSync(file, 'utf8')).toBe('{"a": "x"}')
    })
  })

  describe('values that were not asked for', () => {
    it('are not printed by a dry run', async () => {
      put('config.json', '{"private": "fixture-marker", "a": "old-marker"}')

      const {failed, outputs} = await runAction({
        path: 'config.json',
        key: 'a',
        value: 'new-marker',
        'dry-run': 'true'
      })

      expect(failed).toBe(false)
      expect(log).toContain('Changed keys: a')
      expect(log).not.toContain('marker')
      expect(outputs['old-value']).toBe('old-marker')
    })

    it('are not in the commit of a deletion', async () => {
      seed({'config.json': '{"a": 1, "b": 2}\n'})

      const {failed} = await runAction({
        path: 'config.json',
        changes: '[{"key": "a", "delete": true, "value": "fixture-marker"}]',
        commit: 'true'
      })

      expect(failed).toBe(false)
      expect(git(remote, 'log', '-1', '--format=%B', 'main')).toBe(
        'chore: update config.json (delete a)'
      )
      expect(log).not.toContain('marker')
    })
  })

  it('does not commit when git cannot compare the file', async () => {
    seed({'package.json': '{"name": "a"}\n'})
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], {
      encoding: 'utf8'
    }).trim()
    put(
      '../bin/git',
      `#!/bin/sh\n[ "$1" = diff ] && exit 128\nexec '${real}' "$@"\n`
    )
    fs.chmodSync(path.join(root, 'bin/git'), 0o755)
    const {PATH} = env
    env.PATH = `${path.join(root, 'bin')}:${PATH}`

    const {failed} = await runAction({
      path: 'package.json',
      key: 'name',
      value: 'b',
      commit: 'true'
    })

    env.PATH = PATH
    expect(failed).toBe(true)
    expect(log).toContain('git diff failed with exit code 128')
    expect(git(work, 'log', '--format=%s')).toBe('seed')
    expect(git(remote, 'log', '--format=%s', 'main')).toBe('seed')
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

  it.each(['http', 'https'])(
    'resolves a reference between draft-04 schemas identified with %s',
    async protocol => {
      const $schema = `${protocol}://json-schema.org/draft-04/schema#`
      const server = http.createServer((request, response) => {
        response.end(
          JSON.stringify({
            $schema,
            type: 'number',
            minimum: 1,
            exclusiveMinimum: true
          })
        )
      })
      await new Promise<void>(resolve => {
        server.listen(0, '127.0.0.1', resolve)
      })
      try {
        const child = `http://127.0.0.1:${(server.address() as AddressInfo).port}/child.json`
        put('config.json', '{}')
        put(
          'schema.json',
          JSON.stringify({$schema, properties: {size: {$ref: child}}})
        )
        const change = {
          path: 'config.json',
          key: 'size',
          type: 'number',
          schema: 'schema.json'
        }

        const valid = await runAction({...change, value: '2'})
        const invalid = await runAction({...change, value: '1'})

        expect(valid.failed).toBe(false)
        expect(invalid.failed).toBe(true)
        expect(log).toContain('/size: must be > 1')
        expect(JSON.parse(read('config.json'))).toEqual({size: 2})
      } finally {
        await new Promise(resolve => {
          server.close(resolve)
        })
      }
    }
  )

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
