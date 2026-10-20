import { AwsClient } from 'aws4fetch';
import { env } from '../config/env.js';
import { ErroApi } from './erros.js';

/**
 * Cloudflare R2 pela API compatível com S3 (assinatura AWS SigV4 via aws4fetch).
 * As chaves ficam só no .env da API (R2_*): o navegador nunca as vê.
 */

export const r2Configurado = () =>
  !!(env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET && env.R2_URL_PUBLICA && (env.R2_ACCOUNT_ID || env.R2_ENDPOINT));

/** Erro 503 quando o .env não tem as chaves do R2 */
export function exigirR2() {
  if (!r2Configurado()) throw new ErroApi(503, 'O Cloudflare R2 não está configurado na API (variáveis R2_* do .env).', 'r2_nao_configurado');
}

let cliente: AwsClient | null = null;
const aws = () =>
  (cliente ??= new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' }));

const endpoint = () => (env.R2_ENDPOINT || `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
const codificarChave = (chave: string) => chave.split('/').map(encodeURIComponent).join('/');
const urlObjeto = (chave: string) => `${endpoint()}/${encodeURIComponent(env.R2_BUCKET)}/${codificarChave(chave)}`;

/** Erro do R2 (XML do S3) como 502 com mensagem legível */
async function erroR2(res: Response, acao: string) {
  const corpo = await res.text().catch(() => '');
  const codigo = /<Code>([^<]+)<\/Code>/.exec(corpo)?.[1];
  const msg = /<Message>([^<]+)<\/Message>/.exec(corpo)?.[1];
  const dica =
    res.status === 403 ? ' — confira Access Key, Secret e a permissão do token neste bucket' : res.status === 404 ? ' — bucket não encontrado' : '';
  return new ErroApi(502, `${acao}: HTTP ${res.status}${codigo ? ` ${codigo}` : ''}${msg ? ` (${msg})` : ''}${dica}`, 'r2_erro');
}

/** Falha de rede ao falar com o R2 também vira 502 */
async function chamar(url: string, init: RequestInit | undefined, acao: string) {
  try {
    return await aws().fetch(url, init);
  } catch (e) {
    throw new ErroApi(502, `${acao}: ${e instanceof Error ? e.message : String(e)}`, 'r2_erro');
  }
}

export async function testarConexao() {
  exigirR2();
  const res = await chamar(`${endpoint()}/${encodeURIComponent(env.R2_BUCKET)}?list-type=2&max-keys=1`, undefined, 'Falha ao acessar o bucket');
  if (!res.ok) throw await erroR2(res, 'Falha ao acessar o bucket');
  await res.arrayBuffer();
}

export function tipoDoArquivo(nome: string) {
  if (nome.endsWith('.yml') || nome.endsWith('.yaml')) return 'text/yaml; charset=utf-8';
  if (nome.endsWith('.exe')) return 'application/vnd.microsoft.portable-executable';
  return 'application/octet-stream';
}

export async function enviarObjeto(chave: string, corpo: Uint8Array | string) {
  exigirR2();
  const res = await chamar(
    urlObjeto(chave),
    {
      method: 'PUT',
      body: corpo as BodyInit, // Buffer do Node é aceito pelo fetch
      headers: {
        'Content-Type': tipoDoArquivo(chave),
        // latest.yml precisa sempre da versão mais nova; o resto nunca muda depois de publicado
        'Cache-Control': chave.endsWith('.yml') ? 'no-cache' : 'public, max-age=31536000, immutable',
      },
    },
    `Falha ao enviar ${chave}`,
  );
  if (!res.ok) throw await erroR2(res, `Falha ao enviar ${chave}`);
  await res.arrayBuffer();
}

/** O objeto existe no bucket? (confere os instaladores antes de publicar o latest.yml) */
export async function objetoExiste(chave: string) {
  exigirR2();
  const res = await chamar(urlObjeto(chave), { method: 'HEAD' }, `Falha ao consultar ${chave}`);
  if (res.status === 404) return false;
  if (!res.ok) throw await erroR2(res, `Falha ao consultar ${chave}`);
  return true;
}

/**
 * Cria a "pasta" no bucket e confirma que ela existe. No R2 (S3) pasta é só um prefixo: grava um objeto vazio
 * "pasta/" (é assim que o painel do R2 mostra a pasta) e confere com HEAD. Pasta que já existe: só confirma.
 */
export async function criarPasta(pasta: string) {
  exigirR2();
  const chave = `${pasta.replace(/\/+$/, '')}/`;
  const url = `${endpoint()}/${encodeURIComponent(env.R2_BUCKET)}/${codificarChave(pasta.replace(/\/+$/, ''))}/`;
  const res = await chamar(url, { method: 'PUT', body: '', headers: { 'Content-Type': 'application/x-directory' } }, `Falha ao criar a pasta ${chave} no bucket`);
  if (!res.ok) throw await erroR2(res, `Falha ao criar a pasta ${chave} no bucket`);
  await res.arrayBuffer();
  const conf = await chamar(url, { method: 'HEAD' }, `Falha ao conferir a pasta ${chave} no bucket`);
  if (!conf.ok) throw await erroR2(conf, `A pasta ${chave} não apareceu no bucket depois de criada`);
}

/** URL de onde os apps de uma pasta baixam as atualizações */
export const urlPublica = (pasta: string) => `${env.R2_URL_PUBLICA}/${pasta}`;

/** O que os apps instalados enxergam hoje: o latest.yml público da pasta (null = nada publicado) */
export async function lerLatestPublicado(pasta: string): Promise<string | null> {
  exigirR2();
  let res: Response;
  try {
    res = await fetch(`${urlPublica(pasta)}/latest.yml?t=${Date.now()}`, { headers: { 'Cache-Control': 'no-cache' } });
  } catch (e) {
    throw new ErroApi(502, `Falha ao ler o latest.yml público: ${e instanceof Error ? e.message : String(e)}`, 'r2_erro');
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new ErroApi(502, `Falha ao ler o latest.yml público: HTTP ${res.status}`, 'r2_erro');
  return res.text();
}

/* =========================== Bucket privado dos anexos =========================== */

export const anexosConfigurado = () =>
  !!(env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET_ANEXOS && (env.R2_ACCOUNT_ID || env.R2_ENDPOINT));

function exigirAnexos() {
  if (!anexosConfigurado())
    throw new ErroApi(503, 'O envio de anexos não está configurado na API (R2_BUCKET_ANEXOS e as chaves R2_* do .env).', 'anexos_nao_configurado');
}

const urlAnexo = (chave: string) => `${endpoint()}/${encodeURIComponent(env.R2_BUCKET_ANEXOS)}/${codificarChave(chave)}`;

export async function enviarAnexo(chave: string, corpo: Uint8Array, tipo: string) {
  exigirAnexos();
  const res = await chamar(urlAnexo(chave), { method: 'PUT', body: corpo as BodyInit, headers: { 'Content-Type': tipo } }, 'Falha ao enviar o anexo');
  if (!res.ok) throw await erroR2(res, 'Falha ao enviar o anexo');
  await res.arrayBuffer();
}

export async function apagarAnexo(chave: string) {
  exigirAnexos();
  const res = await chamar(urlAnexo(chave), { method: 'DELETE' }, 'Falha ao apagar o anexo');
  // 404: já não existia (tudo bem)
  if (!res.ok && res.status !== 404) throw await erroR2(res, 'Falha ao apagar o anexo');
  await res.arrayBuffer();
}

/**
 * Link temporário (assinado) para baixar ou abrir o anexo direto do R2, sem expor o bucket nem as chaves.
 * validade em segundos; nome = nome do arquivo no download.
 */
export async function linkAnexo(chave: string, nome: string, validade = 300) {
  exigirAnexos();
  const url = new URL(urlAnexo(chave));
  url.searchParams.set('X-Amz-Expires', String(validade));
  url.searchParams.set('response-content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(nome)}`);
  const assinado = await aws().sign(url.toString(), { method: 'GET', aws: { signQuery: true } });
  return assinado.url;
}
