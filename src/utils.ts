import * as core from '@actions/core'
import {
  parse,
  modify,
  applyEdits,
  ParseErrorCode,
  type FormattingOptions,
  type ParseError
} from 'jsonc-parser'
import Ajv, {type AnySchemaObject, type ValidateFunction} from 'ajv'
import Ajv2019 from 'ajv/dist/2019'
import Ajv2020 from 'ajv/dist/2020'
import Ajv04 from 'ajv-draft-04'
import draft6MetaSchema from 'ajv/dist/refs/json-schema-draft-06.json'
import fs from 'fs/promises'
import path from 'path'

export interface ModifyProperty {
  key: string
  value?: string
  type?: 'string' | 'number' | 'boolean' | 'json'
  delete?: boolean
  merge?: boolean
}

export interface ModifyResult {
  key: string
  oldValue: unknown
  newValue: unknown
}

export interface ModifyFileResult {
  results: ModifyResult[]
  modified: boolean
}

export interface ModifyOptions {
  dryRun?: boolean
  schema?: string
  createIfMissing?: boolean
}

const VALID_TYPES = ['string', 'number', 'boolean', 'json'] as const

const SCHEMA_FETCH_TIMEOUT_MS = 30_000

/**
 * Parses a string value into the appropriate type.
 */
export function parseValue(value: string, type?: string): unknown {
  if (type && !VALID_TYPES.includes(type as (typeof VALID_TYPES)[number])) {
    throw new Error(
      `Invalid type: '${type}'. Expected one of: ${VALID_TYPES.join(', ')}`
    )
  }
  switch (type) {
    case 'number': {
      if (value.trim() === '') throw new Error(`Invalid number value: ${value}`)
      const num = Number(value)
      if (!isFinite(num)) throw new Error(`Invalid number value: ${value}`)
      return num
    }
    case 'boolean':
      if (value === 'true') return true
      if (value === 'false') return false
      throw new Error(
        `Invalid boolean value: ${value}. Expected 'true' or 'false'`
      )
    case 'json':
      try {
        return JSON.parse(value)
      } catch {
        throw new Error(`Invalid JSON value: ${value}`)
      }
    case 'string':
    default:
      return value
  }
}

/**
 * Converts a dot-notation key to a JSON path array.
 * Supports escaping dots with backslash: "my\\.key" → ["my.key"]
 * Purely numeric segments are treated as array indices.
 */
export function keyToPath(key: string): (string | number)[] {
  const rawSegments: string[] = []
  let current = ''
  for (let i = 0; i < key.length; i++) {
    if (key[i] === '\\' && i + 1 < key.length && key[i + 1] === '.') {
      current += '.'
      i++
    } else if (key[i] === '.') {
      rawSegments.push(current)
      current = ''
    } else {
      current += key[i]
    }
  }
  rawSegments.push(current)

  return rawSegments.map(s => (/^\d+$/.test(s) ? parseInt(s, 10) : s))
}

/**
 * Gets a nested value from an object/array using a path array.
 */
function getNestedValue(obj: unknown, segments: (string | number)[]): unknown {
  let current: unknown = obj
  for (const segment of segments) {
    if (
      current === undefined ||
      current === null ||
      typeof current !== 'object' ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return undefined
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    current = (current as any)[segment]
  }
  return current
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Deep merges source into target. Objects are recursively merged,
 * arrays and primitives from source overwrite target.
 */
export function deepMerge(target: unknown, source: unknown): unknown {
  if (isPlainObject(target) && isPlainObject(source)) {
    const result: Record<string, unknown> = {...target}
    for (const [key, value] of Object.entries(source)) {
      result[key] = deepMerge(getNestedValue(target, [key]), value)
    }
    return result
  }
  return source
}

/**
 * Merges source into the value at jsonPath by editing only the properties
 * that are set, so the comments and formatting around them are kept.
 */
function mergeIntoContent(
  content: string,
  jsonPath: (string | number)[],
  target: unknown,
  source: unknown,
  formattingOptions: FormattingOptions
): string {
  if (isPlainObject(target) && isPlainObject(source)) {
    return Object.entries(source).reduce(
      (merged, [key, value]) =>
        mergeIntoContent(
          merged,
          [...jsonPath, key],
          getNestedValue(target, [key]),
          value,
          formattingOptions
        ),
      content
    )
  }
  return applyEdits(
    content,
    modify(content, jsonPath, source, {formattingOptions})
  )
}

async function fetchSchema(url: string): Promise<AnySchemaObject> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), SCHEMA_FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, {signal: controller.signal})
    if (!response.ok) {
      throw new Error(
        `Failed to fetch schema from ${url}: ${response.statusText}`
      )
    }
    return (await response.json()) as AnySchemaObject
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') {
      throw new Error(
        `Schema fetch timed out after ${SCHEMA_FETCH_TIMEOUT_MS / 1000}s: ${url}`
      )
    }
    throw e
  } finally {
    clearTimeout(timeout)
  }
}

const OLD_DRAFT = /^https?:\/\/json-schema\.org\/draft-0[0-4]\//

/**
 * Loads the schemas that Ajv does not know, each of them once. A meta-schema
 * describes itself: Ajv would ask for one it cannot use again and again, forever.
 */
function schemaLoader(): (url: string) => Promise<AnySchemaObject> {
  const loaded = new Set<string>()
  return async url => {
    if (OLD_DRAFT.test(url) || loaded.has(url)) {
      throw new Error(
        `${url} is not supported, or cannot be combined with the draft of the main schema`
      )
    }
    loaded.add(url)
    return fetchSchema(url)
  }
}

/**
 * Validates JSON content against a JSON Schema.
 * @param content - The JSON/JSONC content string to validate
 * @param schemaSource - Path to a local schema file or a URL
 */
export async function validateJsonSchema(
  content: string,
  schemaSource: string
): Promise<void> {
  const data = parse(content, undefined, {allowTrailingComma: true})

  let schema: object
  if (/^https?:\/\//.test(schemaSource)) {
    schema = await fetchSchema(schemaSource)
  } else {
    const schemaPath = path.resolve(process.cwd(), schemaSource)
    try {
      await fs.access(schemaPath)
    } catch {
      throw new Error(`Schema file not found: ${schemaPath}`)
    }
    const schemaContent = await fs.readFile(schemaPath, 'utf8')
    try {
      schema = JSON.parse(schemaContent)
    } catch {
      throw new Error(`Invalid JSON in schema file: ${schemaPath}`)
    }
  }

  const declaredDraft = (schema as {$schema?: unknown}).$schema
  const draft = typeof declaredDraft === 'string' ? declaredDraft : ''
  // The identifiers of these drafts use http: with https, Ajv does not know them.
  if (/^https:\/\/json-schema\.org\/draft-0\d\//.test(draft)) {
    schema = {...schema, $schema: draft.replace('https:', 'http:')}
  }
  // User-provided schemas must validate per the JSON Schema spec, not per
  // Ajv's opinionated strict mode (which rejects e.g. unbound prefixItems).
  const ajvOptions = {
    allErrors: true,
    strict: false,
    loadSchema: schemaLoader()
  }
  const ajv = draft.includes('2020-12')
    ? new Ajv2020(ajvOptions)
    : draft.includes('2019-09')
      ? new Ajv2019(ajvOptions)
      : draft.includes('draft-04')
        ? new Ajv04(ajvOptions)
        : new Ajv(ajvOptions).addMetaSchema(draft6MetaSchema)
  let validate: ValidateFunction
  try {
    validate = await ajv.compileAsync(schema)
  } catch (e) {
    throw new Error(
      `Invalid JSON Schema: ${e instanceof Error ? e.message : String(e)}`
    )
  }

  if (!validate(data)) {
    const errors = validate
      .errors!.map(e => `  - ${e.instancePath || '/'}: ${e.message}`)
      .join('\n')
    throw new Error(`Schema validation failed:\n${errors}`)
  }
}

/**
 * Detects the formatting options (indentation, line endings) from file content.
 */
export function detectFormatting(content: string): FormattingOptions {
  const match =
    content.match(/^([ \t]+)"/m) ?? content.match(/^([ \t]+)[\w[{-]/m)
  let tabSize = 2
  let insertSpaces = true

  if (match) {
    const indent = match[1]
    if (indent.includes('\t')) {
      insertSpaces = false
      tabSize = 1
    } else {
      tabSize = indent.length
      insertSpaces = true
    }
  }

  return {
    tabSize,
    insertSpaces,
    eol: content.includes('\r\n') ? '\r\n' : '\n'
  }
}

/**
 * Modifies a JSON or JSONC file with the given properties.
 * Preserves comments, formatting, indentation, and trailing newlines.
 */
export async function modifyJsonFile(
  fileName: string,
  properties: ModifyProperty[],
  options?: ModifyOptions
): Promise<ModifyFileResult> {
  const filePath = path.resolve(process.cwd(), fileName)

  let fileExists = true
  try {
    await fs.access(filePath)
  } catch {
    fileExists = false
  }

  let rawContent: string
  if (fileExists) {
    core.info(`Reading file: ${filePath}`)
    rawContent = await fs.readFile(filePath, 'utf8')
  } else if (options?.createIfMissing) {
    // Only written at the end: a dry run or a schema failure creates nothing
    core.info(`File not found, creating: ${filePath}`)
    rawContent = '{}\n'
  } else {
    throw new Error(`File not found: ${filePath}`)
  }
  const bom = rawContent.startsWith('\ufeff') ? '\ufeff' : ''
  const content = rawContent.slice(bom.length)

  const errors: ParseError[] = []
  const parsed = parse(content, errors, {allowTrailingComma: true})

  const criticalErrors = errors.filter(
    e => e.error !== ParseErrorCode.InvalidCommentToken
  )
  if (criticalErrors.length > 0) {
    throw new Error(
      `Failed to parse JSON file: ${filePath}. Parse error at offset ${criticalErrors[0].offset}`
    )
  }

  if (properties.length === 0) {
    return {results: [], modified: false}
  }

  const formattingOptions = detectFormatting(content)
  const results: ModifyResult[] = []
  let modifiedContent = content

  for (const prop of properties) {
    const jsonPath = keyToPath(prop.key)
    const currentDoc: unknown =
      modifiedContent === content
        ? parsed
        : parse(modifiedContent, undefined, {allowTrailingComma: true})
    const oldValue = getNestedValue(currentDoc, jsonPath)

    if (prop.delete) {
      core.info(`Deleting ${prop.key}`)
      try {
        const edits = modify(modifiedContent, jsonPath, undefined, {
          formattingOptions
        })
        modifiedContent = applyEdits(modifiedContent, edits)
      } catch (e) {
        throw new Error(
          `Failed to delete '${prop.key}': ${e instanceof Error ? e.message : String(e)}`
        )
      }
      results.push({key: prop.key, oldValue, newValue: undefined})
    } else if (prop.merge) {
      if (prop.value === undefined) {
        throw new Error(`Value is required for merge on key: ${prop.key}`)
      }
      let mergeValue: unknown
      try {
        mergeValue = JSON.parse(prop.value)
      } catch {
        throw new Error(
          `Merge requires a valid JSON value for key: ${prop.key}`
        )
      }
      if (
        typeof mergeValue !== 'object' ||
        mergeValue === null ||
        Array.isArray(mergeValue)
      ) {
        throw new Error(
          `Merge requires a JSON object value for key: ${prop.key}`
        )
      }
      core.info(`Merging into ${prop.key}`)
      const merged = deepMerge(oldValue, mergeValue)
      try {
        modifiedContent = mergeIntoContent(
          modifiedContent,
          jsonPath,
          oldValue,
          mergeValue,
          formattingOptions
        )
      } catch (e) {
        throw new Error(
          `Failed to merge '${prop.key}': ${e instanceof Error ? e.message : String(e)}`
        )
      }
      results.push({key: prop.key, oldValue, newValue: merged})
    } else {
      if (prop.value === undefined) {
        throw new Error(`Value is required for key: ${prop.key}`)
      }
      const newValue = parseValue(prop.value, prop.type)
      core.info(
        `Setting ${prop.key} = ${prop.value}${prop.type && prop.type !== 'string' ? ` (${prop.type})` : ''}`
      )
      try {
        const edits = modify(modifiedContent, jsonPath, newValue, {
          formattingOptions
        })
        modifiedContent = applyEdits(modifiedContent, edits)
      } catch (e) {
        throw new Error(
          `Failed to set '${prop.key}': ${e instanceof Error ? e.message : String(e)}`
        )
      }
      results.push({key: prop.key, oldValue, newValue})
    }
  }

  const modified = !fileExists || content !== modifiedContent

  // Schema validation (before writing)
  if (options?.schema) {
    core.info(`Validating against schema: ${options.schema}`)
    await validateJsonSchema(modifiedContent, options.schema)
    core.info('Schema validation passed')
  }

  if (options?.dryRun) {
    core.info(`[Dry run] Would update ${fileName}`)
    if (modified) {
      core.info(`[Dry run] New content:\n${modifiedContent}`)
    } else {
      core.info(`[Dry run] No changes detected`)
    }
  } else if (modified) {
    if (!fileExists) {
      await fs.mkdir(path.dirname(filePath), {recursive: true})
    }
    await fs.writeFile(filePath, bom + modifiedContent, 'utf8')
    core.info(`Successfully updated ${fileName}`)
  } else {
    core.info(`No changes needed for ${fileName}`)
  }

  return {results, modified}
}
