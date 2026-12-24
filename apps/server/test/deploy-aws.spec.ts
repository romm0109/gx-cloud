import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  CONFIG_KEYS,
  generateMasterKeysJson,
  generateOidcJwksJson,
  loadConfig,
} from '../src/config.js';
import {
  USAGE_METRIC_EVENT,
  USAGE_METRIC_FIELDS,
} from '../src/modules/maintenance/usage-metrics.js';
import { SANDBOX_CONTAINER_NAME } from '../src/providers/sandbox/ecs.js';

/**
 * Checks the security properties of deploy/aws (PRD R7) by reading the Terraform files as text:
 * no Terraform binary, no AWS, no network.
 */

const root = resolve(import.meta.dirname, '../../..');
const aws = resolve(root, 'deploy/aws');
const read = (p: string) => readFileSync(resolve(aws, p), 'utf8');

/** Every `.tf` file under deploy/aws, by path relative to it. */
function tfFiles(dir = aws): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory() && e.name !== '.terraform')
      for (const [k, v] of tfFiles(p)) out.set(k, v);
    else if (e.isFile() && e.name.endsWith('.tf'))
      out.set(p.slice(aws.length + 1), readFileSync(p, 'utf8'));
  }
  return out;
}

/** The text with `#` and `//` comments blanked out (outside strings). */
function stripComments(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '#' || (c === '/' && text[i + 1] === '/')) {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else {
      out += c;
    }
  }
  return out;
}

/** The block that starts at the first `{` at or after `from`, braces included. */
function braceBlock(text: string, from: number): string {
  const open = text.indexOf('{', from);
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return text.slice(from, i + 1);
  }
  throw new Error(`unbalanced braces after offset ${from}`);
}

interface Block {
  type: string;
  name: string;
  body: string;
}

/** Every `resource "<type>" "<name>" { ... }` of a (comment-free) text. */
function resources(text: string, type?: string): Block[] {
  const re = /^resource\s+"([\w-]+)"\s+"([\w-]+)"\s*\{/gm;
  return [...text.matchAll(re)]
    .filter((m) => !type || m[1] === type)
    .map((m) => ({
      type: m[1]!,
      name: m[2]!,
      body: braceBlock(text, m.index),
    }));
}

/** One resource block; fails when it isn't there. */
function resource(text: string, type: string, name: string): string {
  const found = resources(text, type).find((b) => b.name === name);
  if (!found) throw new Error(`resource "${type}" "${name}" not found`);
  return found.body;
}

/** The value expression of `<name> = <value>` on one line of a block, or undefined. */
function attr(body: string, name: string): string | undefined {
  const m = body.match(
    new RegExp(`^\\s*"?${name}"?\\s*=\\s*(.+?)\\s*,?\\s*$`, 'm'),
  );
  return m?.[1];
}

const files = tfFiles();
const all = new Map([...files].map(([k, v]) => [k, stripComments(v)]));
const allText = [...all.values()].join('\n');
const network = stripComments(
  ['main.tf', 'security_groups.tf', 'endpoints.tf']
    .map((f) => read(`modules/network/${f}`))
    .join('\n'),
);
const ecs = stripComments(
  ['main.tf', 'iam.tf', 'server.tf', 'sandbox.tf']
    .map((f) => read(`modules/ecs/${f}`))
    .join('\n'),
);

const SANDBOX_SG = 'aws_security_group.sandbox.id';

describe('deploy/aws: sandbox network', () => {
  it('has no ingress rule on the sandbox security group', () => {
    const ingress = [
      ...resources(allText, 'aws_vpc_security_group_ingress_rule'),
      ...resources(allText, 'aws_security_group_rule').filter(
        (b) => attr(b.body, 'type') === '"ingress"',
      ),
    ];
    expect(ingress.length).toBeGreaterThan(0);
    for (const rule of ingress)
      expect(attr(rule.body, 'security_group_id'), rule.name).not.toBe(
        SANDBOX_SG,
      );
    const sg = resource(network, 'aws_security_group', 'sandbox');
    expect(sg).not.toMatch(/\bingress\s*\{/);
    expect(sg).not.toMatch(/\begress\s*\{/);
  });

  it('lets sandboxes out only to the API and gateway on the server, the endpoints and S3', () => {
    const egress = resources(allText, 'aws_vpc_security_group_egress_rule')
      .filter((b) => attr(b.body, 'security_group_id') === SANDBOX_SG)
      .map((b) => ({
        port: [attr(b.body, 'from_port'), attr(b.body, 'to_port')],
        protocol: attr(b.body, 'ip_protocol'),
        to:
          attr(b.body, 'referenced_security_group_id') ??
          attr(b.body, 'prefix_list_id') ??
          attr(b.body, 'cidr_ipv4') ??
          attr(b.body, 'cidr_ipv6'),
      }));
    expect(egress).toHaveLength(5);
    expect(egress).toEqual(
      expect.arrayContaining([
        {
          port: ['3000', '3000'],
          protocol: '"tcp"',
          to: 'aws_security_group.server.id',
        },
        {
          port: ['8080', '8080'],
          protocol: '"tcp"',
          to: 'aws_security_group.server.id',
        },
        {
          port: ['8081', '8081'],
          protocol: '"tcp"',
          to: 'aws_security_group.server.id',
        },
        {
          port: ['443', '443'],
          protocol: '"tcp"',
          to: 'aws_security_group.endpoints.id',
        },
        {
          port: ['443', '443'],
          protocol: '"tcp"',
          to: 'aws_vpc_endpoint.s3.prefix_list_id',
        },
      ]),
    );
    expect(
      resources(allText, 'aws_security_group_rule').filter(
        (b) => attr(b.body, 'security_group_id') === SANDBOX_SG,
      ),
    ).toEqual([]);
  });

  it('uses only the characters EC2 accepts in security group and rule descriptions', () => {
    // EC2 rejects anything else at apply time (InvalidParameterValue), after RDS has been built.
    const allowed = /^[a-zA-Z0-9. _\-:/()#,@[\]+=&;{}!$*]*$/;
    const types = [
      'aws_security_group',
      'aws_vpc_security_group_ingress_rule',
      'aws_vpc_security_group_egress_rule',
    ];
    const descriptions = [...all.values()]
      .flatMap((text) => types.flatMap((t) => resources(text, t)))
      .map((b) => attr(b.body, 'description'))
      .filter((d): d is string => d !== undefined)
      .map((d) => JSON.parse(d.replace(/\$\{[^}]*\}/g, 'x')) as string);
    expect(descriptions.length).toBeGreaterThan(10);
    expect(descriptions.filter((d) => !allowed.test(d))).toEqual([]);
  });

  it('gives the private subnets no route to the internet and has no NAT gateway', () => {
    const privateTable = resource(network, 'aws_route_table', 'private');
    expect(privateTable).not.toMatch(/0\.0\.0\.0\/0|::\/0/);
    expect(privateTable).not.toMatch(/\broute\s*\{/);
    const privateRoutes = resources(allText, 'aws_route').filter(
      (b) => attr(b.body, 'route_table_id') === 'aws_route_table.private.id',
    );
    for (const r of privateRoutes)
      expect(r.body, r.name).not.toMatch(/0\.0\.0\.0\/0|::\/0/);
    // Sandbox and db subnets use the private table.
    for (const name of ['sandbox', 'db']) {
      expect(
        attr(
          resource(network, 'aws_route_table_association', name),
          'route_table_id',
        ),
      ).toBe('aws_route_table.private.id');
    }
    expect(allText).not.toMatch(/resource\s+"aws_nat_gateway"/);
    expect(allText).not.toMatch(/\bnat_gateway_id\b/);
  });
});

describe('deploy/aws: ECS', () => {
  const sandbox = resource(ecs, 'aws_ecs_task_definition', 'sandbox');
  const server = resource(ecs, 'aws_ecs_task_definition', 'server');
  const service = resource(ecs, 'aws_ecs_service', 'server');

  it('gives sandboxes no task role, a runner container and the sandbox log prefix', () => {
    expect(sandbox).not.toMatch(/task_role_arn/);
    expect(attr(sandbox, 'execution_role_arn')).toBe(
      'aws_iam_role.sandbox_execution.arn',
    );
    expect(attr(sandbox, 'name')).toBe(`"${SANDBOX_CONTAINER_NAME}"`);
    expect(attr(sandbox, 'awslogs-stream-prefix')).toBe('"sandbox"');
    expect(attr(sandbox, 'readonlyRootFilesystem')).toBe('false');
    expect(sandbox).not.toMatch(/\buser\s*=/);
    expect(sandbox).not.toMatch(/portMappings/);
    expect(sandbox).not.toMatch(/ephemeral_storage/);
    expect(attr(sandbox, 'cpu_architecture')).toBe('"X86_64"');
    // No other task definition or role is a sandbox task role.
    expect(ecs).not.toMatch(/resource\s+"aws_iam_role"\s+"sandbox_task"/);
  });

  it('runs one server, stop-first, with 60 s to shut down', () => {
    expect(attr(service, 'desired_count')).toBe('1');
    expect(attr(service, 'deployment_minimum_healthy_percent')).toBe('0');
    expect(attr(service, 'deployment_maximum_percent')).toBe('100');
    expect(service).toMatch(/ignore_changes\s*=\s*\[task_definition\]/);
    expect(attr(service, 'assign_public_ip')).toBe('true');
    expect(attr(service, 'container_port')).toBe('3000');
    expect(attr(server, 'stopTimeout')).toBe('60');
    expect(attr(server, 'task_role_arn')).toBe('aws_iam_role.server_task.arn');
  });

  it('allows ECS Exec (the database tunnel) only on the server, only when switched on, never for CI', () => {
    const rootVars = stripComments(read('variables.tf'));
    const tunnelVar = braceBlock(
      rootVars,
      rootVars.indexOf('variable "enable_db_tunnel"'),
    );
    expect(attr(tunnelVar, 'default')).toBe('false');
    expect(attr(service, 'enable_execute_command')).toBe('var.enable_db_tunnel');
    // No other ECS resource turns it on (the server starts sandboxes without it).
    expect(ecs.match(/enable_execute_command/g)).toHaveLength(1);
    expect(attr(resource(ecs, 'aws_iam_role_policy', 'server_exec'), 'count')).toBe(
      'var.enable_db_tunnel ? 1 : 0',
    );
    expect(resource(ecs, 'aws_iam_role_policy', 'server_task')).not.toMatch(
      /ssmmessages/,
    );
    const bootstrap = all.get('bootstrap/iam.tf')!;
    const deny = bootstrap.slice(bootstrap.indexOf('"DenyInteractiveSessions"'));
    expect(attr(deny, 'effect')).toBe('"Deny"');
    expect(attr(deny, 'actions')).toMatch(/"ecs:ExecuteCommand"/);
  });

  it('sets the ALB idle timeout to 120 s', () => {
    const edge = stripComments(read('modules/edge/main.tf'));
    expect(attr(resource(edge, 'aws_lb', 'main'), 'idle_timeout')).toBe('120');
  });
});

describe('deploy/aws: monitoring', () => {
  const monitoring = stripComments(
    ['main.tf', 'alarms.tf', 'dashboard.tf']
      .map((f) => read(`modules/monitoring/${f}`))
      .join('\n'),
  );

  it("has a metric filter for every field of the server's usage log line", () => {
    const usage = resource(
      monitoring,
      'aws_cloudwatch_log_metric_filter',
      'usage',
    );
    expect(usage).toContain(`$.metric = \\"${USAGE_METRIC_EVENT}\\"`);
    const map = braceBlock(
      monitoring,
      monitoring.search(/usage_metrics\s*=\s*\{/),
    );
    const fields = [...map.matchAll(/^\s*(\w+)\s*=\s*"\w+"/gm)].map(
      (m) => m[1],
    );
    expect(fields.sort()).toEqual([...USAGE_METRIC_FIELDS].sort());
  });

  it('notifies the alerts topic from every alarm, when it fires and when it recovers', () => {
    const alarms = resources(monitoring, 'aws_cloudwatch_metric_alarm');
    expect(alarms.length).toBeGreaterThanOrEqual(8);
    for (const a of alarms) {
      expect(attr(a.body, 'alarm_actions'), a.name).toBe('local.alarm_actions');
      expect(attr(a.body, 'ok_actions'), a.name).toBe('local.alarm_actions');
      expect(attr(a.body, 'treat_missing_data'), a.name).toMatch(
        /^"(breaching|notBreaching)"$/,
      );
      // The dashboard's alarm panel shows every alarm.
      expect(monitoring, a.name).toContain(
        `aws_cloudwatch_metric_alarm.${a.name}.arn`,
      );
    }
    expect(attr(monitoring, 'alarm_actions')).toBe(
      '[aws_sns_topic.alerts.arn]',
    );
  });

  it('rides out a deploy (one server, stop-first) before it calls the API down', () => {
    const down = resource(
      monitoring,
      'aws_cloudwatch_metric_alarm',
      'api_down',
    );
    expect(
      Number(attr(down, 'period')) * Number(attr(down, 'datapoints_to_alarm')),
    ).toBeGreaterThanOrEqual(300);
    expect(attr(down, 'treat_missing_data')).toBe('"breaching"');
  });

  it('lets the deploy role manage alarms, dashboards and the alerts topic', () => {
    const bootstrap = stripComments(read('bootstrap/iam.tf'));
    expect(bootstrap).toContain('"cloudwatch:*"');
    expect(bootstrap).toContain('"sns:*"');
  });
});

describe('deploy/aws: envs/production.tfvars', () => {
  it('has the production sizes', () => {
    const tfvars = stripComments(read('envs/production.tfvars'));
    expect(attr(tfvars, 'server_cpu')).toBe('1024');
    expect(attr(tfvars, 'server_memory')).toBe('2048');
    expect(attr(tfvars, 'max_sandboxes')).toBe('20');
    expect(attr(tfvars, 'sandbox_new_run_headroom')).toBe('2');
    expect(attr(tfvars, 'rds_instance_class')).toBe('"db.t4g.micro"');
    expect(attr(tfvars, 'sandbox_azs')).toBe('1');
    expect(attr(tfvars, 'db_password_version')).toBe('2');
  });
});

describe('deploy/aws: server configuration', () => {
  const serverTf = stripComments(read('modules/ecs/server.tf'));
  const envBlock = braceBlock(
    serverTf,
    serverTf.search(/server_environment\s*=\s*\{/),
  );
  const env = new Map(
    [...envBlock.matchAll(/^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$/gm)].map((m) => [
      m[1]!,
      m[2]!,
    ]),
  );
  const data = stripComments(read('modules/data/main.tf'));
  const secretsFrom = data.search(/secret_names\s*=\s*toset\(\[/);
  const secrets = [
    ...data
      .slice(secretsFrom, data.indexOf('])', secretsFrom))
      .matchAll(/"([A-Z0-9_]+)"/g),
  ].map((m) => m[1]!);

  it('sets only real config keys, with the AWS values', () => {
    expect(env.size).toBeGreaterThan(20);
    expect(
      [...env.keys()].filter((k) => !(CONFIG_KEYS as string[]).includes(k)),
    ).toEqual([]);
    expect(env.get('TRUST_PROXY')).toBe('"aws-alb"');
    expect(env.get('SANDBOX_PROVIDER')).toBe('"ecs"');
    expect(env.get('LOG_DIR')).toBe('""');
    expect(env.get('S3_REGION')).toBe('var.region');
    for (const k of [
      'S3_ENDPOINT',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
      'ALLOW_UNSAFE_SANDBOXES',
      'ALLOW_CONSOLE_EMAIL',
    ])
      expect(env.has(k), k).toBe(false);
  });

  it('serves the dashboard at app_host (default app.<domain>) and the API at api.<domain>', () => {
    expect(env.get('APP_URL')).toBe('"https://${var.app_host}"');
    expect(env.get('PUBLIC_API_URL')).toBe('"https://api.${var.domain}"');
    // Sandboxes can't reach the public URL: they call the API on the server's private name.
    expect(env.get('SANDBOX_API_URL')).toBe('"http://${local.gateway_host}:3000"');
    const main = stripComments(read('main.tf'));
    expect(main).toMatch(
      /app_host\s*=\s*coalesce\(var\.app_host,\s*"app\.\$\{var\.domain\}"\)/,
    );
  });

  it('injects the eight secrets from Secrets Manager', () => {
    expect(secrets.sort()).toEqual(
      [
        'DATABASE_URL',
        'GITHUB_CLIENT_SECRET',
        'GOOGLE_CLIENT_SECRET',
        'JWT_SECRET',
        'MASTER_KEYS',
        'OIDC_JWKS',
        'RESEND_API_KEY',
        'VAPID_PRIVATE_KEY',
      ].sort(),
    );
    for (const s of secrets) expect(env.has(s), s).toBe(false);
    // Only DATABASE_URL has a value from Terraform, written during apply: no secret in the state,
    // and no secret version resource, whose refresh would read the value (the plan role may not).
    expect(resources(data, 'aws_secretsmanager_secret_version')).toEqual([]);
    const url = resource(data, 'terraform_data', 'database_url');
    expect(url).toMatch(/provisioner\s+"local-exec"/);
    expect(url).toMatch(/aws secretsmanager put-secret-value/);
    expect(attr(url, 'SECRET_ID')).toBe('aws_secretsmanager_secret.server["DATABASE_URL"].arn');
    expect(attr(url, 'DATABASE_URL')).toMatch(/sslmode=verify-full"$/);
    expect(serverTf).toMatch(
      /secrets\s*=\s*\[for k, arn in local\.server_secret_arns/,
    );
  });

  it('turns Google sign-in on with google_client_id, and only then injects its secret', () => {
    expect(serverTf).toMatch(/google_sign_in\s*=\s*var\.google_client_id\s*!=\s*""/);
    expect(env.get('GOOGLE_MODE')).toBe('local.google_sign_in ? "real" : "off"');
    expect(env.get('GOOGLE_CLIENT_ID')).toBe('var.google_client_id');
    // An empty secret stops the task from starting, so off it isn't injected at all.
    expect(serverTf).toMatch(
      /for k, arn in var\.secret_arns : k => arn\s+if k != "GOOGLE_CLIENT_SECRET" \|\| local\.google_sign_in/,
    );
  });

  it('sets the RDS password from Terraform, write-only, with no RDS-managed rotation', () => {
    // An RDS-managed password rotates every 7 days and would leave DATABASE_URL stale.
    const db = resource(data, 'aws_db_instance', 'main');
    expect(db).not.toMatch(/manage_master_user_password/);
    expect(db).not.toMatch(/^\s*password\s*=/m);
    expect(attr(db, 'password_wo')).toBe(
      'ephemeral.aws_secretsmanager_random_password.db.random_password',
    );
    const url = resource(data, 'terraform_data', 'database_url');
    expect(attr(url, 'DATABASE_URL')).toContain(
      'ephemeral.aws_secretsmanager_random_password.db.random_password',
    );
    expect(attr(db, 'password_wo_version')).toBe('var.db_password_version');
    // A new version replaces it, which runs the provisioner: the URL changes with the password.
    expect(attr(url, 'triggers_replace')).toBe('var.db_password_version');
    expect(data).toMatch(/ephemeral\s+"aws_secretsmanager_random_password"\s+"db"/);
  });

  it('passes loadConfig in production with sample values for the Terraform expressions', () => {
    const sample = (expr: string): string => {
      if (/^"[^"]*"$/.test(expr))
        return expr.slice(1, -1).replace(/\$\{[^}]*\}/g, 'x');
      if (/^tostring\(/.test(expr)) return '1';
      return 'x';
    };
    const vars: Record<string, string> = Object.fromEntries(
      [...env].map(([k, v]) => [k, sample(v)]),
    );
    // google_client_id unset (the default): Google sign-in off, no Google secret.
    vars.GOOGLE_MODE = 'off';
    vars.GOOGLE_CLIENT_ID = '';
    Object.assign(vars, {
      DATABASE_URL: 'postgres://gx:pw@db.internal:5432/gx?sslmode=require',
      JWT_SECRET: 'x'.repeat(32),
      MASTER_KEYS: generateMasterKeysJson(1),
      OIDC_JWKS: generateOidcJwksJson(),
      RESEND_API_KEY: 're_x',
      GITHUB_CLIENT_SECRET: 'x',
      VAPID_PRIVATE_KEY: 'x',
      // var.signup_approval_email is an email address, or "" for open sign-up.
      SIGNUP_APPROVAL_EMAIL: 'owner@example.com',
    });
    expect(
      secrets.filter((s) => s !== 'GOOGLE_CLIENT_SECRET').every((s) => s in vars),
    ).toBe(true);
    // loadConfig refuses production with any fake or development fallback (productionProblems).
    const config = loadConfig(vars);
    expect(config.NODE_ENV).toBe('production');
    expect(config.SANDBOX_PROVIDER).toBe('ecs');
    expect(config.TRUST_PROXY).toBe('aws-alb');
    expect(config).toMatchObject({
      ENGINE: 'real',
      GITHUB_MODE: 'real',
      EMAIL_MODE: 'resend',
      GOOGLE_MODE: 'off',
    });
    // google_client_id set: Google sign-in on, with the client's id and secret.
    expect(
      loadConfig({
        ...vars,
        GOOGLE_MODE: 'real',
        GOOGLE_CLIENT_ID: 'x.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'x',
      }).GOOGLE_MODE,
    ).toBe('real');
  });
});

describe('deploy: GitHub workflows and scripts (PRD R8)', () => {
  const workflowsDir = resolve(root, '.github/workflows');
  const workflow = (name: string) =>
    readFileSync(resolve(workflowsDir, name), 'utf8');
  const names = [
    'ci.yml',
    'deploy-infra.yml',
    'deploy-server.yml',
    'deploy-runner.yml',
    'deploy-dashboard.yml',
  ];
  /** The YAML without its `#` comments (full-line or after a space). */
  const uncommented = (text: string) => text.replace(/(^|\s)#.*$/gm, '$1');
  /** The keys directly under the top-level `on:`. */
  function triggers(text: string): string[] {
    const t = uncommented(text);
    const m = /^on:[ \t]*\n((?:[ \t]+.*\n|[ \t]*\n)*)/m.exec(t);
    if (!m) throw new Error('no block `on:`');
    return [...m[1]!.matchAll(/^ {2}([\w-]+):/gm)].map((x) => x[1]!);
  }
  /** The top-level jobs, name -> body. */
  function jobs(text: string): Map<string, string> {
    const t = uncommented(text);
    const from = t.search(/^jobs:/m);
    const body = t.slice(t.indexOf('\n', from) + 1);
    const out = new Map<string, string>();
    const heads = [...body.matchAll(/^ {2}([\w-]+):\s*$/gm)];
    heads.forEach((h, i) =>
      out.set(h[1]!, body.slice(h.index, heads[i + 1]?.index ?? body.length)),
    );
    return out;
  }

  /** The workflow text without one top-level job, comments kept. */
  function withoutJob(text: string, name: string): string {
    const head = new RegExp(`^ {2}${name}:[ \\t]*$`, 'm').exec(text);
    if (!head) return text;
    const rest = text.slice(head.index + head[0].length);
    const next = rest.search(/^ {2}[\w-]+:[ \t]*$/m);
    return text.slice(0, head.index) + (next === -1 ? '' : rest.slice(next));
  }

  it('has the five workflows', () => {
    const present = readdirSync(workflowsDir);
    for (const n of names) expect(present, n).toContain(n);
  });

  it('runs CI on pull requests and pushes to main, with typecheck, tests and Terraform checks', () => {
    const ci = workflow('ci.yml');
    expect(triggers(ci).sort()).toEqual(['pull_request', 'push']);
    expect(uncommented(ci)).toMatch(
      /^ {2}push:\s*\n\s+branches:\s*\[\s*main\s*\]/m,
    );
    expect(ci).toMatch(/run: pnpm typecheck\b/);
    expect(ci).toMatch(/run: pnpm test\b/);
    expect(ci).not.toMatch(/configure-aws-credentials|id-token/);
    // The Terraform checks live in one script (also `pnpm infra:check`), which CI runs.
    expect(uncommented(ci)).toMatch(/run: bash deploy\/scripts\/check-infra\.sh\b/);
    const check = readFileSync(
      resolve(root, 'deploy/scripts/check-infra.sh'),
      'utf8',
    );
    expect(check).toMatch(/fmt -check -recursive -diff deploy\/aws\b/);
    expect(check).toMatch(
      /for dir in deploy\/aws deploy\/aws\/bootstrap; do[\s\S]*-chdir="\$dir" validate/,
    );
  });

  it('runs a real lint step, not one that is skipped when the script is missing', () => {
    const ci = uncommented(workflow('ci.yml'));
    expect(ci).toMatch(/run: pnpm lint\b/);
    expect(ci).not.toMatch(/--if-present lint/);
    const pkg = JSON.parse(
      readFileSync(resolve(root, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts.lint).toMatch(/^eslint\b/);
  });

  it("runs the dashboard's layout specs in their own CI job", () => {
    const layout = jobs(workflow('ci.yml')).get('layout');
    expect(layout).toBeDefined();
    expect(layout).toMatch(
      /run: pnpm --filter @graph-execution-cloud\/client exec playwright install --with-deps chromium/,
    );
    expect(layout).toMatch(
      /run: pnpm --filter @graph-execution-cloud\/client test:e2e\b/,
    );
  });

  it('deploys only by manual dispatch, in the production environment, from main', () => {
    for (const n of [
      'deploy-server.yml',
      'deploy-runner.yml',
      'deploy-dashboard.yml',
    ])
      expect(triggers(workflow(n)), n).toEqual(['workflow_dispatch']);
    expect(triggers(workflow('deploy-infra.yml')).sort()).toEqual([
      'pull_request',
      'workflow_dispatch',
    ]);
    for (const n of names.filter((x) => x.startsWith('deploy-')))
      expect(triggers(workflow(n)), n).not.toContain('push');

    const deployJobs = [
      ['deploy-infra.yml', 'apply'],
      ['deploy-server.yml', 'deploy'],
      ['deploy-runner.yml', 'deploy'],
      ['deploy-dashboard.yml', 'deploy'],
    ] as const;
    for (const [file, job] of deployJobs) {
      const body = jobs(workflow(file)).get(job);
      expect(body, `${file} ${job}`).toBeDefined();
      expect(body, `${file} ${job}`).toMatch(
        /^ {4}environment: production\s*$/m,
      );
      expect(body, `${file} ${job}`).toMatch(/ref: main\b/);
      expect(body, `${file} ${job}`).toMatch(
        /if: github\.ref != 'refs\/heads\/main'/,
      );
    }
    // Every job that runs a deploy or an apply is one of them.
    for (const n of names)
      for (const [job, body] of jobs(workflow(n)))
        if (/pnpm deploy:|terraform\b.*\bapply\b/.test(body))
          expect(body, `${n} ${job}`).toMatch(/environment: production/);
    expect(workflow('deploy-server.yml')).toMatch(
      /pnpm deploy:server production/,
    );
    expect(workflow('deploy-runner.yml')).toMatch(
      /pnpm deploy:runner production/,
    );
    expect(workflow('deploy-dashboard.yml')).toMatch(
      /pnpm deploy:dashboard production/,
    );
  });

  it('reaches AWS only through OIDC roles from repository variables', () => {
    for (const n of names) {
      const w = workflow(n);
      for (const m of w.matchAll(/role-to-assume:\s*(.+)/g))
        expect(m[1]!.trim(), n).toMatch(
          /^\$\{\{ vars\.AWS_(DEPLOY|PLAN)_ROLE_ARN \}\}$/,
        );
      if (/configure-aws-credentials/.test(w))
        expect(w, n).toMatch(/aws-region: \$\{\{ vars\.AWS_REGION \}\}/);
    }
    expect(workflow('deploy-dashboard.yml')).not.toMatch(
      /configure-aws-credentials/,
    );
    expect(workflow('deploy-infra.yml')).toMatch(/vars\.TF_STATE_BUCKET/);
  });

  it('has no AWS keys, no end-to-end suite and no cache bypass in any workflow', () => {
    for (const n of names) {
      const w = workflow(n);
      // Playwright is allowed only in ci.yml's `layout` job, which runs the dashboard's
      // layout specs (apps/client), never the owner's end-to-end suite.
      const layout = n === 'ci.yml' ? jobs(w).get('layout') : undefined;
      if (layout)
        expect(layout).toMatch(/--filter @graph-execution-cloud\/client\b/);
      const outsideLayout = n === 'ci.yml' ? withoutJob(w, 'layout') : w;
      expect(outsideLayout, `${n}: playwright`).not.toMatch(/playwright/i);
      for (const bad of [
        /AKIA[0-9A-Z]{16}/,
        /aws-access-key-id/,
        /AWS_ACCESS_KEY_ID/,
        /AWS_SECRET_ACCESS_KEY/,
        /apps\/e2e/,
        /pnpm e2e/,
        /e2e:real/,
        /GX_E2E/,
        /--skip-nx-cache/,
      ])
        expect(w, `${n}: ${bad}`).not.toMatch(bad);
    }
  });

  it('has the three deploy commands and their scripts', () => {
    const pkg = JSON.parse(
      readFileSync(resolve(root, 'package.json'), 'utf8'),
    ) as { scripts: Record<string, string> };
    for (const target of ['server', 'runner', 'dashboard']) {
      const file = `deploy/scripts/deploy-${target}.sh`;
      expect(pkg.scripts[`deploy:${target}`]).toBe(`bash ${file}`);
      const script = readFileSync(resolve(root, file), 'utf8');
      expect(script, file).toMatch(/set -euo pipefail/);
      expect(script, file).toMatch(/source .*lib\.sh/);
    }
    expect(
      readFileSync(resolve(root, 'deploy/scripts/lib.sh'), 'utf8'),
    ).toMatch(/GX_TF_OUTPUTS_FILE/);
  });

  it('runs the migrations before it touches the server service', () => {
    const s = readFileSync(
      resolve(root, 'deploy/scripts/deploy-server.sh'),
      'utf8',
    );
    const migrate = s.indexOf('dist/migrate.js');
    const exitCheck = s.search(/EXIT_CODE" != "0"/);
    const update = s.indexOf('aws ecs update-service');
    expect(migrate).toBeGreaterThan(0);
    expect(exitCheck).toBeGreaterThan(migrate);
    expect(update).toBeGreaterThan(exitCheck);
  });

  it('registers the sandbox image on the container the ECS provider starts', () => {
    const s = readFileSync(
      resolve(root, 'deploy/scripts/deploy-runner.sh'),
      'utf8',
    );
    expect(s).toContain(`CONTAINER="${SANDBOX_CONTAINER_NAME}"`);
  });

  it('moves :latest (the tag of Terraform-registered revisions) only after a successful deploy', () => {
    const vars = read('variables.tf');
    for (const v of ['server_image_tag', 'runner_image_tag'])
      expect(vars).toMatch(
        new RegExp(`variable "${v}"[^}]*default\\s*=\\s*"latest"`),
      );
    const server = readFileSync(
      resolve(root, 'deploy/scripts/deploy-server.sh'),
      'utf8',
    );
    expect(server.indexOf('move_latest "$IMAGE"')).toBeGreaterThan(
      server.indexOf('aws ecs wait services-stable'),
    );
    const runner = readFileSync(
      resolve(root, 'deploy/scripts/deploy-runner.sh'),
      'utf8',
    );
    expect(runner.indexOf('move_latest "$IMAGE"')).toBeGreaterThan(
      runner.indexOf('register_task_definition'),
    );
  });

  it('applies only the plan made before the production approval', () => {
    const w = workflow('deploy-infra.yml');
    const apply = jobs(w).get('apply')!;
    expect(apply).toMatch(/needs: plan-production/);
    expect(apply).toMatch(/download-artifact/);
    expect(apply).toMatch(/terraform -chdir=deploy\/aws apply .*tfplan$/m);
    expect(apply).not.toMatch(/terraform -chdir=deploy\/aws plan/);
    const plan = jobs(w).get('plan-production')!;
    expect(plan).not.toMatch(/environment:/);
    expect(plan).toMatch(/vars\.AWS_PLAN_ROLE_ARN/);
    expect(plan).toMatch(/GITHUB_STEP_SUMMARY/);
  });
});

describe('deploy: TLS to RDS', () => {
  it('verifies the RDS certificate with the CA bundle the server image ships', () => {
    const docker = readFileSync(
      resolve(root, 'apps/server/Dockerfile'),
      'utf8',
    );
    const m = docker.match(/^ENV NODE_EXTRA_CA_CERTS=(\S+)$/m);
    expect(m).not.toBeNull();
    expect(docker).toContain(
      `https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem ${m![1]}`,
    );
    // Terraform writes DATABASE_URL (modules/data); the README must not suggest a weaker mode.
    expect(read('modules/data/main.tf')).toMatch(/sslmode=verify-full"/);
    expect(read('README.md')).not.toMatch(/\?sslmode=require"/);
  });
});
