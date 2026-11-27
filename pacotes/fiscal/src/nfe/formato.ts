import { escaparXml } from '../xml/xmldsig.js';

/*
 * Formatação dos campos da NF-e/NFC-e. O XML sai já na forma canônica (sem tag vazia, texto escapado), que é o que
 * a assinatura usa. Os textos do leiaute (TString) só aceitam caracteres até U+00FF, sem espaço nas pontas e sem
 * espaços repetidos: o que vier de fora (aspas curvas, travessão, emoji) é trocado ou retirado.
 */

export const soDigitos = (v: string | number | undefined | null) => String(v ?? '').replace(/\D/g, '');

const TROCAS: Record<string, string> = { '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '...', ' ': ' ' };

/** Texto livre no padrão do leiaute: só Latin-1, sem quebras nem espaços repetidos, até o tamanho do campo */
export function texto(v: string | undefined | null, max: number) {
  const s = String(v ?? '')
    .replace(/[‘’“”–—… ]/g, (c) => TROCAS[c])
    .normalize('NFC')
    .replace(/[^\x20-\xFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, max).trim();
}

/** Elemento com texto; vazio não sai (tag vazia não é canônica e o esquema recusa) */
export function el(tag: string, valor: string | number | undefined | null) {
  const t = valor === undefined || valor === null ? '' : String(valor).trim();
  return t ? `<${tag}>${escaparXml(t)}</${tag}>` : '';
}

const arred = (n: number, casas: number) => {
  const f = 10 ** casas;
  return Math.round((n + Number.EPSILON) * f) / f;
};

/** Valor com 2 casas (TDec_1302) */
export const v2 = (n: number) => arred(n, 2).toFixed(2);

/** Percentual com 4 casas (TDec_0302a04) */
export const vPerc = (n: number) => arred(n, 4).toFixed(4);

/** Até `casas` decimais, sem zeros à direita, com pelo menos `minimo` */
function semZeros(n: number, casas: number, minimo: number) {
  const [int, decimais = ''] = arred(n, casas).toFixed(casas).split('.');
  const dec = decimais.replace(/0+$/, '').padEnd(minimo, '0');
  return dec ? `${int}.${dec}` : int;
}

/** Quantidade comercial/tributável: até 4 casas (TDec_1104v) */
export const vQtd = (n: number) => semZeros(n, 4, 0);

/** Valor unitário: até 10 casas (TDec_1110v), com pelo menos 2 */
export const vUnit = (n: number) => semZeros(n, 10, 2);
