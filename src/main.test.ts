import * as core from '@actions/core'
import * as exec from '@actions/exec'
import {mkdtempSync, rmSync, writeFileSync} from 'fs'
import {tmpdir} from 'os'
import {join} from 'path'
import {run} from './main'

jest.mock('@actions/core', () => ({
  info: jest.fn(),
  debug: jest.fn(),
  getInput: jest.fn(),
  getBooleanInput: jest.fn(),
  setFailed: jest.fn(),
  setOutput: jest.fn()
}))

jest.mock('@actions/exec', () => ({
  exec: jest.fn()
}))

jest.mock('fs/promises', () => ({
  readFile: jest.fn(),
  writeFile: jest.fn(),
  access: jest.fn(),
  mkdir: jest.fn(),
  realpath: jest.fn(async (file: string) => file)
}))

// Mock jsonc-parser
jest.mock('jsonc-parser', () => ({
  ...jest.requireActual<object>('jsonc-parser'),
  parse: jest.fn((text: string) => JSON.parse(text)),
  modify: jest.fn(
    (
      text: string,
      path: string[],
      value: unknown
    ): {offset: number; length: number; content: string}[] => {
      const obj = JSON.parse(text)
      let current = obj
      for (let i = 0; i < path.length - 1; i++) {
        if (current[path[i]] === undefined) current[path[i]] = {}
        current = current[path[i]]
      }
      const lastKey = path[path.length - 1]
      if (value === undefined) {
        delete current[lastKey]
      } else {
        current[lastKey] = value
      }
      const newText = JSON.stringify(obj, null, 2)
      return [{offset: 0, length: text.length, content: newText}]
    }
  ),
  applyEdits: jest.fn(
    (
      _text: string,
      edits: {offset: number; length: number; content: string}[]
    ) => {
      if (edits.length === 0) return _text
      return edits[0].content
    }
  ),
  ParseErrorCode: {InvalidCommentToken: 10}
}))

describe('main', () => {
  const mockGetInput = core.getInput as jest.MockedFunction<
    typeof core.getInput
  >
  const mockGetBooleanInput = core.getBooleanInput as jest.MockedFunction<
    typeof core.getBooleanInput
  >
  const mockExec = exec.exec as jest.MockedFunction<typeof exec.exec>
  const mockInfo = core.info as jest.MockedFunction<typeof core.info>
  const mockSetFailed = core.setFailed as jest.MockedFunction<
    typeof core.setFailed
  >
  const mockSetOutput = core.setOutput as jest.MockedFunction<
    typeof core.setOutput
  >

  let fs: typeof import('fs/promises')

  beforeEach(async () => {
    jest.clearAllMocks()
    // The runner sets GITHUB_HEAD_REF on pull_request events; tests must not
    // depend on the CI environment they run in.
    delete process.env.GITHUB_HEAD_REF
    delete process.env.GITHUB_EVENT_PATH

    fs = await import('fs/promises')

    mockGetInput.mockImplementation(name => {
      if (name === 'path') return 'test.json'
      if (name === 'key') return 'name'
      if (name === 'value') return 'test-value'
      if (name === 'type') return 'string'
      if (name === 'changes') return ''
      if (name === 'schema') return ''
      return ''
    })
    mockGetBooleanInput.mockImplementation(name => {
      if (name === 'commit') return false
      if (name === 'delete') return false
      if (name === 'dry-run') return false
      if (name === 'merge') return false
      if (name === 'create-if-missing') return false
      if (name === 'signoff') return false
      return false
    })
    // `git diff --quiet` exits with 1 when the file differs from HEAD
    mockExec.mockImplementation(async (_cmd, args) =>
      args?.[0] === 'diff' ? 1 : 0
    )
    ;(fs.readFile as jest.MockedFunction<typeof fs.readFile>).mockResolvedValue(
      JSON.stringify({name: 'old'}, null, 2)
    )
    ;(
      fs.writeFile as jest.MockedFunction<typeof fs.writeFile>
    ).mockResolvedValue()
    ;(fs.access as jest.MockedFunction<typeof fs.access>).mockResolvedValue()
  })

  describe('when commit is false', () => {
    it('should modify JSON without committing', async () => {
      await run()

      expect(mockExec).not.toHaveBeenCalled()
      expect(fs.writeFile).toHaveBeenCalled()
    })

    it('should log skip message when commit is false', async () => {
      await run()

      expect(mockInfo).toHaveBeenCalledWith('Skipping commit files')
    })
  })

  describe('when commit is true', () => {
    beforeEach(() => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'commit') return true
        if (name === 'delete') return false
        if (name === 'dry-run') return false
        return false
      })
      mockExec.mockImplementation(async (_cmd, args, options) => {
        if (
          args &&
          args[0] === 'branch' &&
          args[1] === '--show-current' &&
          options?.listeners?.stdout
        ) {
          options.listeners.stdout(Buffer.from('main'))
        }
        return args?.[0] === 'diff' ? 1 : 0
      })
      process.env.GITHUB_ACTOR = 'test-user'
      process.env.GITHUB_REF = 'refs/heads/main'
    })

    afterEach(() => {
      delete process.env.GITHUB_ACTOR
      delete process.env.GITHUB_REF
    })

    it('should configure git and commit changes', async () => {
      await run()

      expect(mockExec).toHaveBeenCalledWith('git', [
        'config',
        '--global',
        'user.name',
        'test-user'
      ])
      expect(mockExec).toHaveBeenCalledWith('git', [
        'config',
        '--global',
        'user.email',
        'test-user@users.noreply.github.com'
      ])
      expect(mockExec).toHaveBeenCalledWith('git', ['add', '--', 'test.json'])
      expect(mockExec).toHaveBeenCalledWith('git', [
        'commit',
        '-m',
        expect.stringContaining('update test.json (set name=test-value)'),
        '--no-verify',
        '--',
        'test.json'
      ])
    })

    it('should stage only the target file before committing', async () => {
      await run()

      const addCallIndex = mockExec.mock.calls.findIndex(
        c => c[1]?.[0] === 'add'
      )
      const commitCallIndex = mockExec.mock.calls.findIndex(
        c => c[1]?.[0] === 'commit'
      )
      expect(addCallIndex).toBeGreaterThanOrEqual(0)
      expect(commitCallIndex).toBeGreaterThan(addCallIndex)
      expect(mockExec.mock.calls[addCallIndex][1]).toEqual([
        'add',
        '--',
        'test.json'
      ])
    })

    it('should stage a newly created file when create-if-missing is enabled', async () => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'commit') return true
        if (name === 'create-if-missing') return true
        return false
      })
      ;(fs.access as jest.MockedFunction<typeof fs.access>).mockRejectedValue(
        new Error('ENOENT')
      )

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(mockExec).toHaveBeenCalledWith('git', ['add', '--', 'test.json'])
      expect(mockExec).toHaveBeenCalledWith('git', [
        'commit',
        '-m',
        expect.stringContaining('update test.json'),
        '--no-verify',
        '--',
        'test.json'
      ])
    })

    it('should skip committing when the file was not modified', async () => {
      ;(
        fs.readFile as jest.MockedFunction<typeof fs.readFile>
      ).mockResolvedValue(JSON.stringify({name: 'test-value'}, null, 2))

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(mockExec).not.toHaveBeenCalled()
      expect(mockSetOutput).toHaveBeenCalledWith('modified', 'false')
      expect(mockInfo).toHaveBeenCalledWith(
        'No changes detected, skipping commit'
      )
    })

    it('should push changes to the correct branch', async () => {
      await run()

      expect(mockExec).toHaveBeenCalledWith('git', [
        'push',
        '-u',
        'origin',
        'HEAD:refs/heads/main'
      ])
    })

    it('should fall back to GITHUB_HEAD_REF when HEAD is detached', async () => {
      const folder = mkdtempSync(join(tmpdir(), 'change-json-'))
      process.env.GITHUB_EVENT_PATH = join(folder, 'event.json')
      process.env.GITHUB_REPOSITORY = 'owner/repo'
      writeFileSync(
        process.env.GITHUB_EVENT_PATH,
        '{"pull_request": {"head": {"repo": {"full_name": "owner/repo"}}}}'
      )
      process.env.GITHUB_HEAD_REF = 'feature-branch'
      process.env.GITHUB_REF = 'refs/heads/main'
      mockExec.mockImplementation(async (_cmd, args, options) => {
        if (
          args &&
          args[0] === 'branch' &&
          args[1] === '--show-current' &&
          options?.listeners?.stdout
        ) {
          options.listeners.stdout(Buffer.from(''))
        }
        return args?.[0] === 'diff' ? 1 : 0
      })

      try {
        await run()
      } finally {
        delete process.env.GITHUB_HEAD_REF
        delete process.env.GITHUB_EVENT_PATH
        delete process.env.GITHUB_REPOSITORY
        rmSync(folder, {recursive: true, force: true})
      }

      expect(mockExec).toHaveBeenCalledWith('git', [
        'push',
        '-u',
        'origin',
        'HEAD:refs/heads/feature-branch'
      ])
    })

    it('should use default bot name when GITHUB_ACTOR is not set', async () => {
      delete process.env.GITHUB_ACTOR

      await run()

      expect(mockExec).toHaveBeenCalledWith('git', [
        'config',
        '--global',
        'user.name',
        'github-actions[bot]'
      ])
      expect(mockExec).toHaveBeenCalledWith('git', [
        'config',
        '--global',
        'user.email',
        'github-actions@users.noreply.github.com'
      ])
    })

    it('should log success message after committing and pushing', async () => {
      await run()

      expect(mockInfo).toHaveBeenCalledWith(
        'File has been successfully committed and pushed'
      )
    })
  })

  describe('dry-run mode', () => {
    it('should not commit even when commit is true', async () => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'commit') return true
        if (name === 'dry-run') return true
        if (name === 'delete') return false
        return false
      })

      await run()

      expect(mockExec).not.toHaveBeenCalled()
    })

    it('should still set outputs', async () => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'dry-run') return true
        if (name === 'delete') return false
        if (name === 'commit') return false
        return false
      })

      await run()

      expect(mockSetOutput).toHaveBeenCalledWith('old-value', expect.anything())
    })
  })

  describe('delete mode', () => {
    it('should delete a key without requiring value', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'name'
        if (name === 'value') return ''
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        return ''
      })
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'delete') return true
        if (name === 'commit') return false
        if (name === 'dry-run') return false
        return false
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(fs.writeFile).toHaveBeenCalled()
    })
  })

  describe('changes input', () => {
    it('should parse and apply multiple changes', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([
            {key: 'name', value: 'new-name'},
            {key: 'version', value: '2.0.0'}
          ])
        return ''
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(fs.writeFile).toHaveBeenCalled()
    })

    it('should set old-value output as JSON for multiple changes', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([
            {key: 'name', value: 'new-name'},
            {key: 'version', value: '2.0.0'}
          ])
        return ''
      })

      await run()

      expect(mockSetOutput).toHaveBeenCalledWith(
        'old-value',
        expect.any(String)
      )
    })

    it('should fail on invalid changes JSON', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes') return 'not valid json'
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("Failed to parse 'changes' input")
      )
    })

    it('should fail when changes is not an array', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes') return '{"key": "name"}'
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("'changes' input must be a JSON array")
      )
    })

    it('should fail when change item is missing key', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes') return JSON.stringify([{value: 'test'}])
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("must have a 'key' property")
      )
    })

    it('should fail when change item is missing value and not deleting', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes') return JSON.stringify([{key: 'name'}])
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("must have a 'value'")
      )
    })

    it('should accept change with delete flag and no value', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([{key: 'name', delete: true}])
        return ''
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
    })

    it('should fail when change has null value and no delete flag', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes') return '[{"key": "name", "value": null}]'
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("must have a 'value'")
      )
    })

    it('should handle empty changes array as no-op', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes') return '[]'
        return ''
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(mockSetOutput).toHaveBeenCalledWith('modified', 'false')
    })

    it('should apply type from changes array', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([{key: 'port', value: '3000', type: 'number'}])
        return ''
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
      const [, written] = (fs.writeFile as jest.Mock).mock.lastCall
      expect(JSON.parse(written).port).toBe(3000)
      expect(mockSetOutput).toHaveBeenCalledWith('new-value', '3000')
    })
  })

  describe('merge mode', () => {
    it('should pass merge flag in single-key mode', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'scripts'
        if (name === 'value') return '{"start": "node ."}'
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        if (name === 'schema') return ''
        return ''
      })
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'merge') return true
        if (name === 'commit') return false
        if (name === 'delete') return false
        if (name === 'dry-run') return false
        return false
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
    })

    it('should fail when merge is true but value is missing', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'scripts'
        if (name === 'value') return ''
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        if (name === 'schema') return ''
        return ''
      })
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'merge') return true
        if (name === 'commit') return false
        if (name === 'delete') return false
        if (name === 'dry-run') return false
        return false
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("'value' input is required for merge")
      )
    })

    it('should accept merge in changes array', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([
            {key: 'scripts', value: '{"start":"node ."}', merge: true}
          ])
        return ''
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
    })

    it('should fail when merge change has no value', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([{key: 'scripts', merge: true}])
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('with merge requires')
      )
    })
  })

  describe('schema input', () => {
    it('should not pass schema when empty', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'name'
        if (name === 'value') return 'test-value'
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        if (name === 'schema') return ''
        return ''
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
    })

    it('should fail when schema file is not found', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'name'
        if (name === 'value') return 'test-value'
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        if (name === 'schema') return 'nonexistent.schema.json'
        return ''
      })
      ;(fs.access as jest.MockedFunction<typeof fs.access>).mockImplementation(
        async (p: any) => {
          if (String(p).includes('schema')) {
            throw new Error('ENOENT')
          }
        }
      )

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('Schema file not found')
      )
    })
  })

  describe('type input in single-key mode', () => {
    it('should pass type to modifyJsonFile', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'port'
        if (name === 'value') return '3000'
        if (name === 'type') return 'number'
        if (name === 'changes') return ''
        return ''
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(fs.writeFile).toHaveBeenCalled()
    })

    it('should fail on invalid type', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'port'
        if (name === 'value') return '3000'
        if (name === 'type') return 'integer'
        if (name === 'changes') return ''
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("Invalid type: 'integer'")
      )
    })
  })

  describe('output', () => {
    it('should set old-value output for single key', async () => {
      await run()

      expect(mockSetOutput).toHaveBeenCalledWith('old-value', 'old')
    })

    it('should set modified output', async () => {
      await run()

      expect(mockSetOutput).toHaveBeenCalledWith('modified', expect.any(String))
    })

    it('should JSON.stringify old-value when it is an object', async () => {
      ;(
        fs.readFile as jest.MockedFunction<typeof fs.readFile>
      ).mockResolvedValue(
        JSON.stringify({scripts: {build: 'tsc', test: 'jest'}}, null, 2)
      )
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'scripts'
        if (name === 'value') return '{"build":"esbuild"}'
        if (name === 'type') return 'json'
        if (name === 'changes') return ''
        return ''
      })

      await run()

      expect(mockSetOutput).toHaveBeenCalledWith(
        'old-value',
        expect.not.stringContaining('[object Object]')
      )
      expect(mockSetOutput).toHaveBeenCalledWith(
        'old-value',
        expect.stringContaining('"build"')
      )
    })
  })

  describe('input validation', () => {
    it('should fail when neither key nor changes is provided', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("Either 'key' or 'changes' input is required")
      )
    })

    it('should fail when value is missing and not deleting', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'name'
        if (name === 'value') return ''
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        return ''
      })
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'delete') return false
        if (name === 'commit') return false
        if (name === 'dry-run') return false
        return false
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("'value' input is required when not deleting")
      )
    })

    it('should accept an empty string value in changes array', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([{key: 'name', value: ''}])
        return ''
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
      expect(mockSetOutput).toHaveBeenCalledWith('new-value', '')
    })

    it('should pass required inputs correctly', async () => {
      await run()

      expect(fs.readFile).toHaveBeenCalled()
      expect(fs.writeFile).toHaveBeenCalled()
    })
  })

  describe('error handling', () => {
    it('should set failed action on error', async () => {
      ;(fs.access as jest.MockedFunction<typeof fs.access>).mockRejectedValue(
        new Error('File not found')
      )

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('File not found')
      )
    })

    it('should handle unknown error types', async () => {
      ;(fs.access as jest.MockedFunction<typeof fs.access>).mockRejectedValue(
        'string error'
      )

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('File not found')
      )
    })

    it('should handle null errors', async () => {
      ;(fs.access as jest.MockedFunction<typeof fs.access>).mockRejectedValue(
        null
      )

      await run()

      expect(mockSetFailed).toHaveBeenCalled()
    })
  })

  describe('commit message', () => {
    beforeEach(() => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'commit') return true
        if (name === 'delete') return false
        if (name === 'dry-run') return false
        return false
      })
      process.env.GITHUB_ACTOR = 'test-user'
      process.env.GITHUB_REF = 'refs/heads/main'
    })

    afterEach(() => {
      delete process.env.GITHUB_ACTOR
      delete process.env.GITHUB_REF
    })

    it('should use multi-change commit message for changes input', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([
            {key: 'name', value: 'a'},
            {key: 'version', value: 'b'}
          ])
        return ''
      })

      await run()

      expect(mockExec).toHaveBeenCalledWith('git', [
        'commit',
        '-m',
        'chore: update test.json with 2 changes',
        '--no-verify',
        '--',
        'test.json'
      ])
    })

    it('should include delete in commit message for single delete', async () => {
      ;(
        fs.readFile as jest.MockedFunction<typeof fs.readFile>
      ).mockResolvedValue(
        JSON.stringify(
          {name: 'old', devDependencies: {jest: '^29.0.0'}},
          null,
          2
        )
      )
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'devDependencies'
        if (name === 'value') return ''
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        return ''
      })
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'commit') return true
        if (name === 'delete') return true
        if (name === 'dry-run') return false
        return false
      })

      await run()

      expect(mockExec).toHaveBeenCalledWith('git', [
        'commit',
        '-m',
        'chore: update test.json (delete devDependencies)',
        '--no-verify',
        '--',
        'test.json'
      ])
    })

    it('should truncate long values in commit message', async () => {
      const longValue = 'a'.repeat(200)
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'name'
        if (name === 'value') return longValue
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        return ''
      })

      await run()

      const commitCall = mockExec.mock.calls.find(c => c[1]?.[0] === 'commit')
      const msg = commitCall?.[1]?.[2] as string
      expect(msg.length).toBeLessThan(120)
      expect(msg).toContain('...')
    })
  })

  describe('signoff', () => {
    beforeEach(() => {
      process.env.GITHUB_ACTOR = 'test-user'
      process.env.GITHUB_REF = 'refs/heads/main'
    })

    afterEach(() => {
      delete process.env.GITHUB_ACTOR
      delete process.env.GITHUB_REF
    })

    it('should add --signoff flag when signoff is true', async () => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'commit') return true
        if (name === 'signoff') return true
        if (name === 'delete') return false
        if (name === 'dry-run') return false
        if (name === 'merge') return false
        if (name === 'create-if-missing') return false
        return false
      })

      await run()

      const commitCall = mockExec.mock.calls.find(c => c[1]?.[0] === 'commit')
      expect(commitCall).toBeDefined()
      expect(commitCall![1]).toContain('--signoff')
    })

    it('should not add --signoff flag when signoff is false', async () => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'commit') return true
        if (name === 'signoff') return false
        if (name === 'delete') return false
        if (name === 'dry-run') return false
        if (name === 'merge') return false
        if (name === 'create-if-missing') return false
        return false
      })

      await run()

      const commitCall = mockExec.mock.calls.find(c => c[1]?.[0] === 'commit')
      expect(commitCall).toBeDefined()
      expect(commitCall![1]).not.toContain('--signoff')
    })

    it('should not signoff without commit', async () => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'commit') return false
        if (name === 'signoff') return true
        if (name === 'delete') return false
        if (name === 'dry-run') return false
        if (name === 'merge') return false
        if (name === 'create-if-missing') return false
        return false
      })

      await run()

      expect(mockExec).not.toHaveBeenCalled()
    })
  })

  describe('new-value output', () => {
    it('should set new-value output for single key', async () => {
      await run()

      expect(mockSetOutput).toHaveBeenCalledWith('new-value', 'test-value')
    })

    it('should set new-value as JSON for multiple changes', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([
            {key: 'name', value: 'new-name'},
            {key: 'version', value: '2.0.0'}
          ])
        return ''
      })

      await run()

      expect(mockSetOutput).toHaveBeenCalledWith(
        'new-value',
        expect.any(String)
      )
      const call = mockSetOutput.mock.calls.find(c => c[0] === 'new-value')
      const parsed = JSON.parse(call![1])
      expect(parsed.name).toBe('new-name')
      expect(parsed.version).toBe('2.0.0')
    })
  })

  describe('conflicting flags', () => {
    it('should fail when delete and merge are both true (single-key)', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'key') return 'scripts'
        if (name === 'value') return '{"a":1}'
        if (name === 'type') return 'string'
        if (name === 'changes') return ''
        if (name === 'schema') return ''
        return ''
      })
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'delete') return true
        if (name === 'merge') return true
        if (name === 'commit') return false
        if (name === 'dry-run') return false
        if (name === 'create-if-missing') return false
        return false
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("'delete' and 'merge' cannot both be true")
      )
    })

    it('should fail when delete and merge are both true (changes)', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes')
          return JSON.stringify([
            {key: 'scripts', value: '{}', delete: true, merge: true}
          ])
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("'delete' and 'merge' cannot both be true")
      )
    })
  })

  describe('changes value type validation', () => {
    it('should fail when change value is a number instead of string', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes') return '[{"key": "port", "value": 3000}]'
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("'value' must be a string")
      )
    })

    it('should fail when change value is a boolean instead of string', async () => {
      mockGetInput.mockImplementation(name => {
        if (name === 'path') return 'test.json'
        if (name === 'changes') return '[{"key": "debug", "value": true}]'
        return ''
      })

      await run()

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining("'value' must be a string")
      )
    })
  })

  describe('create-if-missing', () => {
    it('should pass createIfMissing option through', async () => {
      mockGetBooleanInput.mockImplementation(name => {
        if (name === 'create-if-missing') return true
        if (name === 'commit') return false
        if (name === 'delete') return false
        if (name === 'dry-run') return false
        if (name === 'merge') return false
        return false
      })

      await run()

      expect(mockSetFailed).not.toHaveBeenCalled()
    })
  })
})
