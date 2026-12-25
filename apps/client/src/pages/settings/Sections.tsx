import { ownModel } from '../../api/server-info';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  gitHostName,
  gitHostText,
  ANTHROPIC_KEY_RE,
  DEFAULT_MODELS,
  OPENAI_KEY_RE,
  PROVIDER_LABELS,
  PROVIDER_MODELS,
  PROVIDERS,
  authErrorMessage,
  type Provider,
} from '@graph-execution-cloud/contracts';
import { useSettings, useUpdateSettings } from '../../api/settings';
import { useAccountSummary, useDeleteAccount } from '../../api/account';
import {
  useAuthMethods,
  useChangePassword,
  useMe,
  useSetPasswordEmail,
  useUnlinkGoogle,
} from '../../api/auth';
import { apiUrl } from '../../api/client';
import { useMeta } from '../../api/meta';
import { Link, useLocation, useNavigate } from 'react-router';
import {
  useCredentials,
  useDeleteKey,
  useSaveKey,
  type KeyCompany,
} from '../../api/credentials';
import { useTheme, type ThemePref } from '../../theme';
import { useControlsSide, type ControlsSide } from '../../layout/controlsSide';
import { Icon } from '../../components/Icon';
import type {
  ApiKeyDto,
  ConnectedAppDto,
} from '@graph-execution-cloud/contracts';
import {
  useApiKeysQuery,
  useCreateApiKey,
  useRevokeApiKey,
} from '../../api/api-keys';
import {
  useConnectedAppsQuery,
  useDisconnectApp,
} from '../../api/connected-apps';
import {
  CopyField,
  InlineError,
  Pill,
  Rich,
  Skeleton,
} from '../../components/ui';
import {
  buildAgentSnippets,
  fallbackUrls,
  KEY_PLACEHOLDER,
  MCP_URL,
  START_RUN_PROVIDER_NOTE,
  type AgentId,
} from '../../data/agentSnippets';
import {
  SLACK_WEBHOOK_RE,
  type NotificationChannel,
  type NotificationKind,
} from '@graph-execution-cloud/contracts';
import {
  useNotificationPrefs,
  useSetNotificationPref,
} from '../../api/notifications';
import { fetchPushPublicKey, PUSH_PUBLIC_KEY_KEY } from '../../api/push';
import { useQueryClient } from '@tanstack/react-query';
import {
  disablePush,
  enablePush as subscribePush,
  getPushState,
  type PushState,
} from '../../push';
import {
  useConnectSlack,
  useDisconnectSlack,
  useSlackConnection,
} from '../../api/slack';
import {
  githubConnectUrl,
  useDisconnectGitHub,
  useGitHubConnection,
} from '../../api/github';
import {
  GITHUB_ERROR_MESSAGES,
  type GitHubErrorCode,
} from '@graph-execution-cloud/contracts';
import { CreateKeyModal } from './CreateKeyModal';
import { useRepos } from '../../api/repos';
import { RepoPicker } from './RepoPicker';
import type { RepoDto } from '@graph-execution-cloud/contracts';

/* ---------------- API keys ---------------- */

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const dayMonth = (d: Date) => `${d.getDate()} ${MONTHS[d.getMonth()]}`;
const dayMonthYear = (d: Date) => `${dayMonth(d)} ${d.getFullYear()}`;

function formatLastUsed(iso: string | null, now = new Date()): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (d.toDateString() === now.toDateString()) {
    return `Today, ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return dayMonth(d);
}

const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 86_400],
  ['month', 30 * 86_400],
  ['week', 7 * 86_400],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
];

/** "just now", "5 minutes ago", "yesterday", "3 days ago", "2 months ago"… */
export function relativeTime(iso: string, now = new Date()): string {
  const seconds = (new Date(iso).getTime() - now.getTime()) / 1000;
  for (const [unit, size] of RELATIVE_UNITS) {
    if (Math.abs(seconds) >= size)
      return RELATIVE.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}

export function ApiKeysSection() {
  const keysQuery = useApiKeysQuery();
  const createKey = useCreateApiKey();
  const revokeKey = useRevokeApiKey();
  const keys = keysQuery.data?.items ?? [];
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [revokeError, setRevokeError] = useState('');
  const openerRef = useRef<HTMLButtonElement>(null);

  const close = () => {
    setOpen(false);
    openerRef.current?.focus();
  };

  const revoke = async (k: ApiKeyDto) => {
    setRevokeError('');
    try {
      await revokeKey.mutateAsync(k.id);
      setConfirming(null);
      setNotice(k.expired ? `Deleted “${k.name}”.` : `Revoked “${k.name}”.`);
    } catch (e) {
      setRevokeError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section id="api-keys" aria-labelledby="h-keys" className="s-card">
      <div className="s-head">
        <div className="grow">
          <h2 id="h-keys" className="s-h2">
            API keys
          </h2>
          <p className="s-sub">Your coding agent uses a key to start runs.</p>
        </div>
        <button
          ref={openerRef}
          type="button"
          className="btn btn-primary"
          onClick={() => setOpen(true)}
        >
          <Icon name="plus" size={14} strokeWidth={2.4} />
          Create key
        </button>
      </div>
      {keysQuery.isError ? (
        <div style={{ padding: '16px 20px' }}>
          <InlineError
            action={
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void keysQuery.refetch()}
              >
                Try again
              </button>
            }
          >
            {keysQuery.error.message}
          </InlineError>
        </div>
      ) : keysQuery.isPending ? (
        <p className="fg3" style={{ padding: '16px 20px', fontSize: 13.5 }}>
          Loading keys…
        </p>
      ) : keys.length === 0 ? (
        <p className="fg2" style={{ padding: '16px 20px', fontSize: 13.5 }}>
          No keys yet. Create one to connect your coding agent.
        </p>
      ) : (
        <div style={{ overflowX: 'auto', position: 'relative' }}>
          {revokeError && (
            <div style={{ padding: '0 20px 12px' }}>
              <InlineError>{revokeError}</InlineError>
            </div>
          )}
          <table className="s-table" style={{ minWidth: 680 }}>
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Key</th>
                <th scope="col">Created</th>
                <th scope="col">Last used</th>
                <th scope="col">Expires</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {keys.map((k) => {
                const action = k.expired ? 'Delete' : 'Revoke';
                return (
                  <tr key={k.id}>
                    <td style={{ fontWeight: 500 }}>{k.name}</td>
                    <td className="mono fg2" style={{ fontSize: 12.5 }}>
                      {k.prefix}…
                    </td>
                    <td className="fg2">{dayMonth(new Date(k.createdAt))}</td>
                    <td className={k.lastUsedAt ? 'fg2' : 'fg3'}>
                      {formatLastUsed(k.lastUsedAt)}
                    </td>
                    <td className={k.expiresAt ? 'fg2' : 'fg3'}>
                      {k.expired ? (
                        <Pill tone="warn" icon="clock" small>
                          Expired
                        </Pill>
                      ) : k.expiresAt ? (
                        dayMonthYear(new Date(k.expiresAt))
                      ) : (
                        'Never'
                      )}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {confirming === k.id ? (
                        <span
                          className="row"
                          style={{ justifyContent: 'flex-end', gap: 6 }}
                        >
                          {!k.expired && (
                            <span className="fg2" style={{ fontSize: 12.5 }}>
                              Agents using it stop working.
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm btn-err-solid"
                            disabled={revokeKey.isPending}
                            onClick={() => void revoke(k)}
                          >
                            {action} key
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              setConfirming(null);
                              setRevokeError('');
                            }}
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-del"
                          style={{ height: 30, fontSize: 13 }}
                          aria-label={`${action} ${k.name}`}
                          onClick={() => {
                            setConfirming(k.id);
                            setRevokeError('');
                          }}
                        >
                          {action}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p aria-live="polite" className="sr-only">
        {notice}
      </p>
      {open && (
        <CreateKeyModal
          onClose={close}
          onCreate={async (name, expiresIn) =>
            (await createKey.mutateAsync({ name, expiresIn })).key
          }
        />
      )}
    </section>
  );
}

/* ---------------- Connected apps ---------------- */

export function ConnectedAppsSection() {
  const appsQuery = useConnectedAppsQuery();
  const disconnectApp = useDisconnectApp();
  const apps = appsQuery.data?.items ?? [];
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [disconnectError, setDisconnectError] = useState('');

  const disconnect = async (a: ConnectedAppDto) => {
    setDisconnectError('');
    try {
      await disconnectApp.mutateAsync(a.id);
      setConfirming(null);
      setNotice(`Disconnected “${a.clientName}”.`);
    } catch (e) {
      setDisconnectError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section id="connected-apps" aria-labelledby="h-apps" className="s-card">
      <div className="s-head">
        <div className="grow">
          <h2 id="h-apps" className="s-h2">
            Connected apps
          </h2>
          <p className="s-sub">
            Apps you approved to use gx through OAuth, like Claude on the web,
            desktop and phone.
          </p>
        </div>
      </div>
      {appsQuery.isError ? (
        <div style={{ padding: '16px 20px' }}>
          <InlineError
            action={
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void appsQuery.refetch()}
              >
                Try again
              </button>
            }
          >
            {appsQuery.error.message}
          </InlineError>
        </div>
      ) : appsQuery.isPending ? (
        <p className="fg3" style={{ padding: '16px 20px', fontSize: 13.5 }}>
          Loading apps…
        </p>
      ) : apps.length === 0 ? (
        <div style={{ padding: '16px 20px' }}>
          <p className="fg2" style={{ margin: '0 0 10px', fontSize: 13.5 }}>
            No apps connected. To use gx from Claude on the web, desktop or
            phone, add a custom connector with this URL:
          </p>
          <CopyField value={MCP_URL} label="MCP server URL" />
        </div>
      ) : (
        <div style={{ overflowX: 'auto', position: 'relative' }}>
          {disconnectError && (
            <div style={{ padding: '0 20px 12px' }}>
              <InlineError>{disconnectError}</InlineError>
            </div>
          )}
          <table className="s-table" style={{ minWidth: 560 }}>
            <thead>
              <tr>
                <th scope="col">App</th>
                <th scope="col">Connected</th>
                <th scope="col">Last used</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {apps.map((a) => (
                <tr key={a.id}>
                  <td style={{ fontWeight: 500 }}>{a.clientName}</td>
                  <td className="fg2">
                    Connected {dayMonthYear(new Date(a.connectedAt))}
                  </td>
                  <td className={a.lastUsedAt ? 'fg2' : 'fg3'}>
                    {a.lastUsedAt
                      ? `Last used ${relativeTime(a.lastUsedAt)}`
                      : 'Never used'}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {confirming === a.id ? (
                      <span
                        className="row"
                        style={{ justifyContent: 'flex-end', gap: 6 }}
                      >
                        <span className="fg2" style={{ fontSize: 12.5 }}>
                          Disconnect {a.clientName}? It will need your approval
                          to connect again.
                        </span>
                        <button
                          type="button"
                          className="btn btn-sm btn-err-solid"
                          disabled={disconnectApp.isPending}
                          onClick={() => void disconnect(a)}
                        >
                          Disconnect
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setConfirming(null);
                            setDisconnectError('');
                          }}
                        >
                          Keep
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-del"
                        style={{ height: 30, fontSize: 13 }}
                        aria-label={`Disconnect ${a.clientName}`}
                        onClick={() => {
                          setConfirming(a.id);
                          setDisconnectError('');
                        }}
                      >
                        Disconnect
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p aria-live="polite" className="sr-only">
        {notice}
      </p>
    </section>
  );
}

/* ---------------- Connect your agent ---------------- */

/** Name of the key "Create key & fill in" creates. */
export const AGENT_SETUP_KEY_NAME = 'Agent setup';
export const FILL_IN_HINT = 'Create a key to fill in the command';

/**
 * Agent tabs with the two setup steps: "Add the MCP server" (needs a key) and
 * "Install the PRD skill" (never has a key). Shared by Settings and Onboarding.
 * While `apiKey` is null the MCP snippet shows `gx_…` and its Copy is disabled.
 */
export function AgentSetupSnippets({ apiKey }: { apiKey: string | null }) {
  const [tab, setTab] = useState<AgentId>('claude-code');
  const base = useId();
  const meta = useMeta();
  const agentSnippets = useMemo(
    () => buildAgentSnippets(meta.data ?? fallbackUrls()),
    [meta.data],
  );
  const snippet = agentSnippets.find((s) => s.id === tab)!;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const i = agentSnippets.findIndex((s) => s.id === tab);
    const n =
      (i + (e.key === 'ArrowRight' ? 1 : -1) + agentSnippets.length) %
      agentSnippets.length;
    setTab(agentSnippets[n].id);
    document.getElementById(`${base}-tab-${agentSnippets[n].id}`)?.focus();
  };

  return (
    <>
      <div
        role="tablist"
        aria-label="Agent"
        className="tabs"
        style={{ padding: 0 }}
        onKeyDown={onKeyDown}
      >
        {agentSnippets.map((s) => (
          <button
            key={s.id}
            id={`${base}-tab-${s.id}`}
            type="button"
            role="tab"
            aria-selected={tab === s.id}
            aria-controls={`${base}-panel`}
            tabIndex={tab === s.id ? 0 : -1}
            onClick={() => setTab(s.id)}
            style={{ height: 36, padding: '0 12px' }}
          >
            {s.label}
          </button>
        ))}
      </div>
      <div
        id={`${base}-panel`}
        role="tabpanel"
        aria-labelledby={`${base}-tab-${tab}`}
        style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <h3 style={{ fontSize: 13.5, fontWeight: 600 }}>
            Add the MCP server
          </h3>
          {snippet.intro && (
            <div className="fg3" style={{ fontSize: 12.5 }}>
              <Rich text={snippet.intro} />
            </div>
          )}
          <CopyField
            multiline
            value={snippet.code(apiKey ?? KEY_PLACEHOLDER)}
            label={`${snippet.label} MCP server snippet`}
            disabled={apiKey === null}
            disabledHint={FILL_IN_HINT}
          />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <h3 style={{ fontSize: 13.5, fontWeight: 600 }}>
            Install the PRD skill
          </h3>
          <div className="fg3" style={{ fontSize: 12.5 }}>
            <Rich
              text={`Adds \`/gx-prd\`, which writes a PRD gx Cloud accepts.`}
            />
          </div>
          <CopyField
            multiline
            value={snippet.install}
            label={`${snippet.label} PRD skill install command`}
          />
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <h3 style={{ fontSize: 13.5, fontWeight: 600 }}>Start a run</h3>
          <div className="fg3" style={{ fontSize: 12.5 }}>
            <Rich text={START_RUN_PROVIDER_NOTE} />
          </div>
        </div>
      </div>
    </>
  );
}

export function AgentSection() {
  const createKey = useCreateApiKey();
  // Kept only in component state: leaving the page drops the plaintext key.
  const [apiKey, setApiKey] = useState<string | null>(null);
  const [error, setError] = useState('');

  const create = async () => {
    setError('');
    try {
      const res = await createKey.mutateAsync({
        name: AGENT_SETUP_KEY_NAME,
        expiresIn: 'never',
      });
      setApiKey(res.key);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section id="agent" aria-labelledby="h-agent" className="s-card s-card-pad">
      <div className="s-head" style={{ padding: 0, border: 0 }}>
        <div className="grow">
          <h2 id="h-agent" className="s-h2">
            Connect your agent
          </h2>
        </div>
        {apiKey === null && (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void create()}
            disabled={createKey.isPending}
          >
            <Icon name="plus" size={14} strokeWidth={2.4} />
            {createKey.isPending ? 'Creating…' : 'Create key & fill in'}
          </button>
        )}
      </div>
      {error && <InlineError>{error}</InlineError>}
      {apiKey !== null && (
        <p
          style={{
            padding: '10px 12px',
            borderRadius: 8,
            background: 'var(--warn-bg)',
            fontSize: 13,
          }}
        >
          <strong style={{ color: 'var(--warn)' }}>Shown once.</strong> Key “
          {AGENT_SETUP_KEY_NAME}” is in the command below. Copy it now; we only
          keep a hash.
        </p>
      )}
      <AgentSetupSnippets apiKey={apiKey} />
    </section>
  );
}

/* ---------------- GitHub ---------------- */

const GITHUB_ERROR_CODES = Object.keys(
  GITHUB_ERROR_MESSAGES,
) as GitHubErrorCode[];

export function GitHubSection() {
  const connection = useGitHubConnection();
  const disconnectGitHub = useDisconnectGitHub();
  const [confirming, setConfirming] = useState(false);
  const [callbackError, setCallbackError] = useState('');
  const [picking, setPicking] = useState(false);
  const chooseRef = useRef<HTMLButtonElement>(null);
  const closePicker = useCallback(() => {
    setPicking(false);
    requestAnimationFrame(() => chooseRef.current?.focus());
  }, []);
  const location = useLocation();
  const navigate = useNavigate();

  // The OAuth callback lands here with ?github_error=…: show it once, then clean the URL.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const code = params.get('github_error');
    if (code === null) return;
    setCallbackError(
      GITHUB_ERROR_CODES.includes(code as GitHubErrorCode)
        ? gitHostText(GITHUB_ERROR_MESSAGES[code as GitHubErrorCode])
        : GITHUB_ERROR_MESSAGES.github_unavailable,
    );
    void navigate({ search: '', hash: location.hash }, { replace: true });
  }, [location.search, location.hash, navigate]);

  const gh = connection.data;
  const connectUrl = githubConnectUrl('settings');

  return (
    <section id="github" aria-labelledby="h-gh" className="s-card">
      <div className="s-head">
        <div className="grow">
          <h2 id="h-gh" className="s-h2">
            {gitHostName()}
          </h2>
          {gh?.connected ? (
            <p className="s-sub">
              Connected as <strong>{gh.login}</strong>
            </p>
          ) : (
            <p className="s-sub">
              Sign in with {gitHostName()} to choose which repos gx Cloud may
              use. We push only to each run's own branch.
            </p>
          )}
        </div>
        {gh && !gh.connected && (
          <a className="btn btn-primary" href={connectUrl}>
            Connect {gitHostName()}
          </a>
        )}
        {gh?.connected && gh.status === 'active' && (
          <button
            ref={chooseRef}
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => setPicking(true)}
          >
            Choose repos
          </button>
        )}
        {gh?.connected && !confirming && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setConfirming(true);
              disconnectGitHub.reset();
            }}
          >
            Disconnect
          </button>
        )}
      </div>
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '0 20px 12px',
        }}
      >
        {callbackError && <InlineError>{callbackError}</InlineError>}
        {connection.error && (
          <InlineError>{connection.error.message}</InlineError>
        )}
        {gh?.connected && confirming && (
          <div
            className="alert alert-warn"
            role="group"
            aria-label={gitHostText('Disconnect GitHub')}
          >
            <span className="grow">
              Runs can't use your repos until you reconnect. We also revoke our
              access on {gitHostName()}.
            </span>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={disconnectGitHub.isPending}
              onClick={() =>
                disconnectGitHub.mutate(undefined, {
                  onSuccess: () => setConfirming(false),
                })
              }
            >
              Disconnect {gitHostName()}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
          </div>
        )}
        {disconnectGitHub.error && (
          <InlineError>{disconnectGitHub.error.message}</InlineError>
        )}
        {gh?.connected && gh.status === 'revoked' && (
          <InlineError action={<a href={connectUrl}>Reconnect</a>}>
            {gitHostName()} access was revoked.
          </InlineError>
        )}
        {gh?.connected &&
          gh.status === 'active' &&
          gh.missingScopes.length > 0 && (
            <p className="alert alert-warn">
              <span className="grow">
                gx Cloud needs more access on {gitHostName()} (
                {gh.missingScopes.join(', ')}). Reconnect to grant it.
              </span>
              <a href={connectUrl}>Reconnect</a>
            </p>
          )}
        <p className="fg3" style={{ fontSize: 12.5, margin: 0 }}>
          Missing an organization's repos? If the organization restricts
          third-party apps, an organization owner must approve gx Cloud on{' '}
          {gitHostName()}.
        </p>
      </div>
      {gh?.connected && <RepoList />}
      {picking && <RepoPicker onClose={closePicker} />}
    </section>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function repoStatusNote(r: RepoDto): string | null {
  if (r.status === 'no_access')
    return gitHostText(
      "Your GitHub account can't reach this repo anymore. Runs can't use it.",
    );
  if (r.status === 'not_found')
    return gitHostText(
      "GitHub can't find this repo anymore. It may have been deleted or renamed.",
    );
  return null;
}

function RepoList() {
  const list = useRepos();
  if (list.isLoading)
    return (
      <div style={{ padding: '0 20px 16px' }}>
        <Skeleton lines={2} label="Loading your repos" />
      </div>
    );
  if (list.error)
    return (
      <div style={{ padding: '0 20px 16px' }}>
        <InlineError>{list.error.message}</InlineError>
      </div>
    );
  const items = list.data?.items ?? [];
  if (items.length === 0)
    return (
      <p
        className="fg3"
        style={{
          fontSize: 13,
          padding: '12px 20px',
          borderTop: '1px solid var(--border)',
          margin: 0,
        }}
      >
        No repos chosen yet. Choose the repos runs may use.
      </p>
    );
  return (
    <ul className="list" aria-label="Your repos">
      {items.map((r) => {
        const note = repoStatusNote(r);
        return (
          <li
            key={r.id}
            style={{
              padding: '12px 20px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            <div className="row wrap s-repo" style={{ gap: 12 }}>
              <span className="mono grow" style={{ fontSize: 13 }}>
                {r.fullName}
              </span>
              <span className="fg3" style={{ fontSize: 12.5 }}>
                base{' '}
                <span className="mono">
                  {r.defaultBaseBranch ?? 'default branch'}
                </span>{' '}
                · {plural(r.secrets.length, 'secret')} ·{' '}
                {plural(r.allowedHosts.length, 'host')}
              </span>
              <Link
                to={`/settings/repos/${r.fullName}`}
                style={{ fontSize: 13 }}
                aria-label={`Configure ${r.fullName}`}
              >
                Configure
              </Link>
            </div>
            {note && <InlineError>{note}</InlineError>}
          </li>
        );
      })}
    </ul>
  );
}

/* ---------------- AI access ---------------- */

/** "19 Nov" */
function formatDayMonth(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
  });
}

interface KeyCardText {
  provider: Provider;
  company: KeyCompany;
  keyLabel: string;
  keyRe: RegExp;
  formatError: string;
  placeholder: string;
  notSet: string;
  rejectedDuringRun: string;
  confirmDelete: string;
  noKeyHint: string;
}

const KEY_CARDS: Record<Provider, KeyCardText> = {
  claude: {
    provider: 'claude',
    company: 'anthropic',
    keyLabel: 'Anthropic API key',
    keyRe: ANTHROPIC_KEY_RE,
    formatError:
      'That doesn’t look like an Anthropic API key. It starts with sk-ant-.',
    placeholder: 'sk-ant-…',
    notSet: 'Not set · runs use your Claude subscription',
    rejectedDuringRun:
      'Anthropic rejected this key during a run. Replace it, or delete it to use your subscription.',
    confirmDelete: 'Delete the key? Runs switch to your subscription.',
    noKeyHint:
      'No key? Runs use your Claude subscription instead. You sign in once at the start of each run, from a link we show on the run page; you have 30 minutes.',
  },
  codex: {
    provider: 'codex',
    company: 'openai',
    keyLabel: 'OpenAI API key',
    keyRe: OPENAI_KEY_RE,
    formatError:
      'That doesn’t look like an OpenAI API key. It starts with sk-.',
    placeholder: 'sk-…',
    notSet: 'Not set · Codex runs sign in with your ChatGPT account',
    rejectedDuringRun:
      'OpenAI rejected this key during a run. Replace it, or delete it to sign in for each run.',
    confirmDelete: 'Delete the key? Codex runs switch to signing in.',
    noKeyHint:
      'No key? Codex runs ask you to sign in with your ChatGPT account for each run.',
  },
};

/** The Claude card where the server has one model of its own (`AI_MODEL`): any key, no subscription. */
const ownModelCard = (model: string): KeyCardText => ({
  ...KEY_CARDS.claude,
  keyLabel: `Key for ${model}`,
  keyRe: /\S/,
  formatError: 'Enter the key.',
  placeholder: '',
  notSet: 'Not set · runs need a key',
  rejectedDuringRun: 'This key was rejected during a run. Replace it.',
  confirmDelete: 'Delete the key? Runs can’t start without one.',
  noKeyHint: 'Whoever runs the model gives you the key.',
});

const ACCESS_MODE_LABELS = {
  api_key: 'Uses your API key',
  subscription: 'Signs in for each run',
} as const;

/** One provider's API key: add, replace and delete, and the access mode its runs default to. */
function ProviderKeyCard({ text }: { text: KeyCardText }) {
  const credentials = useCredentials();
  const saveKey = useSaveKey(text.company);
  const deleteKey = useDeleteKey(text.company);
  const key = credentials.data?.[text.company] ?? null;
  const mode = credentials.data?.defaultAccessMode[text.provider];
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [notice, setNotice] = useState('');
  const inputId = useId();
  const errId = useId();
  const headingId = `h-ai-${text.provider}`;

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (saveKey.isPending) return;
    const v = value.trim();
    if (!text.keyRe.test(v)) {
      setError(text.formatError);
      return;
    }
    const replacing = Boolean(key);
    // Don't keep the key in the page once it's sent.
    setValue('');
    setError('');
    setNotice('');
    saveKey.mutate(
      { apiKey: v },
      {
        onSuccess: () => {
          setNotice(replacing ? 'Key replaced.' : 'Key added.');
          setEditing(false);
        },
        onError: (err) => setError(err.message),
      },
    );
  };

  const remove = () => {
    setDeleteError('');
    deleteKey.mutate(undefined, {
      onSuccess: () => {
        setConfirmDelete(false);
        setNotice('Key deleted.');
      },
      onError: (err) => setDeleteError(err.message),
    });
  };

  const cancel = () => {
    setEditing(false);
    setValue('');
    setError('');
  };

  return (
    <div
      role="group"
      aria-labelledby={headingId}
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
    >
      <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
        <h3 id={headingId} className="s-label" style={{ margin: 0 }}>
          {PROVIDER_LABELS[text.provider]}
        </h3>
        {mode && !(ownModel() && !key) && (
          <Pill small tone={mode === 'api_key' ? 'ok' : 'neu'}>
            {ACCESS_MODE_LABELS[mode]}
          </Pill>
        )}
      </div>
      {key?.status === 'invalid' && (
        <InlineError>{text.rejectedDuringRun}</InlineError>
      )}
      <div
        className="row wrap"
        style={{
          gap: 12,
          padding: '12px 14px',
          borderRadius: 10,
          border: '1px solid var(--border2)',
        }}
      >
        <div style={{ flex: '1 1 260px' }}>
          <div style={{ fontWeight: 600 }}>{text.keyLabel}</div>
          {credentials.isPending ? (
            <div className="fg3" style={{ fontSize: 12.5 }}>
              Loading…
            </div>
          ) : key ? (
            <div className="mono fg2" style={{ fontSize: 12.5 }}>
              <span aria-label={`Key ending in ${key.hint.slice(-4)}`}>
                {key.hint}
              </span>{' '}
              <span className="fg3" style={{ fontFamily: 'var(--font-ui)' }}>
                · added {formatDayMonth(key.addedAt)}
              </span>
            </div>
          ) : credentials.isError ? (
            <div className="fg3" style={{ fontSize: 12.5 }}>
              Couldn’t load your key.
            </div>
          ) : (
            <div className="fg3" style={{ fontSize: 12.5 }}>
              {text.notSet}
            </div>
          )}
        </div>
        {!editing && !confirmDelete && credentials.isSuccess && (
          <>
            <button
              type="button"
              className="btn"
              style={{ height: 32 }}
              onClick={() => setEditing(true)}
            >
              {key ? 'Replace' : 'Add key'}
            </button>
            {key && (
              <button
                type="button"
                className="btn btn-del"
                style={{ height: 32 }}
                onClick={() => setConfirmDelete(true)}
              >
                Delete
              </button>
            )}
          </>
        )}
        {confirmDelete && (
          <span className="row wrap" style={{ gap: 8 }}>
            <span className="fg2" style={{ fontSize: 13 }}>
              {text.confirmDelete}
            </span>
            <button
              type="button"
              className="btn btn-err-solid"
              style={{ height: 32 }}
              disabled={deleteKey.isPending}
              onClick={remove}
            >
              {deleteKey.isPending ? 'Deleting…' : 'Delete key'}
            </button>
            <button
              type="button"
              className="btn"
              style={{ height: 32 }}
              onClick={() => {
                setConfirmDelete(false);
                setDeleteError('');
              }}
            >
              Cancel
            </button>
            {deleteError && (
              <span
                role="alert"
                className="field-error"
                style={{ flex: '1 1 100%' }}
              >
                {deleteError}
              </span>
            )}
          </span>
        )}
        {editing && (
          <form
            onSubmit={save}
            noValidate
            style={{
              flex: '1 1 100%',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <label htmlFor={inputId} className="s-label">
              {key ? `New ${text.keyLabel}` : text.keyLabel}
            </label>
            <div className="row wrap" style={{ gap: 8 }}>
              <input
                id={inputId}
                type="password"
                autoComplete="off"
                autoFocus
                className="input mono"
                placeholder={text.placeholder}
                style={{ flex: '1 1 260px', fontSize: 12.5 }}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  if (error) setError('');
                }}
                onKeyDown={(e) => e.key === 'Escape' && cancel()}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errId : undefined}
              />
              <button
                type="submit"
                className="btn btn-primary"
                disabled={saveKey.isPending}
              >
                {saveKey.isPending ? 'Checking…' : 'Save key'}
              </button>
              <button type="button" className="btn" onClick={cancel}>
                Cancel
              </button>
            </div>
            {error ? (
              <span id={errId} role="alert" className="field-error">
                {error}
              </span>
            ) : (
              <span className="hint">
                We store it encrypted and only ever show the last 4 characters.
              </span>
            )}
          </form>
        )}
      </div>
      <p aria-live="polite" className="sr-only">
        {notice}
      </p>
      <p className="fg2" style={{ fontSize: 13 }}>
        {text.noKeyHint}
      </p>
    </div>
  );
}

/** Settings › AI access: one card for each provider. Codex is hidden while `features.codex` is off. */
export function AiAccessSection() {
  const credentials = useCredentials();
  const codex = useSettings().data?.features.codex ?? false;
  const providers = PROVIDERS.filter((p) => p !== 'codex' || codex);

  const model = ownModel();
  return (
    <section
      id="ai-access"
      aria-labelledby="h-ai"
      className="s-card s-card-pad"
      style={{ gap: 18 }}
    >
      <div>
        <h2 id="h-ai" className="s-h2">
          AI access
        </h2>
        <p className="s-sub">How runs call the model.</p>
      </div>
      {credentials.isError && (
        <InlineError>{credentials.error.message}</InlineError>
      )}
      {providers.map((p) => (
        <ProviderKeyCard
          key={p}
          text={p === 'claude' && model ? ownModelCard(model) : KEY_CARDS[p]}
        />
      ))}
    </section>
  );
}

/* ---------------- Models ---------------- */

const MODEL_KINDS = [
  {
    kind: 'strong',
    label: 'Strong model',
    hint: 'Checks your PRD, plans the tasks, sets up the repo, decides escalations and runs the final tests.',
  },
  {
    kind: 'light',
    label: 'Light model',
    hint: 'Writes the code for each task.',
  },
] as const;

export function ModelsSection() {
  const settings = useSettings();
  const update = useUpdateSettings();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const s = settings.data;
  const codex = s?.features.codex ?? false;
  const first = codex ? (s?.defaultProvider ?? 'claude') : 'claude';
  const providers = [...PROVIDERS]
    .filter((p) => p !== 'codex' || codex)
    .sort((a, b) => Number(b === first) - Number(a === first));

  const change = (provider: Provider, kind: 'strong' | 'light', id: string) => {
    setNotice('');
    setError('');
    update.mutate(
      { models: { [provider]: { [kind]: id } } },
      {
        onSuccess: () => setNotice('Saved.'),
        onError: (err) => setError(err.message),
      },
    );
  };

  return (
    <section
      id="models"
      aria-labelledby="h-mo"
      className="s-card s-card-pad"
      style={{ gap: 14 }}
    >
      <h2 id="h-mo" className="s-h2">
        Models
      </h2>
      {providers.map((provider) => (
        <div
          key={provider}
          role="group"
          aria-labelledby={`h-mo-${provider}`}
          style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
        >
          <h3 id={`h-mo-${provider}`} className="s-label" style={{ margin: 0 }}>
            {PROVIDER_LABELS[provider]}
          </h3>
          {MODEL_KINDS.map(({ kind, label, hint }) => {
            const id = `model-${provider}-${kind}`;
            const fallback = DEFAULT_MODELS[provider][kind];
            return (
              <div
                key={kind}
                style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
              >
                <label htmlFor={id} className="s-label">
                  {label}
                </label>
                <select
                  id={id}
                  className="select"
                  style={{ maxWidth: 320 }}
                  value={s?.models[provider][kind] ?? fallback}
                  disabled={!s}
                  onChange={(e) => change(provider, kind, e.target.value)}
                  aria-describedby={`${id}-hint`}
                >
                  {PROVIDER_MODELS[provider].map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id === fallback ? `${m.label} (default)` : m.label}
                    </option>
                  ))}
                </select>
                <p id={`${id}-hint`} className="fg3" style={{ fontSize: 13 }}>
                  {hint}
                </p>
              </div>
            );
          })}
        </div>
      ))}
      {(error || settings.error) && (
        <InlineError>{error || settings.error?.message}</InlineError>
      )}
      <p aria-live="polite" className="fg2" style={{ fontSize: 13 }}>
        {notice}
      </p>
    </section>
  );
}

/* ---------------- Notifications ---------------- */

const CHANNELS: { label: string; channel: NotificationChannel }[] = [
  { label: 'Email', channel: 'email' },
  { label: 'In-app', channel: 'dashboard' },
  { label: 'Web push', channel: 'push' },
  { label: 'Slack', channel: 'slack' },
];
/** Every kind that is still sent (not those about working hours, which had a limit once). */
const EVENTS: { label: string; kind: NotificationKind }[] = [
  { label: 'Input needed', kind: 'input_needed' },
  { label: 'Reminder', kind: 'reminder' },
  { label: 'Sign-in needed', kind: 'sign_in_needed' },
  { label: 'PR ready', kind: 'pr_ready' },
  { label: 'No demo', kind: 'demo_skipped' },
  { label: gitHostText('Reconnect GitHub'), kind: 'github_needed' },
  { label: 'Run partly done', kind: 'run_partial' },
  { label: 'Run failed', kind: 'run_failed' },
];

export function NotificationsSection() {
  const prefsQuery = useNotificationPrefs();
  const setPref = useSetNotificationPref();
  const prefs = prefsQuery.data?.prefs;
  // Slack is behind SLACK_ENABLED on the server: its column shows only when it's on.
  const slackOn = useSettings().data?.features.slack === true;
  const slackQuery = useSlackConnection({ enabled: slackOn });
  const slack = slackQuery.data?.connected ? slackQuery.data : null;
  const channels = slackOn
    ? CHANNELS
    : CHANNELS.filter((c) => c.channel !== 'slack');
  const qc = useQueryClient();
  const [push, setPush] = useState<PushState | 'loading'>('loading');
  const [pushBusy, setPushBusy] = useState(false);
  const [pushErr, setPushErr] = useState('');

  useEffect(() => {
    let live = true;
    void getPushState().then((s) => live && setPush(s));
    return () => {
      live = false;
    };
  }, []);

  const toggle = (kind: NotificationKind, channel: NotificationChannel) => {
    if (!prefs) return;
    setPref.mutate({ kind, channel, enabled: !prefs[kind][channel] });
  };

  const pushAction = async (action: () => Promise<PushState>) => {
    setPushBusy(true);
    setPushErr('');
    try {
      setPush(await action());
    } catch (e) {
      setPushErr(
        e instanceof Error && e.message
          ? e.message
          : "Couldn't change web push. Try again.",
      );
    } finally {
      setPushBusy(false);
    }
  };

  const enablePush = () =>
    pushAction(async () => {
      const { publicKey } = await qc.fetchQuery({
        queryKey: PUSH_PUBLIC_KEY_KEY,
        queryFn: fetchPushPublicKey,
        staleTime: Infinity,
      });
      return subscribePush(publicKey);
    });

  const turnOffPush = () => pushAction(disablePush);

  return (
    <section id="notifications" aria-labelledby="h-no" className="s-card">
      <div className="s-head">
        <h2 id="h-no" className="s-h2">
          Notifications
        </h2>
      </div>
      {prefsQuery.error && (
        <div style={{ padding: '0 20px' }}>
          <InlineError>{prefsQuery.error.message}</InlineError>
        </div>
      )}
      {setPref.error && (
        <div style={{ padding: '0 20px' }}>
          <InlineError>{setPref.error.message}</InlineError>
        </div>
      )}
      <div
        style={{ overflowX: 'auto', position: 'relative' }}
        aria-busy={prefsQuery.isLoading || undefined}
      >
        <table className="s-table" style={{ minWidth: 560 }}>
          <thead>
            <tr>
              <th scope="col">Event</th>
              {channels.map((c) => (
                <th key={c.channel} scope="col" style={{ textAlign: 'center' }}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {EVENTS.map((ev) => (
              <tr key={ev.kind}>
                <th
                  scope="row"
                  style={{ fontWeight: 500, padding: '10px 12px 10px 20px' }}
                >
                  {ev.label}
                </th>
                {channels.map((c) => {
                  const needsSlack = c.channel === 'slack' && !slack;
                  const title = needsSlack ? 'Connect Slack first' : undefined;
                  return (
                    <td
                      key={c.channel}
                      style={{ padding: '6px 10px', textAlign: 'center' }}
                    >
                      <label className="s-check" title={title}>
                        <input
                          type="checkbox"
                          checked={prefs?.[ev.kind]?.[c.channel] ?? false}
                          disabled={!prefs || needsSlack}
                          title={title}
                          onChange={() => toggle(ev.kind, c.channel)}
                          aria-label={`${ev.label} by ${c.label}`}
                        />
                      </label>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div
        className="row wrap"
        style={{
          padding: '16px 20px',
          borderTop: '1px solid var(--border)',
          gap: 16,
          alignItems: 'flex-end',
        }}
      >
        <div
          aria-live="polite"
          style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
        >
          {push === 'unsupported' && (
            <span className="fg3" style={{ fontSize: 13, lineHeight: '38px' }}>
              This browser doesn't support web push.
            </span>
          )}
          {push === 'off' && (
            <button
              type="button"
              className="btn"
              style={{ height: 38 }}
              onClick={enablePush}
              disabled={pushBusy}
              aria-busy={pushBusy || undefined}
            >
              Enable web push in this browser
            </button>
          )}
          {push === 'on' && (
            <div className="row" style={{ gap: 8, height: 38 }}>
              <span
                className="row"
                style={{
                  gap: 6,
                  color: 'var(--ok)',
                  fontWeight: 600,
                  fontSize: 13,
                }}
              >
                <Icon name="check" size={14} strokeWidth={2.6} />
                Web push is on in this browser
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={turnOffPush}
                disabled={pushBusy}
              >
                Turn off
              </button>
            </div>
          )}
          {push === 'blocked' && (
            <span
              className="row"
              style={{
                gap: 6,
                height: 38,
                color: 'var(--warn)',
                fontWeight: 600,
                fontSize: 13,
              }}
            >
              <Icon name="alert" size={14} strokeWidth={2.2} />
              Blocked by the browser. Allow notifications in site settings.
            </span>
          )}
          {pushErr && (
            <span role="alert" className="field-error">
              {pushErr}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

/** Connect or disconnect the Slack webhook. Shown only while SLACK_ENABLED is on. */
function SlackConnect() {
  const [slackUrl, setSlackUrl] = useState('');
  const slackQuery = useSlackConnection();
  const connectSlackMutation = useConnectSlack();
  const disconnectSlack = useDisconnectSlack();
  const slack = slackQuery.data?.connected ? slackQuery.data : null;
  const [slackErr, setSlackErr] = useState('');

  const connectSlack = (e: React.FormEvent) => {
    e.preventDefault();
    const v = slackUrl.trim();
    if (!SLACK_WEBHOOK_RE.test(v) || v.length > 500) {
      setSlackErr(
        'Paste an incoming webhook URL that starts with https://hooks.slack.com/services/.',
      );
      return;
    }
    setSlackErr('');
    connectSlackMutation.mutate(
      { webhookUrl: v },
      {
        onSuccess: () => setSlackUrl(''),
        onError: (err) => setSlackErr(err.message),
      },
    );
  };

  return (
    <>
      {slack ? (
        <div
          style={{
            flex: '1 1 360px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <span className="s-label">Slack</span>
          <div className="row wrap" style={{ gap: 8 }}>
            <span
              className="row"
              style={{
                gap: 6,
                color: 'var(--ok)',
                fontWeight: 600,
                fontSize: 13,
              }}
            >
              <Icon name="check" size={14} strokeWidth={2.6} />
              Connected
            </span>
            <span className="mono fg3" style={{ fontSize: 12.5 }}>
              hooks.slack.com/{slack.hint}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={disconnectSlack.isPending}
              onClick={() => disconnectSlack.mutate()}
            >
              Disconnect
            </button>
          </div>
          {disconnectSlack.error && (
            <InlineError>{disconnectSlack.error.message}</InlineError>
          )}
        </div>
      ) : (
        <form
          onSubmit={connectSlack}
          noValidate
          style={{
            flex: '1 1 360px',
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <label htmlFor="slack-url" className="s-label">
            Slack webhook URL
          </label>
          <div className="row" style={{ gap: 8 }}>
            <input
              id="slack-url"
              className="input mono grow"
              style={{ fontSize: 12.5 }}
              placeholder="https://hooks.slack.com/services/…"
              value={slackUrl}
              onChange={(e) => {
                setSlackUrl(e.target.value);
                if (slackErr) setSlackErr('');
              }}
              aria-invalid={slackErr ? true : undefined}
              aria-describedby={slackErr ? 'slack-err' : undefined}
            />
            <button
              type="submit"
              className="btn"
              disabled={connectSlackMutation.isPending}
            >
              {connectSlackMutation.isPending ? 'Connecting…' : 'Connect Slack'}
            </button>
          </div>
          {slackErr && (
            <span id="slack-err" role="alert" className="field-error">
              {slackErr}
            </span>
          )}
        </form>
      )}
    </>
  );
}

/* ---------------- Integrations ---------------- */

/** Slack is "Coming soon" unless the server turns it on (`features.slack`, PRD 7.6). */
export function IntegrationsSection() {
  const slackOn = useSettings().data?.features.slack === true;
  return (
    <section id="integrations" aria-labelledby="h-in" className="s-card">
      <div className="s-head">
        <h2 id="h-in" className="s-h2">
          Integrations
        </h2>
      </div>
      {slackOn ? (
        <div
          className="s-row"
          data-testid="integration-slack"
          style={{ alignItems: 'flex-end' }}
        >
          <SlackConnect />
        </div>
      ) : (
        <div
          className="s-row"
          data-testid="integration-slack"
          aria-disabled="true"
          style={{ opacity: 0.55, cursor: 'default' }}
        >
          <div
            style={{
              flex: '1 1 auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
          >
            <span style={{ fontWeight: 600 }}>Slack</span>
            <span className="fg3" style={{ fontSize: 13 }}>
              Get notifications in a Slack channel.
            </span>
          </div>
          <Pill tone="neu" small>
            Coming soon
          </Pill>
        </div>
      )}
    </section>
  );
}

/* ---------------- Appearance ---------------- */

const THEME_OPTIONS: { id: ThemePref; label: string }[] = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
];
const SIDE_OPTIONS: { id: ControlsSide; label: string }[] = [
  { id: 'right', label: 'Right' },
  { id: 'left', label: 'Left' },
];

export function AppearanceSection() {
  const { pref, setPref } = useTheme();
  const [side, setSide] = useControlsSide();
  return (
    <section
      id="appearance"
      aria-labelledby="h-ap"
      className="s-card s-card-pad"
      style={{ gap: 14 }}
    >
      <h2 id="h-ap" className="s-h2">
        Appearance
      </h2>
      <div className="s-kv">
        <span className="k">Theme</span>
        <div role="group" aria-label="Theme" className="segmented">
          {THEME_OPTIONS.map((o) => (
            <button
              key={o.id}
              type="button"
              aria-pressed={pref === o.id}
              onClick={() => setPref(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>
      <div className="s-kv">
        <span className="k">Controls on</span>
        <div
          role="group"
          aria-label="Controls on"
          aria-describedby="controls-side-hint"
          className="segmented"
        >
          {SIDE_OPTIONS.map((o) => (
            <button
              key={o.id}
              type="button"
              aria-pressed={side === o.id}
              onClick={() => setSide(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>
      <span id="controls-side-hint" className="hint">
        Where buttons and navigation go on touch screens. Saved on this device.
      </span>
    </section>
  );
}

/* ---------------- Sign-in methods ---------------- */

export function SignInMethodsSection() {
  const me = useMe();
  const methods = useAuthMethods();
  const connection = useGitHubConnection();
  const unlinkGoogle = useUnlinkGoogle();
  const setPasswordEmail = useSetPasswordEmail();
  const [pwOpen, setPwOpen] = useState(false);
  const [pw, setPw] = useState({ current: '', next: '' });
  const [pwErr, setPwErr] = useState('');
  const [pwDone, setPwDone] = useState(false);
  const [emailSent, setEmailSent] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const changePassword = useChangePassword();
  const location = useLocation();
  const navigate = useNavigate();

  // The provider callback lands here with ?auth_linked= or ?auth_error=: show it once, then clean the URL.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const linked = params.get('auth_linked');
    const code = params.get('auth_error');
    if (linked === null && code === null) return;
    if (code !== null) {
      const provider =
        params.get('provider') === 'github' ? 'github' : 'google';
      setNotice({
        ok: false,
        text:
          authErrorMessage(code, provider) ??
          "Couldn't finish that sign-in. Try again.",
      });
    } else if (linked === 'google') {
      setNotice({ ok: true, text: 'Google linked.' });
    }
    params.delete('auth_linked');
    params.delete('auth_error');
    params.delete('provider');
    const search = params.toString();
    void navigate(
      { search: search ? `?${search}` : '', hash: location.hash },
      { replace: true },
    );
  }, [location.search, location.hash, navigate]);

  const savePw = (e: React.FormEvent) => {
    e.preventDefault();
    if (changePassword.isPending) return;
    if (!pw.current) return setPwErr('Enter your current password.');
    if (pw.next.length < 12)
      return setPwErr('Use at least 12 characters for the new password.');
    setPwErr('');
    changePassword.mutate(
      { currentPassword: pw.current, newPassword: pw.next },
      {
        onSuccess: () => {
          setPwDone(true);
          setPwOpen(false);
          setPw({ current: '', next: '' });
        },
        onError: (err) =>
          setPwErr(err.message || "Couldn't change your password. Try again."),
      },
    );
  };

  const gh = connection.data;
  const user = me.data;

  return (
    <section
      id="sign-in-methods"
      aria-labelledby="h-sim"
      className="s-card s-card-pad"
      style={{ gap: 14 }}
    >
      <h2 id="h-sim" className="s-h2">
        Sign-in methods
      </h2>
      {notice && (
        <p
          className={notice.ok ? 'alert' : 'alert alert-warn'}
          role={notice.ok ? 'status' : 'alert'}
        >
          {notice.text}
        </p>
      )}
      {!user ? null : !user.hasPassword ? (
        <div className="s-kv">
          <span className="k">Password</span>
          <span className="grow fg2" aria-live="polite">
            {emailSent
              ? 'We emailed you a link to set your password.'
              : 'No password yet.'}
          </span>
          {!emailSent && (
            <button
              type="button"
              className="btn"
              style={{ height: 32 }}
              disabled={setPasswordEmail.isPending}
              onClick={() => {
                setPasswordEmail.reset();
                setPasswordEmail.mutate(
                  { email: user.email },
                  { onSuccess: () => setEmailSent(true) },
                );
              }}
            >
              Set a password
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="s-kv">
            <span className="k">Password</span>
            <span className="grow fg2" aria-live="polite">
              {pwDone
                ? 'Changed. Other devices were logged out.'
                : '••••••••••••'}
            </span>
            {!pwOpen && (
              <button
                type="button"
                className="btn"
                style={{ height: 32 }}
                onClick={() => {
                  setPwDone(false);
                  setPwOpen(true);
                }}
              >
                Change password
              </button>
            )}
          </div>
          {pwOpen && (
            <form
              onSubmit={savePw}
              noValidate
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                maxWidth: 420,
                marginLeft: 132,
              }}
              className="pw-form"
            >
              <div className="field">
                <label htmlFor="pw-current">Current password</label>
                <input
                  id="pw-current"
                  type="password"
                  autoComplete="current-password"
                  autoFocus
                  className="input"
                  value={pw.current}
                  onChange={(e) => setPw({ ...pw, current: e.target.value })}
                />
              </div>
              <div className="field">
                <label htmlFor="pw-next">New password</label>
                <input
                  id="pw-next"
                  type="password"
                  autoComplete="new-password"
                  className="input"
                  value={pw.next}
                  onChange={(e) => setPw({ ...pw, next: e.target.value })}
                  aria-describedby="pw-hint"
                />
                <span id="pw-hint" className="hint">
                  At least 12 characters. Other devices will be logged out.
                </span>
              </div>
              {pwErr && (
                <span role="alert" className="field-error">
                  {pwErr}
                </span>
              )}
              <div className="row" style={{ gap: 8 }}>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={changePassword.isPending}
                >
                  {changePassword.isPending ? 'Saving…' : 'Save password'}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setPwOpen(false);
                    setPwErr('');
                    setPw({ current: '', next: '' });
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </>
      )}
      {setPasswordEmail.error && (
        <InlineError>{setPasswordEmail.error.message}</InlineError>
      )}
      {methods.data?.google !== false && (
        <div className="s-kv">
          <span className="k">Google</span>
          {user?.google ? (
            <>
              <span className="grow fg2">Linked as {user.google.email}</span>
              <button
                type="button"
                className="btn"
                style={{ height: 32 }}
                disabled={unlinkGoogle.isPending}
                onClick={() => {
                  unlinkGoogle.reset();
                  unlinkGoogle.mutate();
                }}
              >
                Unlink
              </button>
            </>
          ) : (
            <>
              <span className="grow fg2">Not linked</span>
              <a
                className="btn"
                style={{ height: 32 }}
                href={apiUrl('/api/v1/auth/google/start?intent=link')}
              >
                Link Google
              </a>
            </>
          )}
        </div>
      )}
      {unlinkGoogle.error && (
        <span role="alert" className="field-error">
          {unlinkGoogle.error.message}
        </span>
      )}
      <div className="s-kv">
        <span className="k">{gitHostName()}</span>
        {gh?.connected ? (
          <>
            <span className="grow fg2">Connected as @{gh.login}</span>
            <a href="#github">Manage in the {gitHostName()} section</a>
          </>
        ) : (
          <span className="grow fg2">Not connected</span>
        )}
      </div>
    </section>
  );
}

/* ---------------- Account ---------------- */

export function AccountSection({ keyCount }: { keyCount: number }) {
  const me = useMe();
  // Empty until `/me` answers: nothing to type against, so the button stays off.
  const email = me.data?.email ?? '';
  const summary = useAccountSummary();
  const deleteAccount = useDeleteAccount();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState('');
  const confirmed =
    email !== '' && confirm.trim().toLowerCase() === email.toLowerCase();

  const removeAccount = (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmed || deleteAccount.isPending) return;
    deleteAccount.mutate(
      { confirmEmail: confirm.trim() },
      {
        onSuccess: () =>
          navigate('/signup', {
            replace: true,
            state: { notice: 'Your account and all its data were deleted.' },
          }),
      },
    );
  };

  const n = keyCount;
  // Loading or failed: no number, and the line still says what goes.
  const runCount = summary.data?.runCount;
  const runsLine =
    runCount === undefined
      ? 'All your runs, their transcripts and decisions'
      : runCount === 1
        ? '1 run, its transcript and decisions'
        : `${runCount} runs, their transcripts and decisions`;
  const liveRuns = summary.data?.liveRunCount ?? 0;

  return (
    <section
      id="account"
      aria-labelledby="h-ac"
      className="s-card s-card-pad"
      style={{ gap: 14 }}
    >
      <h2 id="h-ac" className="s-h2">
        Account
      </h2>
      <div className="s-kv">
        <span className="k">Email</span>
        <span className="grow">{email || '…'}</span>
      </div>
      <div className="s-danger">
        <h3
          style={{ fontSize: 15, fontWeight: 600, color: 'var(--err)' }}
          className="row"
        >
          <Icon name="alert" size={16} strokeWidth={2.2} />
          Delete account
        </h3>
        <p className="fg2" style={{ fontSize: 13.5 }}>
          This deletes, right away and for good:
        </p>
        <ul
          style={{
            margin: 0,
            paddingLeft: 18,
            fontSize: 13.5,
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          <li>{runsLine}</li>
          <li>
            {n} API key{n === 1 ? '' : 's'} (your agents stop working)
          </li>
          <li>Your Anthropic API key and repo environment variables</li>
          <li>
            The {gitHostName()} connection (uninstall the app on {gitHostName()}{' '}
            too)
          </li>
        </ul>
        {liveRuns > 0 && (
          <p className="fg2" style={{ fontSize: 13.5 }}>
            {liveRuns === 1
              ? '1 run is still working. Deleting your account cancels it first.'
              : `${liveRuns} runs are still working. Deleting your account cancels them first.`}
          </p>
        )}
        <p className="fg3" style={{ fontSize: 13 }}>
          Pull requests already opened on {gitHostName()} stay there.
        </p>
        <form
          onSubmit={removeAccount}
          style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
        >
          <label htmlFor="delete-confirm" className="s-label">
            Type <span className="mono">{email || '…'}</span> to confirm
          </label>
          <div className="row wrap" style={{ gap: 8 }}>
            <input
              id="delete-confirm"
              className="input"
              autoComplete="off"
              style={{ flex: '1 1 260px' }}
              value={confirm}
              onChange={(e) => {
                setConfirm(e.target.value);
                if (deleteAccount.error) deleteAccount.reset();
              }}
            />
            <button
              type="submit"
              className={`btn ${confirmed ? 'btn-err-solid' : 'btn-err-off'}`}
              disabled={!confirmed || deleteAccount.isPending}
            >
              {deleteAccount.isPending ? 'Deleting…' : 'Delete account'}
            </button>
          </div>
          {deleteAccount.error && (
            <span role="alert" className="field-error">
              {deleteAccount.error.message}
            </span>
          )}
        </form>
      </div>
    </section>
  );
}
