import { requisicaoInvalida } from './erros.js';

/** Confere que é um PNG de verdade (assinatura + IHDR) e devolve largura × altura */
export function lerPng(b: Buffer) {
  const assinatura = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (b.length < 24 || !b.subarray(0, 8).equals(assinatura) || b.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { largura: b.readUInt32BE(16), altura: b.readUInt32BE(20) };
}

/**
 * PNG no formato da própria imagem (sem recorte quadrado), reduzido no navegador: confere formato, lados e
 * tamanho e devolve os bytes. Usada na logo da etiqueta.
 */
export function pngLivre(dataUrl: string, regras: { ladoMin: number; ladoMax: number; bytesMax: number }) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw requisicaoInvalida('Envie a imagem em PNG');
  const bytes = Buffer.from(m[1], 'base64');
  const png = lerPng(bytes);
  if (!png) throw requisicaoInvalida('Arquivo de imagem inválido');
  if (bytes.length > regras.bytesMax) throw requisicaoInvalida(`A imagem ficou grande demais (máximo ${Math.round(regras.bytesMax / 1024)} KB)`);
  const maior = Math.max(png.largura, png.altura);
  if (maior > regras.ladoMax || Math.min(png.largura, png.altura) < regras.ladoMin)
    throw requisicaoInvalida(`A imagem precisa ter entre ${regras.ladoMin} e ${regras.ladoMax} px de lado`);
  return bytes;
}

/**
 * Imagem recortada no navegador (data URL PNG, quadrada): confere formato, lado e tamanho
 * e devolve os bytes. Usada na marca da empresa e no avatar do usuário.
 */
export function pngQuadrado(dataUrl: string, regras: { ladoMin: number; ladoMax: number; bytesMax: number }) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw requisicaoInvalida('Envie a imagem recortada em PNG');
  const bytes = Buffer.from(m[1], 'base64');
  const png = lerPng(bytes);
  if (!png) throw requisicaoInvalida('Arquivo de imagem inválido');
  if (bytes.length > regras.bytesMax) throw requisicaoInvalida(`A imagem recortada ficou grande demais (máximo ${Math.round(regras.bytesMax / 1024)} KB)`);
  if (png.largura !== png.altura || png.largura > regras.ladoMax || png.largura < regras.ladoMin)
    throw requisicaoInvalida(`A imagem precisa ser quadrada, entre ${regras.ladoMin} e ${regras.ladoMax} px`);
  return bytes;
}
