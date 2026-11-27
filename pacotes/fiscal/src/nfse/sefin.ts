import { CertificadoRecusado, FalhaComunicacao } from '../erros.js';
import type { Pem, Plataforma, RespostaHttp } from '../plataforma.js';
import type { Ambiente } from './dps.js';

/*
 * Cliente da Sefin Nacional NFS-e, com o certificado A1 da empresa
 * (mTLS ICP-Brasil, "Autenticação Cliente"). Endereços dos links oficiais (gov.br/nfse → APIs - Produção e
 * Produção Restrita); `urls` troca o endereço (testes com um servidor simulado).
 * As mensagens são JSON; o XML vai e volta compactado (GZip) em base64:
 *   POST /nfse                    { dpsXmlGZipB64 } → 201 { chaveAcesso, nfseXmlGZipB64, alertas } | 4xx { erros }
 *   GET  /dps/{idDps}             → { chaveAcesso } (a NFS-e gerada por aquela DPS, se houver)
 *   GET  /nfse/{chave}            → { nfseXmlGZipB64 }
 *   POST /nfse/{chave}/eventos    { pedidoRegistroEventoXmlGZipB64 } → { eventoXmlGZipB64 } | { erro }
 * O DANFSe não vem mais do ADN (API suspensa pela NT 008/2026): é gerado em danfse.ts a partir do XML.
 */

export const URLS_SEFIN_NFSE: Record<Ambiente, string> = {
  1: 'https://sefin.nfse.gov.br/SefinNacional',
  2: 'https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional',
};

export interface MensagemSefin {
  codigo: string;
  descricao: string;
  complemento?: string;
}

export type RetornoEmissao =
  | { autorizada: true; chave: string; xml: string; alertas: MensagemSefin[] }
  | { autorizada: false; erros: MensagemSefin[] };

export type RetornoEvento = { registrado: true; xml: string } | { registrado: false; erros: MensagemSefin[] };

export interface OpcoesSefinNfse {
  plataforma: Plataforma;
  /** Endereço base por ambiente (o que faltar usa o oficial) */
  urls?: Partial<Record<Ambiente, string>>;
}

/** Chave de acesso no Id da NFS-e ("NFS" + 50 posições) */
export const chaveDoXml = (xml: string) => xml.match(/<infNFSe[^>]*\bId="NFS([0-9A-Z]{50})"/)?.[1] ?? '';

/** Lê um campo da resposta sem depender da caixa (a API devolve camelCase; alguns retornos vêm em PascalCase) */
function campo(o: unknown, nome: string): unknown {
  if (!o || typeof o !== 'object') return undefined;
  const k = Object.keys(o).find((x) => x.toLowerCase() === nome.toLowerCase());
  return k ? (o as Record<string, unknown>)[k] : undefined;
}
const textoDe = (v: unknown) => (v === undefined || v === null ? '' : String(v));

/** Na emissão a lista vem em "erros"; nos eventos, em "erro" (singular) */
function mensagens(o: unknown, nome: 'erros' | 'alertas'): MensagemSefin[] {
  const lista = campo(o, nome) ?? (nome === 'erros' ? campo(o, 'erro') : undefined);
  const itens = Array.isArray(lista) ? lista : lista ? [lista] : [];
  return itens.map((m) =>
    typeof m !== 'object'
      ? { codigo: '', descricao: textoDe(m) }
      : {
          codigo: textoDe(campo(m, 'codigo')),
          descricao: textoDe(campo(m, 'descricao') ?? campo(m, 'mensagem')),
          ...(campo(m, 'complemento') ? { complemento: textoDe(campo(m, 'complemento')) } : {}),
        },
  );
}

function lerJson(r: RespostaHttp): unknown {
  try {
    return r.corpo ? JSON.parse(r.corpo) : {};
  } catch {
    if (r.status === 401 || r.status === 403)
      throw new CertificadoRecusado('O Sistema Nacional NFS-e recusou o certificado digital da empresa (confira se é o e-CNPJ A1 da empresa e se está válido)');
    const t = r.corpo.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new FalhaComunicacao(`O Sistema Nacional NFS-e respondeu ${r.status} sem dados${t ? `: ${t}` : ''}`);
  }
}

export function clienteSefinNfse({ plataforma, urls }: OpcoesSefinNfse) {
  const { transporte, cripto } = plataforma;
  const base = (a: Ambiente) => urls?.[a] || URLS_SEFIN_NFSE[a];
  const pedir = (ambiente: Ambiente, caminho: string, metodo: 'GET' | 'POST', pem: Pem, json?: unknown) =>
    transporte({
      url: `${base(ambiente)}${caminho}`,
      metodo,
      certificado: pem,
      cabecalhos: { Accept: 'application/json', ...(json !== undefined && { 'Content-Type': 'application/json' }) },
      ...(json !== undefined && { corpo: JSON.stringify(json) }),
    }).catch((e: unknown) => {
      if (e instanceof FalhaComunicacao) throw new FalhaComunicacao(`Não foi possível acessar o Sistema Nacional NFS-e (${e.message})`);
      throw e;
    });

  return {
    /** Envia a DPS assinada; devolve a NFS-e gerada ou os erros da validação */
    async enviarDps(ambiente: Ambiente, pem: Pem, xmlDps: string): Promise<RetornoEmissao> {
      const r = await pedir(ambiente, '/nfse', 'POST', pem, { dpsXmlGZipB64: cripto.gzipBase64(xmlDps) });
      const j = lerJson(r);
      const b64 = textoDe(campo(j, 'nfseXmlGZipB64'));
      if (r.status >= 200 && r.status < 300 && b64) {
        const xml = cripto.gunzipBase64(b64);
        return { autorizada: true, chave: textoDe(campo(j, 'chaveAcesso')) || chaveDoXml(xml), xml, alertas: mensagens(j, 'alertas') };
      }
      const erros = mensagens(j, 'erros');
      if (r.status >= 500 && !erros.length) throw new FalhaComunicacao(`O Sistema Nacional NFS-e está indisponível no momento (${r.status}). Tente de novo em instantes.`);
      return { autorizada: false, erros: erros.length ? erros : [{ codigo: String(r.status), descricao: 'O Sistema Nacional NFS-e não aceitou a DPS' }] };
    },

    /** Chave de acesso da NFS-e gerada pela DPS (null = nenhuma NFS-e para essa DPS) */
    async chaveDaDps(ambiente: Ambiente, pem: Pem, idDps: string): Promise<string | null> {
      const r = await pedir(ambiente, `/dps/${idDps}`, 'GET', pem);
      if (r.status === 404 || r.status === 204) return null;
      const chave = textoDe(campo(lerJson(r), 'chaveAcesso'));
      return r.status < 300 && /^\d{6}[0-9A-Z]{14}\d{30}$/.test(chave) ? chave : null;
    },

    /** XML da NFS-e pela chave de acesso */
    async consultarNfse(ambiente: Ambiente, pem: Pem, chave: string): Promise<string | null> {
      const r = await pedir(ambiente, `/nfse/${chave}`, 'GET', pem);
      if (r.status === 404) return null;
      const b64 = textoDe(campo(lerJson(r), 'nfseXmlGZipB64'));
      return b64 ? cripto.gunzipBase64(b64) : null;
    },

    /** Registra um evento (ex.: cancelamento e101101) já assinado */
    async registrarEvento(ambiente: Ambiente, pem: Pem, chave: string, xmlPedido: string): Promise<RetornoEvento> {
      const r = await pedir(ambiente, `/nfse/${chave}/eventos`, 'POST', pem, { pedidoRegistroEventoXmlGZipB64: cripto.gzipBase64(xmlPedido) });
      const j = lerJson(r);
      const b64 = textoDe(campo(j, 'eventoXmlGZipB64'));
      if (r.status >= 200 && r.status < 300 && b64) return { registrado: true, xml: cripto.gunzipBase64(b64) };
      const erros = mensagens(j, 'erros');
      // 500 com a lista vazia: a Sefin falhou ao processar o pedido (já passou do esquema e da assinatura)
      if (r.status >= 500 && !erros.length)
        throw new FalhaComunicacao(
          `O Sistema Nacional NFS-e não conseguiu processar o cancelamento (erro interno ${r.status}, sem motivo informado). A nota continua autorizada; tente de novo mais tarde.`,
        );
      return { registrado: false, erros: erros.length ? erros : [{ codigo: String(r.status), descricao: 'O Sistema Nacional NFS-e não registrou o cancelamento' }] };
    },
  };
}

export type ClienteSefinNfse = ReturnType<typeof clienteSefinNfse>;
