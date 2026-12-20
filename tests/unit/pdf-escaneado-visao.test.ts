import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { PdfExtractError } from "@/lib/ai/rag/extractors/pdf";
import { deriveMediaText, MAX_DERIVED_CHARS, type DeriveDeps } from "@/lib/messaging/media/derive";
import {
  deriveScannedPdfText,
  MAX_PDF_VISION_DIM,
  PDF_VISION_PROMPT,
  rasterizePdfPages,
} from "@/lib/messaging/media/pdf-vision";

const fixture = (name: string) => readFileSync(resolve(process.cwd(), "tests/fixtures", name));

describe("rasterizePdfPages (pdfjs-dist + @napi-rs/canvas)", () => {
  it.each(["em-processo", "processo-a-parte"] as const)(
    "rasteriza PDF sem camada de texto (%s) em JPEG válido",
    async (estrategia) => {
      const result = await rasterizePdfPages(fixture("sample-sem-texto.pdf"), {
        estrategia,
        maxPages: 5,
        maxDimension: MAX_PDF_VISION_DIM,
      });
      expect(result.totalPages).toBe(1);
      expect(result.pages).toHaveLength(1);
      expect(result.pages[0]!.pageNumber).toBe(1);
      expect(result.pages[0]!.mime).toBe("image/jpeg");
      // Magic bytes de JPEG: FF D8
      expect(result.pages[0]!.buffer[0]).toBe(0xff);
      expect(result.pages[0]!.buffer[1]).toBe(0xd8);
      expect(result.pages[0]!.buffer.byteLength).toBeGreaterThan(500);
    },
  );
});

describe("deriveScannedPdfText", () => {
  it("lê página única via describeImage usando o prompt de transcrição de PDF", async () => {
    const describeImage = vi.fn(async () => "Comprovante de residência — Rua Exemplo, 123");
    const rasterize = vi.fn(async () => ({
      totalPages: 1,
      pages: [{ pageNumber: 1, buffer: Buffer.from("img1"), mime: "image/jpeg" as const }],
    }));

    const text = await deriveScannedPdfText(Buffer.from("pdf"), { describeImage, rasterize });

    expect(text).toBe("Comprovante de residência — Rua Exemplo, 123");
    expect(describeImage).toHaveBeenCalledOnce();
    expect(describeImage).toHaveBeenCalledWith(Buffer.from("img1"), "image/jpeg", PDF_VISION_PROMPT);
  });

  it("limita páginas, numera múltiplas páginas e inclui nota quando PDF excede o teto", async () => {
    const describeImage = vi
      .fn()
      .mockResolvedValueOnce("Conteúdo pág 1")
      .mockResolvedValueOnce("Conteúdo pág 2");
    const rasterize = vi.fn(async () => ({
      totalPages: 12,
      pages: [
        { pageNumber: 1, buffer: Buffer.from("p1"), mime: "image/jpeg" as const },
        { pageNumber: 2, buffer: Buffer.from("p2"), mime: "image/jpeg" as const },
      ],
    }));

    const text = await deriveScannedPdfText(Buffer.from("pdf"), {
      describeImage,
      rasterize,
      maxPages: 2,
    });

    expect(rasterize).toHaveBeenCalledWith(expect.any(Buffer), expect.objectContaining({ maxPages: 2 }));
    expect(text).toContain("Página 1:\nConteúdo pág 1");
    expect(text).toContain("Página 2:\nConteúdo pág 2");
    expect(text).toContain("primeiras 2 de 12 páginas");
  });

  it("interrompe imediatamente se describeImage devolver marcador de mídia não lida", async () => {
    const MARCADOR = "[mídia não lida]";
    const describeImage = vi.fn(async () => MARCADOR);
    const rasterize = vi.fn(async () => ({
      totalPages: 3,
      pages: [
        { pageNumber: 1, buffer: Buffer.from("p1"), mime: "image/jpeg" as const },
        { pageNumber: 2, buffer: Buffer.from("p2"), mime: "image/jpeg" as const },
      ],
    }));

    const text = await deriveScannedPdfText(Buffer.from("pdf"), {
      describeImage,
      rasterize,
      isUnreadableMarker: (t) => t === MARCADOR,
    });

    expect(text).toBe("");
    expect(describeImage).toHaveBeenCalledTimes(1);
  });
});

describe("deriveMediaText fallback de PDF escaneado", () => {
  const baseDeps = (over: Partial<DeriveDeps> = {}): DeriveDeps => ({
    transcriber: { transcribe: vi.fn(async () => "") },
    describeImage: vi.fn(async () => ""),
    extractPdf: vi.fn(async () => "texto normal"),
    ...over,
  });

  it("PDF com texto normal não aciona fallback de visão", async () => {
    const extractScannedPdf = vi.fn(async () => "visão");
    const deps = baseDeps({ extractScannedPdf });

    const out = await deriveMediaText("document", Buffer.from("pdf"), "application/pdf", deps);
    expect(out).toBe("texto normal");
    expect(extractScannedPdf).not.toHaveBeenCalled();
  });

  it("PDF sem texto (motivo sem_texto) aciona extractScannedPdf e respeita MAX_DERIVED_CHARS", async () => {
    const longText = "A".repeat(MAX_DERIVED_CHARS + 500);
    const extractScannedPdf = vi.fn(async () => longText);
    const deps = baseDeps({
      extractPdf: vi.fn(async () => {
        throw new PdfExtractError(
          "pdfjs-dist extracted no text (possibly image-only PDF)",
          undefined,
          "sem_texto",
        );
      }),
      extractScannedPdf,
    });

    const out = await deriveMediaText("document", Buffer.from("pdf"), "application/pdf", deps);
    expect(extractScannedPdf).toHaveBeenCalledOnce();
    expect(out).toHaveLength(MAX_DERIVED_CHARS);
  });

  it("PDF protegido por senha não aciona fallback de visão e propaga o erro", async () => {
    const extractScannedPdf = vi.fn(async () => "visão");
    const deps = baseDeps({
      extractPdf: vi.fn(async () => {
        throw new PdfExtractError("needs password", undefined, "protegido");
      }),
      extractScannedPdf,
    });

    await expect(
      deriveMediaText("document", Buffer.from("pdf"), "application/pdf", deps),
    ).rejects.toThrow("needs password");
    expect(extractScannedPdf).not.toHaveBeenCalled();
  });
});
