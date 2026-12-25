import {
  CreateReviewerBody,
  UpdateReviewerBody,
  type ListReviewersResponse,
  type ReviewerDto,
  type ReviewerRepoFileResponse,
  PutSecretBody,
  SelectRepoBody,
  UpdateRepoBody,
  type ListGitHubReposResponse,
  type ListReposResponse,
  type RepoDto,
} from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { parse } from '../../lib/validate.js';
import {
  createReviewer,
  deleteReviewer,
  getReviewerRepoFile,
  listReviewers,
  updateReviewer,
} from './reviewers.js';
import {
  clearSetup,
  deleteSecret,
  getOwnedRepo,
  getRepoByName,
  getRepoDto,
  listGitHubRepos,
  listRepos,
  putSecret,
  selectRepo,
  unselectRepo,
  updateRepo,
} from './service.js';

type IdParams = { Params: { id: string } };
type ReviewerParams = { Params: { id: string; reviewerId: string } };
type SecretParams = { Params: { id: string; name: string } };

export const reposRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get(
    '/github/repos',
    async (req, reply): Promise<ListGitHubReposResponse> => {
      const user = await requireUser(req, reply);
      return { items: await listGitHubRepos(deps, user.id) };
    },
  );

  app.get('/repos', async (req, reply): Promise<ListReposResponse> => {
    const user = await requireUser(req, reply);
    return { items: await listRepos(deps.db, user.id) };
  });

  app.post('/repos', async (req, reply): Promise<RepoDto> => {
    const user = await requireUser(req, reply);
    const body = parse(SelectRepoBody, req.body);
    const repo = await selectRepo(deps, user.id, body.fullName);
    void reply.status(201);
    return repo;
  });

  // The whole rest of the path is the name: GitLab projects can be in nested groups.
  app.get<{ Params: { '*': string } }>(
    '/repos/by-name/*',
    async (req, reply): Promise<RepoDto> => {
      const user = await requireUser(req, reply);
      return getRepoByName(deps.db, user.id, req.params['*']);
    },
  );

  app.get<IdParams>('/repos/:id', async (req, reply): Promise<RepoDto> => {
    const user = await requireUser(req, reply);
    return getRepoDto(
      deps.db,
      await getOwnedRepo(deps.db, user.id, req.params.id),
    );
  });

  app.patch<IdParams>('/repos/:id', async (req, reply): Promise<RepoDto> => {
    const user = await requireUser(req, reply);
    const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
    const body = parse(UpdateRepoBody, req.body);
    return updateRepo(deps, user.id, repo, body);
  });

  app.delete<IdParams>('/repos/:id', async (req, reply) => {
    const user = await requireUser(req, reply);
    const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
    await unselectRepo(deps.db, repo.id);
    return reply.status(204).send();
  });

  app.put<SecretParams>('/repos/:id/secrets/:name', async (req, reply) => {
    const user = await requireUser(req, reply);
    const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
    // No zod issues in the error: they would echo the value back.
    const body = PutSecretBody.safeParse(req.body);
    if (!body.success)
      throw new AppError(
        400,
        'invalid_secret_value',
        'Enter a value of at most 64 KB.',
      );
    await putSecret(
      deps.db,
      repo.id,
      req.params.name,
      body.data.value,
      deps.crypto,
    );
    return reply.status(204).send();
  });

  app.delete<SecretParams>('/repos/:id/secrets/:name', async (req, reply) => {
    const user = await requireUser(req, reply);
    const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
    await deleteSecret(deps.db, repo.id, req.params.name);
    return reply.status(204).send();
  });

  app.delete<IdParams>('/repos/:id/setup', async (req, reply) => {
    const user = await requireUser(req, reply);
    const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
    await clearSetup(deps.db, repo.id);
    return reply.status(204).send();
  });

  app.get<IdParams>(
    '/repos/:id/reviewers',
    async (req, reply): Promise<ListReviewersResponse> => {
      const user = await requireUser(req, reply);
      const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
      return { items: await listReviewers(deps, repo) };
    },
  );

  app.post<IdParams>(
    '/repos/:id/reviewers',
    async (req, reply): Promise<ReviewerDto> => {
      const user = await requireUser(req, reply);
      const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
      const body = parse(CreateReviewerBody, req.body);
      const dto = await createReviewer(deps, repo, body);
      void reply.status(201);
      return dto;
    },
  );

  app.patch<ReviewerParams>(
    '/repos/:id/reviewers/:reviewerId',
    async (req, reply): Promise<ReviewerDto> => {
      const user = await requireUser(req, reply);
      const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
      const body = parse(UpdateReviewerBody, req.body);
      return updateReviewer(deps, repo, req.params.reviewerId, body);
    },
  );

  app.delete<ReviewerParams>(
    '/repos/:id/reviewers/:reviewerId',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
      await deleteReviewer(deps, repo, req.params.reviewerId);
      return reply.status(204).send();
    },
  );

  app.get<ReviewerParams>(
    '/repos/:id/reviewers/:reviewerId/repo-file',
    async (req, reply): Promise<ReviewerRepoFileResponse> => {
      const user = await requireUser(req, reply);
      const repo = await getOwnedRepo(deps.db, user.id, req.params.id);
      return getReviewerRepoFile(deps, user.id, repo, req.params.reviewerId);
    },
  );
};
