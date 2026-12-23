import { TypeOrmAdapter } from '../../../src/adapter/typeorm-adapter';
import { catalogModels } from '../../core/support/catalog';
import { serveCatalog } from '../../core/support/app';
import seed from '../../core/support/catalog-seed.json';
import { openCatalog, seedCatalog } from './database';

interface Request {
  body: unknown;
}
interface Response {
  json(body: unknown): void;
  status(code: number): Response;
}

/** Serves the contract's application on a real database for `contract/run.mjs`. */
async function main(port: number): Promise<void> {
  const dataSources = await openCatalog();
  const adapter = new TypeOrmAdapter(dataSources);
  const { app, runtime, logs } = await serveCatalog({ adapter });
  const express = app.getHttpAdapter().getInstance() as {
    post(path: string, handler: (request: Request, response: Response) => void): void;
    get(path: string, handler: (request: Request, response: Response) => void): void;
  };
  express.post('/admin/login', (request, response) => {
    const { email } = request.body as { email?: string };
    const user = seed.main.users.find((candidate) => candidate.email === email);
    response.json({ token: `user-${user?.id ?? 0}` });
  });
  express.get('/__reset', (_request, response) => {
    seedCatalog(dataSources)
      .then(() => runtime.cache.invalidate(catalogModels.map(({ ref }) => adapter.metadata.describe(ref))))
      .then(() => response.json({}))
      .catch((error: unknown) => response.status(500).json({ error: String(error) }));
  });
  await seedCatalog(dataSources);
  await app.listen(port, '127.0.0.1');
  console.log('ready');
  setInterval(() => logs.splice(0).forEach((line) => console.log(line.slice(0, 1500))), 200);
}

main(Number(process.argv[2] ?? 18_200)).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
