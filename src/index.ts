/**
 * dsh-playwright-native — registers the installed Playwright CLI as a single
 * passthrough DSH tool.
 *
 * This is intentionally NOT a semantic wrapper: there is exactly one tool,
 * named `playwright`, and its `args` are forwarded verbatim (in order) to the
 * native `playwright` binary through the harness shell executor (`ctx.shell`).
 * The agent therefore drives the real command line — `playwright test ...`,
 * `playwright install ...`, `playwright show-report`, `playwright --version`,
 * etc. — instead of pre-curated sub-tools with their own option mapping.
 */
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  defineTool,
  type ToolResultView,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { parseExitStatus, type ShellRunResult } from '@deepseek-ai/dsh-shell'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  ESCALATION_TARGETS,
  approveEscalation,
  escalationHintMarker,
  sandboxDenialMarker,
  validateEscalationArgs,
  type SandboxExecutionPolicy,
  type SandboxMode,
} from '@deepseek-ai/dsh-sandbox'
// Type-only: pulls the Context.sandboxPolicy augmentation; zero runtime cost.
import type {} from '@deepseek-ai/dsh-sandbox-policy'
// Type-only: pulls the Context.approval augmentation; zero runtime cost.
import type {} from '@deepseek-ai/dsh-user-approval'

export const name = 'playwright-native'
export const inject = ['tools', 'shell', 'systemPrompt']

export interface Config {
  /** Base command (argv[0]) forwarded to the shell; default `playwright`. */
  command: string
  /** Default per-run timeout for the foreground call, in milliseconds. */
  timeoutMs: number
}

export const Config = z.object({
  command: z.string().default('playwright'),
  timeoutMs: z.number().default(600_000),
})

/** Safe bare-token characters never need quoting in either bash or pwsh. */
const SAFE_TOKEN = /^[A-Za-z0-9_./:=+@,-]+$/

/** Shell kind of the mounted executor, used to pick the quoting dialect. */
function shellKind(ctx: Context): 'pwsh' | 'bash' {
  return /pwsh/i.test(ctx.shell.constructor.name) ? 'pwsh' : 'bash'
}

/** Quote one argument as a single safe shell token in the mounted dialect. */
function quoteFor(value: string, kind: 'pwsh' | 'bash'): string {
  if (value.length === 0) return "''"
  if (SAFE_TOKEN.test(value)) return value
  const body = kind === 'pwsh' ? value.replace(/'/g, "''") : value.replace(/'/g, `'\\''`)
  return `'${body}'`
}

/**
 * Resolve the workdir for one call: a relative path resolves against the
 * calling agent's session cwd; an absolute path passes through; absent falls
 * back to the session cwd.
 */
function resolveWorkdir(modelWorkdir: string | undefined, exec: ToolRunContext): string | undefined {
  const headerCwd = exec.agent?.session.header.cwd
  if (modelWorkdir === undefined) return headerCwd
  if (headerCwd !== undefined && !isAbsolute(modelWorkdir)) return resolve(headerCwd, modelWorkdir)
  return modelWorkdir
}

/** The canonical lossless value the tool returns. */
interface RunValue {
  command: string
  workdir: string
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  aborted: boolean
  timeoutMs: number
  stdout: string
  stderr: string
  truncated: boolean
  sandboxMode?: SandboxMode
  sandboxDenied?: boolean
}

function canonicalRun(result: ShellRunResult, workdir: string, command: string): RunValue {
  return {
    command,
    workdir,
    exitCode: result.exitCode,
    signal: result.signal ?? null,
    timedOut: result.timedOut,
    aborted: result.aborted,
    timeoutMs: result.timeoutMs,
    stdout: result.stdout.text,
    stderr: result.stderr.text,
    truncated: result.stdout.truncated || result.stderr.truncated,
    ...(result.sandbox !== undefined
      ? { sandboxMode: result.sandbox.mode, sandboxDenied: result.sandbox.denied }
      : {}),
  }
}

/** Model-facing rendering: stdout, then stderr, then status markers. */
function renderRun(
  value: {
    command: string
    workdir: string
    exitCode: number | null
    signal: string | null
    timedOut: boolean
    aborted: boolean
    timeoutMs: number
    stdout: string
    stderr: string
    truncated: boolean
    sandboxMode?: string
    sandboxDenied?: boolean
  },
  escalationModes: readonly SandboxMode[] = [],
): string {
  let body = value.stdout
  if (value.stderr.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${value.stderr}`
  }
  if (body.length === 0) body = '(no output)'
  const markers: string[] = []
  if (value.sandboxDenied) {
    markers.push(sandboxDenialMarker((value.sandboxMode as SandboxMode | undefined) ?? 'read-only'))
    if (escalationModes.length > 0) markers.push(escalationHintMarker('command'))
  }
  if (value.timedOut) markers.push(`[timed out after ${value.timeoutMs}ms]`)
  if (value.signal !== null) markers.push(`[killed by signal: ${value.signal}]`)
  else if (value.exitCode !== 0) markers.push(`[exit code: ${value.exitCode}]`)
  if (markers.length === 0) return body
  if (!body.endsWith('\n')) body += '\n'
  return body + markers.join('\n')
}

const textBlock = (text: string): ContentBlock[] => [{ type: 'text', text }]

const workdirParam = {
  type: 'string',
  description:
    'Working directory (default: the session workspace; a relative path is resolved against it).',
} as const

/** Output schema (supported JSON Schema subset) shared by the tool. */
const runSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    command: { type: 'string', required: true },
    workdir: { type: 'string', required: true },
    exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
    signal: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
    timedOut: { type: 'boolean', required: true },
    aborted: { type: 'boolean', required: true },
    timeoutMs: { type: 'number', required: true },
    stdout: { type: 'string', required: true },
    stderr: { type: 'string', required: true },
    truncated: { type: 'boolean', required: true },
    sandboxMode: { type: 'string' },
    sandboxDenied: { type: 'boolean' },
  },
} as const

/** Present the completed call as a terminal card with an exit-status pill. */
function presentRunResult(_args: unknown, result: { content: ContentBlock[]; isError: boolean }): ToolResultView | undefined {
  const block = result.content.length === 1 ? result.content[0] : undefined
  if (block === undefined || block.type !== 'text') return undefined
  const raw = block.text
  if (result.isError) {
    return {
      card: 'generic',
      content: [{ type: 'text', text: `\`\`\`console\n${raw.replace(/\n+$/, '')}\n\`\`\`` }],
    }
  }
  const { body, ...exit } = parseExitStatus(raw)
  return { card: 'terminal', output: body, ...exit }
}

export function apply(ctx: Context, config: Config): void {
  const kind = shellKind(ctx)
  const quote = (value: string): string => quoteFor(value, kind)

  // Escalation ladder and per-session sandbox policy resolution, mirroring the
  // official shell tools: escalation fields are advertised only when the
  // mounted executor confines, and each call resolves the session's standing
  // policy (its cwd is the workspace boundary) before anything executes.
  const defaultMode = ctx.shell.sandboxMode
  const escalationModes = defaultMode === void 0 ? [] : ESCALATION_TARGETS
  const sandboxPolicy = defaultMode === void 0 ? void 0 : ctx.get('sandboxPolicy')
  if (defaultMode !== void 0 && sandboxPolicy === void 0) {
    throw new Error('playwright-native: the mounted shell executor confines but ctx.sandboxPolicy is missing')
  }
  const resolveSandboxPolicy = (exec: ToolRunContext): SandboxExecutionPolicy | undefined =>
    sandboxPolicy?.resolve(exec.agent === void 0 ? {} : { session: exec.agent.session })

  const approveEscalation_ = (
    mode: string,
    justification: string,
    exec: ToolRunContext,
    standingPolicy: NonNullable<ReturnType<typeof resolveSandboxPolicy>>,
  ) => {
    if (escalationModes.length === 0) {
      throw new Error('sandbox_permissions is not available in this composition (no sandboxing executor to escalate)')
    }
    return approveEscalation(
      {
        requestedMode: mode,
        justification,
        effectiveMode: standingPolicy.mode,
        subject: 'command',
      },
      {
        approver: ctx.get('approval'),
        agent: exec.agent,
        callId: exec.callId,
        toolName: 'playwright',
        signal: exec.signal,
      },
    )
  }

  /** Run one foreground CLI call through the shell executor. */
  const run = async (
    exec: ToolRunContext,
    argv: string[],
    options: { workdir?: string; timeoutMs?: number; escalation?: { sandboxPermissions?: string; justification?: string } },
  ): Promise<RunValue> => {
    if (options.escalation !== undefined) {
      validateEscalationArgs(options.escalation.sandboxPermissions, options.escalation.justification)
    }
    const workdir = resolveWorkdir(options.workdir, exec)
    const command = argv.map((arg) => quote(arg)).join(' ')
    const standingPolicy = resolveSandboxPolicy(exec)
    let policy: SandboxExecutionPolicy | undefined = standingPolicy
    if (
      options.escalation !== undefined &&
      options.escalation.sandboxPermissions !== undefined &&
      options.escalation.justification !== undefined
    ) {
      if (escalationModes.length === 0) {
        throw new Error('sandbox_permissions is not available in this composition (no sandboxing executor to escalate)')
      }
      if (standingPolicy === undefined) {
        throw new Error('playwright-native: sandbox escalation requested but no standing policy resolves for this call')
      }
      const approvedMode = await approveEscalation_(
        options.escalation.sandboxPermissions,
        options.escalation.justification,
        exec,
        standingPolicy,
      )
      policy = { ...standingPolicy, mode: approvedMode }
    }
    const spec = ctx.shell.resolve({
      command,
      workdir,
      timeoutMs: options.timeoutMs ?? config.timeoutMs,
      signal: exec.signal,
      ...(policy !== void 0 ? { sandboxPolicy: policy } : {}),
    })
    const result = await ctx.shell.run(spec)
    return canonicalRun(result, spec.workdir, command)
  }

  const escalationFields = {
    sandbox_permissions: {
      type: 'string',
      enum: [...ESCALATION_TARGETS],
      description:
        'The wider sandbox mode this command needs. Only valid as a one-shot retry of a command the sandbox just denied (e.g. a Playwright worker spawn or browser download the file sandbox blocked); requires justification and user approval.',
    },
    justification: {
      type: 'string',
      description:
        'Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access.',
    },
  } as const

  const escalationOf = (args: { sandbox_permissions?: string; justification?: string }) =>
    args.sandbox_permissions !== undefined || args.justification !== undefined
      ? { sandboxPermissions: args.sandbox_permissions, justification: args.justification }
      : undefined

  ctx.systemPrompt.section({
    name: 'tool:playwright',
    order: 106,
    text: 'The `playwright` tool runs the native Playwright CLI installed on this machine. Pass the exact CLI arguments in `args`, in order (e.g. ["test", "tests/login.spec.ts", "--reporter", "html"]). Always check the [exit code: N] and [sandbox: file access denied ...] markers on the result before deciding the next step.',
  })

  ctx.tools.register(
    defineTool({
      name: 'playwright',
      description:
        'Run the native Playwright CLI (the `playwright` command installed on this machine) with the exact arguments you would type on the command line. Use it for `--version`, `install`, `test`, `show-report`, `codegen`, `screenshot`, `pdf`, `show-trace`, and any other playwright subcommand. Arguments are forwarded verbatim and in order — do not prepend `playwright` yourself. Non-zero exits are reported (not errored), so read the output and decide. When the result reports a `[sandbox: file access denied ...]` marker, retry the same call once with `sandbox_permissions` plus a `justification`.',
      parameters: {
        args: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description:
            'Playwright CLI arguments in order, exactly as on the command line. Examples: ["--version"], ["install", "chromium"], ["test", "tests/", "--reporter", "html"], ["show-report"].',
        },
        workdir: workdirParam,
        timeoutMs: {
          type: 'integer',
          description: 'Timeout override in milliseconds (default: the configured timeoutMs).',
        },
        ...escalationFields,
      },
      output: {
        schema: runSchema,
        render: (_args, value) => textBlock(renderRun(value, escalationModes)),
      },
      isConcurrencySafe: () => false,
      execute: async (args, exec) =>
        run(exec, [...config.command.split(/\s+/).filter(Boolean), ...args.args], {
          workdir: args.workdir,
          timeoutMs: args.timeoutMs,
          escalation: escalationOf(args),
        }),
      presentCall: (args) => ({
        card: 'terminal',
        title: `playwright ${(args.args ?? []).join(' ')}`,
        description: 'Run the native Playwright CLI',
        ...(args.workdir !== undefined ? { cwd: args.workdir } : {}),
      }),
      presentResult: presentRunResult,
    }),
  )
}
