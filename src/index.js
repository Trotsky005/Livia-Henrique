// Ponto de entrada do Worker: /api/* vai para o servidor; o resto é o site (pasta public)
import { onRequest, paginaCha } from "../functions/api/[[path]].js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return onRequest({ request, env, ctx });
    }
    if (url.pathname.startsWith("/cha/")) {
      return paginaCha(request, env);
    }
    return env.ASSETS.fetch(request);
  },
};
