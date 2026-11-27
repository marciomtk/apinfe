import { CertificadoRecusado, clienteSefazNfce, FalhaComunicacao as FalhaFiscal, type Ambiente, type ServicoNfe, type Uf } from '@rinocode/fiscal';
import { plataformaNode } from '@rinocode/fiscal/node';
import { ErroApi } from '../../../core/erros.js';

/*
 * SEFAZ da NFC-e na API: o cliente é do núcleo fiscal (@rinocode/fiscal). Aqui ficam:
 *  - NFCE_URL_SIMULADA: endereço-base de uma SEFAZ simulada (testes); cada serviço em <base>/<serviço>;
 *  - o "disjuntor" por UF e ambiente: depois de uma falha de comunicação, as próximas emissões vão direto para a
 *    contingência por alguns minutos (sem esperar o tempo-limite a cada venda); a transmissão em segundo plano é
 *    quem testa a volta e religa;
 *  - a tradução dos erros do núcleo para a resposta da API.
 */

const plataforma = plataformaNode();
/** A NFC-e é síncrona: espera até 20 s pela SEFAZ antes de considerar sem resposta */
const TEMPO_LIMITE = Number(process.env.NFCE_TEMPO_LIMITE_MS) || 20_000;
const DISJUNTOR_MS = 3 * 60_000;

const SERVICOS: ServicoNfe[] = ['autorizacao', 'retAutorizacao', 'inutilizacao', 'consultaProtocolo', 'statusServico', 'recepcaoEvento'];

function urlsSimuladas() {
  const base = process.env.NFCE_URL_SIMULADA;
  if (!base) return undefined;
  const urls = Object.fromEntries(SERVICOS.map((s) => [s, `${base}/${s}`]));
  return { 1: urls, 2: urls };
}

export function sefazNfce(uf: Uf) {
  return clienteSefazNfce({
    plataforma: { ...plataforma, transporte: (r) => plataforma.transporte({ ...r, tempoLimiteMs: r.tempoLimiteMs ?? TEMPO_LIMITE }) },
    uf,
    urls: urlsSimuladas(),
  });
}

export class FalhaSefaz extends ErroApi {
  constructor(mensagem: string) {
    super(502, mensagem, 'sefaz_indisponivel');
  }
}

/** Erros do núcleo → ErroApi (a falha de comunicação continua reconhecível: FalhaSefaz) */
export async function traduzirSefaz<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof FalhaFiscal) throw new FalhaSefaz(e.message);
    if (e instanceof CertificadoRecusado) throw new ErroApi(502, e.message, 'sefaz_certificado');
    throw e;
  }
}

/* ---------- Disjuntor ---------- */

const desligadoAte = new Map<string, number>();
const chaveDisjuntor = (uf: Uf, ambiente: Ambiente) => `${uf}:${ambiente}`;

export const sefazForaDoAr = (uf: Uf, ambiente: Ambiente) => (desligadoAte.get(chaveDisjuntor(uf, ambiente)) ?? 0) > Date.now();
export const marcarSefazFora = (uf: Uf, ambiente: Ambiente) => desligadoAte.set(chaveDisjuntor(uf, ambiente), Date.now() + DISJUNTOR_MS);
export const marcarSefazNoAr = (uf: Uf, ambiente: Ambiente) => desligadoAte.delete(chaveDisjuntor(uf, ambiente));
/** Testes: volta ao estado inicial */
export const religarDisjuntores = () => desligadoAte.clear();
