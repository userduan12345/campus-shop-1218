import { createDatabaseClient, createSiteContext, requireUser, errorResponse, BackendError } from './_qoder/backend.mjs';
import { application } from './routes.mjs';
import { createChatHandler } from './chat.mjs';

const chat = createChatHandler({
  getEnv: name => Deno.env.get(name),
  requireUser: ctx => requireUser(ctx),
});

const handle = application({
  db: createDatabaseClient(),
  BackendError,
  getEnv: name => Deno.env.get(name),
  chat,
});

Deno.serve(async request => {
  let context;
  try {
    context = createSiteContext(request, { forwardApplicationCredentials: true });
    return await handle(context);
  } catch (error) {
    return errorResponse(error, context?.requestId);
  }
});
