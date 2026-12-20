/**
 * Leitura de PDF escaneado (sem camada de texto) via rasterização + visão.
 *
 * Quando `extractPdfText` falha com `PdfExtractError` (`motivo === "sem_texto"`),
 * este módulo renderiza até `MAX_PDF_VISION_PAGES` páginas em JPEG usando
 * `pdfjs-dist` + `@napi-rs/canvas` (já presentes nas imagens do app e do
 * worker) e envia cada página para o mesmo caminho de visão da organização
 * (`describeImage`).
 *
 * Estratégia dupla idêntica a `lib/ai/rag/extractors/pdf.ts`:
 * - `em-processo` no app Next (standalone) e nos testes;
 * - `processo-a-parte` quando rodando sob `tsx` (worker), para isolar o heap.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import type * as PdfjsDist from "pdfjs-dist";
import type { EstrategiaDeExtracao } from "@/lib/ai/rag/extractors/pdf";

/** Teto de páginas rasterizadas por PDF escaneado para controlar custo e latência. */
export const MAX_PDF_VISION_PAGES = 10;
/** Maior lado (largura ou altura) em pixels da página rasterizada. */
export const MAX_PDF_VISION_DIM = 1280;
/** Fator de escala padrão antes do teto de dimensão. */
export const PDF_VISION_SCALE = 1.5;
/** Qualidade JPEG (0-100) das páginas enviadas à visão. */
export const PDF_VISION_JPEG_QUALITY = 80;

const PDFJS_LEGACY = "pdfjs-dist/legacy/build/pdf.mjs";
const HEAP_DO_FILHO_MB = 256;
const TEMPO_MAXIMO_MS = 45_000;

export const PDF_VISION_PROMPT =
  "Transcreva fielmente todo o texto legível desta página de documento PDF escaneado " +
  "(incluindo nomes, datas, valores, números e rótulos), em português, de forma clara e organizada. " +
  "Se não houver texto legível, descreva brevemente o conteúdo visual.";

export interface RasterizedPdfPage {
  pageNumber: number;
  buffer: Buffer;
  mime: "image/jpeg";
}

export interface RasterizePdfResult {
  pages: RasterizedPdfPage[];
  totalPages: number;
}

export interface RasterizePdfOptions {
  maxPages?: number;
  maxDimension?: number;
  scale?: number;
  estrategia?: EstrategiaDeExtracao;
  heapMb?: number;
  timeoutMs?: number;
}

export interface ScannedPdfVisionDeps {
  describeImage(buffer: Buffer, mime: string, prompt?: string): Promise<string>;
  rasterize?: (buffer: Buffer, opcoes?: RasterizePdfOptions) => Promise<RasterizePdfResult>;
  /** Identifica quando `describeImage` retornou o marcador de mídia não lida (ex.: teto de gasto ou modelo sem visão). */
  isUnreadableMarker?: (text: string) => boolean;
  maxPages?: number;
  maxDimension?: number;
  scale?: number;
}

interface CanvasLike {
  width: number;
  height: number;
  getContext(type: "2d"): unknown;
  toBuffer(mime: "image/jpeg", quality?: number): Buffer;
}

interface CanvasModuleLike {
  createCanvas(width: number, height: number): CanvasLike;
}

function rodandoSobTsx(): boolean {
  return process.execArgv.some((arg) => arg === "tsx" || /(?:^|[/\\])tsx(?:\.|$)/.test(arg));
}

function estrategiaPadrao(): EstrategiaDeExtracao {
  return rodandoSobTsx() ? "processo-a-parte" : "em-processo";
}

function carregarCanvas(): CanvasModuleLike {
  const tentativas: Array<() => CanvasModuleLike> = [
    () => {
      const req = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
      const pdfjsPath = req.resolve(PDFJS_LEGACY);
      return createRequire(pdfjsPath)("@napi-rs/canvas") as CanvasModuleLike;
    },
    () => {
      const req = createRequire(`${process.cwd()}/node_modules/pdfjs-dist/legacy/build/pdf.mjs`);
      return req("@napi-rs/canvas") as CanvasModuleLike;
    },
    () => {
      const req = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
      return req("@napi-rs/canvas") as CanvasModuleLike;
    },
  ];
  let ultimoErro: unknown;
  for (const tentar of tentativas) {
    try {
      return tentar();
    } catch (err) {
      ultimoErro = err;
    }
  }
  throw new Error(
    `@napi-rs/canvas indisponível para rasterizar PDF escaneado: ${ultimoErro instanceof Error ? ultimoErro.message : String(ultimoErro)}`,
  );
}

async function rasterizarEmProcesso(
  buffer: Buffer,
  opcoes: RasterizePdfOptions,
): Promise<RasterizePdfResult> {
  const maxPages = Math.max(1, opcoes.maxPages ?? MAX_PDF_VISION_PAGES);
  const maxDim = Math.max(256, opcoes.maxDimension ?? MAX_PDF_VISION_DIM);
  const baseScale = opcoes.scale ?? PDF_VISION_SCALE;

  const canvasPkg = carregarCanvas();
  const pdfjsLib =
    (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as typeof PdfjsDist;

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
  });
  const doc = await loadingTask.promise;

  try {
    const totalPages = doc.numPages;
    const limit = Math.min(totalPages, maxPages);
    const pages: RasterizedPdfPage[] = [];

    for (let pageNum = 1; pageNum <= limit; pageNum++) {
      const page = await doc.getPage(pageNum);
      try {
        const vp1 = page.getViewport({ scale: 1 });
        const longest = Math.max(vp1.width, vp1.height, 1);
        const scale = Math.min(baseScale, maxDim / longest);
        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.ceil(viewport.width));
        const height = Math.max(1, Math.ceil(viewport.height));
        const canvas = canvasPkg.createCanvas(width, height);
        const ctx = canvas.getContext("2d");
        await page.render({
          canvasContext: ctx as never,
          viewport,
          canvas: canvas as never,
        }).promise;
        const jpeg = canvas.toBuffer("image/jpeg", PDF_VISION_JPEG_QUALITY);
        pages.push({ pageNumber: pageNum, buffer: Buffer.from(jpeg), mime: "image/jpeg" });
      } finally {
        page.cleanup();
      }
    }

    return { pages, totalPages };
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

const SCRIPT_RASTER_FILHO = `
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const responder = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
try {
  const pdfjsUrl = process.argv[1];
  const maxPages = Math.max(1, Number(process.argv[2]) || 10);
  const maxDim = Math.max(256, Number(process.argv[3]) || 1280);
  const baseScale = Number(process.argv[4]) || 1.5;
  const quality = Number(process.argv[5]) || 80;

  const pdfjsPath = fileURLToPath(pdfjsUrl);
  const canvasPkg = createRequire(pdfjsPath)("@napi-rs/canvas");
  const pdfjs = await import(pdfjsUrl);

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(readFileSync(0)),
    useSystemFonts: true,
  });
  const doc = await loadingTask.promise;

  try {
    const totalPages = doc.numPages;
    const limit = Math.min(totalPages, maxPages);
    const pages = [];
    for (let n = 1; n <= limit; n++) {
      const page = await doc.getPage(n);
      try {
        const vp1 = page.getViewport({ scale: 1 });
        const longest = Math.max(vp1.width, vp1.height, 1);
        const scale = Math.min(baseScale, maxDim / longest);
        const viewport = page.getViewport({ scale });
        const w = Math.max(1, Math.ceil(viewport.width));
        const h = Math.max(1, Math.ceil(viewport.height));
        const canvas = canvasPkg.createCanvas(w, h);
        const ctx = canvas.getContext("2d");
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
        const jpeg = canvas.toBuffer("image/jpeg", quality);
        pages.push({ pageNumber: n, b64: Buffer.from(jpeg).toString("base64") });
      } finally {
        page.cleanup();
      }
    }
    responder({ ok: true, totalPages, pages });
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
} catch (e) {
  responder({ ok: false, erro: String((e && e.message) || e) });
}
`;

function urlDoPdfjs(): string {
  const req = createRequire(typeof __filename === "string" ? __filename : import.meta.url);
  return pathToFileURL(req.resolve(PDFJS_LEGACY)).href;
}

interface RespostaRasterFilho {
  ok: boolean;
  totalPages?: number;
  pages?: Array<{ pageNumber: number; b64: string }>;
  erro?: string;
}

async function rasterizarEmProcessoAParte(
  buffer: Buffer,
  opcoes: RasterizePdfOptions,
): Promise<RasterizePdfResult> {
  const maxPages = Math.max(1, opcoes.maxPages ?? MAX_PDF_VISION_PAGES);
  const maxDim = Math.max(256, opcoes.maxDimension ?? MAX_PDF_VISION_DIM);
  const baseScale = opcoes.scale ?? PDF_VISION_SCALE;
  const heapMb = opcoes.heapMb ?? HEAP_DO_FILHO_MB;
  const timeoutMs = opcoes.timeoutMs ?? TEMPO_MAXIMO_MS;
  const url = urlDoPdfjs();

  const env = { ...process.env };
  delete env.NODE_OPTIONS;

  const saida = await new Promise<{
    codigo: number | null;
    sinal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    const filho = spawn(
      process.execPath,
      [
        `--max-old-space-size=${heapMb}`,
        "--input-type=module",
        "--eval",
        SCRIPT_RASTER_FILHO,
        url,
        String(maxPages),
        String(maxDim),
        String(baseScale),
        String(PDF_VISION_JPEG_QUALITY),
      ],
      { env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let expirou = false;
    const relogio = setTimeout(() => {
      expirou = true;
      filho.kill("SIGKILL");
    }, timeoutMs);

    filho.stdout.setEncoding("utf8");
    filho.stderr.setEncoding("utf8");
    filho.stdout.on("data", (d) => {
      stdout += d;
    });
    filho.stderr.on("data", (d) => {
      stderr += d;
    });
    filho.on("error", (err) => {
      clearTimeout(relogio);
      reject(err);
    });
    filho.on("close", (codigo, sinal) => {
      clearTimeout(relogio);
      if (expirou) {
        reject(new Error(`a rasterização do PDF excedeu ${timeoutMs} ms e foi interrompida`));
        return;
      }
      resolve({ codigo, sinal, stdout, stderr });
    });
    filho.stdin.on("error", () => {});
    filho.stdin.end(buffer);
  });

  const linha = saida.stdout.trim().split("\n").pop() ?? "";
  let resposta: RespostaRasterFilho | null = null;
  try {
    resposta = linha ? (JSON.parse(linha) as RespostaRasterFilho) : null;
  } catch {
    resposta = null;
  }

  if (!resposta) {
    const causa = saida.stderr.trim().split("\n").filter(Boolean).slice(-3).join(" | ");
    const como = saida.sinal ? `sinal ${saida.sinal}` : `código ${saida.codigo}`;
    throw new Error(
      `o processo de rasterização terminou sem responder (${como}, teto de heap ${heapMb} MB)` +
        (causa ? `: ${causa}` : ""),
    );
  }
  if (!resposta.ok) {
    throw new Error(resposta.erro ?? "erro desconhecido na rasterização do PDF");
  }

  return {
    totalPages: resposta.totalPages ?? resposta.pages?.length ?? 0,
    pages: (resposta.pages ?? []).map((p) => ({
      pageNumber: p.pageNumber,
      buffer: Buffer.from(p.b64, "base64"),
      mime: "image/jpeg" as const,
    })),
  };
}

/** Rasteriza até `maxPages` páginas do PDF em JPEG com dimensão limitada. */
export async function rasterizePdfPages(
  buffer: Buffer,
  opcoes: RasterizePdfOptions = {},
): Promise<RasterizePdfResult> {
  const estrategia = opcoes.estrategia ?? estrategiaPadrao();
  if (estrategia === "processo-a-parte") return rasterizarEmProcessoAParte(buffer, opcoes);
  return rasterizarEmProcesso(buffer, opcoes);
}

/**
 * Lê um PDF escaneado rasterizando cada página (até o teto) e delegando à
 * visão da organização (`deps.describeImage`).
 *
 * Interrompe imediatamente se `describeImage` devolver o marcador de mídia não
 * lida (ex.: teto de gasto atingido ou modelo sem visão), evitando chamadas
 * desnecessárias nas páginas seguintes.
 */
export async function deriveScannedPdfText(
  buffer: Buffer,
  deps: ScannedPdfVisionDeps,
): Promise<string> {
  const rasterize = deps.rasterize ?? rasterizePdfPages;
  const { pages, totalPages } = await rasterize(buffer, {
    maxPages: deps.maxPages ?? MAX_PDF_VISION_PAGES,
    maxDimension: deps.maxDimension ?? MAX_PDF_VISION_DIM,
    scale: deps.scale ?? PDF_VISION_SCALE,
  });

  if (pages.length === 0) return "";

  const parts: string[] = [];
  for (const page of pages) {
    const raw = await deps.describeImage(page.buffer, page.mime, PDF_VISION_PROMPT);
    const trimmed = (raw ?? "").trim();
    if (!trimmed) continue;
    if (deps.isUnreadableMarker?.(trimmed)) {
      // Para imediatamente: se a visão recusou (sem chave, sem visão, teto de
      // gasto), repetir nas demais páginas só geraria ruído e custo/recusas.
      break;
    }
    parts.push(pages.length > 1 ? `Página ${page.pageNumber}:\n${trimmed}` : trimmed);
  }

  if (parts.length === 0) return "";

  if (totalPages > pages.length) {
    parts.push(`[Nota: exibindo as primeiras ${pages.length} de ${totalPages} páginas do PDF escaneado.]`);
  }
  return parts.join("\n\n");
}
