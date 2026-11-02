import { describe, expect, it } from "vitest";
import { reflowPdfText, type PdfTextItem } from "./pdf-text.js";

const linea = (str: string, y: number, height = 12): PdfTextItem => ({ str, hasEOL: true, transform: [1, 0, 0, 1, 72, y], height });

describe("reflowPdfText", () => {
  it("junta las líneas seguidas y empieza párrafo donde hay más aire", () => {
    expect(reflowPdfText([linea("Primera línea", 700), linea("sigue aquí.", 686), linea("Otro párrafo.", 650)])).toEqual([
      "Primera línea sigue aquí.",
      "Otro párrafo.",
    ]);
  });

  it("un título no se pega al párrafo aunque vaya muy cerca", () => {
    expect(reflowPdfText([linea("Manual", 700, 24), linea("El recorrido empieza.", 680), linea("Sigue aquí.", 666)])).toEqual([
      "Manual",
      "El recorrido empieza. Sigue aquí.",
    ]);
  });

  it("recompone la palabra partida a final de línea, y no un guion de verdad", () => {
    expect(reflowPdfText([linea("La visita vir-", 700), linea("tual empieza.", 686)])).toEqual(["La visita virtual empieza."]);
    expect(reflowPdfText([linea("Campus norte-", 700), linea("Sur abierto.", 686)])).toEqual(["Campus norte- Sur abierto."]);
  });

  it("une los trozos de una misma línea y separa si cambia la altura sin avisar", () => {
    const trozo = (str: string, y: number): PdfTextItem => ({ str, transform: [1, 0, 0, 1, 72, y], height: 12 });
    expect(reflowPdfText([trozo("Hola ", 700), trozo("mundo", 700), trozo("Adiós", 600)])).toEqual(["Hola mundo", "Adiós"]);
  });

  it("una página escaneada no tiene párrafos", () => {
    expect(reflowPdfText([])).toEqual([]);
    expect(reflowPdfText([{ str: "   ", hasEOL: true }, {}])).toEqual([]);
  });
});
