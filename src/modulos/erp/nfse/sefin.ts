import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { ErroApi } from '../../../core/erros.js';
import type { Ambiente } from './dps.js';

/*
 * Cliente da Sefin Nacional NFS-e e do ADN (Ambiente de Dados Nacional), com o certificado A1 da empresa
 * (mTLS ICP-Brasil, "Autenticação Cliente"). Endereços dos links oficiais (gov.br/nfse → APIs - Produção e
 * Produção Restrita); as variáveis NFSE_URL_* trocam o endereço (testes com um servidor simulado).
 * As mensagens são JSON; o XML vai e volta compactado (GZip) em base64:
 *   POST /nfse                    { dpsXmlGZipB64 } → 201 { chaveAcesso, nfseXmlGZipB64, alertas } | 4xx { erros }
 *   GET  /dps/{idDps}             → { chaveAcesso } (a NFS-e gerada por aquela DPS, se houver)
 *   GET  /nfse/{chave}            → { nfseXmlGZipB64 }
 *   POST /nfse/{chave}/eventos    { pedidoRegistroEventoXmlGZipB64 } → { eventoXmlGZipB64 } | { erros }
 *   GET  {ADN}/danfse/{chave}     → PDF do DANFSe
 */

/** Lido a cada chamada (os testes apontam para um servidor simulado) */
const URLS = (a: Ambiente) =>
  a === 1
    ? { sefin: process.env.NFSE_URL_SEFIN_PRODUCAO || 'https://sefin.nfse.gov.br/SefinNacional', adn: process.env.NFSE_URL_ADN_PRODUCAO || 'https://adn.nfse.gov.br' }
    : {
        sefin: process.env.NFSE_URL_SEFIN_HOMOLOGACAO || 'https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional',
        adn: process.env.NFSE_URL_ADN_HOMOLOGACAO || 'https://adn.producaorestrita.nfse.gov.br',
      };
const TEMPO_LIMITE = 60_000;

export type Pem = { key: string; cert: string };
export interface MensagemSefin {
  codigo: string;
  descricao: string;
  complemento?: string;
}

/** Falha de comunicação: não se sabe se a Sefin recebeu (a próxima emissão confere pela DPS antes de reenviar) */
export class FalhaComunicacao extends ErroApi {
  constructor(mensagem: string) {
    super(502, mensagem, 'sefin_indisponivel');
  }
}

const gzipB64 = (xml: string) => zlib.gzipSync(Buffer.from(xml, 'utf8')).toString('base64');
const deGzipB64 = (b64: string) => zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');

type Resposta = { status: number; corpo: Buffer; tipo: string };

function requisitar(url: string, metodo: 'GET' | 'POST', pem: Pem, json?: unknown): Promise<Resposta> {
  const corpo = json === undefined ? undefined : Buffer.from(JSON.stringify(json), 'utf8');
  const alvo = new URL(url);
  const cliente = alvo.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = cliente.request(
      alvo,
      {
        method: metodo,
        ...(alvo.protocol === 'https:' && { key: pem.key, cert: pem.cert }),
        timeout: TEMPO_LIMITE,
        headers: { Accept: 'application/json', ...(corpo && { 'Content-Type': 'application/json', 'Content-Length': corpo.length }) },
      },
      (res) => {
        const partes: Buffer[] = [];
        res.on('data', (p: Buffer) => partes.push(p));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, corpo: Buffer.concat(partes), tipo: String(res.headers['content-type'] ?? '') }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
    req.on('error', (e) => reject(new FalhaComunicacao(`Não foi possível acessar o Sistema Nacional NFS-e (${e.message})`)));
    req.end(corpo);
  });
}

/** Lê um campo da resposta sem depender da caixa (a API devolve camelCase; alguns retornos vêm em PascalCase) */
function campo(o: unknown, nome: string): unknown {
  if (!o || typeof o !== 'object') return undefined;
  const k = Object.keys(o).find((x) => x.toLowerCase() === nome.toLowerCase());
  return k ? (o as Record<string, unknown>)[k] : undefined;
}
const textoDe = (v: unknown) => (v === undefined || v === null ? '' : String(v));

function mensagens(o: unknown, nome: 'erros' | 'alertas'): MensagemSefin[] {
  const lista = campo(o, nome);
  const itens = Array.isArray(lista) ? lista : lista ? [lista] : [];
  return itens.map((m) => ({
    codigo: textoDe(campo(m, 'codigo')),
    descricao: textoDe(campo(m, 'descricao') ?? campo(m, 'mensagem')),
    ...(campo(m, 'complemento') ? { complemento: textoDe(campo(m, 'complemento')) } : {}),
  }));
}

function lerJson(r: Resposta): unknown {
  const t = r.corpo.toString('utf8');
  try {
    return t ? JSON.parse(t) : {};
  } catch {
    if (r.status === 401 || r.status === 403)
      throw new ErroApi(502, 'O Sistema Nacional NFS-e recusou o certificado digital da empresa (confira se é o e-CNPJ A1 da empresa e se está válido)', 'sefin_certificado');
    throw new FalhaComunicacao(`O Sistema Nacional NFS-e respondeu ${r.status} sem dados${t ? `: ${t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}` : ''}`);
  }
}

export type RetornoEmissao =
  | { autorizada: true; chave: string; xml: string; alertas: MensagemSefin[] }
  | { autorizada: false; erros: MensagemSefin[] };

/** Envia a DPS assinada; devolve a NFS-e gerada ou os erros da validação */
export async function enviarDps(ambiente: Ambiente, pem: Pem, xmlDps: string): Promise<RetornoEmissao> {
  const r = await requisitar(`${URLS(ambiente).sefin}/nfse`, 'POST', pem, { dpsXmlGZipB64: gzipB64(xmlDps) });
  const j = lerJson(r);
  const b64 = textoDe(campo(j, 'nfseXmlGZipB64'));
  if (r.status >= 200 && r.status < 300 && b64) {
    const xml = deGzipB64(b64);
    return { autorizada: true, chave: textoDe(campo(j, 'chaveAcesso')) || chaveDoXml(xml), xml, alertas: mensagens(j, 'alertas') };
  }
  const erros = mensagens(j, 'erros');
  if (r.status >= 500 && !erros.length) throw new FalhaComunicacao(`O Sistema Nacional NFS-e está indisponível no momento (${r.status}). Tente de novo em instantes.`);
  return { autorizada: false, erros: erros.length ? erros : [{ codigo: String(r.status), descricao: 'O Sistema Nacional NFS-e não aceitou a DPS' }] };
}

/** Chave de acesso da NFS-e gerada pela DPS (null = nenhuma NFS-e para essa DPS) */
export async function chaveDaDps(ambiente: Ambiente, pem: Pem, idDps: string): Promise<string | null> {
  const r = await requisitar(`${URLS(ambiente).sefin}/dps/${idDps}`, 'GET', pem);
  if (r.status === 404 || r.status === 204) return null;
  const j = lerJson(r);
  const chave = textoDe(campo(j, 'chaveAcesso'));
  return r.status < 300 && /^\d{6}[0-9A-Z]{14}\d{30}$/.test(chave) ? chave : null;
}

/** XML da NFS-e pela chave de acesso */
export async function consultarNfse(ambiente: Ambiente, pem: Pem, chave: string): Promise<string | null> {
  const r = await requisitar(`${URLS(ambiente).sefin}/nfse/${chave}`, 'GET', pem);
  if (r.status === 404) return null;
  const b64 = textoDe(campo(lerJson(r), 'nfseXmlGZipB64'));
  return b64 ? deGzipB64(b64) : null;
}

export type RetornoEvento = { registrado: true; xml: string } | { registrado: false; erros: MensagemSefin[] };

export async function registrarEvento(ambiente: Ambiente, pem: Pem, chave: string, xmlPedido: string): Promise<RetornoEvento> {
  const r = await requisitar(`${URLS(ambiente).sefin}/nfse/${chave}/eventos`, 'POST', pem, { pedidoRegistroEventoXmlGZipB64: gzipB64(xmlPedido) });
  const j = lerJson(r);
  const b64 = textoDe(campo(j, 'eventoXmlGZipB64'));
  if (r.status >= 200 && r.status < 300 && b64) return { registrado: true, xml: deGzipB64(b64) };
  const erros = mensagens(j, 'erros');
  if (r.status >= 500 && !erros.length) throw new FalhaComunicacao(`O Sistema Nacional NFS-e está indisponível no momento (${r.status}). Tente de novo em instantes.`);
  return { registrado: false, erros: erros.length ? erros : [{ codigo: String(r.status), descricao: 'O Sistema Nacional NFS-e não registrou o cancelamento' }] };
}

/** PDF do DANFSe (ADN) */
export async function baixarDanfse(ambiente: Ambiente, pem: Pem, chave: string): Promise<Buffer> {
  const r = await requisitar(`${URLS(ambiente).adn}/danfse/${chave}`, 'GET', pem);
  if (r.status >= 200 && r.status < 300 && r.corpo.subarray(0, 5).toString() === '%PDF-') return r.corpo;
  if (r.status === 404) throw new ErroApi(404, 'O DANFSe desta nota ainda não está disponível no Ambiente de Dados Nacional. Tente de novo em alguns minutos.', 'nao_encontrado');
  throw new FalhaComunicacao(`Não foi possível baixar o DANFSe (${r.status})`);
}

/** Chave de acesso no Id da NFS-e ("NFS" + 50 posições) */
export const chaveDoXml = (xml: string) => xml.match(/<infNFSe[^>]*\bId="NFS([0-9A-Z]{50})"/)?.[1] ?? '';
