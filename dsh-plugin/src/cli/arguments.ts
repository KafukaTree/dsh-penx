import { parseArgs, type ParseArgsConfig } from 'node:util'

export interface Option {
  type: 'boolean' | 'string' | 'integer' | 'number'
  description?: string
  required?: boolean
  multiple?: boolean
  metavar?: string
  nonnegative?: boolean
  default?: string
}

export interface Command {
  description: string
  positional?: readonly string[]
  options?: Record<string, Option>
  run(args: Arguments): Promise<number | void> | number | void
}

type Value = string | boolean | (string | boolean)[] | undefined

export class UsageError extends Error {}

export class Arguments {
  constructor(
    readonly positionals: readonly string[],
    private readonly values: Record<string, Value>,
  ) {}

  positional(index = 0): string {
    return this.positionals[index]!
  }

  flag(name: string): boolean {
    return this.values[name] === true
  }

  text(name: string): string | undefined {
    return this.values[name] as string | undefined
  }

  required(name: string): string {
    return this.text(name)!
  }

  texts(name: string): string[] {
    return this.values[name] as string[] | undefined ?? []
  }

  number(name: string): number | undefined {
    const value = this.text(name)
    return value === undefined ? undefined : Number(value)
  }
}

const helpOption: Option = { type: 'boolean', description: 'show this help message and exit' }

function commandUsage(program: string, command: Command): string {
  const positionals = command.positional?.map(name => name.endsWith('?') ? `[${name.slice(0, -1)}]` : name) ?? []
  const flags = Object.entries(command.options ?? {}).map(([name, option]) => {
    const label = `--${name}` + (option.type === 'boolean' ? '' : ` ${option.metavar ?? name.toUpperCase().replaceAll('-', '_')}`)
    return option.required ? label : `[${label}]`
  })
  return `usage: ${[program, '[-h]', ...positionals, ...flags].join(' ')}`
}

export function commandHelp(program: string, command: Command): string {
  const rows = Object.entries({ help: helpOption, ...command.options }).map(([name, option]) => {
    const optionName = name === 'help' ? '-h, --help' : `--${name}`
    return `  ${optionName.padEnd(22)}${option.description ?? ''}`.trimEnd()
  })
  return `${commandUsage(program, command)}\n\n${command.description}\n\noptions:\n${rows.join('\n')}`
}

function normalizeOptions(argv: string[], options: Record<string, Option>): string[] {
  const normalized: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (token === '--') {
      normalized.push(...argv.slice(index))
      break
    }
    const match = /^--([^=]+)(=.*)?$/u.exec(token)
    if (!match) {
      normalized.push(token)
      continue
    }
    const [, input, inline = ''] = match
    const matches = Object.hasOwn(options, input!) ? [input!] : Object.keys(options).filter(key => key.startsWith(input!))
    if (matches.length > 1) throw new UsageError(`ambiguous option: --${input} could match ${matches.map(key => `--${key}`).join(', ')}`)
    const name = matches[0] ?? input!
    const kind = options[name]?.type
    const next = argv[index + 1]
    // Node's parser requires a numeric value starting with '-' to be inline.
    if (!inline && (kind === 'integer' || kind === 'number') && next && /^-(\d|\.\d)/u.test(next)) {
      normalized.push(`--${name}=${next}`)
      index += 1
    } else {
      normalized.push(`--${name}${inline}`)
    }
  }
  return normalized
}

function validate(name: string, option: Option, value: Value): void {
  if (value === undefined) {
    if (option.required) throw new UsageError(`the following arguments are required: --${name}`)
    return
  }
  if (typeof value !== 'string') return
  if (option.type === 'integer' || option.type === 'number') {
    const integer = option.type === 'integer'
    const valid = integer ? /^[+-]?\d+$/u.test(value) && Number.isSafeInteger(Number(value))
      : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value) && Number.isFinite(Number(value))
    if (!valid) throw new UsageError(`argument --${name}: invalid ${integer ? 'int' : 'float'} value: ${JSON.stringify(value)}`)
    if (option.nonnegative && Number(value) < 0) throw new UsageError(`argument --${name}: must be at least 0`)
  }
}

export function parseCommand(program: string, command: Command, argv: string[]): Arguments | undefined {
  const options = { help: helpOption, ...command.options }
  const config: NonNullable<ParseArgsConfig['options']> = Object.fromEntries(Object.entries(options).map(([name, option]) => [
    name,
    { type: option.type === 'boolean' ? 'boolean' : 'string', ...(option.multiple && { multiple: true }),
      ...(option.default !== undefined && { default: option.default }) },
  ]))
  config.help!.short = 'h'
  let parsed: { positionals: string[]; values: Record<string, Value> }
  try {
    parsed = parseArgs({ args: normalizeOptions(argv, options), options: config, allowPositionals: true, strict: true })
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
  const { positionals, values } = parsed
  if (values.help) return undefined
  const positionNames = command.positional ?? []
  const required = positionNames.filter(name => !name.endsWith('?'))
  if (positionals.length < required.length) {
    throw new UsageError(`the following arguments are required: ${required.slice(positionals.length).join(', ')}`)
  }
  if (positionals.length > positionNames.length) {
    throw new UsageError(`unrecognized arguments: ${positionals.slice(positionNames.length).join(' ')}`)
  }
  for (const [name, option] of Object.entries(options)) validate(name, option, values[name])
  return new Arguments(positionals, values)
}

export function failureUsage(program: string, command: Command, error: UsageError): number {
  console.error(`${commandUsage(program, command)}\n${program}: error: ${error.message}`)
  return 2
}
