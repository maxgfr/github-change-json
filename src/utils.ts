import * as core from '@actions/core'
import {
  parse,
  parseTree,
  findNodeAtLocation,
  createScanner,
  modify,
  applyEdits,
  SyntaxKind,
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
import {isUtf8} from 'buffer'
import {isDeepStrictEqual} from 'util'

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

/** Writes a decimal number as its digits and the power of ten that follows. */
function toDigits(decimal: string): string | undefined {
  const match = /^[+-]?(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(decimal)
  if (!match || match[1] + match[2] === '') return undefined
  const [, integer, fraction, exponent = '0'] = match
  const digits = (integer + fraction).replace(/^0+/, '')
  const significant = digits.replace(/0+$/, '')
  if (significant === '') return '0'
  const zeros = digits.length - significant.length
  return `${significant}e${Number(exponent) - fraction.length + zeros}`
}

/**
 * Fails when a number cannot be stored as it is written: JavaScript would
 * round it (9007199254740993), or turn it into Infinity (1e400) or zero.
 */
function checkExact(source: string, value: number): void {
  const digits = toDigits(source.trim())
  const isExact =
    digits === undefined // 0x10, 0b1, 0o7
      ? Number.isSafeInteger(value)
      : digits === toDigits(String(value))
  if (!isExact) {
    throw new Error(`Number that cannot be stored exactly: ${source}`)
  }
}

/** JSON.parse, but fails on a number that it would change. */
function parseExactJson(text: string): unknown {
  return JSON.parse(text, ((
    _key: string,
    value: unknown,
    context: {source: string}
  ) => {
    if (typeof value === 'number') checkExact(context.source, value)
    return value
  }) as Parameters<typeof JSON.parse>[1])
}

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
      checkExact(value, num)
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
        return parseExactJson(value)
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e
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

/** Parses JSONC, and fails when it is malformed. */
function parseContent(content: string, description: string): unknown {
  const errors: ParseError[] = []
  const parsed: unknown = parse(content, errors, {allowTrailingComma: true})
  const criticalError = errors.find(
    e => e.error !== ParseErrorCode.InvalidCommentToken
  )
  if (criticalError) {
    throw new Error(
      `Failed to parse ${description}. Parse error at offset ${criticalError.offset}`
    )
  }
  return parsed
}

/**
 * Removes the value at jsonPath. jsonc-parser handles the properties of an
 * object, but breaks the document when it removes an array item, or the only
 * property of an object with a trailing comma.
 */
function removeFromContent(
  content: string,
  jsonPath: (string | number)[],
  formattingOptions: FormattingOptions
): string {
  const root = parseTree(content, undefined, {allowTrailingComma: true})
  const last = jsonPath[jsonPath.length - 1]
  const container = root && findNodeAtLocation(root, jsonPath.slice(0, -1))
  const children = container?.children ?? []
  const isArrayItem = container?.type === 'array' && typeof last === 'number'
  const index = isArrayItem
    ? last
    : children.findIndex(property => property.children?.[0].value === last)
  const node = children[index]

  // Nothing there, whether the key or one of its parents is missing
  if (!container || !node) return content
  if (!isArrayItem && (container.type !== 'object' || children.length > 1)) {
    return applyEdits(
      content,
      modify(content, jsonPath, undefined, {formattingOptions})
    )
  }

  let begin = node.offset
  let end = node.offset + node.length
  if (index < children.length - 1) {
    end = children[index + 1].offset
  } else if (index > 0) {
    // The comma that follows, if any, becomes the one of the previous item
    begin = children[index - 1].offset + children[index - 1].length
  } else {
    begin = container.offset + 1
    const scanner = createScanner(content, true)
    scanner.setPosition(end)
    if (scanner.scan() === SyntaxKind.CommaToken) end = scanner.getPosition()
    const close = container.offset + container.length - 1
    if (content.slice(end, close).trim() === '') end = close
  }
  return content.slice(0, begin) + content.slice(end)
}

/**
 * The document that a change must give: the value set at segments, or removed
 * when it is undefined. An index past the end of an array appends to it.
 */
function changeValue(
  current: unknown,
  segments: (string | number)[],
  value: unknown
): unknown {
  if (segments.length === 0) return value
  const [segment, ...rest] = segments
  if (Array.isArray(current) && typeof segment === 'number') {
    const isRemoval = value === undefined && rest.length === 0
    if (segment < current.length) {
      return isRemoval
        ? current.filter((_, i) => i !== segment)
        : current.map((item, i) =>
            i === segment ? changeValue(item, rest, value) : item
          )
    }
    return value === undefined
      ? current
      : [...current, changeValue(undefined, rest, value)]
  }
  if (typeof segment === 'number') {
    return value === undefined ? current : [changeValue(undefined, rest, value)]
  }
  if (value === undefined && !isPlainObject(current)) return current
  const result: Record<string, unknown> = isPlainObject(current)
    ? {...current}
    : {}
  const changed = changeValue(getNestedValue(result, [segment]), rest, value)
  if (changed === undefined) delete result[segment]
  else result[segment] = changed
  return result
}

/**
 * Checks that the edited text holds the expected document. It does not when a
 * key appears twice in the file: only the last one counts for a JSON reader,
 * and the edit is on the first one.
 */
function checkContent(content: string, expected: unknown, key: string): void {
  const actual = parseContent(content, `the result of the change to '${key}'`)
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(
      `Failed to change '${key}': the file would not have the expected value. Check that no key appears twice in the same object`
    )
  }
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
    return withKnownDraft((await response.json()) as AnySchemaObject)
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

/**
 * The identifiers of the drafts up to 7 use http: with https, Ajv does not know
 * them, and would download the meta-schema.
 */
function withKnownDraft<T extends object>(schema: T): T {
  const {$schema} = schema as {$schema?: unknown}
  return typeof $schema === 'string' &&
    /^https:\/\/json-schema\.org\/draft-0\d\//.test($schema)
    ? {...schema, $schema: $schema.replace('https:', 'http:')}
    : schema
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
  const data = parseContent(content, 'the content to validate')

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
      schema = withKnownDraft(JSON.parse(schemaContent) as object)
    } catch {
      throw new Error(`Invalid JSON in schema file: ${schemaPath}`)
    }
  }

  const declaredDraft = (schema as {$schema?: unknown}).$schema
  const draft = typeof declaredDraft === 'string' ? declaredDraft : ''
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

function isInside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file)
  return !/^\.\.($|[\\/])/.test(relative) && !path.isAbsolute(relative)
}

/** The file behind the links of a path, also when it does not exist yet. */
async function followLinks(filePath: string): Promise<string> {
  try {
    return await fs.realpath(filePath)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const folder = await followLinks(path.dirname(filePath))
  try {
    const link = await fs.readlink(path.join(folder, path.basename(filePath)))
    return await followLinks(path.resolve(folder, link))
  } catch (e) {
    const {code} = e as NodeJS.ErrnoException
    if (code !== 'ENOENT' && code !== 'EINVAL') throw e
  }
  return path.join(folder, path.basename(filePath))
}

/**
 * Finds the file to change. The content of the workspace must not choose a file
 * outside of it: a link that leads out is refused, and so is `../`. An absolute
 * path is a choice of the workflow.
 */
async function resolveFile(fileName: string): Promise<string> {
  const workspace = process.cwd()
  const filePath = path.resolve(workspace, fileName)
  if (!isInside(workspace, filePath)) {
    if (path.isAbsolute(fileName)) return filePath
    throw new Error(`Path outside of the workspace: ${fileName}`)
  }
  const target = await followLinks(filePath)
  if (!isInside(await fs.realpath(workspace), target)) {
    throw new Error(
      `Path outside of the workspace, through a symbolic link: ${fileName}`
    )
  }
  return target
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
  const filePath = await resolveFile(fileName)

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
    // Bytes that are not UTF-8 would be written back as replacement characters
    if (rawContent.includes('\ufffd') && !isUtf8(await fs.readFile(filePath))) {
      throw new Error(
        `${filePath} is not encoded in UTF-8: changing it would corrupt it, convert it first`
      )
    }
  } else if (options?.createIfMissing) {
    // Only written at the end: a dry run or a schema failure creates nothing
    core.info(`File not found, creating: ${filePath}`)
    rawContent = '{}\n'
  } else {
    throw new Error(`File not found: ${filePath}`)
  }
  const bom = rawContent.startsWith('\ufeff') ? '\ufeff' : ''
  const content = rawContent.slice(bom.length)

  let currentDoc = parseContent(content, `JSON file: ${filePath}`)

  if (properties.length === 0) {
    return {results: [], modified: false}
  }

  const formattingOptions = detectFormatting(content)
  const results: ModifyResult[] = []
  let modifiedContent = content

  for (const prop of properties) {
    const jsonPath = keyToPath(prop.key)
    const oldValue = getNestedValue(currentDoc, jsonPath)

    if (prop.delete) {
      core.info(`Deleting ${prop.key}`)
      try {
        modifiedContent = removeFromContent(
          modifiedContent,
          jsonPath,
          formattingOptions
        )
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
        mergeValue = parseExactJson(prop.value)
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e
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
      const valuePart = options?.dryRun ? '' : ` = ${prop.value}`
      core.info(
        `Setting ${prop.key}${valuePart}${prop.type && prop.type !== 'string' ? ` (${prop.type})` : ''}`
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

    const {newValue} = results[results.length - 1]
    currentDoc = changeValue(
      currentDoc,
      jsonPath,
      // As JSON stores it: -0 becomes 0
      newValue === undefined ? undefined : JSON.parse(JSON.stringify(newValue))
    )
    checkContent(modifiedContent, currentDoc, prop.key)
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
      // Not the content: the file can hold values that are nobody's business
      core.info(
        `[Dry run] Changed keys: ${properties.map(({key}) => key).join(', ')}`
      )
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
