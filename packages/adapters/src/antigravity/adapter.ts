import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { resolveProfile, profileFlags } from './profiles.js';
import { getConversationId } from './conversation.js';
import { filterEnv } from '../shared/env.js';
import {
  ModelDiscoveryCache,
  ModelDiscoveryCommandError,
  runDiscoveryCommand,
} from '../shared/model-discovery.js';
import { agyModelArgs, agyModelEffortOptions, parseAgyModels } from '../shared/native-models.js';
import { AgyTurnParser } from './jsonl.js';
import { runJsonlProcess } from '../shared/jsonl-runner.js';
import { runPtyProcess } from '../shared/pty-runner.js';
import { injectInstruction, injectAgentSquadEnv } from '../shared/subagent-context.js';
import { OFFICIAL_MODEL_PROFILES } from '../model-profiles.js';
import type {
  AdapterCapabilities,
  CliAdapter,
  DetectResult,
  ModelDiscoveryResult,
  ModelProfileCatalog,
  ModelSelectionInfo,
  SendInput,
  SendResult,
  SpawnInput,
  SubagentHandle,
} from '@agent-squad/core';

// Older text-only versions can remain silent throughout inference.
const IDLE_TIMEOUT_MS = 15_000;
const BLOCK_AFTER_MS = 90_000;
const BLOCK_MARKER_RE = /approval|pending|permission|approve/i;
const RAW_TAIL_LINES = 20;

export interface AntigravityAdapterOpts {
  env?: NodeJS.ProcessEnv;
  binary?: string;
  homeDir?: string;
  usePty?: boolean;  // default true; false for tests
  modelDiscoveryTimeoutMs?: number;
  modelProfileOverrides?: ModelProfileCatalog;
}

export class AntigravityAdapter implements CliAdapter {
  readonly cliType = 'antigravity' as const;
  private readonly opts: AntigravityAdapterOpts;
  private readonly discoveryCache: ModelDiscoveryCache;
  private detectCache: DetectResult | null = null;
  private streamProbe?: { until: number; supported: Promise<boolean> };
  private idleTimeoutMs = IDLE_TIMEOUT_MS;
  private blockAfterMs = BLOCK_AFTER_MS;
  readonly roles = ['ui_implementer', 'ui_reviewer', 'product_designer', 'architect'];
  readonly strengths = 'UI/product design, visual layout, and front-end implementation. Strong at understanding design intent and producing polished interfaces.';
  readonly weaknesses = 'Latency and coding strengths vary by model. Older text-only CLIs may stay silent during a turn.';
  readonly modelProfiles = OFFICIAL_MODEL_PROFILES.antigravity;
  readonly modelProfileOverrides: ModelProfileCatalog;
  readonly modelSelection: ModelSelectionInfo = {
    model: {
      parameter: 'model',
      source: 'agy --print --model <id>; choose an exact variant ID from agy models.',
      examples: ['gemini-4-carbon-high', 'gemini-4-neon-xhigh', 'claude-opus-5-5-high'],
    },
    reasoningEffort: {
      parameter: 'reasoning_effort',
      source: 'An exact variant ID fixes the effort; Orchestrator takes no separate effort. On CLIs with --effort, a base model accepts a separate level.',
    },
  };

  constructor(opts: AntigravityAdapterOpts = {}) {
    this.opts = opts;
    this.modelProfileOverrides = opts.modelProfileOverrides ?? {};
    this.discoveryCache = new ModelDiscoveryCache('agy models', async () => {
      const models = parseAgyModels(await runDiscoveryCommand({
        binary: this.opts.binary ?? 'agy',
        args: ['models'],
        env: this.opts.env ?? process.env,
        timeoutMs: this.opts.modelDiscoveryTimeoutMs,
      }));
      if (!models.length) throw new ModelDiscoveryCommandError('model_discovery_protocol_error');
      return {
        status: 'available', source: 'agy models',
        models: models.map((model) => {
          const reasoningEfforts = agyModelEffortOptions(model.id);
          if (!reasoningEfforts) return model;
          return {
            ...model, reasoningEfforts,
            ...(reasoningEfforts.length === 1 ? { defaultReasoningEffort: reasoningEfforts[0] } : {}),
          };
        }),
      };
    });
  }

  setBlockTimingsForTest(idle: number, block: number): void {
    this.idleTimeoutMs = idle;
    this.blockAfterMs = block;
  }

  async detect(): Promise<DetectResult> {
    if (this.detectCache) return this.detectCache;
    const bin = this.opts.binary ?? 'agy';
    return new Promise((resolve) => {
      const child = spawn(bin, ['--version'], { env: this.opts.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.on('error', () => { this.detectCache = { available: false }; resolve(this.detectCache); });
      child.on('close', (code) => {
        this.detectCache = code === 0 ? { available: true, version: out.trim() || undefined, path: bin } : { available: false };
        resolve(this.detectCache);
      });
    });
  }

  capabilities(): AdapterCapabilities {
    return { mcp: false, plugin: false, headless: true, resume: true, persistentServer: false, autoApprove: true, structuredOutput: false };
  }

  discoverModels(): Promise<ModelDiscoveryResult> {
    return this.discoveryCache.get();
  }

  private supportsStreamJson(): Promise<boolean> {
    if (!this.streamProbe || this.streamProbe.until <= Date.now()) {
      const supported = runDiscoveryCommand({
        binary: this.opts.binary ?? 'agy', args: ['--help'], env: this.opts.env ?? process.env,
        includeStderr: true, timeoutMs: this.opts.modelDiscoveryTimeoutMs,
      }).then((help) => /--output-format[^\n]*\bstream-json\b/.test(help), () => false);
      this.streamProbe = { until: Date.now() + 300_000, supported };
    }
    return this.streamProbe.supported;
  }

  async spawnSubagent(input: SpawnInput): Promise<SubagentHandle> {
    resolveProfile(input.permissionProfile);  // validate (throws permission_profile_unknown)
    return { subagentId: input.subagentId, nativeSessionId: undefined, status: 'ready' };
  }

  async send(input: SendInput): Promise<SendResult> {
    const profile = resolveProfile(input.permissionProfile);
    const isResume = !!input.nativeSessionId;
    const bin = this.opts.binary ?? 'agy';
    const cwd = input.cwd ?? '.';
    const isFirstTurn = input.isFirstTurn ?? !isResume;
    const message = isFirstTurn ? injectInstruction(input.message) : input.message;
    const modelArgs = agyModelArgs(input.model, input.reasoningEffort);
    const stream = await this.supportsStreamJson();
    if (stream) modelArgs.push('--output-format', 'stream-json');
    const args = isResume
      ? [...profileFlags(profile), ...modelArgs, '--conversation', input.nativeSessionId as string, '--print', message]
      : [...profileFlags(profile), ...modelArgs, '--print', message];
    const env = injectAgentSquadEnv(filterEnv(this.opts.env ?? process.env), input);
    const home = this.opts.homeDir ?? env.HOME ?? homedir();

    if (stream) {
      const parser = new AgyTurnParser(input.nativeSessionId);
      const run = this.opts.usePty === false ? runJsonlProcess : runPtyProcess;
      const result = await run({
        binary: bin, args, env, cwd, parser, hardTimeoutMs: input.hardTimeoutMs,
        idleTimeoutMs: this.idleTimeoutMs, blockAfterMs: this.blockAfterMs,
        onOutput: input.onOutput, onSessionStarted: input.onSessionStarted,
      });
      if (result.status === 'completed' && !parser.completed) return { ...result, status: 'failed' };
      return result;
    }

    if (this.opts.usePty === false) {
      // Non-PTY mode (for tests/stubs) — use the old runAgy
      const result = await this.runAgy(bin, args, env, cwd, input.hardTimeoutMs, input.onOutput);
      if (result.status !== 'completed') return result;
      let nativeSessionId = input.nativeSessionId;
      if (!isResume) {
        const captured = getConversationId(home, cwd);
        if (captured) nativeSessionId = captured;
      }
      if (nativeSessionId) {
        try { input.onSessionStarted?.(nativeSessionId); } catch { /* SendResult remains the persistence fallback. */ }
      }
      return { ...result, nativeSessionId };
    }

    // PTY mode — auto-approves permission prompts
    const result = await runPtyProcess({
      binary: bin, args, env, cwd,
      idleTimeoutMs: this.idleTimeoutMs, blockAfterMs: this.blockAfterMs,
      hardTimeoutMs: input.hardTimeoutMs,
      homeDir: home, isAntigravity: true,
      onOutput: input.onOutput,
      onSessionStarted: input.onSessionStarted,
    });
    return result;
  }

  private runAgy(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, hardTimeoutMs?: number, onOutput?: SendInput['onOutput']): Promise<SendResult> {
    const self = this;
    const stdoutChunks: string[] = [];
    const tail: string[] = [];

    return new Promise((resolve) => {
      const child = spawn(bin, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let resolved = false;
      let lastDataAt = Date.now();

      const finish = (result: SendResult) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(idleTimer);
        if (hardTimer) clearTimeout(hardTimer);
        try { child.kill('SIGKILL'); } catch { /* already dead */ }
        resolve(result);
      };
      const onBlocked = () => finish({ status: 'native_cli_blocked', rawTail: tail.slice(-RAW_TAIL_LINES).join('\n') });

      let idleTimer: NodeJS.Timeout = setTimeout(function check() {
        const idleFor = Date.now() - lastDataAt;
        const tailStr = tail.slice(-RAW_TAIL_LINES).join('\n');
        const hasMarker = BLOCK_MARKER_RE.test(tailStr);
        if (hasMarker && idleFor > self.idleTimeoutMs) {
          onBlocked();
          return;
        }
        idleTimer = setTimeout(check, 500);
      }, 500);
      const hardTimer: NodeJS.Timeout | undefined = hardTimeoutMs
        ? setTimeout(() => finish({ status: 'timeout', rawTail: tail.slice(-RAW_TAIL_LINES).join('\n') }), hardTimeoutMs)
        : undefined;

      child.stdout.on('data', (d: Buffer) => {
        lastDataAt = Date.now();
        const chunk = d.toString();
        stdoutChunks.push(chunk);
        for (const line of chunk.split('\n')) {
          if (line.trim().length > 0) {
            tail.push(line);
            onOutput?.({ stream: 'stdout', text: line, rawTail: tail.slice(-RAW_TAIL_LINES).join('\n') });
          }
        }
      });
      child.stderr.on('data', (d: Buffer) => {
        for (const line of d.toString().split('\n')) {
          if (line.trim().length > 0) {
            tail.push(`[stderr] ${line}`);
            onOutput?.({ stream: 'stderr', text: line, rawTail: tail.slice(-RAW_TAIL_LINES).join('\n') });
          }
        }
      });
      child.on('error', () => finish({ status: 'failed', rawTail: tail.slice(-RAW_TAIL_LINES).join('\n') }));
      child.on('close', (code) => {
        if (resolved) return;
        const rawTail = tail.slice(-RAW_TAIL_LINES).join('\n');
        if (code !== 0) { finish({ status: 'failed', rawTail }); return; }
        const reply = stdoutChunks.join('').trim();
        finish({ status: 'completed', reply: reply || undefined, rawTail });
      });
    });
  }
}
