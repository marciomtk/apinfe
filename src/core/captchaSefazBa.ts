import https from 'node:https';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { ErroApi } from './erros.js';

/**
 * Consulta de NFC-e por chave de acesso da SEFAZ-BA (homologação): abre a página, guarda o cookie da sessão
 * (o captcha é gerado para ela) e baixa a imagem do captcha.
 *
 * O servidor usa certificado da ICP-Brasil, cuja raiz não vem no Node: acrescentamos a raiz pública
 * "Autoridade Certificadora Raiz Brasileira v10" (ITI, válida até 2032), sem desligar a verificação da cadeia.
 */
export const URL_CONSULTA_NFCE_BA = 'https://hnfe.sefaz.ba.gov.br/servicos/nfce/Modulos/Geral/NFCEC_consulta_chave_acesso.aspx';
const URL_CAPTCHA = 'https://hnfe.sefaz.ba.gov.br/servicos/nfce/Modulos/AntiRobo/NFCEC_anti_robo.aspx';

let agente: https.Agent | null = null;
function agenteIcp() {
  agente ??= new https.Agent({ ca: [...tls.rootCertificates, readFileSync(new URL('./certificados/icp-brasil-raiz-v10.pem', import.meta.url), 'utf8')] });
  return agente;
}

function baixar(url: string, cookie?: string) {
  return new Promise<{ corpo: Buffer; tipo: string; cookies: string[] }>((ok, falha) => {
    const req = https.get(url, { agent: agenteIcp(), timeout: 20_000, headers: { 'user-agent': 'Mozilla/5.0 (RinocodeERP)', ...(cookie && { cookie }) } }, (res) => {
      const partes: Buffer[] = [];
      res.on('data', (p: Buffer) => partes.push(p));
      res.on('end', () =>
        (res.statusCode ?? 0) >= 400
          ? falha(new Error(`respondeu ${res.statusCode}`))
          : ok({ corpo: Buffer.concat(partes), tipo: String(res.headers['content-type'] ?? ''), cookies: res.headers['set-cookie'] ?? [] }),
      );
      res.on('error', falha);
    });
    req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
    req.on('error', falha);
  });
}

/** Tipo da imagem pelos primeiros bytes (o servidor responde "text/html" mesmo mandando JPEG) */
function tipoImagem(b: Buffer) {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.subarray(0, 4).toString('hex') === '89504e47') return 'image/png';
  if (b.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  return null;
}

export async function capturarCaptchaSefazBa() {
  try {
    const pagina = await baixar(URL_CONSULTA_NFCE_BA);
    const cookie = pagina.cookies.map((c) => c.split(';')[0]).join('; ');
    const img = await baixar(`${URL_CAPTCHA}?t=${Date.now()}`, cookie);
    const tipoMime = tipoImagem(img.corpo);
    if (!tipoMime) throw new Error('a resposta não é uma imagem');
    return { tipoMime, conteudo: img.corpo };
  } catch (e) {
    throw new ErroApi(502, `Falha ao acessar o site da SEFAZ-BA: ${e instanceof Error ? e.message : String(e)}`, 'sefaz_indisponivel');
  }
}
