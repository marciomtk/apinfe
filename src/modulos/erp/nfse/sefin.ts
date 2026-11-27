import { CertificadoRecusado, clienteSefinNfse, FalhaComunicacao as FalhaFiscal, type Ambiente, type Pem } from '@rinocode/fiscal';
import { plataformaNode } from '@rinocode/fiscal/node';
import { ErroApi } from '../../../core/erros.js';

/*
 * Sefin Nacional NFS-e na API: o cliente é do núcleo fiscal (@rinocode/fiscal); aqui ficam o endereço
 * (NFSE_URL_SEFIN_* troca pelo servidor simulado dos testes, lido a cada chamada) e a tradução dos erros
 * para a resposta da API.
 */

export type { MensagemSefin, Pem, RetornoEmissao, RetornoEvento } from '@rinocode/fiscal';

/** Falha de comunicação: não se sabe se a Sefin recebeu (a próxima emissão confere pela DPS antes de reenviar) */
export class FalhaComunicacao extends ErroApi {
  constructor(mensagem: string) {
    super(502, mensagem, 'sefin_indisponivel');
  }
}

const plataforma = plataformaNode();

const cliente = () =>
  clienteSefinNfse({
    plataforma,
    urls: { 1: process.env.NFSE_URL_SEFIN_PRODUCAO, 2: process.env.NFSE_URL_SEFIN_HOMOLOGACAO },
  });

async function traduzir<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof FalhaFiscal) throw new FalhaComunicacao(e.message);
    if (e instanceof CertificadoRecusado) throw new ErroApi(502, e.message, 'sefin_certificado');
    throw e;
  }
}

export const enviarDps = (a: Ambiente, pem: Pem, xml: string) => traduzir(() => cliente().enviarDps(a, pem, xml));
export const chaveDaDps = (a: Ambiente, pem: Pem, idDps: string) => traduzir(() => cliente().chaveDaDps(a, pem, idDps));
export const consultarNfse = (a: Ambiente, pem: Pem, chave: string) => traduzir(() => cliente().consultarNfse(a, pem, chave));
export const registrarEvento = (a: Ambiente, pem: Pem, chave: string, xml: string) => traduzir(() => cliente().registrarEvento(a, pem, chave, xml));

/** Criptografia do Node, para assinar a DPS e os eventos */
export const cripto = plataforma.cripto;
