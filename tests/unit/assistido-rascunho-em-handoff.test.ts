import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PublishedAgentConfig } from "@/lib/agent-engine/agent/agent-config";

const mocks = vi.hoisted(() => ({
  router: vi.fn(),
  classify: vi.fn(),
  byId: vi.fn(),
  bySession: vi.fn(),
  conversationAgent: vi.fn(),
  draft: vi.fn(),
  operation: vi.fn(),
  handoff: vi.fn(),
  performHandoff: vi.fn(),
  elegibilidade: vi.fn(),
  sendChannel: vi.fn(),
}));

vi.mock("@/lib/agent-engine/agent/router-config", () => ({ loadActiveRouter: mocks.router }));
vi.mock("@/lib/agent-engine/agent/intent-classifier", () => ({ classifyIntent: mocks.classify }));
vi.mock("@/lib/agent-engine/agent/agent-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadPublishedAgentConfigById: mocks.byId,
  loadPublishedAgentConfig: mocks.bySession,
  loadConversationAgentConfig: mocks.conversationAgent,
}));
vi.mock("@/lib/agent-engine/agent/reply-drafts", () => ({ generateReplyDraft: mocks.draft }));
vi.mock("@/lib/atendimento/fronteira-server", () => ({
  currentExecutionBoundary: () => undefined,
  setExecutionAgentOperation: mocks.operation,
  guardServiceEffect: vi.fn(),
}));
vi.mock("@/lib/agent-engine/agent/human-handoff", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isLeadInHandoff: mocks.handoff,
  performHumanHandoff: mocks.performHandoff,
}));
vi.mock("@/lib/escalacao/assunto-comercial", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  comercialExigeHumano: vi.fn(async () => false),
}));
vi.mock("@/lib/agent-engine/guardrails/camadas-da-org", () => ({
  lerCamadasDaOrg: vi.fn(async () => ({})),
  camadaLigada: vi.fn(() => false),
}));
vi.mock("@/lib/agent-engine/agent/fuso-da-org", () => ({
  fusoDaOrganizacao: vi.fn(async () => "America/Sao_Paulo"),
}));
vi.mock("@/lib/ai/elegibilidade/consulta-pg", () => ({
  decidirElegibilidadeDaConversa: mocks.elegibilidade,
}));
vi.mock("@/lib/agent-engine/pacing/store", () => ({
  loadChannelKnobs: vi.fn(async () => ({ knobs: {} })),
}));
vi.mock("@/lib/agent-engine/pacing/engine", () => ({
  janelaDeEnvioAberta: () => true,
  proximaAberturaDaJanela: vi.fn(),
}));
vi.mock("@/lib/agent-engine/pacing/aviso-de-janela", () => ({
  resolverAvisoDeJanela: vi.fn(async () => 0),
  avisarJanelaFechada: vi.fn(),
}));

import { createInboundTurnHandler, type InboundTurnDeps } from "@/lib/agent-engine/agent/inbound-turn";

const ids = {
  org: "6dc8744d-0006-4b3d-a926-4dcc6246db18",
  contact: "11000000-0000-4000-8000-000000000002",
  conversation: "11000000-0000-4000-8000-000000000003",
  channel: "11000000-0000-4000-8000-000000000004",
  job: "11000000-0000-4000-8000-000000000005",
};

const job = {
  id: ids.job,
  organization_id: ids.org,
  contact_id: ids.contact,
  kind: "inbound_turn",
  payload: { conversation_id: ids.conversation, contact_id: ids.contact, channel_session_id: ids.channel, inbound_message_id: "11000000-0000-4000-8000-000000000006", crm_event_id: "11000000-0000-4000-8000-000000000007" },
};

const deps = {
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  llmCfg: {},
  crmCfg: {},
  knobs: {},
  channel: () => ({ sendText: mocks.sendChannel }),
} as unknown as InboundTurnDeps;

const mkAgent = (mode: "assisted" | "automatic"): PublishedAgentConfig =>
  ({
    agentId: "A",
    versionId: "version-A",
    operationRevision: "7",
    operationMode: mode,
    pausedAt: null,
    handoffKeywords: ["humano"],
  }) as PublishedAgentConfig;

function mkPool(agent: PublishedAgentConfig, messageBody = "oi, quero falar com um humano") {
  mocks.router.mockResolvedValue(null);
  mocks.byId.mockResolvedValue(agent);
  mocks.bySession.mockResolvedValue(agent);
  mocks.conversationAgent.mockResolvedValue(agent);
  const query = vi.fn(async () => ({
    rows: [{ active_ai_agent_id: null, active_intent: null, body: messageBody }],
  }));
  return { query };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handoff.mockResolvedValue(false);
  mocks.elegibilidade.mockResolvedValue({ permite: true, motivo: "gate_aberto", bloqueioPorAllowlist: false });
});

describe("rascunho assistido durante handoff humano", () => {
  it("modo assistido + isLeadInHandoff=true → gera rascunho sem enviar e sem tocar bot_silenced_until", async () => {
    mocks.handoff.mockResolvedValue(true);
    mocks.elegibilidade.mockResolvedValue({
      permite: false,
      motivo: "conversa_silenciada",
      bloqueioPorAllowlist: false,
    });
    const p = mkPool(mkAgent("assisted"), "quero falar com um humano urgente");

    await createInboundTurnHandler(deps)(job as never, p as never, { workerId: "worker" });

    expect(mocks.draft).toHaveBeenCalledOnce();
    expect(mocks.sendChannel).not.toHaveBeenCalled();
    expect(mocks.performHandoff).not.toHaveBeenCalled();
    // Garante que nenhuma query SQL alterou bot_silenced_until
    const sqls = p.query.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(sqls.some((s) => /updates+conversations/i.test(s) || /bot_silenced_until/i.test(s))).toBe(false);
  });

  it.each(["force_human", "conversa_silenciada", "conversa_de_humano"] as const)(
    "modo assistido + gate (%s) → gera rascunho normalmente",
    async (motivo) => {
      mocks.elegibilidade.mockResolvedValue({ permite: false, motivo, bloqueioPorAllowlist: false });
      const p = mkPool(mkAgent("assisted"));

      await createInboundTurnHandler(deps)(job as never, p as never, { workerId: "worker" });

      expect(mocks.draft).toHaveBeenCalledOnce();
      expect(mocks.sendChannel).not.toHaveBeenCalled();
      expect(mocks.performHandoff).not.toHaveBeenCalled();
    },
  );

  it.each([
    "org_nao_operante",
    "canal_desativado",
    "ai_opt_out",
    "contato_interno",
    "fora_da_lista_de_teste",
    "sem_autorizacao",
  ] as const)("modo assistido + veto duro (%s) → NÃO gera rascunho", async (motivo) => {
    mocks.elegibilidade.mockResolvedValue({ permite: false, motivo, bloqueioPorAllowlist: false });
    const p = mkPool(mkAgent("assisted"));

    await createInboundTurnHandler(deps)(job as never, p as never, { workerId: "worker" });

    expect(mocks.draft).not.toHaveBeenCalled();
    expect(mocks.sendChannel).not.toHaveBeenCalled();
  });

  it("modo automático + isLeadInHandoff=true → turno continua pulado (sem envio e sem rascunho)", async () => {
    mocks.handoff.mockResolvedValue(true);
    mocks.elegibilidade.mockResolvedValue({
      permite: false,
      motivo: "conversa_silenciada",
      bloqueioPorAllowlist: false,
    });
    const p = mkPool(mkAgent("automatic"));

    await createInboundTurnHandler(deps)(job as never, p as never, { workerId: "worker" });

    expect(mocks.draft).not.toHaveBeenCalled();
    expect(mocks.sendChannel).not.toHaveBeenCalled();
    expect(deps.log.info).toHaveBeenCalledWith(
      "turno pulado — lead em handoff humano (bot silenciado)",
      expect.objectContaining({ job_id: ids.job, conversation_id: ids.conversation }),
    );
  });

  it.each(["force_human", "conversa_silenciada", "conversa_de_humano"] as const)(
    "modo automático + gate (%s) → turno continua pulado",
    async (motivo) => {
      mocks.elegibilidade.mockResolvedValue({ permite: false, motivo, bloqueioPorAllowlist: false });
      const p = mkPool(mkAgent("automatic"));

      await createInboundTurnHandler(deps)(job as never, p as never, { workerId: "worker" });

      expect(mocks.draft).not.toHaveBeenCalled();
      expect(mocks.sendChannel).not.toHaveBeenCalled();
      expect(deps.log.info).toHaveBeenCalledWith(
        "turno pulado — conversa não elegível para IA",
        expect.objectContaining({ motivo }),
      );
    },
  );
});
