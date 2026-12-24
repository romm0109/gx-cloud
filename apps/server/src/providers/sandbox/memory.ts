import { randomUUID } from 'node:crypto';
import {
  SANDBOX_CAPABILITIES,
  type SandboxCapabilities,
  type SandboxProvider,
  type SandboxSpec,
  type SandboxState,
} from './types.js';

export interface MemorySandbox {
  providerId: string;
  spec: SandboxSpec;
  state: SandboxState;
}

/** Tests: keeps sandboxes in a Map and records every call. */
export class MemorySandboxProvider implements SandboxProvider {
  readonly sandboxes = new Map<string, MemorySandbox>();
  readonly calls: { method: keyof SandboxProvider; args: unknown[] }[] = [];
  /** Writable: tests swap in other capabilities (e.g. `pause: 'none'`). */
  capabilities: SandboxCapabilities;

  constructor(opts: { capabilities?: Partial<SandboxCapabilities> } = {}) {
    this.capabilities = {
      ...SANDBOX_CAPABILITIES.memory,
      ...opts.capabilities,
    };
  }

  async create(spec: SandboxSpec): Promise<{ providerId: string }> {
    this.calls.push({ method: 'create', args: [spec] });
    const providerId = `mem-${randomUUID()}`;
    this.sandboxes.set(providerId, { providerId, spec, state: 'running' });
    return { providerId };
  }

  async findByTags(
    runId: string,
    generation: number,
    job: 'main' | 'slice' | 'demo' = 'main',
    slot?: string,
  ) {
    this.calls.push({ method: 'findByTags', args: [runId, generation] });
    for (const s of this.sandboxes.values()) {
      if (
        s.spec.runId === runId &&
        s.spec.generation === generation &&
        (s.spec.job ?? 'main') === job &&
        (s.spec.slot ?? undefined) === slot &&
        s.state !== 'missing'
      ) {
        return { providerId: s.providerId, state: s.state };
      }
    }
    return null;
  }

  async state(providerId: string): Promise<SandboxState> {
    this.calls.push({ method: 'state', args: [providerId] });
    return this.sandboxes.get(providerId)?.state ?? 'missing';
  }

  async pause(providerId: string): Promise<void> {
    this.calls.push({ method: 'pause', args: [providerId] });
    const s = this.sandboxes.get(providerId);
    if (s && s.state === 'running') s.state = 'paused';
  }

  async resume(providerId: string): Promise<void> {
    this.calls.push({ method: 'resume', args: [providerId] });
    const s = this.sandboxes.get(providerId);
    if (s && s.state === 'paused') s.state = 'running';
  }

  async destroy(providerId: string): Promise<void> {
    this.calls.push({ method: 'destroy', args: [providerId] });
    this.sandboxes.delete(providerId);
  }

  async list() {
    this.calls.push({ method: 'list', args: [] });
    return [...this.sandboxes.values()].map((s) => ({
      providerId: s.providerId,
      runId: s.spec.runId,
      generation: s.spec.generation,
      job: s.spec.job ?? 'main',
      sliceId: s.spec.slot ?? null,
    }));
  }

  /** `SIGKILL`: the sandbox is `stopped`; `SIGSTOP`: it stays `running`, silent (only recorded). */
  async signalRunner(
    providerId: string,
    signal: 'SIGKILL' | 'SIGSTOP',
  ): Promise<boolean> {
    this.calls.push({ method: 'signalRunner', args: [providerId, signal] });
    const s = this.sandboxes.get(providerId);
    if (!s || s.state === 'stopped' || s.state === 'missing') return false;
    if (signal === 'SIGKILL') s.state = 'stopped';
    return true;
  }

  /** Simulates the platform losing a sandbox. */
  lose(providerId: string): void {
    this.sandboxes.delete(providerId);
  }
}
