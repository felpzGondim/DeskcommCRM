/**
 * ENCAMINHAR MÍDIA ESPERA O SERVIDOR, E A ESPERA NÃO CONVIDA A ENCAMINHAR DE NOVO.
 *
 * Em 18/12, encaminhar um vídeo de ~16 MB falhou três vezes: o servidor esperava
 * o WAHA só 30s, e o navegador também desistia em 30s. Com o teto do servidor em
 * 180s (upstream #4422), o encaminhamento de mídia passa a esperar 210s, o mesmo
 * prazo do envio de mídia do Inbox. Texto continua nos 30s padrão.
 *
 * Usa o `apiClient` DE VERDADE (só o `fetch` é dublê), com relógio falso.
 *
 * Sabotagem: tirar o `timeoutMs` do hook deixa o caso do vídeo VERMELHO; tirar a
 * guarda de `emVoo` do `limparIntencao` deixa o caso do fechamento VERMELHO.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useEncaminharMensagem } from "@/hooks/inbox/useEncaminharMensagem";
import { PRAZO_DO_ENVIO_DE_MIDIA_MS } from "@/hooks/inbox/useSendMessage";
import { TETO_DE_MIDIA_MS } from "@/lib/waha/teto-de-midia";

vi.mock("@/components/feedback/ApiErrorToast", () => ({ showApiError: vi.fn() }));

const MSG = "22222222-2222-4222-8222-222222222222";
const DESTINO = "44444444-4444-4444-8444-444444444444";

function servidorQueDemora(atrasoMs: number) {
  return vi.fn(
    (_url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const t = setTimeout(() => {
          resolve(
            new Response(JSON.stringify({ data: { id: "m2", status: "sent" } }), {
              status: 201,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }, atrasoMs);
        init.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          reject(init.signal?.reason);
        });
      }),
  );
}

function montar() {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return renderHook(() => useEncaminharMensagem(), { wrapper });
}

async function encaminharEsperando(comMidia: boolean, atrasoMs: number) {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", servidorQueDemora(atrasoMs));
  const hook = montar();
  let resultado: "encaminhou" | "desistiu" | null = null;
  act(() => {
    hook.result.current
      .mutateAsync({ id: MSG, conversationIdDestino: DESTINO, comMidia })
      .then(() => { resultado = "encaminhou"; }, () => { resultado = "desistiu"; });
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(atrasoMs + 1_000); });
  return resultado;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("encaminhar mídia: o navegador espera o servidor", () => {
  it("o prazo do encaminhamento de mídia fica acima do teto do servidor", () => {
    expect(PRAZO_DO_ENVIO_DE_MIDIA_MS).toBeGreaterThan(TETO_DE_MIDIA_MS);
  });

  it("vídeo cujo servidor responde no limite do teto (180s) chega como encaminhado, sem abort", async () => {
    const resultado = await encaminharEsperando(true, TETO_DE_MIDIA_MS);
    expect(resultado, "o navegador desistiu antes do servidor").toBe("encaminhou");
  });

  it("texto continua no prazo padrão: resposta depois de 30s é cortada", async () => {
    const resultado = await encaminharEsperando(false, 31_000);
    expect(resultado).toBe("desistiu");
  });
});

describe("encaminhar: fechar o diálogo durante a espera não libera um segundo envio", () => {
  it("fechar e escolher o mesmo destino de novo, ainda em voo, não gera outro POST", async () => {
    let responder!: (v: unknown) => void;
    const fetchMock = vi.fn(
      () => new Promise<Response>((resolve) => {
        responder = (v) =>
          resolve(new Response(JSON.stringify(v), { status: 201, headers: { "Content-Type": "application/json" } }));
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const hook = montar();
    const vars = { id: MSG, conversationIdDestino: DESTINO, comMidia: true };

    await act(async () => {
      hook.result.current.mutate(vars);
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // O diálogo "fecha" (limpa a intenção) e a pessoa escolhe o mesmo destino.
    await act(async () => {
      hook.result.current.limparIntencao();
      hook.result.current.mutate(vars);
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      responder({ data: { id: "m2", status: "sent" } });
      await Promise.resolve();
    });

    // Concluído, um encaminhamento deliberado volta a sair.
    await act(async () => {
      hook.result.current.limparIntencao();
      hook.result.current.mutate(vars);
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
