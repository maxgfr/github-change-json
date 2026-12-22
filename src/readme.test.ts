/// <reference types="@types/jest" />

import {execFileSync} from 'child_process'
import {readFileSync} from 'fs'
import {join} from 'path'
import {parse} from 'yaml'

const root = join(__dirname, '..')
const readme = readFileSync(join(root, 'README.md'), 'utf8')
const action = parse(readFileSync(join(root, 'action.yml'), 'utf8')) as {
  inputs: Record<string, {required?: boolean}>
  outputs: Record<string, unknown>
}

interface WorkflowStep {
  id?: string
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}

const blocks = [...readme.matchAll(/^```ya?ml\n([\s\S]*?)^```$/gm)].map(
  match => match[1]
)

function stepsOf(block: string): WorkflowStep[] {
  const document = parse(block) as
    WorkflowStep[] | {jobs: Record<string, {steps: WorkflowStep[]}>}
  return Array.isArray(document)
    ? document
    : Object.values(document.jobs).flatMap(job => job.steps)
}

describe('README examples', () => {
  it('should be found', () => {
    expect(blocks.length).toBe((readme.match(/^```ya?ml$/gm) ?? []).length)
    expect(blocks.length).toBeGreaterThanOrEqual(12)
  })

  describe.each(blocks.map((block, i) => [i + 1, block] as const))(
    'example %i',
    (_, block) => {
      it('should be valid YAML with steps', () => {
        expect(stepsOf(block).length).toBeGreaterThan(0)
      })

      it('should only use inputs and outputs that exist', () => {
        const steps = stepsOf(block)
        for (const step of steps) {
          if (!step.uses?.startsWith('maxgfr/github-change-json@')) {
            continue
          }
          const given = Object.keys(step.with ?? {})
          expect(Object.keys(action.inputs)).toEqual(
            expect.arrayContaining(given)
          )
          expect(given).toEqual(expect.arrayContaining(['path']))
        }
        const ids = steps.map(step => step.id)
        for (const [, id, output] of block.matchAll(
          /steps\.(\w+)\.outputs\.([\w-]+)/g
        )) {
          expect(ids).toContain(id)
          expect(Object.keys(action.outputs)).toContain(output)
        }
      })

      it('should not paste an expression into a shell script', () => {
        for (const step of stepsOf(block)) {
          expect(step.run ?? '').not.toContain('${{')
        }
      })

      it('should print any output as it is', () => {
        const value = `O'Brien "v$1" $(exit 3) \\n \`exit 4\``
        for (const {run, env = {}} of stepsOf(block)) {
          const names = Object.keys(env)
          if (!run || names.length === 0) continue
          const printed = execFileSync('bash', ['-e', '-c', run], {
            encoding: 'utf8',
            env: {
              PATH: process.env.PATH,
              ...Object.fromEntries(names.map(name => [name, value]))
            }
          })
          expect(printed.split(value)).toHaveLength(names.length + 1)
        }
      })
    }
  )
})
