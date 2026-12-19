# Factory frontend

A small React + TypeScript conversation client built with Vite. It uses the
backend's existing conversation, message, turn, usage and SSE endpoints. The
Vite development server proxies `/api` to `http://127.0.0.1:3000`; no separate
CORS configuration is required for local development.

## Run locally

Start the backend first (see [`../backend/README.md`](../backend/README.md)), then
in another terminal:

```sh
cd factory/frontend
npm ci
npm run dev
```

Open the local URL printed by Vite. For a production bundle, run `npm run build`;
run `npm test` for the React user-journey suite.

Conversation messages and their event cursor are loaded together from the API.
When returning to an in-flight turn, the client reconnects to its persisted SSE
cursor, so already-rendered text is not appended a second time. Switching the
selected conversation closes only that browser stream; the backend execution
continues independently.
