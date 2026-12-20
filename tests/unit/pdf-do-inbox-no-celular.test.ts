// @vitest-environment node
/**
 * #5466 — o PDF do cartão do Inbox abre no celular (porte de 0705e752c).
 *
 * No app instalado no Android a aba nova é navegação "de fora" e, sob
 * SameSite=Strict, o cookie não viaja. Nesta base o `proxy.ts` responde 401 JSON
 * para `/api/*` sem sessão ANTES da rota, então a ponte mora no proxy (e também
 * na rota, por defesa em profundidade). A ponte é um documento nosso, sem mídia,
 * que refaz a MESMA URL same-origin; a volta sem sessão continua 401.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sessao = vi.hoisted(() => ({ user: null as null | { id: string } }));

vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({
    auth: { getUser: async () => ({ data: { user: sessao.user }, error: null }) },
  }),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/auth/server", () => ({ loadAuthUser: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({ orgAtivaDaApi: vi.fn() }));
vi.mock("@/lib/branding/saida", () => ({ marcaDaSaida: async () => ({ nome: "CRM" }) }));

import { GET } from "@/app/api/v1/messages/[id]/media/route";
import { navegacaoDeFora } from "@/lib/auth/navegacao-de-fora";
import { createClient } from "@/lib/supabase/server";
import { proxy } from "@/proxy";

const MENSAGEM = "55555555-5555-4555-8555-555555555555";
const ROTA = `/api/v1/messages/${MENSAGEM}/media`;

function pedido(
  caminho: string,
  iniciador: string | null,
  modo: string | null = "navigate",
  method = "GET",
): NextRequest {
  const headers: Record<string, string> = {};
  if (modo) headers["sec-fetch-mode"] = modo;
  if (iniciador) headers["sec-fetch-site"] = iniciador;
  return new NextRequest(`https://crm.exemplo${caminho}`, { headers, method });
}

describe("#5466 — proxy: o PDF do Inbox no celular", () => {
  beforeEach(() => {
    sessao.user = null;
  });

  it("[DISCRIMINA] aba nova de fora, sem cookie: ponte para a MESMA rota, não 401 JSON", async () => {
    const res = await proxy(pedido(ROTA, "none"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html).not.toContain("unauthenticated");
    expect(html).toContain(`window.location.replace("${ROTA}")`);
    expect(html).not.toContain("token=");
    expect(html).not.toContain("whatsapp-media");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("link de outro site (cross-site) também volta pela ponte, com a query inteira", async () => {
    const res = await proxy(pedido(`${ROTA}?formato=aac`, "cross-site"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`window.location.replace("${ROTA}?formato=aac")`);
  });

  it("a volta da ponte é same-origin e sem sessão: 401 JSON — a sessão continua exigida", async () => {
    const res = await proxy(pedido(ROTA, "same-origin"));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "unauthenticated" } });
  });

  it("fetch de fora (não é navegação): 401 JSON", async () => {
    const res = await proxy(pedido(ROTA, "cross-site", "cors"));
    expect(res.status).toBe(401);
  });

  it("navegador sem Sec-Fetch-*: 401 JSON (conservador)", async () => {
    const res = await proxy(pedido(ROTA, null, null));
    expect(res.status).toBe(401);
  });

  it("outras rotas de API sem sessão continuam 401 JSON mesmo em navegação de fora", async () => {
    for (const caminho of [
      "/api/v1/conversations",
      `/api/v1/messages/${MENSAGEM}`,
      `/api/v1/messages/${MENSAGEM}/media/extra`,
    ]) {
      const res = await proxy(pedido(caminho, "none"));
      expect(res.status, caminho).toBe(401);
    }
  });

  it("com sessão, a mídia segue para a rota como antes", async () => {
    sessao.user = { id: "u-1" };
    const res = await proxy(pedido(ROTA, "none"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });
});

describe("#5466 — rota de mídia: ponte por defesa em profundidade", () => {
  beforeEach(() => {
    vi.mocked(createClient).mockResolvedValue({
      auth: { getUser: async () => ({ data: { user: null }, error: null }) },
    } as never);
  });
  const params = { params: Promise.resolve({ id: MENSAGEM }) };

  it("sem sessão e navegação de fora: ponte, sem mídia", async () => {
    const res = await GET(pedido(ROTA, "none"), params);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(`window.location.replace("${ROTA}")`);
  });

  it("sem sessão e volta same-origin: 401 JSON", async () => {
    const res = await GET(pedido(ROTA, "same-origin"), params);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: { code: "unauthenticated", message: "Auth required." },
    });
  });
});

describe("navegacaoDeFora", () => {
  it("só GET de topo iniciado fora", () => {
    expect(navegacaoDeFora(pedido(ROTA, "none"))).toBe(true);
    expect(navegacaoDeFora(pedido(ROTA, "cross-site"))).toBe(true);
    expect(navegacaoDeFora(pedido(ROTA, "same-site"))).toBe(false);
    expect(navegacaoDeFora(pedido(ROTA, "none", "navigate", "POST"))).toBe(false);
  });
});
