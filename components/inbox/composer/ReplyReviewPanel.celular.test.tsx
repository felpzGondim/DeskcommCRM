/**
 * A SUGESTÃO NO CELULAR (20/12/2026).
 *
 * No celular a sugestão começa recolhida numa barrinha e abre em tela cheia ao
 * toque; o feedback só aparece depois de Editar ou Rejeitar. O jsdom não aplica
 * o CSS do Tailwind, então o que se mede aqui é o CONTRATO das classes e do
 * comportamento: a barrinha e o "Editar" são `md:hidden` (somem no computador),
 * o conteúdo é `max-md:hidden` enquanto recolhido, e as decisões continuam
 * mandando o MESMO corpo para o MESMO endpoint.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock("@/lib/api/client", () => ({ apiClient: { get: deps.get, post: deps.post } }));
vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (texto: string) => texto }));

import { ReplyReviewPanel } from "./ReplyReviewPanel";

const pendente = {
  id: "d1",
  revision: "1",
  status: "pending",
  original_body: "Olá! Temos kitnet disponível.",
  edited_body: null,
  error_code: null,
  proposals: [],
};

function montar() {
  deps.get.mockResolvedValue({ data: { drafts: [pendente] } });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ReplyReviewPanel conversationId="c1" />
    </QueryClientProvider>,
  );
}

function fingirLargura(celular: boolean) {
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: celular && q === "(max-width: 767px)",
    media: q,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

const matchMediaOriginal = window.matchMedia;
beforeEach(() => {
  vi.clearAllMocks();
  deps.post.mockResolvedValue({ data: {} });
});
afterEach(() => {
  window.matchMedia = matchMediaOriginal;
});

describe("a sugestão no celular", () => {
  it("começa recolhida: a barrinha é só do celular e o conteúdo fica escondido abaixo do md", async () => {
    montar();
    const barra = await screen.findByTestId("barra-sugestao-celular");
    expect(barra.textContent).toContain("Sugestão pronta, toque para ver");
    expect(barra.className).toContain("md:hidden");
    expect(screen.getByTestId("conteudo-da-revisao").className).toContain("max-md:hidden");
    expect(screen.getByTestId("painel-de-revisao").className).not.toContain("max-md:fixed");
  });

  it("tocar na barrinha abre em tela cheia, com Sugerir resposta e Fechar; Fechar volta", async () => {
    montar();
    await userEvent.click(await screen.findByTestId("barra-sugestao-celular"));
    const painel = screen.getByTestId("painel-de-revisao");
    expect(painel.className).toContain("max-md:fixed");
    expect(painel.className).toContain("max-md:inset-0");
    expect(painel.parentElement).toBe(document.body);
    expect(screen.getByTestId("conteudo-da-revisao").className).not.toContain("max-md:hidden");
    expect(screen.getByRole("button", { name: "Sugerir resposta" })).toBeTruthy();
    expect(screen.getByLabelText("Resposta sugerida").className).toContain("max-md:flex-1");

    await userEvent.click(screen.getByRole("button", { name: "Fechar sugestão" }));
    expect(screen.getByTestId("barra-sugestao-celular")).toBeTruthy();
    expect(screen.getByTestId("conteudo-da-revisao").className).toContain("max-md:hidden");
  });

  it("o Editar é só do celular, e o feedback só aparece depois de Editar", async () => {
    montar();
    await screen.findByLabelText("Resposta sugerida");
    const editar = screen.getByRole("button", { name: "Editar" });
    expect(editar.className).toContain("md:hidden");
    const feedback = screen.getByLabelText("Feedback para a próxima sugestão");
    expect(feedback.className).toContain("max-md:hidden");
    await userEvent.click(editar);
    expect(feedback.className).not.toContain("max-md:hidden");
    expect(deps.post).not.toHaveBeenCalled();
  });

  it("no celular, o primeiro Rejeitar só mostra o feedback; o segundo rejeita", async () => {
    fingirLargura(true);
    montar();
    await screen.findByLabelText("Resposta sugerida");
    await userEvent.click(screen.getByRole("button", { name: "Rejeitar" }));
    expect(deps.post).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Feedback para a próxima sugestão").className).not.toContain(
      "max-md:hidden",
    );
    await userEvent.type(screen.getByLabelText("Feedback para a próxima sugestão"), "mais curto");
    await userEvent.click(screen.getByRole("button", { name: "Rejeitar" }));
    await waitFor(() =>
      expect(deps.post).toHaveBeenCalledWith("/api/v1/ai/replies/d1", {
        action: "reject",
        revision: "1",
        body: "Olá! Temos kitnet disponível.",
        feedback: "mais curto",
      }),
    );
  });

  it("no computador, Rejeitar continua rejeitando no primeiro clique", async () => {
    fingirLargura(false);
    montar();
    await screen.findByLabelText("Resposta sugerida");
    await userEvent.click(screen.getByRole("button", { name: "Rejeitar" }));
    await waitFor(() =>
      expect(deps.post).toHaveBeenCalledWith("/api/v1/ai/replies/d1", {
        action: "reject",
        revision: "1",
        body: "Olá! Temos kitnet disponível.",
        feedback: "",
      }),
    );
  });

  it("Aprovar e enviar manda somente o texto da sugestão", async () => {
    fingirLargura(true);
    montar();
    await screen.findByLabelText("Resposta sugerida");
    await userEvent.click(screen.getByRole("button", { name: "Aprovar e enviar" }));
    await waitFor(() =>
      expect(deps.post).toHaveBeenCalledWith("/api/v1/ai/replies/d1", {
        action: "approve",
        revision: "1",
        body: "Olá! Temos kitnet disponível.",
        feedback: "",
      }),
    );
    expect(deps.post).toHaveBeenCalledTimes(1);
  });
});
