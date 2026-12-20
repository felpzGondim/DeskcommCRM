"use client";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { apiClient } from "@/lib/api/client";
import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { useT } from "@/hooks/i18n/useT";
import { cn } from "@/lib/utils";
import { chaveDosRascunhos, useRascunhoAssistido } from "@/hooks/inbox/useRascunhoAssistido";
import { motivoDoVeto } from "@/lib/agent-engine/agent/sugestao-de-resposta";
export function ReplyReviewPanel({
  conversationId,
  disabled,
}: {
  conversationId: string;
  disabled?: boolean;
}) {
  const t = useT(),
    qc = useQueryClient(),
    key = chaveDosRascunhos(conversationId);
  // A MESMA consulta que o `Composer` usa para decidir se este bloco existe
  // (issue #3027): uma chave, um cache, dois leitores. Antes dele montar o bloco
  // só quando há sugestão, `drafts[0]` era escolhido aqui — o critério não mudou,
  // mudou só quem pergunta.
  const { sugestao: draft } = useRascunhoAssistido(conversationId);
  const [edits, setEdits] = useState<Record<string, string>>({}),
    [feedback, setFeedback] = useState(""),
    [busy, setBusy] = useState(false),
    // Só o ERRO mora aqui: a confirmação virou toast (ver `decide`), porque o
    // bloco inteiro sai da tela quando a sugestão é decidida.
    [notice, setNotice] = useState<{ draftId: string; message: string } | null>(null);
  // SÓ NO CELULAR: a sugestão começa recolhida numa barrinha e abre em tela
  // cheia ao toque. No computador nada disto aparece (`md:` esconde a barra e o
  // bloco aberto só ganha posição fixa abaixo do `md`).
  const [abertoNoCelular, setAbertoNoCelular] = useState(false),
    // O campo de feedback, no celular, só aparece depois de tocar em Editar ou
    // Rejeitar. No computador ele continua sempre visível.
    // Guardam o ID do rascunho para o qual valem: uma sugestão nova começa de
    // novo com o feedback escondido, sem efeito de reset.
    [feedbackVisivelPara, setFeedbackVisivelPara] = useState<string | null>(null),
    // Primeiro toque em "Rejeitar" no celular mostra o feedback; o segundo rejeita.
    [rejeicaoPedidaPara, setRejeicaoPedidaPara] = useState<string | null>(null);
  const campoDaSugestao = useRef<HTMLTextAreaElement>(null);
  const draftId = draft?.id ?? null;
  const feedbackVisivelNoCelular = draftId !== null && feedbackVisivelPara === draftId;
  const rejeicaoPedidaNoCelular = draftId !== null && rejeicaoPedidaPara === draftId;
  useEffect(() => {
    if (!abertoNoCelular) return;
    const aoTeclar = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAbertoNoCelular(false);
    };
    document.addEventListener("keydown", aoTeclar);
    return () => document.removeEventListener("keydown", aoTeclar);
  }, [abertoNoCelular]);
  const noCelular = () =>
    typeof window !== "undefined" && !!window.matchMedia?.("(max-width: 767px)").matches;
  const body = draft ? (edits[draft.id] ?? draft.edited_body ?? draft.original_body ?? "") : "";
  // A causa do veto, em linguagem de quem opera (issue #2975): sem código
  // conhecido, a frase genérica de sempre continua sendo a verdade.
  const motivo = draft ? motivoDoVeto(draft.error_code) : null;
  async function generate() {
    setNotice(null);
    setBusy(true);
    try {
      await apiClient.post(`/api/v1/conversations/${conversationId}/draft-reply`, {});
      await qc.invalidateQueries({ queryKey: key });
    } catch (e) {
      showApiError(e);
    } finally {
      setBusy(false);
    }
  }
  function editarNoCelular() {
    setFeedbackVisivelPara(draftId);
    campoDaSugestao.current?.focus();
  }
  function rejeitar() {
    if (noCelular() && !feedbackVisivelNoCelular) {
      setFeedbackVisivelPara(draftId);
      setRejeicaoPedidaPara(draftId);
      return;
    }
    void decide("reject");
  }
  async function decide(action: "approve" | "reject") {
    if (!draft) return;
    setBusy(true);
    setNotice(null);
    try {
      await apiClient.post(`/api/v1/ai/replies/${draft.id}`, {
        action,
        revision: draft.revision,
        body,
        feedback,
      });
      // A CONFIRMAÇÃO VAI PARA O TOAST (issue #3027).
      //
      // Ela nasceu inline, dentro deste bloco, porque quem rejeita costuma pedir
      // outra sugestão em seguida e a tela esvaziava em silêncio. Só que agora o
      // bloco INTEIRO sai quando a sugestão é enviada ou descartada — o aviso
      // inline morreria junto com ele, e o silêncio voltaria. Toast sobrevive à
      // saída do bloco, e é onde as outras confirmações da tela já moram.
      toast.success(
        action === "approve"
          ? t("Resposta aprovada. Acompanhe o envio aqui.")
          : t("Sugestão rejeitada. O feedback será usado na próxima sugestão."),
      );
      await qc.invalidateQueries({ queryKey: key });
    } catch (e) {
      showApiError(e);
      setNotice({
        draftId: draft.id,
        message: t(
          "Sua edição foi preservada. Confira se a conversa mudou antes de aprovar novamente.",
        ),
      });
      await qc.invalidateQueries({ queryKey: key });
    } finally {
      setBusy(false);
    }
  }
  const statuses: Record<string, string> = {
    generating: "Preparando sugestão…",
    pending: "Sugestão para revisar",
    approved: "Resposta aprovada: aguardando envio",
    sending: "Enviando resposta aprovada…",
    sent: "Resposta aprovada enviada",
    dismissed: "Sugestão rejeitada",
    stale: "Sugestão obsoleta: a conversa mudou",
    failed: "Não foi possível concluir a sugestão ou o envio",
  };
  const painel = (
    <section
      className={cn(
        "mb-3 space-y-2 rounded-md border bg-muted/30 p-3",
        // Celular, recolhida: a seção vira só a barrinha.
        !abertoNoCelular && "max-md:mb-1.5 max-md:space-y-0 max-md:p-0",
        // Celular, aberta: tela cheia por cima da conversa. Renderizada num
        // portal no `body`, porque a camada da conversa no celular é `fixed`
        // com `z-[45]` e esconderia ou prenderia um `fixed` de dentro dela
        // quando o teclado abre.
        abertoNoCelular &&
          "max-md:fixed max-md:inset-0 max-md:z-[60] max-md:mb-0 max-md:flex max-md:h-[100dvh] max-md:flex-col max-md:overflow-hidden max-md:rounded-none max-md:border-0 max-md:bg-background max-md:p-4 max-md:pt-[max(1rem,env(safe-area-inset-top))] max-md:pb-[max(1rem,env(safe-area-inset-bottom))]",
      )}
      aria-label={t("Assistência do agente")}
      role={abertoNoCelular ? "dialog" : undefined}
      aria-modal={abertoNoCelular ? true : undefined}
      data-testid="painel-de-revisao"
      data-aberto-no-celular={abertoNoCelular ? "sim" : "nao"}
    >
      {/* A BARRINHA DO CELULAR — só abaixo do `md`, e só enquanto recolhida. */}
      {!abertoNoCelular && (
        <button
          type="button"
          data-testid="barra-sugestao-celular"
          aria-expanded={false}
          onClick={() => setAbertoNoCelular(true)}
          className="flex min-h-11 w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm font-medium md:hidden"
        >
          <span aria-hidden>💡</span>
          <span className="min-w-0 flex-1 truncate">{t("Sugestão pronta, toque para ver")}</span>
          <span aria-hidden className="text-xs text-muted-foreground">
            ▲
          </span>
        </button>
      )}
      <div
        data-testid="conteudo-da-revisao"
        className={cn(
          "space-y-2",
          !abertoNoCelular && "max-md:hidden",
          abertoNoCelular &&
            "max-md:flex max-md:min-h-0 max-md:flex-1 max-md:flex-col max-md:space-y-3",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium">
            {t(
              draft ? (statuses[draft.status] ?? "Assistência do agente") : "Assistência do agente",
            )}
          </p>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || busy}
              onClick={generate}
            >
              {t(busy ? "Preparando…" : "Sugerir resposta")}
            </Button>
            {abertoNoCelular && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 md:hidden"
                aria-label={t("Fechar sugestão")}
                onClick={() => setAbertoNoCelular(false)}
              >
                <X className="size-5" aria-hidden />
                {t("Fechar")}
              </Button>
            )}
          </div>
        </div>
        {draft && (
          <>
            <p className="text-xs text-muted-foreground">
              {t(
                "Aprovar envia somente este texto. Não altera dados, agenda ou a autonomia do agente.",
              )}
            </p>
            {body && (
              <Textarea
                ref={campoDaSugestao}
                aria-label={t("Resposta sugerida")}
                value={body}
                onChange={(e) => setEdits({ ...edits, [draft.id]: e.target.value })}
                disabled={disabled || busy || draft.status !== "pending"}
                rows={3}
                className={cn(abertoNoCelular && "max-md:min-h-0 max-md:flex-1 max-md:resize-none")}
              />
            )}
            {draft.proposals.length > 0 && (
              <details className="text-xs">
                <summary>{t("Ações propostas: precisam de autorização separada")}</summary>
                <p>{t("Abra a ação correspondente no CRM ou na agenda para confirmar.")}</p>
                <ul>
                  {draft.proposals.map((p, i) => (
                    <li key={i}>{p.tool}</li>
                  ))}
                </ul>
              </details>
            )}
            {draft.status === "pending" && (
              <>
                <Input
                  aria-label={t("Feedback para a próxima sugestão")}
                  placeholder={t("Feedback para a próxima sugestão")}
                  value={feedback}
                  onChange={(e) => setFeedback(e.target.value)}
                  maxLength={1000}
                  className={cn(!feedbackVisivelNoCelular && "max-md:hidden")}
                />
                {rejeicaoPedidaNoCelular && (
                  <p className="text-xs text-muted-foreground md:hidden">
                    {t("Se quiser, escreva o feedback e toque em Rejeitar de novo para confirmar.")}
                  </p>
                )}
                <div
                  className={cn(
                    "flex gap-2",
                    abertoNoCelular && "max-md:mt-auto max-md:border-t max-md:pt-3",
                  )}
                >
                  <Button
                    type="button"
                    size="sm"
                    disabled={disabled || busy || !body.trim()}
                    onClick={() => decide("approve")}
                  >
                    {t("Aprovar e enviar")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="md:hidden"
                    disabled={disabled || busy || draft.status !== "pending"}
                    onClick={editarNoCelular}
                  >
                    {t("Editar")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={disabled || busy}
                    onClick={rejeitar}
                  >
                    {t("Rejeitar")}
                  </Button>
                </div>
              </>
            )}
            {draft.status === "failed" && (
              <p className="text-xs">
                {motivo
                  ? t(motivo.texto)
                  : t("Confira a configuração do agente e tente gerar novamente.")}
              </p>
            )}
          </>
        )}
        {/*
        O aviso de ERRO continua inline, amarrado ao rascunho que ele explica:
        "sua edição foi preservada" só faz sentido ao lado do texto preservado —
        como toast, ele chegaria depois, sem o bloco à vista para conferir.

        A confirmação de sucesso NÃO passa por aqui: ela é toast (ver `decide`),
        porque quando a sugestão sai da tela (enviada ou descartada) este bloco
        sai junto, e o aviso inline sairia com ele.
      */}
        {draft && notice && notice.draftId === draft.id && (
          <p role="status" className="text-xs">
            {notice.message}
          </p>
        )}
      </div>
    </section>
  );
  // Portal só enquanto a tela cheia do celular está aberta: quem abre é a
  // barrinha, que só existe abaixo do `md`.
  if (abertoNoCelular && typeof document !== "undefined") {
    return createPortal(painel, document.body);
  }
  return painel;
}
