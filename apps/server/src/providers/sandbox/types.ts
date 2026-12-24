export interface SandboxSpec {
  runId: string;
  generation: number;
  /** What the sandbox does (R4); `main` when absent. */
  job?: 'main' | 'slice' | 'demo';
  /**
   * Tells sandboxes of one run and job apart (the slice's id): part of the sandbox's name, tags and
   * work folder, so several sandboxes of a run never share a name, a port or a folder.
   */
  slot?: string;
  env: Record<string, string>;
  /** Hosts the sandbox may reach: our API and the gateway. */
  allowOut: string[];
  maxLifetimeSeconds: number;
  /** The sandbox's fixed size: CPU units (1024 = one vCPU), memory and disk (config `SANDBOX_*`). */
  resources: { cpu: number; memoryMb: number; diskGb: number };
}

/** What a provider enforces itself (PRD R1); production refuses one that isn't safe. */
export interface SandboxCapabilities {
  /** `vm`: each sandbox is its own micro-VM; `container`: shares the host kernel; `none`: a local process. */
  isolation: 'vm' | 'container' | 'none';
  /** The platform blocks outbound traffic other than `allowOut`, not only the runner's proxy settings. */
  enforcesEgress: boolean;
  /** The sandbox ends by itself after `maxLifetimeSeconds`, even if the server never destroys it. */
  enforcesLifetime: boolean;
  /** `freeze`: `pause` keeps the sandbox's memory and processes; `none`: it can't pause (R4). */
  pause: 'freeze' | 'none';
}

/** Each provider's capabilities by `SANDBOX_PROVIDER` name, readable without building a provider. */
export const SANDBOX_CAPABILITIES = {
  memory: {
    isolation: 'none',
    enforcesEgress: false,
    enforcesLifetime: false,
    pause: 'freeze',
  },
  local: {
    isolation: 'none',
    enforcesEgress: false,
    enforcesLifetime: false,
    pause: 'freeze',
  },
  docker: {
    isolation: 'container',
    enforcesEgress: false,
    enforcesLifetime: true,
    pause: 'freeze',
  },
  /** A plain pod; `sandboxCapabilities` knows about Kata runtime classes. */
  openshift: {
    isolation: 'container',
    enforcesEgress: true,
    enforcesLifetime: true,
    pause: 'none',
  },
} as const satisfies Record<string, SandboxCapabilities>;

/**
 * The `openshift` provider's capabilities. With a Kata runtime class (OpenShift sandboxed
 * containers: `kata`, `kata-remote`) each pod runs in its own VM.
 */
export function openshiftCapabilities(
  runtimeClass: string | undefined,
): SandboxCapabilities {
  return {
    ...SANDBOX_CAPABILITIES.openshift,
    isolation: /^kata(-|$)/.test(runtimeClass ?? '') ? 'vm' : 'container',
  };
}

/** The capabilities of the provider the config picks. */
export function sandboxCapabilities(config: {
  SANDBOX_PROVIDER: keyof typeof SANDBOX_CAPABILITIES;
  OPENSHIFT_SANDBOX_RUNTIME_CLASS?: string;
}): SandboxCapabilities {
  return config.SANDBOX_PROVIDER === 'openshift'
    ? openshiftCapabilities(config.OPENSHIFT_SANDBOX_RUNTIME_CLASS)
    : SANDBOX_CAPABILITIES[config.SANDBOX_PROVIDER];
}

/** The capabilities production requires (R1), as missing field names; empty when safe. */
export function missingProductionCapabilities(
  c: SandboxCapabilities,
): string[] {
  const missing: string[] = [];
  if (c.isolation !== 'vm') missing.push('isolation');
  if (!c.enforcesEgress) missing.push('enforcesEgress');
  if (!c.enforcesLifetime) missing.push('enforcesLifetime');
  return missing;
}

/** `pause`/`resume` on a provider whose sandboxes can't pause (`capabilities.pause === 'none'`). */
export class PauseNotSupported extends Error {
  constructor(provider: string) {
    super(`The ${provider} sandbox provider can't pause or resume a sandbox.`);
    this.name = 'PauseNotSupported';
  }
}

export type SandboxState = 'running' | 'paused' | 'stopped' | 'missing';

export interface SandboxProvider {
  readonly capabilities: SandboxCapabilities;
  /** `logRef`: where the sandbox's runner log is kept (a file path), if anywhere. */
  create(spec: SandboxSpec): Promise<{ providerId: string; logRef?: string }>;
  findByTags(
    runId: string,
    generation: number,
    job?: 'main' | 'slice' | 'demo',
    slot?: string,
  ): Promise<{ providerId: string; state: SandboxState } | null>;
  state(providerId: string): Promise<SandboxState>;
  pause(providerId: string): Promise<void>;
  resume(providerId: string): Promise<void>;
  destroy(providerId: string): Promise<void>;
  list(): Promise<ListedSandbox[]>;
  /**
   * Dev and tests only (`/_gx/kill-sandbox`, `/_gx/hang-sandbox`): sends `signal` to the sandbox's
   * runner without recording anything, as a crash (`SIGKILL`) or a hang (`SIGSTOP`) would. False
   * when the sandbox isn't there or its runner already exited.
   */
  signalRunner?(
    providerId: string,
    signal: 'SIGKILL' | 'SIGSTOP',
  ): Promise<boolean>;
}

/**
 * A sandbox the platform has. `job` is null when the sandbox doesn't say (one made before it
 * was tagged with its job); `sliceId` is the slice of a `slice` or `demo` sandbox.
 */
export interface ListedSandbox {
  providerId: string;
  runId: string;
  generation: number;
  job: 'main' | 'slice' | 'demo' | null;
  sliceId: string | null;
}

/** A job tag's value as a job, or null. */
export function parseJob(
  value: string | undefined | null,
): ListedSandbox['job'] {
  return value === 'main' || value === 'slice' || value === 'demo'
    ? value
    : null;
}

/** The part of a sandbox's name that tells it from the run's other sandboxes: empty for the main one. */
export function sandboxSuffix(job?: string, slot?: string): string {
  if (!job || job === 'main') return '';
  return `-${job}-${(slot ?? '0').replace(/[^\w]/g, '').slice(-12)}`;
}
