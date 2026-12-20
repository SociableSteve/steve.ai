# Factory frontend

A React + TypeScript client built with Vite. It retains the persisted
conversation experience and adds a mission overview and detail view backed by the
mission API. The Vite development server proxies `/api` to `http://127.0.0.1:3000`; no separate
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

The Product Owner captures understood objectives as persistent missions. The mission overview distinguishes briefs still being defined from those ready for engineering; details show the objective, requirements, acceptance criteria, constraints, status and originating conversation. Completed missions can be archived and viewed in the separate Archived missions filter, where they can be restored to the active list. Archiving preserves the mission brief and engineering execution history. Use the workspace switcher to move between missions and conversations.
