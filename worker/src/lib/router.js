// Minimal parameterized router for memory API routes.
// Matches paths like /api/memories/:id, /api/memories/:id/history, etc.

export function createRouter(routes) {
  const compiled = routes.map((r) => ({
    ...r,
    regex: new RegExp(`^${r.path.replace(/:[^/]+/g, '([^/]+)')}$`),
    paramNames: [...r.path.matchAll(/:([^/]+)/g)].map((m) => m[1]),
  }));

  return {
    match(pathname) {
      for (const r of compiled) {
        const match = pathname.match(r.regex);
        if (match) {
          const params = {};
          for (let i = 0; i < r.paramNames.length; i++) {
            params[r.paramNames[i]] = match[i + 1];
          }
          return { handler: r.handler, params, methods: r.methods };
        }
      }
      return null;
    },
  };
}