import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { ErroApi, naoAutenticado, requisicaoInvalida } from '../../core/erros.js';
import { validar } from '../../core/http.js';

/*
 * /api/imagens — sugestões de foto para o cadastro de produto (como o componente DTImagem do sistema antigo):
 *   GET /buscar?q=   busca imagens no DuckDuckGo (API JSON, SafeSearch estrito) e, sem resultado, no Bing
 *   GET /baixar?url= baixa a imagem escolhida pelo servidor (o navegador não baixa de outros sites por CORS);
 *                    a tela redimensiona e envia como foto (até 2 MB) pelo /arquivos/foto.
 * Cuidados do componente: intervalo mínimo entre buscas (os buscadores bloqueiam rajadas), detecção de captcha,
 * filtro de endereços adultos e de resultados sem relação com o termo. O download só aceita endereço público
 * (nada de rede interna) e imagem de até 10 MB.
 */
export const imagensRotas = Router();

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';
const TEMPO_LIMITE = 20_000;
const MAXIMO_RESULTADOS = 40;
const TAMANHO_MAXIMO = 10 * 1024 * 1024;
const INTERVALO_MINIMO_BUSCA = 1800;

/** Endereços dos buscadores (testes trocam por um servidor falso) */
const urlDdg = () => env.IMAGENS_DDG_URL || 'https://duckduckgo.com';
const urlBing = () => env.IMAGENS_BING_URL || 'https://www.bing.com';

export interface ImagemSugerida {
  url: string;
  miniatura: string;
  largura: number;
  altura: number;
  titulo: string;
  fonte: 'duckduckgo' | 'bing';
}

/* ---------- Cuidados do componente original ---------- */

/** Uma busca por vez, com 1,8 s entre elas (vale para a API toda) */
let fila: Promise<void> = Promise.resolve();
let ultimaBusca = 0;
function aguardarVez() {
  const vez = fila.then(async () => {
    const espera = ultimaBusca + INTERVALO_MINIMO_BUSCA - Date.now();
    if (espera > 0 && !env.IMAGENS_DDG_URL) await new Promise((r) => setTimeout(r, espera));
    ultimaBusca = Date.now();
  });
  fila = vez.catch(() => undefined);
  return vez;
}

export const respostaBloqueada = (texto: string) =>
  /id="b_captcha"|name="captcha"|verify you are human|unusual traffic|detected unusual|cf-chl-/i.test(texto);

const EXPLICITOS = ['pornhub', 'xvideos', 'xnxx', 'redtube', 'youporn', 'xhamster', '/porn/', '/porno/', '/hentai/', '/nsfw/', '/adult/', 'sexshop'];
export function urlPermitida(url: string) {
  const s = url.trim().toLowerCase();
  return (s.startsWith('http://') || s.startsWith('https://')) && !EXPLICITOS.some((t) => s.includes(t));
}

const normalizar = (v: string) =>
  v
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const IGNORADAS = new Set(['a', 'as', 'com', 'da', 'das', 'de', 'do', 'dos', 'e', 'em', 'na', 'nas', 'no', 'nos', 'o', 'os', 'para', 'por', 'um']);

/** O resultado cita o 1º termo relevante da busca ou pelo menos dois termos (o buscador também devolve itens populares) */
export function resultadoRelacionado(termo: string, textoResultado: string) {
  const texto = ` ${normalizar(textoResultado)} `;
  const palavras = normalizar(termo)
    .split(' ')
    .filter((p) => p.length >= 3 && !IGNORADAS.has(p));
  if (!palavras.length) return true;
  return texto.includes(` ${palavras[0]} `) || palavras.filter((p) => texto.includes(` ${p} `)).length >= 2;
}

async function obter(url: string, headers: Record<string, string>) {
  try {
    return await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8', ...headers }, signal: AbortSignal.timeout(TEMPO_LIMITE) });
  } catch (e) {
    throw new ErroApi(502, `Não foi possível acessar o buscador de imagens (${e instanceof Error ? e.message : e})`, 'busca_indisponivel');
  }
}

/* ---------- Buscadores ---------- */

/** DuckDuckGo: token "vqd" na página e depois o JSON de imagens (p=1 = SafeSearch estrito) */
async function buscarDuckDuckGo(termo: string): Promise<ImagemSugerida[]> {
  const pagina = await (await obter(`${urlDdg()}/?q=${encodeURIComponent(termo)}&iar=images&iax=images&ia=images`, {})).text();
  if (respostaBloqueada(pagina)) return [];
  const vqd = /vqd=["']([-0-9a-zA-Z]+)["']/.exec(pagina)?.[1] ?? /vqd=([-0-9a-zA-Z]+)&/.exec(pagina)?.[1];
  if (!vqd) return [];
  const res = await obter(`${urlDdg()}/i.js?l=br-pt&o=json&q=${encodeURIComponent(termo)}&vqd=${vqd}&f=,,,&p=1`, {
    Referer: 'https://duckduckgo.com/',
    Accept: 'application/json, text/javascript, */*; q=0.01',
    // Sem os sec-fetch-* o DuckDuckGo responde 403
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  });
  if (!res.ok) return [];
  const texto = await res.text();
  if (respostaBloqueada(texto)) return [];
  let json: { results?: { image?: string; thumbnail?: string; width?: number; height?: number; title?: string; url?: string; source?: string }[] };
  try {
    json = JSON.parse(texto);
  } catch {
    return [];
  }
  return (json.results ?? [])
    .filter((r) => r.image && urlPermitida(r.image) && resultadoRelacionado(termo, `${r.title ?? ''} ${r.url ?? ''} ${r.source ?? ''} ${r.image}`))
    .map((r) => ({
      url: r.image!,
      miniatura: r.thumbnail && urlPermitida(r.thumbnail) ? r.thumbnail : r.image!,
      largura: Number(r.width) || 0,
      altura: Number(r.height) || 0,
      titulo: String(r.title ?? '').slice(0, 200),
      fonte: 'duckduckgo' as const,
    }));
}

const desescapar = (s: string) => s.replace(/\\\//g, '/').replace(/&amp;/g, '&');

/** Bing: lê a página de resultados (cada item tem um JSON "m" com murl = imagem, turl = miniatura, t = título) */
async function buscarBing(termo: string): Promise<ImagemSugerida[]> {
  const res = await obter(`${urlBing()}/images/search?q=${encodeURIComponent(termo)}&form=HDRSC2&first=1&mkt=pt-BR&cc=BR&setlang=pt-br&safeSearch=Strict&adlt=strict`, {
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
    Referer: 'https://www.bing.com/',
    Cookie: 'SRCHHPGUSR=SRCHLANG=pt-BR&ADLT=STRICT; _EDGE_S=mkt=pt-BR&ui=pt-br',
  });
  if (!res.ok) return [];
  const html = await res.text();
  if (respostaBloqueada(html)) return [];
  const itens: ImagemSugerida[] = [];
  for (const m of html.matchAll(/\sm="(\{[^"]*?&quot;murl&quot;[^"]*?\})"/g)) {
    try {
      const d = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')) as { murl?: string; turl?: string; t?: string };
      if (d.murl && urlPermitida(d.murl)) itens.push({ url: desescapar(d.murl), miniatura: desescapar(d.turl || d.murl), largura: 0, altura: 0, titulo: String(d.t ?? '').slice(0, 200), fonte: 'bing' });
    } catch {
      // item com JSON quebrado: ignora
    }
  }
  return itens;
}

/** Busca: DuckDuckGo e, sem resultado, o Bing. "produto" no fim evita resultados de clima, lugares, notícias… */
export async function buscarImagens(texto: string) {
  const termo = `${texto.trim()} produto`;
  await aguardarVez();
  // DuckDuckGo fora do ar não impede a busca: cai no Bing
  let itens = await buscarDuckDuckGo(termo).catch(() => [] as ImagemSugerida[]);
  if (!itens.length) {
    await aguardarVez();
    itens = await buscarBing(termo);
  }
  const vistos = new Set<string>();
  return itens.filter((i) => !vistos.has(i.url) && vistos.add(i.url)).slice(0, MAXIMO_RESULTADOS);
}

/* ---------- Download seguro ---------- */

/** Rede interna, loopback, link-local e afins: o servidor não baixa desses endereços */
function ipInterno(ip: string) {
  if (isIP(ip) === 6) {
    const s = ip.toLowerCase();
    if (s.startsWith('::ffff:')) return ipInterno(s.slice(7));
    return s === '::' || s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

async function conferirEndereco(url: URL) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw requisicaoInvalida('Endereço de imagem inválido');
  if (env.IMAGENS_PERMITIR_LOCAL) return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((r) => r.address);
  if (!ips.length || ips.some(ipInterno)) throw requisicaoInvalida('Endereço de imagem não permitido');
}

const TIPOS_IMAGEM = /^image\/(jpeg|png|webp|gif|avif|bmp)$/;

/** Baixa a imagem (até 3 redirecionamentos, cada um conferido): só imagem e até 10 MB */
export async function baixarImagem(endereco: string) {
  let url: URL;
  try {
    url = new URL(endereco);
  } catch {
    throw requisicaoInvalida('Endereço de imagem inválido');
  }
  if (!urlPermitida(url.href)) throw requisicaoInvalida('Endereço de imagem não permitido');
  for (let salto = 0; salto <= 3; salto++) {
    await conferirEndereco(url);
    let res: Response;
    try {
      res = await fetch(url, {
        redirect: 'manual',
        headers: { 'User-Agent': UA, Accept: 'image/webp,image/*,*/*;q=0.8', Referer: 'https://www.bing.com/' },
        signal: AbortSignal.timeout(TEMPO_LIMITE),
      });
    } catch (e) {
      // Site fora do ar, lento, recusando a conexão…: o motivo fica no log (a tela usa a miniatura do buscador)
      const causa = e instanceof Error ? ((e.cause as Error | undefined)?.message ?? e.message) : String(e);
      console.warn(`[imagens] falha ao baixar ${url.host}: ${causa}`);
      throw new ErroApi(502, 'Não foi possível baixar a imagem desse site', 'imagem_indisponivel');
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location')!, url);
      continue;
    }
    if (!res.ok) throw new ErroApi(502, `O site da imagem respondeu ${res.status}`, 'imagem_indisponivel');
    const tipo = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!TIPOS_IMAGEM.test(tipo)) throw new ErroApi(502, 'O endereço não devolveu uma imagem', 'imagem_invalida');
    if (Number(res.headers.get('content-length') ?? 0) > TAMANHO_MAXIMO) throw new ErroApi(502, 'A imagem passa de 10 MB', 'imagem_grande');
    const corpo = Buffer.from(await res.arrayBuffer());
    if (corpo.length > TAMANHO_MAXIMO) throw new ErroApi(502, 'A imagem passa de 10 MB', 'imagem_grande');
    if (!corpo.length) throw new ErroApi(502, 'A imagem veio vazia', 'imagem_invalida');
    return { tipo, corpo };
  }
  throw new ErroApi(502, 'A imagem redirecionou vezes demais', 'imagem_indisponivel');
}

/* ---------- Rotas ---------- */

const zBusca = z.object({ q: z.string({ error: 'Informe o que buscar' }).trim().min(2, 'Digite pelo menos 2 letras').max(150) });
const zBaixar = z.object({ url: z.string({ error: 'Informe o endereço da imagem' }).trim().min(10).max(2000) });

imagensRotas.use((req, _res, next) => {
  if (!req.usuario || req.usuario.escopo !== 'tenant') throw naoAutenticado();
  next();
});

// GET /api/imagens/buscar?q=coca cola lata → { itens: ImagemSugerida[] }
imagensRotas.get('/buscar', async (req, res) => {
  const { q } = validar(zBusca, req.query);
  res.json({ itens: await buscarImagens(q) });
});

// GET /api/imagens/baixar?url=https://… → a imagem (bytes), para a tela redimensionar e enviar como foto
imagensRotas.get('/baixar', async (req, res) => {
  const { url } = validar(zBaixar, req.query);
  const img = await baixarImagem(url);
  res.setHeader('Content-Type', img.tipo);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(img.corpo);
});
